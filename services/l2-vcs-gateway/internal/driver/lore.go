package driver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// CommandRunner executes external CLI commands. Injected to enable deterministic testing.
type CommandRunner interface {
	Run(ctx context.Context, workdir string, env []string, name string, args ...string) (stdout []byte, stderr []byte, err error)
}

// ExecCommandRunner runs real OS processes via os/exec.
type ExecCommandRunner struct{}

// Run executes the requested binary with inherited + additional environment variables.
func (ExecCommandRunner) Run(ctx context.Context, workdir string, env []string, name string, args ...string) ([]byte, []byte, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	if workdir != "" {
		cmd.Dir = workdir
	}
	if len(env) > 0 {
		cmd.Env = append(os.Environ(), env...)
	}
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	err := cmd.Run()
	return outBuf.Bytes(), errBuf.Bytes(), err
}

// LoreConfig configures the LoreDriver CLI/API adapter.
type LoreConfig struct {
	BinaryPath    string        // Path to `lore` binary (defaults to "lore")
	ServerURL     string        // e.g. "lores://127.0.0.1:41337"
	HTTPURL       string        // e.g. "http://127.0.0.1:41339"
	WorkspaceRoot string        // Root directory for managed temporary/cached workspaces
	AuthToken     string        // Optional bearer/OIDC token passed via env
	Runner        CommandRunner // Optional custom command runner (defaults to ExecCommandRunner)
}

// LoreDriver wraps the EpicGames/lore CLI (`lore`) to fulfill VcsDriver.
// Underlying Lore locks are treated as advisory; hard enforcement is guaranteed by
// the L2 LeaseManager before CommitRevision is invoked.
type LoreDriver struct {
	cfg    LoreConfig
	runner CommandRunner
}

// NewLoreDriver creates a configured LoreDriver.
func NewLoreDriver(cfg LoreConfig) *LoreDriver {
	if cfg.BinaryPath == "" {
		cfg.BinaryPath = "lore"
	}
	if cfg.ServerURL == "" {
		cfg.ServerURL = "lores://127.0.0.1:41337"
	}
	if cfg.HTTPURL == "" {
		cfg.HTTPURL = "http://127.0.0.1:41339"
	}
	if cfg.WorkspaceRoot == "" {
		cfg.WorkspaceRoot = filepath.Join(os.TempDir(), "exorig-lore-workspaces")
	}
	runner := cfg.Runner
	if runner == nil {
		runner = ExecCommandRunner{}
	}
	return &LoreDriver{
		cfg:    cfg,
		runner: runner,
	}
}

func (d *LoreDriver) repoURI(tenantID, repoID string) string {
	base := strings.TrimRight(d.cfg.ServerURL, "/")
	return fmt.Sprintf("%s/%s/%s", base, sanitizeSegment(tenantID), sanitizeSegment(repoID))
}

func (d *LoreDriver) workspacePath(tenantID, repoID, branch string) string {
	return filepath.Join(d.cfg.WorkspaceRoot, sanitizeSegment(tenantID), sanitizeSegment(repoID), sanitizeSegment(branch))
}

func (d *LoreDriver) baseEnv(tenantID string) []string {
	env := []string{
		"LORE_SERVER_URL=" + d.cfg.ServerURL,
		"LORE_HTTP_URL=" + d.cfg.HTTPURL,
		"EXORIG_TENANT_ID=" + tenantID,
	}
	if d.cfg.AuthToken != "" {
		env = append(env, "LORE_AUTH_TOKEN="+d.cfg.AuthToken)
	}
	return env
}

func (d *LoreDriver) runLore(ctx context.Context, workdir, tenantID string, args ...string) (string, error) {
	stdout, stderr, err := d.runner.Run(ctx, workdir, d.baseEnv(tenantID), d.cfg.BinaryPath, args...)
	if err != nil {
		return strings.TrimSpace(string(stdout)), fmt.Errorf("lore %s failed: %w (stderr: %s)", strings.Join(args, " "), err, strings.TrimSpace(string(stderr)))
	}
	return strings.TrimSpace(string(stdout)), nil
}

// InitRepo initializes a tenant-scoped repository on the Lore server.
func (d *LoreDriver) InitRepo(ctx context.Context, req InitRepoRequest) (*RepoInfo, error) {
	if req.TenantID == "" || req.RepoID == "" {
		return nil, fmt.Errorf("%w: tenant_id and repo_id are required", ErrInvalidArgument)
	}
	branch := req.DefaultBranch
	if branch == "" {
		branch = "main"
	}
	ws := d.workspacePath(req.TenantID, req.RepoID, branch)
	if err := os.MkdirAll(ws, 0o755); err != nil {
		return nil, fmt.Errorf("create workspace dir: %w", err)
	}
	uri := d.repoURI(req.TenantID, req.RepoID)
	out, err := d.runLore(ctx, ws, req.TenantID, "init", "--remote", uri, "--branch", branch)
	if err != nil {
		return nil, err
	}
	rev := parseRevision(out)
	if rev == "" {
		rev = "rev-0"
	}
	return &RepoInfo{
		TenantID:      req.TenantID,
		RepoID:        req.RepoID,
		DefaultBranch: branch,
		HeadRevision:  rev,
		CreatedAt:     time.Now().UTC(),
	}, nil
}

// CreateBranch creates a lightweight Lore branch.
func (d *LoreDriver) CreateBranch(ctx context.Context, req CreateBranchRequest) (*BranchInfo, error) {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, and branch are required", ErrInvalidArgument)
	}
	fromBranch := req.FromBranch
	if fromBranch == "" {
		fromBranch = "main"
	}
	ws := d.workspacePath(req.TenantID, req.RepoID, fromBranch)
	if err := os.MkdirAll(ws, 0o755); err != nil {
		return nil, err
	}
	args := []string{"branch", "create", req.Branch, "--remote", d.repoURI(req.TenantID, req.RepoID)}
	if req.FromRev != "" {
		args = append(args, "--revision", req.FromRev)
	} else {
		args = append(args, "--from", fromBranch)
	}
	out, err := d.runLore(ctx, ws, req.TenantID, args...)
	if err != nil {
		return nil, err
	}
	rev := parseRevision(out)
	if rev == "" {
		rev = req.FromRev
	}
	return &BranchInfo{
		TenantID:     req.TenantID,
		RepoID:       req.RepoID,
		Branch:       req.Branch,
		HeadRevision: rev,
		UpdatedAt:    time.Now().UTC(),
	}, nil
}

// SyncWorkspace hydrates a workspace from Lore, supporting on-demand sparse hydration paths.
func (d *LoreDriver) SyncWorkspace(ctx context.Context, req SyncWorkspaceRequest) (*SyncResult, error) {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" || req.WorkspaceDir == "" {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, branch, and workspace_dir are required", ErrInvalidArgument)
	}
	if err := os.MkdirAll(req.WorkspaceDir, 0o755); err != nil {
		return nil, err
	}
	args := []string{"sync", "--remote", d.repoURI(req.TenantID, req.RepoID), "--branch", req.Branch}
	if req.Revision != "" {
		args = append(args, "--revision", req.Revision)
	}
	for _, p := range req.SparsePaths {
		if clean := cleanRelPath(p); clean != "" {
			args = append(args, "--path", clean)
		}
	}
	out, err := d.runLore(ctx, req.WorkspaceDir, req.TenantID, args...)
	if err != nil {
		return nil, err
	}
	hydrated, _ := listRelativeFiles(req.WorkspaceDir)
	rev := parseRevision(out)
	if rev == "" {
		rev = req.Revision
	}
	return &SyncResult{
		Revision:      rev,
		HydratedPaths: hydrated,
		WorkspaceDir:  req.WorkspaceDir,
	}, nil
}

// CommitRevision writes staged changes and creates a Lore revision on the target branch.
func (d *LoreDriver) CommitRevision(ctx context.Context, req CommitRevisionRequest) (*CommitResult, error) {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, and branch are required", ErrInvalidArgument)
	}
	ws := req.WorkspaceDir
	if ws == "" {
		ws = d.workspacePath(req.TenantID, req.RepoID, req.Branch)
	}
	if err := os.MkdirAll(ws, 0o755); err != nil {
		return nil, err
	}
	changed := make([]string, 0, len(req.Files)+len(req.Deletes))
	for rel, content := range req.Files {
		clean := cleanRelPath(rel)
		if clean == "" {
			return nil, fmt.Errorf("%w: invalid file path %q", ErrInvalidArgument, rel)
		}
		full := filepath.Join(ws, filepath.FromSlash(clean))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			return nil, err
		}
		if err := os.WriteFile(full, content, 0o644); err != nil {
			return nil, err
		}
		changed = append(changed, clean)
	}
	for _, rel := range req.Deletes {
		clean := cleanRelPath(rel)
		if clean == "" {
			continue
		}
		full := filepath.Join(ws, filepath.FromSlash(clean))
		if err := os.Remove(full); err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		changed = append(changed, clean)
	}
	sort.Strings(changed)

	msg := req.Message
	if msg == "" {
		msg = "exorig automated commit"
	}
	args := []string{"commit", "--branch", req.Branch, "--message", msg}
	if req.Author != "" {
		args = append(args, "--author", req.Author)
	}
	out, err := d.runLore(ctx, ws, req.TenantID, args...)
	if err != nil {
		return nil, err
	}
	rev := parseRevision(out)
	if rev == "" {
		rev = fmt.Sprintf("lore-%d", time.Now().UTC().UnixNano())
	}
	return &CommitResult{
		Revision:     rev,
		Branch:       req.Branch,
		ChangedPaths: changed,
		CommittedAt:  time.Now().UTC(),
	}, nil
}

// Lock invokes `lore lock lock --branch <branch> <paths...>` to mirror locks onto Lore.
func (d *LoreDriver) Lock(ctx context.Context, req DriverLockRequest) (*DriverLockInfo, error) {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" || len(req.Paths) == 0 {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, branch, and at least one path are required", ErrInvalidArgument)
	}
	ws := d.workspacePath(req.TenantID, req.RepoID, req.Branch)
	if err := os.MkdirAll(ws, 0o755); err != nil {
		return nil, err
	}
	args := []string{"lock", "lock", "--branch", req.Branch}
	for _, p := range req.Paths {
		args = append(args, cleanRelPath(p))
	}
	if _, err := d.runLore(ctx, ws, req.TenantID, args...); err != nil {
		return nil, err
	}
	return &DriverLockInfo{
		Branch:    req.Branch,
		Path:      cleanRelPath(req.Paths[0]),
		Owner:     req.Owner,
		Reason:    req.Reason,
		Advisory:  true,
		CreatedAt: time.Now().UTC(),
	}, nil
}

// Unlock invokes `lore lock unlock --branch <branch> <paths...>`.
func (d *LoreDriver) Unlock(ctx context.Context, req DriverUnlockRequest) error {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" || len(req.Paths) == 0 {
		return fmt.Errorf("%w: tenant_id, repo_id, branch, and at least one path are required", ErrInvalidArgument)
	}
	ws := d.workspacePath(req.TenantID, req.RepoID, req.Branch)
	if err := os.MkdirAll(ws, 0o755); err != nil {
		return err
	}
	args := []string{"lock", "unlock", "--branch", req.Branch}
	if req.Force {
		args = append(args, "--force")
	}
	for _, p := range req.Paths {
		args = append(args, cleanRelPath(p))
	}
	_, err := d.runLore(ctx, ws, req.TenantID, args...)
	return err
}

// LockStatus queries Lore advisory lock state via `lore lock query --branch <branch>` (or `status`).
func (d *LoreDriver) LockStatus(ctx context.Context, req DriverLockStatusRequest) ([]DriverLockInfo, error) {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, and branch are required", ErrInvalidArgument)
	}
	ws := d.workspacePath(req.TenantID, req.RepoID, req.Branch)
	if err := os.MkdirAll(ws, 0o755); err != nil {
		return nil, err
	}
	var args []string
	if len(req.Paths) > 0 {
		args = []string{"lock", "query", "--branch", req.Branch}
		for _, p := range req.Paths {
			args = append(args, cleanRelPath(p))
		}
	} else {
		args = []string{"lock", "status", "--branch", req.Branch}
	}
	out, err := d.runLore(ctx, ws, req.TenantID, args...)
	if err != nil {
		return nil, err
	}
	return parseLoreLocks(req.Branch, out), nil
}

// ExportTree hydrates a clean revision/branch snapshot into DestDir.
func (d *LoreDriver) ExportTree(ctx context.Context, req ExportTreeRequest) (*ExportTreeResult, error) {
	if req.TenantID == "" || req.RepoID == "" || req.DestDir == "" {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, and dest_dir are required", ErrInvalidArgument)
	}
	branch := req.Branch
	if branch == "" {
		branch = "main"
	}
	syncRes, err := d.SyncWorkspace(ctx, SyncWorkspaceRequest{
		TenantID:     req.TenantID,
		RepoID:       req.RepoID,
		Branch:       branch,
		Revision:     req.Revision,
		WorkspaceDir: req.DestDir,
	})
	if err != nil {
		return nil, err
	}
	return &ExportTreeResult{
		Revision:      syncRes.Revision,
		DestDir:       req.DestDir,
		ExportedPaths: syncRes.HydratedPaths,
	}, nil
}

// ImportTree copies files from SourceDir into the branch workspace and commits a new Lore revision.
func (d *LoreDriver) ImportTree(ctx context.Context, req ImportTreeRequest) (*ImportTreeResult, error) {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" || req.SourceDir == "" {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, branch, and source_dir are required", ErrInvalidArgument)
	}
	ws := d.workspacePath(req.TenantID, req.RepoID, req.Branch)
	if err := os.MkdirAll(ws, 0o755); err != nil {
		return nil, err
	}
	imported, err := copyTreeSkippingVCS(req.SourceDir, ws)
	if err != nil {
		return nil, err
	}
	commitRes, err := d.CommitRevision(ctx, CommitRevisionRequest{
		TenantID:     req.TenantID,
		RepoID:       req.RepoID,
		Branch:       req.Branch,
		WorkspaceDir: ws,
		Message:      req.Message,
		Author:       req.Author,
		Metadata:     req.Metadata,
	})
	if err != nil {
		return nil, err
	}
	return &ImportTreeResult{
		Revision:      commitRes.Revision,
		Branch:        req.Branch,
		ImportedPaths: imported,
	}, nil
}

var revPattern = regexp.MustCompile(`(?i)(?:revision|rev|commit)[:=\s]+([a-zA-Z0-9._-]+)`)

func parseRevision(out string) string {
	out = strings.TrimSpace(out)
	if out == "" {
		return ""
	}
	var jsonResp struct {
		Revision string `json:"revision"`
	}
	if err := json.Unmarshal([]byte(out), &jsonResp); err == nil && jsonResp.Revision != "" {
		return jsonResp.Revision
	}
	if m := revPattern.FindStringSubmatch(out); len(m) == 2 {
		return m[1]
	}
	fields := strings.Fields(out)
	if len(fields) == 1 {
		return fields[0]
	}
	return ""
}

func parseLoreLocks(branch, out string) []DriverLockInfo {
	out = strings.TrimSpace(out)
	if out == "" {
		return nil
	}
	var jsonLocks []DriverLockInfo
	if err := json.Unmarshal([]byte(out), &jsonLocks); err == nil {
		for i := range jsonLocks {
			if jsonLocks[i].Branch == "" {
				jsonLocks[i].Branch = branch
			}
			jsonLocks[i].Advisory = true
		}
		return jsonLocks
	}
	var locks []DriverLockInfo
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.Fields(line)
		info := DriverLockInfo{
			Branch:   branch,
			Path:     cleanRelPath(parts[0]),
			Advisory: true,
		}
		if len(parts) > 1 {
			info.Owner = parts[1]
		}
		locks = append(locks, info)
	}
	return locks
}

var segSanitizer = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)

func sanitizeSegment(s string) string {
	clean := segSanitizer.ReplaceAllString(strings.TrimSpace(s), "_")
	if clean == "" || clean == "." || clean == ".." {
		return "default"
	}
	return clean
}

func cleanRelPath(p string) string {
	p = strings.ReplaceAll(strings.TrimSpace(p), "\\", "/")
	p = strings.TrimPrefix(p, "/")
	if p == "" {
		return ""
	}
	cleaned := filepath.ToSlash(filepath.Clean(p))
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return ""
	}
	return cleaned
}

func listRelativeFiles(root string) ([]string, error) {
	var paths []string
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if d.Name() == ".git" || d.Name() == ".lore" {
				return filepath.SkipDir
			}
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		paths = append(paths, filepath.ToSlash(rel))
		return nil
	})
	sort.Strings(paths)
	return paths, err
}

func copyTreeSkippingVCS(srcDir, dstDir string) ([]string, error) {
	var copied []string
	err := filepath.WalkDir(srcDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(srcDir, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		if d.IsDir() {
			if d.Name() == ".git" || d.Name() == ".lore" {
				return filepath.SkipDir
			}
			return os.MkdirAll(filepath.Join(dstDir, rel), 0o755)
		}
		dstPath := filepath.Join(dstDir, rel)
		if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
			return err
		}
		if err := copyFile(path, dstPath); err != nil {
			return err
		}
		copied = append(copied, filepath.ToSlash(rel))
		return nil
	})
	sort.Strings(copied)
	return copied, err
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	info, err := in.Stat()
	if err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, info.Mode().Perm())
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}
