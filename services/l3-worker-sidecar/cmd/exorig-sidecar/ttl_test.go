package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSidecarTTLInjectionAndUpdateEndpoint(t *testing.T) {
	wsDir := t.TempDir()
	stateDir := t.TempDir()
	homeDir := t.TempDir()

	srv, err := newSidecarServer(serveConfig{
		Profile:      "claude-code",
		WorkspaceDir: wsDir,
		StateDir:     stateDir,
		AuthToken:    "ttl-sidecar-token",
	}, homeDir, http.DefaultClient)
	if err != nil {
		t.Fatalf("newSidecarServer: %v", err)
	}
	defer srv.Cleanup()

	// 1. POST /credentials with EXORIG_DEADLINE_AT & EXORIG_TTL_MAX_MINUTES writes initial ttl.json + env
	credPayload := map[string]any{
		"board_env": map[string]string{
			"EXORIG_BOARD_API_URL":   "https://api.exorig.dev",
			"EXORIG_BOARD_TOKEN":     "exb_0123456789abcdef0123456789abcdef",
			"EXORIG_PROJECT_ID":      "proj-ttl",
			"EXORIG_WORKER_ID":       "wrk-ttl",
			"EXORIG_DEADLINE_AT":     "2026-12-28T04:00:00Z",
			"EXORIG_TTL_MAX_MINUTES": "240",
		},
	}
	rawCred, _ := json.Marshal(credPayload)
	req := httptest.NewRequest(http.MethodPost, "/credentials", bytes.NewReader(rawCred))
	req.Header.Set("Authorization", "Bearer ttl-sidecar-token")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /credentials expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	envJoined := strings.Join(srv.credState.Env(), "\n")
	if !strings.Contains(envJoined, "EXORIG_DEADLINE_AT=2026-12-28T04:00:00Z") {
		t.Fatalf("expected EXORIG_DEADLINE_AT in credState env, got: %s", envJoined)
	}
	if !strings.Contains(envJoined, "EXORIG_TTL_MAX_MINUTES=240") {
		t.Fatalf("expected EXORIG_TTL_MAX_MINUTES in credState env, got: %s", envJoined)
	}

	stateTTLPath := filepath.Join(stateDir, "ttl.json")
	homeTTLPath := filepath.Join(homeDir, ".exorig-ttl.json")
	for _, p := range []string{stateTTLPath, homeTTLPath} {
		data, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("expected initial TTL file %s: %v", p, err)
		}
		var parsed ttlFileRecord
		if err := json.Unmarshal(data, &parsed); err != nil {
			t.Fatalf("parse %s: %v", p, err)
		}
		if parsed.DeadlineAt != "2026-12-28T04:00:00Z" || parsed.TTLMaxMinutes != 240 || parsed.WarningActive {
			t.Fatalf("unexpected initial TTL file %s: %+v", p, parsed)
		}
	}

	// 2. Unauthorized POST /ttl -> 401
	unauthReq := httptest.NewRequest(http.MethodPost, "/ttl", strings.NewReader(`{"deadline_at":"2026-12-28T06:00:00Z"}`))
	unauthRec := httptest.NewRecorder()
	srv.ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated POST /ttl, got %d", unauthRec.Code)
	}

	// 3. Authorized POST /ttl updates env AND atomically updates both ttl.json files
	ttlPayload := map[string]any{
		"deadline_at":       "2026-12-28T06:00:00Z",
		"ttl_max_minutes":   360,
		"warning_active":    true,
		"remaining_minutes": 14,
		"message":           "14 minutes remaining before auto-shutdown",
	}
	rawTTL, _ := json.Marshal(ttlPayload)
	ttlReq := httptest.NewRequest(http.MethodPost, "/ttl", bytes.NewReader(rawTTL))
	ttlReq.Header.Set("Authorization", "Bearer ttl-sidecar-token")
	ttlReq.Header.Set("Content-Type", "application/json")
	ttlRec := httptest.NewRecorder()
	srv.ServeHTTP(ttlRec, ttlReq)
	if ttlRec.Code != http.StatusOK {
		t.Fatalf("POST /ttl expected 200, got %d: %s", ttlRec.Code, ttlRec.Body.String())
	}

	envAfter := strings.Join(srv.credState.Env(), "\n")
	if !strings.Contains(envAfter, "EXORIG_DEADLINE_AT=2026-12-28T06:00:00Z") ||
		!strings.Contains(envAfter, "EXORIG_TTL_MAX_MINUTES=360") {
		t.Fatalf("expected updated TTL env vars, got: %s", envAfter)
	}
	// Preserve existing board token across TTL updates!
	if !strings.Contains(envAfter, "EXORIG_BOARD_TOKEN=exb_0123456789abcdef0123456789abcdef") {
		t.Fatalf("expected EXORIG_BOARD_TOKEN preserved after POST /ttl")
	}

	for _, p := range []string{stateTTLPath, homeTTLPath} {
		data, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("read updated %s: %v", p, err)
		}
		var parsed ttlFileRecord
		if err := json.Unmarshal(data, &parsed); err != nil {
			t.Fatalf("parse updated %s: %v", p, err)
		}
		if parsed.DeadlineAt != "2026-12-28T06:00:00Z" ||
			parsed.TTLMaxMinutes != 360 ||
			!parsed.WarningActive ||
			parsed.RemainingMinutes != 14 ||
			parsed.Message != "14 minutes remaining before auto-shutdown" {
			t.Fatalf("unexpected updated TTL record in %s: %+v", p, parsed)
		}
	}
}
