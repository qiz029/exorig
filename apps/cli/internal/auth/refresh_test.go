package auth

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/exorig/cli/internal/config"
)

func makeRefreshTestJWT(claims map[string]any) string {
	hdr, _ := json.Marshal(map[string]string{"alg": "RS256", "typ": "JWT"})
	pay, _ := json.Marshal(claims)
	return base64.RawURLEncoding.EncodeToString(hdr) + "." + base64.RawURLEncoding.EncodeToString(pay) + ".sig"
}

func TestRefreshSessionWorkOSJSONAndRotatingRefreshToken(t *testing.T) {
	now := time.Date(2026, 12, 24, 14, 0, 0, 0, time.UTC)
	freshExp := now.Add(5 * time.Minute).Unix()
	freshAccess := makeRefreshTestJWT(map[string]any{
		"sub":   "user_w1",
		"email": "dev@example.com",
		"exp":   freshExp,
	})

	var gotContentType string
	var gotBody map[string]string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/user_management/authenticate" {
			http.NotFound(w, r)
			return
		}
		gotContentType = r.Header.Get("Content-Type")
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token":  freshAccess,
			"refresh_token": "rt_rotated_2",
			"user": map[string]string{
				"id":         "user_w1",
				"email":      "dev@example.com",
				"first_name": "Alex",
				"last_name":  "Dev",
			},
		})
	}))
	defer srv.Close()

	orig := &config.Session{
		AccessToken:  "old-expired-token",
		RefreshToken: "rt_initial_1",
		TokenType:    "Bearer",
		ExpiresAt:    now.Add(-2 * time.Minute),
		TenantID:     "tenant-keep-me",
		Subject:      "user_w1",
		Email:        "dev@example.com",
		Authority:    "https://demo.authkit.app",
		ClientID:     "client_test_workos",
		APIBaseURL:   "https://api.exorig.dev",
		AuthProvider: config.AuthProviderWorkOS,
		AuthFlow:     "workos-device-flow",
	}

	refreshed, err := RefreshSession(context.Background(), orig, RefreshOptions{
		HTTPClient:       srv.Client(),
		WorkOSAPIBaseURL: srv.URL,
		Now:              func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("RefreshSession(workos) failed: %v", err)
	}
	if !strings.HasPrefix(gotContentType, "application/json") {
		t.Fatalf("expected JSON Content-Type, got %q", gotContentType)
	}
	if gotBody["grant_type"] != "refresh_token" || gotBody["client_id"] != "client_test_workos" || gotBody["refresh_token"] != "rt_initial_1" {
		t.Fatalf("unexpected WorkOS refresh body: %+v", gotBody)
	}
	if refreshed.AccessToken != freshAccess || refreshed.RefreshToken != "rt_rotated_2" {
		t.Fatalf("expected rotated tokens, got access=%q refresh=%q", refreshed.AccessToken, refreshed.RefreshToken)
	}
	if refreshed.TenantID != "tenant-keep-me" || refreshed.Authority != orig.Authority || refreshed.ClientID != orig.ClientID || refreshed.APIBaseURL != orig.APIBaseURL || refreshed.AuthFlow != "workos-device-flow" {
		t.Fatalf("expected session metadata preserved, got %+v", refreshed)
	}
	if refreshed.ExpiresAt.Unix() != freshExp || refreshed.Name != "Alex Dev" {
		t.Fatalf("unexpected refreshed metadata: exp=%v name=%q", refreshed.ExpiresAt, refreshed.Name)
	}
}

func TestRefreshSessionCognitoForm(t *testing.T) {
	now := time.Date(2026, 12, 24, 14, 0, 0, 0, time.UTC)
	freshID := makeRefreshTestJWT(map[string]any{
		"sub":              "cog-sub-1",
		"email":            "cog@example.com",
		"custom:tenant_id": "tenant-cog",
		"exp":              now.Add(1 * time.Hour).Unix(),
	})

	var gotGrant, gotClient, gotRefresh string
	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			_ = json.NewEncoder(w).Encode(OIDCProviderMetadata{
				Issuer:        srvURL,
				TokenEndpoint: srvURL + "/oauth2/token",
			})
		case "/oauth2/token":
			_ = r.ParseForm()
			gotGrant = r.FormValue("grant_type")
			gotClient = r.FormValue("client_id")
			gotRefresh = r.FormValue("refresh_token")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": "cog-access-fresh",
				"id_token":     freshID,
				"expires_in":   3600,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	orig := &config.Session{
		AccessToken:  "cog-old",
		IDToken:      "cog-old-id",
		RefreshToken: "cog-rt-1",
		ExpiresAt:    now.Add(-5 * time.Minute),
		TenantID:     "tenant-cog",
		Authority:    srv.URL,
		ClientID:     "cog-client-1",
		APIBaseURL:   "https://api.exorig.dev",
		AuthProvider: config.AuthProviderCognito,
		AuthFlow:     "pkce-localhost",
	}

	refreshed, err := RefreshSession(context.Background(), orig, RefreshOptions{
		HTTPClient: srv.Client(),
		Now:        func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("RefreshSession(cognito) failed: %v", err)
	}
	if gotGrant != "refresh_token" || gotClient != "cog-client-1" || gotRefresh != "cog-rt-1" {
		t.Fatalf("unexpected cognito refresh form: grant=%q client=%q rt=%q", gotGrant, gotClient, gotRefresh)
	}
	// Cognito often omits refresh_token on refresh; must retain previous refresh_token.
	if refreshed.RefreshToken != "cog-rt-1" || refreshed.IDToken != freshID || refreshed.AccessToken != "cog-access-fresh" {
		t.Fatalf("unexpected cognito refreshed session: %+v", refreshed)
	}
}

func TestEnsureValidSessionConcurrentCallsSingleRefresh(t *testing.T) {
	now := time.Date(2026, 12, 24, 14, 0, 0, 0, time.UTC)
	freshAccess := makeRefreshTestJWT(map[string]any{
		"sub":   "user_conc",
		"email": "conc@example.com",
		"exp":   now.Add(10 * time.Minute).Unix(),
	})

	var refreshHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/user_management/authenticate" {
			http.NotFound(w, r)
			return
		}
		hits := refreshHits.Add(1)
		// Simulate slight network latency so all goroutines queue on the lockfile.
		time.Sleep(25 * time.Millisecond)
		if hits > 1 {
			// Single-use refresh token would be rejected on a second call!
			http.Error(w, `{"error":"invalid_grant"}`, http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token":  freshAccess,
			"refresh_token": "rt_rotated_single_use",
		})
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken:  "expired-tok",
		RefreshToken: "rt_single_use_initial",
		TokenType:    "Bearer",
		ExpiresAt:    now.Add(30 * time.Second), // within 60s skew window -> needs proactive refresh!
		TenantID:     "tenant-conc",
		Subject:      "user_conc",
		Email:        "conc@example.com",
		Authority:    "https://demo.authkit.app",
		ClientID:     "client_conc",
		APIBaseURL:   "https://api.exorig.dev",
		AuthProvider: config.AuthProviderWorkOS,
		AuthFlow:     "workos-device-flow",
	}); err != nil {
		t.Fatal(err)
	}

	const concurrency = 8
	var wg sync.WaitGroup
	errs := make(chan error, concurrency)
	tokens := make(chan string, concurrency)

	for i := 0; i < concurrency; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s, err := EnsureValidSession(context.Background(), sessPath, srv.Client(), now, srv.URL)
			if err != nil {
				errs <- err
				return
			}
			tokens <- s.AccessToken
		}()
	}
	wg.Wait()
	close(errs)
	close(tokens)

	for err := range errs {
		t.Fatalf("concurrent EnsureValidSession failed: %v", err)
	}
	if refreshHits.Load() != 1 {
		t.Fatalf("expected EXACTLY 1 refresh HTTP call across %d concurrent callers, got %d", concurrency, refreshHits.Load())
	}
	for tok := range tokens {
		if tok != freshAccess {
			t.Fatalf("expected all callers to receive fresh access token, got %q", tok)
		}
	}

	saved, err := config.LoadSession(sessPath)
	if err != nil {
		t.Fatal(err)
	}
	if saved.RefreshToken != "rt_rotated_single_use" || saved.AccessToken != freshAccess {
		t.Fatalf("expected rotated refresh_token persisted on disk, got %+v", saved)
	}
}
