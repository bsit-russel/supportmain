import { api, ApiError } from '@/lib/api';

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/** Whether this browser can receive push messages while SupportMain is closed. */
export function pushSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof PushManager !== 'undefined' &&
    typeof Notification !== 'undefined' &&
    window.isSecureContext
  );
}

function keyBytes(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = (base64Url + '='.repeat((4 - (base64Url.length % 4)) % 4))
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const raw = atob(padded);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** The browser's current push subscription on this device, if any. */
export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration('/');
  return (await registration?.pushManager.getSubscription()) ?? null;
}

/** Asks permission, subscribes this browser, and tells the server. */
export async function enablePush(publicKey: string): Promise<void> {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error('The browser blocked notifications. Allow them for this site, then try again.');
  }
  let registration: ServiceWorkerRegistration;
  try {
    registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
  } catch (error) {
    throw new ApiError(
      0,
      `The browser would not start SupportMain's background helper (${describe(error)}). This usually means it does not trust this site's certificate.`,
    );
  }
  let sub: PushSubscription;
  try {
    sub =
      (await registration.pushManager.getSubscription()) ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes(publicKey),
      }));
  } catch (error) {
    throw new ApiError(
      0,
      `The browser could not sign up for alerts (${describe(error)}). It needs to reach its own push service (Google for Chrome and Edge, Mozilla for Firefox).`,
    );
  }
  await api<void>('/notifications/push/subscribe', {
    method: 'POST',
    body: JSON.stringify(sub.toJSON()),
  });
}

/** Stops push messages on this browser. */
export async function disablePush(): Promise<void> {
  const sub = await currentSubscription();
  if (!sub) return;
  await api<void>('/notifications/push/unsubscribe', {
    method: 'POST',
    body: JSON.stringify({ endpoint: sub.endpoint }),
  });
  await sub.unsubscribe();
}
