package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/exorig/l2-vcs-gateway/internal/checkpoint"
	"github.com/exorig/l2-vcs-gateway/internal/driver"
	"github.com/exorig/l2-vcs-gateway/internal/gitbridge"
	"github.com/exorig/l2-vcs-gateway/internal/lease"
	"github.com/exorig/l2-vcs-gateway/internal/repometa"
)

// Config holds dependencies and settings for the L2 VCS Gateway HTTP/MCP server.
type Config struct {
	Driver              driver.VcsDriver
	Leases              *lease.Manager
	Checkpoints         *checkpoint.Manager
	Bridge              *gitbridge.Bridge
	RepoMeta            repometa.Store
	Auth                AuthConfig
	DriverName          string
	LeaseStoreName      string
	CheckpointStoreName string
	RepoMetaStoreName   string
	CacheEndpoint       string
	ArtifactBaseURL     string
}

// Server exposes L2 REST and MCP-friendly JSON-RPC 2.0 endpoints.
type Server struct {
	cfg Config
	mux *http.ServeMux
}

// New constructs a wired Server ready to serve HTTP requests.
func New(cfg Config) *Server {
	if cfg.Driver == nil {
		cfg.Driver = driver.NewMemoryDriver()
	}
	if cfg.Leases == nil {
		cfg.Leases = lease.NewManager(lease.NewMemoryStore(), cfg.Driver)
	}
	if cfg.Checkpoints == nil {
		cfg.Checkpoints = checkpoint.NewManager(checkpoint.NewMemoryStore())
	}
	if cfg.Bridge == nil {
		cfg.Bridge = gitbridge.NewBridge(cfg.Driver, cfg.Checkpoints, cfg.ArtifactBaseURL)
	}
	if cfg.RepoMeta == nil {
		cfg.RepoMeta = repometa.NewMemoryStore()
	}
	if cfg.DriverName == "" {
		cfg.DriverName = "memory"
	}
	if cfg.LeaseStoreName == "" {
		cfg.LeaseStoreName = "memory"
	}
	if cfg.CheckpointStoreName == "" {
		cfg.CheckpointStoreName = "memory"
	}
	if cfg.RepoMetaStoreName == "" {
		cfg.RepoMetaStoreName = "memory"
	}
	if cfg.CacheEndpoint == "" {
		cfg.CacheEndpoint = "http://cache.l2.exorig.internal:8080"
	}
	if cfg.ArtifactBaseURL == "" {
		cfg.ArtifactBaseURL = "s3://exorig-artifacts"
	}

	s := &Server{
		cfg: cfg,
		mux: http.NewServeMux(),
	}
	s.registerRoutes()
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mux.ServeHTTP(w, r)
}

func (s *Server) registerRoutes() {
	// Unauthenticated health probe.
	s.mux.HandleFunc("GET /healthz", s.handleHealthz)

	// Authenticated tenant-scoped API routes.
	authed := http.NewServeMux()
	authed.HandleFunc("POST /v1/repos", s.handleInitRepo)
	authed.HandleFunc("GET /v1/repos", s.handleListRepos)
	authed.HandleFunc("GET /v1/repos/{repo}", s.handleGetRepo)
	authed.HandleFunc("POST /v1/repos/{repo}/branches", s.handleCreateBranch)
	authed.HandleFunc("POST /v1/repos/{repo}/commits", s.handleCommitRevision)

	authed.HandleFunc("POST /v1/leases/acquire", s.handleLeaseAcquire)
	authed.HandleFunc("POST /v1/leases/renew", s.handleLeaseRenew)
	authed.HandleFunc("POST /v1/leases/release", s.handleLeaseRelease)
	authed.HandleFunc("GET /v1/leases", s.handleLeaseList)
	authed.HandleFunc("POST /v1/leases/check-commit", s.handleLeaseCheckCommit)

	authed.HandleFunc("POST /v1/checkpoints", s.handleCheckpointCreate)
	authed.HandleFunc("GET /v1/checkpoints", s.handleCheckpointList)
	authed.HandleFunc("GET /v1/checkpoints/{id}", s.handleCheckpointGet)

	authed.HandleFunc("POST /v1/bridge/import", s.handleBridgeImport)
	authed.HandleFunc("POST /v1/bridge/export", s.handleBridgeExport)
	authed.HandleFunc("POST /v1/projects/{project_id}/bridge/import", s.handleProjectBridgeImport)
	authed.HandleFunc("POST /v1/projects/{project_id}/bridge/export", s.handleProjectBridgeExport)

	authed.HandleFunc("GET /v1/cache/endpoints", s.handleCacheEndpoints)

	authed.HandleFunc("POST /mcp", s.handleMCP)

	wrapped := TenantAuthMiddleware(s.cfg.Auth, authed)
	s.mux.Handle("/v1/", wrapped)
	s.mux.Handle("/mcp", wrapped)
}

func (s *Server) handleHealthz(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":           "ok",
		"service":          "l2-vcs-gateway",
		"driver":           s.cfg.DriverName,
		"lease_store":      s.cfg.LeaseStoreName,
		"checkpoint_store": s.cfg.CheckpointStoreName,
		"repo_meta_store":  s.cfg.RepoMetaStoreName,
		"timestamp":        time.Now().UTC().Format(time.RFC3339),
	})
}

func (s *Server) handleInitRepo(w http.ResponseWriter, r *http.Request) {
	var req driver.InitRepoRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	tenantID, err := resolveTenant(r, req.TenantID)
	if err != nil {
		writeError(w, http.StatusForbidden, "tenant_forbidden", err.Error())
		return
	}
	req.TenantID = tenantID
	info, err := s.cfg.Driver.InitRepo(r.Context(), req)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	_ = s.cfg.RepoMeta.PutRepo(r.Context(), repometa.RepoManifest{
		TenantID:      info.TenantID,
		RepoID:        info.RepoID,
		DefaultBranch: info.DefaultBranch,
		Branches:      map[string]string{info.DefaultBranch: info.HeadRevision},
	})
	writeJSON(w, http.StatusCreated, info)
}

func (s *Server) handleListRepos(w http.ResponseWriter, r *http.Request) {
	tenantID := TenantFromContext(r.Context())
	repos, err := s.cfg.RepoMeta.ListRepos(r.Context(), tenantID)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	if repos == nil {
		repos = []repometa.RepoManifest{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"repos": repos})
}

func (s *Server) handleGetRepo(w http.ResponseWriter, r *http.Request) {
	tenantID := TenantFromContext(r.Context())
	repoID := r.PathValue("repo")
	manifest, err := s.cfg.RepoMeta.GetRepo(r.Context(), tenantID, repoID)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	exports, err := s.cfg.RepoMeta.ListExports(r.Context(), tenantID, repoID)
	if err != nil {
		exports = []repometa.ExportRecord{}
	}
	if exports == nil {
		exports = []repometa.ExportRecord{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"repo":    manifest,
		"exports": exports,
	})
}

func (s *Server) handleCreateBranch(w http.ResponseWriter, r *http.Request) {
	var req driver.CreateBranchRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	tenantID, err := resolveTenant(r, req.TenantID)
	if err != nil {
		writeError(w, http.StatusForbidden, "tenant_forbidden", err.Error())
		return
	}
	req.TenantID = tenantID
	req.RepoID = r.PathValue("repo")
	info, err := s.cfg.Driver.CreateBranch(r.Context(), req)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	_ = s.cfg.RepoMeta.PutRepo(r.Context(), repometa.RepoManifest{
		TenantID: tenantID,
		RepoID:   req.RepoID,
		Branches: map[string]string{info.Branch: info.HeadRevision},
	})
	writeJSON(w, http.StatusCreated, info)
}

type commitHTTPRequest struct {
	TenantID             string            `json:"tenant_id,omitempty"`
	Branch               string            `json:"branch"`
	WorkerID             string            `json:"worker_id"`
	TaskID               string            `json:"task_id"`
	Message              string            `json:"message"`
	Author               string            `json:"author,omitempty"`
	Files                map[string]string `json:"files,omitempty"` // UTF-8 file contents for JSON API
	Deletes              []string          `json:"deletes,omitempty"`
	RequireExplicitLease bool              `json:"require_explicit_lease,omitempty"`
	Metadata             map[string]string `json:"metadata,omitempty"`
}

func (s *Server) handleCommitRevision(w http.ResponseWriter, r *http.Request) {
	var req commitHTTPRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	tenantID, err := resolveTenant(r, req.TenantID)
	if err != nil {
		writeError(w, http.StatusForbidden, "tenant_forbidden", err.Error())
		return
	}
	repoID := r.PathValue("repo")

	paths := make([]string, 0, len(req.Files)+len(req.Deletes))
	rawFiles := make(map[string][]byte, len(req.Files))
	for p, content := range req.Files {
		paths = append(paths, p)
		rawFiles[p] = []byte(content)
	}
	paths = append(paths, req.Deletes...)

	// HARD LOCK ENFORCEMENT before commit hits underlying VCS driver.
	if err := s.cfg.Leases.CheckCommitAllowed(r.Context(), lease.CommitCheckRequest{
		TenantID:             tenantID,
		RepoID:               repoID,
		Branch:               req.Branch,
		WorkerID:             req.WorkerID,
		TaskID:               req.TaskID,
		Paths:                paths,
		RequireExplicitLease: req.RequireExplicitLease,
	}); err != nil {
		writeDomainError(w, err)
		return
	}

	author := req.Author
	if author == "" {
		author = req.WorkerID
	}
	res, err := s.cfg.Driver.CommitRevision(r.Context(), driver.CommitRevisionRequest{
		TenantID: tenantID,
		RepoID:   repoID,
		Branch:   req.Branch,
		Message:  req.Message,
		Author:   author,
		Files:    rawFiles,
		Deletes:  req.Deletes,
		Metadata: req.Metadata,
	})
	if err != nil {
		writeDomainError(w, err)
		return
	}
	_ = s.cfg.RepoMeta.PutRepo(r.Context(), repometa.RepoManifest{
		TenantID: tenantID,
		RepoID:   repoID,
		Branches: map[string]string{res.Branch: res.Revision},
	})
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handleLeaseAcquire(w http.ResponseWriter, r *http.Request) {
	var req lease.AcquireRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	tenantID, err := resolveTenant(r, req.TenantID)
	if err != nil {
		writeError(w, http.StatusForbidden, "tenant_forbidden", err.Error())
		return
	}
	req.TenantID = tenantID
	leases, err := s.cfg.Leases.Acquire(r.Context(), req)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"leases": leases})
}

func (s *Server) handleLeaseRenew(w http.ResponseWriter, r *http.Request) {
	var req lease.RenewRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	tenantID, err := resolveTenant(r, req.TenantID)
	if err != nil {
		writeError(w, http.StatusForbidden, "tenant_forbidden", err.Error())
		return
	}
	req.TenantID = tenantID
	updated, err := s.cfg.Leases.Renew(r.Context(), req)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleLeaseRelease(w http.ResponseWriter, r *http.Request) {
	var req lease.ReleaseRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	tenantID, err := resolveTenant(r, req.TenantID)
	if err != nil {
		writeError(w, http.StatusForbidden, "tenant_forbidden", err.Error())
		return
	}
	req.TenantID = tenantID
	if err := s.cfg.Leases.Release(r.Context(), req); err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"released": true})
}

func (s *Server) handleLeaseList(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	filter := lease.ListFilter{
		TenantID: TenantFromContext(r.Context()),
		RepoID:   q.Get("repo_id"),
		Branch:   q.Get("branch"),
		WorkerID: q.Get("worker_id"),
		TaskID:   q.Get("task_id"),
	}
	leases, err := s.cfg.Leases.List(r.Context(), filter)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	if leases == nil {
		leases = []lease.Lease{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"leases": leases})
}

func (s *Server) handleLeaseCheckCommit(w http.ResponseWriter, r *http.Request) {
	var req lease.CommitCheckRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	tenantID, err := resolveTenant(r, req.TenantID)
	if err != nil {
		writeError(w, http.StatusForbidden, "tenant_forbidden", err.Error())
		return
	}
	req.TenantID = tenantID
	if err := s.cfg.Leases.CheckCommitAllowed(r.Context(), req); err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"allowed": true})
}

func (s *Server) handleCheckpointCreate(w http.ResponseWriter, r *http.Request) {
	var req checkpoint.CreateRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	tenantID, err := resolveTenant(r, req.TenantID)
	if err != nil {
		writeError(w, http.StatusForbidden, "tenant_forbidden", err.Error())
		return
	}
	req.TenantID = tenantID
	cp, err := s.cfg.Checkpoints.Create(r.Context(), req)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, cp)
}

func (s *Server) handleCheckpointList(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	list, err := s.cfg.Checkpoints.List(r.Context(), checkpoint.ListFilter{
		TenantID:   TenantFromContext(r.Context()),
		RepoID:     q.Get("repo_id"),
		Branch:     q.Get("branch"),
		TaskID:     q.Get("task_id"),
		AgentID:    q.Get("agent_id"),
		TestStatus: checkpoint.TestStatus(q.Get("test_status")),
	})
	if err != nil {
		writeDomainError(w, err)
		return
	}
	if list == nil {
		list = []checkpoint.SemanticCheckpoint{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"checkpoints": list})
}

func (s *Server) handleCheckpointGet(w http.ResponseWriter, r *http.Request) {
	cp, err := s.cfg.Checkpoints.Get(r.Context(), TenantFromContext(r.Context()), r.PathValue("id"))
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, cp)
}

func (s *Server) handleBridgeImport(w http.ResponseWriter, r *http.Request) {
	var req gitbridge.ImportRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	tenantID, err := resolveTenant(r, req.TenantID)
	if err != nil {
		writeError(w, http.StatusForbidden, "tenant_forbidden", err.Error())
		return
	}
	req.TenantID = tenantID
	if req.AuthToken == "" {
		req.AuthToken = strings.TrimSpace(r.Header.Get("X-Git-Auth-Token"))
	}
	res, err := s.cfg.Bridge.Import(r.Context(), req)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	_ = s.cfg.RepoMeta.PutRepo(r.Context(), repometa.RepoManifest{
		TenantID:      tenantID,
		RepoID:        res.RepoID,
		DefaultBranch: res.Branch,
		Branches:      map[string]string{res.Branch: res.Revision},
		Metadata:      map[string]string{"source_git_url": repometa.ScrubGitURL(req.GitURL)},
	})
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleBridgeExport(w http.ResponseWriter, r *http.Request) {
	var req gitbridge.ExportRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	tenantID, err := resolveTenant(r, req.TenantID)
	if err != nil {
		writeError(w, http.StatusForbidden, "tenant_forbidden", err.Error())
		return
	}
	req.TenantID = tenantID
	if req.AuthToken == "" {
		req.AuthToken = strings.TrimSpace(r.Header.Get("X-Git-Auth-Token"))
	}
	res, err := s.cfg.Bridge.ExportCheckpoint(r.Context(), req)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	if cp, cpErr := s.cfg.Checkpoints.Get(r.Context(), tenantID, req.CheckpointID); cpErr == nil && cp != nil {
		_ = s.cfg.RepoMeta.PutExport(r.Context(), repometa.ExportRecord{
			TenantID:     tenantID,
			RepoID:       cp.RepoID,
			CheckpointID: req.CheckpointID,
			TargetGitURL: req.TargetGitURL,
			PushBranch:   res.PushBranch,
			BaseBranch:   req.BaseBranch,
			CommitSHA:    res.CommitSHA,
			Policy:       string(res.LargeFilePolicy),
		})
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleProjectBridgeImport(w http.ResponseWriter, r *http.Request) {
	var req gitbridge.ImportProjectReposRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	tenantID, err := resolveTenant(r, req.TenantID)
	if err != nil {
		writeError(w, http.StatusForbidden, "tenant_forbidden", err.Error())
		return
	}
	req.TenantID = tenantID
	if projectID := r.PathValue("project_id"); projectID != "" {
		req.ProjectID = projectID
	}
	if req.AuthToken == "" {
		req.AuthToken = strings.TrimSpace(r.Header.Get("X-Git-Auth-Token"))
	}
	res, err := s.cfg.Bridge.ImportProjectRepos(r.Context(), req)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	_ = s.cfg.RepoMeta.PutRepo(r.Context(), repometa.RepoManifest{
		TenantID:      tenantID,
		RepoID:        res.ProjectID,
		DefaultBranch: res.Branch,
		Branches:      map[string]string{res.Branch: res.Revision},
	})
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleProjectBridgeExport(w http.ResponseWriter, r *http.Request) {
	var req gitbridge.ExportProjectCheckpointRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	tenantID, err := resolveTenant(r, req.TenantID)
	if err != nil {
		writeError(w, http.StatusForbidden, "tenant_forbidden", err.Error())
		return
	}
	req.TenantID = tenantID
	if projectID := r.PathValue("project_id"); projectID != "" {
		req.ProjectID = projectID
	}
	if req.AuthToken == "" {
		req.AuthToken = strings.TrimSpace(r.Header.Get("X-Git-Auth-Token"))
	}
	res, err := s.cfg.Bridge.ExportProjectCheckpoint(r.Context(), req)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	for _, exp := range res.Exports {
		if exp.Skipped {
			continue
		}
		repoID := exp.RepoID
		if repoID == "" {
			repoID = req.ProjectID
		}
		_ = s.cfg.RepoMeta.PutExport(r.Context(), repometa.ExportRecord{
			TenantID:     tenantID,
			RepoID:       repoID,
			CheckpointID: req.CheckpointID,
			TargetGitURL: exp.GitURL,
			PushBranch:   exp.Branch,
			CommitSHA:    exp.CommitSHA,
			Policy:       string(exp.LargeFilePolicy),
		})
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleCacheEndpoints(w http.ResponseWriter, r *http.Request) {
	tenantID := TenantFromContext(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"tenant_id":          tenantID,
		"object_cache_url":   fmt.Sprintf("%s/tenants/%s", strings.TrimRight(s.cfg.CacheEndpoint, "/"), tenantID),
		"artifact_base_url":  fmt.Sprintf("%s/%s", strings.TrimRight(s.cfg.ArtifactBaseURL, "/"), tenantID),
		"supported_modes":    []string{"read-only", "read-write"},
		"transport":          "vpc-internal-http",
	})
}

// --- MCP-friendly JSON-RPC 2.0 endpoint (/mcp) ---

type mcpRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type mcpResponse struct {
	JSONRPC string    `json:"jsonrpc"`
	ID      any       `json:"id,omitempty"`
	Result  any       `json:"result,omitempty"`
	Error   *mcpError `json:"error,omitempty"`
}

type mcpError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

type mcpToolCallParams struct {
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
}

func (s *Server) handleMCP(w http.ResponseWriter, r *http.Request) {
	var req mcpRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, mcpResponse{
			JSONRPC: "2.0",
			Error:   &mcpError{Code: -32700, Message: "parse error: " + err.Error()},
		})
		return
	}
	if req.JSONRPC == "" {
		req.JSONRPC = "2.0"
	}

	switch req.Method {
	case "initialize":
		writeJSON(w, http.StatusOK, mcpResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"protocolVersion": "2024-11-05",
				"serverInfo":      map[string]string{"name": "exorig-l2-vcs-gateway", "version": "0.1.0"},
				"capabilities":    map[string]any{"tools": map[string]any{}},
			},
		})
	case "tools/list":
		writeJSON(w, http.StatusOK, mcpResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  map[string]any{"tools": mcpToolDefinitions()},
		})
	case "tools/call":
		var params mcpToolCallParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			writeJSON(w, http.StatusOK, mcpResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error:   &mcpError{Code: -32602, Message: "invalid tool call params: " + err.Error()},
			})
			return
		}
		res, err := s.dispatchMCPTool(r.Context(), TenantFromContext(r.Context()), params.Name, params.Arguments)
		if err != nil {
			var conflict *lease.LeaseConflict
			if errors.As(err, &conflict) {
				writeJSON(w, http.StatusOK, mcpResponse{
					JSONRPC: "2.0",
					ID:      req.ID,
					Error:   &mcpError{Code: -32009, Message: conflict.Error(), Data: conflict},
				})
				return
			}
			writeJSON(w, http.StatusOK, mcpResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error:   &mcpError{Code: -32000, Message: err.Error()},
			})
			return
		}
		encoded, _ := json.Marshal(res)
		writeJSON(w, http.StatusOK, mcpResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"content": []map[string]any{
					{"type": "text", "text": string(encoded)},
				},
				"structuredContent": res,
			},
		})
	default:
		writeJSON(w, http.StatusOK, mcpResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Error:   &mcpError{Code: -32601, Message: "method not found: " + req.Method},
		})
	}
}

func (s *Server) dispatchMCPTool(ctx context.Context, tenantID, name string, rawArgs json.RawMessage) (any, error) {
	switch name {
	case "lease_acquire":
		var req lease.AcquireRequest
		if err := json.Unmarshal(rawArgs, &req); err != nil {
			return nil, err
		}
		req.TenantID = tenantID
		leases, err := s.cfg.Leases.Acquire(ctx, req)
		if err != nil {
			return nil, err
		}
		return map[string]any{"leases": leases}, nil

	case "lease_renew":
		var req lease.RenewRequest
		if err := json.Unmarshal(rawArgs, &req); err != nil {
			return nil, err
		}
		req.TenantID = tenantID
		return s.cfg.Leases.Renew(ctx, req)

	case "lease_release":
		var req lease.ReleaseRequest
		if err := json.Unmarshal(rawArgs, &req); err != nil {
			return nil, err
		}
		req.TenantID = tenantID
		if err := s.cfg.Leases.Release(ctx, req); err != nil {
			return nil, err
		}
		return map[string]any{"released": true}, nil

	case "lease_list":
		var req lease.ListFilter
		if len(rawArgs) > 0 {
			_ = json.Unmarshal(rawArgs, &req)
		}
		req.TenantID = tenantID
		leases, err := s.cfg.Leases.List(ctx, req)
		if err != nil {
			return nil, err
		}
		return map[string]any{"leases": leases}, nil

	case "checkpoint_create":
		var req checkpoint.CreateRequest
		if err := json.Unmarshal(rawArgs, &req); err != nil {
			return nil, err
		}
		req.TenantID = tenantID
		return s.cfg.Checkpoints.Create(ctx, req)

	case "checkpoint_list":
		var req checkpoint.ListFilter
		if len(rawArgs) > 0 {
			_ = json.Unmarshal(rawArgs, &req)
		}
		req.TenantID = tenantID
		list, err := s.cfg.Checkpoints.List(ctx, req)
		if err != nil {
			return nil, err
		}
		return map[string]any{"checkpoints": list}, nil

	case "bridge_import":
		var req gitbridge.ImportRequest
		if err := json.Unmarshal(rawArgs, &req); err != nil {
			return nil, err
		}
		req.TenantID = tenantID
		return s.cfg.Bridge.Import(ctx, req)

	case "bridge_export":
		var req gitbridge.ExportRequest
		if err := json.Unmarshal(rawArgs, &req); err != nil {
			return nil, err
		}
		req.TenantID = tenantID
		return s.cfg.Bridge.ExportCheckpoint(ctx, req)

	case "project_bridge_import":
		var req gitbridge.ImportProjectReposRequest
		if err := json.Unmarshal(rawArgs, &req); err != nil {
			return nil, err
		}
		req.TenantID = tenantID
		return s.cfg.Bridge.ImportProjectRepos(ctx, req)

	case "project_bridge_export":
		var req gitbridge.ExportProjectCheckpointRequest
		if err := json.Unmarshal(rawArgs, &req); err != nil {
			return nil, err
		}
		req.TenantID = tenantID
		return s.cfg.Bridge.ExportProjectCheckpoint(ctx, req)

	default:
		return nil, fmt.Errorf("unknown tool %q", name)
	}
}

func mcpToolDefinitions() []map[string]any {
	return []map[string]any{
		{"name": "lease_acquire", "description": "Acquire an exclusive TTL lease lock on repository paths"},
		{"name": "lease_renew", "description": "Renew an active lease lock held by a worker and task"},
		{"name": "lease_release", "description": "Release a lease lock on a repository path"},
		{"name": "lease_list", "description": "List active non-expired lease locks for the current tenant"},
		{"name": "checkpoint_create", "description": "Create a semantic checkpoint binding revision, intent, test status, and preview URLs"},
		{"name": "checkpoint_list", "description": "List semantic checkpoints for the current tenant"},
		{"name": "bridge_import", "description": "Import an external Git repository ref into an internal workspace branch"},
		{"name": "bridge_export", "description": "Export a semantic checkpoint to an external Git repository on branch exorig/cp-<id>"},
		{"name": "project_bridge_import", "description": "Import 1..N external Git repositories into mounted subtrees of a unified project workspace"},
		{"name": "project_bridge_export", "description": "Export a project checkpoint by splitting only modified subtrees into non-force exorig/cp-<id> branches with cross-linked PR metadata"},
	}
}

func decodeJSON(r *http.Request, dst any) error {
	defer r.Body.Close()
	dec := json.NewDecoder(io.LimitReader(r.Body, 8<<20))
	if err := dec.Decode(dst); err != nil {
		return err
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]any{
			"code":    code,
			"message": message,
		},
	})
}

func writeDomainError(w http.ResponseWriter, err error) {
	var conflict *lease.LeaseConflict
	if errors.As(err, &conflict) {
		writeJSON(w, http.StatusConflict, map[string]any{
			"error": map[string]any{
				"code":    "lease_conflict",
				"message": conflict.Error(),
			},
			"conflict": conflict,
		})
		return
	}
	switch {
	case errors.Is(err, lease.ErrLeaseRequired):
		writeError(w, http.StatusLocked, "lease_required", err.Error())
	case errors.Is(err, lease.ErrLeaseNotFound), errors.Is(err, checkpoint.ErrCheckpointNotFound),
		errors.Is(err, repometa.ErrNotFound),
		errors.Is(err, driver.ErrRepoNotFound), errors.Is(err, driver.ErrBranchNotFound), errors.Is(err, driver.ErrRevisionNotFound):
		writeError(w, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, lease.ErrLeaseExpired):
		writeError(w, http.StatusGone, "lease_expired", err.Error())
	case errors.Is(err, driver.ErrRepoExists), errors.Is(err, driver.ErrBranchExists):
		writeError(w, http.StatusConflict, "already_exists", err.Error())
	case errors.Is(err, lease.ErrInvalidArgument), errors.Is(err, checkpoint.ErrInvalidArgument),
		errors.Is(err, repometa.ErrInvalidArgument),
		errors.Is(err, driver.ErrInvalidArgument), errors.Is(err, gitbridge.ErrInvalidArgument),
		errors.Is(err, gitbridge.ErrInvalidPolicy), errors.Is(err, gitbridge.ErrForbiddenBranch),
		errors.Is(err, gitbridge.ErrInvalidMountPath), errors.Is(err, gitbridge.ErrOverlappingMounts):
		writeError(w, http.StatusBadRequest, "invalid_argument", err.Error())
	default:
		writeError(w, http.StatusInternalServerError, "internal_error", err.Error())
	}
}
