package gitbridge

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/exorig/l2-vcs-gateway/internal/checkpoint"
	"github.com/exorig/l2-vcs-gateway/internal/driver"
)

var (
	ErrInvalidMountPath  = errors.New("invalid project mount path")
	ErrOverlappingMounts = errors.New("overlapping project mount paths")
)

// ProjectRepoMount defines one external Git repository mounted into a unified project workspace subtree.
type ProjectRepoMount struct {
	RepoID          string          `json:"repo_id"`
	Alias           string          `json:"alias"`
	GitURL          string          `json:"git_url"`
	DefaultBranch   string          `json:"default_branch"`
	MountPath       string          `json:"mount_path"`
	LargeFilePolicy LargeFilePolicy `json:"large_file_policy"`
	LastSyncedAt    string          `json:"last_synced_at,omitempty"`
	LastSyncedSHA   string          `json:"last_synced_sha,omitempty"`
	AuthToken       string          `json:"auth_token,omitempty"` // Optional transient per-repo Git HTTPS auth token
}

// ImportProjectReposRequest imports 1..N external Git repositories into a unified project workspace branch.
type ImportProjectReposRequest struct {
	TenantID  string             `json:"tenant_id"`
	ProjectID string             `json:"project_id"`
	Branch    string             `json:"branch,omitempty"`
	Repos     []ProjectRepoMount `json:"repos"`
	Author    string             `json:"author,omitempty"`
	AuthToken string             `json:"auth_token,omitempty"` // Transient Git HTTPS auth token; never logged or persisted
}

// ImportedRepoStatus reports the sync result for a single mounted repository.
type ImportedRepoStatus struct {
	RepoID          string   `json:"repo_id"`
	Alias           string   `json:"alias"`
	GitURL          string   `json:"git_url"`
	DefaultBranch   string   `json:"default_branch"`
	MountPath       string   `json:"mount_path"`
	SourceCommitSHA string   `json:"source_commit_sha"`
	ImportedFiles   []string `json:"imported_files"`
	LastSyncedAt    string   `json:"last_synced_at"`
}

// ImportProjectReposResult reports the unified internal revision and per-repo sync details.
type ImportProjectReposResult struct {
	TenantID  string               `json:"tenant_id"`
	ProjectID string               `json:"project_id"`
	Branch    string               `json:"branch"`
	Revision  string               `json:"revision"`
	Repos     []ImportedRepoStatus `json:"repos"`
}

// ExportProjectCheckpointRequest splits a semantic checkpoint across mounted external Git repos.
type ExportProjectCheckpointRequest struct {
	TenantID                string             `json:"tenant_id"`
	ProjectID               string             `json:"project_id"`
	CheckpointID            string             `json:"checkpoint_id"`
	Repos                   []ProjectRepoMount `json:"repos"`
	LargeFileThresholdBytes int64              `json:"large_file_threshold_bytes,omitempty"`
	ArtifactBaseURL         string             `json:"artifact_base_url,omitempty"`
	AuthorName              string             `json:"author_name,omitempty"`
	AuthorEmail             string             `json:"author_email,omitempty"`
	AuthToken               string             `json:"auth_token,omitempty"` // Transient Git HTTPS auth token; never logged or persisted
}

// RepoExportOutcome captures the per-repo split export result (or clean skip when untouched).
type RepoExportOutcome struct {
	RepoID            string            `json:"repo_id"`
	Alias             string            `json:"alias"`
	GitURL            string            `json:"git_url"`
	MountPath         string            `json:"mount_path"`
	Skipped           bool              `json:"skipped"`
	Reason            string            `json:"reason,omitempty"`
	Branch            string            `json:"branch,omitempty"`
	BaseBranch        string            `json:"base_branch,omitempty"`
	CommitSHA         string            `json:"commit_sha,omitempty"`
	LargeFilePolicy   LargeFilePolicy   `json:"large_file_policy,omitempty"`
	ChangedFiles      []string          `json:"changed_files,omitempty"`
	LargeFilesHandled []LargeFileRecord `json:"large_files_handled,omitempty"`
	ManifestPath      string            `json:"manifest_path,omitempty"`
	PRTitle           string            `json:"pr_title,omitempty"`
	PRBody            string            `json:"pr_body,omitempty"`
	PR                *PRMetadata       `json:"pr,omitempty"`
}

// ExportProjectCheckpointResult reports the split-PR checkpoint export across all mounted repos.
type ExportProjectCheckpointResult struct {
	TenantID     string              `json:"tenant_id"`
	ProjectID    string              `json:"project_id"`
	CheckpointID string              `json:"checkpoint_id"`
	Revision     string              `json:"revision"`
	PushBranch   string              `json:"push_branch"`
	Exports      []RepoExportOutcome `json:"exports"`
}

// NormalizeMountPath validates and normalizes a workspace mount path into a clean relative path
// (e.g. "/workspace/app" or "./app/" -> "app"), strictly rejecting traversal or reserved VCS dirs.
func NormalizeMountPath(raw string) (string, error) {
	p := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	if p == "" {
		return "", fmt.Errorf("%w: mount_path must not be empty", ErrInvalidMountPath)
	}
	// Reject any raw traversal segment before path cleaning hides it.
	for _, seg := range strings.Split(p, "/") {
		if seg == ".." {
			return "", fmt.Errorf("%w: path traversal segment '..' not allowed in %q", ErrInvalidMountPath, raw)
		}
	}
	if strings.HasPrefix(p, "/workspace/") {
		p = strings.TrimPrefix(p, "/workspace/")
	} else if p == "/workspace" {
		return "", fmt.Errorf("%w: mount_path must specify a subdirectory under /workspace", ErrInvalidMountPath)
	}
	p = strings.TrimPrefix(p, "/")
	cleaned := filepath.ToSlash(filepath.Clean(p))
	if cleaned == "" || cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", fmt.Errorf("%w: invalid mount_path %q", ErrInvalidMountPath, raw)
	}
	firstSeg := strings.SplitN(cleaned, "/", 2)[0]
	if firstSeg == ".git" || firstSeg == ".lore" || firstSeg == ".exorig" {
		return "", fmt.Errorf("%w: reserved directory %q cannot be used as mount_path", ErrInvalidMountPath, firstSeg)
	}
	return cleaned, nil
}

// ValidateProjectRepoMounts validates mount definitions, defaults empty policy/branch fields,
// and ensures zero duplicate IDs/aliases or overlapping mount subtrees.
func ValidateProjectRepoMounts(mounts []ProjectRepoMount) ([]ProjectRepoMount, error) {
	if len(mounts) == 0 {
		return nil, fmt.Errorf("%w: at least one mounted repository is required", ErrInvalidArgument)
	}

	normalized := make([]ProjectRepoMount, 0, len(mounts))
	seenIDs := make(map[string]struct{}, len(mounts))
	seenAliases := make(map[string]struct{}, len(mounts))
	seenPaths := make([]string, 0, len(mounts))

	for _, m := range mounts {
		if strings.TrimSpace(m.RepoID) == "" {
			return nil, fmt.Errorf("%w: repo_id is required for every mount", ErrInvalidArgument)
		}
		if strings.TrimSpace(m.GitURL) == "" {
			return nil, fmt.Errorf("%w: git_url is required for repo %q", ErrInvalidArgument, m.RepoID)
		}
		if m.Alias == "" {
			m.Alias = m.RepoID
		}
		if m.DefaultBranch == "" {
			m.DefaultBranch = "main"
		}
		if m.LargeFilePolicy == "" {
			m.LargeFilePolicy = PolicyManifestPointer
		}
		if !m.LargeFilePolicy.Valid() {
			return nil, fmt.Errorf("%w: repo %q has invalid policy %q", ErrInvalidPolicy, m.RepoID, m.LargeFilePolicy)
		}

		normPath, err := NormalizeMountPath(m.MountPath)
		if err != nil {
			return nil, fmt.Errorf("repo %q: %w", m.RepoID, err)
		}
		if _, dup := seenIDs[m.RepoID]; dup {
			return nil, fmt.Errorf("%w: duplicate repo_id %q", ErrInvalidArgument, m.RepoID)
		}
		if _, dup := seenAliases[m.Alias]; dup {
			return nil, fmt.Errorf("%w: duplicate alias %q", ErrInvalidArgument, m.Alias)
		}
		for _, prev := range seenPaths {
			if normPath == prev || strings.HasPrefix(normPath, prev+"/") || strings.HasPrefix(prev, normPath+"/") {
				return nil, fmt.Errorf("%w: mount_path %q overlaps with %q", ErrOverlappingMounts, normPath, prev)
			}
		}

		seenIDs[m.RepoID] = struct{}{}
		seenAliases[m.Alias] = struct{}{}
		seenPaths = append(seenPaths, normPath)
		m.MountPath = normPath
		normalized = append(normalized, m)
	}

	return normalized, nil
}

// ImportProjectRepos imports 1..N external Git repositories into their respective mount_path subtrees
// inside a single unified internal workspace branch for projectID.
func (b *Bridge) ImportProjectRepos(ctx context.Context, req ImportProjectReposRequest) (*ImportProjectReposResult, error) {
	if req.TenantID == "" || req.ProjectID == "" {
		return nil, fmt.Errorf("%w: tenant_id and project_id are required", ErrInvalidArgument)
	}
	mounts, err := ValidateProjectRepoMounts(req.Repos)
	if err != nil {
		return nil, err
	}
	branch := req.Branch
	if branch == "" {
		branch = "main"
	}
	author := req.Author
	if author == "" {
		author = "exorig-project-bridge"
	}

	tmpDir, err := os.MkdirTemp("", "exorig-proj-import-*")
	if err != nil {
		return nil, fmt.Errorf("create temp dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	stagingDir := filepath.Join(tmpDir, "workspace")
	if err := os.MkdirAll(stagingDir, 0o755); err != nil {
		return nil, err
	}

	statuses := make([]ImportedRepoStatus, 0, len(mounts))
	metadata := map[string]string{
		"project_id": req.ProjectID,
		"repo_count": fmt.Sprintf("%d", len(mounts)),
	}

	nowStr := time.Now().UTC().Format(time.RFC3339)
	for i, m := range mounts {
		repoToken := resolveMountAuthToken(m.AuthToken, req.AuthToken)
		cloneDir := filepath.Join(tmpDir, fmt.Sprintf("clone-%d", i))
		if _, err := b.runGitWithAuth(ctx, tmpDir, m.GitURL, repoToken, "clone", "--no-hardlinks", m.GitURL, cloneDir); err != nil {
			return nil, fmt.Errorf("git clone repo %q (%s): %w", m.Alias, redactURLUserinfo(m.GitURL), err)
		}
		if m.DefaultBranch != "" {
			if _, err := b.runGit(ctx, cloneDir, "checkout", m.DefaultBranch); err != nil {
				if _, fetchErr := b.runGitWithAuth(ctx, cloneDir, m.GitURL, repoToken, "fetch", "origin", m.DefaultBranch); fetchErr == nil {
					_, _ = b.runGit(ctx, cloneDir, "checkout", "FETCH_HEAD")
				}
			}
		}
		sha, err := b.runGit(ctx, cloneDir, "rev-parse", "HEAD")
		if err != nil {
			sha = "unborn"
		}

		mountDest := filepath.Join(stagingDir, filepath.FromSlash(m.MountPath))
		if err := os.MkdirAll(mountDest, 0o755); err != nil {
			return nil, err
		}
		copied, err := copyDirExcludingGit(cloneDir, mountDest)
		if err != nil {
			return nil, fmt.Errorf("stage mounted repo %q: %w", m.Alias, err)
		}

		metadata["mount."+m.Alias+".sha"] = sha
		statuses = append(statuses, ImportedRepoStatus{
			RepoID:          m.RepoID,
			Alias:           m.Alias,
			GitURL:          m.GitURL,
			DefaultBranch:   m.DefaultBranch,
			MountPath:       m.MountPath,
			SourceCommitSHA: sha,
			ImportedFiles:   copied,
			LastSyncedAt:    nowStr,
		})
	}

	// Ensure internal project repository & target branch exist.
	if _, err := b.vcs.InitRepo(ctx, driver.InitRepoRequest{
		TenantID:      req.TenantID,
		RepoID:        req.ProjectID,
		DefaultBranch: "main",
	}); err != nil && !errors.Is(err, driver.ErrRepoExists) {
		return nil, fmt.Errorf("init project internal repo: %w", err)
	}
	if branch != "main" {
		if _, err := b.vcs.CreateBranch(ctx, driver.CreateBranchRequest{
			TenantID:   req.TenantID,
			RepoID:     req.ProjectID,
			Branch:     branch,
			FromBranch: "main",
		}); err != nil && !errors.Is(err, driver.ErrBranchExists) {
			return nil, fmt.Errorf("create project branch %q: %w", branch, err)
		}
	}

	impRes, err := b.vcs.ImportTree(ctx, driver.ImportTreeRequest{
		TenantID:  req.TenantID,
		RepoID:    req.ProjectID,
		Branch:    branch,
		SourceDir: stagingDir,
		Message:   fmt.Sprintf("project %s multi-repo import (%d repos)", req.ProjectID, len(mounts)),
		Author:    author,
		Replace:   true,
		Metadata:  metadata,
	})
	if err != nil {
		return nil, fmt.Errorf("import unified project tree: %w", err)
	}

	return &ImportProjectReposResult{
		TenantID:  req.TenantID,
		ProjectID: req.ProjectID,
		Branch:    branch,
		Revision:  impRes.Revision,
		Repos:     statuses,
	}, nil
}

type preparedRepoExport struct {
	mount        ProjectRepoMount
	workDir      string
	baseBranch   string
	changedFiles []string
	largeFiles   []LargeFileRecord
	manifestPath string
}

// ExportProjectCheckpoint exports a multi-repo project checkpoint by splitting ONLY modified
// mount_path subtrees back to their respective external Git repositories on dedicated non-force
// branch `exorig/cp-<checkpoint_id>`. Untouched repos are cleanly skipped (`Skipped: true`),
// `main` is NEVER mutated, and emitted PRMetadata cross-links companion PRs from the same checkpoint.
func (b *Bridge) ExportProjectCheckpoint(ctx context.Context, req ExportProjectCheckpointRequest) (*ExportProjectCheckpointResult, error) {
	if req.TenantID == "" || req.ProjectID == "" || req.CheckpointID == "" {
		return nil, fmt.Errorf("%w: tenant_id, project_id, and checkpoint_id are required", ErrInvalidArgument)
	}
	mounts, err := ValidateProjectRepoMounts(req.Repos)
	if err != nil {
		return nil, err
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

	tmpDir, err := os.MkdirTemp("", "exorig-proj-export-*")
	if err != nil {
		return nil, fmt.Errorf("create temp dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	// Export full unified project tree for this checkpoint once.
	cpTreeDir := filepath.Join(tmpDir, "checkpoint-tree")
	if _, err := b.vcs.ExportTree(ctx, driver.ExportTreeRequest{
		TenantID: cp.TenantID,
		RepoID:   cp.RepoID,
		Branch:   cp.Branch,
		Revision: cp.Revision,
		DestDir:  cpTreeDir,
	}); err != nil {
		return nil, fmt.Errorf("export checkpoint tree %q: %w", cp.Revision, err)
	}

	artifactBase := req.ArtifactBaseURL
	if artifactBase == "" {
		artifactBase = b.artifactBaseURL
	}
	authorName := req.AuthorName
	if authorName == "" {
		authorName = "ExoRig Checkpoint Bridge"
	}
	authorEmail := req.AuthorEmail
	if authorEmail == "" {
		authorEmail = "bridge@exorig.internal"
	}

	// Pass 1: Clone each mounted repo, overlay its checkpoint subtree, apply its large_file_policy,
	// and detect whether the subtree actually changed relative to the repo's default branch.
	outcomes := make([]RepoExportOutcome, len(mounts))
	prepared := make(map[int]*preparedRepoExport)
	changedIndices := make([]int, 0, len(mounts))

	for i, m := range mounts {
		subtreeDir := filepath.Join(cpTreeDir, filepath.FromSlash(m.MountPath))
		info, statErr := os.Stat(subtreeDir)
		if statErr != nil || !info.IsDir() {
			outcomes[i] = RepoExportOutcome{
				RepoID:    m.RepoID,
				Alias:     m.Alias,
				GitURL:    m.GitURL,
				MountPath: m.MountPath,
				Skipped:   true,
				Reason:    "mount_path not present in checkpoint tree",
			}
			continue
		}

		repoToken := resolveMountAuthToken(m.AuthToken, req.AuthToken)
		workDir := filepath.Join(tmpDir, fmt.Sprintf("target-%d", i))
		if _, err := b.runGitWithAuth(ctx, tmpDir, m.GitURL, repoToken, "clone", "--no-hardlinks", m.GitURL, workDir); err != nil {
			return nil, fmt.Errorf("git clone target repo %q (%s): %w", m.Alias, redactURLUserinfo(m.GitURL), err)
		}

		baseBranch := m.DefaultBranch
		if baseBranch == "" {
			if detected, detErr := b.runGit(ctx, workDir, "symbolic-ref", "--short", "HEAD"); detErr == nil && detected != "" {
				baseBranch = detected
			} else {
				baseBranch = "main"
			}
		}

		hasHead := false
		if _, err := b.runGit(ctx, workDir, "rev-parse", "--verify", "HEAD"); err == nil {
			hasHead = true
		}

		if hasHead {
			_, _ = b.runGit(ctx, workDir, "checkout", baseBranch)
			if _, err := b.runGit(ctx, workDir, "checkout", "-B", pushBranch); err != nil {
				return nil, fmt.Errorf("repo %q checkout %q: %w", m.Alias, pushBranch, err)
			}
		} else {
			if _, err := b.runGit(ctx, workDir, "checkout", "--orphan", pushBranch); err != nil {
				return nil, fmt.Errorf("repo %q orphan checkout %q: %w", m.Alias, pushBranch, err)
			}
		}

		if err := cleanWorkingTree(workDir); err != nil {
			return nil, fmt.Errorf("repo %q clean tree: %w", m.Alias, err)
		}
		if _, err := copyDirExcludingGit(subtreeDir, workDir); err != nil {
			return nil, fmt.Errorf("repo %q copy checkpoint subtree: %w", m.Alias, err)
		}

		repoScopedCP := *cp
		repoScopedCP.RepoID = m.RepoID
		largeRecords, manifestPath, err := b.applyLargeFilePolicy(ctx, workDir, &repoScopedCP, m.LargeFilePolicy, threshold, artifactBase)
		if err != nil {
			return nil, fmt.Errorf("repo %q apply policy %q: %w", m.Alias, m.LargeFilePolicy, err)
		}

		if _, err := b.runGit(ctx, workDir, "add", "--all"); err != nil {
			return nil, fmt.Errorf("repo %q git add: %w", m.Alias, err)
		}

		statusOut, err := b.runGit(ctx, workDir, "status", "--porcelain")
		if err != nil {
			return nil, fmt.Errorf("repo %q git status: %w", m.Alias, err)
		}
		if strings.TrimSpace(statusOut) == "" {
			outcomes[i] = RepoExportOutcome{
				RepoID:          m.RepoID,
				Alias:           m.Alias,
				GitURL:          m.GitURL,
				MountPath:       m.MountPath,
				Skipped:         true,
				Reason:          "no changes in mounted subtree",
				BaseBranch:      baseBranch,
				LargeFilePolicy: m.LargeFilePolicy,
			}
			continue
		}

		changedFiles, err := stagedChangedFiles(ctx, b, workDir, hasHead)
		if err != nil {
			return nil, fmt.Errorf("repo %q diff staged files: %w", m.Alias, err)
		}

		prepared[i] = &preparedRepoExport{
			mount:        m,
			workDir:      workDir,
			baseBranch:   baseBranch,
			changedFiles: changedFiles,
			largeFiles:   largeRecords,
			manifestPath: manifestPath,
		}
		changedIndices = append(changedIndices, i)
	}

	// Pass 2: Build cross-linked companion PR metadata, commit, and non-force push ONLY modified repos.
	for _, idx := range changedIndices {
		p := prepared[idx]
		companions := make([]*preparedRepoExport, 0, len(changedIndices)-1)
		for _, otherIdx := range changedIndices {
			if otherIdx != idx {
				companions = append(companions, prepared[otherIdx])
			}
		}

		commitMsg := fmt.Sprintf("exorig(%s): %s\n\nProject-ID: %s\nRepo-Alias: %s\nMount-Path: %s\nCheckpoint-ID: %s\nInternal-Revision: %s\nTask-ID: %s\nAgent-ID: %s\nTest-Status: %s\nLarge-File-Policy: %s\n",
			p.mount.Alias, cp.Intent, req.ProjectID, p.mount.Alias, p.mount.MountPath, cp.ID, cp.Revision, cp.TaskID, cp.AgentID, cp.TestStatus, p.mount.LargeFilePolicy)

		if _, err := b.runGit(ctx, p.workDir,
			"-c", "user.name="+authorName,
			"-c", "user.email="+authorEmail,
			"commit", "-m", commitMsg,
		); err != nil {
			return nil, fmt.Errorf("repo %q git commit: %w", p.mount.Alias, err)
		}

		commitSHA, err := b.runGit(ctx, p.workDir, "rev-parse", "HEAD")
		if err != nil {
			return nil, fmt.Errorf("repo %q rev-parse HEAD: %w", p.mount.Alias, err)
		}

		// SAFETY INVARIANT: Push ONLY to refs/heads/exorig/cp-<id>, NEVER --force, NEVER main/master.
		repoToken := resolveMountAuthToken(p.mount.AuthToken, req.AuthToken)
		refspec := fmt.Sprintf("refs/heads/%s:refs/heads/%s", pushBranch, pushBranch)
		if _, err := b.runGitWithAuth(ctx, p.workDir, p.mount.GitURL, repoToken, "push", "origin", refspec); err != nil {
			return nil, fmt.Errorf("repo %q git push %s: %w", p.mount.Alias, pushBranch, err)
		}

		pr := buildMultiRepoPRMetadata(cp, req.ProjectID, p, pushBranch, companions)
		outcomes[idx] = RepoExportOutcome{
			RepoID:            p.mount.RepoID,
			Alias:             p.mount.Alias,
			GitURL:            p.mount.GitURL,
			MountPath:         p.mount.MountPath,
			Skipped:           false,
			Branch:            pushBranch,
			BaseBranch:        p.baseBranch,
			CommitSHA:         commitSHA,
			LargeFilePolicy:   p.mount.LargeFilePolicy,
			ChangedFiles:      p.changedFiles,
			LargeFilesHandled: p.largeFiles,
			ManifestPath:      p.manifestPath,
			PRTitle:           pr.Title,
			PRBody:            pr.Body,
			PR:                &pr,
		}
	}

	return &ExportProjectCheckpointResult{
		TenantID:     cp.TenantID,
		ProjectID:    req.ProjectID,
		CheckpointID: cp.ID,
		Revision:     cp.Revision,
		PushBranch:   pushBranch,
		Exports:      outcomes,
	}, nil
}

func resolveMountAuthToken(mountToken, requestToken string) string {
	if trimmed := strings.TrimSpace(mountToken); trimmed != "" {
		return trimmed
	}
	return strings.TrimSpace(requestToken)
}

func stagedChangedFiles(ctx context.Context, b *Bridge, workDir string, hasHead bool) ([]string, error) {
	var out string
	var err error
	if hasHead {
		out, err = b.runGit(ctx, workDir, "diff", "--cached", "--name-only")
	} else {
		out, err = b.runGit(ctx, workDir, "ls-files")
	}
	if err != nil {
		return nil, err
	}
	var files []string
	for _, line := range strings.Split(out, "\n") {
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			files = append(files, trimmed)
		}
	}
	sort.Strings(files)
	return files, nil
}

func buildMultiRepoPRMetadata(
	cp *checkpoint.SemanticCheckpoint,
	projectID string,
	target *preparedRepoExport,
	pushBranch string,
	companions []*preparedRepoExport,
) PRMetadata {
	pr := buildPRMetadata(cp, pushBranch, target.baseBranch, target.mount.LargeFilePolicy, target.largeFiles, target.manifestPath)
	pr.Title = fmt.Sprintf("[exorig/cp-%s][%s] %s", cp.ID, target.mount.Alias, cp.Intent)

	var extra strings.Builder
	extra.WriteString(pr.Body)
	extra.WriteString(fmt.Sprintf("\n### Multi-Repo Scope\n\n- **Project ID**: `%s`\n- **Repository Alias**: `%s` (`%s`)\n- **Mount Path**: `%s`\n- **Changed Files**: %d\n",
		projectID, target.mount.Alias, target.mount.RepoID, target.mount.MountPath, len(target.changedFiles)))

	if len(companions) > 0 {
		extra.WriteString("\n### Companion PRs from Same Checkpoint\n\n")
		for _, c := range companions {
			extra.WriteString(fmt.Sprintf("- **`%s`** (`%s`, mount `%s`): branch `%s` -> `%s` (%d files changed)\n",
				c.mount.Alias, c.mount.GitURL, c.mount.MountPath, pushBranch, c.baseBranch, len(c.changedFiles)))
		}
	}
	pr.Body = extra.String()
	pr.Labels = append(pr.Labels, "multi-repo", "repo:"+target.mount.Alias)
	return pr
}

func copyDirExcludingGit(srcDir, dstDir string) ([]string, error) {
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
		if err := copyFileContents(path, dstPath); err != nil {
			return err
		}
		copied = append(copied, filepath.ToSlash(rel))
		return nil
	})
	sort.Strings(copied)
	return copied, err
}

func copyFileContents(src, dst string) error {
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
