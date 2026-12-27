import { MailThrottledError } from './connector';

export type FetchFn = typeof fetch;

/** The Google web addresses used. Tests point these at a fake Google (`fake-gmail.ts`). */
export interface GoogleEndpoints {
  authUrl: string;
  tokenUrl: string;
  /** The Gmail API, up to and including `/gmail/v1`. */
  apiBase: string;
}

export const GOOGLE_ENDPOINTS: GoogleEndpoints = {
  authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  apiBase: 'https://gmail.googleapis.com/gmail/v1',
};

export const GOOGLE_ENDPOINTS_TOKEN = Symbol('GOOGLE_ENDPOINTS');

/**
 * The one permission asked for: read and change mail (mark as read) and send, for the mailbox
 * the admin signs in as. It is not "full access to the account" (mail.google.com) and has
 * nothing to do with Drive, Calendar or other people's mailboxes.
 */
export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';

/** The Google Cloud app (OAuth client) and the refresh token for the support mailbox. */
export interface GoogleSettings {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** The mailbox the admin signed in as; mail is only read and sent when it is the support mailbox. */
  connectedAddress?: string | null;
}

/** Google no longer accepts the saved sign-in: an admin has to connect the mailbox again. */
export class GoogleAuthError extends Error {
  constructor(detail: string) {
    super(
      `Google no longer accepts the saved sign-in for the support mailbox (${detail}). ` +
        'In Admin, SSO Provider, click Reconnect and sign in as the support mailbox again. ' +
        'This happens when the mailbox’s password is changed, access for the app is removed, ' +
        'or the app’s client secret was changed in Google Cloud.',
    );
    this.name = 'GoogleAuthError';
  }
}

/** Google refused or could not do something; `status` is the HTTP status. */
export class GoogleError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'GoogleError';
  }
}

interface TokenBody {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

async function tokenRequest(
  endpoints: GoogleEndpoints,
  fetchFn: FetchFn,
  form: Record<string, string>,
): Promise<TokenBody> {
  const response = await fetchFn(endpoints.tokenUrl, {
    method: 'POST',
    body: new URLSearchParams(form),
  });
  let body: TokenBody = {};
  try {
    body = (await response.json()) as TokenBody;
  } catch {
    // Not JSON.
  }
  if (response.ok && body.access_token) return body;
  // The description never contains a secret; keep only its first line.
  const detail = body.error_description?.split('\n')[0] ?? body.error ?? String(response.status);
  if (response.status === 429 || response.status >= 500) {
    throw new MailThrottledError(60, `Google could not sign the app in right now (${detail}).`);
  }
  if (form.grant_type === 'refresh_token') throw new GoogleAuthError(detail);
  throw new GoogleError(`Google refused the sign-in: ${detail}`, response.status);
}

/** The address a person is sent to so they can sign in as the support mailbox. */
export function authorizationUrl(
  endpoints: GoogleEndpoints,
  input: {
    clientId: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
    /** Suggests the mailbox on Google's sign-in page (a hint, not a limit). */
    loginHint?: string | null;
  },
): string {
  const url = new URL(endpoints.authUrl);
  url.search = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: 'code',
    scope: GMAIL_SCOPE,
    // offline + consent make Google hand out a refresh token every time.
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'false',
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: 'S256',
    ...(input.loginHint ? { login_hint: input.loginHint } : {}),
  }).toString();
  return url.toString();
}

/** Swaps the one-time code Google sent back for a refresh token. */
export async function exchangeCode(
  endpoints: GoogleEndpoints,
  input: {
    clientId: string;
    clientSecret: string;
    code: string;
    verifier: string;
    redirectUri: string;
  },
  fetchFn: FetchFn = fetch,
): Promise<{ refreshToken: string; accessToken: string }> {
  const body = await tokenRequest(endpoints, fetchFn, {
    client_id: input.clientId,
    client_secret: input.clientSecret,
    code: input.code,
    code_verifier: input.verifier,
    redirect_uri: input.redirectUri,
    grant_type: 'authorization_code',
  });
  if (!body.refresh_token) {
    throw new GoogleError(
      'Google did not give a long-lasting sign-in. Remove SupportMain under the mailbox’s ' +
        'Google Account, Security, Third-party access, then connect again.',
      400,
    );
  }
  return { refreshToken: body.refresh_token, accessToken: body.access_token! };
}

/** The mailbox's short-lived access token, made from the saved refresh token and reused until it expires. */
export class GoogleToken {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly settings: GoogleSettings,
    private readonly endpoints: GoogleEndpoints = GOOGLE_ENDPOINTS,
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  /** Forgets the access token, so the next call asks for a fresh one. */
  reset(): void {
    this.token = null;
  }

  async get(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const body = await tokenRequest(this.endpoints, this.fetchFn, {
      client_id: this.settings.clientId,
      client_secret: this.settings.clientSecret,
      refresh_token: this.settings.refreshToken,
      grant_type: 'refresh_token',
    });
    this.token = {
      value: body.access_token!,
      expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000,
    };
    return this.token.value;
  }
}

const RATE_REASONS = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'backendError',
  'quotaExceeded',
  'dailyLimitExceeded',
]);

/** A small Gmail API client: signs requests and turns throttling and errors into clear failures. */
export class GoogleClient {
  private readonly token: GoogleToken;

  constructor(
    settings: GoogleSettings,
    private readonly endpoints: GoogleEndpoints = GOOGLE_ENDPOINTS,
    private readonly fetchFn: FetchFn = fetch,
  ) {
    this.token = new GoogleToken(settings, endpoints, fetchFn);
  }

  async request(
    method: 'GET' | 'POST',
    path: string,
    options: { json?: unknown; query?: Record<string, string | string[]> } = {},
  ): Promise<Response> {
    const url = new URL(`${this.endpoints.apiBase}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      for (const v of Array.isArray(value) ? value : [value]) url.searchParams.append(key, v);
    }
    for (let attempt = 0; ; attempt++) {
      const response = await this.fetchFn(url, {
        method,
        headers: {
          authorization: `Bearer ${await this.token.get()}`,
          ...(options.json === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: options.json === undefined ? undefined : JSON.stringify(options.json),
      });
      if (response.ok) return response;
      // A 401 may only be an access token Google has dropped early: ask for a fresh one once.
      if (response.status === 401 && attempt === 0) {
        this.token.reset();
        continue;
      }
      throw await this.failure(response);
    }
  }

  private async failure(response: Response): Promise<Error> {
    let detail = String(response.status);
    let reason = '';
    let message = '';
    try {
      const body = (await response.json()) as {
        error?: { message?: string; status?: string; errors?: { reason?: string }[] };
      };
      reason = body.error?.errors?.[0]?.reason ?? '';
      message = body.error?.message ?? '';
      detail = `${response.status} ${body.error?.status ?? reason} ${message}`.trim();
    } catch {
      // Not JSON.
    }
    if (
      response.status === 429 ||
      response.status === 503 ||
      response.status === 504 ||
      (response.status === 403 && RATE_REASONS.has(reason))
    ) {
      // Gmail often puts the time in the message ("Retry after 2026-01-01T10:00:00.000Z").
      const header = Number(response.headers.get('retry-after'));
      const at = /Retry after (\d{4}-\d\d-\d\dT[\d:.]+Z)/i.exec(message)?.[1];
      const until = at ? Math.ceil((Date.parse(at) - Date.now()) / 1000) : NaN;
      const wait = Number.isFinite(header) && header > 0 ? header : until;
      return new MailThrottledError(
        Number.isFinite(wait) && wait > 0 ? Math.min(wait, 86_400) : 60,
        `Google asked us to slow down (${response.status}).`,
      );
    }
    if (response.status === 401) return new GoogleAuthError(detail);
    return new GoogleError(`Google refused the request: ${detail}`, response.status);
  }

  async json<T>(
    method: 'GET' | 'POST',
    path: string,
    options: { json?: unknown; query?: Record<string, string | string[]> } = {},
  ): Promise<T> {
    return (await (await this.request(method, path, options)).json()) as T;
  }
}
