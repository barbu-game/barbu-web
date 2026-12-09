"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatBroadcast, RankedMessagesRankedResultEntry } from "@barbu-game/barbu-api";
import type { GameState, MoveT } from "./game";
import type { RamiMove } from "./rami";
import { buildPodWsUrl } from "./redirect";
import { gameWsUrl } from "./wsUrl";

type Status = "idle" | "connecting" | "open" | "closed";
export type GameType = "BARBU" | "RAMI";

export function useGameSocket() {
  const wsRef = useRef<WebSocket | null>(null);
  const tokenRef = useRef<string | null>(null);
  // Connection URL (rewritten to the owning pod on redirect; null = the default game socket) and
  // resume token, replayed after a redirect.
  const urlRef = useRef<string | null>(null);
  const resumeTokenRef = useRef<string | null>(null);
  // Stable indirection to reopen the socket from a handler (redirect) without a circular dependency.
  const connectRef = useRef<(onReady: () => void) => void>(() => {});
  // Intentional close (redirect/matched): a handler-driven handoff, not an unwanted drop to re-enqueue.
  const intentionalCloseRef = useRef(false);
  // Last matchmaking request + guards: re-enqueue ONCE if the socket drops mid-search.
  const lastEnqueueRef = useRef<{ name: string; size: number; ranked: boolean; gameType: GameType } | null>(null);
  const searchingRef = useRef(false);
  const requeuedRef = useRef(false);
  const [state, setState] = useState<GameState | null>(null);
  const [seat, setSeat] = useState<number | null>(null);
  const [roomId, setRoomId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>("idle");
  const [messages, setMessages] = useState<ChatBroadcast[]>([]);
  const [rankedResults, setRankedResults] = useState<RankedMessagesRankedResultEntry[] | null>(null);
  const [resumeUnavailable, setResumeUnavailable] = useState(false);
  // Queue has no server ack: track locally until a game arrives, an error, or the player cancels.
  const [searching, setSearching] = useState(false);

  const send = useCallback((payload: unknown) => {
    wsRef.current?.send(JSON.stringify(payload));
  }, []);

  const ensureSocket = useCallback((onReady: () => void) => {
    const existing = wsRef.current;
    if (existing && existing.readyState === WebSocket.OPEN) {
      onReady();
      return;
    }
    setStatus("connecting");
    setError(null);
    const ws = new WebSocket(urlRef.current ?? gameWsUrl());
    wsRef.current = ws;
    ws.onopen = () => {
      if (wsRef.current !== ws) return;
      setStatus("open");
      onReady();
    };
    ws.onclose = () => {
      // A superseded socket (e.g. the one suspended by mobile backgrounding) can report its close
      // after its replacement is open; it must not flip the live connection to "closed".
      if (wsRef.current !== ws) {
        intentionalCloseRef.current = false;
        return;
      }
      if (intentionalCloseRef.current) {
        intentionalCloseRef.current = false;
        return; // handler-driven handoff: it reopens the socket itself
      }
      setStatus("closed");
      if (searchingRef.current && lastEnqueueRef.current && !requeuedRef.current) {
        // Unwanted drop mid-search: one re-register attempt onto a surviving pod, then give up (no loop if the server is down).
        requeuedRef.current = true;
        const { name, size, ranked, gameType } = lastEnqueueRef.current;
        urlRef.current = null;
        setTimeout(() => {
          connectRef.current(() =>
            send({ type: "enqueueMatchmaking", name, size, ranked, gameType, token: tokenRef.current }),
          );
        }, 1000);
      } else {
        setSearching(false);
      }
    };
    ws.onerror = () => {
      setError("Connection error — is the server running?");
      setSearching(false);
    };
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        setError("Received a malformed message from the server.");
        return;
      }
      if (msg.type === "joined") {
        setSeat(msg.seat);
        setRoomId(msg.roomId);
        setSearching(false);
        setResumeUnavailable(false);
      } else if (msg.type === "error") {
        setError(msg.message);
        setSearching(false);
      } else if (msg.type === "state") {
        setState(msg as GameState);
        // A rejected move leaves the state unchanged, so any new state means the error is stale.
        setError(null);
        setSearching(false);
        // A fresh state proves a live session: clear any resumeUnavailable left armed by an earlier resume.
        setResumeUnavailable(false);
      } else if (msg.type === "chat") {
        setMessages((prev) => [...prev, msg as ChatBroadcast]);
      } else if (msg.type === "rankedResult") {
        setRankedResults(msg.entries as RankedMessagesRankedResultEntry[]);
      } else if (msg.type === "resumeUnavailable") {
        setResumeUnavailable(true);
      } else if (msg.type === "redirect") {
        // Game lives on another pod: reconnect there and replay the resume.
        urlRef.current = buildPodWsUrl(gameWsUrl(), msg.pod);
        const token = resumeTokenRef.current;
        intentionalCloseRef.current = true;
        try {
          ws.close();
        } catch {
          // socket already closing; the fresh connect below is what matters
        }
        connectRef.current(() => send({ type: "resume", resumeToken: token, token: tokenRef.current }));
      } else if (msg.type === "matched") {
        // Matchmaking formed a table; the server sends the reserved seat's resume token. Reconnect to
        // another pod only when `pod` differs; the "local" sentinel (single instance) claims the seat
        // on the current socket, since off-cluster /pod/<pod> routes nowhere.
        resumeTokenRef.current = msg.resumeToken;
        if (msg.pod && msg.pod !== "local") {
          urlRef.current = buildPodWsUrl(gameWsUrl(), msg.pod);
          intentionalCloseRef.current = true;
          try {
            ws.close();
          } catch {
            // socket already closing; the fresh connect below is what matters
          }
          connectRef.current(() => send({ type: "resume", resumeToken: msg.resumeToken, token: tokenRef.current }));
        } else {
          send({ type: "resume", resumeToken: msg.resumeToken, token: tokenRef.current });
        }
      }
    };
  }, [send]);

  useEffect(() => {
    connectRef.current = ensureSocket;
  }, [ensureSocket]);

  // Ref mirror of `searching` so onclose can tell a mid-search drop without waiting for a re-render.
  useEffect(() => {
    searchingRef.current = searching;
  }, [searching]);

  const setAuthToken = useCallback((token: string | null) => {
    tokenRef.current = token;
  }, []);

  const createRoom = useCallback(
    (name: string, playerCount: number, variant: string, gameType: GameType = "BARBU", timer = true) =>
      ensureSocket(() => send({ type: "createRoom", name, playerCount, variant, gameType, timer, token: tokenRef.current })),
    [ensureSocket, send],
  );

  const join = useCallback(
    (name: string, code: string) =>
      ensureSocket(() => send({ type: "join", name, roomId: code.toUpperCase(), token: tokenRef.current })),
    [ensureSocket, send],
  );

  const quickMatch = useCallback(
    (name: string, size: number, ranked = false, gameType: GameType = "BARBU") => {
      lastEnqueueRef.current = { name, size, ranked, gameType };
      requeuedRef.current = false;
      searchingRef.current = true;
      setSearching(true);
      ensureSocket(() => send({ type: "enqueueMatchmaking", name, size, ranked, gameType, token: tokenRef.current }));
    },
    [ensureSocket, send],
  );

  const cancelMatch = useCallback(() => {
    lastEnqueueRef.current = null;
    searchingRef.current = false;
    send({ type: "cancelMatchmaking" });
    setSearching(false);
  }, [send]);

  const resume = useCallback(
    (resumeToken: string | null) => {
      resumeTokenRef.current = resumeToken;
      ensureSocket(() => send({ type: "resume", resumeToken, token: tokenRef.current }));
    },
    [ensureSocket, send],
  );

  const addBot = useCallback(() => send({ type: "addBot" }), [send]);
  const renameBot = useCallback((seat: number, name: string) => send({ type: "renameBot", seat, name }), [send]);
  const leave = useCallback(() => {
    send({ type: "leave" });
    setState(null);
    setSeat(null);
    setRoomId(null);
    setError(null);
    setMessages([]);
  }, [send]);
  const start = useCallback(() => send({ type: "start" }), [send]);
  const play = useCallback((move: MoveT | RamiMove) => send({ type: "play", move }), [send]);
  const castStopVote = useCallback((stop: boolean) => send({ type: "castStopVote", stop }), [send]);
  const castPauseVote = useCallback((pause: boolean) => send({ type: "castPauseVote", pause }), [send]);
  const castRematchVote = useCallback((rematch: boolean) => send({ type: "castRematchVote", rematch }), [send]);
  const resumeGame = useCallback(() => send({ type: "resumeGame" }), [send]);
  const sendChat = useCallback((text: string) => send({ type: "chat", text }), [send]);

  return { state, seat, roomId, error, status, messages, rankedResults, resumeUnavailable, searching, setAuthToken, createRoom, join, quickMatch, cancelMatch, resume, addBot, renameBot, leave, start, play, castStopVote, castPauseVote, castRematchVote, resumeGame, sendChat };
}
