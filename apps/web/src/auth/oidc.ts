import type { AuthSession, OidcConfig } from '../types/exorig';

const SESSION_STORAGE_KEY = 'exorig.auth.session.v1';
const PKCE_STATE_KEY = 'exorig.oidc.pkce.v1';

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

export function getOidcConfig(): OidcConfig {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:5173';
  return {
    authority: (import.meta.env.VITE_OIDC_AUTHORITY as string | undefined)?.trim() ?? '',
    clientId: (import.meta.env.VITE_OIDC_CLIENT_ID as string | undefined)?.trim() ?? '',
    redirectUri:
      (import.meta.env.VITE_OIDC_REDIRECT_URI as string | undefined)?.trim() ||
      `${origin}/auth/callback`,
    scopes: (import.meta.env.VITE_OIDC_SCOPES as string | undefined)?.trim() || 'openid profile email',
    apiBaseUrl: (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() ?? '',
  };
}

export function isOidcConfigured(config: OidcConfig = getOidcConfig()): boolean {
  return Boolean(config.authority && config.clientId);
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

export async function discoverOidcMetadata(authority: string): Promise<OidcDiscoveryDoc> {
  const trimmed = authority.replace(/\/+$/, '');
  const discoveryUrl = `${trimmed}/.well-known/openid-configuration`;
  const resp = await fetch(discoveryUrl);
  if (!resp.ok) {
    throw new Error(`OIDC discovery failed (${resp.status}) at ${discoveryUrl}`);
  }
  return (await resp.json()) as OidcDiscoveryDoc;
}

export async function beginOidcLogin(returnTo = '/'): Promise<void> {
  const config = getOidcConfig();
  if (!isOidcConfigured(config)) {
    throw new Error('OIDC is not configured. Set VITE_OIDC_AUTHORITY and VITE_OIDC_CLIENT_ID.');
  }

  const discovery = await discoverOidcMetadata(config.authority);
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
    scope: config.scopes,
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });

  window.location.assign(`${discovery.authorization_endpoint}?${params.toString()}`);
}

export async function completeOidcCallback(search: string): Promise<{ session: AuthSession; returnTo: string }> {
  const config = getOidcConfig();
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

  const rawTx = sessionStorage.getItem(PKCE_STATE_KEY);
  sessionStorage.removeItem(PKCE_STATE_KEY);
  if (!rawTx) {
    throw new Error('PKCE state transaction missing or expired.');
  }

  const tx = JSON.parse(rawTx) as PkceTransaction;
  if (tx.state !== state) {
    throw new Error('OIDC state mismatch — possible CSRF attempt.');
  }

  const discovery = await discoverOidcMetadata(config.authority);
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: config.clientId,
    code,
    redirect_uri: tx.redirectUri,
    code_verifier: tx.codeVerifier,
  });

  const tokenResp = await fetch(discovery.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!tokenResp.ok) {
    const detail = await tokenResp.text();
    throw new Error(`Token exchange failed (${tokenResp.status}): ${detail}`);
  }

  const tokens = (await tokenResp.json()) as {
    access_token: string;
    id_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };

  const claims = decodeJwtPayload(tokens.id_token ?? tokens.access_token);
  const tenantId =
    (claims['custom:tenant_id'] as string | undefined) ||
    (claims['tenant_id'] as string | undefined) ||
    'tenant-default';

  const groupsRaw = claims['cognito:groups'];
  const roles = Array.isArray(groupsRaw) ? groupsRaw.map(String) : ['operator'];

  const session: AuthSession = {
    mode: 'oidc',
    access_token: tokens.access_token,
    id_token: tokens.id_token,
    refresh_token: tokens.refresh_token,
    expires_at: Date.now() + (tokens.expires_in ?? 3600) * 1000,
    user: {
      sub: String(claims.sub ?? 'unknown-sub'),
      email: String(claims.email ?? 'operator@exorig.cloud'),
      name: String(claims.name ?? claims['cognito:username'] ?? claims.email ?? 'Operator'),
      tenant_id: tenantId,
      roles,
    },
  };

  saveSession(session);
  return { session, returnTo: tx.returnTo || '/' };
}

export function loadStoredSession(): AuthSession | null {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AuthSession;
    if (!parsed.access_token || parsed.expires_at <= Date.now()) {
      localStorage.removeItem(SESSION_STORAGE_KEY);
      return null;
    }
    return parsed;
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

export function createDemoSession(tenantId = 'tenant-alpha'): AuthSession {
  const payload = btoa(
    JSON.stringify({
      sub: 'usr_demo_0194',
      email: 'alex.chen@exorig.dev',
      name: 'Alex Chen',
      tenant_id: tenantId,
      'custom:tenant_id': tenantId,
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
    user: {
      sub: 'usr_demo_0194',
      email: 'alex.chen@exorig.dev',
      name: 'Alex Chen',
      tenant_id: tenantId,
      roles: ['tenant-admin', 'operator'],
    },
  };
}
