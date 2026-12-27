import { quietly, usePresenceLog } from '@/lib/presence';
import type { DesktopDeviceView, DesktopPairCode } from '@supportmain/shared';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';

const DEVICES_KEY = ['desktop-devices'];

/**
 * Settings, Desktop app: pair the small desktop companion
 * that shows notifications and your status. The work itself stays in the browser.
 */
export function DesktopSettings() {
  const queryClient = useQueryClient();
  const devices = useQuery({
    queryKey: DEVICES_KEY,
    queryFn: () => quietly<DesktopDeviceView[]>('/desktop/devices'),
    refetchInterval: (q) => (q.state.data && q.state.data.length > 0 ? 15_000 : false),
  });
  const code = useMutation({
    mutationFn: () => api<DesktopPairCode>('/desktop/devices/pair-code', { method: 'POST' }),
  });
  const unpair = useMutation({
    mutationFn: (id: string) => api<void>(`/desktop/devices/${id}`, { method: 'DELETE' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: DEVICES_KEY }),
  });
  const statusLog = usePresenceLog(true);
  const [copied, setCopied] = useState(false);
  async function copyCode(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Copying is blocked in some browsers; the code stays on screen to type.
    }
  }
  const expires = code.data
    ? new Date(code.data.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '';
  return (
    <section className="grid gap-2.5" aria-labelledby="settings-desktop">
      <h2 id="settings-desktop" className="text-lg font-medium">
        Desktop app
      </h2>
      <p className="text-sm text-muted-foreground">
        The SupportMain desktop app sits in your system tray. It shows a pop-up when something needs
        you, and keeps your status up to date: Online, Away when your computer is locked, its screen
        is off or it is idle, and Offline when it is closed. You do your work here in the browser.
      </p>
      <div className="grid gap-2 rounded-md border p-2">
        <p className="text-sm font-medium">Pair this computer</p>
        <ol className="list-decimal pl-5 text-sm text-muted-foreground">
          <li>
            Install and open the SupportMain desktop app. On Linux, we recommend having a keyring
            (GNOME Keyring or KWallet): without one the app keeps its login in a protected file,
            which works but is less secure.
          </li>
          <li>
            Click <strong>Get a pairing code</strong> below, then type the code into the app.
          </li>
        </ol>
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={() => code.mutate()} disabled={code.isPending}>
            Get a pairing code
          </Button>
          {code.data && (
            <p className="text-sm">
              <button
                type="button"
                title="Click to copy"
                className="rounded-md border bg-muted px-2 py-1 font-mono text-lg tracking-widest"
                onClick={() => void copyCode(code.data.code)}
              >
                {code.data.code}
              </button>{' '}
              <Button variant="outline" size="sm" onClick={() => void copyCode(code.data.code)}>
                {copied ? 'Copied' : 'Copy'}
              </Button>{' '}
              <span className="text-muted-foreground">works once, until {expires}</span>
            </p>
          )}
        </div>
        <FormError error={code.error} />
      </div>
      <div className="grid gap-1">
        <p className="text-sm font-medium">Your paired computers</p>
        {devices.data?.length === 0 && (
          <p className="text-sm text-muted-foreground">No computers are paired yet.</p>
        )}
        <ul className="grid gap-1">
          {devices.data?.map((d) => (
            <li key={d.id} className="flex items-center gap-2 rounded-md border p-2 text-sm">
              <span className="flex-1">
                <span className="font-medium">{d.name}</span>{' '}
                <span className="text-muted-foreground">
                  {d.online
                    ? '· running now'
                    : d.lastSeenAt
                      ? `· last seen ${new Date(d.lastSeenAt).toLocaleString()}`
                      : '· not seen yet'}
                </span>
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={unpair.isPending}
                onClick={() => unpair.mutate(d.id)}
              >
                Unpair
              </Button>
            </li>
          ))}
        </ul>
        <FormError error={devices.error ?? unpair.error} />
      </div>
      <div className="grid gap-1">
        <p className="text-sm font-medium">Your recent status changes</p>
        <p className="text-xs text-muted-foreground">
          The last 10, kept in memory only and cleared when the server restarts. Handy for checking
          that your computer reports Away and active correctly.
        </p>
        {statusLog.data?.length === 0 && (
          <p className="text-sm text-muted-foreground">Nothing yet.</p>
        )}
        <ul className="grid gap-0.5 text-sm">
          {statusLog.data?.map((entry) => (
            <li key={entry.at + entry.text}>
              <span className="font-mono text-xs text-muted-foreground">
                {new Date(entry.at).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                })}
              </span>{' '}
              {entry.text}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
