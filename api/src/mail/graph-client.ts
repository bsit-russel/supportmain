import type { AppConfig } from '../config/config';
import { MailThrottledError } from './connector';

export type FetchFn = typeof fetch;
export type MicrosoftSettings = NonNullable<AppConfig['microsoft']>;

/** The app's own access token for Microsoft Graph, fetched when needed and reused until it expires. */
export class GraphToken {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly settings: MicrosoftSettings,
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  async get(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const { tenantId, clientId, clientSecret } = this.settings;
    const response = await this.fetchFn(
      `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`,
      {
        method: 'POST',
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          scope: 'https://graph.microsoft.com/.default',
          grant_type: 'client_credentials',
        }),
      },
    );
    const body = (await response.json()) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!response.ok || !body.access_token) {
      // The description never contains the secret; keep only its first line.
      const detail = body.error_description?.split('\n')[0] ?? body.error ?? response.status;
      throw new Error(`Microsoft 365 refused the app's sign-in: ${detail}`);
    }
    this.token = {
      value: body.access_token,
      expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000,
    };
    return this.token.value;
  }
}

const GRAPH = 'https://graph.microsoft.com/v1.0';

/** Microsoft refused or could not do something; `status` is the HTTP status. */
export class GraphError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'GraphError';
  }
}

/** A small Microsoft Graph client: signs requests, and turns throttling and errors into clear failures. */
export class GraphClient {
  private readonly token: GraphToken;

  constructor(
    settings: MicrosoftSettings,
    private readonly fetchFn: FetchFn = fetch,
  ) {
    this.token = new GraphToken(settings, fetchFn);
  }

  async request(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    options: { json?: unknown; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const response = await this.fetchFn(path.startsWith('http') ? path : `${GRAPH}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${await this.token.get()}`,
        ...(options.json === undefined ? {} : { 'content-type': 'application/json' }),
        ...options.headers,
      },
      body: options.json === undefined ? undefined : JSON.stringify(options.json),
    });
    if (response.ok) return response;
    if (response.status === 429 || response.status === 503 || response.status === 504) {
      const wait = Number(response.headers.get('retry-after'));
      throw new MailThrottledError(
        Number.isFinite(wait) && wait > 0 ? Math.min(wait, 3600) : 60,
        `Microsoft 365 asked us to slow down (${response.status}).`,
      );
    }
    let detail = String(response.status);
    try {
      const body = (await response.json()) as { error?: { code?: string; message?: string } };
      detail = `${response.status} ${body.error?.code ?? ''} ${body.error?.message ?? ''}`.trim();
    } catch {
      // Not JSON.
    }
    throw new GraphError(`Microsoft 365 refused the request: ${detail}`, response.status);
  }

  async json<T>(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    json?: unknown,
    headers?: Record<string, string>,
  ): Promise<T> {
    const response = await this.request(method, path, { json, headers });
    return (await response.json()) as T;
  }
}
