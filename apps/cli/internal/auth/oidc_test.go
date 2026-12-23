package auth

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"
	"time"
)

func makeTestJWT(claims map[string]any) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	rawClaims, _ := json.Marshal(claims)
	pld := base64.RawURLEncoding.EncodeToString(rawClaims)
	return hdr + "." + pld + ".test-sig"
}

func TestPKCELocalhostLogin(t *testing.T) {
	var expectedChallenge string
	var gotVerifier string

	var idp *httptest.Server
	idp = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			_ = json.NewEncoder(w).Encode(OIDCProviderMetadata{
				Issuer:                idp.URL,
				AuthorizationEndpoint: idp.URL + "/oauth2/authorize",
				TokenEndpoint:         idp.URL + "/oauth2/token",
			})
		case "/oauth2/token":
			if err := r.ParseForm(); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			gotVerifier = r.FormValue("code_verifier")
			if ComputeS256Challenge(gotVerifier) != expectedChallenge {
				http.Error(w, "pkce mismatch", http.StatusBadRequest)
				return
			}
			if r.FormValue("code") != "auth-code-123" {
				http.Error(w, "invalid code", http.StatusBadRequest)
				return
			}
			idTok := makeTestJWT(map[string]any{
				"sub":              "usr_pkce_42",
				"email":            "operator@exorig.dev",
				"custom:tenant_id": "tenant-alpha",
			})
			_ = json.NewEncoder(w).Encode(TokenResponse{
				AccessToken: "access-token-xyz",
				IDToken:     idTok,
				TokenType:   "Bearer",
				ExpiresIn:   3600,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer idp.Close()

	var out bytes.Buffer
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	sess, err := Login(ctx, LoginOptions{
		Authority:  idp.URL,
		ClientID:   "exorig-cli-pkce",
		APIBaseURL: "https://api.exorig.local",
		NoBrowser:  true,
		HTTPClient: idp.Client(),
		Out:        &out,
		CallbackReady: func(authURL string, callbackURL string) {
			parsed, err := url.Parse(authURL)
			if err != nil {
				return
			}
			expectedChallenge = parsed.Query().Get("code_challenge")
			state := parsed.Query().Get("state")

			go func() {
				cb := callbackURL + "?code=auth-code-123&state=" + url.QueryEscape(state)
				resp, err := http.Get(cb)
				if err == nil {
					_ = resp.Body.Close()
				}
			}()
		},
	})
	if err != nil {
		t.Fatalf("PKCE login failed: %v", err)
	}
	if sess.TenantID != "tenant-alpha" {
		t.Fatalf("expected tenant-alpha, got %q", sess.TenantID)
	}
	if sess.Email != "operator@exorig.dev" {
		t.Fatalf("expected operator@exorig.dev, got %q", sess.Email)
	}
	if sess.AuthFlow != "pkce-localhost" {
		t.Fatalf("expected pkce-localhost, got %q", sess.AuthFlow)
	}
	if gotVerifier == "" {
		t.Fatal("expected code_verifier to be sent to token endpoint")
	}
}

func TestDeviceFlowLogin(t *testing.T) {
	var polls atomic.Int32
	var idp *httptest.Server
	idp = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			_ = json.NewEncoder(w).Encode(OIDCProviderMetadata{
				Issuer:                      idp.URL,
				AuthorizationEndpoint:       idp.URL + "/oauth2/authorize",
				TokenEndpoint:               idp.URL + "/oauth2/token",
				DeviceAuthorizationEndpoint: idp.URL + "/oauth2/device_authorization",
			})
		case "/oauth2/device_authorization":
			_ = json.NewEncoder(w).Encode(DeviceAuthResponse{
				DeviceCode:      "dev-code-99",
				UserCode:        "EXOR-7742",
				VerificationURI: "https://console.exorig.local/cli-auth",
				ExpiresIn:       300,
				Interval:        1,
			})
		case "/oauth2/token":
			n := polls.Add(1)
			if n == 1 {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(TokenResponse{Error: "authorization_pending"})
				return
			}
			idTok := makeTestJWT(map[string]any{
				"sub":       "usr_dev_99",
				"email":     "headless@exorig.dev",
				"tenant_id": "tenant-beta",
			})
			_ = json.NewEncoder(w).Encode(TokenResponse{
				AccessToken: "device-access-token",
				IDToken:     idTok,
				TokenType:   "Bearer",
				ExpiresIn:   1800,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer idp.Close()

	var out bytes.Buffer
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	sess, err := Login(ctx, LoginOptions{
		Authority:     idp.URL,
		ClientID:      "exorig-cli-device",
		APIBaseURL:    "https://api.exorig.local",
		UseDeviceFlow: true,
		NoBrowser:     true,
		HTTPClient:    idp.Client(),
		Out:           &out,
		PollInterval:  10 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("device flow login failed: %v", err)
	}
	if sess.TenantID != "tenant-beta" {
		t.Fatalf("expected tenant-beta, got %q", sess.TenantID)
	}
	if sess.AuthFlow != "device-flow" {
		t.Fatalf("expected device-flow, got %q", sess.AuthFlow)
	}
	if polls.Load() < 2 {
		t.Fatalf("expected at least 2 poll attempts, got %d", polls.Load())
	}
}

func TestDiscoverMetadataCognitoCustomDomainFallback(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	}))
	defer srv.Close()

	meta, err := DiscoverMetadata(context.Background(), srv.Client(), srv.URL)
	if err != nil {
		t.Fatalf("DiscoverMetadata fallback failed: %v", err)
	}
	if meta.AuthorizationEndpoint != srv.URL+"/oauth2/authorize" {
		t.Fatalf("unexpected authorize endpoint: %q", meta.AuthorizationEndpoint)
	}
	if meta.TokenEndpoint != srv.URL+"/oauth2/token" {
		t.Fatalf("unexpected token endpoint: %q", meta.TokenEndpoint)
	}
}
