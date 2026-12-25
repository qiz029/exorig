package workspace

import (
	"context"
	"fmt"
	"strings"
)

// SyncRequest refreshes remote tracking refs (git fetch) inside a workspace Git repository
// using an optional transient HTTPS auth token without mutating .git/config or the working tree.
type SyncRequest struct {
	Alias     string `json:"alias,omitempty"`
	MountPath string `json:"mount_path,omitempty"`
	Remote    string `json:"remote,omitempty"`
	AuthToken string `json:"auth_token,omitempty"` // Transient HTTPS token; never written to .git/config or logs
}

// SyncResult reports the outcome of a workspace Git fetch/sync operation.
type SyncResult struct {
	Status            string `json:"status"` // "synced"
	RepoDir           string `json:"repo_dir"`
	Branch            string `json:"branch"`
	HeadSHA           string `json:"head_sha"`
	RemoteURL         string `json:"remote_url"`
	RemoteRefsUpdated bool   `json:"remote_refs_updated"`
}

// Sync executes `git fetch --prune <remote>` inside a validated workspace repository using
// transient `http.extraHeader` authentication so workers can inspect or merge latest remote refs
// without persisting credentials inside the container.
func (b *Bootstrapper) Sync(ctx context.Context, req SyncRequest) (*SyncResult, error) {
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

	remoteURL, err := b.runGit(ctx, repoDir, "remote", "get-url", remote)
	if err != nil {
		return nil, fmt.Errorf("resolve git remote %q: %w", remote, err)
	}
	safeRemoteURL := redactURLUserinfo(remoteURL)

	if _, err := b.runGitWithAuth(ctx, repoDir, remoteURL, req.AuthToken, "fetch", "--prune", remote); err != nil {
		return nil, fmt.Errorf("fetch remote %q: %w", remote, err)
	}

	branch, _ := b.runGit(ctx, repoDir, "rev-parse", "--abbrev-ref", "HEAD")
	headSHA, _ := b.runGit(ctx, repoDir, "rev-parse", "HEAD")

	return &SyncResult{
		Status:            "synced",
		RepoDir:           repoDir,
		Branch:            strings.TrimSpace(branch),
		HeadSHA:           strings.TrimSpace(headSHA),
		RemoteURL:         safeRemoteURL,
		RemoteRefsUpdated: true,
	}, nil
}
