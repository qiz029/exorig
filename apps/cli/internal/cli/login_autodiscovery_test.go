package cli

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/exorig/cli/internal/config"
)

func makeDummyJWT(claims map[string]any) string {
	hdr, _ := json.Marshal(map[string]string{"alg": "RS256", "typ": "JWT"})
	pay, _ := json.Marshal(claims)
	return base64.RawURLEncoding.EncodeToString(hdr) + "." + base64.RawURLEncoding.EncodeToString(pay) + ".sig"
}

func TestCLIBareLoginDeviceFlowAutoDiscoversWorkOS(t *testing.T) {
	var discoveryHits atomic.Int32
	var seenDeviceClientID string

	// Mock WorkOS User Management Device Flow API.
	workosSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/user_management/authorize/device":
			_ = r.ParseForm()
			seenDeviceClientID = r.FormValue("client_id")
			if seenDeviceClientID == "" {
				var body map[string]string
				_ = json.NewDecoder(r.Body).Decode(&body)
				seenDeviceClientID = body["client_id"]
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"device_code":               "dev-code-123",
				"user_code":                 "ABCD-EFGH",
				"verification_uri":          "https://demo.authkit.app/device",
				"verification_uri_complete": "https://demo.authkit.app/device?user_code=ABCD-EFGH",
				"expires_in":                300,
				"interval":                  1,
			})
		case "/user_management/authenticate":
			tok := makeDummyJWT(map[string]any{
				"sub":   "user_01AUTO",
				"email": "dev@example.com",
				"exp":   time.Now().Add(time.Hour).Unix(),
			})
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":    tok,
				"refresh_token":   "ref-123",
				"organization_id": "org_01AUTO",
				"user": map[string]string{
					"id":    "user_01AUTO",
					"email": "dev@example.com",
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer workosSrv.Close()

	// Mock Control Plane serving public GET /api/v1/auth/config.
	cpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/auth/config" {
			discoveryHits.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]string{
				"auth_provider": "workos",
				"authority":     "https://demo.authkit.app",
				"client_id":     "client_01DISCOVERED",
				"web_url":       "https://app.exorig.dev",
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer cpSrv.Close()

	sessionPath := filepath.Join(t.TempDir(), "session.json")
	var outBuf, errBuf bytes.Buffer

	// Bare `exorig login --device --no-browser` with NO --authority, --client-id, or --auth-provider flags!
	err := Execute(context.Background(), []string{"login", "--device", "--no-browser"}, Dependencies{
		Out:              &outBuf,
		ErrOut:           &errBuf,
		SessionPath:      sessionPath,
		HTTPClient:       cpSrv.Client(),
		WorkOSAPIBaseURL: workosSrv.URL,
		PollInterval:     5 * time.Millisecond,
		Getenv: func(k string) string {
			switch k {
			case "EXORIG_API_URL":
				return cpSrv.URL
			case "EXORIG_NO_UPDATE_CHECK":
				return "1"
			default:
				return ""
			}
		},
	})
	if err != nil {
		t.Fatalf("bare exorig login --device failed: %v\nstdout=%s\nstderr=%s", err, outBuf.String(), errBuf.String())
	}
	if discoveryHits.Load() != 1 {
		t.Fatalf("expected 1 discovery call to /api/v1/auth/config, got %d", discoveryHits.Load())
	}
	if seenDeviceClientID != "client_01DISCOVERED" {
		t.Fatalf("expected WorkOS device flow to receive discovered client_id, got %q", seenDeviceClientID)
	}

	sess, err := config.LoadSession(sessionPath)
	if err != nil {
		t.Fatalf("LoadSession failed: %v", err)
	}
	if sess.AuthProvider != config.AuthProviderWorkOS || sess.ClientID != "client_01DISCOVERED" || sess.Authority != "https://demo.authkit.app" {
		t.Fatalf("unexpected saved session: %+v", sess)
	}

	// Bare `exorig login --no-browser` (WITHOUT --device) MUST ALSO default to WorkOS Device Flow!
	sessionPath2 := filepath.Join(t.TempDir(), "session2.json")
	outBuf.Reset()
	errBuf.Reset()
	err = Execute(context.Background(), []string{"login", "--no-browser"}, Dependencies{
		Out:              &outBuf,
		ErrOut:           &errBuf,
		SessionPath:      sessionPath2,
		HTTPClient:       cpSrv.Client(),
		WorkOSAPIBaseURL: workosSrv.URL,
		PollInterval:     5 * time.Millisecond,
		Getenv: func(k string) string {
			switch k {
			case "EXORIG_API_URL":
				return cpSrv.URL
			case "EXORIG_NO_UPDATE_CHECK":
				return "1"
			default:
				return ""
			}
		},
	})
	if err != nil {
		t.Fatalf("bare exorig login (no --device) failed: %v\nstdout=%s\nstderr=%s", err, outBuf.String(), errBuf.String())
	}
	sess2, err := config.LoadSession(sessionPath2)
	if err != nil {
		t.Fatalf("LoadSession(2) failed: %v", err)
	}
	if sess2.AuthFlow != "workos-device-flow" {
		t.Fatalf("expected bare WorkOS login to default to workos-device-flow, got %q", sess2.AuthFlow)
	}
}

func TestCLILoginExplicitFlagsOverrideDiscoveryAndFailureErrorsCleanly(t *testing.T) {
	var discoveryHits atomic.Int32
	var seenClientID string

	workosSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/user_management/authorize/device":
			_ = r.ParseForm()
			seenClientID = r.FormValue("client_id")
			if seenClientID == "" {
				var body map[string]string
				_ = json.NewDecoder(r.Body).Decode(&body)
				seenClientID = body["client_id"]
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"device_code":      "dev-override",
				"user_code":        "OVER-RIDE",
				"verification_uri": "https://override.authkit.app/device",
				"expires_in":       300,
				"interval":         1,
			})
		case "/user_management/authenticate":
			tok := makeDummyJWT(map[string]any{
				"sub":   "user_01OVERRIDE",
				"email": "override@example.com",
				"exp":   time.Now().Add(time.Hour).Unix(),
			})
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": tok,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer workosSrv.Close()

	// Control plane returning 503 on /api/v1/auth/config.
	failingCP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		discoveryHits.Add(1)
		http.Error(w, "down", http.StatusServiceUnavailable)
	}))
	defer failingCP.Close()

	// 1. Explicit flags override discovery completely even WITHOUT --web-url (0 discovery calls, login succeeds!).
	sessionPath := filepath.Join(t.TempDir(), "session.json")
	var outBuf, errBuf bytes.Buffer
	err := Execute(context.Background(), []string{
		"login", "--device", "--no-browser",
		"--api-url", failingCP.URL,
		"--auth-provider", "workos",
		"--authority", "https://override.authkit.app",
		"--client-id", "client_01EXPLICIT",
	}, Dependencies{
		Out:              &outBuf,
		ErrOut:           &errBuf,
		SessionPath:      sessionPath,
		HTTPClient:       workosSrv.Client(),
		WorkOSAPIBaseURL: workosSrv.URL,
		PollInterval:     5 * time.Millisecond,
		Getenv: func(k string) string {
			if k == "EXORIG_NO_UPDATE_CHECK" {
				return "1"
			}
			return ""
		},
	})
	if err != nil {
		t.Fatalf("explicit flag override login failed: %v", err)
	}
	if discoveryHits.Load() != 0 {
		t.Fatalf("expected 0 discovery calls when all flags explicitly provided, got %d", discoveryHits.Load())
	}
	if seenClientID != "client_01EXPLICIT" {
		t.Fatalf("expected explicit client_id, got %q", seenClientID)
	}

	// 2. When discovery fails AND user did NOT pass explicit --authority/--client-id,
	//    return a clear actionable error (NEVER silently fall back to legacy Cognito!).
	outBuf.Reset()
	errBuf.Reset()
	err = Execute(context.Background(), []string{"login", "--device", "--no-browser", "--api-url", failingCP.URL}, Dependencies{
		Out:        &outBuf,
		ErrOut:     &errBuf,
		HTTPClient: failingCP.Client(),
		Getenv: func(k string) string {
			if k == "EXORIG_NO_UPDATE_CHECK" {
				return "1"
			}
			return ""
		},
	})
	if err == nil {
		t.Fatalf("expected error when discovery fails without explicit flags")
	}
	if !strings.Contains(err.Error(), "/api/v1/auth/config") || !strings.Contains(err.Error(), "--authority") {
		t.Fatalf("expected actionable error referencing /api/v1/auth/config and --authority, got: %v", err)
	}
}
