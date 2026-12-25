package workspace

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestSyncFetchesRemoteRefsWithoutMutatingWorkingTreeOrGitConfig(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	remoteDir := filepath.Join(tmp, "remote.git")
	seedDir := filepath.Join(tmp, "seed")
	wsRoot := filepath.Join(tmp, "workspace")

	run := func(dir string, args ...string) string {
		t.Helper()
		cmd := exec.CommandContext(ctx, "git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Tester",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Tester",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, string(out))
		}
		return strings.TrimSpace(string(out))
	}

	if err := os.MkdirAll(remoteDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(seedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(wsRoot, 0o755); err != nil {
		t.Fatal(err)
	}

	run(remoteDir, "init", "--bare")
	run(seedDir, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(seedDir, "README.md"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run(seedDir, "add", ".")
	run(seedDir, "commit", "-m", "init")
	run(seedDir, "remote", "add", "origin", remoteDir)
	run(seedDir, "push", "-u", "origin", "main")

	// Clone into workspace/app
	repoDir := filepath.Join(wsRoot, "app")
	run(wsRoot, "clone", remoteDir, repoDir)

	// Push a brand new commit on remote main from seedDir
	if err := os.WriteFile(filepath.Join(seedDir, "README.md"), []byte("v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run(seedDir, "add", ".")
	run(seedDir, "commit", "-m", "remote update")
	remoteNewSHA := run(seedDir, "rev-parse", "HEAD")
	run(seedDir, "push", "origin", "main")

	// Leave a dirty untracked file in workspace/app to confirm Sync never touches working tree
	dirtyFile := filepath.Join(repoDir, "wip.txt")
	if err := os.WriteFile(dirtyFile, []byte("uncommitted"), 0o644); err != nil {
		t.Fatal(err)
	}

	bs := NewBootstrapper(wsRoot)
	res, err := bs.Sync(ctx, SyncRequest{
		Alias:     "app",
		AuthToken: "ghs_transient_token_must_not_persist",
	})
	if err != nil {
		t.Fatalf("Sync failed: %v", err)
	}
	if res.Status != "synced" || !res.RemoteRefsUpdated {
		t.Fatalf("unexpected sync result: %+v", res)
	}

	// origin/main inside workspace/app should now match remoteNewSHA
	fetchedSHA := run(repoDir, "rev-parse", "origin/main")
	if fetchedSHA != remoteNewSHA {
		t.Fatalf("expected origin/main=%s after Sync, got %s", remoteNewSHA, fetchedSHA)
	}

	// Dirty file untouched
	dirtyContent, err := os.ReadFile(dirtyFile)
	if err != nil || string(dirtyContent) != "uncommitted" {
		t.Fatalf("dirty file altered: %v %q", err, string(dirtyContent))
	}

	// Token must never appear in .git/config
	gitCfg, err := os.ReadFile(filepath.Join(repoDir, ".git", "config"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(gitCfg), "ghs_transient_token_must_not_persist") {
		t.Fatalf("transient auth token leaked into .git/config!")
	}
}
