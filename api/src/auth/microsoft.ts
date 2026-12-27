import * as oidc from 'openid-client';
import type { AppConfig } from '../config/config';

/** Short-lived cookie holding the random values of one Microsoft sign-in attempt. */
export const MICROSOFT_ATTEMPT_COOKIE = 'sm_ms_signin';
export const MICROSOFT_ATTEMPT_MINUTES = 10;

interface Attempt {
  state: string;
  nonce: string;
  verifier: string;
  /** 'reauth' asks Microsoft for a fresh password sign-in to confirm a risky step. */
  purpose?: 'signin' | 'reauth';
}

export interface MicrosoftIdentity {
  /** The address to match against SupportMain users. */
  email: string;
  /** Whether this was a normal sign-in or a fresh confirmation of a signed-in person. */
  purpose: 'signin' | 'reauth';
  /** Authentication methods Microsoft reports (used for the MFA check in a later task). */
}

/**
 * Sign in with Microsoft (OpenID Connect, authorisation code flow with PKCE), for the one
 * Entra tenant in the settings. Only people in that tenant can sign in, and only when a
 * SupportMain user with the same email address exists.
 */
export class MicrosoftSignIn {
  private configuration: Promise<oidc.Configuration> | null = null;

  constructor(
    private readonly settings: NonNullable<AppConfig['microsoft']>,
    private readonly deskHost: string,
  ) {}

  get redirectUri(): string {
    return `https://${this.deskHost}/api/auth/microsoft/callback`;
  }

  /** Microsoft's published settings for the tenant, fetched once and kept. */
  private oidcConfig(): Promise<oidc.Configuration> {
    if (!this.configuration) {
      const { tenantId, clientId, clientSecret } = this.settings;
      this.configuration = oidc
        .discovery(
          new URL(`https://login.microsoftonline.com/${tenantId}/v2.0`),
          clientId,
          clientSecret,
        )
        .catch((error: unknown) => {
          this.configuration = null; // Try again next time.
          throw error;
        });
    }
    return this.configuration;
  }

  /** Starts a sign-in: returns where to send the browser, and the cookie to remember it by. */
  async start(purpose: 'signin' | 'reauth' = 'signin'): Promise<{ url: string; cookie: string }> {
    const attempt: Attempt = {
      state: oidc.randomState(),
      nonce: oidc.randomNonce(),
      verifier: oidc.randomPKCECodeVerifier(),
      purpose,
    };
    const url = oidc.buildAuthorizationUrl(await this.oidcConfig(), {
      redirect_uri: this.redirectUri,
      scope: 'openid profile email',
      response_type: 'code',
      code_challenge: await oidc.calculatePKCECodeChallenge(attempt.verifier),
      code_challenge_method: 'S256',
      state: attempt.state,
      nonce: attempt.nonce,
      // A confirmation must be a fresh sign-in, never a reused Microsoft session.
      ...(purpose === 'reauth' ? { prompt: 'login', max_age: '0' } : { prompt: 'select_account' }),
    });
    return {
      url: url.href,
      cookie: Buffer.from(JSON.stringify(attempt)).toString('base64url'),
    };
  }

  /**
   * Finishes a sign-in when Microsoft sends the browser back. Checks the state, nonce and
   * PKCE values against the cookie, exchanges the code, and verifies the ID token.
   * @param callbackPath the path and query the browser arrived at, after /api
   */
  async finish(callbackPath: string, cookie: string | undefined): Promise<MicrosoftIdentity> {
    let attempt: Attempt;
    try {
      attempt = JSON.parse(Buffer.from(cookie ?? '', 'base64url').toString()) as Attempt;
      if (!attempt.state || !attempt.nonce || !attempt.verifier) throw new Error();
    } catch {
      throw new Error('The sign-in attempt has expired or was started in another browser.');
    }
    const current = new URL(`https://${this.deskHost}/api${callbackPath}`);
    const tokens = await oidc.authorizationCodeGrant(await this.oidcConfig(), current, {
      pkceCodeVerifier: attempt.verifier,
      expectedState: attempt.state,
      expectedNonce: attempt.nonce,
      idTokenExpected: true,
    });
    const claims = tokens.claims();
    if (!claims || claims.tid !== this.settings.tenantId) {
      throw new Error('Microsoft did not confirm the sign-in for this organisation.');
    }
    const email = String(claims.email ?? claims.preferred_username ?? '').trim();
    if (!email.includes('@')) throw new Error('Microsoft did not give an email address.');
    const purpose = attempt.purpose === 'reauth' ? 'reauth' : 'signin';
    if (purpose === 'reauth') {
      // Microsoft reports when the person actually typed their credentials.
      const authTime = Number((claims as { auth_time?: unknown }).auth_time);
      if (!Number.isFinite(authTime) || Date.now() / 1000 - authTime > 300) {
        throw new Error('Microsoft did not report a fresh sign-in.');
      }
    }
    return { email, purpose };
  }
}
