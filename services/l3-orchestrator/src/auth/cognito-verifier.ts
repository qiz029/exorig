import {
  OidcJwtVerifier,
  type JsonWebKeyWithMeta,
  type JwksResponse,
} from './oidc-verifier.js';

export type { JsonWebKeyWithMeta, JwksResponse };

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

export class CognitoJwtVerifier extends OidcJwtVerifier {
  constructor(config: CognitoJwtVerifierConfig) {
    if (!config.region || !config.userPoolId) {
      throw new Error('CognitoJwtVerifier requires region and userPoolId');
    }
    const issuer =
      config.issuer ??
      `https://cognito-idp.${config.region}.amazonaws.com/${config.userPoolId}`;
    super({
      issuer,
      authProvider: 'cognito',
      jwksUrl: config.jwksUrl,
      allowedClientIds: config.allowedClientIds,
      cacheTtlMs: config.cacheTtlMs,
      rotationRefreshCooldownMs: config.rotationRefreshCooldownMs,
      clockSkewSeconds: config.clockSkewSeconds,
      fetchFn: config.fetchFn,
    });
  }
}
