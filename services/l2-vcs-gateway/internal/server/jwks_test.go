package server

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/exorig/l2-vcs-gateway/internal/driver"
)

func rsaToJWK(kid string, pub *rsa.PublicKey) map[string]any {
	eBytes := big.NewInt(int64(pub.E)).Bytes()
	return map[string]any{
		"kty": "RSA",
		"kid": kid,
		"use": "sig",
		"alg": "RS256",
		"n":   base64.RawURLEncoding.EncodeToString(pub.N.Bytes()),
		"e":   base64.RawURLEncoding.EncodeToString(eBytes),
	}
}

func signRS256JWT(t *testing.T, key *rsa.PrivateKey, kid string, claims map[string]any) string {
	t.Helper()
	headerBytes, err := json.Marshal(map[string]string{
		"alg": "RS256",
		"typ": "JWT",
		"kid": kid,
	})
	if err != nil {
		t.Fatal(err)
	}
	payloadBytes, err := json.Marshal(claims)
	if err != nil {
		t.Fatal(err)
	}
	signingInput := base64.RawURLEncoding.EncodeToString(headerBytes) + "." + base64.RawURLEncoding.EncodeToString(payloadBytes)
	digest := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func TestCognitoJWKSVerifierAndHTTPMiddleware(t *testing.T) {
	ctx := context.Background()

	key1, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	key2, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	rogueKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	activeKeys := []map[string]any{rsaToJWK("kid-1", &key1.PublicKey)}
	fetchCount := 0

	jwksSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/.well-known/jwks.json" {
			http.NotFound(w, r)
			return
		}
		mu.Lock()
		fetchCount++
		keysCopy := append([]map[string]any(nil), activeKeys...)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": keysCopy})
	}))
	defer jwksSrv.Close()

	now := time.Date(2026, 12, 23, 19, 0, 0, 0, time.UTC)
	verifier, err := NewCognitoJWKSVerifier(CognitoJWKSConfig{
		Issuer:           jwksSrv.URL,
		AllowedClientIDs: []string{"web-client-id", "cli-client-id"},
		CacheTTL:         10 * time.Minute,
		RefreshCooldown:  time.Millisecond,
		HTTPClient:       jwksSrv.Client(),
		Now:              func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewCognitoJWKSVerifier failed: %v", err)
	}

	// 1. Valid Cognito ID token with custom:tenant_id passes and caches JWKS.
	validIDTok := signRS256JWT(t, key1, "kid-1", map[string]any{
		"sub":              "user-abc",
		"iss":              jwksSrv.URL,
		"aud":              "web-client-id",
		"token_use":        "id",
		"custom:tenant_id": "tenant-cognito-1",
		"custom:role":      "admin",
		"exp":              now.Add(30 * time.Minute).Unix(),
	})
	id, err := verifier.Verify(ctx, validIDTok)
	if err != nil {
		t.Fatalf("expected valid Cognito ID token to verify: %v", err)
	}
	if id.TenantID != "tenant-cognito-1" || id.Subject != "user-abc" || id.Role != "admin" {
		t.Fatalf("unexpected identity: %+v", id)
	}

	// 2. Valid Cognito Access token using client_id + cached JWKS (no extra HTTP fetch).
	validAccessTok := signRS256JWT(t, key1, "kid-1", map[string]any{
		"sub":              "user-abc",
		"iss":              jwksSrv.URL,
		"client_id":        "cli-client-id",
		"token_use":        "access",
		"custom:tenant_id": "tenant-cognito-1",
		"exp":              now.Add(30 * time.Minute).Unix(),
	})
	if _, err := verifier.Verify(ctx, validAccessTok); err != nil {
		t.Fatalf("expected valid Cognito access token to verify: %v", err)
	}
	mu.Lock()
	if fetchCount != 1 {
		t.Fatalf("expected JWKS to be fetched once (cached), got %d", fetchCount)
	}
	mu.Unlock()

	// 3. Key rotation: add kid-2 to JWKS and verify token signed by key2 triggers refresh cleanly.
	mu.Lock()
	activeKeys = append(activeKeys, rsaToJWK("kid-2", &key2.PublicKey))
	mu.Unlock()
	rotatedTok := signRS256JWT(t, key2, "kid-2", map[string]any{
		"sub":              "user-rot",
		"iss":              jwksSrv.URL,
		"aud":              "web-client-id",
		"token_use":        "id",
		"custom:tenant_id": "tenant-cognito-2",
		"exp":              now.Add(30 * time.Minute).Unix(),
	})
	id2, err := verifier.Verify(ctx, rotatedTok)
	if err != nil || id2.TenantID != "tenant-cognito-2" {
		t.Fatalf("expected rotated key token to verify, got id=%+v err=%v", id2, err)
	}

	// 4. Reject tampered payload (e.g. modifying custom:tenant_id after signing).
	parts := strings.Split(validIDTok, ".")
	tamperedPayload, _ := json.Marshal(map[string]any{
		"sub":              "user-abc",
		"iss":              jwksSrv.URL,
		"aud":              "web-client-id",
		"token_use":        "id",
		"custom:tenant_id": "victim-tenant",
		"exp":              now.Add(30 * time.Minute).Unix(),
	})
	tamperedTok := parts[0] + "." + base64.RawURLEncoding.EncodeToString(tamperedPayload) + "." + parts[2]
	if _, err := verifier.Verify(ctx, tamperedTok); err == nil {
		t.Fatalf("expected tampered token to be rejected")
	}

	// 5. Reject token signed with untrusted RSA key claiming valid kid-1.
	forgedTok := signRS256JWT(t, rogueKey, "kid-1", map[string]any{
		"sub":              "attacker",
		"iss":              jwksSrv.URL,
		"aud":              "web-client-id",
		"token_use":        "id",
		"custom:tenant_id": "tenant-cognito-1",
		"exp":              now.Add(30 * time.Minute).Unix(),
	})
	if _, err := verifier.Verify(ctx, forgedTok); err == nil {
		t.Fatalf("expected forged signature token to be rejected")
	}

	// 6. Reject HS256 algorithm confusion against RS256 verifier.
	hs256Tok := makeTestJWT([]byte("any-secret"), map[string]any{
		"iss":              jwksSrv.URL,
		"aud":              "web-client-id",
		"custom:tenant_id": "tenant-cognito-1",
		"exp":              now.Add(30 * time.Minute).Unix(),
	})
	if _, err := verifier.Verify(ctx, hs256Tok); err == nil {
		t.Fatalf("expected HS256 token to be rejected by RS256 verifier")
	}

	// 7. Reject expired token, wrong issuer, wrong client_id, and missing custom:tenant_id.
	badCases := []struct {
		name   string
		claims map[string]any
	}{
		{
			name: "expired",
			claims: map[string]any{
				"iss": jwksSrv.URL, "aud": "web-client-id", "token_use": "id",
				"custom:tenant_id": "t1", "exp": now.Add(-time.Second).Unix(),
			},
		},
		{
			name: "wrong_issuer",
			claims: map[string]any{
				"iss": "https://evil.example.com", "aud": "web-client-id", "token_use": "id",
				"custom:tenant_id": "t1", "exp": now.Add(time.Hour).Unix(),
			},
		},
		{
			name: "wrong_audience",
			claims: map[string]any{
				"iss": jwksSrv.URL, "aud": "unknown-client", "token_use": "id",
				"custom:tenant_id": "t1", "exp": now.Add(time.Hour).Unix(),
			},
		},
		{
			name: "missing_tenant_id",
			claims: map[string]any{
				"iss": jwksSrv.URL, "aud": "web-client-id", "token_use": "id",
				"exp": now.Add(time.Hour).Unix(),
			},
		},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			tok := signRS256JWT(t, key1, "kid-1", tc.claims)
			if _, err := verifier.Verify(ctx, tok); err == nil {
				t.Fatalf("expected %s token to be rejected", tc.name)
			}
		})
	}

	// 8. End-to-end HTTP server verification with CognitoJWKSVerifier:
	//    - Valid Cognito JWT succeeds for own tenant
	//    - Cross-tenant body spoofing rejected with 403 Forbidden
	//    - Tampered JWT rejected with 401 Unauthorized
	srv := New(Config{
		Driver: driver.NewMemoryDriver(),
		Auth: AuthConfig{
			AllowTenantHeader: false,
			TokenVerifier:     verifier,
		},
	})

	rec := doReq(t, srv, http.MethodPost, "/v1/repos", map[string]string{
		"Authorization": "Bearer " + validIDTok,
	}, map[string]any{"repo_id": "repo-cognito"})
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 for valid Cognito JWT, got %d: %s", rec.Code, rec.Body.String())
	}

	rec = doReq(t, srv, http.MethodPost, "/v1/leases/acquire", map[string]string{
		"Authorization": "Bearer " + validIDTok,
	}, map[string]any{
		"tenant_id": "tenant-other",
		"repo_id":   "repo-cognito",
		"branch":    "main",
		"path":      "assets/a.bin",
		"worker_id": "w1",
		"task_id":   "t1",
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on cross-tenant spoofing with Cognito JWT, got %d: %s", rec.Code, rec.Body.String())
	}

	rec = doReq(t, srv, http.MethodGet, "/v1/leases", map[string]string{
		"Authorization": "Bearer " + tamperedTok,
	}, nil)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for tampered Cognito JWT, got %d: %s", rec.Code, rec.Body.String())
	}
}
