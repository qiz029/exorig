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
	Alias         string `json:"alias,omitempty"`
	MountPath     string `json:"mount_path,omitempty"`
	Branch        string `json:"branch"`
	CommitMessage string `json:"commit_message,omitempty"`
	AuthToken     string `json:"auth_token,omitempty"` // Transient HTTPS token; never written to .git/config or logs
	Remote        string `json:"remote,omitempty"`
	AllowEmpty    bool   `json:"allow_empty,omitempty"`
	CommittedOnly bool   `json:"committed_only,omitempty"`
	Force         bool   `json:"force,omitempty"`
	GitUserName   string `json:"git_user_name,omitempty"`
	GitUserEmail  string `json:"git_user_email,omitempty"`
}

// PushResult reports the outcome of a workspace Git push operation.
type PushResult struct {
	Status              string `json:"status"` // "pushed" | "no_changes"
	Branch              string `json:"branch"`
	CommitSHA           string `json:"commit_sha"`
	LatestCommitSubject string `json:"latest_commit_subject,omitempty"`
	FilesChanged        int    `json:"files_changed"`
	RemoteURL           string `json:"remote_url"`
	UpToDate            bool   `json:"up_to_date,omitempty"`
}

// Push stages, commits (when dirty or AllowEmpty), and pushes a workspace Git repository
// to `HEAD:refs/heads/<branch>` (strictly fast-forward, NEVER force-pushing or pushing to
// protected branches) using transient HTTPS auth.
func (b *Bootstrapper) Push(ctx context.Context, req PushRequest) (*PushResult, error) {
	if req.Force {
		return nil, fmt.Errorf("%w: force push is forbidden", ErrInvalidRepo)
	}
	branch := strings.TrimSpace(req.Branch)
	if branch == "" {
		return nil, fmt.Errorf("%w: branch is required", ErrInvalidRepo)
	}
	if strings.HasPrefix(branch, "-") ||
		strings.HasPrefix(branch, "+") ||
		strings.Contains(branch, ":") ||
		strings.Contains(branch, "..") ||
		strings.ContainsAny(branch, " \t\r\n") {
		return nil, fmt.Errorf("%w: invalid branch name %q", ErrInvalidRepo, branch)
	}
	lowerBranch := strings.ToLower(strings.TrimPrefix(branch, "refs/heads/"))
	if lowerBranch == "main" || lowerBranch == "master" || strings.HasPrefix(lowerBranch, "release/") {
		return nil, fmt.Errorf("%w: pushing to protected branch %q is forbidden", ErrInvalidRepo, branch)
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

	// Ensure repo-local git author identity is configured.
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

	remoteURL, err := b.runGit(ctx, repoDir, "remote", "get-url", remote)
	if err != nil {
		return nil, fmt.Errorf("resolve git remote %q: %w", remote, err)
	}
	safeRemoteURL := redactURLUserinfo(remoteURL)

	// CommittedOnly mode: NEVER stage, commit, or alter dirty/untracked files!
	// Push HEAD:refs/heads/<branch> only when local HEAD differs from the remote branch
	// (or has commits ahead of the default remote base when the remote branch does not exist yet).
	if req.CommittedOnly {
		headSHA, err := b.runGit(ctx, repoDir, "rev-parse", "HEAD")
		if err != nil {
			return nil, fmt.Errorf("resolve HEAD: %w", err)
		}
		headSHA = strings.TrimSpace(headSHA)
		commitSubject, _ := b.runGit(ctx, repoDir, "log", "-1", "--pretty=%s")
		commitSubject = strings.TrimSpace(commitSubject)

		hasUnpushed, filesChanged := b.detectCommittedOnlyChanges(ctx, repoDir, remote, remoteURL, req.AuthToken, branch, headSHA)
		if !hasUnpushed {
			return &PushResult{
				Status:              "no_changes",
				Branch:              branch,
				CommitSHA:           headSHA,
				LatestCommitSubject: commitSubject,
				FilesChanged:        0,
				RemoteURL:           safeRemoteURL,
				UpToDate:            true,
			}, nil
		}

		refspec := fmt.Sprintf("HEAD:refs/heads/%s", branch)
		pushOut, err := b.runGitWithAuth(ctx, repoDir, remoteURL, req.AuthToken, "push", remote, refspec)
		if err != nil {
			return nil, fmt.Errorf("push branch %q: %w", branch, err)
		}
		if strings.Contains(pushOut, "Everything up-to-date") {
			return &PushResult{
				Status:              "no_changes",
				Branch:              branch,
				CommitSHA:           headSHA,
				LatestCommitSubject: commitSubject,
				FilesChanged:        0,
				RemoteURL:           safeRemoteURL,
				UpToDate:            true,
			}, nil
		}
		return &PushResult{
			Status:              "pushed",
			Branch:              branch,
			CommitSHA:           headSHA,
			LatestCommitSubject: commitSubject,
			FilesChanged:        filesChanged,
			RemoteURL:           safeRemoteURL,
		}, nil
	}

	// Switch to or create target branch.
	if _, err := b.runGit(ctx, repoDir, "checkout", "-B", branch); err != nil {
		return nil, fmt.Errorf("checkout branch %q: %w", branch, err)
	}

	// Stage all workspace modifications (including untracked and deleted files).
	if _, err := b.runGit(ctx, repoDir, "add", "-A"); err != nil {
		return nil, fmt.Errorf("git add -A: %w", err)
	}

	porcelain, err := b.runGit(ctx, repoDir, "status", "--porcelain")
	if err != nil {
		return nil, fmt.Errorf("git status: %w", err)
	}
	filesChanged := countNonEmptyLines(porcelain)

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

	headSHA, err := b.runGit(ctx, repoDir, "rev-parse", "HEAD")
	if err != nil {
		return nil, fmt.Errorf("resolve HEAD: %w", err)
	}
	headSHA = strings.TrimSpace(headSHA)
	commitSubject, _ := b.runGit(ctx, repoDir, "log", "-1", "--pretty=%s")
	commitSubject = strings.TrimSpace(commitSubject)

	// If working tree was clean (no new commit made by Push), check whether the agent already
	// created local unpushed commits relative to the remote branch or default remote HEAD.
	if !didCommit {
		hasUnpushed, unpushedFiles := b.detectUnpushedCommits(ctx, repoDir, remote, branch, headSHA)
		if !hasUnpushed {
			return &PushResult{
				Status:              "no_changes",
				Branch:              branch,
				CommitSHA:           headSHA,
				LatestCommitSubject: commitSubject,
				FilesChanged:        0,
				RemoteURL:           safeRemoteURL,
				UpToDate:            true,
			}, nil
		}
		filesChanged = unpushedFiles
	}

	refspec := fmt.Sprintf("HEAD:refs/heads/%s", branch)
	pushOut, err := b.runGitWithAuth(ctx, repoDir, remoteURL, req.AuthToken, "push", remote, refspec)
	if err != nil {
		return nil, fmt.Errorf("push branch %q: %w", branch, err)
	}
	if strings.Contains(pushOut, "Everything up-to-date") {
		return &PushResult{
			Status:              "no_changes",
			Branch:              branch,
			CommitSHA:           headSHA,
			LatestCommitSubject: commitSubject,
			FilesChanged:        0,
			RemoteURL:           safeRemoteURL,
			UpToDate:            true,
		}, nil
	}

	return &PushResult{
		Status:              "pushed",
		Branch:              branch,
		CommitSHA:           headSHA,
		LatestCommitSubject: commitSubject,
		FilesChanged:        filesChanged,
		RemoteURL:           safeRemoteURL,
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

func (b *Bootstrapper) detectCommittedOnlyChanges(ctx context.Context, repoDir, remote, remoteURL, authToken, branch, headSHA string) (bool, int) {
	// 1. Check live remote branch SHA first via `git ls-remote --heads <remote> refs/heads/<branch>`.
	if out, err := b.runGitWithAuth(ctx, repoDir, remoteURL, authToken, "ls-remote", "--heads", remote, "refs/heads/"+branch); err == nil {
		if remoteSHA := parseLsRemoteHeadSHA(out, "refs/heads/"+branch); remoteSHA != "" {
			if remoteSHA == headSHA {
				return false, 0
			}
			diffOut, diffErr := b.runGit(ctx, repoDir, "diff", "--name-only", remoteSHA+".."+headSHA)
			if diffErr != nil {
				return true, 0
			}
			return true, countNonEmptyLines(diffOut)
		}
		// Remote branch does not exist yet: push if HEAD has commits ahead of remote default branch
		// (or if remote has no tracked refs at all).
		hasUnpushed, count := b.detectUnpushedCommits(ctx, repoDir, remote, branch, headSHA)
		if hasUnpushed {
			return true, count
		}
		// Check whether remote has ANY refs at all; if remote is completely empty, push HEAD!
		if allRefs, allErr := b.runGitWithAuth(ctx, repoDir, remoteURL, authToken, "ls-remote", "--heads", remote); allErr == nil && strings.TrimSpace(allRefs) == "" {
			return true, 0
		}
		return false, 0
	}

	// Fallback to local remote-tracking refs if ls-remote failed.
	return b.detectUnpushedCommits(ctx, repoDir, remote, branch, headSHA)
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
