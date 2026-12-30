package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/exorig/cli/internal/api"
	"github.com/exorig/cli/internal/config"
	"github.com/exorig/cli/internal/version"
)

func TestCLIWave40McpServerCRUDTestAndSync(t *testing.T) {
	if version.Version != "0.1.21" {
		t.Fatalf("expected CLI version 0.1.21, got %q", version.Version)
	}

	var createdReq map[string]any
	var updatedReq map[string]any
	var deletedName string
	var listAuthHeaders []string
	listMode := "initial"

	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/mcp-servers":
			_ = json.NewDecoder(r.Body).Decode(&createdReq)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"server": api.RemoteMcpServer{
					Name:           createdReq["name"].(string),
					EndpointURL:    createdReq["endpoint_url"].(string),
					Transport:      "streamable-http",
					Description:    "Linear issue tracker MCP",
					AuthScheme:     "bearer",
					HasSecret:      true,
					SecretHint:     "••••4321",
					Enabled:        true,
					ProjectIDs:     []string{"prj-1"},
					RateLimitRPM:   60,
					DailyCallLimit: 500,
					CostPerCallUSD: 0.002,
					ProxyURL:       srvURL + "/api/v1/mcp-proxy/linear",
				},
			})

		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/mcp-servers":
			listAuthHeaders = append(listAuthHeaders, r.Header.Get("Authorization"))
			servers := []api.RemoteMcpServer{
				{
					Name:           "linear",
					EndpointURL:    "https://mcp.linear.app/mcp",
					Transport:      "streamable-http",
					AuthScheme:     "bearer",
					HasSecret:      true,
					SecretHint:     "••••4321",
					Enabled:        true,
					ProjectIDs:     []string{"prj-1"},
					RateLimitRPM:   60,
					DailyCallLimit: 500,
					CallsToday:     12,
					ProxyURL:       srvURL + "/api/v1/mcp-proxy/linear",
				},
				{
					Name:        "disabled-srv",
					EndpointURL: "https://mcp.disabled.example/mcp",
					Transport:   "sse",
					AuthScheme:  "none",
					Enabled:     false,
					ProxyURL:    srvURL + "/api/v1/mcp-proxy/disabled-srv",
				},
			}
			if listMode == "pruned" {
				servers = []api.RemoteMcpServer{
					{
						Name:        "sentry",
						EndpointURL: "https://mcp.sentry.dev/mcp",
						Transport:   "streamable-http",
						AuthScheme:  "bearer",
						Enabled:     true,
						ProxyURL:    srvURL + "/api/v1/mcp-proxy/sentry",
					},
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"servers": servers})

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/mcp-servers/linear/test":
			_ = json.NewEncoder(w).Encode(api.TestRemoteMcpServerResult{
				OK:              true,
				Status:          200,
				LatencyMS:       145,
				ProtocolVersion: "2025-03-26",
				ServerInfo: map[string]any{
					"name":    "linear-mcp",
					"version": "1.4.0",
				},
				ToolsCount:          2,
				ToolNames:           []string{"list_issues", "create_issue"},
				InstructionsPreview: "Use list_issues before creating duplicates.",
			})

		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/mcp-servers/linear":
			_ = json.NewDecoder(r.Body).Decode(&updatedReq)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"server": api.RemoteMcpServer{
					Name:        "linear",
					EndpointURL: "https://mcp.linear.app/v2",
					Transport:   "streamable-http",
					AuthScheme:  "header",
					HasSecret:   true,
					SecretHint:  "••••8888",
					Enabled:     false,
					ProxyURL:    srvURL + "/api/v1/mcp-proxy/linear",
				},
			})

		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/mcp-servers/linear":
			deletedName = "linear"
			_ = json.NewEncoder(w).Encode(map[string]any{
				"deleted": true,
				"name":    "linear",
			})

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	tmpDir := t.TempDir()
	sessPath := filepath.Join(tmpDir, "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		APIBaseURL:   srv.URL,
		AccessToken:  "owner-jwt-token-xyz",
		AuthProvider: config.AuthProviderWorkOS,
		TenantID:     "tnt-w40",
		ExpiresAt:    time.Now().Add(time.Hour),
	}); err != nil {
		t.Fatal(err)
	}

	runOwner := func(env map[string]string, args ...string) (string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: sessPath,
			HTTPClient:  srv.Client(),
			HomeDir:     func() (string, error) { return tmpDir, nil },
			Getenv: func(k string) string {
				if env != nil {
					return env[k]
				}
				return ""
			},
		})
		return out.String(), err
	}

	// 1. Add with --secret-env (never echoes secret)
	out, err := runOwner(map[string]string{"LINEAR_MCP_KEY": "lin_super_secret_4321"},
		"mcp-server", "add",
		"--name", "linear",
		"--url", "https://mcp.linear.app/mcp",
		"--transport", "streamable-http",
		"--auth", "bearer",
		"--secret-env", "LINEAR_MCP_KEY",
		"--project", "prj-1",
		"--description", "Linear issue tracker MCP",
		"--rpm", "60",
		"--daily-limit", "500",
		"--cost", "0.002",
	)
	if err != nil {
		t.Fatalf("mcp-server add failed: %v", err)
	}
	if strings.Contains(out, "lin_super_secret_4321") {
		t.Fatalf("SECURITY VIOLATION: secret leaked in output: %s", out)
	}
	if createdReq["secret"] != "lin_super_secret_4321" || createdReq["name"] != "linear" || createdReq["endpoint_url"] != "https://mcp.linear.app/mcp" {
		t.Fatalf("unexpected create payload: %+v", createdReq)
	}

	// 2. List (using alias `mcp-servers`)
	out, err = runOwner(nil, "mcp-servers", "list")
	if err != nil {
		t.Fatalf("mcp-servers list failed: %v", err)
	}
	if !strings.Contains(out, "linear") || !strings.Contains(out, "/api/v1/mcp-proxy/linear") {
		t.Fatalf("unexpected list output:\n%s", out)
	}

	// 3. Test
	out, err = runOwner(nil, "mcp-server", "test", "linear")
	if err != nil {
		t.Fatalf("mcp-server test failed: %v", err)
	}
	for _, want := range []string{"OK", "145ms", "2025-03-26", "linear-mcp 1.4.0", "Tools (2)", "list_issues, create_issue"} {
		if !strings.Contains(out, want) {
			t.Fatalf("expected %q in test output:\n%s", want, out)
		}
	}

	// 4. Update
	out, err = runOwner(map[string]string{"ROTATED_KEY": "lin_new_secret_8888"},
		"mcp-server", "update", "linear",
		"--url", "https://mcp.linear.app/v2",
		"--disable",
		"--auth", "header",
		"--secret-env", "ROTATED_KEY",
		"--description", "Updated desc",
		"--project", "prj-1,prj-2",
	)
	if err != nil {
		t.Fatalf("mcp-server update failed: %v", err)
	}
	if strings.Contains(out, "lin_new_secret_8888") {
		t.Fatalf("SECURITY VIOLATION: rotated secret leaked in output: %s", out)
	}
	if updatedReq["enabled"] != false || updatedReq["endpoint_url"] != "https://mcp.linear.app/v2" || updatedReq["secret"] != "lin_new_secret_8888" {
		t.Fatalf("unexpected update payload: %+v", updatedReq)
	}

	// 5. Sync inside a cloud worker via EXORIG_BOARD_TOKEN (no local session file!)
	claudeCfg := filepath.Join(tmpDir, "worker-home", ".claude.json")
	codexCfg := filepath.Join(tmpDir, "worker-home", ".codex", "config.toml")
	if err := os.MkdirAll(filepath.Dir(codexCfg), 0o755); err != nil {
		t.Fatal(err)
	}
	// Pre-populate user entries + mcpServers.exorig + stale ExoRig proxy entry
	_ = os.WriteFile(claudeCfg, []byte(`{
  "userPref": true,
  "mcpServers": {
    "exorig": {"command": "exorig", "args": ["mcp"]},
    "user-own": {"command": "custom-mcp"},
    "stale-mcp": {"type": "http", "url": "https://api.exorig.dev/api/v1/mcp-proxy/stale-mcp"}
  }
}`), 0o600)
	_ = os.WriteFile(codexCfg, []byte("[mcp_servers.exorig]\ncommand = \"exorig\"\nargs = [\"mcp\"]\n"), 0o644)

	runWorkerSync := func(extraArgs ...string) (string, error) {
		var out, errOut bytes.Buffer
		args := append([]string{"mcp-server", "sync", "--claude-config", claudeCfg, "--codex-config", codexCfg}, extraArgs...)
		err := Execute(context.Background(), args, Dependencies{
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: filepath.Join(tmpDir, "nonexistent-session.json"),
			HTTPClient:  srv.Client(),
			HomeDir:     func() (string, error) { return filepath.Join(tmpDir, "worker-home"), nil },
			Getenv: func(k string) string {
				switch k {
				case "EXORIG_BOARD_TOKEN":
					return "exb_worker_board_tok_777"
				case "EXORIG_BOARD_API_URL":
					return srv.URL
				default:
					return ""
				}
			},
		})
		return out.String(), err
	}

	syncOut, err := runWorkerSync("--json")
	if err != nil {
		t.Fatalf("mcp-server sync failed: %v", err)
	}
	if strings.Contains(syncOut, "exb_worker_board_tok_777") {
		t.Fatalf("SECURITY VIOLATION: board token leaked in sync output: %s", syncOut)
	}
	var syncRes map[string]any
	if err := json.Unmarshal([]byte(syncOut), &syncRes); err != nil || syncRes["synced"] != true {
		t.Fatalf("unexpected sync JSON: %s (err=%v)", syncOut, err)
	}

	claude1, _ := os.ReadFile(claudeCfg)
	codex1, _ := os.ReadFile(codexCfg)

	// Re-run sync to verify idempotency
	if _, err := runWorkerSync(); err != nil {
		t.Fatalf("second mcp-server sync failed: %v", err)
	}
	claude2, _ := os.ReadFile(claudeCfg)
	codex2, _ := os.ReadFile(codexCfg)
	if !bytes.Equal(claude1, claude2) || !bytes.Equal(codex1, codex2) {
		t.Fatalf("mcp-server sync is not idempotent")
	}

	// Verify .claude.json contents: enabled linear added, disabled-srv skipped, stale-mcp pruned, exorig & user-own preserved
	var parsedClaude map[string]any
	if err := json.Unmarshal(claude1, &parsedClaude); err != nil {
		t.Fatalf("invalid synced .claude.json: %v", err)
	}
	mcpMap := parsedClaude["mcpServers"].(map[string]any)
	if _, ok := mcpMap["stale-mcp"]; ok {
		t.Fatalf("expected stale-mcp pruned")
	}
	if _, ok := mcpMap["disabled-srv"]; ok {
		t.Fatalf("expected disabled-srv skipped")
	}
	if _, ok := mcpMap["exorig"]; !ok {
		t.Fatalf("expected exorig preserved")
	}
	if _, ok := mcpMap["user-own"]; !ok {
		t.Fatalf("expected user-own preserved")
	}
	lin := mcpMap["linear"].(map[string]any)
	if lin["type"] != "http" || lin["url"] != srvURL+"/api/v1/mcp-proxy/linear" {
		t.Fatalf("unexpected linear entry: %+v", lin)
	}
	if lin["headers"].(map[string]any)["Authorization"] != "Bearer exb_worker_board_tok_777" {
		t.Fatalf("unexpected linear Authorization header: %+v", lin["headers"])
	}

	// Verify .codex/config.toml contents
	codexStr := string(codex1)
	for _, want := range []string{
		"[mcp_servers.exorig]",
		"# BEGIN EXORIG MANAGED REMOTE MCP",
		"[mcp_servers.linear]",
		`bearer_token_env_var = "EXORIG_BOARD_TOKEN"`,
		"# END EXORIG MANAGED REMOTE MCP",
	} {
		if !strings.Contains(codexStr, want) {
			t.Fatalf("expected %q in config.toml:\n%s", want, codexStr)
		}
	}

	// Verify pruning when Hub server list changes
	listMode = "pruned"
	if _, err := runWorkerSync(); err != nil {
		t.Fatalf("pruned sync failed: %v", err)
	}
	claudePruned, _ := os.ReadFile(claudeCfg)
	codexPruned, _ := os.ReadFile(codexCfg)
	if strings.Contains(string(claudePruned), "/api/v1/mcp-proxy/linear") || !strings.Contains(string(claudePruned), "/api/v1/mcp-proxy/sentry") {
		t.Fatalf("expected linear pruned and sentry added in .claude.json:\n%s", string(claudePruned))
	}
	if strings.Contains(string(codexPruned), "[mcp_servers.linear]") || !strings.Contains(string(codexPruned), "[mcp_servers.sentry]") {
		t.Fatalf("expected linear pruned and sentry added in config.toml:\n%s", string(codexPruned))
	}

	// 6. Delete
	out, err = runOwner(nil, "mcp-server", "delete", "linear", "--json")
	if err != nil {
		t.Fatalf("mcp-server delete failed: %v", err)
	}
	if deletedName != "linear" || !strings.Contains(out, `"deleted": true`) {
		t.Fatalf("unexpected delete result: deletedName=%q out=%s", deletedName, out)
	}

	// Confirm both owner auth and board token auth were sent on GET /api/v1/mcp-servers
	sawOwner, sawBoard := false, false
	for _, h := range listAuthHeaders {
		if h == "Bearer owner-jwt-token-xyz" {
			sawOwner = true
		}
		if h == "Bearer exb_worker_board_tok_777" {
			sawBoard = true
		}
	}
	if !sawOwner || !sawBoard {
		t.Fatalf("expected both owner and board auth headers on GET /api/v1/mcp-servers, got %v", listAuthHeaders)
	}
}
