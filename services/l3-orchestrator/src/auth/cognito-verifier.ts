import crypto from 'node:crypto';
import {
  AuthError,
  type AuthClaims,
  type JwtVerifier,
} from '../coordinator/auth.js';

export interface JsonWebKeyWithMeta extends crypto.JsonWebKey {
  kid?: string;
  use?: string;
  alg?: string;
  kty?: string;
}

export interface JwksResponse {
  keys: JsonWebKeyWithMeta[];
}

export interface CognitoJwtVerifierConfig {
  region: string;
  userPoolId: string;
  allowedClientIds?: string[];
  /** Optional override URL for testing against a local JWKS server. */
  jwksUrl?: string;
  /** Optional override issuer for testing. Defaults to Cognito User Pool issuer URL. */
  issuer?: string;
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

export class CognitoJwtVerifier implements JwtVerifier {
  private readonly expectedIssuer: string;
  private readonly jwksUrl: string;
  private readonly allowedClientIds?: ReadonlySet<string>;
  private readonly cacheTtlMs: number;
  private readonly rotationRefreshCooldownMs: number;
  private readonly clockSkewSeconds: number;
  private readonly fetchFn: typeof fetch;

  private cachedKeys = new Map<string, crypto.KeyObject>();
  private cacheExpiresAt = 0;
  private lastRefreshAt = 0;
  private inflightFetch?: Promise<void>;

  constructor(config: CognitoJwtVerifierConfig) {
    if (!config.region || !config.userPoolId) {
      throw new Error('CognitoJwtVerifier requires region and userPoolId');
    }
    this.expectedIssuer =
      config.issuer ??
      `https://cognito-idp.${config.region}.amazonaws.com/${config.userPoolId}`;
    this.jwksUrl =
      config.jwksUrl ?? `${this.expectedIssuer}/.well-known/jwks.json`;
    this.allowedClientIds =
      config.allowedClientIds && config.allowedClientIds.length > 0
        ? new Set(config.allowedClientIds)
        : undefined;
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

    // Validate issuer
    if (payload.iss !== this.expectedIssuer) {
      throw new AuthError('JWT issuer mismatch', 401);
    }

    // Validate expiration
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

    // Validate Cognito token_use (id or access)
    const tokenUse = payload.token_use;
    if (tokenUse !== 'id' && tokenUse !== 'access') {
      throw new AuthError(
        `Invalid Cognito token_use claim: ${String(tokenUse)}`,
        401,
      );
    }

    // Validate client_id / aud against allowed Web + CLI clients
    if (this.allowedClientIds) {
      const clientClaim =
        tokenUse === 'id'
          ? typeof payload.aud === 'string'
            ? payload.aud
            : undefined
          : typeof payload.client_id === 'string'
            ? payload.client_id
            : undefined;
      if (!clientClaim || !this.allowedClientIds.has(clientClaim)) {
        throw new AuthError('JWT client ID is not authorized', 401);
      }
    }

    const sub = typeof payload.sub === 'string' ? payload.sub : '';
    if (!sub) {
      throw new AuthError('JWT missing sub claim', 401);
    }

    const tenantId =
      (typeof payload['custom:tenant_id'] === 'string' &&
      payload['custom:tenant_id'].trim().length > 0
        ? payload['custom:tenant_id'].trim()
        : undefined) ??
      (typeof payload.tenant_id === 'string' &&
      payload.tenant_id.trim().length > 0
        ? payload.tenant_id.trim()
        : undefined);

    const role =
      (typeof payload['custom:role'] === 'string' &&
      payload['custom:role'].trim().length > 0
        ? payload['custom:role'].trim()
        : undefined) ??
      (typeof payload.role === 'string' && payload.role.trim().length > 0
        ? payload.role.trim()
        : undefined);

    const username =
      (typeof payload['cognito:username'] === 'string'
        ? payload['cognito:username']
        : undefined) ??
      (typeof payload.username === 'string' ? payload.username : undefined);

    const scopes =
      typeof payload.scope === 'string'
        ? payload.scope.split(/\s+/).filter((s) => s.length > 0)
        : Array.isArray(payload.scopes)
          ? payload.scopes.filter((s): s is string => typeof s === 'string')
          : undefined;

    return {
      sub,
      tenantId,
      role,
      email: typeof payload.email === 'string' ? payload.email : undefined,
      username,
      tokenUse,
      scopes,
      exp: payload.exp,
      iss: this.expectedIssuer,
    };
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
          `Failed to fetch Cognito JWKS (HTTP ${res.status})`,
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
