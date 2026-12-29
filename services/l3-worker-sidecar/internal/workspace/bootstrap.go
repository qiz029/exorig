package workspace

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

var (
	ErrInvalidMountPath = errors.New("workspace: invalid mount_path")
	ErrInvalidRepo      = errors.New("workspace: invalid repository specification")
)

// RepoSpec defines a Git repository to clone/update into the worker workspace.
type RepoSpec struct {
	Alias         string `json:"alias"`
	CloneURL      string `json:"clone_url"`
	GitURL        string `json:"git_url,omitempty"`
	Branch        string `json:"branch,omitempty"`
	DefaultBranch string `json:"default_branch,omitempty"`
	MountPath     string `json:"mount_path,omitempty"`
	AuthToken     string `json:"auth_token,omitempty"` // Transient HTTPS token; never written to .git/config or logs
}

func (r RepoSpec) effectiveURL() string {
	if u := strings.TrimSpace(r.CloneURL); u != "" {
		return u
	}
	return strings.TrimSpace(r.GitURL)
}

func (r RepoSpec) effectiveBranch() string {
	if b := strings.TrimSpace(r.Branch); b != "" {
		return b
	}
	if b := strings.TrimSpace(r.DefaultBranch); b != "" {
		return b
	}
	return "main"
}

// BootstrapRequest configures cloning/updating 1..N repos into the worker workspace.
type BootstrapRequest struct {
	Repos        []RepoSpec `json:"repos"`
	GitUserName  string     `json:"git_user_name,omitempty"`
	GitUserEmail string     `json:"git_user_email,omitempty"`
}

// RepoResult reports the outcome of bootstrapping one repository.
type RepoResult struct {
	Alias     string `json:"alias"`
	MountPath string `json:"mount_path"`
	Branch    string `json:"branch"`
	HeadSHA   string `json:"head_sha"`
	Action    string `json:"action"` // "cloned" | "updated"
}

// BootstrapResult summarizes a workspace bootstrap operation.
type BootstrapResult struct {
	Status    string       `json:"status"`
	Workspace string       `json:"workspace"`
	Repos     []RepoResult `json:"repos"`
}

// GitExecFunc allows overriding git process execution in tests.
type GitExecFunc func(ctx context.Context, workdir string, args ...string) (stdout string, stderr string, err error)

// Bootstrapper clones and updates Git repositories strictly inside WorkspaceRoot.
type Bootstrapper struct {
	WorkspaceRoot string
	GitBinary     string
	GitExec       GitExecFunc
}

// NewBootstrapper creates a Bootstrapper rooted at workspaceRoot.
func NewBootstrapper(workspaceRoot string) *Bootstrapper {
	if strings.TrimSpace(workspaceRoot) == "" {
		workspaceRoot = "/workspace"
	}
	b := &Bootstrapper{
		WorkspaceRoot: workspaceRoot,
		GitBinary:     "git",
	}
	b.GitExec = b.defaultGitExec
	return b
}

// ResolveMountPath validates that mountPath stays strictly inside workspaceRoot
// (preventing path traversal and writes outside the workspace).
func ResolveMountPath(workspaceRoot, alias, rawMountPath string) (string, error) {
	absRoot, err := filepath.Abs(filepath.Clean(workspaceRoot))
	if err != nil {
		return "", fmt.Errorf("%w: resolve workspace root: %v", ErrInvalidMountPath, err)
	}

	raw := strings.TrimSpace(rawMountPath)
	if raw == "" {
		cleanAlias := sanitizeAlias(alias)
		if cleanAlias == "" {
			return "", fmt.Errorf("%w: either mount_path or alias is required", ErrInvalidMountPath)
		}
		raw = cleanAlias
	}

	// Reject any raw '..' traversal segments upfront.
	slashNormalized := strings.ReplaceAll(raw, "\\", "/")
	for _, seg := range strings.Split(slashNormalized, "/") {
		if seg == ".." {
			return "", fmt.Errorf("%w: traversal segment '..' is forbidden in %q", ErrInvalidMountPath, rawMountPath)
		}
	}

	var candidate string
	if filepath.IsAbs(raw) {
		candidate = filepath.Clean(raw)
	} else {
		candidate = filepath.Join(absRoot, filepath.FromSlash(slashNormalized))
	}

	absTarget, err := filepath.Abs(candidate)
	if err != nil {
		return "", fmt.Errorf("%w: resolve mount path %q: %v", ErrInvalidMountPath, rawMountPath, err)
	}

	rel, err := filepath.Rel(absRoot, absTarget)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("%w: mount_path %q escapes workspace root %q", ErrInvalidMountPath, rawMountPath, absRoot)
	}

	firstSeg := strings.SplitN(filepath.ToSlash(rel), "/", 2)[0]
	if firstSeg == ".git" {
		return "", fmt.Errorf("%w: reserved directory .git cannot be a mount_path", ErrInvalidMountPath)
	}
	return absTarget, nil
}

// Bootstrap clones or updates each repository in req.Repos into its validated mount path.
func (b *Bootstrapper) Bootstrap(ctx context.Context, req BootstrapRequest) (*BootstrapResult, error) {
	if len(req.Repos) == 0 {
		return nil, fmt.Errorf("%w: repos list must not be empty", ErrInvalidRepo)
	}

	absRoot, err := filepath.Abs(filepath.Clean(b.WorkspaceRoot))
	if err != nil {
		return nil, fmt.Errorf("resolve workspace root: %w", err)
	}
	if err := os.MkdirAll(absRoot, 0o755); err != nil {
		return nil, fmt.Errorf("create workspace root %s: %w", absRoot, err)
	}

	// Pre-validate all repos and target paths before touching disk.
	type resolvedRepo struct {
		spec       RepoSpec
		url        string
		branch     string
		targetPath string
		alias      string
	}
	resolved := make([]resolvedRepo, 0, len(req.Repos))
	seenTargets := make(map[string]struct{}, len(req.Repos))

	for i, r := range req.Repos {
		u := r.effectiveURL()
		if u == "" {
			return nil, fmt.Errorf("%w: repo[%d] missing clone_url", ErrInvalidRepo, i)
		}
		alias := strings.TrimSpace(r.Alias)
		if alias == "" {
			alias = fmt.Sprintf("repo-%d", i+1)
		}
		targetPath, err := ResolveMountPath(absRoot, alias, r.MountPath)
		if err != nil {
			return nil, err
		}
		if _, dup := seenTargets[targetPath]; dup {
			return nil, fmt.Errorf("%w: duplicate mount_path %q", ErrInvalidMountPath, targetPath)
		}
		seenTargets[targetPath] = struct{}{}
		resolved = append(resolved, resolvedRepo{
			spec:       r,
			url:        u,
			branch:     r.effectiveBranch(),
			targetPath: targetPath,
			alias:      alias,
		})
	}

	results := make([]RepoResult, 0, len(resolved))
	for _, rr := range resolved {
		action, err := b.syncSingleRepo(ctx, rr.url, rr.branch, rr.targetPath, rr.spec.AuthToken)
		if err != nil {
			return nil, fmt.Errorf("bootstrap repo %q: %w", rr.alias, err)
		}

		if name := strings.TrimSpace(req.GitUserName); name != "" {
			_, _ = b.runGit(ctx, rr.targetPath, "config", "user.name", name)
		}
		if email := strings.TrimSpace(req.GitUserEmail); email != "" {
			_, _ = b.runGit(ctx, rr.targetPath, "config", "user.email", email)
		}
		// Configure zero-leak ephemeral Git credential helper for read-only fetch (no token ever written to disk).
		_, _ = b.runGit(ctx, rr.targetPath, "config", "credential.helper", "!exorig git-credential")
		_, _ = b.runGit(ctx, rr.targetPath, "config", "credential.useHttpPath", "true")

		headSHA, err := b.runGit(ctx, rr.targetPath, "rev-parse", "HEAD")
		if err != nil {
			headSHA = "unborn"
		}

		results = append(results, RepoResult{
			Alias:     rr.alias,
			MountPath: rr.targetPath,
			Branch:    rr.branch,
			HeadSHA:   headSHA,
			Action:    action,
		})
	}

	return &BootstrapResult{
		Status:    "bootstrapped",
		Workspace: absRoot,
		Repos:     results,
	}, nil
}

func (b *Bootstrapper) syncSingleRepo(ctx context.Context, cloneURL, branch, targetPath, authToken string) (string, error) {
	gitDir := filepath.Join(targetPath, ".git")
	if info, err := os.Stat(gitDir); err == nil && info.IsDir() {
		if _, err := b.runGitWithAuth(ctx, targetPath, cloneURL, authToken, "fetch", "origin", "--prune"); err != nil {
			return "", err
		}
		if branch != "" {
			if _, err := b.runGit(ctx, targetPath, "checkout", "-B", branch, "origin/"+branch); err != nil {
				if _, coErr := b.runGit(ctx, targetPath, "checkout", branch); coErr != nil {
					return "", coErr
				}
			}
		}
		return "updated", nil
	}

	if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
		return "", err
	}

	cloneArgs := []string{"clone", "--no-hardlinks"}
	if branch != "" {
		cloneArgs = append(cloneArgs, "--branch", branch)
	}
	cloneArgs = append(cloneArgs, cloneURL, targetPath)

	if _, err := b.runGitWithAuth(ctx, filepath.Dir(targetPath), cloneURL, authToken, cloneArgs...); err != nil {
		// Retry clone without --branch if branch was not default HEAD, then fetch+checkout.
		if branch != "" {
			_ = os.RemoveAll(targetPath)
			if _, retryErr := b.runGitWithAuth(ctx, filepath.Dir(targetPath), cloneURL, authToken, "clone", "--no-hardlinks", cloneURL, targetPath); retryErr != nil {
				return "", retryErr
			}
			if _, coErr := b.runGit(ctx, targetPath, "checkout", branch); coErr != nil {
				if _, fetchErr := b.runGitWithAuth(ctx, targetPath, cloneURL, authToken, "fetch", "origin", branch); fetchErr != nil {
					return "", fetchErr
				}
				if _, fhErr := b.runGit(ctx, targetPath, "checkout", "FETCH_HEAD"); fhErr != nil {
					return "", fhErr
				}
			}
			return "cloned", nil
		}
		return "", err
	}
	return "cloned", nil
}

func (b *Bootstrapper) defaultGitExec(ctx context.Context, workdir string, args ...string) (string, string, error) {
	bin := b.GitBinary
	if bin == "" {
		bin = "git"
	}
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Dir = workdir
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	return stdout.String(), stderr.String(), err
}

func (b *Bootstrapper) runGit(ctx context.Context, workdir string, args ...string) (string, error) {
	return b.runGitWithAuth(ctx, workdir, "", "", args...)
}

// runGitWithAuth passes transient HTTPS auth ONLY via `-c http.extraHeader=AUTHORIZATION: basic <b64>`
// BEFORE the git subcommand so credentials are never written into `.git/config` and always redacted on error.
func (b *Bootstrapper) runGitWithAuth(ctx context.Context, workdir, remoteURL, authToken string, args ...string) (string, error) {
	execFn := b.GitExec
	if execFn == nil {
		execFn = b.defaultGitExec
	}

	authArgs := gitAuthArgs(remoteURL, authToken)
	fullArgs := make([]string, 0, len(authArgs)+len(args))
	fullArgs = append(fullArgs, authArgs...)
	fullArgs = append(fullArgs, args...)

	stdout, stderr, err := execFn(ctx, workdir, fullArgs...)
	if err != nil {
		safeArgs := sanitizeArgsForLog(fullArgs)
		safeErr := scrubSecrets(err.Error(), authToken)
		safeStderr := scrubSecrets(strings.TrimSpace(stderr), authToken)
		return "", fmt.Errorf("git %s: %s (%s)", strings.Join(safeArgs, " "), safeErr, safeStderr)
	}
	return strings.TrimSpace(stdout), nil
}

func isHTTPSURL(rawURL string) bool {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return false
	}
	return strings.EqualFold(u.Scheme, "https")
}

func gitBasicB64(token string) string {
	return base64.StdEncoding.EncodeToString([]byte("x-access-token:" + token))
}

func gitAuthArgs(remoteURL, authToken string) []string {
	tok := strings.TrimSpace(authToken)
	if tok == "" || !isHTTPSURL(remoteURL) {
		return nil
	}
	return []string{"-c", "http.extraHeader=AUTHORIZATION: basic " + gitBasicB64(tok)}
}

var (
	aliasSanitizer    = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)
	authHeaderPattern = regexp.MustCompile(`(?i)(Authorization:\s*(?:Basic|Bearer)\s+)[^\s"']+`)
)

func sanitizeAlias(s string) string {
	clean := strings.Trim(aliasSanitizer.ReplaceAllString(strings.TrimSpace(s), "-"), ".-")
	if clean == "" || clean == "." || clean == ".." {
		return ""
	}
	return clean
}

func scrubSecrets(text, authToken string) string {
	if text == "" {
		return ""
	}
	out := authHeaderPattern.ReplaceAllString(text, "${1}[REDACTED]")
	tok := strings.TrimSpace(authToken)
	if tok != "" {
		out = strings.ReplaceAll(out, gitBasicB64(tok), "[REDACTED]")
		out = strings.ReplaceAll(out, tok, "[REDACTED]")
	}
	return out
}

func sanitizeArgsForLog(args []string) []string {
	safe := make([]string, len(args))
	for i, a := range args {
		if strings.HasPrefix(strings.ToLower(a), "http.extraheader=") {
			safe[i] = "http.extraHeader=[REDACTED]"
		} else {
			safe[i] = redactURLUserinfo(a)
		}
	}
	return safe
}

func redactURLUserinfo(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.User == nil {
		return raw
	}
	u.User = url.User("[REDACTED]")
	return u.String()
}
