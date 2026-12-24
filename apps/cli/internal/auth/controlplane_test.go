package auth

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDiscoverControlPlaneAuthConfig(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/auth/config" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "" {
			t.Errorf("expected unauthenticated request to /api/v1/auth/config")
		}
		_ = json.NewEncoder(w).Encode(map[string]string{
			"auth_provider": "workos",
			"authority":     "https://demo.authkit.app",
			"client_id":     "client_01TESTWORKOS",
			"web_url":       "https://app.exorig.dev",
		})
	}))
	defer srv.Close()

	cfg, err := DiscoverControlPlaneAuthConfig(context.Background(), srv.Client(), srv.URL)
	if err != nil {
		t.Fatalf("DiscoverControlPlaneAuthConfig failed: %v", err)
	}
	if cfg.AuthProvider != "workos" || cfg.Authority != "https://demo.authkit.app" || cfg.ClientID != "client_01TESTWORKOS" || cfg.WebURL != "https://app.exorig.dev" {
		t.Fatalf("unexpected auth config: %+v", cfg)
	}

	// Error on non-200 response.
	errSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
	}))
	defer errSrv.Close()
	if _, err := DiscoverControlPlaneAuthConfig(context.Background(), errSrv.Client(), errSrv.URL); err == nil || !strings.Contains(err.Error(), "503") {
		t.Fatalf("expected HTTP 503 error, got %v", err)
	}
}
