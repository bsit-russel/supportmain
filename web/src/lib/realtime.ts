import type { RealtimePresence } from '@supportmain/shared';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { inBackground } from '@/lib/api';

/**
 * The live connection to the server (Socket.IO). It never counts as activity for the idle
 * sign-out: the server checks the session without refreshing it, and refreshes the page makes
 * because of a live update are marked as background (see inBackground).
 */
let socket: Socket | null = null;

/** The connection, opened on first use (a page can ask for it before the shell has). */
function ensureSocket(): Socket {
  return (socket ??= io({
    path: '/api/socket.io',
    transports: ['websocket'],
    withCredentials: true,
  }));
}

/** Opens the connection while someone is signed in, and closes it when they leave. */
export function useRealtime(): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    const s = ensureSocket();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refreshSoon = (keys: string[]) => {
      clearTimeout(timer);
      // Several changes close together refresh once.
      timer = setTimeout(() => refresh(queryClient, keys), 400);
    };
    s.on('tickets:changed', () => refreshSoon(['tickets', 'pool-count']));
    s.on('notification:new', () => refresh(queryClient, ['notifications']));
    // The session ended (signed out elsewhere, or timed out): ask who is signed in, which
    // shows the sign-in page with the reason.
    s.on('session:ended', () => void queryClient.invalidateQueries({ queryKey: ['me'] }));
    // The server closed this connection because the person it was opened for changed (view
    // as, stop viewing as): open it again as the current person.
    s.on('disconnect', (reason) => {
      if (reason === 'io server disconnect') s.connect();
    });
    s.on('connect_error', (error) => {
      if (error.message === 'not signed in') {
        s.disconnect();
        void queryClient.invalidateQueries({ queryKey: ['me'] });
      }
    });
    // After a break in the connection, anything could have been missed.
    s.io.on('reconnect', () => refreshSoon(['tickets', 'pool-count', 'notifications']));
    return () => {
      clearTimeout(timer);
      s.removeAllListeners();
      s.close();
      if (socket === s) socket = null;
    };
  }, [queryClient]);
}

/** Opens the connection again, as whoever is signed in now (after viewing as someone). */
export function reconnectRealtime(): void {
  socket?.disconnect().connect();
}

function refresh(queryClient: QueryClient, keys: string[]) {
  void inBackground(() =>
    Promise.all(keys.map((key) => queryClient.invalidateQueries({ queryKey: [key] }))),
  );
}

interface PresenceEvent {
  ticketId: string;
  viewers: RealtimePresence[];
}

/**
 * Who else has this ticket open (and who is typing a reply). Tells the server this person
 * has it open for as long as the page is shown.
 */
export function useTicketPresence(ticketId: string, myId: string, enabled: boolean) {
  const [viewers, setViewers] = useState<RealtimePresence[]>([]);
  useEffect(() => {
    if (!enabled) return;
    const s = ensureSocket();
    const onPresence = (e: PresenceEvent) => {
      if (e.ticketId === ticketId) setViewers(e.viewers);
    };
    const open = () => s.emit('ticket:open', ticketId, (v: RealtimePresence[]) => setViewers(v));
    s.on('ticket:presence', onPresence);
    s.on('connect', open);
    if (s.connected) open();
    return () => {
      s.off('ticket:presence', onPresence);
      s.off('connect', open);
      if (s.connected) s.emit('ticket:close', ticketId);
      setViewers([]);
    };
  }, [ticketId, enabled]);
  return viewers.filter((v) => v.userId !== myId);
}

/** Tells the server whether this person is typing a reply or note on the ticket. */
export function setReplying(ticketId: string, replying: boolean): void {
  if (socket?.connected) socket.emit('ticket:replying', ticketId, replying);
}

/** "Sam is also viewing this ticket", "Sam and Lee are replying", and so on. */
export function presenceMessage(others: RealtimePresence[]): string | null {
  if (!others.length) return null;
  const names = (list: RealtimePresence[]) =>
    list.length <= 2
      ? list.map((v) => v.name).join(' and ')
      : `${list[0]!.name} and ${list.length - 1} others`;
  const replying = others.filter((v) => v.replying);
  if (replying.length) {
    const rest = others.filter((v) => !v.replying);
    return `${names(replying)} ${replying.length === 1 ? 'is' : 'are'} replying to this ticket right now.${
      rest.length ? ` ${names(rest)} ${rest.length === 1 ? 'is' : 'are'} also viewing it.` : ''
    }`;
  }
  return `${names(others)} ${others.length === 1 ? 'is' : 'are'} also viewing this ticket.`;
}
