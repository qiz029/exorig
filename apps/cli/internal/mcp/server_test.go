package mcp

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/exorig/cli/internal/api"
	"github.com/exorig/cli/internal/config"
)

func TestMCPStdioInitializeListAndToolsNoPlaintextLeak(t *testing.T) {
	var uploadedPayloads []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/me":
			_ = json.NewEncoder(w).Encode(api.MeResponse{
				Sub:             "user_mcp_1",
				Email:           "agent-owner@exorig.dev",
				TenantID:        "tenant-alpha",
				Role:            "admin",
				IsAdmin:         true,
				NeedsOnboarding: false,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tenant":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tenant": api.TenantProfile{
					TenantID:              "tenant-alpha",
					Name:                  "Alpha Workspace",
					BudgetUSDMonthly:      200,
					MaxConcurrentMachines: 4,
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tenant/bootstrap":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tenant": api.TenantProfile{
					TenantID:              "tenant-bootstrapped",
					Name:                  "Owner Workspace",
					BudgetUSDMonthly:      150,
					MaxConcurrentMachines: 4,
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/budget":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"budget": api.BudgetSummary{
					TenantID:              "tenant-alpha",
					BudgetUSDMonthly:      200,
					SpentUSD:              12.5,
					RunningMachines:       1,
					MaxConcurrentMachines: 4,
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tenant/credentials":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"credentials": []api.CredentialProfileMetadata{
					{CredentialID: "cred-1", Provider: "anthropic", Label: "Claude Max #1", AuthMode: "oauth_token", IsDefault: true, Last4: "9988"},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tenant/credentials":
			rawBody, _ := io.ReadAll(r.Body)
			uploadedPayloads = append(uploadedPayloads, string(rawBody))
			var req api.CreateCredentialRequest
			_ = json.Unmarshal(rawBody, &req)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"credential": api.CredentialProfileMetadata{
					CredentialID: "cred-synced-1",
					Provider:     req.Provider,
					Label:        req.Label,
					AuthMode:     req.AuthMode,
					IsDefault:    req.IsDefault,
					Last4:        "4321",
					UpdatedAt:    "2026-12-23T20:20:00Z",
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"projects": []api.Project{
					{ProjectID: "prj-1", Name: "Core Pipeline", DefaultMachinePreset: "code-cpu", DefaultAgent: "claude-code"},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects":
			var req api.CreateProjectRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"project": api.Project{
					ProjectID:            "prj-created",
					Name:                 req.Name,
					DefaultMachinePreset: req.DefaultMachinePreset,
					DefaultAgent:         req.DefaultAgent,
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-created/repos":
			var req api.AddProjectRepoRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"repo": api.ProjectRepoMount{
					RepoID:          "rep-1",
					Alias:           req.Alias,
					GitURL:          req.GitURL,
					MountPath:       req.MountPath,
					DefaultBranch:   req.DefaultBranch,
					LargeFilePolicy: req.LargeFilePolicy,
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/workers":
			_ = json.NewEncoder(w).Encode([]api.Worker{
				{WorkerID: "wrk-1", Name: "agent-01", Agent: "claude-code", ActualProvider: "modal", State: "running"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/workers":
			var req api.SpawnWorkerRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(api.Worker{
				WorkerID:       "wrk-spawned",
				Name:           "wrk-spawned",
				Agent:          req.Agent,
				CredentialID:   req.CredentialID,
				ActualProvider: req.Provider,
				State:          "provisioning",
				Spec: api.MachineSpec{
					OS:       req.OS,
					Compute:  req.Compute,
					Display:  req.Display,
					ImageID:  req.ImageID,
					VCPU:     req.VCPU,
					MemoryGB: req.MemoryGB,
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-spawned/prompt":
			var req api.PromptWorkerRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"stopReason": "end_turn",
					"output":     "MCP ran: " + req.Prompt,
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-spawned/push":
			var req api.PushWorkerRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(api.PushWorkerResult{
				Status:       "pushed",
				Branch:       req.Branch,
				CommitSHA:    "cafe0123",
				FilesChanged: 2,
				PRURL:        "https://github.com/org/repo/pull/55",
				PRNumber:     55,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/workers/wrk-spawned/stop":
			_ = json.NewEncoder(w).Encode(api.Worker{WorkerID: "wrk-spawned", State: "stopped"})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-spawned/resume":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{"workerId": "wrk-spawned", "state": "running", "latestSnapshotSeq": 2},
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/workers/wrk-spawned":
			_ = json.NewEncoder(w).Encode(map[string]any{"destroyed": true})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-spawned/artifacts":
			_ = json.NewEncoder(w).Encode(api.ListArtifactsResponse{
				WorkerID:  "wrk-spawned",
				Artifacts: []api.WorkerArtifact{{Key: "k", Filename: "out.png", ContentType: "image/png", SizeBytes: 128, PreviewURL: "https://s3.example/out.png"}},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-spawned/artifacts/pull":
			_ = json.NewEncoder(w).Encode(api.PullArtifactResponse{
				WorkerID: "wrk-spawned", Key: "k2", Filename: "shot.png", SizeBytes: 512, ContentType: "image/png", PreviewURL: "https://s3.example/shot.png",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-spawned/logs":
			_ = json.NewEncoder(w).Encode(api.WorkerLogsResponse{
				WorkerID:    "wrk-spawned",
				State:       "running",
				Running:     true,
				SnapshotSeq: 2,
				NextSince:   1,
				Entries: []api.WorkerLogEntry{
					{Seq: 1, Timestamp: "13:41:00", Source: "agent", Level: "info", Message: "MCP log line"},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/checkpoints":
			_ = json.NewEncoder(w).Encode([]api.Checkpoint{
				{CheckpointID: "cp-1", LoreRevision: "r12", Intent: "Milestone", TestStatus: "passed"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/checkpoints/cp-1/export":
			_ = json.NewEncoder(w).Encode(api.ExportCheckpointResult{
				CheckpointID:    "cp-1",
				Branch:          "exorig/cp-cp-1",
				PRURL:           "https://github.com/org/repo/pull/9",
				LargeFilePolicy: "manifest-pointer",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tenant/github/status":
			_ = json.NewEncoder(w).Encode(api.GitHubConnectionStatus{
				AppConfigured: true,
				AppSlug:       "exorig-dev",
				InstallURL:    "https://github.com/apps/exorig-dev/installations/new",
				Installations: []api.GitHubInstallationRecord{
					{
						InstallationID:      5501,
						TenantID:            "tenant-alpha",
						AccountLogin:        "acme-labs",
						AccountType:         "Organization",
						RepositorySelection: "selected",
					},
				},
				PATConfigured: false,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tenant/github/repos":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tenant_id": "tenant-alpha",
				"repos": []api.GitHubAccessibleRepo{
					{
						ID:            701,
						FullName:      "acme-labs/private-app",
						Name:          "private-app",
						Owner:         "acme-labs",
						Private:       true,
						DefaultBranch: "main",
						CloneURL:      "https://github.com/acme-labs/private-app.git",
						HTMLURL:       "https://github.com/acme-labs/private-app",
					},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	fakeHome := t.TempDir()
	codexSecret := "codex-super-secret-bundle-token-9999"
	claudeSecret := "claude-super-secret-oauth-token-8888"
	antigravitySecret := "antigravity-super-secret-bundle-7777"

	if err := os.MkdirAll(filepath.Join(fakeHome, ".codex"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(fakeHome, ".gemini"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fakeHome, ".codex", "auth.json"), []byte(`{"access_token":"`+codexSecret+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fakeHome, ".gemini", "oauth_creds.json"), []byte(`{"access_token":"`+antigravitySecret+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken:  "jwt-mcp-token",
		TokenType:    "Bearer",
		ExpiresAt:    time.Now().UTC().Add(1 * time.Hour),
		TenantID:     "tenant-alpha",
		Subject:      "user_mcp_1",
		Email:        "agent-owner@exorig.dev",
		APIBaseURL:   srv.URL,
		AuthProvider: config.AuthProviderWorkOS,
		AuthFlow:     "workos-device-flow",
	}); err != nil {
		t.Fatal(err)
	}

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()

	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   sessPath,
		HTTPClient:    srv.Client(),
		HomeDir:       func() (string, error) { return fakeHome, nil },
		Getenv: func(k string) string {
			if k == "CLAUDE_CODE_OAUTH_TOKEN" {
				return claudeSecret
			}
			return ""
		},
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	errCh := make(chan error, 1)
	go func() {
		errCh <- mcpSrv.Serve(ctx, inR, outW)
		_ = outW.Close()
	}()

	reader := bufio.NewScanner(outR)
	send := func(req map[string]any, expectReply bool) string {
		b, _ := json.Marshal(req)
		_, _ = inW.Write(append(b, '\n'))
		if !expectReply {
			return ""
		}
		if !reader.Scan() {
			t.Fatalf("expected MCP response for %v", req["method"])
		}
		return reader.Text()
	}

	// 1. initialize
	initResp := send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{}}, true)
	if !strings.Contains(initResp, ProtocolVersion) || !strings.Contains(initResp, `"exorig"`) {
		t.Fatalf("unexpected initialize response: %s", initResp)
	}

	// 2. notifications/initialized (must not emit response)
	send(map[string]any{"jsonrpc": "2.0", "method": "notifications/initialized"}, false)

	// 3. tools/list
	listResp := send(map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, true)
	for _, expectedTool := range []string{
		"exorig_status",
		"exorig_bootstrap_workspace",
		"exorig_redeem_invite",
		"exorig_list_credentials",
		"exorig_sync_credential",
		"exorig_list_projects",
		"exorig_github_status",
		"exorig_list_github_repos",
		"exorig_create_project",
		"exorig_add_project_repo",
		"exorig_list_workers",
		"exorig_spawn_worker",
		"exorig_prompt_worker",
		"exorig_push_worker",
		"exorig_worker_logs",
		"exorig_stop_worker",
		"exorig_resume_worker",
		"exorig_delete_worker",
		"exorig_list_artifacts",
		"exorig_pull_artifact",
		"exorig_list_checkpoints",
		"exorig_export_checkpoint",
	} {
		if !strings.Contains(listResp, expectedTool) {
			t.Fatalf("tools/list missing %s: %s", expectedTool, listResp)
		}
	}

	// 4. tools/call: exorig_status
	statusResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "tools/call",
		"params": map[string]any{"name": "exorig_status"},
	}, true)
	if !strings.Contains(statusResp, "tenant-alpha") || !strings.Contains(statusResp, "Core Pipeline") {
		t.Fatalf("unexpected exorig_status response: %s", statusResp)
	}

	// 5. tools/call: exorig_sync_credential (codex, claude, antigravity) — MUST NEVER LEAK PLAINTEXT!
	for idx, tc := range []struct {
		provider string
		label    string
		secret   string
	}{
		{"codex", "Codex Pro #1", codexSecret},
		{"claude", "Claude Max #1", claudeSecret},
		{"antigravity", "Antigravity Main", antigravitySecret},
	} {
		resp := send(map[string]any{
			"jsonrpc": "2.0", "id": 10 + idx, "method": "tools/call",
			"params": map[string]any{
				"name": "exorig_sync_credential",
				"arguments": map[string]any{
					"provider":   tc.provider,
					"label":      tc.label,
					"is_default": true,
				},
			},
		}, true)
		if strings.Contains(resp, tc.secret) {
			t.Fatalf("SECURITY VIOLATION: MCP tool leaked plaintext secret for %s: %s", tc.provider, resp)
		}
		if !strings.Contains(resp, `masked_last4`) || !strings.Contains(resp, tc.label) {
			t.Fatalf("unexpected sync response for %s: %s", tc.provider, resp)
		}
	}

	// 6. tools/call: project create + repo add + worker spawn/stop + checkpoint export + bootstrap
	projResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 20, "method": "tools/call",
		"params": map[string]any{
			"name":      "exorig_create_project",
			"arguments": map[string]any{"name": "Agent App", "default_machine_preset": "gpu-render"},
		},
	}, true)
	if !strings.Contains(projResp, "prj-created") {
		t.Fatalf("unexpected create_project response: %s", projResp)
	}

	repoResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 21, "method": "tools/call",
		"params": map[string]any{
			"name": "exorig_add_project_repo",
			"arguments": map[string]any{
				"project_id": "prj-created", "alias": "app",
				"git_url": "https://github.com/org/app.git", "mount_path": "app",
			},
		},
	}, true)
	if !strings.Contains(repoResp, "rep-1") {
		t.Fatalf("unexpected add_project_repo response: %s", repoResp)
	}

	spawnResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 22, "method": "tools/call",
		"params": map[string]any{
			"name": "exorig_spawn_worker",
			"arguments": map[string]any{
				"project_id": "prj-created", "agent": "claude-code",
				"preset": "gpu-render", "provider": "modal", "credential_id": "auto",
				"image_id": "908244052941.dkr.ecr.us-east-2.amazonaws.com/exorig/custom-env:latest",
				"vcpu": 8, "memory_gb": 16,
			},
		},
	}, true)
	if !strings.Contains(spawnResp, "wrk-spawned") || !strings.Contains(spawnResp, "custom-env:latest") || !strings.Contains(spawnResp, `\"vcpu\": 8`) {
		t.Fatalf("unexpected spawn_worker response: %s", spawnResp)
	}

	promptResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 220, "method": "tools/call",
		"params": map[string]any{
			"name": "exorig_prompt_worker",
			"arguments": map[string]any{
				"worker_id": "wrk-spawned",
				"prompt":    "Run verification suite",
			},
		},
	}, true)
	if !strings.Contains(promptResp, "MCP ran: Run verification suite") {
		t.Fatalf("unexpected prompt_worker response: %s", promptResp)
	}

	pushResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 221, "method": "tools/call",
		"params": map[string]any{
			"name": "exorig_push_worker",
			"arguments": map[string]any{
				"worker_id":      "wrk-spawned",
				"branch":         "exorig/mcp-deliver",
				"commit_message": "Deliver feature",
				"create_pr":      true,
			},
		},
	}, true)
	if !strings.Contains(pushResp, "exorig/mcp-deliver") || !strings.Contains(pushResp, "https://github.com/org/repo/pull/55") {
		t.Fatalf("unexpected push_worker response: %s", pushResp)
	}

	logsResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 222, "method": "tools/call",
		"params": map[string]any{
			"name":      "exorig_worker_logs",
			"arguments": map[string]any{"worker_id": "wrk-spawned", "tail": 50},
		},
	}, true)
	if !strings.Contains(logsResp, "MCP log line") || !strings.Contains(logsResp, `next_since`) {
		t.Fatalf("unexpected worker_logs response: %s", logsResp)
	}

	resumeResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 223, "method": "tools/call",
		"params": map[string]any{"name": "exorig_resume_worker", "arguments": map[string]any{"worker_id": "wrk-spawned"}},
	}, true)
	if !strings.Contains(resumeResp, `"running"`) && !strings.Contains(resumeResp, `running`) {
		t.Fatalf("unexpected resume_worker response: %s", resumeResp)
	}

	artListResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 224, "method": "tools/call",
		"params": map[string]any{"name": "exorig_list_artifacts", "arguments": map[string]any{"worker_id": "wrk-spawned"}},
	}, true)
	if !strings.Contains(artListResp, "out.png") {
		t.Fatalf("unexpected list_artifacts response: %s", artListResp)
	}

	artPullResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 225, "method": "tools/call",
		"params": map[string]any{"name": "exorig_pull_artifact", "arguments": map[string]any{"worker_id": "wrk-spawned", "path": "/workspace/shot.png"}},
	}, true)
	if !strings.Contains(artPullResp, "shot.png") {
		t.Fatalf("unexpected pull_artifact response: %s", artPullResp)
	}

	delResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 226, "method": "tools/call",
		"params": map[string]any{"name": "exorig_delete_worker", "arguments": map[string]any{"worker_id": "wrk-spawned"}},
	}, true)
	if !strings.Contains(delResp, `deleted`) {
		t.Fatalf("unexpected delete_worker response: %s", delResp)
	}

	stopResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 23, "method": "tools/call",
		"params": map[string]any{"name": "exorig_stop_worker", "arguments": map[string]any{"worker_id": "wrk-spawned"}},
	}, true)
	if !strings.Contains(stopResp, "stopped") {
		t.Fatalf("unexpected stop_worker response: %s", stopResp)
	}

	expResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 24, "method": "tools/call",
		"params": map[string]any{"name": "exorig_export_checkpoint", "arguments": map[string]any{"checkpoint_id": "cp-1", "policy": "manifest-pointer"}},
	}, true)
	if !strings.Contains(expResp, "exorig/cp-cp-1") {
		t.Fatalf("unexpected export_checkpoint response: %s", expResp)
	}

	bootResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 25, "method": "tools/call",
		"params": map[string]any{"name": "exorig_bootstrap_workspace", "arguments": map[string]any{"workspace_name": "Owner Workspace"}},
	}, true)
	if !strings.Contains(bootResp, "tenant-bootstrapped") {
		t.Fatalf("unexpected bootstrap response: %s", bootResp)
	}

	ghStatusResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 26, "method": "tools/call",
		"params": map[string]any{"name": "exorig_github_status"},
	}, true)
	if !strings.Contains(ghStatusResp, "exorig-dev") || !strings.Contains(ghStatusResp, "acme-labs") {
		t.Fatalf("unexpected exorig_github_status response: %s", ghStatusResp)
	}

	ghReposResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 27, "method": "tools/call",
		"params": map[string]any{"name": "exorig_list_github_repos"},
	}, true)
	if !strings.Contains(ghReposResp, "acme-labs/private-app") {
		t.Fatalf("unexpected exorig_list_github_repos response: %s", ghReposResp)
	}

	_ = inW.Close()
	if err := <-errCh; err != nil {
		t.Fatalf("MCP server exited with error: %v", err)
	}
	if len(uploadedPayloads) != 3 {
		t.Fatalf("expected 3 credential uploads, got %d", len(uploadedPayloads))
	}
}

func TestMCPSpawnWorkerAsyncPollAndNonErrorTimeoutNote(t *testing.T) {
	polls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":  "wrk-slow-boot",
					"state":     "booting",
					"bootPhase": "provisioning_machine",
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-slow-boot":
			polls++
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":  "wrk-slow-boot",
					"state":     "booting",
					"bootPhase": "bootstrapping_workspace",
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken:  "jwt-mcp",
		TokenType:    "Bearer",
		ExpiresAt:    time.Now().UTC().Add(time.Hour),
		TenantID:     "tenant-alpha",
		APIBaseURL:   srv.URL,
		AuthProvider: config.AuthProviderWorkOS,
	}); err != nil {
		t.Fatal(err)
	}

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   sessPath,
		HTTPClient:    srv.Client(),
		PollInterval:  5 * time.Millisecond,
		WaitTimeout:   15 * time.Millisecond,
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()

	req, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{
			"name":      "exorig_spawn_worker",
			"arguments": map[string]any{"agent": "claude-code", "preset": "code-cpu", "wait": true},
		},
	})
	_, _ = inW.Write(append(req, '\n'))
	_ = inW.Close()

	sc := bufio.NewScanner(outR)
	if !sc.Scan() {
		t.Fatal("expected MCP response")
	}
	resp := sc.Text()
	if strings.Contains(resp, `"isError":true`) {
		t.Fatalf("expected non-error response when worker is still booting, got: %s", resp)
	}
	if !strings.Contains(resp, "do NOT re-spawn") || !strings.Contains(resp, "wrk-slow-boot") {
		t.Fatalf("expected anti-retry note and worker_id, got: %s", resp)
	}
	if polls < 1 {
		t.Fatalf("expected >=1 poll call, got %d", polls)
	}
}

func TestMCPToolAutoRefreshesExpiredWorkOSSession(t *testing.T) {
	now := time.Date(2026, 12, 24, 15, 30, 0, 0, time.UTC)
	freshExp := now.Add(15 * time.Minute).Unix()
	freshAccess := "eyJhbGciOiJSUzI1NiJ9." +
		"eyJzdWIiOiJ1c3JfbWNwX3JlZnJlc2giLCJlbWFpbCI6Im1jcEBleGFtcGxlLmNvbSIsImV4cCI6" +
		"MTc5ODE1NTkwMH0.sig"
	_ = freshExp

	var sawAuthHeader string
	var refreshedCount int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/user_management/authenticate":
			refreshedCount++
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":  freshAccess,
				"refresh_token": "rt_mcp_rotated",
				"expires_in":    900,
			})
		case "/api/v1/projects":
			sawAuthHeader = r.Header.Get("Authorization")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"projects": []api.Project{
					{ProjectID: "prj-mcp-ok", Name: "Auto Refreshed Project"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken:  "stale-expired-token",
		RefreshToken: "rt_mcp_initial",
		TokenType:    "Bearer",
		ExpiresAt:    now.Add(-1 * time.Minute),
		TenantID:     "tenant-mcp",
		Subject:      "usr_mcp_refresh",
		Email:        "mcp@example.com",
		Authority:    "https://demo.authkit.app",
		ClientID:     "client_mcp_refresh",
		APIBaseURL:   srv.URL,
		AuthProvider: config.AuthProviderWorkOS,
		AuthFlow:     "workos-device-flow",
	}); err != nil {
		t.Fatal(err)
	}

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion:    "0.2.0",
		SessionPath:      sessPath,
		HTTPClient:       srv.Client(),
		Now:              func() time.Time { return now },
		WorkOSAPIBaseURL: srv.URL,
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()

	req, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{"name": "exorig_list_projects"},
	})
	_, _ = inW.Write(append(req, '\n'))
	_ = inW.Close()

	sc := bufio.NewScanner(outR)
	if !sc.Scan() {
		t.Fatal("expected MCP response")
	}
	resp := sc.Text()
	if strings.Contains(resp, `"isError":true`) || !strings.Contains(resp, "Auto Refreshed Project") {
		t.Fatalf("expected MCP tool to succeed after auto-refresh, got: %s", resp)
	}
	if refreshedCount != 1 || sawAuthHeader != "Bearer "+freshAccess {
		t.Fatalf("expected 1 refresh and fresh Bearer token, got count=%d header=%q", refreshedCount, sawAuthHeader)
	}
	saved, err := config.LoadSession(sessPath)
	if err != nil || saved.RefreshToken != "rt_mcp_rotated" {
		t.Fatalf("expected rotated MCP refresh_token persisted, got err=%v sess=%+v", err, saved)
	}
}

func TestMCPWave21ModelEffortQueueAndCommittedPush(t *testing.T) {
	var queueBody map[string]any
	var pushBody map[string]any
	var spawnBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			_ = json.NewDecoder(r.Body).Decode(&spawnBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId": "wrk-mcp-w21",
					"state":    "running",
					"model":    spawnBody["model"],
					"effort":   spawnBody["effort"],
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-mcp-w21/queue":
			_ = json.NewDecoder(r.Body).Decode(&queueBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id": "wrk-mcp-w21",
				"queued":    2,
				"queue": []map[string]any{
					{"id": "q1", "prompt": "Task A", "model": "claude-opus-4-7", "effort": "high"},
					{"id": "q2", "prompt": "Task B", "model": "claude-opus-4-7", "effort": "high"},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-mcp-w21/push":
			_ = json.NewDecoder(r.Body).Decode(&pushBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":        "pushed",
				"branch":        "exorig/mcp-w21",
				"commit_sha":    "abc1234",
				"files_changed": 1,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "tok-mcp-w21",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-mcp-w21",
		Email:       "mcp@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   sessPath,
		HTTPClient:    srv.Client(),
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()

	sc := bufio.NewScanner(outR)
	call := func(id int, name string, args map[string]any) string {
		b, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      id,
			"method":  "tools/call",
			"params":  map[string]any{"name": name, "arguments": args},
		})
		_, _ = inW.Write(append(b, '\n'))
		if !sc.Scan() {
			t.Fatalf("missing response for %s", name)
		}
		return sc.Text()
	}

	resp := call(1, "exorig_spawn_worker", map[string]any{
		"agent":                    "claude-code",
		"preset":                   "desktop-gpu",
		"model":                    "claude-opus-4-7",
		"effort":                   "high",
		"root_disk_gb":             500,
		"data_disk_gb":             1000,
		"data_disk_type":           "st1",
		"auto_push_branch":         "exorig/auto",
		"auto_push_committed_only": true,
		"wait":                     false,
	})
	ms, _ := spawnBody["machineSpec"].(map[string]any)
	if strings.Contains(resp, `"isError":true`) || spawnBody["model"] != "claude-opus-4-7" || spawnBody["effort"] != "high" || spawnBody["pricing"] != "on-demand" || spawnBody["auto_push_branch"] != "exorig/auto" || ms["rootDiskGb"] != float64(500) || ms["dataDiskGb"] != float64(1000) || ms["dataDiskType"] != "st1" {
		t.Fatalf("unexpected exorig_spawn_worker result: resp=%s body=%+v", resp, spawnBody)
	}

	resp = call(2, "exorig_queue_prompts", map[string]any{
		"worker_id": "wrk-mcp-w21",
		"prompts":   []string{"Task A", "Task B"},
		"model":     "claude-opus-4-7",
		"effort":    "high",
	})
	if strings.Contains(resp, `"isError":true`) || !strings.Contains(resp, "Task A") || !strings.Contains(resp, "Task B") {
		t.Fatalf("unexpected exorig_queue_prompts result: %s", resp)
	}

	resp = call(3, "exorig_push_worker", map[string]any{
		"worker_id":      "wrk-mcp-w21",
		"branch":         "exorig/mcp-w21",
		"committed_only": true,
	})
	if strings.Contains(resp, `"isError":true`) || pushBody["committed_only"] != true {
		t.Fatalf("unexpected exorig_push_worker result: resp=%s body=%+v", resp, pushBody)
	}

	_ = inW.Close()
}

func TestMCPWave24PullArtifactsDirAndAutoCollectDir(t *testing.T) {
	var spawnBody map[string]any
	var pullDirBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			_ = json.NewDecoder(r.Body).Decode(&spawnBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":                "wrk-mcp-w24",
					"state":                   "running",
					"autoCollectArtifactsDir": spawnBody["auto_collect_artifacts_dir"],
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-mcp-w24/artifacts/pull-dir":
			_ = json.NewDecoder(r.Body).Decode(&pullDirBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id": "wrk-mcp-w24",
				"dir":       "/workspace/qa-out",
				"uploaded": []map[string]any{
					{
						"key":          "tenants/t/workers/wrk-mcp-w24/turntable.mp4",
						"filename":     "turntable.mp4",
						"size_bytes":   4096,
						"content_type": "video/mp4",
						"preview_url":  "https://s3.example/turntable.mp4",
					},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "tok-mcp-w24",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-mcp-w24",
		Email:       "mcp@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   sessPath,
		HTTPClient:    srv.Client(),
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()

	sc := bufio.NewScanner(outR)
	send := func(payload map[string]any) string {
		b, _ := json.Marshal(payload)
		_, _ = inW.Write(append(b, '\n'))
		if !sc.Scan() {
			t.Fatalf("missing response for %+v", payload)
		}
		return sc.Text()
	}

	toolsResp := send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
	if !strings.Contains(toolsResp, "exorig_pull_artifacts_dir") {
		t.Fatalf("expected exorig_pull_artifacts_dir in tools/list, got: %s", toolsResp)
	}

	spawnResp := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "exorig_spawn_worker",
			"arguments": map[string]any{
				"agent":                      "claude-code",
				"preset":                     "gpu-render",
				"auto_collect_artifacts_dir": "/workspace/qa-out",
				"wait":                       false,
			},
		},
	})
	if strings.Contains(spawnResp, `"isError":true`) || spawnBody["auto_collect_artifacts_dir"] != "/workspace/qa-out" {
		t.Fatalf("unexpected exorig_spawn_worker auto_collect_artifacts_dir: resp=%s body=%+v", spawnResp, spawnBody)
	}

	pullResp := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "exorig_pull_artifacts_dir",
			"arguments": map[string]any{
				"worker_id":  "wrk-mcp-w24",
				"dir":        "/workspace/qa-out",
				"extensions": []string{".mp4", ".glb"},
				"max_files":  20,
			},
		},
	})
	if strings.Contains(pullResp, `"isError":true`) || pullDirBody["dir"] != "/workspace/qa-out" || pullDirBody["max_files"] != float64(20) || !strings.Contains(pullResp, "turntable.mp4") {
		t.Fatalf("unexpected exorig_pull_artifacts_dir result: resp=%s body=%+v", pullResp, pullDirBody)
	}

	_ = inW.Close()
}

func TestMCPWave26WorkerSyncAndAutoPushInterval(t *testing.T) {
	var spawnBody map[string]any
	var syncBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			_ = json.NewDecoder(r.Body).Decode(&spawnBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":                "wrk-mcp-w26",
					"state":                   "running",
					"autoPushIntervalMinutes": spawnBody["auto_push_interval_minutes"],
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-mcp-w26/sync":
			_ = json.NewDecoder(r.Body).Decode(&syncBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id": "wrk-mcp-w26",
				"status":    "synced",
				"repos": []map[string]any{
					{"alias": "main-repo", "branch": "main", "head_sha": "def5678", "status": "fetched"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "tok-mcp-w26",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-mcp-w26",
		Email:       "mcp@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   sessPath,
		HTTPClient:    srv.Client(),
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()

	sc := bufio.NewScanner(outR)
	send := func(payload map[string]any) string {
		b, _ := json.Marshal(payload)
		_, _ = inW.Write(append(b, '\n'))
		if !sc.Scan() {
			t.Fatalf("missing response for %+v", payload)
		}
		return sc.Text()
	}

	toolsResp := send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
	if !strings.Contains(toolsResp, "exorig_worker_sync") {
		t.Fatalf("expected exorig_worker_sync in tools/list, got: %s", toolsResp)
	}

	spawnResp := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "exorig_spawn_worker",
			"arguments": map[string]any{
				"agent":                      "claude-code",
				"preset":                     "code-cpu",
				"auto_push_branch":           "exorig/w26",
				"auto_push_interval_minutes": 15,
				"wait":                       false,
			},
		},
	})
	if strings.Contains(spawnResp, `"isError":true`) || spawnBody["auto_push_interval_minutes"] != float64(15) || spawnBody["pricing"] != "on-demand" {
		t.Fatalf("unexpected exorig_spawn_worker auto_push_interval_minutes/pricing: resp=%s body=%+v", spawnResp, spawnBody)
	}

	syncResp := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "exorig_worker_sync",
			"arguments": map[string]any{
				"worker_id": "wrk-mcp-w26",
				"repo":      "main-repo",
			},
		},
	})
	if strings.Contains(syncResp, `"isError":true`) || syncBody["alias"] != "main-repo" || !strings.Contains(syncResp, "def5678") {
		t.Fatalf("unexpected exorig_worker_sync result: resp=%s body=%+v", syncResp, syncBody)
	}

	_ = inW.Close()
}

func TestMCPWave27InterruptSteerWaitAndSyncModes(t *testing.T) {
	var steerBody map[string]any
	var syncBody map[string]any
	waitCalls := 0

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-mcp-w27/interrupt":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id":   "wrk-mcp-w27",
				"interrupted": true,
				"active_turn": false,
				"queue_depth": 0,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-mcp-w27/steer":
			_ = json.NewDecoder(r.Body).Decode(&steerBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id":   "wrk-mcp-w27",
				"steered":     true,
				"interrupted": true,
				"stop_reason": "end_turn",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-mcp-w27/wait":
			waitCalls++
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id":           "wrk-mcp-w27",
				"state":               "running",
				"active_turn":         false,
				"queue_depth":         0,
				"timed_out":           false,
				"last_turn_status":    "completed",
				"last_result_summary": "Done cleanly",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-mcp-w27/sync":
			_ = json.NewDecoder(r.Body).Decode(&syncBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":       true,
				"mode":     syncBody["mode"],
				"rebased":  true,
				"conflict": false,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "tok-mcp-w27",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-mcp-w27",
		Email:       "mcp@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   sessPath,
		HTTPClient:    srv.Client(),
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()

	sc := bufio.NewScanner(outR)
	send := func(payload map[string]any) string {
		b, _ := json.Marshal(payload)
		_, _ = inW.Write(append(b, '\n'))
		if !sc.Scan() {
			t.Fatalf("missing response for %+v", payload)
		}
		return sc.Text()
	}

	toolsResp := send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
	for _, want := range []string{"exorig_worker_interrupt", "exorig_worker_steer", "exorig_worker_wait", "exorig_worker_sync"} {
		if !strings.Contains(toolsResp, want) {
			t.Fatalf("expected %s in tools/list, got: %s", want, toolsResp)
		}
	}

	intResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 2, "method": "tools/call",
		"params": map[string]any{"name": "exorig_worker_interrupt", "arguments": map[string]any{"worker_id": "wrk-mcp-w27"}},
	})
	if strings.Contains(intResp, `"isError":true`) || !strings.Contains(intResp, `\"interrupted\": true`) {
		t.Fatalf("unexpected exorig_worker_interrupt: %s", intResp)
	}

	steerResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "tools/call",
		"params": map[string]any{"name": "exorig_worker_steer", "arguments": map[string]any{"worker_id": "wrk-mcp-w27", "prompt": "Fix build"}},
	})
	if strings.Contains(steerResp, `"isError":true`) || steerBody["prompt"] != "Fix build" {
		t.Fatalf("unexpected exorig_worker_steer: resp=%s body=%+v", steerResp, steerBody)
	}

	waitResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 4, "method": "tools/call",
		"params": map[string]any{"name": "exorig_worker_wait", "arguments": map[string]any{"worker_id": "wrk-mcp-w27", "timeout_sec": 30, "include_queue": true}},
	})
	if strings.Contains(waitResp, `"isError":true`) || waitCalls != 1 || !strings.Contains(waitResp, "Done cleanly") {
		t.Fatalf("unexpected exorig_worker_wait: resp=%s calls=%d", waitResp, waitCalls)
	}

	syncResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 5, "method": "tools/call",
		"params": map[string]any{"name": "exorig_worker_sync", "arguments": map[string]any{"worker_id": "wrk-mcp-w27", "mode": "rebase", "ref": "main"}},
	})
	if strings.Contains(syncResp, `"isError":true`) || syncBody["mode"] != "rebase" || syncBody["ref"] != "main" {
		t.Fatalf("unexpected exorig_worker_sync mode/ref: resp=%s body=%+v", syncResp, syncBody)
	}

	_ = inW.Close()
}

func TestMCPWave28BoardToolsAndAccountOverview(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/prj-b/board/state":
			_ = json.NewEncoder(w).Encode(map[string]any{"project_id": "prj-b", "head_seq": 4, "current_round": 1, "counts": map[string]any{"open": 1}})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/prj-b/board/events":
			_ = json.NewEncoder(w).Encode(map[string]any{"head_seq": 4, "events": []map[string]any{{"seq": 4, "type": "note", "message": "hello"}}})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/prj-b/board/wait":
			_ = json.NewEncoder(w).Encode(map[string]any{"head_seq": 5, "timed_out": false, "events": []map[string]any{{"seq": 5, "type": "task.created"}}})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-b/board/events":
			_ = json.NewEncoder(w).Encode(map[string]any{"head_seq": 6, "event": map[string]any{"seq": 6, "type": "note", "message": "posted"}})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-b/board/tasks":
			_ = json.NewEncoder(w).Encode(map[string]any{"task": map[string]any{"task_id": "tsk-1", "status": "open"}, "event": map[string]any{"seq": 7}})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-b/board/tasks/tsk-1/claim":
			_ = json.NewEncoder(w).Encode(map[string]any{"task": map[string]any{"task_id": "tsk-1", "status": "claimed"}, "lease_token": "lt-1", "lease_expires_at": "2026-12-27T15:00:00Z", "event": map[string]any{"seq": 8}})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-b/board/tasks/tsk-1/renew":
			_ = json.NewEncoder(w).Encode(map[string]any{"task": map[string]any{"task_id": "tsk-1", "status": "claimed"}, "lease_token": "lt-1", "lease_expires_at": "2026-12-27T15:10:00Z"})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-b/board/tasks/tsk-1/submit":
			_ = json.NewEncoder(w).Encode(map[string]any{"task": map[string]any{"task_id": "tsk-1", "status": "submitted"}, "event": map[string]any{"seq": 9}})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-b/board/tasks/tsk-1/review":
			_ = json.NewEncoder(w).Encode(map[string]any{"task": map[string]any{"task_id": "tsk-1", "status": "approved"}, "event": map[string]any{"seq": 10}})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-b/board/rounds":
			_ = json.NewEncoder(w).Encode(map[string]any{"round_state": map[string]any{"round": 2, "paused": true}, "event": map[string]any{"seq": 11}})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-b/board/locks/acquire":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"acquired_locks": []map[string]any{{"path": "assets/model.bin", "owner_worker_id": "wrk-1"}},
				"event":          map[string]any{"seq": 12, "type": "lock.acquired"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-b/board/locks/release":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"released_paths": []string{"assets/model.bin"},
				"released_count": 1,
				"event":          map[string]any{"seq": 13, "type": "lock.released"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/account/overview":
			_ = json.NewEncoder(w).Encode(map[string]any{"tenant_id": "t-1", "max_concurrent_machines": 100, "running_machines": 1, "budget_usd_monthly": 500, "spent_usd_monthly": 10, "projects": []any{}})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "tok-mcp-w28",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-mcp-w28",
		Email:       "mcp@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   sessPath,
		HTTPClient:    srv.Client(),
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()

	sc := bufio.NewScanner(outR)
	send := func(payload map[string]any) string {
		b, _ := json.Marshal(payload)
		_, _ = inW.Write(append(b, '\n'))
		if !sc.Scan() {
			t.Fatalf("missing response for %+v", payload)
		}
		return sc.Text()
	}

	toolsResp := send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
	for _, want := range []string{
		"exorig_board_state", "exorig_board_read", "exorig_board_wait", "exorig_board_post",
		"exorig_board_task_create", "exorig_board_task_claim", "exorig_board_task_renew",
		"exorig_board_task_submit", "exorig_board_task_review", "exorig_board_lock_acquire",
		"exorig_board_lock_release", "exorig_board_round", "exorig_account_overview",
	} {
		if !strings.Contains(toolsResp, want) {
			t.Fatalf("expected %s in tools/list", want)
		}
	}

	calls := []struct {
		id   int
		name string
		args map[string]any
		want string
	}{
		{2, "exorig_board_state", map[string]any{"project_id": "prj-b"}, "prj-b"},
		{3, "exorig_board_read", map[string]any{"project_id": "prj-b", "since": 0}, "hello"},
		{4, "exorig_board_wait", map[string]any{"project_id": "prj-b", "since": 4, "timeout_sec": 10}, "task.created"},
		{5, "exorig_board_post", map[string]any{"project_id": "prj-b", "message": "posted"}, "posted"},
		{6, "exorig_board_task_create", map[string]any{"project_id": "prj-b", "title": "T1", "base_revision": "rev-1", "lock_paths": []string{"assets/model.bin"}}, "tsk-1"},
		{7, "exorig_board_task_claim", map[string]any{"project_id": "prj-b", "task_id": "tsk-1", "lock_paths": []string{"assets/model.bin"}}, "lt-1"},
		{8, "exorig_board_task_renew", map[string]any{"project_id": "prj-b", "task_id": "tsk-1", "lease_token": "lt-1"}, "15:10:00Z"},
		{9, "exorig_board_task_submit", map[string]any{"project_id": "prj-b", "task_id": "tsk-1", "lease_token": "lt-1", "summary": "done", "submitted_revision": "rev-2"}, "submitted"},
		{10, "exorig_board_task_review", map[string]any{"project_id": "prj-b", "task_id": "tsk-1", "decision": "approved"}, "approved"},
		{11, "exorig_board_lock_acquire", map[string]any{"project_id": "prj-b", "paths": []string{"assets/model.bin"}, "task_id": "tsk-1"}, "assets/model.bin"},
		{12, "exorig_board_lock_release", map[string]any{"project_id": "prj-b", "paths": []string{"assets/model.bin"}, "task_id": "tsk-1"}, "released_count"},
		{13, "exorig_board_round", map[string]any{"project_id": "prj-b", "action": "pause"}, "paused"},
		{14, "exorig_account_overview", map[string]any{}, "100"},
	}
	for _, tc := range calls {
		resp := send(map[string]any{
			"jsonrpc": "2.0", "id": tc.id, "method": "tools/call",
			"params": map[string]any{"name": tc.name, "arguments": tc.args},
		})
		if strings.Contains(resp, `"isError":true`) || !strings.Contains(resp, tc.want) {
			t.Fatalf("%s failed: resp=%s", tc.name, resp)
		}
	}

	_ = inW.Close()
}

func TestMCPWave281NamedPresetsAndSpotShorthand(t *testing.T) {
	var spawns []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers" {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			spawns = append(spawns, body)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{"workerId": "wrk-p", "state": "running"},
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "tok-mcp-w281",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-mcp-w281",
		Email:       "mcp@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   sessPath,
		HTTPClient:    srv.Client(),
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()

	sc := bufio.NewScanner(outR)
	send := func(payload map[string]any) string {
		b, _ := json.Marshal(payload)
		_, _ = inW.Write(append(b, '\n'))
		if !sc.Scan() {
			t.Fatalf("missing response for %+v", payload)
		}
		return sc.Text()
	}

	toolsResp := send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
	for _, want := range []string{"4c8g", "8c16g", "16c32g", "gpu-4c16g", "gpu-8c32g", "win-gpu-8c32g", "Foreman tier guide"} {
		if !strings.Contains(toolsResp, want) {
			t.Fatalf("expected %q in exorig_spawn_worker schema/description", want)
		}
	}

	resp := send(map[string]any{
		"jsonrpc": "2.0", "id": 2, "method": "tools/call",
		"params": map[string]any{
			"name": "exorig_spawn_worker",
			"arguments": map[string]any{
				"preset": "8c16g",
				"spot":   true,
				"wait":   false,
			},
		},
	})
	if strings.Contains(resp, `"isError":true`) || len(spawns) != 1 {
		t.Fatalf("exorig_spawn_worker 8c16g spot failed: %s", resp)
	}
	ms, _ := spawns[0]["machineSpec"].(map[string]any)
	if ms["compute"] != "cpu-large" || ms["vcpu"] != float64(8) || ms["memoryGb"] != float64(16) || spawns[0]["pricing"] != "spot" {
		t.Fatalf("unexpected 8c16g spot payload: pricing=%v spec=%+v", spawns[0]["pricing"], ms)
	}

	resp = send(map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "tools/call",
		"params": map[string]any{
			"name": "exorig_spawn_worker",
			"arguments": map[string]any{
				"preset": "win-gpu-8c32g",
				"wait":   false,
			},
		},
	})
	if strings.Contains(resp, `"isError":true`) || len(spawns) != 2 {
		t.Fatalf("exorig_spawn_worker win-gpu-8c32g failed: %s", resp)
	}
	ms2, _ := spawns[1]["machineSpec"].(map[string]any)
	if ms2["os"] != "windows" || ms2["display"] != "virtual-gui" || ms2["compute"] != "gpu-l4" || ms2["vcpu"] != float64(8) || ms2["memoryGb"] != float64(32) || spawns[1]["pricing"] != "on-demand" {
		t.Fatalf("unexpected win-gpu-8c32g payload: pricing=%v spec=%+v", spawns[1]["pricing"], ms2)
	}

	_ = inW.Close()
}

func TestMCPWave29ToolListToolCallAndConnectorList(t *testing.T) {
	var lastHost string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tools":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tools": []map[string]any{
					{"name": "fal", "template": "fal", "default_host": "queue.fal.run", "allowed_hosts": []string{"queue.fal.run"}},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tool-proxy/fal/fal-ai/flux/schnell":
			lastHost = r.Header.Get("X-Exorig-Target-Host")
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"request_id": "mcp-fal-1"})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/connectors":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"connectors": []map[string]any{
					{"name": "fal", "template": "fal", "enabled": true, "secret_hint": "••••4321"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "tok-mcp-w29",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-mcp-w29",
		Email:       "mcp@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   sessPath,
		HTTPClient:    srv.Client(),
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()

	sc := bufio.NewScanner(outR)
	send := func(payload map[string]any) string {
		b, _ := json.Marshal(payload)
		_, _ = inW.Write(append(b, '\n'))
		if !sc.Scan() {
			t.Fatalf("missing response for %+v", payload)
		}
		return sc.Text()
	}

	toolsResp := send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
	for _, want := range []string{"exorig_tool_list", "exorig_tool_call", "exorig_connector_list"} {
		if !strings.Contains(toolsResp, want) {
			t.Fatalf("expected %s in tools/list", want)
		}
	}

	r1 := send(map[string]any{
		"jsonrpc": "2.0", "id": 2, "method": "tools/call",
		"params": map[string]any{"name": "exorig_tool_list", "arguments": map[string]any{}},
	})
	if strings.Contains(r1, `"isError":true`) || !strings.Contains(r1, "queue.fal.run") {
		t.Fatalf("exorig_tool_list failed: %s", r1)
	}

	r2 := send(map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "tools/call",
		"params": map[string]any{
			"name": "exorig_tool_call",
			"arguments": map[string]any{
				"connector": "fal",
				"method":    "POST",
				"path":      "/fal-ai/flux/schnell",
				"host":      "queue.fal.run",
				"data":      `{"prompt":"test"}`,
			},
		},
	})
	if strings.Contains(r2, `"isError":true`) || lastHost != "queue.fal.run" || !strings.Contains(r2, "mcp-fal-1") {
		t.Fatalf("exorig_tool_call failed: host=%q resp=%s", lastHost, r2)
	}

	r3 := send(map[string]any{
		"jsonrpc": "2.0", "id": 4, "method": "tools/call",
		"params": map[string]any{"name": "exorig_connector_list", "arguments": map[string]any{}},
	})
	if strings.Contains(r3, `"isError":true`) || !strings.Contains(r3, "••••4321") {
		t.Fatalf("exorig_connector_list failed: %s", r3)
	}

	_ = inW.Close()
}

func TestMCPWave291ToolGuideAndToolRun(t *testing.T) {
	var cdnAuth string
	cdnSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cdnAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write([]byte("IMG"))
	}))
	defer cdnSrv.Close()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tools/fal/guide":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"name":          "fal",
				"template":      "fal",
				"default_host":  "queue.fal.run",
				"allowed_hosts": []string{"queue.fal.run", "fal.run", "api.fal.ai"},
				"usage_guide":   "Use api.fal.ai for model discovery",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tool-proxy/fal/fal-ai/flux/schnell":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"request_id":   "mcp-q-1",
				"status":       "IN_QUEUE",
				"status_url":   "https://queue.fal.run/fal-ai/flux/requests/mcp-q-1/status",
				"response_url": "https://queue.fal.run/fal-ai/flux/requests/mcp-q-1",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tool-proxy/fal/fal-ai/flux/requests/mcp-q-1/status":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "COMPLETED"})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tool-proxy/fal/fal-ai/flux/requests/mcp-q-1":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"images": []map[string]any{{"url": cdnSrv.URL + "/mcp.png"}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   filepath.Join(t.TempDir(), "missing.json"),
		HTTPClient:    srv.Client(),
		Getenv: func(k string) string {
			switch k {
			case "EXORIG_BOARD_TOKEN":
				return "exb_mcp_worker"
			case "EXORIG_BOARD_API_URL":
				return srv.URL
			default:
				return ""
			}
		},
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()

	sc := bufio.NewScanner(outR)
	send := func(payload map[string]any) string {
		b, _ := json.Marshal(payload)
		_, _ = inW.Write(append(b, '\n'))
		if !sc.Scan() {
			t.Fatalf("missing response for %+v", payload)
		}
		return sc.Text()
	}

	toolsResp := send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
	for _, want := range []string{"exorig_tool_guide", "exorig_tool_run"} {
		if !strings.Contains(toolsResp, want) {
			t.Fatalf("expected %s in tools/list", want)
		}
	}

	gResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 2, "method": "tools/call",
		"params": map[string]any{"name": "exorig_tool_guide", "arguments": map[string]any{"connector": "fal"}},
	})
	if strings.Contains(gResp, `"isError":true`) || !strings.Contains(gResp, "api.fal.ai") {
		t.Fatalf("exorig_tool_guide failed: %s", gResp)
	}

	saveDir := filepath.Join(t.TempDir(), "mcp-fal")
	rResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "tools/call",
		"params": map[string]any{
			"name": "exorig_tool_run",
			"arguments": map[string]any{
				"connector":        "fal",
				"endpoint":         "fal-ai/flux/schnell",
				"data":             `{"prompt":"test"}`,
				"poll_interval_ms": 50,
				"save_dir":         saveDir,
			},
		},
	})
	if strings.Contains(rResp, `"isError":true`) || !strings.Contains(rResp, "01-mcp.png") {
		t.Fatalf("exorig_tool_run failed: %s", rResp)
	}
	if cdnAuth != "" {
		t.Fatalf("expected no Authorization header on CDN download, got %q", cdnAuth)
	}

	_ = inW.Close()
}

func TestMCPWave301SpawnTTLParamsWorkerTTLAndExtend(t *testing.T) {
	var spawnBody map[string]any
	var extendBody map[string]any
	var ttlAuth string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			_ = json.NewDecoder(r.Body).Decode(&spawnBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{"workerId": "wrk-301", "state": "running"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-301/ttl":
			ttlAuth = r.Header.Get("Authorization")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id":         "wrk-301",
				"deadline_at":       "2026-12-28T06:00:00Z",
				"ttl_max_minutes":   480,
				"ttl_idle_minutes":  45,
				"remaining_seconds": 600,
				"remaining_minutes": 10,
				"warning_sent":      true,
				"active_task_leases": []map[string]any{
					{"task_id": "tsk-7", "title": "Build pass", "round": 1, "lease_expires_at": "2026-12-28T05:55:00Z", "remaining_seconds": 300},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-301/extend":
			_ = json.NewDecoder(r.Body).Decode(&extendBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id":         "wrk-301",
				"deadline_at":       "2026-12-28T08:00:00Z",
				"ttl_max_minutes":   600,
				"ttl_idle_minutes":  45,
				"remaining_seconds": 7800,
				"remaining_minutes": 130,
				"warning_sent":      false,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// 1. Operator session: spawn with custom ttl_max_minutes & ttl_idle_minutes + extend
	sessPath := filepath.Join(t.TempDir(), "owner.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "tok-owner-301",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-301",
		Email:       "owner@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   sessPath,
		HTTPClient:    srv.Client(),
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()
	sc := bufio.NewScanner(outR)
	send := func(payload map[string]any) string {
		b, _ := json.Marshal(payload)
		_, _ = inW.Write(append(b, '\n'))
		if !sc.Scan() {
			t.Fatalf("missing response for %+v", payload)
		}
		return sc.Text()
	}

	toolsResp := send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
	for _, want := range []string{"ttl_max_minutes", "ttl_idle_minutes", "exorig_worker_ttl", "exorig_worker_extend"} {
		if !strings.Contains(toolsResp, want) {
			t.Fatalf("expected %q in tools/list", want)
		}
	}

	spawnResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 2, "method": "tools/call",
		"params": map[string]any{
			"name": "exorig_spawn_worker",
			"arguments": map[string]any{
				"preset":           "8c16g",
				"ttl_max_minutes":  480,
				"ttl_idle_minutes": 45,
				"wait":             false,
			},
		},
	})
	ms, _ := spawnBody["machineSpec"].(map[string]any)
	if strings.Contains(spawnResp, `"isError":true`) || ms["ttlMaxMinutes"] != float64(480) || ms["ttlIdleMinutes"] != float64(45) {
		t.Fatalf("exorig_spawn_worker custom TTL failed: resp=%s spec=%+v", spawnResp, ms)
	}

	extResp := send(map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "tools/call",
		"params": map[string]any{
			"name":      "exorig_worker_extend",
			"arguments": map[string]any{"worker_id": "wrk-301", "add_minutes": 120},
		},
	})
	if strings.Contains(extResp, `"isError":true`) || extendBody["add_minutes"] != float64(120) || !strings.Contains(extResp, "130") {
		t.Fatalf("exorig_worker_extend failed: resp=%s body=%+v", extResp, extendBody)
	}
	_ = inW.Close()

	// 2. Worker-internal MCP call with ZERO arguments (`exorig_worker_ttl` auto-auths + defaults worker_id to EXORIG_WORKER_ID!)
	wInR, wInW := io.Pipe()
	wOutR, wOutW := io.Pipe()
	workerMCP := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   filepath.Join(t.TempDir(), "missing.json"),
		HTTPClient:    srv.Client(),
		Getenv: func(k string) string {
			switch k {
			case "EXORIG_BOARD_TOKEN":
				return "exb_worker_mcp_301"
			case "EXORIG_BOARD_API_URL":
				return srv.URL
			case "EXORIG_WORKER_ID":
				return "wrk-301"
			default:
				return ""
			}
		},
	})
	go func() {
		_ = workerMCP.Serve(context.Background(), wInR, wOutW)
		_ = wOutW.Close()
	}()
	wsc := bufio.NewScanner(wOutR)
	b, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{"name": "exorig_worker_ttl", "arguments": map[string]any{}},
	})
	_, _ = wInW.Write(append(b, '\n'))
	if !wsc.Scan() {
		t.Fatal("missing response from worker exorig_worker_ttl")
	}
	wResp := wsc.Text()
	if strings.Contains(wResp, `"isError":true`) || ttlAuth != "Bearer exb_worker_mcp_301" || !strings.Contains(wResp, "active_task_leases") || !strings.Contains(wResp, "tsk-7") {
		t.Fatalf("worker exorig_worker_ttl failed: auth=%q resp=%s", ttlAuth, wResp)
	}
	_ = wInW.Close()
}
