package workspace

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	defaultGitUserName  = "ExoRig Worker"
	defaultGitUserEmail = "worker@exorig.dev"
)

// PushRequest commits and pushes worker changes from a workspace repo back to a remote Git branch.
type PushRequest struct {
	Alias          string `json:"alias,omitempty"`
	MountPath      string `json:"mount_path,omitempty"`
	Branch         string `json:"branch,omitempty"`
	FallbackBranch string `json:"fallback_branch,omitempty"`
	DefaultBranch  string `json:"default_branch,omitempty"`
	CommitMessage  string `json:"commit_message,omitempty"`
	AuthToken      string `json:"auth_token,omitempty"` // Transient HTTPS token; never written to .git/config or logs
	Remote         string `json:"remote,omitempty"`
	AllowEmpty     bool   `json:"allow_empty,omitempty"`
	CommittedOnly  *bool  `json:"committed_only,omitempty"`
	IncludeDirty   bool   `json:"include_dirty,omitempty"`
	DryRun         bool   `json:"dry_run,omitempty"`
	Force          bool   `json:"force,omitempty"`
	GitUserName    string `json:"git_user_name,omitempty"`
	GitUserEmail   string `json:"git_user_email,omitempty"`
}

// UnpushedCommit describes a local git commit that has not yet been pushed to a remote.
type UnpushedCommit struct {
	Hash      string `json:"hash"`
	ShortHash string `json:"short_hash"`
	Subject   string `json:"subject"`
}

// UnpushedSummary reports read-only unpushed commit & dirty working-tree status.
type UnpushedSummary struct {
	Branch                string           `json:"branch"`
	Count                 int              `json:"count"`
	UncommittedFilesCount int              `json:"uncommitted_files_count"`
	Commits               []UnpushedCommit `json:"commits"`
}

// PushResult reports the outcome of a workspace Git push operation.
type PushResult struct {
	Status                string           `json:"status"` // "pushed" | "no_changes" | "dry_run"
	Branch                string           `json:"branch"`
	TargetBranch          string           `json:"target_branch"`
	CommitSHA             string           `json:"commit_sha"`
	LatestCommitSubject   string           `json:"latest_commit_subject,omitempty"`
	FilesChanged          int              `json:"files_changed"`
	CommitsToPush         int              `json:"commits_to_push"`
	UncommittedFilesCount int              `json:"uncommitted_files_count"`
	UnpushedCommits       []UnpushedCommit `json:"unpushed_commits,omitempty"`
	IncludeDirty          bool             `json:"include_dirty"`
	DryRun                bool             `json:"dry_run"`
	RemoteURL             string           `json:"remote_url"`
	UpToDate              bool             `json:"up_to_date,omitempty"`
}

func isProtectedBranch(branch, defaultBranch string) bool {
	lower := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(branch), "refs/heads/"))
	if lower == "" {
		return false
	}
	if lower == "main" || lower == "master" || strings.HasPrefix(lower, "release/") {
		return true
	}
	if def := strings.ToLower(strings.TrimSpace(defaultBranch)); def != "" && lower == def {
		return true
	}
	return false
}

func validatePushBranch(branch, defaultBranch string) error {
	if branch == "" {
		return fmt.Errorf("%w: branch is required", ErrInvalidRepo)
	}
	if strings.HasPrefix(branch, "-") ||
		strings.HasPrefix(branch, "+") ||
		strings.Contains(branch, ":") ||
		strings.Contains(branch, "..") ||
		strings.ContainsAny(branch, " \t\r\n") {
		return fmt.Errorf("%w: invalid branch name %q", ErrInvalidRepo, branch)
	}
	if isProtectedBranch(branch, defaultBranch) {
		return fmt.Errorf("%w: pushing to protected branch %q is forbidden", ErrInvalidRepo, branch)
	}
	return nil
}

// Push stages (only when IncludeDirty is true), commits, and pushes a workspace Git repository
// to `HEAD:refs/heads/<branch>` (strictly fast-forward, committed-only by default, NEVER
// force-pushing or pushing to protected branches) using transient HTTPS auth.
func (b *Bootstrapper) Push(ctx context.Context, req PushRequest) (*PushResult, error) {
	if req.Force {
		return nil, fmt.Errorf("%w: force push is forbidden", ErrInvalidRepo)
	}

	remote := strings.TrimSpace(req.Remote)
	if remote == "" {
		remote = "origin"
	}
	if strings.HasPrefix(remote, "-") || strings.ContainsAny(remote, " \t\r\n") {
		return nil, fmt.Errorf("%w: invalid remote name %q", ErrInvalidRepo, remote)
	}

	repoDir, err := b.resolvePushRepoDir(req.Alias, req.MountPath)
	if err != nil {
		return nil, err
	}

	// Resolve target branch: explicit branch -> current checked-out non-protected branch -> fallback_branch.
	branch := strings.TrimSpace(req.Branch)
	if branch == "" {
		if cur, curErr := b.runGit(ctx, repoDir, "symbolic-ref", "--short", "-q", "HEAD"); curErr == nil {
			cur = strings.TrimSpace(cur)
			if cur != "" && !isProtectedBranch(cur, req.DefaultBranch) {
				branch = cur
			}
		}
	}
	if branch == "" {
		branch = strings.TrimSpace(req.FallbackBranch)
	}
	if err := validatePushBranch(branch, req.DefaultBranch); err != nil {
		return nil, err
	}

	// Safe default: committed-only unless IncludeDirty=true or explicit CommittedOnly=false.
	includeDirty := req.IncludeDirty || (req.CommittedOnly != nil && !*req.CommittedOnly)
	committedOnly := !includeDirty

	remoteURL, err := b.runGit(ctx, repoDir, "remote", "get-url", remote)
	if err != nil {
		return nil, fmt.Errorf("resolve git remote %q: %w", remote, err)
	}
	safeRemoteURL := redactURLUserinfo(remoteURL)

	porcelain, err := b.runGit(ctx, repoDir, "status", "--porcelain")
	if err != nil {
		return nil, fmt.Errorf("git status: %w", err)
	}
	uncommittedCount := countNonEmptyLines(porcelain)

	headSHA, err := b.runGit(ctx, repoDir, "rev-parse", "HEAD")
	if err != nil {
		return nil, fmt.Errorf("resolve HEAD: %w", err)
	}
	headSHA = strings.TrimSpace(headSHA)
	commitSubject, _ := b.runGit(ctx, repoDir, "log", "-1", "--pretty=%s")
	commitSubject = strings.TrimSpace(commitSubject)

	hasUnpushed, committedFiles, commitsToPush := b.detectCommittedChangesAndCount(ctx, repoDir, remote, remoteURL, req.AuthToken, branch, headSHA, req.DefaultBranch)

	if req.DryRun {
		dryCommits := commitsToPush
		dryFiles := committedFiles
		if includeDirty && (uncommittedCount > 0 || req.AllowEmpty) {
			dryCommits++
			dryFiles += uncommittedCount
		}
		var unpushedCommits []UnpushedCommit
		if summary, inspectErr := b.inspectRepoUnpushed(ctx, repoDir, remote, req.DefaultBranch); inspectErr == nil && summary != nil && len(summary.Commits) > 0 {
			unpushedCommits = summary.Commits
		}
		return &PushResult{
			Status:                "dry_run",
			Branch:                branch,
			TargetBranch:          branch,
			CommitSHA:             headSHA,
			LatestCommitSubject:   commitSubject,
			FilesChanged:          dryFiles,
			CommitsToPush:         dryCommits,
			UncommittedFilesCount: uncommittedCount,
			UnpushedCommits:       unpushedCommits,
			IncludeDirty:          includeDirty,
			DryRun:                true,
			RemoteURL:             safeRemoteURL,
			UpToDate:              !hasUnpushed && (!includeDirty || uncommittedCount == 0),
		}, nil
	}

	// Ensure repo-local git author identity is configured (only needed when committing/pushing).
	userName := strings.TrimSpace(req.GitUserName)
	if userName == "" {
		existingName, _ := b.runGit(ctx, repoDir, "config", "--get", "user.name")
		if strings.TrimSpace(existingName) == "" {
			userName = defaultGitUserName
		}
	}
	if userName != "" {
		if _, err := b.runGit(ctx, repoDir, "config", "user.name", userName); err != nil {
			return nil, fmt.Errorf("set git user.name: %w", err)
		}
	}

	userEmail := strings.TrimSpace(req.GitUserEmail)
	if userEmail == "" {
		existingEmail, _ := b.runGit(ctx, repoDir, "config", "--get", "user.email")
		if strings.TrimSpace(existingEmail) == "" {
			userEmail = defaultGitUserEmail
		}
	}
	if userEmail != "" {
		if _, err := b.runGit(ctx, repoDir, "config", "user.email", userEmail); err != nil {
			return nil, fmt.Errorf("set git user.email: %w", err)
		}
	}

	// Safe default (CommittedOnly mode): NEVER stage, commit, or alter dirty/untracked files!
	if committedOnly {
		if !hasUnpushed {
			return &PushResult{
				Status:                "no_changes",
				Branch:                branch,
				TargetBranch:          branch,
				CommitSHA:             headSHA,
				LatestCommitSubject:   commitSubject,
				FilesChanged:          0,
				CommitsToPush:         0,
				UncommittedFilesCount: uncommittedCount,
				IncludeDirty:          false,
				DryRun:                false,
				RemoteURL:             safeRemoteURL,
				UpToDate:              true,
			}, nil
		}

		refspec := fmt.Sprintf("HEAD:refs/heads/%s", branch)
		pushOut, err := b.runGitWithAuth(ctx, repoDir, remoteURL, req.AuthToken, "push", remote, refspec)
		if err != nil {
			return nil, fmt.Errorf("push branch %q: %w", branch, err)
		}
		if strings.Contains(pushOut, "Everything up-to-date") {
			return &PushResult{
				Status:                "no_changes",
				Branch:                branch,
				TargetBranch:          branch,
				CommitSHA:             headSHA,
				LatestCommitSubject:   commitSubject,
				FilesChanged:          0,
				CommitsToPush:         0,
				UncommittedFilesCount: uncommittedCount,
				IncludeDirty:          false,
				DryRun:                false,
				RemoteURL:             safeRemoteURL,
				UpToDate:              true,
			}, nil
		}
		return &PushResult{
			Status:                "pushed",
			Branch:                branch,
			TargetBranch:          branch,
			CommitSHA:             headSHA,
			LatestCommitSubject:   commitSubject,
			FilesChanged:          committedFiles,
			CommitsToPush:         commitsToPush,
			UncommittedFilesCount: uncommittedCount,
			IncludeDirty:          false,
			DryRun:                false,
			RemoteURL:             safeRemoteURL,
		}, nil
	}

	// Explicit IncludeDirty mode: switch to branch, stage, commit, and push.
	if _, err := b.runGit(ctx, repoDir, "checkout", "-B", branch); err != nil {
		return nil, fmt.Errorf("checkout branch %q: %w", branch, err)
	}

	if _, err := b.runGit(ctx, repoDir, "add", "-A"); err != nil {
		return nil, fmt.Errorf("git add -A: %w", err)
	}

	porcelainAfter, err := b.runGit(ctx, repoDir, "status", "--porcelain")
	if err != nil {
		return nil, fmt.Errorf("git status: %w", err)
	}
	filesChanged := countNonEmptyLines(porcelainAfter)

	didCommit := false
	if filesChanged > 0 || req.AllowEmpty {
		msg := strings.TrimSpace(req.CommitMessage)
		if msg == "" {
			msg = fmt.Sprintf("exorig: worker changes on %s", branch)
		}
		commitArgs := []string{"commit", "-m", msg}
		if req.AllowEmpty {
			commitArgs = append(commitArgs, "--allow-empty")
		}
		if _, err := b.runGit(ctx, repoDir, commitArgs...); err != nil {
			return nil, fmt.Errorf("git commit: %w", err)
		}
		didCommit = true
	}

	headSHA, err = b.runGit(ctx, repoDir, "rev-parse", "HEAD")
	if err != nil {
		return nil, fmt.Errorf("resolve HEAD: %w", err)
	}
	headSHA = strings.TrimSpace(headSHA)
	commitSubject, _ = b.runGit(ctx, repoDir, "log", "-1", "--pretty=%s")
	commitSubject = strings.TrimSpace(commitSubject)

	finalCommitsToPush := commitsToPush
	if didCommit {
		finalCommitsToPush++
	} else {
		if !hasUnpushed {
			return &PushResult{
				Status:                "no_changes",
				Branch:                branch,
				TargetBranch:          branch,
				CommitSHA:             headSHA,
				LatestCommitSubject:   commitSubject,
				FilesChanged:          0,
				CommitsToPush:         0,
				UncommittedFilesCount: uncommittedCount,
				IncludeDirty:          true,
				DryRun:                false,
				RemoteURL:             safeRemoteURL,
				UpToDate:              true,
			}, nil
		}
		filesChanged = committedFiles
	}

	refspec := fmt.Sprintf("HEAD:refs/heads/%s", branch)
	pushOut, err := b.runGitWithAuth(ctx, repoDir, remoteURL, req.AuthToken, "push", remote, refspec)
	if err != nil {
		return nil, fmt.Errorf("push branch %q: %w", branch, err)
	}
	if strings.Contains(pushOut, "Everything up-to-date") {
		return &PushResult{
			Status:                "no_changes",
			Branch:                branch,
			TargetBranch:          branch,
			CommitSHA:             headSHA,
			LatestCommitSubject:   commitSubject,
			FilesChanged:          0,
			CommitsToPush:         0,
			UncommittedFilesCount: uncommittedCount,
			IncludeDirty:          true,
			DryRun:                false,
			RemoteURL:             safeRemoteURL,
			UpToDate:              true,
		}, nil
	}

	return &PushResult{
		Status:                "pushed",
		Branch:                branch,
		TargetBranch:          branch,
		CommitSHA:             headSHA,
		LatestCommitSubject:   commitSubject,
		FilesChanged:          filesChanged,
		CommitsToPush:         finalCommitsToPush,
		UncommittedFilesCount: uncommittedCount,
		IncludeDirty:          true,
		DryRun:                false,
		RemoteURL:             safeRemoteURL,
	}, nil
}

func (b *Bootstrapper) resolvePushRepoDir(alias, mountPath string) (string, error) {
	absRoot, err := filepath.Abs(filepath.Clean(b.WorkspaceRoot))
	if err != nil {
		return "", fmt.Errorf("%w: resolve workspace root: %v", ErrInvalidMountPath, err)
	}

	if strings.TrimSpace(mountPath) != "" || strings.TrimSpace(alias) != "" {
		target, err := ResolveMountPath(absRoot, alias, mountPath)
		if err != nil {
			return "", err
		}
		if !isGitRepoDir(target) {
			return "", fmt.Errorf("%w: target path %q is not a git repository", ErrInvalidRepo, target)
		}
		return target, nil
	}

	// Auto-detect a single git repo directly inside WorkspaceRoot.
	entries, err := os.ReadDir(absRoot)
	if err != nil {
		return "", fmt.Errorf("%w: read workspace root: %v", ErrInvalidRepo, err)
	}
	var found []string
	for _, entry := range entries {
		if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		candidate := filepath.Join(absRoot, entry.Name())
		if isGitRepoDir(candidate) {
			found = append(found, candidate)
		}
	}
	if len(found) == 1 {
		return found[0], nil
	}
	if len(found) == 0 {
		return "", fmt.Errorf("%w: no git repository found in workspace %q", ErrInvalidRepo, absRoot)
	}
	return "", fmt.Errorf("%w: multiple git repositories found in workspace; specify alias or mount_path", ErrInvalidRepo)
}

func (b *Bootstrapper) countCommitsBetween(ctx context.Context, repoDir, baseSHA, headSHA string) int {
	var rangeArg string
	if strings.TrimSpace(baseSHA) == "" {
		rangeArg = headSHA
	} else {
		rangeArg = baseSHA + ".." + headSHA
	}
	out, err := b.runGit(ctx, repoDir, "rev-list", "--count", rangeArg)
	if err != nil {
		return 1
	}
	n := 0
	for _, ch := range strings.TrimSpace(out) {
		if ch >= '0' && ch <= '9' {
			n = n*10 + int(ch-'0')
		}
	}
	return n
}

func (b *Bootstrapper) detectCommittedChangesAndCount(ctx context.Context, repoDir, remote, remoteURL, authToken, branch, headSHA, defaultBranch string) (bool, int, int) {
	// 1. Check live remote branch SHA first via `git ls-remote --heads <remote> refs/heads/<branch>`.
	if out, err := b.runGitWithAuth(ctx, repoDir, remoteURL, authToken, "ls-remote", "--heads", remote, "refs/heads/"+branch); err == nil {
		if remoteSHA := parseLsRemoteHeadSHA(out, "refs/heads/"+branch); remoteSHA != "" {
			if remoteSHA == headSHA {
				return false, 0, 0
			}
			commits := b.countCommitsBetween(ctx, repoDir, remoteSHA, headSHA)
			diffOut, diffErr := b.runGit(ctx, repoDir, "diff", "--name-only", remoteSHA+".."+headSHA)
			if diffErr != nil {
				return true, 0, commits
			}
			return true, countNonEmptyLines(diffOut), commits
		}
		hasUnpushed, files, commits := b.detectUnpushedCommitsWithCount(ctx, repoDir, remote, branch, headSHA, defaultBranch)
		if hasUnpushed {
			return true, files, commits
		}
		if allRefs, allErr := b.runGitWithAuth(ctx, repoDir, remoteURL, authToken, "ls-remote", "--heads", remote); allErr == nil && strings.TrimSpace(allRefs) == "" {
			return true, 0, b.countCommitsBetween(ctx, repoDir, "", headSHA)
		}
		return false, 0, 0
	}

	return b.detectUnpushedCommitsWithCount(ctx, repoDir, remote, branch, headSHA, defaultBranch)
}

func (b *Bootstrapper) detectUnpushedCommitsWithCount(ctx context.Context, repoDir, remote, branch, headSHA, defaultBranch string) (bool, int, int) {
	candidates := []string{
		fmt.Sprintf("refs/remotes/%s/%s", remote, branch),
		fmt.Sprintf("refs/remotes/%s/HEAD", remote),
	}
	if def := strings.TrimSpace(defaultBranch); def != "" {
		candidates = append(candidates, fmt.Sprintf("refs/remotes/%s/%s", remote, def))
	}
	candidates = append(candidates,
		fmt.Sprintf("refs/remotes/%s/main", remote),
		fmt.Sprintf("refs/remotes/%s/master", remote),
	)
	for _, ref := range candidates {
		baseSHA, err := b.runGit(ctx, repoDir, "rev-parse", "--verify", ref)
		if err != nil || strings.TrimSpace(baseSHA) == "" {
			continue
		}
		baseSHA = strings.TrimSpace(baseSHA)
		if baseSHA == headSHA {
			return false, 0, 0
		}
		commits := b.countCommitsBetween(ctx, repoDir, baseSHA, headSHA)
		diffOut, diffErr := b.runGit(ctx, repoDir, "diff", "--name-only", baseSHA+".."+headSHA)
		if diffErr != nil {
			return true, 0, commits
		}
		return true, countNonEmptyLines(diffOut), commits
	}
	return false, 0, 0
}

func parseLsRemoteHeadSHA(out, targetRef string) string {
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && fields[1] == targetRef {
			return strings.TrimSpace(fields[0])
		}
	}
	return ""
}

func (b *Bootstrapper) detectUnpushedCommits(ctx context.Context, repoDir, remote, branch, headSHA string) (bool, int) {
	// Compare against remote/<branch> if tracked locally; otherwise compare against remote/HEAD or remote/main.
	candidates := []string{
		fmt.Sprintf("refs/remotes/%s/%s", remote, branch),
		fmt.Sprintf("refs/remotes/%s/HEAD", remote),
		fmt.Sprintf("refs/remotes/%s/main", remote),
		fmt.Sprintf("refs/remotes/%s/master", remote),
	}
	for _, ref := range candidates {
		baseSHA, err := b.runGit(ctx, repoDir, "rev-parse", "--verify", ref)
		if err != nil || strings.TrimSpace(baseSHA) == "" {
			continue
		}
		if strings.TrimSpace(baseSHA) == headSHA {
			return false, 0
		}
		diffOut, diffErr := b.runGit(ctx, repoDir, "diff", "--name-only", baseSHA+".."+headSHA)
		if diffErr != nil {
			return true, 0
		}
		return true, countNonEmptyLines(diffOut)
	}
	return false, 0
}

func isGitRepoDir(dir string) bool {
	info, err := os.Stat(filepath.Join(dir, ".git"))
	return err == nil && (info.IsDir() || info.Mode().IsRegular())
}

func countNonEmptyLines(s string) int {
	n := 0
	for _, line := range strings.Split(s, "\n") {
		if strings.TrimSpace(line) != "" {
			n++
		}
	}
	return n
}

// InspectUnpushed inspects a workspace directory read-only for unpushed commits and dirty files.
// If workspaceDir is not a git repo and contains no git repos, it returns an empty summary with Count: 0.
func InspectUnpushed(ctx context.Context, workspaceDir, defaultBranch string) (*UnpushedSummary, error) {
	b := &Bootstrapper{WorkspaceRoot: workspaceDir}
	return b.InspectUnpushed(ctx, "", "", defaultBranch)
}

// InspectUnpushed inspects a workspace (or selected repo alias/mount_path) read-only for unpushed commits.
func (b *Bootstrapper) InspectUnpushed(ctx context.Context, alias, mountPath, defaultBranch string) (*UnpushedSummary, error) {
	empty := &UnpushedSummary{
		Branch:                "",
		Count:                 0,
		UncommittedFilesCount: 0,
		Commits:               []UnpushedCommit{},
	}

	if strings.TrimSpace(alias) != "" || strings.TrimSpace(mountPath) != "" {
		repoDir, err := b.resolvePushRepoDir(alias, mountPath)
		if err != nil {
			return nil, err
		}
		return b.inspectRepoUnpushed(ctx, repoDir, "origin", defaultBranch)
	}

	root := strings.TrimSpace(b.WorkspaceRoot)
	if root == "" {
		return empty, nil
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return empty, nil
	}

	var repoDirs []string
	if isGitRepoDir(absRoot) {
		repoDirs = append(repoDirs, absRoot)
	} else {
		entries, err := os.ReadDir(absRoot)
		if err != nil {
			return empty, nil
		}
		for _, entry := range entries {
			if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
				continue
			}
			candidate := filepath.Join(absRoot, entry.Name())
			if isGitRepoDir(candidate) {
				repoDirs = append(repoDirs, candidate)
			}
		}
	}

	if len(repoDirs) == 0 {
		return empty, nil
	}
	if len(repoDirs) == 1 {
		return b.inspectRepoUnpushed(ctx, repoDirs[0], "origin", defaultBranch)
	}

	combined := &UnpushedSummary{
		Commits: []UnpushedCommit{},
	}
	for _, repoDir := range repoDirs {
		part, err := b.inspectRepoUnpushed(ctx, repoDir, "origin", defaultBranch)
		if err != nil || part == nil {
			continue
		}
		if combined.Branch == "" && part.Branch != "" {
			combined.Branch = part.Branch
		}
		combined.UncommittedFilesCount += part.UncommittedFilesCount
		if len(part.Commits) > 0 {
			for _, c := range part.Commits {
				if len(combined.Commits) >= 50 {
					break
				}
				combined.Commits = append(combined.Commits, c)
			}
		}
	}
	combined.Count = len(combined.Commits)
	return combined, nil
}

func (b *Bootstrapper) inspectRepoUnpushed(ctx context.Context, repoDir, remote, defaultBranch string) (*UnpushedSummary, error) {
	if remote == "" {
		remote = "origin"
	}
	branchOut, err := b.runGit(ctx, repoDir, "symbolic-ref", "--short", "-q", "HEAD")
	branch := ""
	if err == nil {
		branch = strings.TrimSpace(branchOut)
	}

	porcelain, err := b.runGit(ctx, repoDir, "status", "--porcelain")
	if err != nil {
		return nil, fmt.Errorf("git status: %w", err)
	}
	uncommitted := countNonEmptyLines(porcelain)

	// Verify HEAD exists (empty repo with zero commits has no unpushed commits).
	if _, err := b.runGit(ctx, repoDir, "rev-parse", "--verify", "HEAD"); err != nil {
		return &UnpushedSummary{
			Branch:                branch,
			Count:                 0,
			UncommittedFilesCount: uncommitted,
			Commits:               []UnpushedCommit{},
		}, nil
	}

	// Find best base ref: @{upstream} -> origin/<branch> -> origin/<defaultBranch> -> origin/HEAD -> origin/main -> origin/master.
	var candidates []string
	candidates = append(candidates, "@{upstream}")
	if branch != "" {
		candidates = append(candidates, fmt.Sprintf("refs/remotes/%s/%s", remote, branch))
	}
	if def := strings.TrimSpace(defaultBranch); def != "" {
		candidates = append(candidates, fmt.Sprintf("refs/remotes/%s/%s", remote, def))
	}
	candidates = append(candidates,
		fmt.Sprintf("refs/remotes/%s/HEAD", remote),
		fmt.Sprintf("refs/remotes/%s/main", remote),
		fmt.Sprintf("refs/remotes/%s/master", remote),
	)

	baseRef := ""
	for _, ref := range candidates {
		if sha, vErr := b.runGit(ctx, repoDir, "rev-parse", "--verify", ref); vErr == nil && strings.TrimSpace(sha) != "" {
			baseRef = strings.TrimSpace(sha)
			break
		}
	}

	var logRange string
	if baseRef != "" {
		logRange = baseRef + "..HEAD"
	} else {
		logRange = "HEAD"
	}

	logOut, err := b.runGit(ctx, repoDir, "log", "--format=%H%x1f%h%x1f%s", "-n", "50", logRange)
	if err != nil {
		return nil, fmt.Errorf("git log %s: %w", logRange, err)
	}

	commits := parseUnpushedCommitLines(logOut)
	return &UnpushedSummary{
		Branch:                branch,
		Count:                 len(commits),
		UncommittedFilesCount: uncommitted,
		Commits:               commits,
	}, nil
}

func parseUnpushedCommitLines(out string) []UnpushedCommit {
	commits := []UnpushedCommit{}
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimRight(line, "\r")
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts := strings.SplitN(line, "\x1f", 3)
		if len(parts) < 2 {
			continue
		}
		subject := ""
		if len(parts) == 3 {
			subject = strings.TrimSpace(parts[2])
		}
		commits = append(commits, UnpushedCommit{
			Hash:      strings.TrimSpace(parts[0]),
			ShortHash: strings.TrimSpace(parts[1]),
			Subject:   subject,
		})
	}
	return commits
}
