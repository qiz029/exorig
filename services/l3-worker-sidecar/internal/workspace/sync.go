package workspace

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
)

// SyncRequest refreshes remote tracking refs (`git fetch --prune`) and optionally
// integrates upstream changes (`mode: "merge"` or `"rebase"`) inside a workspace Git repository
// using an optional transient HTTPS auth token without mutating `.git/config`.
type SyncRequest struct {
	Repo      string `json:"repo,omitempty"`
	Alias     string `json:"alias,omitempty"`
	MountPath string `json:"mount_path,omitempty"`
	Remote    string `json:"remote,omitempty"`
	Mode      string `json:"mode,omitempty"` // "fetch" (default) | "merge" | "rebase"
	Ref       string `json:"ref,omitempty"`  // target branch ref (default: remote default or "main")
	AuthToken string `json:"auth_token,omitempty"`
}

// SyncResult reports the outcome of a workspace Git fetch/merge/rebase sync operation.
type SyncResult struct {
	OK                bool   `json:"ok"`
	Status            string `json:"status"` // "synced" | "conflict"
	RepoAlias         string `json:"repo_alias"`
	RepoDir           string `json:"repo_dir"`
	Branch            string `json:"branch"`
	FetchedRef        string `json:"fetched_ref"`
	HeadBefore        string `json:"head_before"`
	HeadAfter         string `json:"head_after"`
	HeadSHA           string `json:"head_sha"`
	RemoteURL         string `json:"remote_url"`
	RemoteRefsUpdated bool   `json:"remote_refs_updated"`
	Mode              string `json:"mode"`
	Merged            bool   `json:"merged"`
	Rebased           bool   `json:"rebased"`
	Conflict          bool   `json:"conflict"`
	Message           string `json:"message"`
}

// Sync executes `git fetch --prune <remote>` inside a validated workspace repository using
// transient `http.extraHeader` authentication, and when `mode` is `"merge"` or `"rebase"`,
// integrates `<remote>/<ref>` safely (aborting cleanly on dirty trees or merge/rebase conflicts).
func (b *Bootstrapper) Sync(ctx context.Context, req SyncRequest) (*SyncResult, error) {
	remote := strings.TrimSpace(req.Remote)
	if remote == "" {
		remote = "origin"
	}
	if strings.HasPrefix(remote, "-") || strings.ContainsAny(remote, " \t\r\n") {
		return nil, fmt.Errorf("%w: invalid remote name %q", ErrInvalidRepo, remote)
	}

	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode == "" {
		mode = "fetch"
	}
	if mode != "fetch" && mode != "merge" && mode != "rebase" {
		return nil, fmt.Errorf("%w: unsupported sync mode %q (expected fetch, merge, or rebase)", ErrInvalidRepo, req.Mode)
	}

	alias := strings.TrimSpace(req.Alias)
	if alias == "" {
		alias = strings.TrimSpace(req.Repo)
	}
	repoDir, err := b.resolvePushRepoDir(alias, req.MountPath)
	if err != nil {
		return nil, err
	}
	resolvedAlias := alias
	if resolvedAlias == "" {
		resolvedAlias = filepath.Base(repoDir)
	}

	remoteURL, err := b.runGit(ctx, repoDir, "remote", "get-url", remote)
	if err != nil {
		return nil, fmt.Errorf("resolve git remote %q: %w", remote, err)
	}
	safeRemoteURL := redactURLUserinfo(remoteURL)

	headBefore, _ := b.runGit(ctx, repoDir, "rev-parse", "HEAD")
	headBefore = strings.TrimSpace(headBefore)

	if _, err := b.runGitWithAuth(ctx, repoDir, remoteURL, req.AuthToken, "fetch", "--prune", remote); err != nil {
		return nil, fmt.Errorf("fetch remote %q: %w", remote, err)
	}

	branch, _ := b.runGit(ctx, repoDir, "rev-parse", "--abbrev-ref", "HEAD")
	branch = strings.TrimSpace(branch)

	targetRef := strings.TrimSpace(req.Ref)
	if targetRef != "" {
		if strings.HasPrefix(targetRef, "-") || strings.Contains(targetRef, "..") || strings.ContainsAny(targetRef, " \t\r\n") {
			return nil, fmt.Errorf("%w: invalid ref %q", ErrInvalidRepo, targetRef)
		}
		targetRef = strings.TrimPrefix(targetRef, remote+"/")
	} else {
		// Detect remote default branch (e.g. refs/remotes/origin/HEAD -> origin/main), fallback to "main"
		if sym, symErr := b.runGit(ctx, repoDir, "symbolic-ref", "--short", fmt.Sprintf("refs/remotes/%s/HEAD", remote)); symErr == nil {
			sym = strings.TrimSpace(sym)
			targetRef = strings.TrimPrefix(sym, remote+"/")
		}
		if targetRef == "" {
			if _, mainErr := b.runGit(ctx, repoDir, "rev-parse", "--verify", fmt.Sprintf("refs/remotes/%s/main", remote)); mainErr == nil {
				targetRef = "main"
			} else if branch != "" && branch != "HEAD" {
				targetRef = branch
			} else {
				targetRef = "main"
			}
		}
	}
	fetchedRef := fmt.Sprintf("%s/%s", remote, targetRef)

	res := &SyncResult{
		OK:                true,
		Status:            "synced",
		RepoAlias:         resolvedAlias,
		RepoDir:           repoDir,
		Branch:            branch,
		FetchedRef:        fetchedRef,
		HeadBefore:        headBefore,
		HeadAfter:         headBefore,
		HeadSHA:           headBefore,
		RemoteURL:         safeRemoteURL,
		RemoteRefsUpdated: true,
		Mode:              mode,
		Message:           fmt.Sprintf("Fetched %s cleanly", fetchedRef),
	}

	if mode == "merge" || mode == "rebase" {
		// Ensure git author identity exists for merge commits if needed.
		existingName, _ := b.runGit(ctx, repoDir, "config", "--get", "user.name")
		if strings.TrimSpace(existingName) == "" {
			_, _ = b.runGit(ctx, repoDir, "config", "user.name", defaultGitUserName)
		}
		existingEmail, _ := b.runGit(ctx, repoDir, "config", "--get", "user.email")
		if strings.TrimSpace(existingEmail) == "" {
			_, _ = b.runGit(ctx, repoDir, "config", "user.email", defaultGitUserEmail)
		}

		// Refuse to merge/rebase over a dirty working tree (avoid destroying in-progress edits).
		porcelain, _ := b.runGit(ctx, repoDir, "status", "--porcelain")
		if strings.TrimSpace(porcelain) != "" {
			res.OK = false
			res.Status = "conflict"
			res.Conflict = true
			res.Message = fmt.Sprintf("cannot %s %s: working tree has uncommitted changes", mode, fetchedRef)
			return res, nil
		}

		if mode == "merge" {
			if _, mergeErr := b.runGit(ctx, repoDir, "merge", "--no-edit", fetchedRef); mergeErr != nil {
				_, _ = b.runGit(ctx, repoDir, "merge", "--abort")
				res.OK = false
				res.Status = "conflict"
				res.Conflict = true
				res.Message = fmt.Sprintf("merge conflict integrating %s (aborted cleanly): %v", fetchedRef, mergeErr)
				return res, nil
			}
			res.Merged = true
			res.Message = fmt.Sprintf("Merged %s into %s", fetchedRef, branch)
		} else {
			if _, rebaseErr := b.runGit(ctx, repoDir, "rebase", fetchedRef); rebaseErr != nil {
				_, _ = b.runGit(ctx, repoDir, "rebase", "--abort")
				res.OK = false
				res.Status = "conflict"
				res.Conflict = true
				res.Message = fmt.Sprintf("rebase conflict onto %s (aborted cleanly): %v", fetchedRef, rebaseErr)
				return res, nil
			}
			res.Rebased = true
			res.Message = fmt.Sprintf("Rebased %s onto %s", branch, fetchedRef)
		}

		headAfter, _ := b.runGit(ctx, repoDir, "rev-parse", "HEAD")
		headAfter = strings.TrimSpace(headAfter)
		if headAfter != "" {
			res.HeadAfter = headAfter
			res.HeadSHA = headAfter
		}
	}

	return res, nil
}
