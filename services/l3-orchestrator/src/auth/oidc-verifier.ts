import crypto from 'node:crypto';
import {
  AuthError,
  type AuthClaims,
  type JwtVerifier,
} from '../coordinator/auth.js';

export type AuthProvider = 'workos' | 'cognito';

const WORKOS_USER_MANAGEMENT_ISSUER_PREFIX =
  'https://api.workos.com/user_management/';

export interface JsonWebKeyWithMeta extends crypto.JsonWebKey {
  kid?: string;
  use?: string;
  alg?: string;
  kty?: string;
}

export interface JwksResponse {
  keys: JsonWebKeyWithMeta[];
}

export interface OidcJwtVerifierConfig {
  /** OIDC Issuer URL (comma-separated list supported; e.g. https://example.authkit.app or https://api.workos.com/user_management/<cid>). */
  issuer: string;
  /** Explicit provider mode; when omitted, auto-detects 'cognito' if issuer contains 'cognito-idp.', else 'workos'. */
  authProvider?: AuthProvider;
  /** Optional explicit JWKS URL. Defaults to /sso/jwks/<cid> for WorkOS User Management issuers, <issuer>/oauth2/jwks for AuthKit, or <issuer>/.well-known/jwks.json for Cognito. */
  jwksUrl?: string;
  /** Optional allowed client IDs checked against aud / client_id / azp (and WorkOS user_management issuer suffix). */
  allowedClientIds?: string[];
  /** Cache TTL for fetched JWKS in milliseconds (default 15 minutes). */
  cacheTtlMs?: number;
  /** Minimum interval between forced refreshes on unknown kid (default 30 seconds). */
  rotationRefreshCooldownMs?: number;
  /** Allowed clock skew in seconds (default 30s). */
  clockSkewSeconds?: number;
  /** Optional custom fetch implementation for unit tests. */
  fetchFn?: typeof fetch;
}

interface JwtHeader {
  alg?: string;
  kid?: string;
  typ?: string;
}

function base64UrlDecode(input: string): Buffer {
  const normalized = input.replaceAll('-', '+').replaceAll('_', '/');
  const pad =
    normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64');
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function extractWorkosUserManagementClientId(issuer: string): string | undefined {
  const clean = trimTrailingSlash(issuer);
  if (!clean.startsWith(WORKOS_USER_MANAGEMENT_ISSUER_PREFIX)) {
    return undefined;
  }
  const suffix = clean.slice(WORKOS_USER_MANAGEMENT_ISSUER_PREFIX.length);
  if (suffix.length === 0 || suffix.includes('/')) {
    return undefined;
  }
  return suffix;
}

export function detectAuthProvider(issuer: string): AuthProvider {
  return issuer.includes('cognito-idp.') ? 'cognito' : 'workos';
}

export function defaultJwksUrlForProvider(
  issuer: string,
  provider: AuthProvider,
): string {
  const clean = trimTrailingSlash(issuer);
  if (provider === 'workos') {
    const umClientId = extractWorkosUserManagementClientId(clean);
    if (umClientId) {
      return `https://api.workos.com/sso/jwks/${umClientId}`;
    }
    return `${clean}/oauth2/jwks`;
  }
  return `${clean}/.well-known/jwks.json`;
}

export class OidcJwtVerifier implements JwtVerifier {
  readonly authProvider: AuthProvider;
  readonly expectedIssuer: string;
  readonly allowedIssuers: ReadonlySet<string>;
  readonly jwksUrl: string;

  private readonly allowedClientIds?: ReadonlySet<string>;
  private readonly cacheTtlMs: number;
  private readonly rotationRefreshCooldownMs: number;
  private readonly clockSkewSeconds: number;
  private readonly fetchFn: typeof fetch;

  private cachedKeys = new Map<string, crypto.KeyObject>();
  private cacheExpiresAt = 0;
  private lastRefreshAt = 0;
  private inflightFetch?: Promise<void>;

  constructor(config: OidcJwtVerifierConfig) {
    const configuredIssuers = (config.issuer ?? '')
      .split(',')
      .map((s) => trimTrailingSlash(s.trim()))
      .filter((s) => s.length > 0);
    if (configuredIssuers.length === 0) {
      throw new Error('OidcJwtVerifier requires an issuer URL');
    }

    this.expectedIssuer = configuredIssuers[0];
    this.authProvider =
      config.authProvider ?? detectAuthProvider(this.expectedIssuer);
    this.allowedClientIds =
      config.allowedClientIds && config.allowedClientIds.length > 0
        ? new Set(config.allowedClientIds)
        : undefined;

    const issuers = new Set<string>(configuredIssuers);
    if (this.authProvider === 'workos' && this.allowedClientIds) {
      for (const cid of this.allowedClientIds) {
        issuers.add(`${WORKOS_USER_MANAGEMENT_ISSUER_PREFIX}${cid}`);
      }
    }
    this.allowedIssuers = issuers;

    this.jwksUrl =
      config.jwksUrl && config.jwksUrl.trim().length > 0
        ? config.jwksUrl.trim()
        : defaultJwksUrlForProvider(this.expectedIssuer, this.authProvider);
    this.cacheTtlMs = config.cacheTtlMs ?? 15 * 60_000;
    this.rotationRefreshCooldownMs = config.rotationRefreshCooldownMs ?? 30_000;
    this.clockSkewSeconds = config.clockSkewSeconds ?? 30;
    this.fetchFn = config.fetchFn ?? fetch;
  }

  async verify(token: string): Promise<AuthClaims> {
    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new AuthError('Malformed JWT token', 401);
    }

    const [headerB64, payloadB64, sigB64] = parts;
    let header: JwtHeader;
    let payload: Record<string, unknown>;
    try {
      header = JSON.parse(
        base64UrlDecode(headerB64).toString('utf8'),
      ) as JwtHeader;
      payload = JSON.parse(
        base64UrlDecode(payloadB64).toString('utf8'),
      ) as Record<string, unknown>;
    } catch {
      throw new AuthError('Invalid JWT JSON encoding', 401);
    }

    if (header.alg !== 'RS256') {
      throw new AuthError(
        `Unsupported JWT algorithm: ${String(header.alg)} (expected RS256)`,
        401,
      );
    }
    if (!header.kid || typeof header.kid !== 'string') {
      throw new AuthError('JWT header missing kid', 401);
    }

    const publicKey = await this.resolveSigningKey(header.kid);
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
    const signature = base64UrlDecode(sigB64);

    const verified = crypto.verify(
      'RSA-SHA256',
      signingInput,
      publicKey,
      signature,
    );
    if (!verified) {
      throw new AuthError('Invalid JWT RS256 signature', 401);
    }

    // Validate issuer (supports comma-separated issuers + WorkOS User Management issuer per allowed client ID)
    const tokenIssuer =
      typeof payload.iss === 'string' ? trimTrailingSlash(payload.iss) : '';
    if (!tokenIssuer || !this.allowedIssuers.has(tokenIssuer)) {
      throw new AuthError('JWT issuer mismatch', 401);
    }

    // Validate expiration & not-before
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number') {
      throw new AuthError('JWT missing exp claim', 401);
    }
    if (payload.exp + this.clockSkewSeconds <= now) {
      throw new AuthError('JWT token has expired', 401);
    }
    if (
      typeof payload.nbf === 'number' &&
      payload.nbf - this.clockSkewSeconds > now
    ) {
      throw new AuthError('JWT token is not yet valid', 401);
    }

    // Cognito-specific token_use check (NOT required for WorkOS / standard OIDC)
    let tokenUse: 'id' | 'access' | undefined;
    if (this.authProvider === 'cognito') {
      if (payload.token_use !== 'id' && payload.token_use !== 'access') {
        throw new AuthError(
          `Invalid Cognito token_use claim: ${String(payload.token_use)}`,
          401,
        );
      }
      tokenUse = payload.token_use;
    } else if (payload.token_use === 'id' || payload.token_use === 'access') {
      tokenUse = payload.token_use;
    }

    // Validate allowed client IDs (aud / client_id / azp / WorkOS User Management issuer suffix)
    if (this.allowedClientIds) {
      if (!this.matchesAllowedClientId(payload, tokenUse, tokenIssuer)) {
        throw new AuthError('JWT client ID is not authorized', 401);
      }
    }

    const sub = typeof payload.sub === 'string' ? payload.sub : '';
    if (!sub) {
      throw new AuthError('JWT missing sub claim', 401);
    }

    const tenantId =
      nonEmptyString(payload['custom:tenant_id']) ??
      nonEmptyString(payload.tenant_id);

    const orgId = nonEmptyString(payload.org_id);

    const role =
      nonEmptyString(payload['custom:role']) ?? nonEmptyString(payload.role);

    const username =
      nonEmptyString(payload['cognito:username']) ??
      nonEmptyString(payload.username) ??
      nonEmptyString(payload.preferred_username);

    const scopes =
      typeof payload.scope === 'string'
        ? payload.scope.split(/\s+/).filter((s) => s.length > 0)
        : Array.isArray(payload.scopes)
          ? payload.scopes.filter((s): s is string => typeof s === 'string')
          : undefined;

    return {
      sub,
      tenantId,
      orgId,
      role,
      email: nonEmptyString(payload.email),
      username,
      tokenUse,
      scopes,
      exp: payload.exp,
      iss: tokenIssuer,
    };
  }

  private matchesAllowedClientId(
    payload: Record<string, unknown>,
    tokenUse: 'id' | 'access' | undefined,
    tokenIssuer: string,
  ): boolean {
    if (!this.allowedClientIds) return true;

    if (this.authProvider === 'cognito') {
      const clientClaim =
        tokenUse === 'id'
          ? nonEmptyString(payload.aud)
          : nonEmptyString(payload.client_id);
      return Boolean(clientClaim && this.allowedClientIds.has(clientClaim));
    }

    // Standard OIDC / WorkOS: accept matching aud (string or array), client_id, azp,
    // OR the <cid> suffix of a WorkOS User Management issuer (https://api.workos.com/user_management/<cid>).
    const candidates: string[] = [];
    if (typeof payload.aud === 'string') {
      candidates.push(payload.aud);
    } else if (Array.isArray(payload.aud)) {
      for (const item of payload.aud) {
        if (typeof item === 'string') candidates.push(item);
      }
    }
    if (typeof payload.client_id === 'string') {
      candidates.push(payload.client_id);
    }
    if (typeof payload.azp === 'string') {
      candidates.push(payload.azp);
    }
    const umIssuerClientId = extractWorkosUserManagementClientId(tokenIssuer);
    if (umIssuerClientId) {
      candidates.push(umIssuerClientId);
    }

    return candidates.some((c) => this.allowedClientIds!.has(c));
  }

  private async resolveSigningKey(kid: string): Promise<crypto.KeyObject> {
    const now = Date.now();
    if (now >= this.cacheExpiresAt || this.cachedKeys.size === 0) {
      await this.refreshJwks(true);
    }

    let key = this.cachedKeys.get(kid);
    if (key) return key;

    // Unknown kid: trigger rotation refresh if cooldown elapsed
    if (Date.now() - this.lastRefreshAt >= this.rotationRefreshCooldownMs) {
      await this.refreshJwks(true);
      key = this.cachedKeys.get(kid);
      if (key) return key;
    }

    throw new AuthError(`Unknown JWT signing key (kid=${kid})`, 401);
  }

  private async refreshJwks(force: boolean): Promise<void> {
    if (!force && Date.now() < this.cacheExpiresAt && this.cachedKeys.size > 0) {
      return;
    }
    if (this.inflightFetch) {
      await this.inflightFetch;
      return;
    }

    this.inflightFetch = (async () => {
      const res = await this.fetchFn(this.jwksUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        throw new AuthError(
          `Failed to fetch OIDC JWKS (HTTP ${res.status})`,
          401,
        );
      }
      const data = (await res.json()) as JwksResponse;
      if (!data || !Array.isArray(data.keys)) {
        throw new AuthError('Invalid JWKS document', 401);
      }

      const nextKeys = new Map<string, crypto.KeyObject>();
      for (const jwk of data.keys) {
        if (!jwk.kid || jwk.kty !== 'RSA') continue;
        if (jwk.use && jwk.use !== 'sig') continue;
        try {
          const keyObj = crypto.createPublicKey({ key: jwk, format: 'jwk' });
          nextKeys.set(jwk.kid, keyObj);
        } catch {
          // Skip malformed key entry while keeping valid keys
        }
      }

      this.cachedKeys = nextKeys;
      const now = Date.now();
      this.lastRefreshAt = now;
      this.cacheExpiresAt = now + this.cacheTtlMs;
    })();

    try {
      await this.inflightFetch;
    } finally {
      this.inflightFetch = undefined;
    }
  }
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }
  return undefined;
}
