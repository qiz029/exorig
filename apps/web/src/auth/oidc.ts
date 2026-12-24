import type { AuthProvider, AuthSession, OidcConfig } from '../types/exorig';

const SESSION_STORAGE_KEY = 'exorig.auth.session.v1';
const PKCE_STATE_KEY = 'exorig.oidc.pkce.v1';
const DEFAULT_WORKOS_API_BASE = 'https://api.workos.com';

interface PkceTransaction {
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  returnTo: string;
  createdAt: number;
}

interface OidcDiscoveryDoc {
  authorization_endpoint: string;
  token_endpoint: string;
  end_session_endpoint?: string;
  issuer: string;
}

export interface BeginOidcLoginOptions {
  prompt?: string;
  providerHint?: string;
}

export function isLocalDevHost(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

export function detectAuthProvider(explicit: string | undefined, authority: string, authDomain: string): AuthProvider {
  const normalized = explicit?.trim().toLowerCase();
  if (normalized === 'workos') return 'workos';
  if (normalized === 'cognito') return 'cognito';
  const combined = `${authority} ${authDomain}`.toLowerCase();
  if (combined.includes('authkit.app') || combined.includes('workos.com')) {
    return 'workos';
  }
  return 'cognito';
}

export function getOidcConfig(): OidcConfig {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://app.exorig.dev';
  const authority = (import.meta.env.VITE_OIDC_AUTHORITY as string | undefined)?.trim() ?? '';
  const authDomain = (import.meta.env.VITE_OIDC_AUTH_DOMAIN as string | undefined)?.trim() ?? '';
  const authProvider = detectAuthProvider(
    import.meta.env.VITE_AUTH_PROVIDER as string | undefined,
    authority,
    authDomain,
  );

  return {
    authProvider,
    authority,
    authDomain,
    clientId: (import.meta.env.VITE_OIDC_CLIENT_ID as string | undefined)?.trim() ?? '',
    redirectUri:
      (import.meta.env.VITE_OIDC_REDIRECT_URI as string | undefined)?.trim() ||
      `${origin}/auth/callback`,
    scopes: (import.meta.env.VITE_OIDC_SCOPES as string | undefined)?.trim() || 'openid profile email',
    apiBaseUrl: (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() ?? '',
    appBaseUrl: (import.meta.env.VITE_APP_BASE_URL as string | undefined)?.trim() || origin,
  };
}

export function isOidcConfigured(config: OidcConfig = getOidcConfig()): boolean {
  return Boolean((config.authority || config.authDomain) && config.clientId);
}

export function getApiBearerToken(session: AuthSession): string {
  if (session.auth_provider === 'workos') {
    return session.access_token;
  }
  return session.id_token ?? session.access_token;
}

function getWorkosApiBase(): string {
  return ((import.meta.env.VITE_WORKOS_API_URL as string | undefined)?.trim() || DEFAULT_WORKOS_API_BASE).replace(
    /\/+$/,
    '',
  );
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generateRandomString(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function createPkceChallenge(verifier: string): Promise<string> {
  const data = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return base64UrlEncode(new Uint8Array(digest));
}

export function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split('.');
  if (parts.length < 2) {
    return {};
  }
  const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
  try {
    const json = atob(padded);
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export async function discoverOidcMetadata(config: OidcConfig): Promise<OidcDiscoveryDoc> {
  // WorkOS AuthKit User Management SPA PKCE uses https://api.workos.com/user_management/{authorize,authenticate}
  // (whereas *.authkit.app/oauth2/* is for third-party WorkOS Connect applications).
  if (config.authProvider === 'workos') {
    const workosApi = getWorkosApiBase();
    const issuer = (config.authority || config.authDomain || workosApi).replace(/\/+$/, '');
    return {
      issuer,
      authorization_endpoint: `${workosApi}/user_management/authorize`,
      token_endpoint: `${workosApi}/user_management/authenticate`,
      end_session_endpoint: `${workosApi}/user_management/sessions/logout`,
    };
  }

  // Cognito custom domains (e.g. https://auth.exorig.dev) expose /oauth2/authorize & /oauth2/token directly.
  if (config.authDomain) {
    const domain = config.authDomain.replace(/\/+$/, '');
    return {
      issuer: config.authority || domain,
      authorization_endpoint: `${domain}/oauth2/authorize`,
      token_endpoint: `${domain}/oauth2/token`,
      end_session_endpoint: `${domain}/logout`,
    };
  }

  const trimmed = config.authority.replace(/\/+$/, '');
  const discoveryUrl = `${trimmed}/.well-known/openid-configuration`;
  const resp = await fetch(discoveryUrl);
  if (resp.ok) {
    return (await resp.json()) as OidcDiscoveryDoc;
  }

  // Fallback for Cognito custom domain passed directly in VITE_OIDC_AUTHORITY
  if (resp.status === 404) {
    return {
      issuer: trimmed,
      authorization_endpoint: `${trimmed}/oauth2/authorize`,
      token_endpoint: `${trimmed}/oauth2/token`,
      end_session_endpoint: `${trimmed}/logout`,
    };
  }

  throw new Error(`OIDC discovery failed (${resp.status}) at ${discoveryUrl}`);
}

export async function beginOidcLogin(returnTo = '/', options: BeginOidcLoginOptions = {}): Promise<void> {
  const config = getOidcConfig();
  if (!isOidcConfigured(config)) {
    throw new Error('OIDC is not configured. Set VITE_OIDC_AUTHORITY (or VITE_OIDC_AUTH_DOMAIN) and VITE_OIDC_CLIENT_ID.');
  }

  const discovery = await discoverOidcMetadata(config);
  const state = generateRandomString(24);
  const nonce = generateRandomString(24);
  const codeVerifier = generateRandomString(48);
  const codeChallenge = await createPkceChallenge(codeVerifier);

  const tx: PkceTransaction = {
    state,
    nonce,
    codeVerifier,
    redirectUri: config.redirectUri,
    returnTo,
    createdAt: Date.now(),
  };
  sessionStorage.setItem(PKCE_STATE_KEY, JSON.stringify(tx));

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });

  if (config.authProvider === 'workos') {
    // WorkOS User Management /user_management/authorize requires `provider` (authkit | GoogleOAuth).
    params.set('provider', options.providerHint || 'authkit');
  } else {
    params.set('scope', config.scopes);
    params.set('nonce', nonce);
  }

  if (options.prompt) {
    params.set('prompt', options.prompt);
  }

  window.location.assign(`${discovery.authorization_endpoint}?${params.toString()}`);
}

interface RawTokenPayload {
  access_token: string;
  id_token?: string;
  refresh_token?: string;
  expires_in?: number;
  organization_id?: string;
  user?: {
    id?: string;
    email?: string;
    first_name?: string;
    last_name?: string;
  };
}

function buildOidcSessionFromTokens(tokens: RawTokenPayload, config: OidcConfig): AuthSession {
  const accessClaims = decodeJwtPayload(tokens.access_token);
  const idClaims = tokens.id_token ? decodeJwtPayload(tokens.id_token) : {};
  // Merge claims: WorkOS carries org_id/sub in access_token and user object alongside it; Cognito carries custom:tenant_id in id_token.
  const claims: Record<string, unknown> = { ...accessClaims, ...idClaims };

  const orgId =
    (accessClaims['org_id'] as string | undefined)?.trim() ||
    (idClaims['org_id'] as string | undefined)?.trim() ||
    tokens.organization_id?.trim() ||
    undefined;

  const rawTenantId =
    (claims['custom:tenant_id'] as string | undefined)?.trim() ||
    (claims['tenant_id'] as string | undefined)?.trim() ||
    orgId ||
    '';

  const customRole =
    (claims['custom:role'] as string | undefined)?.trim() ||
    (claims['role'] as string | undefined)?.trim();
  const groupsRaw = claims['cognito:groups'];
  const roles: string[] = [];
  if (customRole) roles.push(customRole);
  if (Array.isArray(groupsRaw)) {
    for (const g of groupsRaw) {
      const s = String(g);
      if (!roles.includes(s)) roles.push(s);
    }
  }
  if (roles.length === 0) roles.push('operator');

  const expClaim = typeof claims.exp === 'number' ? claims.exp * 1000 : undefined;
  const expiresAt = expClaim ?? Date.now() + (tokens.expires_in ?? 3600) * 1000;

  const fullNameFromUser = tokens.user
    ? `${tokens.user.first_name ?? ''} ${tokens.user.last_name ?? ''}`.trim()
    : '';

  return {
    mode: 'oidc',
    auth_provider: config.authProvider,
    access_token: tokens.access_token,
    id_token: tokens.id_token,
    refresh_token: tokens.refresh_token,
    expires_at: expiresAt,
    needs_onboarding: rawTenantId.length === 0,
    user: {
      sub: String(claims.sub ?? tokens.user?.id ?? 'unknown-sub'),
      email: String(claims.email ?? tokens.user?.email ?? 'operator@exorig.dev'),
      name: String(
        claims.name ??
          (fullNameFromUser || undefined) ??
          claims['cognito:username'] ??
          claims.email ??
          tokens.user?.email ??
          'Operator',
      ),
      tenant_id: rawTenantId,
      org_id: orgId,
      is_admin: roles.includes('admin') || roles.includes('tenant-admin'),
      roles,
    },
  };
}

// Module-level deduplication map so a single-use OIDC/WorkOS PKCE `code` is
// NEVER submitted twice under React StrictMode or re-renders.
const inflightOidcCallbacks = new Map<string, Promise<{ session: AuthSession; returnTo: string }>>();

export function resetOidcCallbackCacheForTests(): void {
  inflightOidcCallbacks.clear();
}

export async function completeOidcCallback(search: string): Promise<{ session: AuthSession; returnTo: string }> {
  const params = new URLSearchParams(search);
  const error = params.get('error');
  if (error) {
    throw new Error(`OIDC authorization error: ${error} (${params.get('error_description') ?? 'no description'})`);
  }

  const code = params.get('code');
  const state = params.get('state');
  if (!code || !state) {
    throw new Error('Missing authorization code or state parameter.');
  }

  const existing = inflightOidcCallbacks.get(code);
  if (existing) {
    return existing;
  }

  const exchangePromise = (async () => {
    const config = getOidcConfig();
    const rawTx = sessionStorage.getItem(PKCE_STATE_KEY);
    sessionStorage.removeItem(PKCE_STATE_KEY);
    if (!rawTx) {
      throw new Error('PKCE state transaction missing or expired.');
    }

    const tx = JSON.parse(rawTx) as PkceTransaction;
    if (tx.state !== state) {
      throw new Error('OIDC state mismatch — possible CSRF attempt.');
    }

    const discovery = await discoverOidcMetadata(config);
    const tokenResp =
      config.authProvider === 'workos'
        ? await fetch(discovery.token_endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
              grant_type: 'authorization_code',
              client_id: config.clientId,
              code,
              code_verifier: tx.codeVerifier,
            }),
          })
        : await fetch(discovery.token_endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              grant_type: 'authorization_code',
              client_id: config.clientId,
              code,
              redirect_uri: tx.redirectUri,
              code_verifier: tx.codeVerifier,
            }).toString(),
          });

    if (!tokenResp.ok) {
      const detail = await tokenResp.text();
      throw new Error(`Token exchange failed (${tokenResp.status}): ${detail}`);
    }

    const tokens = (await tokenResp.json()) as RawTokenPayload;
    const session = buildOidcSessionFromTokens(tokens, config);
    saveSession(session);
    return { session, returnTo: tx.returnTo || '/' };
  })();

  inflightOidcCallbacks.set(code, exchangePromise);
  return exchangePromise;
}

export async function refreshOidcTokens(refreshToken: string): Promise<AuthSession> {
  const config = getOidcConfig();
  const discovery = await discoverOidcMetadata(config);

  const resp =
    config.authProvider === 'workos'
      ? await fetch(discovery.token_endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            grant_type: 'refresh_token',
            client_id: config.clientId,
            refresh_token: refreshToken,
          }),
        })
      : await fetch(discovery.token_endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: config.clientId,
            refresh_token: refreshToken,
          }).toString(),
        });

  if (!resp.ok) {
    const detail = await resp.text();
    throw new Error(`Token refresh failed (${resp.status}): ${detail}`);
  }
  const tokens = (await resp.json()) as RawTokenPayload;
  const session = buildOidcSessionFromTokens(
    {
      ...tokens,
      refresh_token: tokens.refresh_token ?? refreshToken,
    },
    config,
  );
  saveSession(session);
  return session;
}

export function isSessionExpired(session: AuthSession, skewMs = 60_000): boolean {
  return session.expires_at <= Date.now() + skewMs;
}

export function loadStoredSession(): AuthSession | null {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AuthSession;
    if (!parsed.access_token) {
      localStorage.removeItem(SESSION_STORAGE_KEY);
      return null;
    }
    // Keep expired OIDC sessions when a refresh_token is present so AuthContext can
    // silently rotate tokens on page reload without forcing re-login.
    if (parsed.expires_at <= Date.now() && !(parsed.mode === 'oidc' && parsed.refresh_token)) {
      localStorage.removeItem(SESSION_STORAGE_KEY);
      return null;
    }
    return {
      ...parsed,
      needs_onboarding: Boolean(parsed.needs_onboarding || !parsed.user?.tenant_id),
    };
  } catch {
    return null;
  }
}

export function saveSession(session: AuthSession): void {
  localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
}

export function clearStoredSession(): void {
  localStorage.removeItem(SESSION_STORAGE_KEY);
}

export function createDemoSession(tenantId = 'tenant-alpha', needsOnboarding = false): AuthSession {
  const effectiveTenant = needsOnboarding ? '' : tenantId;
  const payload = btoa(
    JSON.stringify({
      sub: 'usr_demo_0194',
      email: 'alex.chen@exorig.dev',
      name: 'Alex Chen',
      tenant_id: effectiveTenant,
      'custom:tenant_id': effectiveTenant,
      'custom:role': 'admin',
      iss: 'https://demo.exorig.local/oidc',
      exp: Math.floor(Date.now() / 1000) + 86400,
    }),
  )
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const header = btoa(JSON.stringify({ alg: 'none', typ: 'JWT' }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

  return {
    mode: 'demo',
    access_token: `${header}.${payload}.demo-local-session`,
    expires_at: Date.now() + 24 * 60 * 60 * 1000,
    needs_onboarding: needsOnboarding,
    user: {
      sub: 'usr_demo_0194',
      email: 'alex.chen@exorig.dev',
      name: 'Alex Chen',
      tenant_id: effectiveTenant,
      is_admin: true,
      roles: ['admin', 'tenant-admin', 'operator'],
    },
  };
}
