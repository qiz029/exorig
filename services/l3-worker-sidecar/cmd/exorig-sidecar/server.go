package main

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/exorig/l3-worker-sidecar/internal/acpbridge"
	"github.com/exorig/l3-worker-sidecar/internal/creds"
	"github.com/exorig/l3-worker-sidecar/internal/gui"
	"github.com/exorig/l3-worker-sidecar/internal/snapshot"
	"github.com/exorig/l3-worker-sidecar/internal/workspace"
)

// credentialRuntimeState stores dynamically injected credential env vars and cleanup hooks
// for the sidecar lifetime. Secret values are never logged or returned in HTTP responses.
type credentialRuntimeState struct {
	mu       sync.RWMutex
	envMap   map[string]string
	injected []*creds.InjectedCredentials
	homeDir  string
}

func resolveEffectiveSidecarHomeDir(explicitOverride string) string {
	if trimmed := strings.TrimSpace(explicitOverride); trimmed != "" {
		return trimmed
	}
	if envHome := strings.TrimSpace(os.Getenv("EXORIG_USER_HOME")); envHome != "" {
		return envHome
	}
	home, _ := os.UserHomeDir()
	if runtime.GOOS == "windows" {
		lower := strings.ToLower(home)
		if home == "" || strings.Contains(lower, "systemprofile") {
			adminHome := `C:\Users\Administrator`
			if info, err := os.Stat(adminHome); err == nil && info.IsDir() {
				return adminHome
			}
		}
	}
	return home
}

func newCredentialRuntimeState(homeDir string) *credentialRuntimeState {
	resolvedHome := resolveEffectiveSidecarHomeDir(homeDir)
	envMap := make(map[string]string)
	// On Windows, if running under SYSTEM (systemprofile fallback), ensure agent subprocesses
	// share C:\Users\Administrator so credentials, MCP configs, and interactive desktop shells align.
	if runtime.GOOS == "windows" && resolvedHome != "" {
		if sysHome, err := os.UserHomeDir(); err == nil && !strings.EqualFold(sysHome, resolvedHome) {
			envMap["USERPROFILE"] = resolvedHome
			envMap["HOME"] = resolvedHome
			envMap["CODEX_HOME"] = filepath.Join(resolvedHome, ".codex")
		}
	}
	return &credentialRuntimeState{
		envMap:  envMap,
		homeDir: resolvedHome,
	}
}

func (s *credentialRuntimeState) Inject(p creds.Payload) (*creds.InjectedCredentials, error) {
	if s.homeDir != "" && p.HomeDir == "" {
		p.HomeDir = s.homeDir
	}
	ic, err := creds.Inject(p)
	if err != nil {
		return nil, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	for _, kv := range ic.Env {
		if k, v, ok := strings.Cut(kv, "="); ok && k != "" {
			s.envMap[k] = v
		}
	}
	s.injected = append(s.injected, ic)
	return ic, nil
}

func (s *credentialRuntimeState) SetBoardEnv(env map[string]string) []string {
	allowed := map[string]bool{
		"EXORIG_BOARD_API_URL":   true,
		"EXORIG_HUB_URL":         true,
		"EXORIG_BOARD_TOKEN":     true,
		"EXORIG_PROJECT_ID":      true,
		"EXORIG_WORKER_ID":       true,
		"EXORIG_WORKER_ROLE":     true,
		"EXORIG_DEADLINE_AT":     true,
		"EXORIG_TTL_MAX_MINUTES": true,
	}
	s.mu.Lock()
	var keys []string
	for k, v := range env {
		key := strings.TrimSpace(k)
		val := strings.TrimSpace(v)
		if !allowed[key] || val == "" {
			continue
		}
		s.envMap[key] = val
		keys = append(keys, key)
	}
	var exportLines []string
	var psLines []string
	for _, key := range []string{
		"EXORIG_BOARD_API_URL",
		"EXORIG_HUB_URL",
		"EXORIG_BOARD_TOKEN",
		"EXORIG_PROJECT_ID",
		"EXORIG_WORKER_ID",
		"EXORIG_WORKER_ROLE",
		"EXORIG_DEADLINE_AT",
		"EXORIG_TTL_MAX_MINUTES",
	} {
		if val, ok := s.envMap[key]; ok && val != "" {
			escaped := strings.ReplaceAll(val, "'", "'\"'\"'")
			exportLines = append(exportLines, fmt.Sprintf("export %s='%s'", key, escaped))
			psEscaped := strings.ReplaceAll(val, "'", "''")
			psLines = append(psLines, fmt.Sprintf("$env:%s = '%s'", key, psEscaped))
		}
	}
	homeDir := s.homeDir
	s.mu.Unlock()

	if len(keys) > 0 && len(exportLines) > 0 {
		content := strings.Join(exportLines, "\n") + "\n"
		// Best-effort persist for login/interactive shells inside container (ignore permission errors)
		if runtime.GOOS != "windows" {
			_ = os.WriteFile("/etc/profile.d/exorig-board.sh", []byte(content), 0o600)
		}
		targetHome := homeDir
		if targetHome == "" {
			targetHome, _ = os.UserHomeDir()
		}
		if targetHome != "" {
			_ = os.WriteFile(filepath.Join(targetHome, ".exorig-board.env"), []byte(content), 0o600)
			if runtime.GOOS == "windows" && len(psLines) > 0 {
				psContent := strings.Join(psLines, "\r\n") + "\r\n"
				_ = os.WriteFile(filepath.Join(targetHome, ".exorig-board.ps1"), []byte(psContent), 0o600)
			}
		}
	}
	return keys
}

func (s *credentialRuntimeState) Env() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]string, 0, len(s.envMap))
	for k, v := range s.envMap {
		out = append(out, k+"="+v)
	}
	return out
}

func (s *credentialRuntimeState) Files() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var out []string
	for _, ic := range s.injected {
		out = append(out, ic.Files...)
	}
	return out
}

func (s *credentialRuntimeState) HomeDir() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.homeDir
}

func (s *credentialRuntimeState) GetEnv(key string) string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.envMap[key]
}

// Cleanup securely zero-fills and removes all injected 0600 credential files and clears env memory.
func (s *credentialRuntimeState) Cleanup() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, ic := range s.injected {
		_ = ic.Cleanup()
	}
	s.injected = nil
	for k := range s.envMap {
		delete(s.envMap, k)
	}
}

type sidecarServer struct {
	cfg              serveConfig
	credState        *credentialRuntimeState
	bootstrapper     *workspace.Bootstrapper
	artifactUploader *workspace.ArtifactUploader
	bridge           *acpbridge.Bridge
	guiCtrl          gui.Controller
	httpClient       *http.Client
	mux              *http.ServeMux
}

func (cfg serveConfig) resolvedStateDir() string {
	if s := strings.TrimSpace(cfg.StateDir); s != "" {
		return s
	}
	if s := strings.TrimSpace(cfg.ScratchDir); s != "" {
		return filepath.Join(s, "state")
	}
	return ""
}

func newSidecarServer(cfg serveConfig, homeDirOverride string, httpClient *http.Client) (*sidecarServer, error) {
	credState := newCredentialRuntimeState(homeDirOverride)
	bridge, err := acpbridge.New(acpbridge.Config{
		Profile:          cfg.Profile,
		Command:          cfg.AdapterCmd,
		WorkDir:          cfg.WorkspaceDir,
		StateDir:         cfg.resolvedStateDir(),
		AuthToken:        cfg.AuthToken,
		ExtraEnvProvider: credState.Env,
	})
	if err != nil {
		return nil, fmt.Errorf("init acp bridge: %w", err)
	}

	s := &sidecarServer{
		cfg:              cfg,
		credState:        credState,
		bootstrapper:     workspace.NewBootstrapper(cfg.WorkspaceDir),
		artifactUploader: workspace.NewArtifactUploader(cfg.WorkspaceDir, cfg.ScratchDir, httpClient),
		bridge:           bridge,
		guiCtrl:          gui.NewController(),
		httpClient:       httpClient,
		mux:              http.NewServeMux(),
	}
	s.registerRoutes()
	return s, nil
}

func (s *sidecarServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mux.ServeHTTP(w, r)
}

func (s *sidecarServer) Cleanup() {
	if s.bridge != nil {
		s.bridge.Close()
	}
	s.credState.Cleanup()
}

func (s *sidecarServer) registerRoutes() {
	// Public health check (unauthenticated for Modal/ALB/Docker readiness probes).
	s.mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		writeJSONResponse(w, http.StatusOK, map[string]any{
			"status":       "ok",
			"service":      "exorig-sidecar",
			"mode":         s.cfg.Mode,
			"workspace":    s.cfg.WorkspaceDir,
			"scratch":      s.cfg.ScratchDir,
			"capabilities": s.guiCtrl.Capabilities(),
		})
	})

	// Bearer-protected endpoints.
	s.mux.Handle("/acp", s.requireBearer(s.bridge, true))
	s.mux.Handle("/sessions/", s.requireBearer(http.HandlerFunc(s.handleSessionGet), false))
	s.mux.Handle("/credentials", s.requireBearer(http.HandlerFunc(s.handleCredentials), false))
	s.mux.Handle("/ttl", s.requireBearer(http.HandlerFunc(s.handleTTL), false))
	s.mux.Handle("/mcp/sync", s.requireBearer(http.HandlerFunc(s.handleMcpSync), false))
	s.mux.Handle("/workspace/bootstrap", s.requireBearer(http.HandlerFunc(s.handleWorkspaceBootstrap), false))
	s.mux.Handle("/workspace/push", s.requireBearer(http.HandlerFunc(s.handleWorkspacePush), false))
	s.mux.Handle("/workspace/unpushed", s.requireBearer(http.HandlerFunc(s.handleWorkspaceUnpushed), false))
	s.mux.Handle("/workspace/sync", s.requireBearer(http.HandlerFunc(s.handleWorkspaceSync), false))
	s.mux.Handle("/artifacts/upload", s.requireBearer(http.HandlerFunc(s.handleArtifactsUpload), false))
	s.mux.Handle("/artifacts/list-dir", s.requireBearer(http.HandlerFunc(s.handleArtifactsListDir), false))
	s.mux.Handle("/snapshot/upload", s.requireBearer(http.HandlerFunc(s.handleSnapshotUpload), false))
	s.mux.Handle("/snapshot/restore", s.requireBearer(http.HandlerFunc(s.handleSnapshotRestore), false))
}

func (s *sidecarServer) requireBearer(next http.Handler, allowQueryToken bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.cfg.AuthToken == "" {
			next.ServeHTTP(w, r)
			return
		}
		var presented string
		if authHeader := r.Header.Get("Authorization"); strings.HasPrefix(authHeader, "Bearer ") {
			presented = strings.TrimSpace(strings.TrimPrefix(authHeader, "Bearer "))
		} else if allowQueryToken {
			presented = strings.TrimSpace(r.URL.Query().Get("token"))
		}
		if presented == "" || subtle.ConstantTimeCompare([]byte(presented), []byte(s.cfg.AuthToken)) != 1 {
			writeJSONError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next.ServeHTTP(w, r)
	})
}

type credentialsRequest struct {
	Provider       string            `json:"provider"`
	AuthMode       string            `json:"auth_mode"`
	SecretPayload  string            `json:"secret_payload"`
	SecretValue    string            `json:"secret_value,omitempty"`
	AuthBundleJSON string            `json:"auth_bundle_json,omitempty"`
	BoardEnv       map[string]string `json:"board_env,omitempty"`
}

func (s *sidecarServer) handleCredentials(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req credentialsRequest
	if err := decodeRequestJSON(r, &req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON request body")
		return
	}

	var boardEnvKeys []string
	if len(req.BoardEnv) > 0 {
		boardEnvKeys = s.credState.SetBoardEnv(req.BoardEnv)
		if deadline := strings.TrimSpace(req.BoardEnv["EXORIG_DEADLINE_AT"]); deadline != "" {
			ttlMax, _ := strconv.Atoi(strings.TrimSpace(req.BoardEnv["EXORIG_TTL_MAX_MINUTES"]))
			s.writeTTLFiles(ttlRequest{
				DeadlineAt:    deadline,
				TTLMaxMinutes: ttlMax,
			})
		}
	}

	// Allow board_env-only injection without provider credentials
	if strings.TrimSpace(req.Provider) == "" && len(boardEnvKeys) > 0 {
		writeJSONResponse(w, http.StatusOK, map[string]any{
			"status":         "injected",
			"board_env_keys": boardEnvKeys,
		})
		return
	}

	secret := req.SecretPayload
	if secret == "" {
		secret = req.SecretValue
	}
	payload := creds.Payload{
		Provider:       creds.Provider(strings.ToLower(strings.TrimSpace(req.Provider))),
		AuthMode:       creds.AuthMode(strings.ToLower(strings.TrimSpace(req.AuthMode))),
		SecretValue:    secret,
		AuthBundleJSON: req.AuthBundleJSON,
	}

	ic, err := s.credState.Inject(payload)
	if err != nil {
		// Never include secret values in error responses.
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}

	resp := map[string]any{
		"status":        "injected",
		"provider":      payload.Provider,
		"auth_mode":     payload.AuthMode,
		"env_keys":      ic.EnvKeys(),
		"files_written": len(ic.Files),
	}
	if len(boardEnvKeys) > 0 {
		resp["board_env_keys"] = boardEnvKeys
	}
	writeJSONResponse(w, http.StatusOK, resp)
}

type ttlRequest struct {
	DeadlineAt       string `json:"deadline_at"`
	TTLMaxMinutes    int    `json:"ttl_max_minutes,omitempty"`
	WarningActive    bool   `json:"warning_active,omitempty"`
	RemainingMinutes int    `json:"remaining_minutes,omitempty"`
	Message          string `json:"message,omitempty"`
}

type ttlFileRecord struct {
	DeadlineAt       string `json:"deadline_at"`
	TTLMaxMinutes    int    `json:"ttl_max_minutes,omitempty"`
	WarningActive    bool   `json:"warning_active"`
	RemainingMinutes int    `json:"remaining_minutes,omitempty"`
	Message          string `json:"message,omitempty"`
	UpdatedAt        string `json:"updated_at"`
}

func atomicWriteFile(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".ttl-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func (s *sidecarServer) writeTTLFiles(req ttlRequest) []string {
	rec := ttlFileRecord{
		DeadlineAt:       strings.TrimSpace(req.DeadlineAt),
		TTLMaxMinutes:    req.TTLMaxMinutes,
		WarningActive:    req.WarningActive,
		RemainingMinutes: req.RemainingMinutes,
		Message:          strings.TrimSpace(req.Message),
		UpdatedAt:        time.Now().UTC().Format(time.RFC3339),
	}
	raw, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return nil
	}
	raw = append(raw, '\n')

	var written []string
	stateDir := s.cfg.resolvedStateDir()
	if stateDir == "" {
		stateDir = "/state"
	}
	statePath := filepath.Join(stateDir, "ttl.json")
	if err := atomicWriteFile(statePath, raw, 0o644); err == nil {
		written = append(written, statePath)
	}
	homeDir := s.credState.HomeDir()
	if homeDir == "" {
		homeDir, _ = os.UserHomeDir()
	}
	if homeDir != "" {
		homePath := filepath.Join(homeDir, ".exorig-ttl.json")
		if err := atomicWriteFile(homePath, raw, 0o644); err == nil {
			written = append(written, homePath)
		}
	}
	return written
}

func (s *sidecarServer) handleTTL(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req ttlRequest
	if err := decodeRequestJSON(r, &req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON request body")
		return
	}
	req.DeadlineAt = strings.TrimSpace(req.DeadlineAt)
	if req.DeadlineAt == "" {
		writeJSONError(w, http.StatusBadRequest, "deadline_at is required")
		return
	}

	envUpdate := map[string]string{
		"EXORIG_DEADLINE_AT": req.DeadlineAt,
	}
	if req.TTLMaxMinutes > 0 {
		envUpdate["EXORIG_TTL_MAX_MINUTES"] = strconv.Itoa(req.TTLMaxMinutes)
	}
	s.credState.SetBoardEnv(envUpdate)
	paths := s.writeTTLFiles(req)

	writeJSONResponse(w, http.StatusOK, map[string]any{
		"status":         "updated",
		"deadline_at":    req.DeadlineAt,
		"ttl_max_minutes": req.TTLMaxMinutes,
		"warning_active": req.WarningActive,
		"paths":          paths,
	})
}

type workspaceBootstrapRequest struct {
	workspace.BootstrapRequest
	RemoteMcpServers []RemoteMcpConfig `json:"remote_mcp_servers,omitempty"`
	BoardToken       string            `json:"board_token,omitempty"`
}

type mcpSyncRequest struct {
	RemoteMcpServers []RemoteMcpConfig `json:"remote_mcp_servers"`
	BoardToken       string            `json:"board_token,omitempty"`
}

func (s *sidecarServer) resolveBoardToken(explicit string) string {
	if tok := strings.TrimSpace(explicit); tok != "" {
		return tok
	}
	if tok := strings.TrimSpace(s.credState.GetEnv("EXORIG_BOARD_TOKEN")); tok != "" {
		return tok
	}
	return strings.TrimSpace(os.Getenv("EXORIG_BOARD_TOKEN"))
}

func (s *sidecarServer) resolveHomeDir() string {
	if h := strings.TrimSpace(s.credState.HomeDir()); h != "" {
		return h
	}
	h, _ := os.UserHomeDir()
	return h
}

func (s *sidecarServer) handleMcpSync(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req mcpSyncRequest
	if err := decodeRequestJSON(r, &req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON request body")
		return
	}
	normalized := normalizeRemoteMcpConfigs(req.RemoteMcpServers)
	boardToken := s.resolveBoardToken(req.BoardToken)
	if err := syncRemoteMcpConfigs(s.resolveHomeDir(), normalized, boardToken); err != nil {
		writeJSONError(w, http.StatusInternalServerError, err.Error())
		return
	}
	names := make([]string, 0, len(normalized))
	for _, srv := range normalized {
		names = append(names, srv.Name)
	}
	writeJSONResponse(w, http.StatusOK, map[string]any{
		"status":  "synced",
		"count":   len(names),
		"servers": names,
	})
}

func (s *sidecarServer) handleWorkspaceBootstrap(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req workspaceBootstrapRequest
	if err := decodeRequestJSON(r, &req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON request body")
		return
	}

	res, err := s.bootstrapper.Bootstrap(r.Context(), req.BootstrapRequest)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, workspace.ErrInvalidMountPath) || errors.Is(err, workspace.ErrInvalidRepo) {
			status = http.StatusBadRequest
		}
		writeJSONError(w, status, err.Error())
		return
	}
	if req.RemoteMcpServers != nil {
		boardToken := s.resolveBoardToken(req.BoardToken)
		if syncErr := syncRemoteMcpConfigs(s.resolveHomeDir(), req.RemoteMcpServers, boardToken); syncErr != nil {
			writeJSONError(w, http.StatusInternalServerError, syncErr.Error())
			return
		}
	}
	writeJSONResponse(w, http.StatusOK, res)
}

func (s *sidecarServer) handleWorkspacePush(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req workspace.PushRequest
	if err := decodeRequestJSON(r, &req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON request body")
		return
	}

	res, err := s.bootstrapper.Push(r.Context(), req)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, workspace.ErrInvalidMountPath) || errors.Is(err, workspace.ErrInvalidRepo) {
			status = http.StatusBadRequest
		}
		writeJSONError(w, status, err.Error())
		return
	}
	writeJSONResponse(w, http.StatusOK, res)
}

func (s *sidecarServer) handleWorkspaceUnpushed(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	q := r.URL.Query()
	summary, err := s.bootstrapper.InspectUnpushed(
		r.Context(),
		strings.TrimSpace(q.Get("alias")),
		strings.TrimSpace(q.Get("mount_path")),
		strings.TrimSpace(q.Get("default_branch")),
	)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, workspace.ErrInvalidMountPath) || errors.Is(err, workspace.ErrInvalidRepo) {
			status = http.StatusBadRequest
		}
		writeJSONError(w, status, err.Error())
		return
	}
	writeJSONResponse(w, http.StatusOK, summary)
}

func (s *sidecarServer) handleWorkspaceSync(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req workspace.SyncRequest
	if err := decodeRequestJSON(r, &req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON request body")
		return
	}

	res, err := s.bootstrapper.Sync(r.Context(), req)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, workspace.ErrInvalidMountPath) || errors.Is(err, workspace.ErrInvalidRepo) {
			status = http.StatusBadRequest
		}
		writeJSONError(w, status, err.Error())
		return
	}
	writeJSONResponse(w, http.StatusOK, res)
}

func (s *sidecarServer) handleSessionGet(w http.ResponseWriter, r *http.Request) {
	trimmed := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/sessions/"))
	if strings.HasSuffix(trimmed, "/cancel") {
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		sessionID := strings.TrimSpace(strings.TrimSuffix(trimmed, "/cancel"))
		if sessionID == "" || strings.Contains(sessionID, "/") {
			writeJSONError(w, http.StatusBadRequest, "invalid session id")
			return
		}
		res, ok := s.bridge.CancelSession(sessionID)
		if !ok {
			writeJSONError(w, http.StatusNotFound, "session not found")
			return
		}
		writeJSONResponse(w, http.StatusOK, res)
		return
	}

	if r.Method != http.MethodGet {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	sessionID := trimmed
	if sessionID == "" || strings.Contains(sessionID, "/") {
		writeJSONError(w, http.StatusBadRequest, "invalid session id")
		return
	}
	snap, ok := s.bridge.GetSessionSnapshot(sessionID)
	if !ok {
		writeJSONError(w, http.StatusNotFound, "session not found")
		return
	}
	writeJSONResponse(w, http.StatusOK, snap)
}

func (s *sidecarServer) handleArtifactsUpload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req workspace.ArtifactUploadRequest
	if err := decodeRequestJSON(r, &req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON request body")
		return
	}

	res, err := s.artifactUploader.Upload(r.Context(), req)
	if err != nil {
		status := http.StatusInternalServerError
		switch {
		case errors.Is(err, workspace.ErrArtifactNotFound):
			status = http.StatusNotFound
		case errors.Is(err, workspace.ErrArtifactTooLarge):
			status = http.StatusRequestEntityTooLarge
		case errors.Is(err, workspace.ErrArtifactPathEscape),
			errors.Is(err, workspace.ErrArtifactIsDirectory),
			errors.Is(err, workspace.ErrInvalidArtifactRequest):
			status = http.StatusBadRequest
		}
		writeJSONError(w, status, err.Error())
		return
	}
	writeJSONResponse(w, http.StatusOK, res)
}

func (s *sidecarServer) handleArtifactsListDir(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req workspace.ArtifactListDirRequest
	if err := decodeRequestJSON(r, &req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON request body")
		return
	}

	res, err := s.artifactUploader.ListDir(req.Dir, req.Extensions, req.MaxFiles)
	if err != nil {
		status := http.StatusInternalServerError
		switch {
		case errors.Is(err, workspace.ErrArtifactNotFound):
			status = http.StatusNotFound
		case errors.Is(err, workspace.ErrArtifactPathEscape),
			errors.Is(err, workspace.ErrInvalidArtifactRequest):
			status = http.StatusBadRequest
		}
		writeJSONError(w, status, err.Error())
		return
	}
	writeJSONResponse(w, http.StatusOK, res)
}

type snapshotUploadRequest struct {
	UploadURL    string `json:"upload_url"`
	StateDir     string `json:"state_dir,omitempty"`
	WorkspaceDir string `json:"workspace_dir,omitempty"`
}

func (s *sidecarServer) handleSnapshotUpload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req snapshotUploadRequest
	if err := decodeRequestJSON(r, &req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON request body")
		return
	}
	stateDir := strings.TrimSpace(req.StateDir)
	if stateDir == "" {
		stateDir = s.cfg.resolvedStateDir()
	}
	if stateDir == "" {
		stateDir = s.cfg.WorkspaceDir
	}
	wsDir := strings.TrimSpace(req.WorkspaceDir)
	if wsDir == "" {
		wsDir = s.cfg.WorkspaceDir
	}

	opts := snapshot.BundleOptions{
		StateDir:                stateDir,
		WorkspaceDir:            wsDir,
		HomeDir:                 s.credState.HomeDir(),
		ExcludedCredentialPaths: s.credState.Files(),
	}
	n, warnings, err := snapshot.UploadSnapshotBundlePresigned(r.Context(), s.httpClient, opts, req.UploadURL)
	if err != nil {
		status := http.StatusInternalServerError
		if strings.Contains(err.Error(), "invalid upload_url") || strings.Contains(err.Error(), "state_dir is required") {
			status = http.StatusBadRequest
		}
		writeJSONError(w, status, err.Error())
		return
	}
	resp := map[string]any{
		"status": "uploaded",
		"bytes":  n,
	}
	if len(warnings) > 0 {
		resp["warnings"] = warnings
	}
	writeJSONResponse(w, http.StatusOK, resp)
}

type snapshotRestoreRequest struct {
	DownloadURL  string `json:"download_url"`
	TargetDir    string `json:"target_dir,omitempty"`
	WorkspaceDir string `json:"workspace_dir,omitempty"`
}

func (s *sidecarServer) handleSnapshotRestore(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req snapshotRestoreRequest
	if err := decodeRequestJSON(r, &req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON request body")
		return
	}
	targetDir := strings.TrimSpace(req.TargetDir)
	if targetDir == "" {
		targetDir = s.cfg.resolvedStateDir()
	}
	if targetDir == "" {
		targetDir = s.cfg.WorkspaceDir
	}
	wsDir := strings.TrimSpace(req.WorkspaceDir)
	if wsDir == "" {
		wsDir = s.cfg.WorkspaceDir
	}

	opts := snapshot.BundleOptions{
		StateDir:                targetDir,
		WorkspaceDir:            wsDir,
		HomeDir:                 s.credState.HomeDir(),
		ExcludedCredentialPaths: s.credState.Files(),
	}
	res, err := snapshot.RestoreSnapshotBundlePresigned(r.Context(), s.httpClient, req.DownloadURL, opts)
	if err != nil {
		status := http.StatusInternalServerError
		if strings.Contains(err.Error(), "invalid download_url") || strings.Contains(err.Error(), "target_dir is required") {
			status = http.StatusBadRequest
		}
		writeJSONError(w, status, err.Error())
		return
	}
	resp := map[string]any{
		"status":          "restored",
		"extracted_files": res.ExtractedFiles,
	}
	if len(res.RestoredRepos) > 0 {
		resp["restored_repos"] = res.RestoredRepos
	}
	if len(res.Warnings) > 0 {
		resp["warnings"] = res.Warnings
	}
	writeJSONResponse(w, http.StatusOK, resp)
}

func decodeRequestJSON(r *http.Request, dst any) error {
	defer r.Body.Close()
	return json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(dst)
}

func writeJSONResponse(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	writeJSONResponse(w, status, map[string]string{"error": msg})
}
