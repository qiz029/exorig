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

func TestWorkOSDeviceFlowSuccessWithPendingAndSlowDown(t *testing.T) {
	var polls atomic.Int32
	workosSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/user_management/authorize/device":
			if r.Method != http.MethodPost {
				http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
				return
			}
			_ = r.ParseForm()
			if r.FormValue("client_id") != "client_workos_test" {
				http.Error(w, "unexpected client_id", http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(DeviceAuthResponse{
				DeviceCode:              "wos-dev-code-123",
				UserCode:                "WORK-9942",
				VerificationURI:         "https://demo.authkit.app/device",
				VerificationURIComplete: "https://demo.authkit.app/device?user_code=WORK-9942",
				ExpiresIn:               300,
				Interval:                1,
			})
		case "/user_management/authenticate":
			_ = r.ParseForm()
			if r.FormValue("grant_type") != "urn:ietf:params:oauth:grant-type:device_code" {
				http.Error(w, "unexpected grant_type", http.StatusBadRequest)
				return
			}
			if r.FormValue("device_code") != "wos-dev-code-123" {
				http.Error(w, "unexpected device_code", http.StatusBadRequest)
				return
			}
			switch polls.Add(1) {
			case 1:
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(TokenResponse{Error: "authorization_pending"})
			case 2:
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(TokenResponse{Error: "slow_down"})
			default:
				accessJWT := makeTestJWT(map[string]any{
					"sub":    "user_01WORKOS",
					"org_id": "org_01EXORIG",
					"iss":    "https://demo.authkit.app",
					"exp":    float64(time.Now().Add(1 * time.Hour).Unix()),
				})
				_ = json.NewEncoder(w).Encode(map[string]any{
					"access_token":    accessJWT,
					"refresh_token":   "wos-refresh-xyz",
					"organization_id": "org_01EXORIG",
					"user": map[string]any{
						"id":         "user_01WORKOS",
						"email":      "sso.user@exorig.dev",
						"first_name": "Jordan",
						"last_name":  "Lee",
					},
				})
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer workosSrv.Close()

	var out bytes.Buffer
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	sess, err := Login(ctx, LoginOptions{
		AuthProvider:     "workos",
		Authority:        "https://demo.authkit.app",
		ClientID:         "client_workos_test",
		APIBaseURL:       "https://api.exorig.dev",
		WorkOSAPIBaseURL: workosSrv.URL,
		UseDeviceFlow:    true,
		NoBrowser:        true,
		HTTPClient:       workosSrv.Client(),
		Out:              &out,
		PollInterval:     10 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("WorkOS device flow failed: %v", err)
	}
	if polls.Load() != 3 {
		t.Fatalf("expected 3 polls (pending -> slow_down -> ok), got %d", polls.Load())
	}
	if sess.AuthProvider != "workos" || sess.AuthFlow != "workos-device-flow" {
		t.Fatalf("unexpected auth metadata: provider=%q flow=%q", sess.AuthProvider, sess.AuthFlow)
	}
	if sess.OrgID != "org_01EXORIG" || sess.TenantID != "org_01EXORIG" {
		t.Fatalf("expected org_id/tenant_id org_01EXORIG, got org=%q tenant=%q", sess.OrgID, sess.TenantID)
	}
	if sess.Email != "sso.user@exorig.dev" || sess.Name != "Jordan Lee" || sess.Subject != "user_01WORKOS" {
		t.Fatalf("unexpected user metadata: %+v", sess)
	}
}

func TestWorkOSDeviceFlowExpiredToken(t *testing.T) {
	workosSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/user_management/authorize/device":
			_ = json.NewEncoder(w).Encode(DeviceAuthResponse{
				DeviceCode:      "wos-dev-expired",
				UserCode:        "EXPD-0001",
				VerificationURI: "https://demo.authkit.app/device",
				ExpiresIn:       300,
				Interval:        1,
			})
		case "/user_management/authenticate":
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(TokenResponse{Error: "expired_token"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer workosSrv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	_, err := Login(ctx, LoginOptions{
		AuthProvider:     "workos",
		Authority:        "https://demo.authkit.app",
		ClientID:         "client_workos_test",
		WorkOSAPIBaseURL: workosSrv.URL,
		UseDeviceFlow:    true,
		NoBrowser:        true,
		HTTPClient:       workosSrv.Client(),
		PollInterval:     10 * time.Millisecond,
	})
	if err == nil {
		t.Fatal("expected error for expired_token")
	}
}

func TestWorkOSPKCELocalhostLogin(t *testing.T) {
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
			_ = r.ParseForm()
			accessJWT := makeTestJWT(map[string]any{
				"sub":    "user_01PKCE",
				"org_id": "org_01PKCE",
				"email":  "pkce.workos@exorig.dev",
				"exp":    float64(time.Now().Add(1 * time.Hour).Unix()),
			})
			_ = json.NewEncoder(w).Encode(TokenResponse{
				AccessToken: accessJWT,
				TokenType:   "Bearer",
				ExpiresIn:   3600,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer idp.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	sess, err := Login(ctx, LoginOptions{
		AuthProvider: "workos",
		Authority:    idp.URL,
		ClientID:     "client_workos_pkce",
		APIBaseURL:   "https://api.exorig.dev",
		NoBrowser:    true,
		HTTPClient:   idp.Client(),
		CallbackReady: func(authURL string, callbackURL string) {
			parsed, err := url.Parse(authURL)
			if err != nil {
				return
			}
			state := parsed.Query().Get("state")
			go func() {
				resp, err := http.Get(callbackURL + "?code=wos-pkce-code&state=" + url.QueryEscape(state))
				if err == nil {
					_ = resp.Body.Close()
				}
			}()
		},
	})
	if err != nil {
		t.Fatalf("WorkOS PKCE login failed: %v", err)
	}
	if sess.AuthProvider != "workos" || sess.AuthFlow != "pkce-localhost" || sess.OrgID != "org_01PKCE" {
		t.Fatalf("unexpected WorkOS PKCE session: %+v", sess)
	}
}

func TestWorkOSAuthKitUserManagementPKCE(t *testing.T) {
	var gotProviderParam string
	workosSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/user_management/authenticate":
			_ = r.ParseForm()
			if r.FormValue("grant_type") != "authorization_code" || r.FormValue("code") != "um-code-77" {
				http.Error(w, "invalid token exchange", http.StatusBadRequest)
				return
			}
			accessJWT := makeTestJWT(map[string]any{
				"sub":    "user_01UM",
				"org_id": "org_01UM",
				"exp":    float64(time.Now().Add(1 * time.Hour).Unix()),
			})
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":    accessJWT,
				"organization_id": "org_01UM",
				"user": map[string]any{
					"id":    "user_01UM",
					"email": "um@exorig.dev",
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer workosSrv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	sess, err := Login(ctx, LoginOptions{
		AuthProvider:     "workos",
		Authority:        "https://demo.authkit.app",
		ClientID:         "client_workos_um",
		APIBaseURL:       "https://api.exorig.dev",
		WorkOSAPIBaseURL: workosSrv.URL,
		NoBrowser:        true,
		HTTPClient:       workosSrv.Client(),
		CallbackReady: func(authURL string, callbackURL string) {
			parsed, err := url.Parse(authURL)
			if err != nil {
				return
			}
			gotProviderParam = parsed.Query().Get("provider")
			state := parsed.Query().Get("state")
			go func() {
				resp, err := http.Get(callbackURL + "?code=um-code-77&state=" + url.QueryEscape(state))
				if err == nil {
					_ = resp.Body.Close()
				}
			}()
		},
	})
	if err != nil {
		t.Fatalf("WorkOS AuthKit User Management PKCE failed: %v", err)
	}
	if gotProviderParam != "authkit" {
		t.Fatalf("expected provider=authkit on /user_management/authorize, got %q", gotProviderParam)
	}
	if sess.Email != "um@exorig.dev" || sess.OrgID != "org_01UM" {
		t.Fatalf("unexpected session: %+v", sess)
	}
}
