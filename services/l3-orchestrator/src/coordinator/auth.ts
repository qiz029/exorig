import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export interface AuthClaims {
  sub: string;
  tenantId?: string;
  orgId?: string;
  role?: string;
  email?: string;
  username?: string;
  tokenUse?: 'id' | 'access';
  scopes?: string[];
  exp?: number;
  iss?: string;
}

export interface JwtVerifier {
  verify(token: string): Promise<AuthClaims>;
}

export class AuthError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 401) {
    super(message);
    this.name = 'AuthError';
    this.statusCode = statusCode;
  }
}

export function requireTenantId(claims: AuthClaims): string {
  if (!claims.tenantId || claims.tenantId.trim().length === 0) {
    throw new AuthError('JWT missing required tenant_id claim', 403);
  }
  return claims.tenantId;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

function base64UrlDecode(input: string): Buffer {
  const normalized = input.replaceAll('-', '+').replaceAll('_', '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64');
}

export function signHs256Jwt(
  claims: {
    sub: string;
    tenant_id?: string;
    'custom:tenant_id'?: string;
    org_id?: string;
    role?: string;
    'custom:role'?: string;
    email?: string;
    username?: string;
    scopes?: string[];
    exp?: number;
    iss?: string;
  },
  secret: string,
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      ...claims,
      iat: Math.floor(Date.now() / 1000),
      exp: claims.exp ?? Math.floor(Date.now() / 1000) + 3600,
    }),
  );
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${payload}`)
    .digest();
  return `${header}.${payload}.${base64UrlEncode(sig)}`;
}

export class Hs256JwtVerifier implements JwtVerifier {
  private readonly secret: string;
  private readonly expectedIssuer?: string;

  constructor(secret: string, expectedIssuer?: string) {
    if (!secret || secret.length < 16) {
      throw new Error('HS256 JWT secret must be at least 16 characters');
    }
    this.secret = secret;
    this.expectedIssuer = expectedIssuer;
  }

  async verify(token: string): Promise<AuthClaims> {
    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new AuthError('Malformed JWT token');
    }
    const [headerB64, payloadB64, sigB64] = parts;
    const expectedSig = crypto
      .createHmac('sha256', this.secret)
      .update(`${headerB64}.${payloadB64}`)
      .digest();
    const providedSig = base64UrlDecode(sigB64);

    if (
      expectedSig.length !== providedSig.length ||
      !crypto.timingSafeEqual(expectedSig, providedSig)
    ) {
      throw new AuthError('Invalid JWT signature');
    }

    let header: { alg?: string };
    let payload: Record<string, unknown>;
    try {
      header = JSON.parse(base64UrlDecode(headerB64).toString('utf8')) as {
        alg?: string;
      };
      payload = JSON.parse(
        base64UrlDecode(payloadB64).toString('utf8'),
      ) as Record<string, unknown>;
    } catch {
      throw new AuthError('Invalid JWT JSON encoding');
    }

    if (header.alg !== 'HS256') {
      throw new AuthError(`Unsupported JWT algorithm: ${String(header.alg)}`);
    }

    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp === 'number' && payload.exp <= now) {
      throw new AuthError('JWT token has expired');
    }

    if (this.expectedIssuer && payload.iss !== this.expectedIssuer) {
      throw new AuthError('JWT issuer mismatch');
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

    const sub = typeof payload.sub === 'string' ? payload.sub : '';
    if (!sub) {
      throw new AuthError('JWT missing sub claim');
    }

    return {
      sub,
      tenantId,
      orgId:
        typeof payload.org_id === 'string' && payload.org_id.trim().length > 0
          ? payload.org_id.trim()
          : undefined,
      role,
      email: typeof payload.email === 'string' ? payload.email : undefined,
      username:
        typeof payload.username === 'string' ? payload.username : undefined,
      scopes: Array.isArray(payload.scopes)
        ? payload.scopes.filter((s): s is string => typeof s === 'string')
        : undefined,
      exp: typeof payload.exp === 'number' ? payload.exp : undefined,
      iss: typeof payload.iss === 'string' ? payload.iss : undefined,
    };
  }
}

export function extractBearerToken(req: IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim();
    if (token.length > 0) return token;
  }

  if (req.url) {
    try {
      const parsed = new URL(req.url, 'http://localhost');
      const tokenParam = parsed.searchParams.get('token');
      if (tokenParam && tokenParam.length > 0) {
        return tokenParam;
      }
    } catch {
      return undefined;
    }
  }

  return undefined;
}
