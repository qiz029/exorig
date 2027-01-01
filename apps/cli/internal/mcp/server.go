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
	"github.com/exorig/cli/internal/presets"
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
	tools := []toolDefinition{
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
			Description: "Provision a cloud agent worker using a named machine preset or explicit spec. Foreman tier guide: 4c8g + spot (~$0.07/h) for light coding/scripts/UI/unit tests; 8c16g + spot (~$0.14/h) for heavy coding/parallel tests/builds; 8c16g on-demand ($0.36/h) for critical merges; 16c32g ($0.71/h OD / ~$0.29/h spot) for massive builds; gpu-4c16g ($0.81/h OD / ~$0.32/h spot) for GPU rendering & visual QA; gpu-8c32g ($1.00/h OD / ~$0.40/h spot) for heavy GPU rendering + builds; win-gpu-8c32g ($1.35/h OD) for interactive Windows GPU remote desktop.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"project_id":    map[string]any{"type": "string"},
					"name":          map[string]any{"type": "string"},
					"agent":         map[string]any{"type": "string", "enum": []string{"claude-code", "codex", "antigravity"}},
					"role":          map[string]any{"type": "string", "enum": []string{"worker", "foreman"}, "description": "Worker execution role: worker (default) or foreman (owner-only cloud coordinator with project-scoped RBAC, auto-resume, and event wakeups)"},
					"preset":        map[string]any{"type": "string", "enum": presets.ValidNames(), "description": "Named machine preset: 4c8g, 8c16g, 16c32g, gpu-4c16g, gpu-8c32g, win-gpu-8c32g (legacy aliases: code-cpu, gpu-render, desktop-gpu)"},
					"spot":          map[string]any{"type": "boolean", "description": "Shorthand for pricing='spot' (~60% cheaper on Linux presets)"},
					"os":            map[string]any{"type": "string", "enum": []string{"linux", "windows"}},
					"compute":       map[string]any{"type": "string", "enum": []string{"cpu-small", "cpu-large", "gpu-l4", "gpu-a10g"}},
					"display":       map[string]any{"type": "string", "enum": []string{"headless", "virtual-gui"}},
					"pricing":       map[string]any{"type": "string", "enum": []string{"on-demand", "spot"}, "description": "Pricing mode (default: spot on Linux, on-demand on Windows)"},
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
					"auto_push_committed_only":   map[string]any{"type": "boolean", "description": "When auto-pushing, push only already-committed changes (default: true)"},
					"auto_push_create_pr":        map[string]any{"type": "boolean", "description": "Automatically open a GitHub Pull Request on auto-push (default: false)"},
					"auto_push_interval_minutes": map[string]any{"type": "integer", "description": "Optional periodic auto-push interval in minutes (default 15, 0 to disable)"},
					"auto_collect_artifacts_dir": map[string]any{"type": "string", "description": "Optional container directory to automatically collect artifacts from after each completed turn"},
					"round":                      map[string]any{"type": "integer", "description": "Optional project board round number to bind this worker to"},
					"ttl_idle_minutes":           map[string]any{"type": "integer", "description": "Idle auto-stop timeout in minutes (default 20)"},
					"ttl_max_minutes":            map[string]any{"type": "integer", "description": "Maximum worker lifetime in minutes before graceful auto-stop (default 240)"},
					"wait":                       map[string]any{"type": "boolean", "description": "Wait for async booting worker to reach running state (default true, bounded to 180s)"},
				},
			},
		},
		{
			Name:        "exorig_worker_ttl",
			Description: "Inspect BOTH the current sandbox/machine remaining TTL (deadline_at, remaining_minutes, remaining_seconds, warning_sent) AND any active claimed board task leases (active_task_leases with lease_expires_at and remaining_seconds). Requires zero arguments inside a cloud worker (defaults worker_id to EXORIG_WORKER_ID).",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"worker_id": map[string]any{"type": "string", "description": "Optional worker ID (defaults to EXORIG_WORKER_ID inside cloud workers)"},
				},
			},
		},
		{
			Name:        "exorig_worker_extend",
			Description: "Dynamically extend a running worker's maximum TTL deadline without restarting it (owner/foreman only).",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"worker_id"},
				"properties": map[string]any{
					"worker_id":       map[string]any{"type": "string"},
					"add_minutes":     map[string]any{"type": "integer", "description": "Minutes to add to current deadline (15..1440)"},
					"ttl_max_minutes": map[string]any{"type": "integer", "description": "Optional new total max TTL in minutes"},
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
			Description: "Push a worker's committed changes to a non-protected Git branch (safe defaults: committed-only, include_dirty=false, create_pr=false). Pass dry_run=true to preview target branch, commit count, and uncommitted files without pushing. Defaults worker_id to EXORIG_WORKER_ID inside cloud workers.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"worker_id":      map[string]any{"type": "string", "description": "Optional worker ID (defaults to EXORIG_WORKER_ID inside cloud workers)"},
					"alias":          map[string]any{"type": "string"},
					"branch":         map[string]any{"type": "string"},
					"commit_message": map[string]any{"type": "string"},
					"create_pr":      map[string]any{"type": "boolean", "description": "Open/update a GitHub Pull Request (default: false)"},
					"include_dirty":  map[string]any{"type": "boolean", "description": "Stage & commit uncommitted changes before pushing (default: false)"},
					"dry_run":        map[string]any{"type": "boolean", "description": "Preview target branch, commits to push, and uncommitted files without pushing (default: false)"},
					"committed_only": map[string]any{"type": "boolean", "description": "Deprecated alias (default: true): push only already-committed changes"},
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
					"auto_push_committed_only":   map[string]any{"type": "boolean", "description": "When auto-pushing, push only already-committed changes (default: true)"},
					"auto_push_create_pr":        map[string]any{"type": "boolean", "description": "Automatically open a GitHub Pull Request on auto-push (default: false)"},
					"auto_push_interval_minutes": map[string]any{"type": "integer"},
					"auto_collect_artifacts_dir": map[string]any{"type": "string"},
					"wait":                       map[string]any{"type": "boolean", "description": "Wait for async booting worker to reach running state (default true, bounded to 180s)"},
				},
			},
		},
		{
			Name:        "exorig_delete_worker",
			Description: "Safely delete a worker: verifies EC2 termination and EBS volume removal. Blocks with 409 unpushed_commits_present if a running worker has unpushed local commits unless force=true is passed.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"worker_id"},
				"properties": map[string]any{
					"worker_id": map[string]any{"type": "string"},
					"force":     map[string]any{"type": "boolean", "description": "Discard unpushed local commits and force-delete worker (default: false)"},
				},
			},
		},
		{
			Name:        "exorig_list_artifacts",
			Description: "List S3 artifacts with preview URLs stored for a worker. Defaults worker_id to EXORIG_WORKER_ID inside cloud workers.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"worker_id": map[string]any{"type": "string", "description": "Optional worker ID (defaults to EXORIG_WORKER_ID inside cloud workers)"},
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
		{
			Name:        "exorig_board_state",
			Description: "Fetch server-computed projected task board state (open, in_progress, pending_review, completed, round state) for a project.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"project_id": map[string]any{"type": "string", "description": "Project ID (defaults to EXORIG_PROJECT_ID inside workers)"},
					"round":      map[string]any{"type": "integer"},
				},
			},
		},
		{
			Name:        "exorig_board_read",
			Description: "Read append-only project board events after a sequence number.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"project_id": map[string]any{"type": "string"},
					"since":      map[string]any{"type": "integer"},
					"round":      map[string]any{"type": "integer"},
					"limit":      map[string]any{"type": "integer"},
				},
			},
		},
		{
			Name:        "exorig_board_wait",
			Description: "Block until new project board events arrive after since (chunked ALB-safe at <=45s).",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"project_id":  map[string]any{"type": "string"},
					"since":       map[string]any{"type": "integer"},
					"round":       map[string]any{"type": "integer"},
					"timeout_sec": map[string]any{"type": "integer"},
				},
			},
		},
		{
			Name:        "exorig_board_post",
			Description: "Append a note or event.corrected entry to the project board (rejects secrets and inline binaries).",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"message"},
				"properties": map[string]any{
					"project_id":      map[string]any{"type": "string"},
					"message":         map[string]any{"type": "string"},
					"corrects_seq":    map[string]any{"type": "integer"},
					"task_id":         map[string]any{"type": "string"},
					"round":           map[string]any{"type": "integer"},
					"artifact_urls":   map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
					"idempotency_key": map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_board_task_create",
			Description: "Create a new open task on the project board with optional VCS base revision and exclusive file lock paths (owner/foreman only).",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"title"},
				"properties": map[string]any{
					"project_id":      map[string]any{"type": "string"},
					"title":           map[string]any{"type": "string"},
					"description":     map[string]any{"type": "string"},
					"round":           map[string]any{"type": "integer"},
					"base_revision":   map[string]any{"type": "string"},
					"lock_paths":      map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
					"artifact_urls":   map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
					"idempotency_key": map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_board_task_claim",
			Description: "Atomically claim an open task (and acquire any declared or requested exclusive lock_paths) to obtain a fenced lease token.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"task_id"},
				"properties": map[string]any{
					"project_id":      map[string]any{"type": "string"},
					"task_id":         map[string]any{"type": "string"},
					"lease_ttl_sec":   map[string]any{"type": "integer"},
					"lock_paths":      map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
					"idempotency_key": map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_board_task_renew",
			Description: "Renew an active task lease before expiry using the held lease token.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"task_id", "lease_token"},
				"properties": map[string]any{
					"project_id":    map[string]any{"type": "string"},
					"task_id":       map[string]any{"type": "string"},
					"lease_token":   map[string]any{"type": "string"},
					"lease_ttl_sec": map[string]any{"type": "integer"},
				},
			},
		},
		{
			Name:        "exorig_board_task_submit",
			Description: "Submit completed work for a claimed task (lease_token required on first submit from claimed; optional when original submitter or owner/foreman resubmits from submitted or rejected).",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"task_id", "summary"},
				"properties": map[string]any{
					"project_id":         map[string]any{"type": "string"},
					"task_id":            map[string]any{"type": "string"},
					"lease_token":        map[string]any{"type": "string", "description": "Active lease token (required for initial submit from claimed; optional for resubmissions)"},
					"summary":            map[string]any{"type": "string"},
					"branch":             map[string]any{"type": "string"},
					"commit":             map[string]any{"type": "string"},
					"submitted_revision": map[string]any{"type": "string"},
					"artifact_urls":      map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
					"idempotency_key":    map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_board_lock_acquire",
			Description: "Atomically acquire exclusive board locks on one or more normalized non-mergeable file paths.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"paths"},
				"properties": map[string]any{
					"project_id":      map[string]any{"type": "string"},
					"paths":           map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
					"task_id":         map[string]any{"type": "string"},
					"lease_ttl_sec":   map[string]any{"type": "integer"},
					"idempotency_key": map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_board_lock_release",
			Description: "Release exclusive board locks by paths, task_id, and/or lease_token.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"project_id":  map[string]any{"type": "string"},
					"paths":       map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
					"task_id":     map[string]any{"type": "string"},
					"lease_token": map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_board_task_review",
			Description: "Approve (optionally pinned to submission revision and/or commit), reject (optionally reopening), or cancel a submitted task (owner/foreman only).",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"task_id", "decision"},
				"properties": map[string]any{
					"project_id":      map[string]any{"type": "string"},
					"task_id":         map[string]any{"type": "string"},
					"decision":        map[string]any{"type": "string", "enum": []string{"approved", "rejected", "cancelled"}},
					"note":            map[string]any{"type": "string"},
					"reopen":          map[string]any{"type": "boolean"},
					"revision":        map[string]any{"type": "integer", "description": "Pin approval to exact latest_revision number (rejects stale revisions with 409)"},
					"commit":          map[string]any{"type": "string", "description": "Pin approval to exact commit SHA or submitted_revision"},
					"idempotency_key": map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_board_round",
			Description: "Start, pause, resume, or set USD budget for a project board round (owner/foreman only).",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"action"},
				"properties": map[string]any{
					"project_id":      map[string]any{"type": "string"},
					"action":          map[string]any{"type": "string", "enum": []string{"start", "pause", "resume", "set_budget"}},
					"round":           map[string]any{"type": "integer"},
					"budget_usd":      map[string]any{"type": "number"},
					"note":            map[string]any{"type": "string"},
					"idempotency_key": map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "exorig_tool_list",
			Description: "List enabled external API tool connectors authorized for the current project (zero secrets; auto-authenticates inside cloud workers via EXORIG_BOARD_TOKEN). Call exorig_tool_guide next for model search, pricing, and examples.",
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
		},
		{
			Name:        "exorig_tool_guide",
			Description: "Fetch the concise usage guide (model discovery, pricing/usage endpoints, and invocation examples) for an authorized external API tool connector.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"connector"},
				"properties": map[string]any{
					"connector": map[string]any{"type": "string", "description": "Connector name (e.g. fal, openai, replicate, elevenlabs)"},
				},
			},
		},
		{
			Name:        "exorig_tool_call",
			Description: "Call an authorized external API connector (e.g. fal, openai, replicate, elevenlabs, custom) through the zero-leak Hub tool proxy. Hub injects stored credentials on allowlisted HTTPS hosts so secrets never enter worker machines.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"connector", "method", "path"},
				"properties": map[string]any{
					"connector":   map[string]any{"type": "string", "description": "Connector name (e.g. fal, openai)"},
					"method":      map[string]any{"type": "string", "description": "HTTP method (GET, POST, PUT, PATCH, DELETE)"},
					"path":        map[string]any{"type": "string", "description": "Upstream URL path (and optional query string), e.g. /v1/models?q=flux"},
					"host":        map[string]any{"type": "string", "description": "Optional target host override (must be in connector allowed_hosts, e.g. api.fal.ai)"},
					"data":        map[string]any{"type": "string", "description": "Optional JSON or text request body"},
					"headers":     map[string]any{"type": "object", "description": "Optional key/value upstream HTTP headers"},
					"output_file": map[string]any{"type": "string", "description": "Optional local file path to save binary/text response body"},
				},
			},
		},
		{
			Name:        "exorig_tool_run",
			Description: "Run a model/endpoint on an authorized external API connector (POST via proxy, auto-poll async queue status_url -> response_url through proxy, and optionally download generated media into save_dir without leaking tokens).",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"connector", "endpoint"},
				"properties": map[string]any{
					"connector":        map[string]any{"type": "string", "description": "Connector name (e.g. fal)"},
					"endpoint":         map[string]any{"type": "string", "description": "Upstream endpoint path (e.g. fal-ai/flux/schnell)"},
					"data":             map[string]any{"type": "string", "description": "JSON request payload"},
					"host":             map[string]any{"type": "string", "description": "Optional target host override (default queue.fal.run, or fal.run with sync=true)"},
					"sync":             map[string]any{"type": "boolean", "description": "Run synchronously without queue polling"},
					"poll_interval_ms": map[string]any{"type": "integer", "description": "Poll interval in milliseconds (default 2000)"},
					"timeout_sec":      map[string]any{"type": "integer", "description": "Maximum total wait time in seconds (default 600)"},
					"save_dir":         map[string]any{"type": "string", "description": "Optional directory to download returned media outputs into"},
				},
			},
		},
		{
			Name:        "exorig_connector_list",
			Description: "List workspace external API connectors with non-secret metadata, masked secret hints, rate limits, and daily usage (owner/foreman only).",
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
		},
		{
			Name:        "exorig_account_overview",
			Description: "Fetch read-only account overview with global machine cap, monthly budget, and cross-project board rollups.",
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
		},
	}
	tools = append(tools, assetToolDefinitions()...)
	tools = append(tools, showcaseToolDefinitions()...)
	tools = append(tools, checkpointToolDefinitions()...)
	return append(tools, remoteMcpServerToolDefinitions()...)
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

func (s *Server) loadWorkerClient(ctx context.Context) (*api.Client, bool, error) {
	if client, _, err := s.loadClient(ctx); err == nil {
		return client, false, nil
	}
	boardToken := strings.TrimSpace(s.opts.Getenv("EXORIG_BOARD_TOKEN"))
	if boardToken == "" {
		_, _, err := s.loadClient(ctx)
		return nil, false, err
	}
	baseURL := strings.TrimSpace(s.opts.Getenv("EXORIG_BOARD_API_URL"))
	if baseURL == "" {
		baseURL = strings.TrimSpace(s.opts.Getenv("EXORIG_API_URL"))
	}
	if baseURL == "" {
		baseURL = config.DefaultAPIBaseURL
	}
	client := api.NewClient(baseURL, boardToken, "")
	if s.opts.HTTPClient != nil {
		client.HTTPClient = s.opts.HTTPClient
	}
	return client, true, nil
}

func (s *Server) loadBoardClient(ctx context.Context) (*api.Client, error) {
	client, _, err := s.loadWorkerClient(ctx)
	return client, err
}

func isWorkerManagementTool(name string) bool {
	switch name {
	case "exorig_list_workers",
		"exorig_spawn_worker",
		"exorig_prompt_worker",
		"exorig_worker_extend",
		"exorig_worker_interrupt",
		"exorig_worker_steer",
		"exorig_worker_wait",
		"exorig_queue_prompts",
		"exorig_push_worker",
		"exorig_worker_sync",
		"exorig_worker_logs",
		"exorig_stop_worker",
		"exorig_resume_worker",
		"exorig_delete_worker",
		"exorig_list_artifacts",
		"exorig_pull_artifact",
		"exorig_pull_artifacts_dir":
		return true
	default:
		return false
	}
}

func (s *Server) resolveBoardProjectID(args map[string]any) (string, error) {
	pid := strings.TrimSpace(strArg(args, "project_id", ""))
	if pid == "" {
		pid = strings.TrimSpace(s.opts.Getenv("EXORIG_PROJECT_ID"))
	}
	if pid == "" {
		return "", errors.New("project_id is required (or set EXORIG_PROJECT_ID)")
	}
	return pid, nil
}

func strSliceArg(m map[string]any, key string) []string {
	raw, ok := m[key].([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(raw))
	for _, it := range raw {
		if s, ok := it.(string); ok && strings.TrimSpace(s) != "" {
			out = append(out, strings.TrimSpace(s))
		}
	}
	return out
}

func (s *Server) dispatchTool(ctx context.Context, name string, args map[string]any) (any, error) {
	if strings.HasPrefix(name, "exorig_board_") {
		return s.dispatchBoardTool(ctx, name, args)
	}
	if strings.HasPrefix(name, "exorig_asset_") {
		client, _, err := s.loadWorkerClient(ctx)
		if err != nil {
			return nil, err
		}
		return client.Asset(ctx, strings.TrimPrefix(name, "exorig_asset_"), args)
	}
	if strings.HasPrefix(name, "exorig_showcase_") {
		return s.dispatchShowcaseTool(ctx, name, args)
	}
	if strings.HasPrefix(name, "exorig_checkpoint_") {
		return s.dispatchCheckpointTool(ctx, name, args)
	}
	if name == "exorig_mcp_server_list" {
		return s.dispatchRemoteMcpServerTool(ctx, name, args)
	}
	if name == "exorig_tool_list" || name == "exorig_tool_guide" || name == "exorig_tool_call" || name == "exorig_tool_run" {
		return s.dispatchProxyTool(ctx, name, args)
	}
	if name == "exorig_worker_ttl" {
		client, err := s.loadBoardClient(ctx)
		if err != nil {
			return nil, err
		}
		wid := strings.TrimSpace(strArg(args, "worker_id", ""))
		if wid == "" {
			wid = strings.TrimSpace(s.opts.Getenv("EXORIG_WORKER_ID"))
		}
		if wid == "" {
			return nil, errors.New("worker_id is required (or set EXORIG_WORKER_ID)")
		}
		return client.GetWorkerTTL(ctx, wid)
	}
	var (
		client         *api.Client
		sess           *config.Session
		usedBoardToken bool
		err            error
	)
	if isWorkerManagementTool(name) {
		client, usedBoardToken, err = s.loadWorkerClient(ctx)
	} else {
		client, sess, err = s.loadClient(ctx)
	}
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
		pid := strings.TrimSpace(strArg(args, "project_id", ""))
		if pid == "" && usedBoardToken {
			pid = strings.TrimSpace(s.opts.Getenv("EXORIG_PROJECT_ID"))
		}
		workers, err := client.ListWorkersByProject(ctx, pid)
		if err != nil {
			return nil, err
		}
		return map[string]any{"workers": workers}, nil

	case "exorig_spawn_worker":
		role := strings.ToLower(strings.TrimSpace(strArg(args, "role", "")))
		if role != "" && role != "worker" && role != "foreman" {
			return nil, fmt.Errorf("invalid role %q (allowed: worker, foreman)", role)
		}
		pid := strings.TrimSpace(strArg(args, "project_id", ""))
		if pid == "" && usedBoardToken {
			pid = strings.TrimSpace(s.opts.Getenv("EXORIG_PROJECT_ID"))
		}
		osName := strArg(args, "os", "")
		compute := strArg(args, "compute", "")
		display := strArg(args, "display", "")
		vcpu := intArg(args, "vcpu", 0)
		memoryGB := intArg(args, "memory_gb", 0)
		scratchNVMe := false
		if presetRaw := strings.TrimSpace(strArg(args, "preset", "")); presetRaw != "" {
			p, ok := presets.Lookup(presetRaw)
			if !ok {
				return nil, fmt.Errorf("invalid preset %q (allowed: %s)", presetRaw, strings.Join(presets.ValidNames(), ", "))
			}
			if osName == "" {
				osName = p.OS
			}
			if compute == "" {
				compute = p.Compute
			}
			if display == "" {
				display = p.Display
			}
			if vcpu == 0 && p.VCPU > 0 {
				vcpu = p.VCPU
			}
			if memoryGB == 0 && p.MemoryGB > 0 {
				memoryGB = p.MemoryGB
			}
			scratchNVMe = p.ScratchNVMe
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
		pricing := strings.ToLower(strings.TrimSpace(strArg(args, "pricing", "")))
		if boolArg(args, "spot", false) {
			if pricing != "" && pricing != "spot" {
				return nil, fmt.Errorf("cannot combine spot=true with pricing=%q", pricing)
			}
			pricing = "spot"
		}
		if pricing == "" {
			if osName == "windows" || display == "virtual-gui" {
				pricing = "on-demand"
			} else {
				pricing = "spot"
			}
		}
		ttlIdle := intArg(args, "ttl_idle_minutes", 20)
		if ttlIdle <= 0 {
			ttlIdle = 20
		}
		ttlMax := intArg(args, "ttl_max_minutes", 240)
		if ttlMax <= 0 {
			ttlMax = 240
		}
		autoPushCommittedOnly := boolArg(args, "auto_push_committed_only", true)
		worker, err := client.SpawnWorker(ctx, api.SpawnWorkerRequest{
			ProjectID:               pid,
			Name:                    strArg(args, "name", ""),
			Agent:                   strArg(args, "agent", "claude-code"),
			Role:                    role,
			CredentialID:            strArg(args, "credential_id", "auto"),
			Provider:                strArg(args, "provider", "auto"),
			Objective:               strArg(args, "objective", ""),
			Model:                   strArg(args, "model", ""),
			Effort:                  strArg(args, "effort", ""),
			AutoPushBranch:          strArg(args, "auto_push_branch", ""),
			AutoPushCommittedOnly:   autoPushCommittedOnly,
			AutoPushIncludeDirty:    !autoPushCommittedOnly,
			AutoPushCreatePR:        boolArg(args, "auto_push_create_pr", false),
			AutoPushIntervalMinutes: optIntArg(args, "auto_push_interval_minutes"),
			AutoCollectArtifactsDir: strArg(args, "auto_collect_artifacts_dir", ""),
			Round:                   intArg(args, "round", 0),
			Async:                   true,
			OS:                      osName,
			Compute:                 compute,
			Display:                 display,
			Pricing:                 pricing,
			ImageID:                 strArg(args, "image_id", ""),
			VCPU:                    vcpu,
			MemoryGB:                memoryGB,
			RootDiskGB:              intArg(args, "root_disk_gb", 0),
			DataDiskGB:              intArg(args, "data_disk_gb", 0),
			DataDiskType:            strArg(args, "data_disk_type", ""),
			ScratchNVMe:             scratchNVMe,
			TTLIdleMinutes:          ttlIdle,
			TTLMaxMinutes:           ttlMax,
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

	case "exorig_worker_extend":
		workerID := strings.TrimSpace(strArg(args, "worker_id", ""))
		addMin := intArg(args, "add_minutes", 0)
		maxMin := intArg(args, "ttl_max_minutes", 0)
		if workerID == "" || (addMin <= 0 && maxMin <= 0) {
			return nil, errors.New("worker_id and add_minutes (or ttl_max_minutes) are required")
		}
		return client.ExtendWorkerTTL(ctx, workerID, api.ExtendWorkerTTLRequest{
			AddMinutes:    addMin,
			TTLMaxMinutes: maxMin,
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
			workerID = strings.TrimSpace(s.opts.Getenv("EXORIG_WORKER_ID"))
		}
		if workerID == "" {
			return nil, errors.New("worker_id is required (or set EXORIG_WORKER_ID)")
		}
		createPR := boolArg(args, "create_pr", false)
		includeDirty := boolArg(args, "include_dirty", false)
		if _, hasDirty := args["include_dirty"]; !hasDirty {
			if rawCO, hasCO := args["committed_only"]; hasCO {
				if b, ok := rawCO.(bool); ok && !b {
					includeDirty = true
				}
			}
		}
		committedOnly := !includeDirty
		return client.PushWorker(ctx, workerID, api.PushWorkerRequest{
			Alias:         strArg(args, "alias", ""),
			Branch:        strArg(args, "branch", ""),
			CommitMessage: strArg(args, "commit_message", ""),
			CreatePR:      &createPR,
			CommittedOnly: &committedOnly,
			IncludeDirty:  &includeDirty,
			DryRun:        boolArg(args, "dry_run", false),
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
		resumeCommittedOnly := boolArg(args, "auto_push_committed_only", true)
		worker, err := client.ResumeWorkerWithOptions(ctx, workerID, api.ResumeWorkerRequest{
			Agent:                   strArg(args, "agent", ""),
			Model:                   strArg(args, "model", ""),
			Effort:                  strArg(args, "effort", ""),
			AutoPushBranch:          strArg(args, "auto_push_branch", ""),
			AutoPushCommittedOnly:   resumeCommittedOnly,
			AutoPushIncludeDirty:    !resumeCommittedOnly,
			AutoPushCreatePR:        boolArg(args, "auto_push_create_pr", false),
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
		force := boolArg(args, "force", false)
		res, err := client.DeleteWorker(ctx, workerID, force)
		if err != nil {
			return nil, err
		}
		return res, nil

	case "exorig_list_artifacts":
		workerID := strings.TrimSpace(strArg(args, "worker_id", ""))
		if workerID == "" {
			workerID = strings.TrimSpace(s.opts.Getenv("EXORIG_WORKER_ID"))
		}
		if workerID == "" {
			return nil, errors.New("worker_id is required (or set EXORIG_WORKER_ID)")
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

	case "exorig_connector_list":
		connectors, err := client.ListConnectors(ctx)
		if err != nil {
			return nil, err
		}
		return map[string]any{"connectors": connectors}, nil

	case "exorig_account_overview":
		return client.GetAccountOverview(ctx)

	default:
		return nil, fmt.Errorf("unknown tool %q", name)
	}
}

func (s *Server) dispatchProxyTool(ctx context.Context, name string, args map[string]any) (any, error) {
	client, err := s.loadBoardClient(ctx)
	if err != nil {
		return nil, err
	}
	switch name {
	case "exorig_tool_list":
		tools, err := client.ListTools(ctx)
		if err != nil {
			return nil, err
		}
		return map[string]any{"tools": tools}, nil
	case "exorig_tool_guide":
		connector := strings.TrimSpace(strArg(args, "connector", ""))
		if connector == "" {
			return nil, errors.New("connector is required")
		}
		return client.GetToolGuide(ctx, connector)
	case "exorig_tool_run":
		connector := strings.TrimSpace(strArg(args, "connector", ""))
		endpoint := strings.TrimSpace(strArg(args, "endpoint", ""))
		if connector == "" || endpoint == "" {
			return nil, errors.New("connector and endpoint are required")
		}
		var body []byte
		if dataStr := strArg(args, "data", ""); dataStr != "" {
			body = []byte(dataStr)
		} else if dataObj, ok := args["data"]; ok && dataObj != nil {
			if encoded, merr := json.Marshal(dataObj); merr == nil {
				body = encoded
			}
		}
		pollMS := intArg(args, "poll_interval_ms", 2000)
		if pollMS < 50 {
			pollMS = 50
		}
		timeoutSec := intArg(args, "timeout_sec", 600)
		if timeoutSec < 1 {
			timeoutSec = 600
		}
		return client.RunToolAsync(ctx, api.ToolRunOptions{
			Connector:    connector,
			Endpoint:     endpoint,
			Body:         body,
			TargetHost:   strArg(args, "host", ""),
			Sync:         boolArg(args, "sync", false),
			PollInterval: time.Duration(pollMS) * time.Millisecond,
			Timeout:      time.Duration(timeoutSec) * time.Second,
			SaveDir:      strArg(args, "save_dir", ""),
			MediaClient:  s.opts.HTTPClient,
		})
	case "exorig_tool_call":
		connector := strings.TrimSpace(strArg(args, "connector", ""))
		method := strings.ToUpper(strings.TrimSpace(strArg(args, "method", "")))
		path := strings.TrimSpace(strArg(args, "path", ""))
		if connector == "" || method == "" || path == "" {
			return nil, errors.New("connector, method, and path are required")
		}
		var headers map[string]string
		if rawHdrs, ok := args["headers"].(map[string]any); ok && len(rawHdrs) > 0 {
			headers = make(map[string]string, len(rawHdrs))
			for k, v := range rawHdrs {
				if sv, ok := v.(string); ok {
					headers[k] = sv
				}
			}
		}
		var body []byte
		if dataStr := strArg(args, "data", ""); dataStr != "" {
			body = []byte(dataStr)
		} else if dataObj, ok := args["data"]; ok && dataObj != nil {
			if encoded, merr := json.Marshal(dataObj); merr == nil {
				body = encoded
			}
		}
		resp, err := client.CallToolProxy(ctx, api.ToolProxyCallRequest{
			Connector:  connector,
			Method:     method,
			Path:       path,
			TargetHost: strArg(args, "host", ""),
			Headers:    headers,
			Body:       body,
		})
		if err != nil {
			return nil, err
		}
		if outPath := strings.TrimSpace(strArg(args, "output_file", "")); outPath != "" {
			if err := os.WriteFile(outPath, resp.Body, 0o644); err != nil {
				return nil, fmt.Errorf("write output_file: %w", err)
			}
			return map[string]any{
				"status":       resp.StatusCode,
				"content_type": resp.ContentType,
				"output_file":  outPath,
				"bytes":        len(resp.Body),
			}, nil
		}
		out := map[string]any{
			"status":       resp.StatusCode,
			"content_type": resp.ContentType,
		}
		var parsed any
		if len(strings.TrimSpace(string(resp.Body))) > 0 && json.Unmarshal(resp.Body, &parsed) == nil {
			out["data"] = parsed
		} else {
			out["body"] = string(resp.Body)
		}
		return out, nil
	default:
		return nil, fmt.Errorf("unknown tool %q", name)
	}
}

func (s *Server) dispatchBoardTool(ctx context.Context, name string, args map[string]any) (any, error) {
	client, err := s.loadBoardClient(ctx)
	if err != nil {
		return nil, err
	}
	pid, err := s.resolveBoardProjectID(args)
	if err != nil {
		return nil, err
	}
	switch name {
	case "exorig_board_state":
		return client.GetBoardState(ctx, pid, intArg(args, "round", 0))
	case "exorig_board_read":
		return client.ReadBoardEvents(ctx, pid, intArg(args, "since", 0), intArg(args, "round", 0), intArg(args, "limit", 100))
	case "exorig_board_wait":
		since := intArg(args, "since", 0)
		round := intArg(args, "round", 0)
		totalSec := intArg(args, "timeout_sec", 45)
		if totalSec > 300 {
			totalSec = 300
		}
		deadline := s.opts.Now().Add(time.Duration(totalSec) * time.Second)
		var last *api.BoardWaitResponse
		for {
			rem := int(deadline.Sub(s.opts.Now()).Seconds())
			if rem <= 0 {
				if last != nil {
					return last, nil
				}
				return &api.BoardWaitResponse{HeadSeq: since, TimedOut: true}, nil
			}
			chunk := rem
			if chunk > 45 {
				chunk = 45
			}
			resp, werr := client.WaitBoardEvents(ctx, pid, since, round, chunk)
			if werr != nil {
				return nil, werr
			}
			last = resp
			if !resp.TimedOut || len(resp.Events) > 0 {
				return resp, nil
			}
		}
	case "exorig_board_post":
		msg := strings.TrimSpace(strArg(args, "message", ""))
		if msg == "" {
			return nil, errors.New("message is required")
		}
		corrects := intArg(args, "corrects_seq", 0)
		evType := "note"
		if corrects > 0 {
			evType = "event.corrected"
		}
		return client.PostBoardEvent(ctx, pid, api.BoardPostEventRequest{
			Type:           evType,
			Message:        msg,
			CorrectsSeq:    corrects,
			TaskID:         strArg(args, "task_id", ""),
			Round:          intArg(args, "round", 0),
			ArtifactURLs:   strSliceArg(args, "artifact_urls"),
			IdempotencyKey: strArg(args, "idempotency_key", ""),
		})
	case "exorig_board_task_create":
		title := strings.TrimSpace(strArg(args, "title", ""))
		if title == "" {
			return nil, errors.New("title is required")
		}
		return client.CreateBoardTask(ctx, pid, api.BoardTaskCreateRequest{
			Title:          title,
			Description:    strArg(args, "description", ""),
			Round:          intArg(args, "round", 0),
			BaseRevision:   strArg(args, "base_revision", ""),
			LockPaths:      strSliceArg(args, "lock_paths"),
			ArtifactURLs:   strSliceArg(args, "artifact_urls"),
			IdempotencyKey: strArg(args, "idempotency_key", ""),
		})
	case "exorig_board_task_claim":
		tid := strings.TrimSpace(strArg(args, "task_id", ""))
		if tid == "" {
			return nil, errors.New("task_id is required")
		}
		return client.ClaimBoardTask(ctx, pid, tid, api.BoardTaskClaimRequest{
			LeaseTTLSec:    intArg(args, "lease_ttl_sec", 600),
			LockPaths:      strSliceArg(args, "lock_paths"),
			IdempotencyKey: strArg(args, "idempotency_key", ""),
		})
	case "exorig_board_task_renew":
		tid := strings.TrimSpace(strArg(args, "task_id", ""))
		tok := strings.TrimSpace(strArg(args, "lease_token", ""))
		if tid == "" || tok == "" {
			return nil, errors.New("task_id and lease_token are required")
		}
		return client.RenewBoardTask(ctx, pid, tid, api.BoardTaskRenewRequest{
			LeaseToken:  tok,
			LeaseTTLSec: intArg(args, "lease_ttl_sec", 600),
		})
	case "exorig_board_task_submit":
		tid := strings.TrimSpace(strArg(args, "task_id", ""))
		tok := strings.TrimSpace(strArg(args, "lease_token", ""))
		sum := strings.TrimSpace(strArg(args, "summary", ""))
		if tid == "" || sum == "" {
			return nil, errors.New("task_id and summary are required")
		}
		return client.SubmitBoardTask(ctx, pid, tid, api.BoardTaskSubmitRequest{
			LeaseToken:        tok,
			Summary:           sum,
			Branch:            strArg(args, "branch", ""),
			Commit:            strArg(args, "commit", ""),
			SubmittedRevision: strArg(args, "submitted_revision", ""),
			ArtifactURLs:      strSliceArg(args, "artifact_urls"),
			IdempotencyKey:    strArg(args, "idempotency_key", ""),
		})
	case "exorig_board_lock_acquire":
		paths := strSliceArg(args, "paths")
		if len(paths) == 0 {
			return nil, errors.New("paths must be a non-empty array of strings")
		}
		return client.AcquireBoardLocks(ctx, pid, api.BoardLockAcquireRequest{
			Paths:          paths,
			TaskID:         strArg(args, "task_id", ""),
			LeaseTTLSec:    intArg(args, "lease_ttl_sec", 600),
			IdempotencyKey: strArg(args, "idempotency_key", ""),
		})
	case "exorig_board_lock_release":
		return client.ReleaseBoardLocks(ctx, pid, api.BoardLockReleaseRequest{
			Paths:      strSliceArg(args, "paths"),
			TaskID:     strArg(args, "task_id", ""),
			LeaseToken: strArg(args, "lease_token", ""),
		})
	case "exorig_board_task_review":
		tid := strings.TrimSpace(strArg(args, "task_id", ""))
		dec := strings.TrimSpace(strArg(args, "decision", ""))
		if tid == "" || dec == "" {
			return nil, errors.New("task_id and decision are required")
		}
		var reopenPtr *bool
		if _, exists := args["reopen"]; exists {
			b := boolArg(args, "reopen", true)
			reopenPtr = &b
		}
		var revPtr *int
		if revVal := intArg(args, "revision", 0); revVal > 0 {
			r := revVal
			revPtr = &r
		}
		return client.ReviewBoardTask(ctx, pid, tid, api.BoardTaskReviewRequest{
			Decision:       dec,
			Note:           strArg(args, "note", ""),
			Reopen:         reopenPtr,
			Revision:       revPtr,
			Commit:         strArg(args, "commit", ""),
			IdempotencyKey: strArg(args, "idempotency_key", ""),
		})
	case "exorig_board_round":
		act := strings.TrimSpace(strArg(args, "action", ""))
		if act == "" {
			return nil, errors.New("action is required")
		}
		var budgetPtr *float64
		if rawBudget, ok := args["budget_usd"]; ok && rawBudget != nil {
			if f, ok := rawBudget.(float64); ok && f >= 0 {
				budgetPtr = &f
			}
		}
		return client.ManageBoardRound(ctx, pid, api.BoardRoundRequest{
			Action:         act,
			Round:          intArg(args, "round", 0),
			BudgetUSD:      budgetPtr,
			Note:           strArg(args, "note", ""),
			IdempotencyKey: strArg(args, "idempotency_key", ""),
		})
	default:
		return nil, fmt.Errorf("unknown board tool %q", name)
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
