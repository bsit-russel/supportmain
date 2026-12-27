import type { QuickTimer, QuickTimerResponse } from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlarmClock, Pause, Play, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api, inBackground } from '@/lib/api';
import { formatRemaining, nextAlarm } from './quick-time';

const KEY = ['quick-timer'];
const PRESETS = [5, 10, 15];

/**
 * The quick timer or alarm: one per person, for quick use
 * rather than organising the day. It is kept on the server so it follows them, and when it rings
 * they get a bell notification (with the chime) and a push message, even with the tab closed.
 */
export function TimerModule() {
  const queryClient = useQueryClient();
  const [error, setError] = useState<Error | null>(null);
  const [minutes, setMinutes] = useState('');
  const [alarmAt, setAlarmAt] = useState('');
  // The gap between the server's clock and this computer's, so the count is right on a wrong clock.
  const [offset, setOffset] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  const query = useQuery({
    queryKey: KEY,
    queryFn: async () => {
      const res = await api<QuickTimerResponse>('/quick-timer');
      if (res.timer) {
        setOffset(new Date(res.timer.serverNow).getTime() - Date.now());
        setNow(Date.now());
      }
      return res;
    },
  });
  const timer: QuickTimer | null = query.data?.timer ?? null;

  const change = useMutation({
    mutationFn: (call: () => Promise<QuickTimerResponse | void>) => call(),
    onSuccess: (res) => {
      setError(null);
      queryClient.setQueryData(KEY, res ?? { timer: null });
      if (res?.timer) {
        setOffset(new Date(res.timer.serverNow).getTime() - Date.now());
        setNow(Date.now());
      }
    },
    onError: (e: Error) => setError(e),
  });
  const send = (path: string, method: string, body?: unknown) => () =>
    api<QuickTimerResponse>(`/quick-timer${path}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const start = (seconds: number) => change.mutate(send('', 'PUT', { kind: 'countdown', seconds }));

  const running = timer?.state === 'running';
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [running]);

  const left =
    timer?.state === 'paused'
      ? (timer.remainingMs ?? 0)
      : timer?.firesAt
        ? new Date(timer.firesAt).getTime() - (now + offset)
        : 0;
  // Once it reaches zero, ask the server whether it has rung.
  const wasRunning = useRef(false);
  const rang = running && left <= 0;
  useEffect(() => {
    if (rang && !wasRunning.current) {
      wasRunning.current = true;
      void inBackground(() => query.refetch());
    }
    if (!rang) wasRunning.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rang]);

  // While it runs, ask the server now and then (as a background request, so it never counts as
  // activity and an unattended tab still signs out).
  const refetchTimer = query.refetch;
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => {
      if (!document.hidden) void inBackground(() => refetchTimer());
    }, 10_000);
    return () => clearInterval(id);
  }, [running, refetchTimer]);

  const minutesValue = Number(minutes);
  const customOk = Number.isFinite(minutesValue) && minutesValue >= 1 && minutesValue <= 1440;
  const alarmDate = nextAlarm(new Date(), alarmAt);

  if (query.isError) return <FormError error={query.error} />;
  if (query.isPending) return <p className="text-sm text-muted-foreground">Loading…</p>;

  if (timer) {
    const done = timer.state === 'done' || rang;
    return (
      <div className="grid h-full content-center justify-items-center gap-2 text-center">
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <AlarmClock className="size-3.5" aria-hidden />
          {timer.kind === 'alarm' ? 'Alarm' : 'Timer'}
          {timer.state === 'paused' ? ' (paused)' : ''}
        </span>
        {done ? (
          <p className="text-2xl font-semibold">
            {timer.kind === 'alarm' ? 'Alarm!' : "Time's up"}
          </p>
        ) : timer.kind === 'alarm' && timer.firesAt ? (
          <>
            <p className="text-4xl font-semibold tabular-nums">
              {new Date(timer.firesAt).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
                hour12: false,
              })}
            </p>
            <p className="text-xs text-muted-foreground">in {formatRemaining(left)}</p>
          </>
        ) : (
          <p className="text-4xl font-semibold tabular-nums" aria-live="off">
            {formatRemaining(left)}
          </p>
        )}
        <div className="flex gap-1">
          {timer.state === 'running' && timer.kind === 'countdown' && !done && (
            <Button
              variant="outline"
              size="sm"
              disabled={change.isPending}
              onClick={() => change.mutate(send('/pause', 'POST'))}
            >
              <Pause /> Pause
            </Button>
          )}
          {timer.state === 'paused' && (
            <Button
              variant="outline"
              size="sm"
              disabled={change.isPending}
              onClick={() => change.mutate(send('/resume', 'POST'))}
            >
              <Play /> Resume
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={change.isPending}
            onClick={() =>
              change.mutate(async () => {
                await api('/quick-timer', { method: 'DELETE' });
              })
            }
          >
            <X /> {done ? 'Dismiss' : 'Cancel'}
          </Button>
        </div>
        <FormError error={error} />
      </div>
    );
  }

  return (
    <div className="grid h-full content-center justify-items-center gap-2">
      <div className="flex flex-wrap items-center justify-center gap-1">
        {PRESETS.map((m) => (
          <Button
            key={m}
            variant="outline"
            size="sm"
            disabled={change.isPending}
            onClick={() => start(m * 60)}
          >
            {m} min
          </Button>
        ))}
      </div>
      <form
        className="flex items-center justify-center gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          if (customOk) start(Math.round(minutesValue * 60));
        }}
      >
        <Input
          type="number"
          min={1}
          max={1440}
          inputMode="numeric"
          aria-label="Minutes"
          placeholder="Minutes"
          className="w-24"
          value={minutes}
          onChange={(e) => setMinutes(e.target.value)}
        />
        <Button type="submit" size="sm" disabled={!customOk || change.isPending}>
          <Play /> Start
        </Button>
      </form>
      <form
        className="flex items-center justify-center gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          if (alarmDate)
            change.mutate(send('', 'PUT', { kind: 'alarm', at: alarmDate.toISOString() }));
        }}
      >
        <Input
          type="time"
          aria-label="Alarm at"
          className="w-28"
          value={alarmAt}
          onChange={(e) => setAlarmAt(e.target.value)}
        />
        <Button type="submit" size="sm" disabled={!alarmDate || change.isPending}>
          <AlarmClock /> Alarm
        </Button>
      </form>
      <FormError error={error} />
    </div>
  );
}
