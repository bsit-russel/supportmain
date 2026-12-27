/** An error response from the API, with the message it gave (safe to show to the user). */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** A machine-readable reason some errors carry, for example 'account_disabled'. */
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

let lastTouch = Date.now();
let background = 0;

/**
 * Runs a refresh the page makes by itself (after a live update arrives), so the server
 * answers it without counting it as activity: an unattended tab must still time out. It
 * stays marked until every part of the refresh (later pages, retries) has finished.
 */
export async function inBackground(work: () => Promise<unknown>): Promise<void> {
  background++;
  try {
    await work();
  } catch {
    // A failed refresh is shown by the page itself.
  } finally {
    background--;
  }
}

/**
 * When the server last saw a request from this page that counts as activity (any request
 * that was answered, apart from the idle check). The idle timer counts from here.
 */
export function lastServerTouch(): number {
  return lastTouch;
}

/** Calls the API (served under /api on the same address) and returns the JSON reply. */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  const wasBackground = background > 0;
  try {
    response = await fetch(`/api${path}`, {
      ...init,
      credentials: 'same-origin',
      // JSON for text bodies; form data (file uploads) sets its own type.
      headers: {
        ...(typeof init.body === 'string' ? { 'content-type': 'application/json' } : {}),
        ...(wasBackground ? { 'x-sm-background': '1' } : {}),
        ...init.headers,
      },
    });
  } catch {
    throw new ApiError(0, 'SupportMain could not be reached. Check your connection and try again.');
  }
  // The idle check doesn't count as activity on the server, so it doesn't here either.
  if (response.status !== 401 && path !== '/auth/idle' && !wasBackground) lastTouch = Date.now();
  if (!response.ok) {
    let message = 'Something went wrong. Please try again.';
    let code: string | undefined;
    try {
      const body = (await response.json()) as { message?: unknown; code?: unknown };
      if (typeof body.message === 'string') message = body.message;
      if (typeof body.code === 'string') code = body.code;
    } catch {
      // Not JSON: keep the general message.
    }
    throw new ApiError(response.status, message, code);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}
