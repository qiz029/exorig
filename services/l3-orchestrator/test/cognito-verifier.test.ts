import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { CognitoJwtVerifier } from '../src/auth/cognito-verifier.js';
import { AuthError } from '../src/coordinator/auth.js';

function b64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

function signRs256(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: crypto.KeyObject,
): string {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey);
  return `${h}.${p}.${b64url(sig)}`;
}

describe('CognitoJwtVerifier (RS256 JWKS)', () => {
  const region = 'us-east-2';
  const userPoolId = 'us-east-2_TESTPOOL1';
  const issuer = `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`;
  const webClientId = 'web-client-id-123';
  const cliClientId = 'cli-client-id-456';

  const key1 = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key2 = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk1 = {
    ...(key1.publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
    kid: 'kid-1',
    use: 'sig',
    alg: 'RS256',
  };
  const jwk2 = {
    ...(key2.publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
    kid: 'kid-2',
    use: 'sig',
    alg: 'RS256',
  };

  let activeKeys: Record<string, unknown>[] = [jwk1];
  let fetchCount = 0;
  let server: http.Server;
  let jwksUrl = '';

  before(async () => {
    server = http.createServer((_req, res) => {
      fetchCount++;
      const body = JSON.stringify({ keys: activeKeys });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = server.address() as AddressInfo;
    jwksUrl = `http://127.0.0.1:${addr.port}/.well-known/jwks.json`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('verifies valid Cognito RS256 id and access tokens and caches JWKS', async () => {
    fetchCount = 0;
    activeKeys = [jwk1];
    const verifier = new CognitoJwtVerifier({
      region,
      userPoolId,
      allowedClientIds: [webClientId, cliClientId],
      jwksUrl,
    });

    const now = Math.floor(Date.now() / 1000);
    const idToken = signRs256(
      { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
      {
        sub: 'user-sub-1',
        email: 'owner@exorig.dev',
        'cognito:username': 'owner-user',
        'custom:tenant_id': 'tnt-alpha',
        'custom:role': 'admin',
        iss: issuer,
        aud: webClientId,
        token_use: 'id',
        exp: now + 300,
      },
      key1.privateKey,
    );

    const claims = await verifier.verify(idToken);
    assert.equal(claims.sub, 'user-sub-1');
    assert.equal(claims.email, 'owner@exorig.dev');
    assert.equal(claims.username, 'owner-user');
    assert.equal(claims.tenantId, 'tnt-alpha');
    assert.equal(claims.role, 'admin');
    assert.equal(claims.tokenUse, 'id');
    assert.equal(fetchCount, 1);

    // Second verification uses JWKS cache (no extra HTTP fetch)
    const accessToken = signRs256(
      { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
      {
        sub: 'user-sub-2',
        username: 'cli-user',
        'custom:tenant_id': 'tnt-beta',
        iss: issuer,
        client_id: cliClientId,
        token_use: 'access',
        scope: 'openid email profile',
        exp: now + 300,
      },
      key1.privateKey,
    );

    const accessClaims = await verifier.verify(accessToken);
    assert.equal(accessClaims.sub, 'user-sub-2');
    assert.equal(accessClaims.tenantId, 'tnt-beta');
    assert.equal(accessClaims.tokenUse, 'access');
    assert.deepEqual(accessClaims.scopes, ['openid', 'email', 'profile']);
    assert.equal(fetchCount, 1);
  });

  it('refreshes JWKS automatically on key rotation (new kid)', async () => {
    fetchCount = 0;
    activeKeys = [jwk1];
    const verifier = new CognitoJwtVerifier({
      region,
      userPoolId,
      allowedClientIds: [webClientId],
      jwksUrl,
      rotationRefreshCooldownMs: 0,
    });

    const now = Math.floor(Date.now() / 1000);
    const token1 = signRs256(
      { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
      { sub: 'u1', iss: issuer, aud: webClientId, token_use: 'id', exp: now + 300 },
      key1.privateKey,
    );
    await verifier.verify(token1);
    assert.equal(fetchCount, 1);

    // Rotate JWKS to publish key-2
    activeKeys = [jwk1, jwk2];
    const token2 = signRs256(
      { alg: 'RS256', kid: 'kid-2', typ: 'JWT' },
      { sub: 'u2', iss: issuer, aud: webClientId, token_use: 'id', exp: now + 300 },
      key2.privateKey,
    );
    const claims2 = await verifier.verify(token2);
    assert.equal(claims2.sub, 'u2');
    assert.equal(fetchCount, 2);
  });

  it('rejects tampered, expired, wrong-issuer, wrong-client, and alg-downgrade tokens', async () => {
    activeKeys = [jwk1];
    const verifier = new CognitoJwtVerifier({
      region,
      userPoolId,
      allowedClientIds: [webClientId],
      jwksUrl,
      clockSkewSeconds: 0,
    });
    const now = Math.floor(Date.now() / 1000);

    // Tampered payload
    const valid = signRs256(
      { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
      {
        sub: 'u1',
        'custom:tenant_id': 'tnt-a',
        iss: issuer,
        aud: webClientId,
        token_use: 'id',
        exp: now + 300,
      },
      key1.privateKey,
    );
    const [h, , s] = valid.split('.');
    const forgedPayload = b64url(
      JSON.stringify({
        sub: 'u1',
        'custom:tenant_id': 'tnt-victim',
        iss: issuer,
        aud: webClientId,
        token_use: 'id',
        exp: now + 300,
      }),
    );
    await assert.rejects(() => verifier.verify(`${h}.${forgedPayload}.${s}`), AuthError);

    // Expired token
    const expired = signRs256(
      { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
      { sub: 'u1', iss: issuer, aud: webClientId, token_use: 'id', exp: now - 10 },
      key1.privateKey,
    );
    await assert.rejects(() => verifier.verify(expired), /expired/i);

    // Wrong issuer
    const wrongIss = signRs256(
      { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
      {
        sub: 'u1',
        iss: 'https://cognito-idp.us-east-2.amazonaws.com/us-east-2_WRONG',
        aud: webClientId,
        token_use: 'id',
        exp: now + 300,
      },
      key1.privateKey,
    );
    await assert.rejects(() => verifier.verify(wrongIss), /issuer/i);

    // Unauthorized client ID
    const wrongClient = signRs256(
      { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
      {
        sub: 'u1',
        iss: issuer,
        aud: 'evil-client-id',
        token_use: 'id',
        exp: now + 300,
      },
      key1.privateKey,
    );
    await assert.rejects(() => verifier.verify(wrongClient), /client ID/i);

    // Algorithm downgrade attack (HS256)
    const hsHeader = b64url(JSON.stringify({ alg: 'HS256', kid: 'kid-1', typ: 'JWT' }));
    const payload = b64url(
      JSON.stringify({ sub: 'u1', iss: issuer, aud: webClientId, token_use: 'id', exp: now + 300 }),
    );
    await assert.rejects(() => verifier.verify(`${hsHeader}.${payload}.sig`), /RS256/);
  });
});
