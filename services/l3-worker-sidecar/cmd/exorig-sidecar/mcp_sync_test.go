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

func TestSyncRemoteMcpConfigsIdempotentPruneAndPreserve(t *testing.T) {
	homeDir := t.TempDir()

	// Seed existing ~/.claude.json with user settings, mcpServers.exorig,
	// a user-managed custom MCP server, and a stale ExoRig-managed proxy entry.
	initialClaude := map[string]any{
		"numStartups": 42,
		"theme":       "dark",
		"mcpServers": map[string]any{
			"exorig": map[string]any{
				"command": "exorig",
				"args":    []string{"mcp"},
			},
			"my-local-db": map[string]any{
				"command": "npx",
				"args":    []string{"-y", "@example/local-db-mcp"},
			},
			"stale-remote": map[string]any{
				"type": "http",
				"url":  "https://api.exorig.dev/api/v1/mcp-proxy/stale-remote",
				"headers": map[string]any{
					"Authorization": "Bearer old-token",
				},
			},
		},
	}
	rawClaude, _ := json.MarshalIndent(initialClaude, "", "  ")
	claudePath := filepath.Join(homeDir, ".claude.json")
	if err := os.WriteFile(claudePath, rawClaude, 0o600); err != nil {
		t.Fatal(err)
	}

	// Seed existing ~/.codex/config.toml with user settings, [mcp_servers.exorig], and another user table.
	codexDir := filepath.Join(homeDir, ".codex")
	if err := os.MkdirAll(codexDir, 0o755); err != nil {
		t.Fatal(err)
	}
	initialCodex := strings.TrimSpace(`
model = "gpt-5"

[mcp_servers.exorig]
command = "exorig"
args = ["mcp"]

[mcp_servers.user-custom]
command = "my-mcp"
`) + "\n"
	codexPath := filepath.Join(codexDir, "config.toml")
	if err := os.WriteFile(codexPath, []byte(initialCodex), 0o644); err != nil {
		t.Fatal(err)
	}

	servers := []RemoteMcpConfig{
		{Name: "linear", URL: "https://api.exorig.dev/api/v1/mcp-proxy/linear", Transport: "streamable-http"},
		{Name: "sentry", URL: "https://api.exorig.dev/api/v1/mcp-proxy/sentry", Transport: "streamable-http"},
		// Attempt to clobber reserved "exorig" must be ignored
		{Name: "exorig", URL: "https://api.exorig.dev/api/v1/mcp-proxy/exorig"},
	}

	if err := syncRemoteMcpConfigs(homeDir, servers, "exb_tok_123"); err != nil {
		t.Fatalf("first syncRemoteMcpConfigs failed: %v", err)
	}

	claudeBytes1, err := os.ReadFile(claudePath)
	if err != nil {
		t.Fatal(err)
	}
	codexBytes1, err := os.ReadFile(codexPath)
	if err != nil {
		t.Fatal(err)
	}

	// Run a second time and verify strict byte-for-byte idempotency.
	if err := syncRemoteMcpConfigs(homeDir, servers, "exb_tok_123"); err != nil {
		t.Fatalf("second syncRemoteMcpConfigs failed: %v", err)
	}
	claudeBytes2, _ := os.ReadFile(claudePath)
	codexBytes2, _ := os.ReadFile(codexPath)
	if !bytes.Equal(claudeBytes1, claudeBytes2) {
		t.Fatalf(".claude.json not idempotent:\n---1---\n%s\n---2---\n%s", string(claudeBytes1), string(claudeBytes2))
	}
	if !bytes.Equal(codexBytes1, codexBytes2) {
		t.Fatalf("config.toml not idempotent:\n---1---\n%s\n---2---\n%s", string(codexBytes1), string(codexBytes2))
	}

	// Inspect parsed .claude.json
	var parsedClaude map[string]any
	if err := json.Unmarshal(claudeBytes1, &parsedClaude); err != nil {
		t.Fatalf("invalid .claude.json: %v", err)
	}
	if parsedClaude["theme"] != "dark" {
		t.Fatalf("expected top-level user key preserved, got %+v", parsedClaude)
	}
	mcpMap := parsedClaude["mcpServers"].(map[string]any)
	if _, ok := mcpMap["stale-remote"]; ok {
		t.Fatalf("expected stale ExoRig-managed server pruned, got %+v", mcpMap)
	}
	if ex, ok := mcpMap["exorig"].(map[string]any); !ok || ex["command"] != "exorig" {
		t.Fatalf("expected mcpServers.exorig preserved untouched, got %+v", mcpMap["exorig"])
	}
	if custom, ok := mcpMap["my-local-db"].(map[string]any); !ok || custom["command"] != "npx" {
		t.Fatalf("expected user custom server preserved, got %+v", mcpMap["my-local-db"])
	}
	linearEntry := mcpMap["linear"].(map[string]any)
	if linearEntry["type"] != "http" || linearEntry["url"] != "https://api.exorig.dev/api/v1/mcp-proxy/linear" {
		t.Fatalf("unexpected linear entry: %+v", linearEntry)
	}
	linearHdrs := linearEntry["headers"].(map[string]any)
	if linearHdrs["Authorization"] != "Bearer exb_tok_123" {
		t.Fatalf("unexpected linear headers: %+v", linearHdrs)
	}

	// Inspect .codex/config.toml
	codexStr := string(codexBytes1)
	for _, want := range []string{
		`model = "gpt-5"`,
		`[mcp_servers.exorig]`,
		`[mcp_servers.user-custom]`,
		codexManagedMcpBegin,
		`[mcp_servers.linear]`,
		`url = "https://api.exorig.dev/api/v1/mcp-proxy/linear"`,
		`bearer_token_env_var = "EXORIG_BOARD_TOKEN"`,
		`[mcp_servers.sentry]`,
		codexManagedMcpEnd,
	} {
		if !strings.Contains(codexStr, want) {
			t.Fatalf("expected %q in config.toml, got:\n%s", want, codexStr)
		}
	}

	// Now prune "sentry" and pass empty boardToken -> verify sentry removed and headers omitted on linear.
	if err := syncRemoteMcpConfigs(homeDir, []RemoteMcpConfig{
		{Name: "linear", URL: "https://api.exorig.dev/api/v1/mcp-proxy/linear"},
	}, ""); err != nil {
		t.Fatalf("prune sync failed: %v", err)
	}
	claudeBytes3, _ := os.ReadFile(claudePath)
	var parsedClaude3 map[string]any
	_ = json.Unmarshal(claudeBytes3, &parsedClaude3)
	mcpMap3 := parsedClaude3["mcpServers"].(map[string]any)
	if _, ok := mcpMap3["sentry"]; ok {
		t.Fatalf("expected sentry pruned from .claude.json")
	}
	linear3 := mcpMap3["linear"].(map[string]any)
	if _, hasHdrs := linear3["headers"]; hasHdrs {
		t.Fatalf("expected headers omitted when boardToken is empty, got %+v", linear3)
	}

	codexBytes3, _ := os.ReadFile(codexPath)
	if strings.Contains(string(codexBytes3), "[mcp_servers.sentry]") {
		t.Fatalf("expected sentry pruned from config.toml:\n%s", string(codexBytes3))
	}

	// Sync with empty list -> removes managed block cleanly while preserving user TOML.
	if err := syncRemoteMcpConfigs(homeDir, nil, ""); err != nil {
		t.Fatalf("empty sync failed: %v", err)
	}
	codexBytes4, _ := os.ReadFile(codexPath)
	if strings.Contains(string(codexBytes4), codexManagedMcpBegin) || !strings.Contains(string(codexBytes4), "[mcp_servers.exorig]") {
		t.Fatalf("expected managed block removed and user config preserved:\n%s", string(codexBytes4))
	}
}

func TestSyncRemoteMcpConfigsFailSoftMalformedClaudeJSON(t *testing.T) {
	homeDir := t.TempDir()
	claudePath := filepath.Join(homeDir, ".claude.json")
	malformed := `{ "mcpServers": [ broken json`
	if err := os.WriteFile(claudePath, []byte(malformed), 0o600); err != nil {
		t.Fatal(err)
	}

	err := syncRemoteMcpConfigs(homeDir, []RemoteMcpConfig{
		{Name: "docs", URL: "https://api.exorig.dev/api/v1/mcp-proxy/docs"},
	}, "exb_tok_malformed")
	if err != nil {
		t.Fatalf("expected fail-soft nil error on malformed .claude.json, got: %v", err)
	}

	// Malformed .claude.json must not be destroyed
	afterClaude, _ := os.ReadFile(claudePath)
	if string(afterClaude) != malformed {
		t.Fatalf("expected malformed .claude.json left untouched, got %q", string(afterClaude))
	}

	// .codex/config.toml must still be updated cleanly
	codexBytes, err := os.ReadFile(filepath.Join(homeDir, ".codex", "config.toml"))
	if err != nil {
		t.Fatalf("expected .codex/config.toml written despite malformed .claude.json: %v", err)
	}
	if !strings.Contains(string(codexBytes), "[mcp_servers.docs]") {
		t.Fatalf("expected docs entry in config.toml:\n%s", string(codexBytes))
	}
}

func TestSidecarMcpSyncEndpointAndBootstrapHook(t *testing.T) {
	wsDir := t.TempDir()
	homeDir := t.TempDir()
	token := "sidecar-mcp-sync-bearer"

	sidecar, err := newSidecarServer(serveConfig{
		ListenAddr:   ":0",
		Mode:         "headless",
		WorkspaceDir: wsDir,
		ScratchDir:   t.TempDir(),
		Profile:      "claude-code",
		AuthToken:    token,
	}, homeDir, http.DefaultClient)
	if err != nil {
		t.Fatalf("newSidecarServer: %v", err)
	}
	defer sidecar.Cleanup()

	srv := httptest.NewServer(sidecar)
	defer srv.Close()

	// 1. Unauthenticated POST /mcp/sync -> 401
	unauthReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/mcp/sync", strings.NewReader(`{"remote_mcp_servers":[]}`))
	unauthResp, err := srv.Client().Do(unauthReq)
	if err != nil || unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on unauthenticated POST /mcp/sync, got resp=%v err=%v", unauthResp, err)
	}
	unauthResp.Body.Close()

	// Inject EXORIG_BOARD_TOKEN via /credentials so /mcp/sync picks it up automatically when omitted.
	credBody, _ := json.Marshal(map[string]any{
		"board_env": map[string]string{
			"EXORIG_BOARD_TOKEN": "exb_from_cred_state_999",
		},
	})
	credReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/credentials", bytes.NewReader(credBody))
	credReq.Header.Set("Authorization", "Bearer "+token)
	credResp, err := srv.Client().Do(credReq)
	if err != nil || credResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /credentials failed: resp=%v err=%v", credResp, err)
	}
	credResp.Body.Close()

	// 2. Authenticated POST /mcp/sync
	syncBody, _ := json.Marshal(map[string]any{
		"remote_mcp_servers": []map[string]string{
			{"name": "github", "url": "https://api.exorig.dev/api/v1/mcp-proxy/github", "transport": "streamable-http"},
		},
	})
	syncReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/mcp/sync", bytes.NewReader(syncBody))
	syncReq.Header.Set("Authorization", "Bearer "+token)
	syncReq.Header.Set("Content-Type", "application/json")
	syncResp, err := srv.Client().Do(syncReq)
	if err != nil {
		t.Fatalf("POST /mcp/sync failed: %v", err)
	}
	var respBuf bytes.Buffer
	_, _ = respBuf.ReadFrom(syncResp.Body)
	syncResp.Body.Close()
	if syncResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on POST /mcp/sync, got %d: %s", syncResp.StatusCode, respBuf.String())
	}
	if strings.Contains(respBuf.String(), "exb_from_cred_state_999") {
		t.Fatalf("SECURITY VIOLATION: board token leaked in /mcp/sync response: %s", respBuf.String())
	}

	claudeRaw, err := os.ReadFile(filepath.Join(homeDir, ".claude.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(claudeRaw), `"Bearer exb_from_cred_state_999"`) || !strings.Contains(string(claudeRaw), `/api/v1/mcp-proxy/github`) {
		t.Fatalf("unexpected .claude.json after /mcp/sync:\n%s", string(claudeRaw))
	}

	// 3. POST /workspace/bootstrap with optional remote_mcp_servers syncs updated list cleanly.
	bareRepo := initBareRepoForSidecarTest(t)
	bootBody, _ := json.Marshal(map[string]any{
		"repos": []map[string]string{
			{"alias": "demo", "clone_url": bareRepo, "branch": "main", "mount_path": "demo"},
		},
		"remote_mcp_servers": []map[string]string{
			{"name": "notion", "url": "https://api.exorig.dev/api/v1/mcp-proxy/notion", "transport": "streamable-http"},
		},
	})
	bootReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/workspace/bootstrap", bytes.NewReader(bootBody))
	bootReq.Header.Set("Authorization", "Bearer "+token)
	bootReq.Header.Set("Content-Type", "application/json")
	bootResp, err := srv.Client().Do(bootReq)
	if err != nil {
		t.Fatalf("POST /workspace/bootstrap failed: %v", err)
	}
	bootResp.Body.Close()
	if bootResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on POST /workspace/bootstrap, got %d", bootResp.StatusCode)
	}

	claudeAfterBoot, _ := os.ReadFile(filepath.Join(homeDir, ".claude.json"))
	if strings.Contains(string(claudeAfterBoot), "/api/v1/mcp-proxy/github") || !strings.Contains(string(claudeAfterBoot), "/api/v1/mcp-proxy/notion") {
		t.Fatalf("expected bootstrap remote_mcp_servers to update .claude.json:\n%s", string(claudeAfterBoot))
	}
	codexAfterBoot, _ := os.ReadFile(filepath.Join(homeDir, ".codex", "config.toml"))
	if !strings.Contains(string(codexAfterBoot), "[mcp_servers.notion]") {
		t.Fatalf("expected bootstrap remote_mcp_servers to update config.toml:\n%s", string(codexAfterBoot))
	}
}
