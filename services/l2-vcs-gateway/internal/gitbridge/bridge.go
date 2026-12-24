package gitbridge

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/exorig/l2-vcs-gateway/internal/checkpoint"
	"github.com/exorig/l2-vcs-gateway/internal/driver"
)

const (
	DefaultLargeFileThresholdBytes int64 = 50 * 1024 * 1024 // 50 MiB
	ManifestRelPath                      = ".exorig/large-assets-manifest.json"
)

var (
	ErrInvalidPolicy   = errors.New("invalid large_file_policy")
	ErrInvalidArgument = errors.New("invalid git bridge argument")
	ErrForbiddenBranch = errors.New("refusing to push to protected branch")
)

// LargeFilePolicy controls how oversized binary artifacts are handled during Git export.
type LargeFilePolicy string

const (
	PolicyInline          LargeFilePolicy = "inline"
	PolicyGitLFS          LargeFilePolicy = "git-lfs"
	PolicyManifestPointer LargeFilePolicy = "manifest-pointer"
)

func (p LargeFilePolicy) Valid() bool {
	switch p {
	case PolicyInline, PolicyGitLFS, PolicyManifestPointer:
		return true
	default:
		return false
	}
}

// ImportRequest imports an external Git repository ref into an internal L2 workspace branch.
type ImportRequest struct {
	TenantID  string `json:"tenant_id"`
	RepoID    string `json:"repo_id"`
	Branch    string `json:"branch"`
	GitURL    string `json:"git_url"`
	Ref       string `json:"ref,omitempty"`
	Author    string `json:"author,omitempty"`
	AuthToken string `json:"auth_token,omitempty"` // Transient Git HTTPS auth token; never logged or persisted
}

// ImportResult describes a completed Git -> Internal VCS import.
type ImportResult struct {
	TenantID        string   `json:"tenant_id"`
	RepoID          string   `json:"repo_id"`
	Branch          string   `json:"branch"`
	Revision        string   `json:"revision"`
	SourceCommitSHA string   `json:"source_commit_sha"`
	ImportedPaths   []string `json:"imported_paths"`
}

// ExportRequest exports a SemanticCheckpoint to an external Git repository on a dedicated PR branch.
type ExportRequest struct {
	TenantID                string          `json:"tenant_id"`
	CheckpointID            string          `json:"checkpoint_id"`
	TargetGitURL            string          `json:"target_git_url"`
	BaseBranch              string          `json:"base_branch,omitempty"`
	LargeFilePolicy         LargeFilePolicy `json:"large_file_policy,omitempty"`
	LargeFileThresholdBytes int64           `json:"large_file_threshold_bytes,omitempty"`
	ArtifactBaseURL         string          `json:"artifact_base_url,omitempty"`
	AuthorName              string          `json:"author_name,omitempty"`
	AuthorEmail             string          `json:"author_email,omitempty"`
	AuthToken               string          `json:"auth_token,omitempty"` // Transient Git HTTPS auth token; never logged or persisted
}

// LargeFileRecord captures metadata for an oversized artifact handled by the export policy.
type LargeFileRecord struct {
	Path        string `json:"path"`
	SizeBytes   int64  `json:"size_bytes"`
	SHA256      string `json:"sha256"`
	Action      string `json:"action"` // "inline" | "git-lfs" | "manifest-pointer"
	ArtifactURI string `json:"artifact_uri,omitempty"`
}

// AssetManifest is written to .exorig/large-assets-manifest.json under manifest-pointer policy.
type AssetManifest struct {
	SchemaVersion string            `json:"schema_version"`
	TenantID      string            `json:"tenant_id"`
	RepoID        string            `json:"repo_id"`
	CheckpointID  string            `json:"checkpoint_id"`
	Revision      string            `json:"revision"`
	GeneratedAt   time.Time         `json:"generated_at"`
	Artifacts     []LargeFileRecord `json:"artifacts"`
}

// PRMetadata provides ready-to-submit Pull Request metadata for the exported checkpoint branch.
type PRMetadata struct {
	Title        string                `json:"title"`
	Body         string                `json:"body"`
	HeadBranch   string                `json:"head_branch"`
	BaseBranch   string                `json:"base_branch"`
	Labels       []string              `json:"labels"`
	CheckpointID string                `json:"checkpoint_id"`
	Revision     string                `json:"revision"`
	TestStatus   checkpoint.TestStatus `json:"test_status"`
	PreviewURLs  []string              `json:"preview_urls"`
}

// ExportResult describes a completed Checkpoint -> External Git export.
type ExportResult struct {
	TenantID          string            `json:"tenant_id"`
	CheckpointID      string            `json:"checkpoint_id"`
	PushBranch        string            `json:"push_branch"`
	BaseBranch        string            `json:"base_branch"`
	CommitSHA         string            `json:"commit_sha"`
	LargeFilePolicy   LargeFilePolicy   `json:"large_file_policy"`
	LargeFilesHandled []LargeFileRecord `json:"large_files_handled"`
	ManifestPath      string            `json:"manifest_path,omitempty"`
	PR                PRMetadata        `json:"pr"`
}

// GitExecFunc executes a git command and returns stdout, stderr, and error.
type GitExecFunc func(ctx context.Context, workdir string, args ...string) (stdout string, stderr string, err error)

// Bridge implements bidirectional synchronization between external Git repositories
// and the internal L2 VcsDriver.
type Bridge struct {
	vcs             driver.VcsDriver
	checkpoints     *checkpoint.Manager
	gitBinary       string
	artifactBaseURL string
	gitExec         GitExecFunc
}

// NewBridge creates a new Git <-> Internal VCS Bridge.
func NewBridge(vcs driver.VcsDriver, checkpoints *checkpoint.Manager, artifactBaseURL string) *Bridge {
	if artifactBaseURL == "" {
		artifactBaseURL = "s3://exorig-artifacts"
	}
	b := &Bridge{
		vcs:             vcs,
		checkpoints:     checkpoints,
		gitBinary:       "git",
		artifactBaseURL: strings.TrimRight(artifactBaseURL, "/"),
	}
	b.gitExec = b.defaultGitExec
	return b
}

// Import clones an external Git repository ref and imports its clean working tree into an internal branch.
func (b *Bridge) Import(ctx context.Context, req ImportRequest) (*ImportResult, error) {
	if req.TenantID == "" || req.RepoID == "" || req.GitURL == "" {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, and git_url are required", ErrInvalidArgument)
	}
	branch := req.Branch
	if branch == "" {
		branch = "main"
	}
	author := req.Author
	if author == "" {
		author = "exorig-git-bridge"
	}

	tmpDir, err := os.MkdirTemp("", "exorig-git-import-*")
	if err != nil {
		return nil, fmt.Errorf("create temp dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	cloneDir := filepath.Join(tmpDir, "src")
	if _, err := b.runGitWithAuth(ctx, tmpDir, req.GitURL, req.AuthToken, "clone", "--no-hardlinks", req.GitURL, cloneDir); err != nil {
		return nil, fmt.Errorf("git clone %q: %w", redactURLUserinfo(req.GitURL), err)
	}

	if req.Ref != "" {
		if _, err := b.runGit(ctx, cloneDir, "checkout", req.Ref); err != nil {
			// Try fetching the ref explicitly if it was not part of default refspec.
			if _, fetchErr := b.runGitWithAuth(ctx, cloneDir, req.GitURL, req.AuthToken, "fetch", "origin", req.Ref); fetchErr != nil {
				return nil, fmt.Errorf("git checkout/fetch ref %q: %w", req.Ref, err)
			}
			if _, coErr := b.runGit(ctx, cloneDir, "checkout", "FETCH_HEAD"); coErr != nil {
				return nil, fmt.Errorf("git checkout FETCH_HEAD for %q: %w", req.Ref, coErr)
			}
		}
	}

	sha, err := b.runGit(ctx, cloneDir, "rev-parse", "HEAD")
	if err != nil {
		sha = "unborn"
	}

	// Ensure repository exists in internal VCS driver.
	if _, err := b.vcs.InitRepo(ctx, driver.InitRepoRequest{
		TenantID:      req.TenantID,
		RepoID:        req.RepoID,
		DefaultBranch: "main",
	}); err != nil && !errors.Is(err, driver.ErrRepoExists) {
		return nil, fmt.Errorf("init internal repo: %w", err)
	}

	if branch != "main" {
		if _, err := b.vcs.CreateBranch(ctx, driver.CreateBranchRequest{
			TenantID:   req.TenantID,
			RepoID:     req.RepoID,
			Branch:     branch,
			FromBranch: "main",
		}); err != nil && !errors.Is(err, driver.ErrBranchExists) {
			return nil, fmt.Errorf("create internal branch %q: %w", branch, err)
		}
	}

	safeURL := redactURLUserinfo(req.GitURL)
	impRes, err := b.vcs.ImportTree(ctx, driver.ImportTreeRequest{
		TenantID:  req.TenantID,
		RepoID:    req.RepoID,
		Branch:    branch,
		SourceDir: cloneDir,
		Message:   fmt.Sprintf("git bridge import from %s (%s)", safeURL, sha),
		Author:    author,
		Replace:   true,
		Metadata: map[string]string{
			"source_git_url": safeURL,
			"source_git_ref": req.Ref,
			"source_git_sha": sha,
		},
	})
	if err != nil {
		return nil, fmt.Errorf("import tree into internal vcs: %w", err)
	}

	return &ImportResult{
		TenantID:        req.TenantID,
		RepoID:          req.RepoID,
		Branch:          branch,
		Revision:        impRes.Revision,
		SourceCommitSHA: sha,
		ImportedPaths:   impRes.ImportedPaths,
	}, nil
}

// ExportCheckpoint exports a verified SemanticCheckpoint to an external Git repository.
// It ALWAYS pushes to a dedicated branch `exorig/cp-<id>` without force-pushing,
// NEVER mutates `main`/`master`, applies the requested LargeFilePolicy, and returns PR metadata.
func (b *Bridge) ExportCheckpoint(ctx context.Context, req ExportRequest) (*ExportResult, error) {
	if req.TenantID == "" || req.CheckpointID == "" || req.TargetGitURL == "" {
		return nil, fmt.Errorf("%w: tenant_id, checkpoint_id, and target_git_url are required", ErrInvalidArgument)
	}
	policy := req.LargeFilePolicy
	if policy == "" {
		policy = PolicyManifestPointer
	}
	if !policy.Valid() {
		return nil, fmt.Errorf("%w: %q (must be inline, git-lfs, or manifest-pointer)", ErrInvalidPolicy, policy)
	}
	threshold := req.LargeFileThresholdBytes
	if threshold <= 0 {
		threshold = DefaultLargeFileThresholdBytes
	}

	cp, err := b.checkpoints.Get(ctx, req.TenantID, req.CheckpointID)
	if err != nil {
		return nil, fmt.Errorf("load checkpoint %q: %w", req.CheckpointID, err)
	}

	pushBranch := checkpointBranchName(cp.ID)
	if err := validateSafePushBranch(pushBranch); err != nil {
		return nil, err
	}

	tmpDir, err := os.MkdirTemp("", "exorig-git-export-*")
	if err != nil {
		return nil, fmt.Errorf("create temp dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	workDir := filepath.Join(tmpDir, "target")
	if _, err := b.runGitWithAuth(ctx, tmpDir, req.TargetGitURL, req.AuthToken, "clone", "--no-hardlinks", req.TargetGitURL, workDir); err != nil {
		return nil, fmt.Errorf("git clone target %q: %w", redactURLUserinfo(req.TargetGitURL), err)
	}

	baseBranch := req.BaseBranch
	if baseBranch == "" {
		detected, detErr := b.runGit(ctx, workDir, "symbolic-ref", "--short", "HEAD")
		if detErr == nil && detected != "" {
			baseBranch = detected
		} else {
			baseBranch = "main"
		}
	}

	// Check if target repository already has commits.
	hasHead := false
	if _, err := b.runGit(ctx, workDir, "rev-parse", "--verify", "HEAD"); err == nil {
		hasHead = true
	}

	if hasHead {
		if req.BaseBranch != "" {
			_, _ = b.runGit(ctx, workDir, "checkout", baseBranch)
		}
		if _, err := b.runGit(ctx, workDir, "checkout", "-B", pushBranch); err != nil {
			return nil, fmt.Errorf("create export branch %q: %w", pushBranch, err)
		}
	} else {
		if _, err := b.runGit(ctx, workDir, "checkout", "--orphan", pushBranch); err != nil {
			return nil, fmt.Errorf("create orphan export branch %q: %w", pushBranch, err)
		}
	}

	// Clean working tree before hydrating checkpoint snapshot (keep .git).
	if err := cleanWorkingTree(workDir); err != nil {
		return nil, fmt.Errorf("clean working tree: %w", err)
	}

	if _, err := b.vcs.ExportTree(ctx, driver.ExportTreeRequest{
		TenantID: cp.TenantID,
		RepoID:   cp.RepoID,
		Branch:   cp.Branch,
		Revision: cp.Revision,
		DestDir:  workDir,
	}); err != nil {
		return nil, fmt.Errorf("export internal tree for revision %q: %w", cp.Revision, err)
	}

	artifactBase := req.ArtifactBaseURL
	if artifactBase == "" {
		artifactBase = b.artifactBaseURL
	}
	largeRecords, manifestPath, err := b.applyLargeFilePolicy(ctx, workDir, cp, policy, threshold, artifactBase)
	if err != nil {
		return nil, fmt.Errorf("apply large_file_policy %q: %w", policy, err)
	}

	if _, err := b.runGit(ctx, workDir, "add", "--all"); err != nil {
		return nil, fmt.Errorf("git add: %w", err)
	}

	authorName := req.AuthorName
	if authorName == "" {
		authorName = "ExoRig Checkpoint Bridge"
	}
	authorEmail := req.AuthorEmail
	if authorEmail == "" {
		authorEmail = "bridge@exorig.internal"
	}

	commitMsg := fmt.Sprintf("exorig: %s\n\nCheckpoint-ID: %s\nInternal-Revision: %s\nTask-ID: %s\nAgent-ID: %s\nTest-Status: %s\nLarge-File-Policy: %s\n",
		cp.Intent, cp.ID, cp.Revision, cp.TaskID, cp.AgentID, cp.TestStatus, policy)

	if _, err := b.runGit(ctx, workDir,
		"-c", "user.name="+authorName,
		"-c", "user.email="+authorEmail,
		"commit", "--allow-empty", "-m", commitMsg,
	); err != nil {
		return nil, fmt.Errorf("git commit: %w", err)
	}

	commitSHA, err := b.runGit(ctx, workDir, "rev-parse", "HEAD")
	if err != nil {
		return nil, fmt.Errorf("git rev-parse HEAD: %w", err)
	}

	// SAFETY INVARIANT: Push ONLY to refs/heads/exorig/cp-<id>, NEVER with --force, NEVER to main/master.
	refspec := fmt.Sprintf("refs/heads/%s:refs/heads/%s", pushBranch, pushBranch)
	if _, err := b.runGitWithAuth(ctx, workDir, req.TargetGitURL, req.AuthToken, "push", "origin", refspec); err != nil {
		return nil, fmt.Errorf("git push %s: %w", pushBranch, err)
	}

	pr := buildPRMetadata(cp, pushBranch, baseBranch, policy, largeRecords, manifestPath)
	return &ExportResult{
		TenantID:          cp.TenantID,
		CheckpointID:      cp.ID,
		PushBranch:        pushBranch,
		BaseBranch:        baseBranch,
		CommitSHA:         commitSHA,
		LargeFilePolicy:   policy,
		LargeFilesHandled: largeRecords,
		ManifestPath:      manifestPath,
		PR:                pr,
	}, nil
}

func (b *Bridge) applyLargeFilePolicy(
	ctx context.Context,
	workDir string,
	cp *checkpoint.SemanticCheckpoint,
	policy LargeFilePolicy,
	threshold int64,
	artifactBase string,
) ([]LargeFileRecord, string, error) {
	type candidate struct {
		relPath string
		absPath string
		size    int64
	}
	var oversized []candidate
	err := filepath.WalkDir(workDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if d.Name() == ".git" {
				return filepath.SkipDir
			}
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		if info.Size() > threshold {
			rel, err := filepath.Rel(workDir, path)
			if err != nil {
				return err
			}
			oversized = append(oversized, candidate{
				relPath: filepath.ToSlash(rel),
				absPath: path,
				size:    info.Size(),
			})
		}
		return nil
	})
	if err != nil {
		return nil, "", err
	}
	sort.Slice(oversized, func(i, j int) bool { return oversized[i].relPath < oversized[j].relPath })

	if len(oversized) == 0 {
		return []LargeFileRecord{}, "", nil
	}

	records := make([]LargeFileRecord, 0, len(oversized))
	for _, c := range oversized {
		digest, err := sha256File(c.absPath)
		if err != nil {
			return nil, "", err
		}
		rec := LargeFileRecord{
			Path:      c.relPath,
			SizeBytes: c.size,
			SHA256:    digest,
			Action:    string(policy),
		}
		if policy == PolicyManifestPointer {
			rec.ArtifactURI = fmt.Sprintf("%s/%s/%s/revisions/%s/%s",
				strings.TrimRight(artifactBase, "/"), cp.TenantID, cp.RepoID, cp.Revision, c.relPath)
		}
		records = append(records, rec)
	}

	switch policy {
	case PolicyInline:
		return records, "", nil

	case PolicyGitLFS:
		attrPath := filepath.Join(workDir, ".gitattributes")
		existingBytes, _ := os.ReadFile(attrPath)
		existingText := string(existingBytes)
		var additions []string
		for _, rec := range records {
			rule := fmt.Sprintf("%s filter=lfs diff=lfs merge=lfs -text", rec.Path)
			if !strings.Contains(existingText, rule) {
				additions = append(additions, rule)
			}
		}
		if len(additions) > 0 {
			var sb strings.Builder
			sb.WriteString(existingText)
			if len(existingText) > 0 && !strings.HasSuffix(existingText, "\n") {
				sb.WriteString("\n")
			}
			for _, line := range additions {
				sb.WriteString(line)
				sb.WriteString("\n")
			}
			if err := os.WriteFile(attrPath, []byte(sb.String()), 0o644); err != nil {
				return nil, "", err
			}
		}
		// If git-lfs is installed in the runtime, initialize local LFS filters cleanly.
		if _, lookErr := exec.LookPath("git-lfs"); lookErr == nil {
			_, _ = b.runGit(ctx, workDir, "lfs", "install", "--local")
		}
		return records, "", nil

	case PolicyManifestPointer:
		manifest := AssetManifest{
			SchemaVersion: "1.0",
			TenantID:      cp.TenantID,
			RepoID:        cp.RepoID,
			CheckpointID:  cp.ID,
			Revision:      cp.Revision,
			GeneratedAt:   time.Now().UTC(),
			Artifacts:     records,
		}
		manifestAbs := filepath.Join(workDir, filepath.FromSlash(ManifestRelPath))
		if err := os.MkdirAll(filepath.Dir(manifestAbs), 0o755); err != nil {
			return nil, "", err
		}
		encoded, err := json.MarshalIndent(manifest, "", "  ")
		if err != nil {
			return nil, "", err
		}
		if err := os.WriteFile(manifestAbs, append(encoded, '\n'), 0o644); err != nil {
			return nil, "", err
		}
		// Remove oversized binaries from the Git tree so pushes remain lightweight and under remote limits.
		for _, c := range oversized {
			if err := os.Remove(c.absPath); err != nil {
				return nil, "", err
			}
		}
		return records, ManifestRelPath, nil

	default:
		return nil, "", fmt.Errorf("%w: %q", ErrInvalidPolicy, policy)
	}
}

func (b *Bridge) defaultGitExec(ctx context.Context, workdir string, args ...string) (string, string, error) {
	cmd := exec.CommandContext(ctx, b.gitBinary, args...)
	cmd.Dir = workdir
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	return stdout.String(), stderr.String(), err
}

func (b *Bridge) runGit(ctx context.Context, workdir string, args ...string) (string, error) {
	return b.runGitWithAuth(ctx, workdir, "", "", args...)
}

// runGitWithAuth runs a git command, passing a transient process-only http.extraHeader
// BEFORE the git subcommand when authToken is non-empty and remoteURL is HTTPS.
// Tokens are never persisted to .git/config and are always scrubbed from error strings.
func (b *Bridge) runGitWithAuth(ctx context.Context, workdir, remoteURL, authToken string, args ...string) (string, error) {
	execFn := b.gitExec
	if execFn == nil {
		execFn = b.defaultGitExec
	}

	authArgs := gitAuthArgs(remoteURL, authToken)
	fullArgs := make([]string, 0, len(authArgs)+len(args))
	fullArgs = append(fullArgs, authArgs...)
	fullArgs = append(fullArgs, args...)

	stdout, stderr, err := execFn(ctx, workdir, fullArgs...)
	if err != nil {
		safeArgs := sanitizeGitArgsForLog(fullArgs)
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

func gitAuthBasicValue(authToken string) string {
	return base64.StdEncoding.EncodeToString([]byte("x-access-token:" + authToken))
}

func gitAuthArgs(remoteURL, authToken string) []string {
	tok := strings.TrimSpace(authToken)
	if tok == "" || !isHTTPSURL(remoteURL) {
		return nil
	}
	return []string{"-c", "http.extraHeader=Authorization: Basic " + gitAuthBasicValue(tok)}
}

var authHeaderPattern = regexp.MustCompile(`(?i)(Authorization:\s*(?:Basic|Bearer)\s+)[^\s"']+`)

func scrubSecrets(text string, authToken string) string {
	if text == "" {
		return ""
	}
	out := authHeaderPattern.ReplaceAllString(text, "${1}[REDACTED]")
	tok := strings.TrimSpace(authToken)
	if tok != "" {
		encoded := gitAuthBasicValue(tok)
		out = strings.ReplaceAll(out, encoded, "[REDACTED]")
		out = strings.ReplaceAll(out, tok, "[REDACTED]")
	}
	return out
}

func sanitizeGitArgsForLog(args []string) []string {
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

var branchSanitizer = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)

func checkpointBranchName(checkpointID string) string {
	clean := strings.Trim(branchSanitizer.ReplaceAllString(checkpointID, "-"), "-.")
	if clean == "" {
		clean = fmt.Sprintf("unknown-%d", time.Now().UTC().Unix())
	}
	return "exorig/cp-" + clean
}

func validateSafePushBranch(branch string) error {
	lower := strings.ToLower(strings.TrimSpace(branch))
	if lower == "main" || lower == "master" || !strings.HasPrefix(branch, "exorig/cp-") {
		return fmt.Errorf("%w: %q (exports must target exorig/cp-<id>)", ErrForbiddenBranch, branch)
	}
	return nil
}

func cleanWorkingTree(dir string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.Name() == ".git" {
			continue
		}
		if err := os.RemoveAll(filepath.Join(dir, entry.Name())); err != nil {
			return err
		}
	}
	return nil
}

func sha256File(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), nil
}

func buildPRMetadata(
	cp *checkpoint.SemanticCheckpoint,
	headBranch, baseBranch string,
	policy LargeFilePolicy,
	largeFiles []LargeFileRecord,
	manifestPath string,
) PRMetadata {
	var body strings.Builder
	body.WriteString("## ExoRig Semantic Checkpoint Export\n\n")
	body.WriteString(fmt.Sprintf("- **Checkpoint ID**: `%s`\n", cp.ID))
	body.WriteString(fmt.Sprintf("- **Internal Revision**: `%s` (branch `%s`)\n", cp.Revision, cp.Branch))
	body.WriteString(fmt.Sprintf("- **Task ID**: `%s`\n", cp.TaskID))
	body.WriteString(fmt.Sprintf("- **Agent ID**: `%s`\n", cp.AgentID))
	body.WriteString(fmt.Sprintf("- **Test Status**: `%s`\n", cp.TestStatus))
	body.WriteString(fmt.Sprintf("- **Large File Policy**: `%s`\n\n", policy))
	body.WriteString("### Summary\n\n")
	body.WriteString(cp.Summary + "\n")

	if len(cp.PreviewURLs) > 0 {
		body.WriteString("\n### Verification Previews\n\n")
		for _, u := range cp.PreviewURLs {
			body.WriteString(fmt.Sprintf("- %s\n", u))
		}
	}
	if len(largeFiles) > 0 {
		body.WriteString(fmt.Sprintf("\n### Large Binary Artifacts Handled (%d)\n\n", len(largeFiles)))
		if manifestPath != "" {
			body.WriteString(fmt.Sprintf("Manifest pointer file: `%s`\n\n", manifestPath))
		}
		for _, lf := range largeFiles {
			body.WriteString(fmt.Sprintf("- `%s` (%d bytes, sha256 `%s`, action `%s`)\n", lf.Path, lf.SizeBytes, lf.SHA256[:12], lf.Action))
		}
	}

	return PRMetadata{
		Title:        fmt.Sprintf("[exorig/cp-%s] %s", cp.ID, cp.Intent),
		Body:         body.String(),
		HeadBranch:   headBranch,
		BaseBranch:   baseBranch,
		Labels:       []string{"exorig-checkpoint", "automated-pr", "policy:" + string(policy)},
		CheckpointID: cp.ID,
		Revision:     cp.Revision,
		TestStatus:   cp.TestStatus,
		PreviewURLs:  append([]string{}, cp.PreviewURLs...),
	}
}
