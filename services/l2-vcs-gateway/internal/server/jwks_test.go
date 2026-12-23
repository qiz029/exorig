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

func TestWorkOSAuthKitStandardOIDCAndDefaults(t *testing.T) {
	ctx := context.Background()

	// 1. Default JWKS URL derivation for WorkOS AuthKit, WorkOS User Management, and Cognito.
	if got := DefaultJWKSURL("https://demo.authkit.app"); got != "https://demo.authkit.app/oauth2/jwks" {
		t.Fatalf("unexpected AuthKit default JWKS URL: %q", got)
	}
	if got := DefaultJWKSURL("https://api.workos.com/user_management/client_test"); got != "https://api.workos.com/sso/jwks/client_test" {
		t.Fatalf("unexpected WorkOS User Management default JWKS URL: %q", got)
	}
	if got := DefaultJWKSURL("https://cognito-idp.us-east-2.amazonaws.com/us-east-2_TEST"); got != "https://cognito-idp.us-east-2.amazonaws.com/us-east-2_TEST/.well-known/jwks.json" {
		t.Fatalf("unexpected Cognito default JWKS URL: %q", got)
	}

	workosKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}

	// Serve JWKS at /oauth2/jwks (WorkOS AuthKit convention).
	jwksSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/oauth2/jwks" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"keys": []map[string]any{rsaToJWK("workos-kid-1", &workosKey.PublicKey)},
		})
	}))
	defer jwksSrv.Close()

	now := time.Date(2026, 12, 23, 22, 0, 0, 0, time.UTC)
	workosIssuer := "https://demo.authkit.app"

	verifier, err := NewCognitoJWKSVerifier(CognitoJWKSConfig{
		Issuer:           workosIssuer,
		JWKSURL:          jwksSrv.URL + "/oauth2/jwks",
		AllowedClientIDs: []string{"client_01EXORIGWEB", "client_01EXORIGCLI"},
		HTTPClient:       jwksSrv.Client(),
		Now:              func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewCognitoJWKSVerifier for WorkOS failed: %v", err)
	}

	// 2. Realistic WorkOS AuthKit RS256 token (NO token_use, uses org_id + azp).
	workosTok := signRS256JWT(t, workosKey, "workos-kid-1", map[string]any{
		"iss":    workosIssuer,
		"sub":    "user_01JXYZ000000000000000001",
		"org_id": "org_01JABC000000000000000001",
		"role":   "member",
		"azp":    "client_01EXORIGWEB",
		"exp":    now.Add(30 * time.Minute).Unix(),
	})
	id, err := verifier.Verify(ctx, workosTok)
	if err != nil {
		t.Fatalf("expected WorkOS RS256 token to verify cleanly: %v", err)
	}
	if id.TenantID != "org_01JABC000000000000000001" || id.Subject != "user_01JXYZ000000000000000001" || id.Role != "member" {
		t.Fatalf("unexpected WorkOS identity: %+v", id)
	}

	// 2b. Live WorkOS User Management JWT format (`iss: https://api.workos.com/user_management/<client_id>`, NO aud/azp/token_use).
	workosUMTok := signRS256JWT(t, workosKey, "workos-kid-1", map[string]any{
		"iss":    "https://api.workos.com/user_management/client_01EXORIGWEB",
		"sub":    "user_01JXYZ000000000000000002",
		"org_id": "org_01JABC000000000000000002",
		"role":   "admin",
		"exp":    now.Add(30 * time.Minute).Unix(),
	})
	idUM, err := verifier.Verify(ctx, workosUMTok)
	if err != nil {
		t.Fatalf("expected WorkOS User Management RS256 token (no aud/token_use) to verify cleanly: %v", err)
	}
	if idUM.TenantID != "org_01JABC000000000000000002" || idUM.Subject != "user_01JXYZ000000000000000002" || idUM.Role != "admin" {
		t.Fatalf("unexpected WorkOS User Management identity: %+v", idUM)
	}

	// Reject unauthorized WorkOS User Management client_id in iss.
	rogueUMTok := signRS256JWT(t, workosKey, "workos-kid-1", map[string]any{
		"iss":    "https://api.workos.com/user_management/client_01ROGUE",
		"sub":    "user_01JXYZ",
		"org_id": "org_01JABC",
		"exp":    now.Add(30 * time.Minute).Unix(),
	})
	if _, err := verifier.Verify(ctx, rogueUMTok); err == nil {
		t.Fatalf("expected unauthorized WorkOS User Management client_id issuer to fail")
	}

	// 3. Tenant claim precedence: custom:tenant_id -> tenant_id -> org_id.
	precedenceTok := signRS256JWT(t, workosKey, "workos-kid-1", map[string]any{
		"iss":              workosIssuer,
		"sub":              "user_01JXYZ",
		"custom:tenant_id": "tenant-custom-wins",
		"tenant_id":        "tenant-plain",
		"org_id":           "org_01IGNORED",
		"aud":              []string{"client_01EXORIGCLI"},
		"exp":              now.Add(30 * time.Minute).Unix(),
	})
	idPref, err := verifier.Verify(ctx, precedenceTok)
	if err != nil || idPref.TenantID != "tenant-custom-wins" {
		t.Fatalf("expected custom:tenant_id precedence, got id=%+v err=%v", idPref, err)
	}

	plainTenantTok := signRS256JWT(t, workosKey, "workos-kid-1", map[string]any{
		"iss":       workosIssuer,
		"sub":       "user_01JXYZ",
		"tenant_id": "tenant-plain-wins",
		"org_id":    "org_01IGNORED",
		"client_id": "client_01EXORIGCLI",
		"exp":       now.Add(30 * time.Minute).Unix(),
	})
	idPlain, err := verifier.Verify(ctx, plainTenantTok)
	if err != nil || idPlain.TenantID != "tenant-plain-wins" {
		t.Fatalf("expected tenant_id precedence over org_id, got id=%+v err=%v", idPlain, err)
	}

	// 4. Reject tampered WorkOS token, HS256 downgrade, wrong issuer, and wrong azp/aud.
	parts := strings.Split(workosTok, ".")
	tamperedPayload, _ := json.Marshal(map[string]any{
		"iss":    workosIssuer,
		"sub":    "user_01JXYZ000000000000000001",
		"org_id": "org_01VICTIM",
		"azp":    "client_01EXORIGWEB",
		"exp":    now.Add(30 * time.Minute).Unix(),
	})
	tamperedWorkosTok := parts[0] + "." + base64.RawURLEncoding.EncodeToString(tamperedPayload) + "." + parts[2]
	if _, err := verifier.Verify(ctx, tamperedWorkosTok); err == nil {
		t.Fatalf("expected tampered WorkOS token to fail")
	}

	hs256WorkosTok := makeTestJWT([]byte("downgrade-secret"), map[string]any{
		"iss":    workosIssuer,
		"sub":    "user_01JXYZ",
		"org_id": "org_01JABC000000000000000001",
		"azp":    "client_01EXORIGWEB",
		"exp":    now.Add(30 * time.Minute).Unix(),
	})
	if _, err := verifier.Verify(ctx, hs256WorkosTok); err == nil {
		t.Fatalf("expected HS256 downgrade against WorkOS verifier to fail")
	}

	wrongIssTok := signRS256JWT(t, workosKey, "workos-kid-1", map[string]any{
		"iss":    "https://evil.authkit.app",
		"sub":    "user_01JXYZ",
		"org_id": "org_01JABC000000000000000001",
		"azp":    "client_01EXORIGWEB",
		"exp":    now.Add(30 * time.Minute).Unix(),
	})
	if _, err := verifier.Verify(ctx, wrongIssTok); err == nil {
		t.Fatalf("expected wrong-issuer WorkOS token to fail")
	}

	// 5. Cognito issuer strictly requires token_use (`id` | `access`).
	cognitoStrictVerifier, err := NewCognitoJWKSVerifier(CognitoJWKSConfig{
		Issuer:     "https://cognito-idp.us-east-2.amazonaws.com/us-east-2_TEST",
		JWKSURL:    jwksSrv.URL + "/oauth2/jwks",
		HTTPClient: jwksSrv.Client(),
		Now:        func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewCognitoJWKSVerifier strict cognito failed: %v", err)
	}
	missingTokenUseTok := signRS256JWT(t, workosKey, "workos-kid-1", map[string]any{
		"iss":              "https://cognito-idp.us-east-2.amazonaws.com/us-east-2_TEST",
		"sub":              "user-cognito",
		"custom:tenant_id": "tenant-1",
		"exp":              now.Add(30 * time.Minute).Unix(),
	})
	if _, err := cognitoStrictVerifier.Verify(ctx, missingTokenUseTok); err == nil {
		t.Fatalf("expected Cognito issuer verifier to reject token without token_use")
	}

	// 6. End-to-end HTTP middleware test with WorkOS AuthKit token.
	srv := New(Config{
		Driver: driver.NewMemoryDriver(),
		Auth: AuthConfig{
			AllowTenantHeader: false,
			TokenVerifier:     verifier,
		},
	})
	rec := doReq(t, srv, http.MethodPost, "/v1/repos", map[string]string{
		"Authorization": "Bearer " + workosTok,
	}, map[string]any{"repo_id": "repo-workos"})
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 for valid WorkOS JWT, got %d: %s", rec.Code, rec.Body.String())
	}
	rec = doReq(t, srv, http.MethodPost, "/v1/leases/acquire", map[string]string{
		"Authorization": "Bearer " + workosTok,
	}, map[string]any{
		"tenant_id": "org_01OTHER",
		"repo_id":   "repo-workos",
		"branch":    "main",
		"path":      "assets/item.bin",
		"worker_id": "w1",
		"task_id":   "t1",
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on cross-tenant spoofing with WorkOS JWT, got %d: %s", rec.Code, rec.Body.String())
	}
}
