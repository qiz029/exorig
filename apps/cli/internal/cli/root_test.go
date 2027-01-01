package cli

import (
	"bytes"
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

func setupMockControlPlane(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/status":
			_ = json.NewEncoder(w).Encode(api.StatusResponse{
				TenantID: "tenant-alpha",
				Budget: api.BudgetSummary{
					TenantID:              "tenant-alpha",
					BillingPeriod:         "2026-12",
					BudgetUSDMonthly:      250,
					SpentUSD:              142.5,
					RunningMachines:       2,
					MaxConcurrentMachines: 6,
				},
				Workers: []api.Worker{
					{
						WorkerID: "wrk-win-01",
						Name:     "viewport-01",
						Agent:    "claude-code",
						State:    "running",
						Spec: api.MachineSpec{
							OS:      "windows",
							Compute: "gpu-l4",
							Display: "virtual-gui",
						},
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/workers":
			var req api.SpawnWorkerRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(api.Worker{
				WorkerID:       "wrk-new-99",
				Name:           "wrk-new-99",
				Agent:          req.Agent,
				CredentialID:   req.CredentialID,
				ActualProvider: req.Provider,
				State:          "provisioning",
				Spec: api.MachineSpec{
					OS:       req.OS,
					Compute:  req.Compute,
					Display:  req.Display,
					Provider: req.Provider,
					Pricing:  req.Pricing,
					ImageID:  req.ImageID,
					VCPU:     req.VCPU,
					MemoryGB: req.MemoryGB,
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-new-99/prompt":
			var req api.PromptWorkerRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"stopReason": "end_turn",
					"output":     "Executed: " + req.Prompt,
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-new-99/push":
			var req api.PushWorkerRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			br := req.Branch
			if br == "" {
				br = "exorig/worker-wrk-new-99"
			}
			prURL := ""
			if req.CreatePR == nil || *req.CreatePR {
				prURL = "https://github.com/org/repo/pull/314"
			}
			_ = json.NewEncoder(w).Encode(api.PushWorkerResult{
				Status:       "pushed",
				Branch:       br,
				CommitSHA:    "deadbeef",
				FilesChanged: 4,
				PRURL:        prURL,
				PRNumber:     314,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/workers":
			_ = json.NewEncoder(w).Encode([]api.Worker{
				{
					WorkerID:       "wrk-win-01",
					Name:           "viewport-01",
					Agent:          "claude-code",
					ActualProvider: "modal",
					RoutingReason:  "aws_gpu_quota_zero_spillover_modal",
					State:          "running",
					Spec: api.MachineSpec{
						OS:      "windows",
						Compute: "gpu-l4",
						Display: "virtual-gui",
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/workers/wrk-win-01/stop":
			_ = json.NewEncoder(w).Encode(api.Worker{
				WorkerID:    "wrk-win-01",
				State:       "stopped",
				SnapshotSeq: 15,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/workers/wrk-win-01/resume":
			var req api.ResumeWorkerRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			ag := req.Agent
			if ag == "" {
				ag = "claude-code"
			}
			_ = json.NewEncoder(w).Encode(api.Worker{
				WorkerID:    "wrk-win-01",
				Agent:       ag,
				State:       "running",
				SnapshotSeq: 15,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/workers/wrk-win-01/dcv":
			_ = json.NewEncoder(w).Encode(api.DCVStreamTicket{
				WorkerID:  "wrk-win-01",
				MachineID: "i-0abc111",
				DCVURL:    "https://dcv.exorig.local/session/wrk-win-01?token=ok",
				ExpiresAt: "30m",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/checkpoints":
			_ = json.NewEncoder(w).Encode([]api.Checkpoint{
				{
					CheckpointID: "cp-20261223-04",
					LoreRevision: "r486",
					Agent:        "antigravity",
					TestStatus:   "passed",
					Intent:       "Shadow cascade fix",
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/checkpoints/cp-20261223-04/export":
			var req api.ExportCheckpointRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(api.ExportCheckpointResult{
				CheckpointID:    "cp-20261223-04",
				Branch:          "exorig/cp-20261223-04",
				PRURL:           "https://github.com/org/repo/pull/201",
				LargeFilePolicy: req.LargeFilePolicy,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tenant":
			_ = json.NewEncoder(w).Encode(api.TenantProfile{
				TenantID:              "tenant-alpha",
				Name:                  "Core Engineering Alpha",
				BudgetUSDMonthly:      250,
				SpentUSD:              142.5,
				MaxConcurrentMachines: 6,
				RunningMachines:       2,
				Role:                  "admin",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tenant/bootstrap":
			var req api.BootstrapWorkspaceRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tenant": api.TenantProfile{
					TenantID:              "tenant-owner-01",
					Name:                  req.WorkspaceName,
					BudgetUSDMonthly:      req.BudgetUSDMonthly,
					MaxConcurrentMachines: req.MaxConcurrentMachines,
					Role:                  "admin",
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tenant/invites":
			var req api.CreateInviteRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(api.TenantInvite{
				Code:                  "EXOR-INV-99AA-BB22",
				BudgetUSDMonthly:      req.BudgetUSDMonthly,
				MaxConcurrentMachines: req.MaxConcurrentMachines,
				ExpiresAt:             "2026-12-26T18:00:00Z",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/invites/redeem":
			var req api.RedeemInviteRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(api.RedeemInviteResponse{
				TenantID:             "tenant-beta",
				Role:                 "admin",
				RequiresTokenRefresh: true,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tenant/byok":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"providers": []api.BYOKProviderStatus{
					{Provider: "anthropic", Configured: true, Last4: "9876", UpdatedAt: "2026-12-23T12:00:00Z"},
					{Provider: "openai", Configured: false},
					{Provider: "google", Configured: false},
				},
			})
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/api/v1/tenant/byok/"):
			provider := strings.TrimPrefix(r.URL.Path, "/api/v1/tenant/byok/")
			var req api.SetBYOKRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			last4 := req.APIKey
			if len(last4) > 4 {
				last4 = last4[len(last4)-4:]
			}
			_ = json.NewEncoder(w).Encode(api.BYOKProviderStatus{
				Provider:   provider,
				Configured: true,
				Last4:      last4,
				UpdatedAt:  "2026-12-23T13:45:00Z",
			})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/api/v1/tenant/byok/"):
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"projects": []api.Project{
					{
						ProjectID:            "prj-render-01",
						TenantID:             "tenant-alpha",
						Name:                 "Renderer Platform",
						DefaultMachinePreset: "desktop-gpu",
						DefaultAgent:         "claude-code",
						Repos: []api.ProjectRepoMount{
							{RepoID: "rep-1", Alias: "app", GitURL: "https://github.com/org/app.git", DefaultBranch: "main", MountPath: "app", LargeFilePolicy: "inline"},
						},
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects":
			var req api.CreateProjectRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"project": api.Project{
					ProjectID:            "prj-new-42",
					TenantID:             "tenant-alpha",
					Name:                 req.Name,
					DefaultMachinePreset: req.DefaultMachinePreset,
					DefaultAgent:         req.DefaultAgent,
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-new-42/repos":
			var req api.AddProjectRepoRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"repo": api.ProjectRepoMount{
					RepoID:          "rep-assets-01",
					Alias:           req.Alias,
					GitURL:          req.GitURL,
					DefaultBranch:   req.DefaultBranch,
					MountPath:       req.MountPath,
					LargeFilePolicy: req.LargeFilePolicy,
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tenant/credentials":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"credentials": []api.CredentialProfileMetadata{
					{
						CredentialID:  "cred-claude-01",
						Provider:      "anthropic",
						Label:         "Claude Max #1",
						AuthMode:      "oauth_token",
						IsDefault:     true,
						Last4:         "4a9f",
						ActiveWorkers: 1,
					},
					{
						CredentialID:  "cred-codex-01",
						Provider:      "openai",
						Label:         "Codex Pro #1",
						AuthMode:      "auth_bundle",
						IsDefault:     true,
						Last4:         "9c2e",
						ActiveWorkers: 0,
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tenant/credentials":
			var req api.CreateCredentialRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			raw := req.SecretValue
			if raw == "" {
				raw = req.AuthBundleJSON
			}
			last4 := "0000"
			if len(raw) >= 4 {
				last4 = raw[len(raw)-4:]
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"credential": api.CredentialProfileMetadata{
					CredentialID: "cred-new-77",
					Provider:     req.Provider,
					Label:        req.Label,
					AuthMode:     req.AuthMode,
					IsDefault:    req.IsDefault,
					Last4:        last4,
				},
			})
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/api/v1/tenant/credentials/"):
			credID := strings.TrimPrefix(r.URL.Path, "/api/v1/tenant/credentials/")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"credential": api.CredentialProfileMetadata{
					CredentialID: credID,
					Provider:     "anthropic",
					Label:        "Claude Max #2",
					AuthMode:     "oauth_token",
					IsDefault:    true,
					Last4:        "7788",
				},
			})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/api/v1/tenant/credentials/"):
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tenant/github/status":
			_ = json.NewEncoder(w).Encode(api.GitHubConnectionStatus{
				AppConfigured: true,
				AppSlug:       "exorig-dev",
				InstallURL:    "https://github.com/apps/exorig-dev/installations/new",
				Installations: []api.GitHubInstallationRecord{
					{
						InstallationID:      88101,
						TenantID:            "tenant-alpha",
						AccountLogin:        "acme-labs",
						AccountType:         "Organization",
						RepositorySelection: "selected",
						InstalledAt:         "2026-12-23T19:00:00Z",
						UpdatedAt:           "2026-12-23T19:00:00Z",
					},
				},
				PATConfigured: false,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tenant/github/repos":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tenant_id": "tenant-alpha",
				"repos": []api.GitHubAccessibleRepo{
					{
						ID:            901,
						FullName:      "acme-labs/private-core",
						Name:          "private-core",
						Owner:         "acme-labs",
						Private:       true,
						DefaultBranch: "main",
						CloneURL:      "https://github.com/acme-labs/private-core.git",
						HTMLURL:       "https://github.com/acme-labs/private-core",
					},
				},
			})
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/tenant/github/pat":
			var req api.SetGitHubPATRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			last4 := "0000"
			if len(req.Token) >= 4 {
				last4 = req.Token[len(req.Token)-4:]
			}
			_ = json.NewEncoder(w).Encode(api.SetGitHubPATResponse{
				PATConfigured: true,
				PATLast4:      last4,
				UpdatedAt:     "2026-12-23T20:30:00Z",
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/tenant/github/pat":
			_ = json.NewEncoder(w).Encode(map[string]any{"pat_configured": false})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	sessPath := filepath.Join(t.TempDir(), "session.json")
	err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "jwt-test-token",
		TokenType:   "Bearer",
		ExpiresAt:   time.Now().UTC().Add(2 * time.Hour),
		TenantID:    "tenant-alpha",
		Subject:     "usr_101",
		Email:       "dev@exorig.dev",
		APIBaseURL:  srv.URL,
		AuthFlow:    "pkce-localhost",
	})
	if err != nil {
		t.Fatalf("save test session: %v", err)
	}
	return srv, sessPath
}

func TestCLIEndToEndCommands(t *testing.T) {
	srv, sessPath := setupMockControlPlane(t)
	var openedURL string

	run := func(args ...string) (string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: sessPath,
			HTTPClient:  srv.Client(),
			OpenBrowser: func(u string) error {
				openedURL = u
				return nil
			},
		})
		return out.String(), err
	}

	// whoami
	out, err := run("whoami")
	if err != nil || !strings.Contains(out, "tenant-alpha") {
		t.Fatalf("whoami failed: err=%v out=%q", err, out)
	}

	// status
	out, err = run("status")
	if err != nil || !strings.Contains(out, "$142.50 / $250.00") {
		t.Fatalf("status failed: err=%v out=%q", err, out)
	}

	// worker spawn
	out, err = run("worker", "spawn", "--agent", "claude-code", "--os", "windows", "--compute", "gpu-l4", "--display", "virtual-gui")
	if err != nil || !strings.Contains(out, "wrk-new-99") {
		t.Fatalf("worker spawn failed: err=%v out=%q", err, out)
	}

	// worker spawn invalid enum
	if _, err := run("worker", "spawn", "--agent", "invalid-agent"); err == nil {
		t.Fatal("expected error for invalid --agent enum")
	}

	// worker spawn with custom --image, --vcpu, --memory-gb & follow-up worker prompt + worker push
	out, err = run("--json", "worker", "spawn", "--agent", "claude-code", "--preset", "code-cpu", "--vcpu", "8", "--memory-gb", "16", "--provider", "modal", "--image", "123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/custom-env:latest")
	if err != nil || !strings.Contains(out, `"image_id": "123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/custom-env:latest"`) || !strings.Contains(out, `"vcpu": 8`) || !strings.Contains(out, `"memory_gb": 16`) {
		t.Fatalf("worker spawn --image --vcpu failed: err=%v out=%q", err, out)
	}

	out, err = run("worker", "prompt", "wrk-new-99", "--prompt", "Verify workspace build")
	if err != nil || !strings.Contains(out, "Executed: Verify workspace build") {
		t.Fatalf("worker prompt failed: err=%v out=%q", err, out)
	}

	out, err = run("worker", "push", "wrk-new-99", "--branch", "exorig/fix-build", "--message", "Fix build", "--base", "main", "--pr")
	if err != nil || !strings.Contains(out, "exorig/fix-build") || !strings.Contains(out, "deadbeef") || !strings.Contains(out, "https://github.com/org/repo/pull/314") {
		t.Fatalf("worker push --pr failed: err=%v out=%q", err, out)
	}

	out, err = run("--json", "worker", "push", "wrk-new-99", "--branch", "exorig/no-pr-branch", "--no-pr")
	if err != nil || !strings.Contains(out, `"branch": "exorig/no-pr-branch"`) || strings.Contains(out, `"pr_url": "https://`) {
		t.Fatalf("worker push --no-pr failed: err=%v out=%q", err, out)
	}

	// worker list
	out, err = run("worker", "list")
	if err != nil || !strings.Contains(out, "wrk-win-01") {
		t.Fatalf("worker list failed: err=%v out=%q", err, out)
	}

	// worker stop
	out, err = run("worker", "stop", "wrk-win-01")
	if err != nil || !strings.Contains(out, "state=stopped") {
		t.Fatalf("worker stop failed: err=%v out=%q", err, out)
	}

	// worker resume with cross-agent switch
	out, err = run("worker", "resume", "wrk-win-01", "--agent", "codex")
	if err != nil || !strings.Contains(out, "agent=codex") {
		t.Fatalf("worker resume failed: err=%v out=%q", err, out)
	}

	// dcv
	out, err = run("dcv", "wrk-win-01")
	if err != nil || !strings.Contains(out, "https://dcv.exorig.local/session/wrk-win-01") {
		t.Fatalf("dcv failed: err=%v out=%q", err, out)
	}
	if openedURL != "https://dcv.exorig.local/session/wrk-win-01?token=ok" {
		t.Fatalf("expected browser to open DCV URL, got %q", openedURL)
	}

	// checkpoint list
	out, err = run("checkpoint", "list")
	if err != nil || !strings.Contains(out, "cp-20261223-04") {
		t.Fatalf("checkpoint list failed: err=%v out=%q", err, out)
	}

	// checkpoint export
	out, err = run("checkpoint", "export", "cp-20261223-04", "--policy", "manifest-pointer")
	if err != nil || !strings.Contains(out, "exorig/cp-20261223-04") {
		t.Fatalf("checkpoint export failed: err=%v out=%q", err, out)
	}

	// checkpoint export invalid policy
	if _, err := run("checkpoint", "export", "cp-20261223-04", "--policy", "bad-policy"); err == nil {
		t.Fatal("expected error for invalid --policy")
	}
}

func TestCLITenantAndBYOKCommands(t *testing.T) {
	srv, sessPath := setupMockControlPlane(t)

	runWith := func(in string, env map[string]string, args ...string) (string, string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			In:          strings.NewReader(in),
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: sessPath,
			HTTPClient:  srv.Client(),
			Getenv: func(k string) string {
				if env != nil {
					return env[k]
				}
				return ""
			},
		})
		return out.String(), errOut.String(), err
	}

	// tenant status
	out, _, err := runWith("", nil, "tenant", "status")
	if err != nil || !strings.Contains(out, "tenant-alpha") || !strings.Contains(out, "$250.00") {
		t.Fatalf("tenant status failed: err=%v out=%q", err, out)
	}

	// tenant invite create
	out, _, err = runWith("", nil, "tenant", "invite", "create", "--budget", "150", "--max-workers", "4")
	if err != nil || !strings.Contains(out, "EXOR-INV-99AA-BB22") {
		t.Fatalf("tenant invite create failed: err=%v out=%q", err, out)
	}

	// byok list
	out, _, err = runWith("", nil, "byok", "list")
	if err != nil || !strings.Contains(out, "••••9876") {
		t.Fatalf("byok list failed: err=%v out=%q", err, out)
	}

	// byok set via stdin — MUST NOT echo plaintext secret anywhere
	secretKey := "sk-ant-super-secret-value-1234"
	out, errOut, err := runWith(secretKey+"\n", nil, "byok", "set", "anthropic")
	if err != nil {
		t.Fatalf("byok set via stdin failed: %v", err)
	}
	if strings.Contains(out, secretKey) || strings.Contains(errOut, secretKey) {
		t.Fatalf("SECURITY VIOLATION: plaintext BYOK key leaked to output: out=%q err=%q", out, errOut)
	}
	if !strings.Contains(out, "••••1234") {
		t.Fatalf("expected masked last4 in output, got %q", out)
	}

	// byok set via --from-env — MUST NOT echo plaintext secret anywhere
	envSecret := "sk-proj-openai-secret-5678"
	out, errOut, err = runWith("", map[string]string{"OPENAI_API_KEY": envSecret}, "byok", "set", "openai", "--from-env", "OPENAI_API_KEY")
	if err != nil {
		t.Fatalf("byok set --from-env failed: %v", err)
	}
	if strings.Contains(out, envSecret) || strings.Contains(errOut, envSecret) {
		t.Fatalf("SECURITY VIOLATION: plaintext env BYOK key leaked: out=%q err=%q", out, errOut)
	}
	if !strings.Contains(out, "••••5678") {
		t.Fatalf("expected masked last4 ••••5678, got %q", out)
	}

	// byok set invalid provider
	if _, _, err := runWith("dummy\n", nil, "byok", "set", "unknown-provider"); err == nil {
		t.Fatal("expected error for invalid BYOK provider")
	}

	// byok delete
	out, _, err = runWith("", nil, "byok", "delete", "google")
	if err != nil || !strings.Contains(out, "Deleted google") {
		t.Fatalf("byok delete failed: err=%v out=%q", err, out)
	}

	// tenant redeem
	out, _, err = runWith("", nil, "tenant", "redeem", "EXOR-INV-99AA-BB22")
	if err != nil || !strings.Contains(out, "tenant-beta") {
		t.Fatalf("tenant redeem failed: err=%v out=%q", err, out)
	}
}

func TestCLIProjectAndMultiRepoCommands(t *testing.T) {
	srv, sessPath := setupMockControlPlane(t)

	run := func(args ...string) (string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: sessPath,
			HTTPClient:  srv.Client(),
		})
		return out.String(), err
	}

	// project list
	out, err := run("project", "list")
	if err != nil || !strings.Contains(out, "prj-render-01") || !strings.Contains(out, "Renderer Platform") {
		t.Fatalf("project list failed: err=%v out=%q", err, out)
	}

	// project create
	out, err = run("project", "create", "Shader Lab", "--preset", "gpu-render", "--agent", "codex")
	if err != nil || !strings.Contains(out, "prj-new-42") || !strings.Contains(out, "preset=gpu-render") {
		t.Fatalf("project create failed: err=%v out=%q", err, out)
	}

	// project create invalid preset
	if _, err := run("project", "create", "Bad", "--preset", "invalid-preset"); err == nil {
		t.Fatal("expected error for invalid --preset")
	}

	// project repo add
	out, err = run("project", "repo", "add", "prj-new-42",
		"--alias", "assets",
		"--url", "https://github.com/org/assets.git",
		"--mount", "assets",
		"--branch", "main",
		"--policy", "manifest-pointer")
	if err != nil || !strings.Contains(out, "/workspace/assets") || !strings.Contains(out, "policy=manifest-pointer") {
		t.Fatalf("project repo add failed: err=%v out=%q", err, out)
	}

	// --project flag on worker spawn, worker list, checkpoint list
	out, err = run("worker", "spawn", "--project", "prj-new-42", "--agent", "claude-code", "--os", "linux", "--compute", "cpu-small", "--display", "headless")
	if err != nil || !strings.Contains(out, "wrk-new-99") {
		t.Fatalf("worker spawn --project failed: err=%v out=%q", err, out)
	}
	out, err = run("worker", "list", "--project", "prj-new-42")
	if err != nil || !strings.Contains(out, "wrk-win-01") {
		t.Fatalf("worker list --project failed: err=%v out=%q", err, out)
	}
	out, err = run("checkpoint", "list", "--project", "prj-new-42")
	if err != nil || !strings.Contains(out, "cp-20261223-04") {
		t.Fatalf("checkpoint list --project failed: err=%v out=%q", err, out)
	}
}

func TestCLICredentialsMultiAccountAndSync(t *testing.T) {
	srv, sessPath := setupMockControlPlane(t)
	fakeHome := t.TempDir()

	// Seed local ~/.codex/auth.json and ~/.gemini/oauth_creds.json in fakeHome
	codexDir := filepath.Join(fakeHome, ".codex")
	geminiDir := filepath.Join(fakeHome, ".gemini")
	if err := os.MkdirAll(codexDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(geminiDir, 0o700); err != nil {
		t.Fatal(err)
	}
	codexBundle := `{"tokens":{"access_token":"codex-secret-access-token-8899"}}`
	geminiBundle := `{"access_token":"antigravity-secret-token-3344","refresh_token":"r-tok"}`
	if err := os.WriteFile(filepath.Join(codexDir, "auth.json"), []byte(codexBundle), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(geminiDir, "oauth_creds.json"), []byte(geminiBundle), 0o600); err != nil {
		t.Fatal(err)
	}

	runCreds := func(in string, env map[string]string, args ...string) (string, string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			In:          strings.NewReader(in),
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: sessPath,
			HTTPClient:  srv.Client(),
			HomeDir:     func() (string, error) { return fakeHome, nil },
			Getenv: func(k string) string {
				if env != nil {
					return env[k]
				}
				return ""
			},
		})
		return out.String(), errOut.String(), err
	}

	// credentials list & creds alias
	out, _, err := runCreds("", nil, "credentials", "list")
	if err != nil || !strings.Contains(out, "Claude Max #1") || !strings.Contains(out, "Codex Pro #1") {
		t.Fatalf("credentials list failed: err=%v out=%q", err, out)
	}
	out, _, err = runCreds("", nil, "creds", "list", "--provider", "claude")
	if err != nil || !strings.Contains(out, "cred-claude-01") {
		t.Fatalf("creds alias list failed: err=%v out=%q", err, out)
	}

	// credentials add via stdin (must NOT echo plaintext)
	claudeToken := "oauth-claude-super-secret-7788"
	out, errOut, err := runCreds(claudeToken+"\n", nil, "credentials", "add", "claude", "--label", "Claude Max #2", "--mode", "oauth_token", "--default")
	if err != nil {
		t.Fatalf("credentials add failed: %v", err)
	}
	if strings.Contains(out, claudeToken) || strings.Contains(errOut, claudeToken) {
		t.Fatalf("SECURITY VIOLATION: plaintext oauth token leaked: out=%q err=%q", out, errOut)
	}
	if !strings.Contains(out, "••••7788") {
		t.Fatalf("expected masked tail ••••7788, got %q", out)
	}

	// credentials sync claude via CLAUDE_CODE_OAUTH_TOKEN env (must NOT echo plaintext)
	claudeEnvTok := "oauth-claude-env-secret-5566"
	out, errOut, err = runCreds("", map[string]string{"CLAUDE_CODE_OAUTH_TOKEN": claudeEnvTok}, "credentials", "sync", "claude", "--label", "Claude Env Sync")
	if err != nil {
		t.Fatalf("credentials sync claude failed: %v", err)
	}
	if strings.Contains(out, claudeEnvTok) || strings.Contains(errOut, claudeEnvTok) {
		t.Fatalf("SECURITY VIOLATION: plaintext claude env token leaked")
	}

	// credentials sync codex reading ~/.codex/auth.json (must NOT echo plaintext)
	out, errOut, err = runCreds("", nil, "credentials", "sync", "codex", "--label", "Codex Pro #2")
	if err != nil {
		t.Fatalf("credentials sync codex failed: %v", err)
	}
	if strings.Contains(out, "codex-secret-access-token") || strings.Contains(errOut, "codex-secret-access-token") {
		t.Fatalf("SECURITY VIOLATION: plaintext codex auth.json leaked")
	}

	// credentials sync antigravity reading ~/.gemini/oauth_creds.json (must NOT echo plaintext)
	out, errOut, err = runCreds("", nil, "credentials", "sync", "antigravity", "--label", "Antigravity Main")
	if err != nil {
		t.Fatalf("credentials sync antigravity failed: %v", err)
	}
	if strings.Contains(out, "antigravity-secret-token") || strings.Contains(errOut, "antigravity-secret-token") {
		t.Fatalf("SECURITY VIOLATION: plaintext antigravity oauth_creds.json leaked")
	}

	// credentials set-default & delete
	out, _, err = runCreds("", nil, "credentials", "set-default", "cred-new-77")
	if err != nil || !strings.Contains(out, "cred-new-77") {
		t.Fatalf("credentials set-default failed: err=%v out=%q", err, out)
	}
	out, _, err = runCreds("", nil, "credentials", "delete", "cred-new-77")
	if err != nil || !strings.Contains(out, "Deleted credential cred-new-77") {
		t.Fatalf("credentials delete failed: err=%v out=%q", err, out)
	}

	// worker spawn --credential & --provider
	out, _, err = runCreds("", nil, "worker", "spawn", "--agent", "claude-code", "--credential", "cred-claude-01", "--provider", "modal", "--json")
	if err != nil || !strings.Contains(out, `"credential_id": "cred-claude-01"`) || !strings.Contains(out, `"actual_provider": "modal"`) {
		t.Fatalf("worker spawn --credential --provider failed: err=%v out=%q", err, out)
	}

	// worker spawn invalid --provider
	if _, _, err := runCreds("", nil, "worker", "spawn", "--provider", "invalid-cloud"); err == nil {
		t.Fatal("expected error for invalid --provider")
	}

	// worker list displays active provider column
	out, _, err = runCreds("", nil, "worker", "list")
	if err != nil || !strings.Contains(out, "PROVIDER") || !strings.Contains(out, "modal") {
		t.Fatalf("worker list missing provider column: err=%v out=%q", err, out)
	}

	// global --json flag works before subcommand
	out, _, err = runCreds("", nil, "--json", "whoami")
	if err != nil || !strings.Contains(out, `"tenant_id": "tenant-alpha"`) || !strings.Contains(out, `"needs_onboarding": false`) {
		t.Fatalf("global --json whoami failed: err=%v out=%q", err, out)
	}

	// worker spawn --preset gpu-render
	out, _, err = runCreds("", nil, "--json", "worker", "spawn", "--preset", "gpu-render", "--provider", "modal")
	if err != nil || !strings.Contains(out, `"compute": "gpu-l4"`) || !strings.Contains(out, `"os": "linux"`) {
		t.Fatalf("worker spawn --preset failed: err=%v out=%q", err, out)
	}

	// tenant bootstrap
	out, _, err = runCreds("", nil, "--json", "tenant", "bootstrap", "--name", "Owner Studio", "--budget", "180", "--max-workers", "6")
	if err != nil || !strings.Contains(out, `"tenant_id": "tenant-owner-01"`) || !strings.Contains(out, `"budget_usd_monthly": 180`) {
		t.Fatalf("tenant bootstrap failed: err=%v out=%q", err, out)
	}

	// exorig mcp stdio initialize smoke test
	mcpIn := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}` + "\n"
	out, _, err = runCreds(mcpIn, nil, "mcp")
	if err != nil || !strings.Contains(out, `"protocolVersion":"2024-11-05"`) {
		t.Fatalf("exorig mcp command failed: err=%v out=%q", err, out)
	}
}

func TestCLIGitCommandsNoPlaintextLeak(t *testing.T) {
	srv, sessPath := setupMockControlPlane(t)
	var openedURL string
	ghSecret := "github_pat_11ABCDEF_super_secret_gh_7788"
	envSecret := "github_pat_11XYZ_super_secret_env_4321"
	stdinSecret := "github_pat_11STDIN_super_secret_9900"

	runGitCmd := func(in string, env map[string]string, args ...string) (string, string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			In:          strings.NewReader(in),
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: sessPath,
			HTTPClient:  srv.Client(),
			OpenBrowser: func(u string) error {
				openedURL = u
				return nil
			},
			RunCommand: func(_ context.Context, name string, cmdArgs ...string) ([]byte, error) {
				if name == "gh" && len(cmdArgs) == 2 && cmdArgs[0] == "auth" && cmdArgs[1] == "token" {
					return []byte(ghSecret + "\n"), nil
				}
				return nil, os.ErrNotExist
			},
			Getenv: func(k string) string {
				if env != nil {
					return env[k]
				}
				return ""
			},
		})
		return out.String(), errOut.String(), err
	}

	// git status
	out, _, err := runGitCmd("", nil, "git", "status")
	if err != nil || !strings.Contains(out, "@acme-labs") || !strings.Contains(out, "exorig-dev") {
		t.Fatalf("git status failed: err=%v out=%q", err, out)
	}

	// git connect
	out, _, err = runGitCmd("", nil, "git", "connect")
	if err != nil || !strings.Contains(out, "https://github.com/apps/exorig-dev/installations/new") {
		t.Fatalf("git connect failed: err=%v out=%q", err, out)
	}
	if openedURL != "https://github.com/apps/exorig-dev/installations/new" {
		t.Fatalf("expected OpenBrowser to receive install_url, got %q", openedURL)
	}

	// git repos
	out, _, err = runGitCmd("", nil, "git", "repos")
	if err != nil || !strings.Contains(out, "acme-labs/private-core") || !strings.Contains(out, "private") {
		t.Fatalf("git repos failed: err=%v out=%q", err, out)
	}

	// git repos --json
	out, _, err = runGitCmd("", nil, "--json", "git", "repos")
	if err != nil || !strings.Contains(out, `"full_name": "acme-labs/private-core"`) {
		t.Fatalf("git repos --json failed: err=%v out=%q", err, out)
	}

	// git sync --from-gh — MUST NOT leak plaintext
	out, errOut, err := runGitCmd("", nil, "git", "sync", "--from-gh")
	if err != nil {
		t.Fatalf("git sync --from-gh failed: %v", err)
	}
	if strings.Contains(out, ghSecret) || strings.Contains(errOut, ghSecret) {
		t.Fatalf("SECURITY VIOLATION: plaintext gh token leaked: out=%q err=%q", out, errOut)
	}
	if !strings.Contains(out, "••••7788") {
		t.Fatalf("expected masked last4 ••••7788, got %q", out)
	}

	// git sync --from-env — MUST NOT leak plaintext
	out, errOut, err = runGitCmd("", map[string]string{"GITHUB_TOKEN": envSecret}, "git", "sync", "--from-env", "GITHUB_TOKEN")
	if err != nil {
		t.Fatalf("git sync --from-env failed: %v", err)
	}
	if strings.Contains(out, envSecret) || strings.Contains(errOut, envSecret) {
		t.Fatalf("SECURITY VIOLATION: plaintext env GitHub PAT leaked: out=%q err=%q", out, errOut)
	}
	if !strings.Contains(out, "••••4321") {
		t.Fatalf("expected masked last4 ••••4321, got %q", out)
	}

	// git sync via hidden stdin — MUST NOT leak plaintext
	out, errOut, err = runGitCmd(stdinSecret+"\n", nil, "git", "sync")
	if err != nil {
		t.Fatalf("git sync via stdin failed: %v", err)
	}
	if strings.Contains(out, stdinSecret) || strings.Contains(errOut, stdinSecret) {
		t.Fatalf("SECURITY VIOLATION: plaintext stdin GitHub PAT leaked: out=%q err=%q", out, errOut)
	}
	if !strings.Contains(out, "••••9900") {
		t.Fatalf("expected masked last4 ••••9900, got %q", out)
	}
}

func TestCLIAsyncWorkerSpawnPollingAndSubCentTenantStatus(t *testing.T) {
	pollCalls := 0
	var seenAsync bool
	var seenWorkerID string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			seenAsync, _ = body["async"].(bool)
			seenWorkerID, _ = body["worker_id"].(string)
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":     seenWorkerID,
					"agentProfile": "claude-code",
					"state":        "booting",
					"bootPhase":    "provisioning_machine",
				},
			})
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/api/v1/workers/"):
			pollCalls++
			state := "booting"
			phase := "bootstrapping_workspace"
			if pollCalls >= 2 {
				state = "running"
				phase = "ready"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":       seenWorkerID,
					"agentProfile":   "claude-code",
					"actualProvider": "modal",
					"state":          state,
					"bootPhase":      phase,
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tenant":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tenant": map[string]any{
					"tenant_id":               "tenant-live",
					"name":                    "Live Workspace",
					"budget_usd_monthly":      150,
					"spent_usd":               0.0042,
					"spent_usd_current_month": 0.0042,
					"running_machines":        2,
					"max_concurrent_machines": 4,
					"role":                    "admin",
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "jwt-async-test",
		TokenType:   "Bearer",
		ExpiresAt:   time.Now().UTC().Add(time.Hour),
		TenantID:    "tenant-live",
		Subject:     "usr_1",
		Email:       "dev@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	var out, errOut bytes.Buffer
	err := Execute(context.Background(), []string{
		"--json", "worker", "spawn", "--agent", "claude-code", "--preset", "code-cpu", "--provider", "modal",
	}, Dependencies{
		Out:          &out,
		ErrOut:       &errOut,
		SessionPath:  sessPath,
		HTTPClient:   srv.Client(),
		PollInterval: 5 * time.Millisecond,
		Getenv: func(k string) string {
			if k == "EXORIG_NO_UPDATE_CHECK" {
				return "1"
			}
			return ""
		},
	})
	if err != nil {
		t.Fatalf("async worker spawn failed: %v\nstdout=%s\nstderr=%s", err, out.String(), errOut.String())
	}
	if !seenAsync || seenWorkerID == "" {
		t.Fatalf("expected async=true and idempotent worker_id, got async=%v id=%q", seenAsync, seenWorkerID)
	}
	if pollCalls < 2 {
		t.Fatalf("expected >=2 poll calls until running, got %d", pollCalls)
	}
	// Progress hint MUST go to stderr ONLY so stdout remains valid JSON!
	if !strings.Contains(errOut.String(), "booting") {
		t.Fatalf("expected booting progress hint on stderr, got %q", errOut.String())
	}
	var parsed api.Worker
	if err := json.Unmarshal(out.Bytes(), &parsed); err != nil {
		t.Fatalf("expected pure JSON on stdout, got error %v: %q", err, out.String())
	}
	if parsed.State != "running" || parsed.WorkerID != seenWorkerID {
		t.Fatalf("expected final running worker %q, got %+v", seenWorkerID, parsed)
	}

	// Verify `exorig tenant status` shows non-zero running_machines and sub-cent $0.0042 spend!
	out.Reset()
	errOut.Reset()
	err = Execute(context.Background(), []string{"tenant", "status"}, Dependencies{
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: sessPath,
		HTTPClient:  srv.Client(),
		Getenv: func(k string) string {
			if k == "EXORIG_NO_UPDATE_CHECK" {
				return "1"
			}
			return ""
		},
	})
	if err != nil {
		t.Fatalf("tenant status failed: %v", err)
	}
	if !strings.Contains(out.String(), "$0.0042 / $150.00") || !strings.Contains(out.String(), "2 / 4 workers") {
		t.Fatalf("expected sub-cent $0.0042 and 2 / 4 workers, got:\n%s", out.String())
	}
}

func TestCLIWhoamiAndLoginRefreshAutoRotateWorkOSToken(t *testing.T) {
	now := time.Date(2026, 12, 24, 15, 0, 0, 0, time.UTC)
	tok1 := makeDummyJWT(map[string]any{"sub": "usr_r1", "email": "rot@example.com", "exp": now.Add(10 * time.Minute).Unix()})
	tok2 := makeDummyJWT(map[string]any{"sub": "usr_r1", "email": "rot@example.com", "exp": now.Add(20 * time.Minute).Unix()})
	calls := 0

	workosSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/user_management/authenticate" {
			http.NotFound(w, r)
			return
		}
		calls++
		if calls == 1 {
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": tok1, "refresh_token": "rt_v2"})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": tok2, "refresh_token": "rt_v3"})
	}))
	defer workosSrv.Close()

	cpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/me" {
			_ = json.NewEncoder(w).Encode(api.MeResponse{
				Sub:             "usr_r1",
				Email:           "rot@example.com",
				TenantID:        "tenant-rot",
				Role:            "admin",
				IsAdmin:         true,
				NeedsOnboarding: false,
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer cpSrv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken:  "expired-access",
		RefreshToken: "rt_v1",
		TokenType:    "Bearer",
		ExpiresAt:    now.Add(-3 * time.Minute),
		TenantID:     "tenant-rot",
		Subject:      "usr_r1",
		Email:        "rot@example.com",
		Authority:    "https://demo.authkit.app",
		ClientID:     "client_rot",
		APIBaseURL:   cpSrv.URL,
		AuthProvider: config.AuthProviderWorkOS,
		AuthFlow:     "workos-device-flow",
	}); err != nil {
		t.Fatal(err)
	}

	// 1. `exorig whoami --json` silently refreshes the expired WorkOS session!
	var out, errOut bytes.Buffer
	err := Execute(context.Background(), []string{"--json", "whoami"}, Dependencies{
		Out:              &out,
		ErrOut:           &errOut,
		SessionPath:      sessPath,
		HTTPClient:       workosSrv.Client(),
		WorkOSAPIBaseURL: workosSrv.URL,
		Now:              func() time.Time { return now },
		Getenv: func(k string) string {
			if k == "EXORIG_NO_UPDATE_CHECK" {
				return "1"
			}
			return ""
		},
	})
	if err != nil {
		t.Fatalf("whoami auto-refresh failed: %v", err)
	}
	if !strings.Contains(out.String(), `"expired": false`) || !strings.Contains(out.String(), `"tenant_id": "tenant-rot"`) {
		t.Fatalf("expected non-expired refreshed whoami output, got: %s", out.String())
	}
	saved, err := config.LoadSession(sessPath)
	if err != nil || saved.RefreshToken != "rt_v2" || saved.AccessToken != tok1 {
		t.Fatalf("expected rotated rt_v2 persisted, got err=%v sess=%+v", err, saved)
	}

	// 2. `exorig login --refresh --json` explicitly rotates tokens even when not expired!
	out.Reset()
	errOut.Reset()
	err = Execute(context.Background(), []string{"--json", "login", "--refresh"}, Dependencies{
		Out:              &out,
		ErrOut:           &errOut,
		SessionPath:      sessPath,
		HTTPClient:       workosSrv.Client(),
		WorkOSAPIBaseURL: workosSrv.URL,
		Now:              func() time.Time { return now },
		Getenv: func(k string) string {
			if k == "EXORIG_NO_UPDATE_CHECK" {
				return "1"
			}
			return ""
		},
	})
	if err != nil {
		t.Fatalf("login --refresh failed: %v", err)
	}
	if !strings.Contains(out.String(), `"refreshed": true`) {
		t.Fatalf("expected refreshed: true JSON output, got: %s", out.String())
	}
	saved2, err := config.LoadSession(sessPath)
	if err != nil || saved2.RefreshToken != "rt_v3" || saved2.AccessToken != tok2 {
		t.Fatalf("expected rotated rt_v3 persisted, got err=%v sess=%+v", err, saved2)
	}
}

func TestCLIWorkerStopSnapshotReportingAndLogsFollow(t *testing.T) {
	logPollCount := 0

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-snap-ok/stop":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":          "wrk-snap-ok",
					"state":             "stopped",
					"latestSnapshotSeq": 3,
				},
				"snapshot_saved": true,
				"snapshot_seq":   3,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-snap-fail/stop":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":          "wrk-snap-fail",
					"state":             "stopped",
					"latestSnapshotSeq": 1,
					"lastSnapshotSaved": false,
					"lastSnapshotError": "S3 PUT 503 SlowDown",
				},
				"snapshot_saved": false,
				"snapshot_seq":   1,
				"snapshot_error": "S3 PUT 503 SlowDown",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-log-1/logs":
			logPollCount++
			since := r.URL.Query().Get("since")
			if since == "" || since == "0" {
				_ = json.NewEncoder(w).Encode(api.WorkerLogsResponse{
					WorkerID:    "wrk-log-1",
					State:       "running",
					Running:     true,
					SnapshotSeq: 1,
					NextSince:   2,
					Entries: []api.WorkerLogEntry{
						{Seq: 1, Timestamp: "13:40:00", Source: "hub", Level: "info", Message: "Booting sandbox"},
						{Seq: 2, Timestamp: "13:40:02", Source: "agent", Level: "info", Message: "Running build"},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(api.WorkerLogsResponse{
				WorkerID:    "wrk-log-1",
				State:       "stopped",
				Running:     false,
				SnapshotSeq: 2,
				NextSince:   3,
				Entries: []api.WorkerLogEntry{
					{Seq: 3, Timestamp: "13:40:05", Source: "hub", Level: "info", Message: "Saved snapshot #2 and stopped"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "jwt-w16",
		TokenType:   "Bearer",
		ExpiresAt:   time.Now().UTC().Add(time.Hour),
		TenantID:    "tenant-w16",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	run := func(args ...string) (string, string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			Out:          &out,
			ErrOut:       &errOut,
			SessionPath:  sessPath,
			HTTPClient:   srv.Client(),
			PollInterval: 5 * time.Millisecond,
			Getenv: func(k string) string {
				if k == "EXORIG_NO_UPDATE_CHECK" {
					return "1"
				}
				return ""
			},
		})
		return out.String(), errOut.String(), err
	}

	// 1. Clean stop decodes latestSnapshotSeq=3 (never stuck at 0!)
	out, errOut, err := run("worker", "stop", "wrk-snap-ok")
	if err != nil || !strings.Contains(out, "snapshot_seq=3") {
		t.Fatalf("expected snapshot_seq=3 on clean stop, got err=%v out=%q errOut=%q", err, out, errOut)
	}

	// 2. Failed snapshot prints LOUD warning on stderr AND returns non-zero error (also in --json!)
	out, errOut, err = run("--json", "worker", "stop", "wrk-snap-fail")
	if err == nil {
		t.Fatal("expected non-zero error when pre-stop snapshot fails")
	}
	if !strings.Contains(errOut, "WARNING: snapshot FAILED before stop: S3 PUT 503 SlowDown") {
		t.Fatalf("expected loud warning on stderr, got %q", errOut)
	}
	if !strings.Contains(out, `"snapshot_saved": false`) || !strings.Contains(out, `"snapshot_error": "S3 PUT 503 SlowDown"`) {
		t.Fatalf("expected prominent snapshot_saved/snapshot_error in JSON, got %q", out)
	}

	// 3. `exorig worker logs --follow` polls incrementally until state==stopped
	out, errOut, err = run("worker", "logs", "wrk-log-1", "--follow")
	if err != nil {
		t.Fatalf("worker logs --follow failed: %v stderr=%q", err, errOut)
	}
	if logPollCount < 2 {
		t.Fatalf("expected >=2 incremental log polls, got %d", logPollCount)
	}
	for _, line := range []string{"[13:40:00] [hub] Booting sandbox", "[13:40:02] [agent] Running build", "[13:40:05] [hub] Saved snapshot #2 and stopped"} {
		if !strings.Contains(out, line) {
			t.Fatalf("missing expected log line %q in output:\n%s", line, out)
		}
	}
}

func TestCLIWave17ProjectDefaultImageAsyncResumeDeleteAndArtifacts(t *testing.T) {
	resumePolls := 0
	var uploadedBytes []byte
	var uploadedCT string
	var srvURL string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/projects/prj-1":
			var req api.UpdateProjectRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			img := ""
			if req.DefaultImageID != nil {
				img = *req.DefaultImageID
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"project": api.Project{
					ProjectID:            "prj-1",
					Name:                 "Core Pipeline",
					DefaultMachinePreset: "code-cpu",
					DefaultAgent:         "claude-code",
					DefaultImageID:       img,
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-res-1/resume":
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":  "wrk-res-1",
					"agent":     "claude-code",
					"state":     "booting",
					"bootPhase": "provisioning_machine",
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-res-1":
			resumePolls++
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":          "wrk-res-1",
					"agentProfile":      "claude-code",
					"state":             "running",
					"latestSnapshotSeq": 2,
				},
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/workers/wrk-res-1":
			_ = json.NewEncoder(w).Encode(map[string]any{"destroyed": true, "workerId": "wrk-res-1"})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-res-1/artifacts":
			_ = json.NewEncoder(w).Encode(api.ListArtifactsResponse{
				WorkerID: "wrk-res-1",
				Artifacts: []api.WorkerArtifact{
					{
						Key:         "t/workers/wrk-res-1/artifacts/frame.png",
						Filename:    "frame.png",
						ContentType: "image/png",
						SizeBytes:   4096,
						PreviewURL:  "https://s3.example/frame.png",
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-res-1/artifacts/pull":
			var req api.PullArtifactRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(api.PullArtifactResponse{
				WorkerID:    "wrk-res-1",
				Key:         "t/workers/wrk-res-1/artifacts/capture.png",
				Filename:    "capture.png",
				SizeBytes:   2048,
				ContentType: "image/png",
				PreviewURL:  "https://s3.example/capture.png",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-res-1/artifacts/presign":
			var req api.PresignArtifactRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(api.PresignArtifactResponse{
				WorkerID:         "wrk-res-1",
				Key:              "t/workers/wrk-res-1/artifacts/" + req.Filename,
				Filename:         req.Filename,
				ContentType:      req.ContentType,
				UploadURL:        srvURL + "/presigned-put",
				ExpiresInSeconds: 600,
			})
		case r.Method == http.MethodPut && r.URL.Path == "/presigned-put":
			if r.Header.Get("Authorization") != "" {
				http.Error(w, "presigned PUT must not carry Bearer header", http.StatusBadRequest)
				return
			}
			uploadedCT = r.Header.Get("Content-Type")
			var buf bytes.Buffer
			_, _ = buf.ReadFrom(r.Body)
			uploadedBytes = buf.Bytes()
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "jwt-w17",
		TokenType:   "Bearer",
		ExpiresAt:   time.Now().UTC().Add(time.Hour),
		TenantID:    "tenant-w17",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	run := func(args ...string) (string, string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			Out:          &out,
			ErrOut:       &errOut,
			SessionPath:  sessPath,
			HTTPClient:   srv.Client(),
			PollInterval: 5 * time.Millisecond,
			Getenv: func(k string) string {
				if k == "EXORIG_NO_UPDATE_CHECK" {
					return "1"
				}
				return ""
			},
		})
		return out.String(), errOut.String(), err
	}

	// 1. project update --default-image
	out, _, err := run("project", "update", "prj-1", "--default-image", "123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/custom:latest")
	if err != nil || !strings.Contains(out, "custom:latest") {
		t.Fatalf("project update failed: err=%v out=%q", err, out)
	}

	// 2. async worker resume (202 booting -> poll running)
	out, errOut, err := run("--json", "worker", "resume", "wrk-res-1")
	if err != nil || resumePolls < 1 || !strings.Contains(errOut, "resuming") || !strings.Contains(out, `"state": "running"`) {
		t.Fatalf("async worker resume failed: err=%v polls=%d out=%q errOut=%q", err, resumePolls, out, errOut)
	}

	// 3. worker artifacts & pull-artifact
	out, _, err = run("worker", "artifacts", "wrk-res-1")
	if err != nil || !strings.Contains(out, "frame.png") {
		t.Fatalf("worker artifacts failed: err=%v out=%q", err, out)
	}
	out, _, err = run("worker", "pull-artifact", "wrk-res-1", "--path", "/workspace/out/capture.png", "--name", "capture.png")
	if err != nil || !strings.Contains(out, "https://s3.example/capture.png") {
		t.Fatalf("worker pull-artifact failed: err=%v out=%q", err, out)
	}

	// 4. artifact upload (presign + PUT stream)
	localArtifact := filepath.Join(t.TempDir(), "preview.png")
	if err := os.WriteFile(localArtifact, []byte("PNGDATA123"), 0o600); err != nil {
		t.Fatal(err)
	}
	out, _, err = run("artifact", "upload", localArtifact, "--worker", "wrk-res-1")
	if err != nil || !strings.Contains(out, "preview.png") || string(uploadedBytes) != "PNGDATA123" || !strings.HasPrefix(uploadedCT, "image/png") {
		t.Fatalf("artifact upload failed: err=%v out=%q bytes=%q ct=%q", err, out, string(uploadedBytes), uploadedCT)
	}

	// 5. worker delete
	out, _, err = run("worker", "delete", "wrk-res-1")
	if err != nil || !strings.Contains(out, "Deleted worker wrk-res-1") {
		t.Fatalf("worker delete failed: err=%v out=%q", err, out)
	}
}

func TestCLIWave20DesktopOpenAndDCVOpen(t *testing.T) {
	sessionPath := filepath.Join(t.TempDir(), "session.json")
	var desktopCalls int

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok-w20" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-win-l4/desktop-session" {
			desktopCalls++
			_ = json.NewEncoder(w).Encode(map[string]any{
				"url":        "https://api.exorig.dev/dcv/tkt-live-123/",
				"username":   "Administrator",
				"password":   "S3cur3-Desk!",
				"expires_at": "2026-12-24T23:30:00Z",
				"protocol":   "nice-dcv",
				"machine_id": "i-0123456789abcdef0",
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	if err := config.SaveSession(sessionPath, &config.Session{
		AccessToken: "tok-w20",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-w20",
		Email:       "dev@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	var openedURLs []string
	run := func(args ...string) (string, error) {
		var out, errOut bytes.Buffer
		deps := Dependencies{
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: sessionPath,
			HTTPClient:  srv.Client(),
			OpenBrowser: func(u string) error {
				openedURLs = append(openedURLs, u)
				return nil
			},
			Getenv: func(string) string { return "" },
		}
		err := Execute(context.Background(), args, deps)
		return out.String(), err
	}

	// 1. exorig desktop open <worker-id> -> opens browser & prints URL + username + password + expiry
	out, err := run("desktop", "open", "wrk-win-l4")
	if err != nil {
		t.Fatalf("desktop open failed: %v", err)
	}
	for _, want := range []string{
		"https://api.exorig.dev/dcv/tkt-live-123/",
		"Administrator",
		"S3cur3-Desk!",
		"2026-12-24T23:30:00Z",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("expected %q in desktop open output, got:\n%s", want, out)
		}
	}
	if len(openedURLs) != 1 || openedURLs[0] != "https://api.exorig.dev/dcv/tkt-live-123/" {
		t.Fatalf("expected browser to open live desktop URL once, got %v", openedURLs)
	}

	// 2. exorig dcv open <worker-id> --no-browser -> does NOT open browser
	out, err = run("dcv", "open", "wrk-win-l4", "--no-browser")
	if err != nil || !strings.Contains(out, "https://api.exorig.dev/dcv/tkt-live-123/") {
		t.Fatalf("dcv open --no-browser failed: err=%v out=%q", err, out)
	}
	if len(openedURLs) != 1 {
		t.Fatalf("expected --no-browser not to launch browser, got %v", openedURLs)
	}

	// 3. exorig desktop open <worker-id> --json -> structured JSON, no browser launch
	out, err = run("desktop", "open", "wrk-win-l4", "--json")
	if err != nil {
		t.Fatalf("desktop open --json failed: %v", err)
	}
	var decoded api.DesktopSession
	if err := json.Unmarshal([]byte(out), &decoded); err != nil {
		t.Fatalf("failed to parse JSON output %q: %v", out, err)
	}
	if decoded.URL != "https://api.exorig.dev/dcv/tkt-live-123/" || decoded.Username != "Administrator" || decoded.Password != "S3cur3-Desk!" || decoded.MachineID != "i-0123456789abcdef0" {
		t.Fatalf("unexpected JSON desktop session: %+v", decoded)
	}
	if len(openedURLs) != 1 || desktopCalls != 3 {
		t.Fatalf("expected 3 desktop-session POST calls and 1 browser launch, got calls=%d opens=%d", desktopCalls, len(openedURLs))
	}
}

func TestCLIDesktopGPUPricingDefaultAndStatusApiV1FractionalSeconds(t *testing.T) {
	sessionPath := filepath.Join(t.TempDir(), "session.json")
	var capturedPricings []string
	var statusHits int

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if p, ok := body["pricing"].(string); ok {
				capturedPricings = append(capturedPricings, p)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":             "wrk-desk-pricing",
					"agentProfile":         "claude-code",
					"state":                "running",
					"total_billed_seconds": 1784.999,
					"totalBilledSeconds":   1784.999,
					"machineSpec": map[string]any{
						"os":      body["os"],
						"compute": body["compute"],
						"display": body["display"],
						"pricing": body["pricing"],
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/status":
			statusHits++
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tenant_id": "tenant-w20",
				"budget": map[string]any{
					"tenant_id":               "tenant-w20",
					"billing_period":          "2026-12",
					"budget_usd_monthly":      500.0,
					"spent_usd":               14.50,
					"running_machines":        1,
					"max_concurrent_machines": 4,
				},
				"workers": []map[string]any{
					{
						"workerId":             "wrk-desk-pricing",
						"agentProfile":         "claude-code",
						"state":                "running",
						"total_billed_seconds": 1784.999,
						"totalBilledSeconds":   1784.999,
						"estimatedCostUsd":     0.495,
					},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	if err := config.SaveSession(sessionPath, &config.Session{
		AccessToken: "tok-w20",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-w20",
		Email:       "dev@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	run := func(args ...string) (string, error) {
		var out, errOut bytes.Buffer
		deps := Dependencies{
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: sessionPath,
			HTTPClient:  srv.Client(),
			Getenv:      func(string) string { return "" },
		}
		err := Execute(context.Background(), args, deps)
		return out.String(), err
	}

	// 1. desktop-gpu preset defaults pricing -> on-demand
	if _, err := run("worker", "spawn", "--preset", "desktop-gpu", "--no-wait"); err != nil {
		t.Fatalf("desktop-gpu spawn failed: %v", err)
	}
	// 2. code-cpu (Linux) preset defaults pricing -> spot
	if _, err := run("worker", "spawn", "--preset", "code-cpu", "--no-wait"); err != nil {
		t.Fatalf("code-cpu spawn failed: %v", err)
	}
	// 3. explicit --pricing on-demand on Linux is still honored
	if _, err := run("worker", "spawn", "--preset", "code-cpu", "--pricing", "on-demand", "--no-wait"); err != nil {
		t.Fatalf("code-cpu explicit on-demand spawn failed: %v", err)
	}
	if len(capturedPricings) != 3 || capturedPricings[0] != "on-demand" || capturedPricings[1] != "spot" || capturedPricings[2] != "on-demand" {
		t.Fatalf("unexpected pricing resolution sequence: %v", capturedPricings)
	}

	// 4. exorig status hits /api/v1/status and renders fractional total_billed_seconds cleanly
	out, err := run("status")
	if err != nil {
		t.Fatalf("exorig status failed: %v", err)
	}
	if statusHits != 1 || !strings.Contains(out, "wrk-desk-pricing") || !strings.Contains(out, "$14.50 / $500.00") {
		t.Fatalf("unexpected status output (hits=%d):\n%s", statusHits, out)
	}
}

func TestCLIWave21ModelEffortPromptErrorQueueAndCommittedPush(t *testing.T) {
	sessionPath := filepath.Join(t.TempDir(), "session.json")
	var spawnBody map[string]any
	var resumeBody map[string]any
	var promptBody map[string]any
	var pushBody map[string]any
	var queuedItems []api.QueuedPrompt

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			_ = json.NewDecoder(r.Body).Decode(&spawnBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":              "wrk-w21",
					"agentProfile":          "claude-code",
					"state":                 "running",
					"model":                 spawnBody["model"],
					"effort":                spawnBody["effort"],
					"autoPushBranch":        spawnBody["auto_push_branch"],
					"autoPushCommittedOnly": spawnBody["auto_push_committed_only"],
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"workers": []map[string]any{
					{
						"workerId":     "wrk-w21",
						"agentProfile": "claude-code",
						"state":        "running",
						"model":        "claude-opus-4-7",
						"effort":       "high",
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-w21/resume":
			_ = json.NewDecoder(r.Body).Decode(&resumeBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":     "wrk-w21",
					"agentProfile": "claude-code",
					"state":        "running",
					"model":        resumeBody["model"],
					"effort":       resumeBody["effort"],
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-w21/prompt":
			_ = json.NewDecoder(r.Body).Decode(&promptBody)
			if promptBody["prompt"] == "trigger-error" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"stop_reason": "error",
					"exit_code":   1,
					"output":      "Not logged in · Please run /login",
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"stop_reason": "end_turn",
				"exit_code":   0,
				"output":      "Completed cleanly",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-w21/queue":
			var req api.QueueAddRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			for i, it := range req.Prompts {
				queuedItems = append(queuedItems, api.QueuedPrompt{
					ID:       "q-" + strings.Repeat("x", i+1),
					Prompt:   it.Prompt,
					Model:    it.Model,
					Effort:   it.Effort,
					QueuedAt: "2026-12-24T17:15:00Z",
				})
			}
			_ = json.NewEncoder(w).Encode(api.QueueAddResponse{
				WorkerID: "wrk-w21",
				Queued:   len(req.Prompts),
				Queue:    queuedItems,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-w21/queue":
			_ = json.NewEncoder(w).Encode(api.QueueStatusResponse{
				WorkerID:   "wrk-w21",
				ActiveTurn: false,
				Queue:      queuedItems,
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/workers/wrk-w21/queue":
			cleared := len(queuedItems)
			queuedItems = nil
			_ = json.NewEncoder(w).Encode(api.QueueClearResponse{
				WorkerID: "wrk-w21",
				Cleared:  cleared,
				Queue:    []api.QueuedPrompt{},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-w21/push":
			_ = json.NewDecoder(r.Body).Decode(&pushBody)
			_ = json.NewEncoder(w).Encode(api.PushWorkerResult{
				Status:       "pushed",
				Branch:       "exorig/w21",
				CommitSHA:    "deadbee",
				FilesChanged: 2,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	if err := config.SaveSession(sessionPath, &config.Session{
		AccessToken: "tok-w21",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-w21",
		Email:       "dev@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	run := func(args ...string) (string, error) {
		var out, errOut bytes.Buffer
		deps := Dependencies{
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: sessionPath,
			HTTPClient:  srv.Client(),
			Getenv:      func(string) string { return "" },
		}
		err := Execute(context.Background(), args, deps)
		return out.String(), err
	}

	// 1. worker spawn with --model, --effort, --auto-push-branch, --auto-push-committed-only
	if _, err := run("worker", "spawn", "--agent", "claude-code", "--model", "claude-opus-4-7", "--effort", "high", "--auto-push-branch", "exorig/auto", "--auto-push-committed-only", "--no-wait"); err != nil {
		t.Fatalf("spawn failed: %v", err)
	}
	if spawnBody["model"] != "claude-opus-4-7" || spawnBody["effort"] != "high" || spawnBody["auto_push_branch"] != "exorig/auto" || spawnBody["auto_push_committed_only"] != true {
		t.Fatalf("unexpected spawn body: %+v", spawnBody)
	}

	// 2. worker list renders model + effort
	out, err := run("worker", "list")
	if err != nil || !strings.Contains(out, "claude-opus-4-7 (high)") {
		t.Fatalf("worker list missing model/effort: err=%v out=%q", err, out)
	}

	// 3. worker resume with --model, --effort, --auto-push-branch
	if _, err := run("worker", "resume", "wrk-w21", "--agent", "claude-code", "--model", "claude-sonnet-4-6", "--effort", "max", "--auto-push-branch", "exorig/res", "--no-wait"); err != nil {
		t.Fatalf("resume failed: %v", err)
	}
	if resumeBody["model"] != "claude-sonnet-4-6" || resumeBody["effort"] != "max" || resumeBody["auto_push_branch"] != "exorig/res" {
		t.Fatalf("unexpected resume body: %+v", resumeBody)
	}

	// 4. worker prompt with --model/--effort: error stop_reason MUST print output AND return non-zero error
	out, err = run("worker", "prompt", "wrk-w21", "--prompt", "trigger-error", "--model", "claude-opus-4-7", "--effort", "high")
	if err == nil {
		t.Fatalf("expected non-zero error on stop_reason=error, got nil (out=%q)", out)
	}
	if !strings.Contains(out, "Not logged in") || promptBody["model"] != "claude-opus-4-7" || promptBody["effort"] != "high" {
		t.Fatalf("expected error output printed and model/effort sent, out=%q body=%+v", out, promptBody)
	}

	// 5. worker queue add / list / clear
	out, err = run("worker", "queue", "add", "wrk-w21", "--prompt", "Step 1", "--prompt", "Step 2", "--model", "gpt-5.4", "--effort", "xhigh")
	if err != nil || !strings.Contains(out, "Queued 2 prompt(s)") {
		t.Fatalf("queue add failed: err=%v out=%q", err, out)
	}
	out, err = run("worker", "queue", "list", "wrk-w21")
	if err != nil || !strings.Contains(out, "Step 1") || !strings.Contains(out, "Step 2") || !strings.Contains(out, "gpt-5.4") {
		t.Fatalf("queue list failed: err=%v out=%q", err, out)
	}
	out, err = run("worker", "queue", "clear", "wrk-w21")
	if err != nil || !strings.Contains(out, "Cleared 2 queued prompt(s)") {
		t.Fatalf("queue clear failed: err=%v out=%q", err, out)
	}

	// 6. worker push --committed-only
	if _, err := run("worker", "push", "wrk-w21", "--branch", "exorig/w21", "--committed-only"); err != nil {
		t.Fatalf("worker push --committed-only failed: %v", err)
	}
	if pushBody["committed_only"] != true {
		t.Fatalf("expected committed_only=true in push body, got %+v", pushBody)
	}
}

func TestCLIWave22DesktopPersistentDiskFlags(t *testing.T) {
	sessionPath := filepath.Join(t.TempDir(), "session.json")
	var capturedBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers" {
			_ = json.NewDecoder(r.Body).Decode(&capturedBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":     "wrk-win-disk",
					"agentProfile": "claude-code",
					"state":        "running",
					"machineSpec": map[string]any{
						"os":           "windows",
						"compute":      "gpu-l4",
						"display":      "virtual-gui",
						"pricing":      "on-demand",
						"rootDiskGb":   500,
						"dataDiskGb":   1000,
						"dataDiskType": "st1",
					},
				},
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	if err := config.SaveSession(sessionPath, &config.Session{
		AccessToken: "tok-w22",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-w22",
		Email:       "dev@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	var out, errOut bytes.Buffer
	err := Execute(context.Background(), []string{
		"--json", "worker", "spawn",
		"--preset", "desktop-gpu",
		"--disk-gb", "500",
		"--data-disk-gb", "1000",
		"--data-disk-type", "st1",
		"--no-wait",
	}, Dependencies{
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: sessionPath,
		HTTPClient:  srv.Client(),
		Getenv:      func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("desktop-gpu spawn with disk flags failed: %v", err)
	}
	ms, _ := capturedBody["machineSpec"].(map[string]any)
	if ms["rootDiskGb"] != float64(500) || ms["root_disk_gb"] != float64(500) ||
		ms["dataDiskGb"] != float64(1000) || ms["data_disk_gb"] != float64(1000) ||
		ms["dataDiskType"] != "st1" || ms["data_disk_type"] != "st1" ||
		capturedBody["pricing"] != "on-demand" {
		t.Fatalf("unexpected machineSpec disk payload: %+v (body=%+v)", ms, capturedBody)
	}
	var decoded api.Worker
	if err := json.Unmarshal(out.Bytes(), &decoded); err != nil {
		t.Fatalf("decode worker JSON: %v", err)
	}
	if decoded.Spec.RootDiskGB != 500 || decoded.Spec.DataDiskGB != 1000 || decoded.Spec.DataDiskType != "st1" {
		t.Fatalf("expected worker spec disk fields preserved, got %+v", decoded.Spec)
	}
}

func TestCLIWave24ArtifactUploadDirPullArtifactsAndAutoDir(t *testing.T) {
	sessionPath := filepath.Join(t.TempDir(), "session.json")
	localDir := t.TempDir()

	// Create valid files + skipped files (.hidden, .git/, node_modules/, unmatched .tmp)
	mustWrite := func(rel string, data []byte) {
		t.Helper()
		full := filepath.Join(localDir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mustWrite("preview.png", []byte("png-bytes"))
	mustWrite("turntable.mp4", []byte("mp4-bytes"))
	mustWrite("model.glb", []byte("glb-bytes"))
	mustWrite("qa-report.json", []byte(`{"status":"pass"}`))
	mustWrite("notes.tmp", []byte("skip-me"))
	mustWrite(".hidden.png", []byte("skip-hidden"))
	mustWrite(filepath.Join(".git", "HEAD"), []byte("skip-git"))
	mustWrite(filepath.Join("node_modules", "pkg.json"), []byte("skip-nm"))

	presignedTypes := map[string]string{}
	uploadedFiles := map[string]int{}
	var pullDirBody map[string]any
	var spawnBody map[string]any
	var resumeBody map[string]any

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-w24/artifacts/presign":
			var req api.PresignArtifactRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			presignedTypes[req.Filename] = req.ContentType
			_ = json.NewEncoder(w).Encode(api.PresignArtifactResponse{
				WorkerID:         "wrk-w24",
				Key:              "tenants/t1/workers/wrk-w24/" + req.Filename,
				Filename:         req.Filename,
				ContentType:      req.ContentType,
				UploadURL:        srv.URL + "/upload/" + req.Filename,
				ExpiresInSeconds: 900,
			})
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/upload/"):
			name := strings.TrimPrefix(r.URL.Path, "/upload/")
			body, _ := io.ReadAll(r.Body)
			uploadedFiles[name] = len(body)
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-w24/artifacts/pull-dir":
			_ = json.NewDecoder(r.Body).Decode(&pullDirBody)
			_ = json.NewEncoder(w).Encode(api.PullArtifactsDirResponse{
				WorkerID: "wrk-w24",
				Dir:      "/workspace/out",
				Uploaded: []api.PullArtifactsDirItem{
					{
						Key:         "tenants/t1/workers/wrk-w24/mesh.glb",
						Filename:    "mesh.glb",
						SizeBytes:   2048,
						ContentType: "model/gltf-binary",
						PreviewURL:  "https://s3.example/mesh.glb",
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			_ = json.NewDecoder(r.Body).Decode(&spawnBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":                "wrk-w24",
					"agentProfile":            "claude-code",
					"state":                   "running",
					"autoCollectArtifactsDir": spawnBody["auto_collect_artifacts_dir"],
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-w24/resume":
			_ = json.NewDecoder(r.Body).Decode(&resumeBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":                "wrk-w24",
					"agentProfile":            "claude-code",
					"state":                   "running",
					"autoCollectArtifactsDir": resumeBody["auto_collect_artifacts_dir"],
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	if err := config.SaveSession(sessionPath, &config.Session{
		AccessToken: "tok-w24",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-w24",
		Email:       "dev@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	run := func(args ...string) (string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: sessionPath,
			HTTPClient:  srv.Client(),
			Getenv:      func(string) string { return "" },
		})
		return out.String(), err
	}

	// 1. artifact upload-dir filters extensions, skips .git/node_modules/.hidden, and detects rich MIME types
	uploadOut, err := run("artifact", "upload-dir", localDir, "--worker", "wrk-w24", "--ext", ".png,.mp4,.glb,.json", "--json")
	if err != nil {
		t.Fatalf("artifact upload-dir failed: %v", err)
	}
	if len(uploadedFiles) != 4 {
		t.Fatalf("expected 4 uploaded files, got %v (out=%s)", uploadedFiles, uploadOut)
	}
	if presignedTypes["model.glb"] != "model/gltf-binary" || presignedTypes["turntable.mp4"] != "video/mp4" || presignedTypes["preview.png"] != "image/png" || presignedTypes["qa-report.json"] != "application/json" {
		t.Fatalf("unexpected MIME types: %+v", presignedTypes)
	}

	// 2. worker pull-artifacts hits POST /api/v1/workers/{id}/artifacts/pull-dir
	pullOut, err := run("worker", "pull-artifacts", "wrk-w24", "--dir", "/workspace/out", "--ext", ".glb,.png", "--max-files", "25", "--json")
	if err != nil {
		t.Fatalf("worker pull-artifacts failed: %v", err)
	}
	if pullDirBody["dir"] != "/workspace/out" || pullDirBody["max_files"] != float64(25) || !strings.Contains(pullOut, "mesh.glb") {
		t.Fatalf("unexpected pull-artifacts result: body=%+v out=%s", pullDirBody, pullOut)
	}

	// 3. --auto-artifacts-dir on worker spawn & resume
	spawnOut, err := run("worker", "spawn", "--preset", "gpu-render", "--auto-artifacts-dir", "/workspace/qa-out", "--no-wait", "--json")
	if err != nil {
		t.Fatalf("worker spawn --auto-artifacts-dir failed: %v", err)
	}
	if spawnBody["auto_collect_artifacts_dir"] != "/workspace/qa-out" || spawnBody["autoCollectArtifactsDir"] != "/workspace/qa-out" || !strings.Contains(spawnOut, "/workspace/qa-out") {
		t.Fatalf("unexpected spawn auto_collect_artifacts_dir: body=%+v out=%s", spawnBody, spawnOut)
	}

	if _, err := run("worker", "resume", "wrk-w24", "--auto-artifacts-dir", "/workspace/qa-out-2", "--no-wait", "--json"); err != nil {
		t.Fatalf("worker resume --auto-artifacts-dir failed: %v", err)
	}
	if resumeBody["auto_collect_artifacts_dir"] != "/workspace/qa-out-2" || resumeBody["autoCollectArtifactsDir"] != "/workspace/qa-out-2" {
		t.Fatalf("unexpected resume auto_collect_artifacts_dir: body=%+v", resumeBody)
	}
}

func TestCLIWave26StatusFlatPayloadSyncAutoPushIntervalAndUnreachable(t *testing.T) {
	sessionPath := filepath.Join(t.TempDir(), "session.json")
	var spawnBody map[string]any
	var resumeBody map[string]any
	var syncBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/status":
			// Exact flat payload shape returned by live Hub GET /api/v1/status (Bug B regression)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tenant_id":               "tenant-live",
				"billing_period":          "2026-12",
				"budget_usd_monthly":      500.0,
				"spent_usd":               18.42,
				"running_machines":        3,
				"max_concurrent_machines": 100,
				"hard_stop_triggered":     false,
				"tenant": map[string]any{
					"tenant_id":               "tenant-live",
					"budget_usd_monthly":      500.0,
					"spent_usd_current_month": 18.42,
					"max_concurrent_machines": 100,
					"active_workers":          3,
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"workers": []map[string]any{
					{
						"workerId":       "wrk-aws-1",
						"name":           "aws-linux-01",
						"agentProfile":   "claude-code",
						"actualProvider": "aws-ec2",
						"instanceType":   "c7i.2xlarge",
						"hourlyRateUsd":  0.357,
						"state":          "running",
						"machineSpec":    map[string]any{"os": "linux", "compute": "cpu-large", "display": "headless", "pricing": "on-demand"},
					},
					{
						"workerId":       "wrk-dead-1",
						"name":           "modal-lost-01",
						"agentProfile":   "codex",
						"actualProvider": "modal",
						"hourlyRateUsd":  0.85,
						"state":          "unreachable",
						"errorMessage":   "healthz failed 3 consecutive probes",
						"machineSpec":    map[string]any{"os": "linux", "compute": "cpu-small", "display": "headless", "pricing": "spot"},
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-dead-1":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":                "wrk-dead-1",
					"name":                    "modal-lost-01",
					"agentProfile":            "codex",
					"actualProvider":          "modal",
					"hourlyRateUsd":           0.85,
					"state":                   "unreachable",
					"autoPushBranch":          "exorig/work",
					"autoPushIntervalMinutes": 15,
					"errorMessage":            "healthz failed 3 consecutive probes",
					"machineSpec":             map[string]any{"os": "linux", "compute": "cpu-small", "display": "headless", "pricing": "spot"},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-aws-1/sync":
			_ = json.NewDecoder(r.Body).Decode(&syncBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id": "wrk-aws-1",
				"status":    "synced",
				"repos": []map[string]any{
					{"alias": "core", "branch": "main", "head_sha": "abc1234", "status": "fetched"},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			_ = json.NewDecoder(r.Body).Decode(&spawnBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":                "wrk-w26",
					"agentProfile":            "claude-code",
					"state":                   "running",
					"autoPushBranch":          spawnBody["auto_push_branch"],
					"autoPushIntervalMinutes": spawnBody["auto_push_interval_minutes"],
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-w26/resume":
			_ = json.NewDecoder(r.Body).Decode(&resumeBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":                "wrk-w26",
					"agentProfile":            "claude-code",
					"state":                   "running",
					"autoPushIntervalMinutes": resumeBody["auto_push_interval_minutes"],
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	if err := config.SaveSession(sessionPath, &config.Session{
		AccessToken: "tok-w26",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-live",
		Email:       "dev@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	run := func(args ...string) (string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: sessionPath,
			HTTPClient:  srv.Client(),
			Getenv:      func(string) string { return "" },
		})
		return out.String(), err
	}

	// 1. Bug B regression: exorig status decodes flat /api/v1/status budget + fetches workers cleanly
	statusOut, err := run("status")
	if err != nil {
		t.Fatalf("exorig status failed: %v", err)
	}
	for _, want := range []string{"$18.42 / $500.00", "3 / 100 running", "aws-ec2", "$0.36/h", "unreachable (billing stopped)", "$0.00/h"} {
		if !strings.Contains(statusOut, want) {
			t.Fatalf("expected %q in status output, got:\n%s", want, statusOut)
		}
	}

	// 2. exorig worker inspect renders unreachable state, provider, and auto-push interval
	inspectOut, err := run("worker", "inspect", "wrk-dead-1")
	if err != nil {
		t.Fatalf("exorig worker inspect failed: %v", err)
	}
	if !strings.Contains(inspectOut, "unreachable (billing stopped)") || !strings.Contains(inspectOut, "interval=15m") || !strings.Contains(inspectOut, "$0.00/h") {
		t.Fatalf("unexpected worker inspect output:\n%s", inspectOut)
	}

	// 3. exorig worker sync
	syncOut, err := run("worker", "sync", "wrk-aws-1", "--repo", "core")
	if err != nil {
		t.Fatalf("exorig worker sync failed: %v", err)
	}
	if syncBody["alias"] != "core" || syncBody["repo"] != "core" || !strings.Contains(syncOut, "core (main): fetched abc1234") {
		t.Fatalf("unexpected worker sync result: body=%+v out=%s", syncBody, syncOut)
	}

	// 4. --auto-push-interval on spawn (15) and resume (0 = explicit disable)
	if _, err := run("worker", "spawn", "--preset", "code-cpu", "--auto-push-branch", "exorig/work", "--auto-push-interval", "15", "--no-wait", "--json"); err != nil {
		t.Fatalf("worker spawn --auto-push-interval failed: %v", err)
	}
	if spawnBody["auto_push_interval_minutes"] != float64(15) || spawnBody["autoPushIntervalMinutes"] != float64(15) {
		t.Fatalf("unexpected spawn auto_push_interval_minutes: %+v", spawnBody)
	}

	if _, err := run("worker", "resume", "wrk-w26", "--auto-push-interval", "0", "--no-wait", "--json"); err != nil {
		t.Fatalf("worker resume --auto-push-interval 0 failed: %v", err)
	}
	if resumeBody["auto_push_interval_minutes"] != float64(0) || resumeBody["autoPushIntervalMinutes"] != float64(0) {
		t.Fatalf("expected explicit 0 auto_push_interval_minutes on resume, got: %+v", resumeBody)
	}
}

func TestCLIWave27InterruptSteerWaitWatchReadableLogsActiveQueueAndSyncModes(t *testing.T) {
	sessionPath := filepath.Join(t.TempDir(), "session.json")
	var steerBody map[string]any
	var syncBody map[string]any
	waitCalls := 0

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-w27/interrupt":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id":   "wrk-w27",
				"interrupted": true,
				"active_turn": false,
				"queue_depth": 1,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-w27/steer":
			_ = json.NewDecoder(r.Body).Decode(&steerBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id":   "wrk-w27",
				"steered":     true,
				"interrupted": true,
				"stop_reason": "end_turn",
				"output":      "Pivoted cleanly to unit tests",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-w27/wait":
			waitCalls++
			if waitCalls == 1 {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"worker_id":   "wrk-w27",
					"state":       "running",
					"active_turn": true,
					"queue_depth": 1,
					"timed_out":   true,
					"elapsed_ms":  45000,
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id":           "wrk-w27",
				"state":               "running",
				"active_turn":         false,
				"queue_depth":         0,
				"timed_out":           false,
				"last_turn_status":    "completed",
				"last_result_summary": "All tests green",
				"last_pushed_branch":  "exorig/w27",
				"last_pr_url":         "https://github.com/org/repo/pull/42",
				"elapsed_ms":          52100,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/events":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = w.Write([]byte(": ping\n\n"))
			_, _ = w.Write([]byte("event: turn_completed\ndata: {\"type\":\"turn_completed\",\"worker_id\":\"wrk-w27\",\"timestamp\":\"2026-12-27T13:55:00Z\",\"summary\":\"Finished task\"}\n\n"))
			_, _ = w.Write([]byte("event: turn_completed\ndata: {\"type\":\"turn_completed\",\"worker_id\":\"wrk-other\",\"timestamp\":\"2026-12-27T13:55:01Z\",\"summary\":\"Ignored\"}\n\n"))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-w27/queue":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id":   "wrk-w27",
				"active_turn": true,
				"active_prompt": map[string]any{
					"prompt":      "Implement live steering",
					"preview":     "Implement live steering",
					"started_at":  "2026-12-27T13:50:00Z",
					"elapsed_sec": 125,
				},
				"pending": []map[string]any{
					{"id": "q-1", "prompt": "Run full test suite", "model": "claude-opus-4-7", "effort": "high"},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-w27/logs":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id":  "wrk-w27",
				"state":      "running",
				"running":    true,
				"next_since": 3,
				"entries": []map[string]any{
					{"seq": 1, "timestamp": "2026-12-27T13:51:00Z", "source": "agent", "level": "info", "message": `{"type":"rate_limit_event","rate_limit_info":{"status":"allowed"}}`},
					{"seq": 2, "timestamp": "2026-12-27T13:51:02Z", "source": "agent", "level": "info", "message": `{"type":"assistant","message":{"content":[{"type":"text","text":"Checking failing test"},{"type":"tool_use","name":"Bash"}]}}`},
					{"seq": 3, "timestamp": "2026-12-27T13:51:05Z", "source": "agent", "level": "info", "message": `{"type":"result","subtype":"success","result":"Fixed and verified"}`},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-w27/sync":
			_ = json.NewDecoder(r.Body).Decode(&syncBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":          true,
				"worker_id":   "wrk-w27",
				"repo_alias":  "core",
				"branch":      "exorig/w27",
				"fetched_ref": "main",
				"head_before": "1111111aaaa",
				"head_after":  "2222222bbbb",
				"mode":        syncBody["mode"],
				"merged":      true,
				"conflict":    false,
				"message":     "Merged origin/main cleanly",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	if err := config.SaveSession(sessionPath, &config.Session{
		AccessToken: "tok-w27",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-w27",
		Email:       "dev@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	run := func(args ...string) (string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: sessionPath,
			HTTPClient:  srv.Client(),
			Getenv:      func(string) string { return "" },
		})
		return out.String(), err
	}

	// 1. interrupt
	intOut, err := run("worker", "interrupt", "wrk-w27")
	if err != nil || !strings.Contains(intOut, "Interrupted active turn on worker wrk-w27") {
		t.Fatalf("worker interrupt failed: err=%v out=%s", err, intOut)
	}

	// 2. steer
	steerOut, err := run("worker", "steer", "wrk-w27", "Switch to unit tests", "--model", "claude-opus-4-7", "--effort", "high")
	if err != nil || steerBody["prompt"] != "Switch to unit tests" || !strings.Contains(steerOut, "Pivoted cleanly to unit tests") {
		t.Fatalf("worker steer failed: err=%v body=%+v out=%s", err, steerBody, steerOut)
	}

	// 3. wait (loops seamlessly across chunked timed_out=true -> completed)
	waitOut, err := run("worker", "wait", "wrk-w27", "--all", "--timeout", "2m")
	if err != nil || waitCalls != 2 || !strings.Contains(waitOut, "All tests green") || !strings.Contains(waitOut, "pull/42") {
		t.Fatalf("worker wait failed: err=%v calls=%d out=%s", err, waitCalls, waitOut)
	}

	// 4. watch SSE (filters to wrk-w27)
	watchOut, err := run("worker", "watch", "--worker", "wrk-w27")
	if err != nil || !strings.Contains(watchOut, "turn_completed: Finished task") || strings.Contains(watchOut, "Ignored") {
		t.Fatalf("worker watch failed: err=%v out=%s", err, watchOut)
	}

	// 5. queue list renders ACTIVE prompt above PENDING queue
	qOut, err := run("worker", "queue", "list", "wrk-w27")
	if err != nil || !strings.Contains(qOut, "ACTIVE (running, 2m05s): Implement live steering") || !strings.Contains(qOut, "PENDING (1):") {
		t.Fatalf("worker queue list failed: err=%v out=%s", err, qOut)
	}

	// 6. logs --readable formats JSONL stream cleanly and filters allowed rate_limit_event
	logOut, err := run("worker", "logs", "wrk-w27", "--readable")
	if err != nil || strings.Contains(logOut, "rate_limit_event") || !strings.Contains(logOut, "assistant: Checking failing test | tool:Bash") || !strings.Contains(logOut, "result(success): Fixed and verified") {
		t.Fatalf("worker logs --readable failed: err=%v out=%s", err, logOut)
	}

	// 7. sync --merge --ref main
	syncOut, err := run("worker", "sync", "wrk-w27", "--repo", "core", "--merge", "--ref", "main")
	if err != nil || syncBody["mode"] != "merge" || syncBody["ref"] != "main" || !strings.Contains(syncOut, "1111111->2222222") {
		t.Fatalf("worker sync --merge failed: err=%v body=%+v out=%s", err, syncBody, syncOut)
	}
}
