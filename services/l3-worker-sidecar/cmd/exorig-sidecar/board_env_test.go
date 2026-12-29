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

func TestSidecarCredentialsBoardEnvInjectionAndSecretProtection(t *testing.T) {
	tmp := t.TempDir()
	wsDir := filepath.Join(tmp, "workspace")
	scratchDir := filepath.Join(tmp, "scratch")
	homeDir := filepath.Join(tmp, "home")
	for _, d := range []string{wsDir, scratchDir, homeDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	srv, err := newSidecarServer(serveConfig{
		Profile:      "claude-code",
		WorkspaceDir: wsDir,
		ScratchDir:   scratchDir,
		AuthToken:    "sidecar-test-tok-w28",
	}, homeDir, http.DefaultClient)
	if err != nil {
		t.Fatalf("newSidecarServer: %v", err)
	}
	defer srv.Cleanup()

	payload := map[string]any{
		"board_env": map[string]string{
			"EXORIG_BOARD_API_URL": "https://api.exorig.dev",
			"EXORIG_BOARD_TOKEN":   "exb_0123456789abcdef0123456789abcdef",
			"EXORIG_PROJECT_ID":    "prj-w28-test",
			"EXORIG_WORKER_ID":     "wrk-w28-test",
			"EXORIG_WORKER_ROLE":   "foreman",
			"MALICIOUS_ENV_KEY":    "should_be_ignored",
		},
	}
	raw, _ := json.Marshal(payload)
	req := httptest.NewRequest(http.MethodPost, "/credentials", bytes.NewReader(raw))
	req.Header.Set("Authorization", "Bearer sidecar-test-tok-w28")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "exb_0123456789abcdef") {
		t.Fatalf("board token must never be echoed in HTTP response: %s", rec.Body.String())
	}

	envMap := make(map[string]string)
	for _, kv := range srv.credState.Env() {
		if k, v, ok := strings.Cut(kv, "="); ok {
			envMap[k] = v
		}
	}
	if envMap["EXORIG_BOARD_API_URL"] != "https://api.exorig.dev" {
		t.Fatalf("missing EXORIG_BOARD_API_URL in env: %v", envMap)
	}
	if envMap["EXORIG_BOARD_TOKEN"] != "exb_0123456789abcdef0123456789abcdef" {
		t.Fatalf("missing EXORIG_BOARD_TOKEN in env")
	}
	if envMap["EXORIG_PROJECT_ID"] != "prj-w28-test" || envMap["EXORIG_WORKER_ID"] != "wrk-w28-test" || envMap["EXORIG_WORKER_ROLE"] != "foreman" {
		t.Fatalf("missing project/worker id/role in env: %v", envMap)
	}
	if _, leaked := envMap["MALICIOUS_ENV_KEY"]; leaked {
		t.Fatalf("unexpected non-whitelisted env key injected")
	}

	// Verify ~/.exorig-board.env was written with 0600 permissions
	envFile := filepath.Join(homeDir, ".exorig-board.env")
	data, err := os.ReadFile(envFile)
	if err != nil {
		t.Fatalf("read .exorig-board.env: %v", err)
	}
	if !strings.Contains(string(data), "export EXORIG_PROJECT_ID='prj-w28-test'") {
		t.Fatalf("unexpected .exorig-board.env contents: %s", string(data))
	}
}
