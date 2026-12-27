package mcp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/exorig/cli/internal/api"
	"github.com/exorig/cli/internal/auth"
	"github.com/exorig/cli/internal/config"
)

const ProtocolVersion = "2024-11-05"

// Options configures the ExoRig stdio MCP server.
type Options struct {
	ServerVersion    string
	SessionPath      string
	HTTPClient       *http.Client
	Now              func() time.Time
	Getenv           func(string) string
	HomeDir          func() (string, error)
	WorkOSAPIBaseURL string
	PollInterval     time.Duration
	WaitTimeout      time.Duration
}

// Server serves Model Context Protocol (MCP) JSON-RPC 2.0 over newline-delimited stdio.
type Server struct {
	opts Options
	mu   sync.Mutex
}

// NewServer constructs an ExoRig MCP server.
func NewServer(opts Options) *Server {
	if opts.ServerVersion == "" {
		opts.ServerVersion = "0.2.0"
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.Getenv == nil {
		opts.Getenv = os.Getenv
	}
	if opts.HomeDir == nil {
		opts.HomeDir = os.UserHomeDir
	}
	return &Server{opts: opts}
}

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type toolDefinition struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

type callToolParams struct {
	Name      string         `json:"name"`
	Arguments map[string]any `json:"arguments,omitempty"`
}

type toolContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type callToolResult struct {
	Content []toolContent `json:"content"`
	IsError bool          `json:"isError,omitempty"`
}

// Serve runs the stdio JSON-RPC 2.0 loop until EOF or context cancellation.
func (s *Server) Serve(ctx context.Context, in io.Reader, out io.Writer) error {
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)

	for scanner.Scan() {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}

		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}

		var req rpcRequest
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			_ = s.writeResponse(out, rpcResponse{
				JSONRPC: "2.0",
				ID:      json.RawMessage("null"),
				Error:   &rpcError{Code: -32700, Message: "parse error"},
			})
			continue
		}

		// JSON-RPC notifications have no id and must not receive a response.
		isNotification := len(req.ID) == 0 || string(req.ID) == "null"
		resp, shouldRespond := s.handleRequest(ctx, &req)
		if isNotification || !shouldRespond {
			continue
		}
		if err := s.writeResponse(out, resp); err != nil {
			return err
		}
	}

	if err := scanner.Err(); err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	return nil
}

func (s *Server) writeResponse(out io.Writer, resp rpcResponse) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	data, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	_, err = out.Write(data)
	return err
}

func (s *Server) handleRequest(ctx context.Context, req *rpcRequest) (rpcResponse, bool) {
	switch req.Method {
	case "initialize":
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"protocolVersion": ProtocolVersion,
				"capabilities": map[string]any{
					"tools": map[string]any{},
				},
				"serverInfo": map[string]any{
					"name":    "exorig",
					"version": s.opts.ServerVersion,
				},
			},
		}, true

	case "notifications/initialized":
		return rpcResponse{}, false

	case "ping":
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  map[string]any{},
		}, true

	case "tools/list":
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"tools": s.listTools(),
			},
		}, true

	case "tools/call":
		var params callToolParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return rpcResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error:   &rpcError{Code: -32602, Message: "invalid tools/call params"},
			}, true
		}
		result := s.callTool(ctx, params.Name, params.Arguments)
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  result,
		}, true

	default:
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Error:   &rpcError{Code: -32601, Message: fmt.Sprintf("method %q not found", req.Method)},
		}, true
	}
}

func (s *Server) listTools() []toolDefinition {
	return []toolDefinition{
		{
			Name:        "exorig_status",
			Description: "Inspect current ExoRig identity, workspace onboarding state, budget usage, projects, and active workers.",
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
		},
		{
			Name:        "exorig_bootstrap_workspace",
			Description: "Create the initial ExoRig workspace (bootstrap administrator only when needs_onboarding is true).",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"workspace_name":          map[string]any{"type": "string"},
					"budget_usd_monthly":      map[string]any{"type": "number"},
					"max_concurrent_machines": map[string]any{"type": "integer"},
				},
			},
		},
		{
			Name:        "exorig_redeem_invite",
			Description: "Redeem an ExoRig invite code to provision or join a workspace.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"code"},
				"properties": map[string]any{
					"code":        map[string]any{"type": "string"},
					"tenant_name": map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_list_credentials",
			Description: "List saved AI accounts and API keys for the current workspace (returns masked metadata only, never plaintext secrets).",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"provider": map[string]any{"type": "string", "enum": []string{"anthropic", "openai", "google", "claude", "codex", "antigravity"}},
				},
			},
		},
		{
			Name:        "exorig_sync_credential",
			Description: "Securely read local subscription credentials (~/.codex/auth.json, ~/.gemini/oauth_creds.json, CLAUDE_CODE_OAUTH_TOKEN, or from_file) and upload directly to the workspace vault without ever returning plaintext secrets.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"provider", "label"},
				"properties": map[string]any{
					"provider":   map[string]any{"type": "string", "enum": []string{"claude", "codex", "antigravity", "anthropic", "openai", "google"}},
					"label":      map[string]any{"type": "string"},
					"from_file":  map[string]any{"type": "string"},
					"is_default": map[string]any{"type": "boolean"},
				},
			},
		},
		{
			Name:        "exorig_list_projects",
			Description: "List all projects and their mounted Git repositories in the current workspace.",
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
		},
		{
			Name:        "exorig_github_status",
			Description: "Check GitHub App connection status, installed accounts, install URL, and masked PAT fallback status for the current workspace.",
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
		},
		{
			Name:        "exorig_list_github_repos",
			Description: "List private and public GitHub repositories authorized for the current workspace via GitHub App or PAT fallback.",
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
		},
		{
			Name:        "exorig_create_project",
			Description: "Create a new ExoRig project with a default machine preset and coding agent.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"name"},
				"properties": map[string]any{
					"name":                   map[string]any{"type": "string"},
					"description":            map[string]any{"type": "string"},
					"default_machine_preset": map[string]any{"type": "string", "enum": []string{"code-cpu", "gpu-render", "desktop-gpu"}},
					"default_agent":          map[string]any{"type": "string", "enum": []string{"claude-code", "codex", "antigravity"}},
				},
			},
		},
		{
			Name:        "exorig_add_project_repo",
			Description: "Attach an external Git repository to a project at a workspace mount path.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"project_id", "alias", "git_url", "mount_path"},
				"properties": map[string]any{
					"project_id":        map[string]any{"type": "string"},
					"alias":             map[string]any{"type": "string"},
					"git_url":           map[string]any{"type": "string"},
					"mount_path":        map[string]any{"type": "string"},
					"default_branch":    map[string]any{"type": "string"},
					"large_file_policy": map[string]any{"type": "string", "enum": []string{"inline", "git-lfs", "manifest-pointer"}},
				},
			},
		},
		{
			Name:        "exorig_list_workers",
			Description: "List cloud workers in the workspace (optionally filtered by project_id).",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"project_id": map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_spawn_worker",
			Description: "Provision a cloud agent worker using a preset or explicit machine spec, compute provider, optional custom environment image_id, and account credential.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"project_id":    map[string]any{"type": "string"},
					"name":          map[string]any{"type": "string"},
					"agent":         map[string]any{"type": "string", "enum": []string{"claude-code", "codex", "antigravity"}},
					"preset":        map[string]any{"type": "string", "enum": []string{"code-cpu", "gpu-render", "desktop-gpu"}},
					"os":            map[string]any{"type": "string", "enum": []string{"linux", "windows"}},
					"compute":       map[string]any{"type": "string", "enum": []string{"cpu-small", "cpu-large", "gpu-l4", "gpu-a10g"}},
					"display":       map[string]any{"type": "string", "enum": []string{"headless", "virtual-gui"}},
					"pricing":       map[string]any{"type": "string", "enum": []string{"on-demand", "spot"}, "description": "Pricing mode (default on-demand)"},
					"provider":      map[string]any{"type": "string", "enum": []string{"auto", "aws-ec2", "modal"}},
					"credential_id": map[string]any{"type": "string"},
					"image_id":      map[string]any{"type": "string", "description": "Optional custom environment container/AMI image reference"},
					"vcpu":                     map[string]any{"type": "integer", "description": "Optional CPU core count (e.g. 4, 8, or 16)"},
					"memory_gb":                map[string]any{"type": "integer", "description": "Optional RAM allocation in GiB (1..64)"},
					"root_disk_gb":             map[string]any{"type": "integer", "description": "Optional persistent root C: SSD size in GiB (150..2000, default 150 for Windows Desktop GPU)"},
					"data_disk_gb":             map[string]any{"type": "integer", "description": "Optional persistent D: data disk size in GiB (0 or 125..4096)"},
					"data_disk_type":           map[string]any{"type": "string", "enum": []string{"st1", "sc1", "gp3"}, "description": "EBS volume type for D: data disk (default st1)"},
					"objective":                map[string]any{"type": "string", "description": "Optional initial task prompt for the worker"},
					"model":                    map[string]any{"type": "string", "description": "Optional model override for the agent"},
					"effort":                   map[string]any{"type": "string", "enum": []string{"low", "medium", "high", "max", "xhigh"}},
					"auto_push_branch":           map[string]any{"type": "string", "description": "Optional Git branch to auto-push after each completed turn"},
					"auto_push_committed_only":   map[string]any{"type": "boolean", "description": "When auto-pushing, push only committed changes"},
					"auto_push_interval_minutes": map[string]any{"type": "integer", "description": "Optional periodic auto-push interval in minutes (default 15, 0 to disable)"},
					"auto_collect_artifacts_dir": map[string]any{"type": "string", "description": "Optional container directory to automatically collect artifacts from after each completed turn"},
					"wait":                       map[string]any{"type": "boolean", "description": "Wait for async booting worker to reach running state (default true, bounded to 180s)"},
				},
			},
		},
		{
			Name:        "exorig_prompt_worker",
			Description: "Send a follow-up prompt instruction to a running cloud worker and return its execution result.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"worker_id", "prompt"},
				"properties": map[string]any{
					"worker_id": map[string]any{"type": "string"},
					"prompt":    map[string]any{"type": "string"},
					"model":     map[string]any{"type": "string", "description": "Optional per-prompt model override"},
					"effort":    map[string]any{"type": "string", "enum": []string{"low", "medium", "high", "max", "xhigh"}},
				},
			},
		},
		{
			Name:        "exorig_worker_interrupt",
			Description: "Interrupt a running agent turn cleanly while preserving session conversation context.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"worker_id"},
				"properties": map[string]any{
					"worker_id": map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_worker_steer",
			Description: "Interrupt an active turn (if running) and immediately steer the worker onto a new instruction while preserving session history.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"worker_id", "prompt"},
				"properties": map[string]any{
					"worker_id": map[string]any{"type": "string"},
					"prompt":    map[string]any{"type": "string"},
					"model":     map[string]any{"type": "string"},
					"effort":    map[string]any{"type": "string", "enum": []string{"low", "medium", "high", "max", "xhigh"}},
				},
			},
		},
		{
			Name:        "exorig_worker_wait",
			Description: "Block until a worker's active turn (or full prompt queue when include_queue=true) finishes, fails, or times out.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"worker_id"},
				"properties": map[string]any{
					"worker_id":     map[string]any{"type": "string"},
					"timeout_sec":   map[string]any{"type": "integer", "description": "Total seconds to wait (default 45, max 300; chunked internally at <=45s)"},
					"include_queue": map[string]any{"type": "boolean", "description": "Wait until all queued prompts finish as well"},
				},
			},
		},
		{
			Name:        "exorig_queue_prompts",
			Description: "Enqueue one or more prompts into a worker's server-side prompt queue for sequential autonomous execution.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"worker_id", "prompts"},
				"properties": map[string]any{
					"worker_id": map[string]any{"type": "string"},
					"prompts": map[string]any{
						"type":        "array",
						"items":       map[string]any{"type": "string"},
						"description": "Ordered list of prompt instructions to enqueue",
					},
					"model":  map[string]any{"type": "string", "description": "Optional model override applied to queued prompts"},
					"effort": map[string]any{"type": "string", "enum": []string{"low", "medium", "high", "max", "xhigh"}},
				},
			},
		},
		{
			Name:        "exorig_push_worker",
			Description: "Commit and push a worker's workspace changes to a Git branch and optionally open a GitHub Pull Request.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"worker_id"},
				"properties": map[string]any{
					"worker_id":      map[string]any{"type": "string"},
					"alias":          map[string]any{"type": "string"},
					"branch":         map[string]any{"type": "string"},
					"commit_message": map[string]any{"type": "string"},
					"create_pr":      map[string]any{"type": "boolean"},
					"committed_only": map[string]any{"type": "boolean", "description": "Push only already-committed changes without staging/committing dirty files"},
					"pr_title":       map[string]any{"type": "string"},
					"pr_body":        map[string]any{"type": "string"},
					"base_branch":    map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_worker_sync",
			Description: "Fetch (and optionally merge or rebase) latest origin refs inside a running worker's mounted Git repository without storing credentials on disk.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"worker_id"},
				"properties": map[string]any{
					"worker_id": map[string]any{"type": "string"},
					"repo":      map[string]any{"type": "string", "description": "Optional repository alias in a multi-repo workspace"},
					"alias":     map[string]any{"type": "string", "description": "Alias for repo"},
					"mode":      map[string]any{"type": "string", "enum": []string{"fetch", "merge", "rebase"}, "description": "Sync mode (default fetch)"},
					"ref":       map[string]any{"type": "string", "description": "Optional target branch/ref (default repo default branch)"},
				},
			},
		},
		{
			Name:        "exorig_worker_logs",
			Description: "Fetch live or recent worker logs (boot phases, agent output, snapshot & push events) with incremental since cursor.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"worker_id"},
				"properties": map[string]any{
					"worker_id": map[string]any{"type": "string"},
					"since":     map[string]any{"type": "integer", "description": "Return log entries with seq > since"},
					"tail":      map[string]any{"type": "integer", "description": "Maximum recent log entries when since is 0 (default 200)"},
				},
			},
		},
		{
			Name:        "exorig_stop_worker",
			Description: "Snapshot a worker's state and stop its underlying cloud machine.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"worker_id"},
				"properties": map[string]any{
					"worker_id": map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_resume_worker",
			Description: "Resume a stopped worker from its latest S3 snapshot asynchronously and poll until running.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"worker_id"},
				"properties": map[string]any{
					"worker_id":                map[string]any{"type": "string"},
					"agent":                    map[string]any{"type": "string", "enum": []string{"claude-code", "codex", "antigravity"}},
					"model":                    map[string]any{"type": "string"},
					"effort":                   map[string]any{"type": "string", "enum": []string{"low", "medium", "high", "max", "xhigh"}},
					"auto_push_branch":           map[string]any{"type": "string"},
					"auto_push_committed_only":   map[string]any{"type": "boolean"},
					"auto_push_interval_minutes": map[string]any{"type": "integer"},
					"auto_collect_artifacts_dir": map[string]any{"type": "string"},
					"wait":                       map[string]any{"type": "boolean", "description": "Wait for async booting worker to reach running state (default true, bounded to 180s)"},
				},
			},
		},
		{
			Name:        "exorig_delete_worker",
			Description: "Permanently delete a stopped worker record from the workspace.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"worker_id"},
				"properties": map[string]any{
					"worker_id": map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_list_artifacts",
			Description: "List S3 artifacts with preview URLs stored for a worker.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"worker_id"},
				"properties": map[string]any{
					"worker_id": map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_pull_artifact",
			Description: "Pull a file from a running worker's /workspace or /scratch into S3 artifacts and return its preview URL.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"worker_id", "path"},
				"properties": map[string]any{
					"worker_id": map[string]any{"type": "string"},
					"path":      map[string]any{"type": "string"},
					"filename":  map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_pull_artifacts_dir",
			Description: "Pull all matching files from a directory inside a running worker's /workspace or /scratch into S3 artifacts and return their preview URLs.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"worker_id", "dir"},
				"properties": map[string]any{
					"worker_id": map[string]any{"type": "string"},
					"dir":       map[string]any{"type": "string", "description": "Directory path inside /workspace or /scratch"},
					"extensions": map[string]any{
						"type":        "array",
						"items":       map[string]any{"type": "string"},
						"description": "Optional list of file extensions to include (e.g. [\".png\", \".mp4\", \".glb\", \".json\"])",
					},
					"max_files": map[string]any{"type": "integer", "description": "Optional maximum number of files to pull (default 50, max 100)"},
				},
			},
		},
		{
			Name:        "exorig_list_checkpoints",
			Description: "List saved semantic checkpoints (optionally filtered by project_id).",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"project_id": map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_export_checkpoint",
			Description: "Export a verified checkpoint to a dedicated non-force Git PR branch (exorig/cp-*).",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"checkpoint_id"},
				"properties": map[string]any{
					"checkpoint_id":  map[string]any{"type": "string"},
					"policy":         map[string]any{"type": "string", "enum": []string{"inline", "git-lfs", "manifest-pointer"}},
					"target_git_url": map[string]any{"type": "string"},
				},
			},
		},
	}
}

func (s *Server) loadClient(ctx context.Context) (*api.Client, *config.Session, error) {
	workosURL := strings.TrimSpace(s.opts.WorkOSAPIBaseURL)
	if workosURL == "" {
		workosURL = strings.TrimSpace(s.opts.Getenv("EXORIG_WORKOS_API_URL"))
	}
	sess, err := auth.EnsureValidSession(ctx, s.opts.SessionPath, s.opts.HTTPClient, s.opts.Now(), workosURL)
	if err != nil {
		return nil, nil, err
	}
	token := sess.IDToken
	if sess.AuthProvider == config.AuthProviderWorkOS || token == "" {
		token = sess.AccessToken
	}
	client := api.NewClient(sess.APIBaseURL, token, sess.TenantID)
	if s.opts.HTTPClient != nil {
		client.HTTPClient = s.opts.HTTPClient
	}
	return client, sess, nil
}

func (s *Server) callTool(ctx context.Context, name string, args map[string]any) callToolResult {
	if args == nil {
		args = map[string]any{}
	}
	data, err := s.dispatchTool(ctx, name, args)
	if err != nil {
		return callToolResult{
			Content: []toolContent{{Type: "text", Text: err.Error()}},
			IsError: true,
		}
	}
	encoded, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		return callToolResult{
			Content: []toolContent{{Type: "text", Text: "failed to serialize tool response"}},
			IsError: true,
		}
	}
	return callToolResult{
		Content: []toolContent{{Type: "text", Text: string(encoded)}},
	}
}

func (s *Server) dispatchTool(ctx context.Context, name string, args map[string]any) (any, error) {
	client, sess, err := s.loadClient(ctx)
	if err != nil {
		return nil, err
	}

	switch name {
	case "exorig_status":
		me, _ := client.GetMe(ctx)
		tenant, _ := client.GetTenant(ctx)
		budget, _ := client.GetBudget(ctx)
		projects, _ := client.ListProjects(ctx)
		workers, _ := client.ListWorkers(ctx)
		needsOnboarding := sess.TenantID == ""
		isAdmin := false
		if me != nil {
			needsOnboarding = me.NeedsOnboarding
			isAdmin = me.IsAdmin
		}
		return map[string]any{
			"whoami": map[string]any{
				"email":            sess.Email,
				"sub":              sess.Subject,
				"tenant_id":        sess.TenantID,
				"auth_provider":    sess.AuthProvider,
				"needs_onboarding": needsOnboarding,
				"is_admin":         isAdmin,
			},
			"tenant":   tenant,
			"budget":   budget,
			"projects": projects,
			"workers":  workers,
		}, nil

	case "exorig_bootstrap_workspace":
		req := api.BootstrapWorkspaceRequest{
			WorkspaceName:         strArg(args, "workspace_name", "My ExoRig Workspace"),
			BudgetUSDMonthly:      floatArg(args, "budget_usd_monthly", 150),
			MaxConcurrentMachines: intArg(args, "max_concurrent_machines", 4),
		}
		tenant, err := client.BootstrapWorkspace(ctx, req)
		if err != nil {
			return nil, err
		}
		if tenant.TenantID != "" {
			sess.TenantID = tenant.TenantID
			_ = config.SaveSession(s.opts.SessionPath, sess)
		}
		return tenant, nil

	case "exorig_redeem_invite":
		code := strings.TrimSpace(strArg(args, "code", ""))
		if code == "" {
			return nil, errors.New("code is required")
		}
		res, err := client.RedeemInvite(ctx, api.RedeemInviteRequest{
			Code:       code,
			TenantName: strArg(args, "tenant_name", ""),
		})
		if err != nil {
			return nil, err
		}
		if res.TenantID != "" {
			sess.TenantID = res.TenantID
			_ = config.SaveSession(s.opts.SessionPath, sess)
		}
		return res, nil

	case "exorig_list_credentials":
		providerRaw := strArg(args, "provider", "")
		provider := ""
		if providerRaw != "" {
			var perr error
			provider, perr = normalizeProvider(providerRaw)
			if perr != nil {
				return nil, perr
			}
		}
		creds, err := client.ListCredentials(ctx, provider)
		if err != nil {
			return nil, err
		}
		return map[string]any{"credentials": creds}, nil

	case "exorig_sync_credential":
		provider, err := normalizeProvider(strArg(args, "provider", ""))
		if err != nil {
			return nil, err
		}
		label := strings.TrimSpace(strArg(args, "label", ""))
		if label == "" {
			return nil, errors.New("label is required")
		}
		fromFile := strings.TrimSpace(strArg(args, "from_file", ""))
		isDefault := boolArg(args, "is_default", false)

		req, err := s.buildLocalSyncRequest(provider, label, fromFile, isDefault)
		if err != nil {
			return nil, err
		}
		created, err := client.CreateCredential(ctx, req)
		if err != nil {
			return nil, err
		}
		// Strictly return ONLY masked metadata — zero plaintext secrets ever enter tool output!
		return map[string]any{
			"synced":        true,
			"credential_id": created.CredentialID,
			"provider":      created.Provider,
			"label":         created.Label,
			"auth_mode":     created.AuthMode,
			"is_default":    created.IsDefault,
			"masked_last4":  created.Last4,
			"updated_at":    created.UpdatedAt,
		}, nil

	case "exorig_list_projects":
		projects, err := client.ListProjects(ctx)
		if err != nil {
			return nil, err
		}
		return map[string]any{"projects": projects}, nil

	case "exorig_github_status":
		return client.GetGitHubStatus(ctx)

	case "exorig_list_github_repos":
		repos, err := client.ListGitHubRepos(ctx)
		if err != nil {
			return nil, err
		}
		return map[string]any{"repos": repos}, nil

	case "exorig_create_project":
		projName := strings.TrimSpace(strArg(args, "name", ""))
		if projName == "" {
			return nil, errors.New("name is required")
		}
		return client.CreateProject(ctx, api.CreateProjectRequest{
			Name:                 projName,
			Description:          strArg(args, "description", ""),
			DefaultMachinePreset: strArg(args, "default_machine_preset", "code-cpu"),
			DefaultAgent:         strArg(args, "default_agent", "claude-code"),
		})

	case "exorig_add_project_repo":
		projectID := strings.TrimSpace(strArg(args, "project_id", ""))
		alias := strings.TrimSpace(strArg(args, "alias", ""))
		gitURL := strings.TrimSpace(strArg(args, "git_url", ""))
		mountPath := strings.TrimLeft(strings.TrimSpace(strArg(args, "mount_path", "")), "/")
		if projectID == "" || alias == "" || gitURL == "" || mountPath == "" {
			return nil, errors.New("project_id, alias, git_url, and mount_path are required")
		}
		return client.AddProjectRepo(ctx, projectID, api.AddProjectRepoRequest{
			Alias:           alias,
			GitURL:          gitURL,
			DefaultBranch:   strArg(args, "default_branch", "main"),
			MountPath:       mountPath,
			LargeFilePolicy: strArg(args, "large_file_policy", "inline"),
		})

	case "exorig_list_workers":
		workers, err := client.ListWorkersByProject(ctx, strArg(args, "project_id", ""))
		if err != nil {
			return nil, err
		}
		return map[string]any{"workers": workers}, nil

	case "exorig_spawn_worker":
		osName := strArg(args, "os", "")
		compute := strArg(args, "compute", "")
		display := strArg(args, "display", "")
		scratchNVMe := false
		switch strArg(args, "preset", "") {
		case "code-cpu":
			if osName == "" {
				osName = "linux"
			}
			if compute == "" {
				compute = "cpu-small"
			}
			if display == "" {
				display = "headless"
			}
		case "gpu-render":
			if osName == "" {
				osName = "linux"
			}
			if compute == "" {
				compute = "gpu-l4"
			}
			if display == "" {
				display = "headless"
			}
			scratchNVMe = true
		case "desktop-gpu":
			if osName == "" {
				osName = "windows"
			}
			if compute == "" {
				compute = "gpu-l4"
			}
			if display == "" {
				display = "virtual-gui"
			}
			scratchNVMe = true
		}
		if osName == "" {
			osName = "linux"
		}
		if compute == "" {
			compute = "cpu-small"
		}
		if display == "" {
			display = "headless"
		}
		pricing := strArg(args, "pricing", "on-demand")
		worker, err := client.SpawnWorker(ctx, api.SpawnWorkerRequest{
			ProjectID:             strArg(args, "project_id", ""),
			Name:                  strArg(args, "name", ""),
			Agent:                 strArg(args, "agent", "claude-code"),
			CredentialID:          strArg(args, "credential_id", "auto"),
			Provider:              strArg(args, "provider", "auto"),
			Objective:             strArg(args, "objective", ""),
			Model:                 strArg(args, "model", ""),
			Effort:                strArg(args, "effort", ""),
			AutoPushBranch:          strArg(args, "auto_push_branch", ""),
			AutoPushCommittedOnly:   boolArg(args, "auto_push_committed_only", false),
			AutoPushIntervalMinutes: optIntArg(args, "auto_push_interval_minutes"),
			AutoCollectArtifactsDir: strArg(args, "auto_collect_artifacts_dir", ""),
			Async:                 true,
			OS:                    osName,
			Compute:               compute,
			Display:               display,
			Pricing:               pricing,
			ImageID:               strArg(args, "image_id", ""),
			VCPU:                  intArg(args, "vcpu", 0),
			MemoryGB:              intArg(args, "memory_gb", 0),
			RootDiskGB:            intArg(args, "root_disk_gb", 0),
			DataDiskGB:            intArg(args, "data_disk_gb", 0),
			DataDiskType:          strArg(args, "data_disk_type", ""),
			ScratchNVMe:           scratchNVMe,
			TTLIdleMinutes:        20,
			TTLMaxMinutes:         240,
		})
		if err != nil {
			return nil, err
		}
		if boolArg(args, "wait", true) && worker.State == "booting" {
			pollInterval := s.opts.PollInterval
			if pollInterval <= 0 {
				pollInterval = 3 * time.Second
			}
			waitTimeout := s.opts.WaitTimeout
			if waitTimeout <= 0 {
				waitTimeout = 180 * time.Second
			}
			deadline := time.Now().Add(waitTimeout)
			for worker.State == "booting" {
				if time.Now().After(deadline) {
					return map[string]any{
						"worker": worker,
						"note":   "Worker is still booting; do NOT re-spawn. Poll exorig_list_workers.",
					}, nil
				}
				select {
				case <-ctx.Done():
					return map[string]any{
						"worker": worker,
						"note":   "Worker is still booting; do NOT re-spawn. Poll exorig_list_workers.",
					}, nil
				case <-time.After(pollInterval):
				}
				polled, perr := client.GetWorker(ctx, worker.WorkerID)
				if perr != nil {
					continue
				}
				worker = polled
				if worker.ErrorMessage != "" {
					return nil, fmt.Errorf("worker %s failed to boot: %s", worker.WorkerID, worker.ErrorMessage)
				}
			}
		}
		return worker, nil

	case "exorig_prompt_worker":
		workerID := strings.TrimSpace(strArg(args, "worker_id", ""))
		prompt := strings.TrimSpace(strArg(args, "prompt", ""))
		if workerID == "" || prompt == "" {
			return nil, errors.New("worker_id and prompt are required")
		}
		return client.PromptWorkerWithOptions(ctx, workerID, api.PromptWorkerRequest{
			Prompt: prompt,
			Model:  strArg(args, "model", ""),
			Effort: strArg(args, "effort", ""),
		})

	case "exorig_worker_interrupt":
		workerID := strings.TrimSpace(strArg(args, "worker_id", ""))
		if workerID == "" {
			return nil, errors.New("worker_id is required")
		}
		return client.InterruptWorker(ctx, workerID)

	case "exorig_worker_steer":
		workerID := strings.TrimSpace(strArg(args, "worker_id", ""))
		prompt := strings.TrimSpace(strArg(args, "prompt", ""))
		if workerID == "" || prompt == "" {
			return nil, errors.New("worker_id and prompt are required")
		}
		return client.SteerWorker(ctx, workerID, api.SteerWorkerRequest{
			Prompt: prompt,
			Model:  strArg(args, "model", ""),
			Effort: strArg(args, "effort", ""),
		})

	case "exorig_worker_wait":
		workerID := strings.TrimSpace(strArg(args, "worker_id", ""))
		if workerID == "" {
			return nil, errors.New("worker_id is required")
		}
		totalSec := intArg(args, "timeout_sec", 45)
		if totalSec > 300 {
			totalSec = 300
		}
		includeQueue := boolArg(args, "include_queue", false)
		deadline := s.opts.Now().Add(time.Duration(totalSec) * time.Second)
		var last *api.WaitWorkerResponse
		for {
			rem := int(deadline.Sub(s.opts.Now()).Seconds())
			if rem <= 0 {
				if last != nil {
					return last, nil
				}
				return &api.WaitWorkerResponse{WorkerID: workerID, TimedOut: true}, nil
			}
			chunk := rem
			if chunk > 45 {
				chunk = 45
			}
			resp, err := client.WaitWorker(ctx, workerID, chunk, includeQueue)
			if err != nil {
				return nil, err
			}
			last = resp
			if !resp.TimedOut {
				return resp, nil
			}
		}

	case "exorig_queue_prompts":
		workerID := strings.TrimSpace(strArg(args, "worker_id", ""))
		if workerID == "" {
			return nil, errors.New("worker_id is required")
		}
		model := strArg(args, "model", "")
		effort := strArg(args, "effort", "")
		rawPrompts, _ := args["prompts"].([]any)
		items := make([]api.QueuePromptInput, 0, len(rawPrompts))
		for _, rp := range rawPrompts {
			if s, ok := rp.(string); ok && strings.TrimSpace(s) != "" {
				items = append(items, api.QueuePromptInput{
					Prompt: strings.TrimSpace(s),
					Model:  model,
					Effort: effort,
				})
			}
		}
		if len(items) == 0 {
			return nil, errors.New("prompts must be a non-empty array of strings")
		}
		return client.QueueWorkerPrompts(ctx, workerID, api.QueueAddRequest{Prompts: items})

	case "exorig_push_worker":
		workerID := strings.TrimSpace(strArg(args, "worker_id", ""))
		if workerID == "" {
			return nil, errors.New("worker_id is required")
		}
		createPR := boolArg(args, "create_pr", true)
		return client.PushWorker(ctx, workerID, api.PushWorkerRequest{
			Alias:         strArg(args, "alias", ""),
			Branch:        strArg(args, "branch", ""),
			CommitMessage: strArg(args, "commit_message", ""),
			CreatePR:      &createPR,
			CommittedOnly: boolArg(args, "committed_only", false),
			PRTitle:       strArg(args, "pr_title", ""),
			PRBody:        strArg(args, "pr_body", ""),
			BaseBranch:    strArg(args, "base_branch", ""),
		})

	case "exorig_worker_sync":
		workerID := strings.TrimSpace(strArg(args, "worker_id", ""))
		if workerID == "" {
			return nil, errors.New("worker_id is required")
		}
		repo := strings.TrimSpace(strArg(args, "repo", ""))
		if repo == "" {
			repo = strings.TrimSpace(strArg(args, "alias", ""))
		}
		return client.SyncWorker(ctx, workerID, api.SyncWorkerRequest{
			Alias: repo,
			Repo:  repo,
			Mode:  strArg(args, "mode", ""),
			Ref:   strArg(args, "ref", ""),
		})

	case "exorig_worker_logs":
		workerID := strings.TrimSpace(strArg(args, "worker_id", ""))
		if workerID == "" {
			return nil, errors.New("worker_id is required")
		}
		since := intArg(args, "since", 0)
		tail := intArg(args, "tail", 200)
		return client.GetWorkerLogs(ctx, workerID, since, tail)

	case "exorig_stop_worker":
		workerID := strings.TrimSpace(strArg(args, "worker_id", ""))
		if workerID == "" {
			return nil, errors.New("worker_id is required")
		}
		return client.StopWorker(ctx, workerID)

	case "exorig_resume_worker":
		workerID := strings.TrimSpace(strArg(args, "worker_id", ""))
		if workerID == "" {
			return nil, errors.New("worker_id is required")
		}
		worker, err := client.ResumeWorkerWithOptions(ctx, workerID, api.ResumeWorkerRequest{
			Agent:                 strArg(args, "agent", ""),
			Model:                 strArg(args, "model", ""),
			Effort:                strArg(args, "effort", ""),
			AutoPushBranch:          strArg(args, "auto_push_branch", ""),
			AutoPushCommittedOnly:   boolArg(args, "auto_push_committed_only", false),
			AutoPushIntervalMinutes: optIntArg(args, "auto_push_interval_minutes"),
			AutoCollectArtifactsDir: strArg(args, "auto_collect_artifacts_dir", ""),
		})
		if err != nil {
			return nil, err
		}
		if boolArg(args, "wait", true) && worker.State == "booting" {
			pollInterval := s.opts.PollInterval
			if pollInterval <= 0 {
				pollInterval = 3 * time.Second
			}
			waitTimeout := s.opts.WaitTimeout
			if waitTimeout <= 0 {
				waitTimeout = 180 * time.Second
			}
			deadline := time.Now().Add(waitTimeout)
			for worker.State == "booting" {
				if time.Now().After(deadline) {
					return map[string]any{
						"worker": worker,
						"note":   "Worker is still resuming; do NOT re-run resume. Poll exorig_list_workers.",
					}, nil
				}
				select {
				case <-ctx.Done():
					return map[string]any{
						"worker": worker,
						"note":   "Worker is still resuming; do NOT re-run resume. Poll exorig_list_workers.",
					}, nil
				case <-time.After(pollInterval):
				}
				polled, perr := client.GetWorker(ctx, worker.WorkerID)
				if perr != nil {
					continue
				}
				worker = polled
				if worker.ErrorMessage != "" {
					return nil, fmt.Errorf("worker %s failed to resume: %s", worker.WorkerID, worker.ErrorMessage)
				}
			}
		}
		return worker, nil

	case "exorig_delete_worker":
		workerID := strings.TrimSpace(strArg(args, "worker_id", ""))
		if workerID == "" {
			return nil, errors.New("worker_id is required")
		}
		if err := client.DeleteWorker(ctx, workerID); err != nil {
			return nil, err
		}
		return map[string]any{"worker_id": workerID, "deleted": true}, nil

	case "exorig_list_artifacts":
		workerID := strings.TrimSpace(strArg(args, "worker_id", ""))
		if workerID == "" {
			return nil, errors.New("worker_id is required")
		}
		return client.ListWorkerArtifacts(ctx, workerID)

	case "exorig_pull_artifact":
		workerID := strings.TrimSpace(strArg(args, "worker_id", ""))
		containerPath := strings.TrimSpace(strArg(args, "path", ""))
		if workerID == "" || containerPath == "" {
			return nil, errors.New("worker_id and path are required")
		}
		return client.PullWorkerArtifact(ctx, workerID, api.PullArtifactRequest{
			Path:     containerPath,
			Filename: strArg(args, "filename", ""),
		})

	case "exorig_pull_artifacts_dir":
		workerID := strings.TrimSpace(strArg(args, "worker_id", ""))
		dir := strings.TrimSpace(strArg(args, "dir", ""))
		if workerID == "" || dir == "" {
			return nil, errors.New("worker_id and dir are required")
		}
		var extensions []string
		if rawExts, ok := args["extensions"].([]any); ok {
			for _, item := range rawExts {
				if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
					extensions = append(extensions, strings.TrimSpace(s))
				}
			}
		}
		return client.PullWorkerArtifactsDir(ctx, workerID, api.PullArtifactsDirRequest{
			Dir:        dir,
			Extensions: extensions,
			MaxFiles:   intArg(args, "max_files", 0),
		})

	case "exorig_list_checkpoints":
		cps, err := client.ListCheckpointsByProject(ctx, strArg(args, "project_id", ""))
		if err != nil {
			return nil, err
		}
		return map[string]any{"checkpoints": cps}, nil

	case "exorig_export_checkpoint":
		cpID := strings.TrimSpace(strArg(args, "checkpoint_id", ""))
		if cpID == "" {
			return nil, errors.New("checkpoint_id is required")
		}
		return client.ExportCheckpoint(ctx, cpID, api.ExportCheckpointRequest{
			LargeFilePolicy: strArg(args, "policy", "manifest-pointer"),
			TargetGitURL:    strArg(args, "target_git_url", ""),
		})

	default:
		return nil, fmt.Errorf("unknown tool %q", name)
	}
}

func (s *Server) buildLocalSyncRequest(provider, label, fromFile string, isDefault bool) (api.CreateCredentialRequest, error) {
	req := api.CreateCredentialRequest{
		Provider:  provider,
		Label:     label,
		IsDefault: isDefault,
	}
	home, homeErr := s.opts.HomeDir()

	switch provider {
	case "anthropic":
		req.AuthMode = "oauth_token"
		if fromFile != "" {
			data, err := os.ReadFile(fromFile)
			if err != nil {
				return req, errors.New("failed to read Claude token file")
			}
			req.SecretValue = strings.TrimSpace(string(data))
		} else if tok := strings.TrimSpace(s.opts.Getenv("CLAUDE_CODE_OAUTH_TOKEN")); tok != "" {
			req.SecretValue = tok
		} else {
			return req, errors.New("CLAUDE_CODE_OAUTH_TOKEN not set and no from_file provided; run `claude setup-token` or use `exorig credentials sync claude` in a terminal")
		}
		if req.SecretValue == "" {
			return req, errors.New("Claude OAuth token is empty")
		}
		return req, nil

	case "openai":
		req.AuthMode = "auth_bundle"
		path := fromFile
		if path == "" {
			if homeErr != nil {
				return req, errors.New("could not resolve home directory for ~/.codex/auth.json")
			}
			path = filepath.Join(home, ".codex", "auth.json")
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return req, errors.New("Codex auth.json not found; run `codex login --device-auth` first or provide from_file")
		}
		bundle := strings.TrimSpace(string(data))
		if !json.Valid([]byte(bundle)) {
			return req, errors.New("Codex credentials file is not valid JSON")
		}
		req.AuthBundleJSON = bundle
		return req, nil

	case "google":
		if fromFile != "" {
			data, err := os.ReadFile(fromFile)
			if err != nil {
				return req, errors.New("failed to read Antigravity credentials file")
			}
			content := strings.TrimSpace(string(data))
			if json.Valid([]byte(content)) {
				req.AuthMode = "auth_bundle"
				req.AuthBundleJSON = content
			} else {
				req.AuthMode = "oauth_token"
				req.SecretValue = content
			}
			return req, nil
		}
		if tok := strings.TrimSpace(s.opts.Getenv("ANTIGRAVITY_OAUTH_TOKEN")); tok != "" {
			req.AuthMode = "oauth_token"
			req.SecretValue = tok
			return req, nil
		}
		if tok := strings.TrimSpace(s.opts.Getenv("GEMINI_OAUTH_TOKEN")); tok != "" {
			req.AuthMode = "oauth_token"
			req.SecretValue = tok
			return req, nil
		}
		if homeErr == nil {
			defaultPath := filepath.Join(home, ".gemini", "oauth_creds.json")
			if data, err := os.ReadFile(defaultPath); err == nil {
				bundle := strings.TrimSpace(string(data))
				if !json.Valid([]byte(bundle)) {
					return req, errors.New("local oauth_creds.json is not valid JSON")
				}
				req.AuthMode = "auth_bundle"
				req.AuthBundleJSON = bundle
				return req, nil
			}
		}
		return req, errors.New("no local Antigravity credentials found (~/.gemini/oauth_creds.json or ANTIGRAVITY_OAUTH_TOKEN)")

	default:
		return req, fmt.Errorf("unsupported provider %q", provider)
	}
}

func normalizeProvider(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "claude", "claude-code", "anthropic":
		return "anthropic", nil
	case "codex", "openai":
		return "openai", nil
	case "antigravity", "gemini", "google":
		return "google", nil
	default:
		return "", fmt.Errorf("unknown provider %q", raw)
	}
}

func strArg(m map[string]any, key, def string) string {
	if v, ok := m[key]; ok {
		if s, ok := v.(string); ok && s != "" {
			return s
		}
	}
	return def
}

func boolArg(m map[string]any, key string, def bool) bool {
	if v, ok := m[key]; ok {
		if b, ok := v.(bool); ok {
			return b
		}
	}
	return def
}

func floatArg(m map[string]any, key string, def float64) float64 {
	if v, ok := m[key]; ok {
		if f, ok := v.(float64); ok && f > 0 {
			return f
		}
	}
	return def
}

func intArg(m map[string]any, key string, def int) int {
	if v, ok := m[key]; ok {
		if f, ok := v.(float64); ok && int(f) > 0 {
			return int(f)
		}
	}
	return def
}

func optIntArg(m map[string]any, key string) *int {
	if v, ok := m[key]; ok && v != nil {
		if f, ok := v.(float64); ok && int(f) >= 0 {
			n := int(f)
			return &n
		}
	}
	return nil
}
