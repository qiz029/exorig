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

	// Wave 27: merge mode on dirty tree refuses safely with conflict=true
	dirtyMergeRes, err := bs.Sync(ctx, SyncRequest{
		Repo: "app",
		Mode: "merge",
		Ref:  "main",
	})
	if err != nil {
		t.Fatalf("Sync merge dirty returned err: %v", err)
	}
	if dirtyMergeRes.OK || !dirtyMergeRes.Conflict || dirtyMergeRes.Merged {
		t.Fatalf("expected dirty merge to report conflict=true without error: %+v", dirtyMergeRes)
	}

	// Remove dirty file -> clean merge fast-forwards HEAD to remoteNewSHA!
	if err := os.Remove(dirtyFile); err != nil {
		t.Fatal(err)
	}
	mergeRes, err := bs.Sync(ctx, SyncRequest{
		Repo: "app",
		Mode: "merge",
		Ref:  "main",
	})
	if err != nil {
		t.Fatalf("Sync merge clean failed: %v", err)
	}
	if !mergeRes.OK || !mergeRes.Merged || mergeRes.Conflict || mergeRes.HeadAfter != remoteNewSHA {
		t.Fatalf("unexpected clean merge result: %+v (want HeadAfter=%s)", mergeRes, remoteNewSHA)
	}

	// Create diverging local commit + conflicting remote commit -> merge conflict aborts cleanly!
	if err := os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("local-conflict\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run(repoDir, "add", ".")
	run(repoDir, "commit", "-m", "local change")

	if err := os.WriteFile(filepath.Join(seedDir, "README.md"), []byte("remote-conflict\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run(seedDir, "add", ".")
	run(seedDir, "commit", "-m", "remote conflicting change")
	run(seedDir, "push", "origin", "main")

	conflictRes, err := bs.Sync(ctx, SyncRequest{
		Repo: "app",
		Mode: "merge",
		Ref:  "main",
	})
	if err != nil {
		t.Fatalf("Sync conflicting merge returned err: %v", err)
	}
	if conflictRes.OK || !conflictRes.Conflict || conflictRes.Merged {
		t.Fatalf("expected conflict=true on diverging merge: %+v", conflictRes)
	}
	// Working tree must be clean after merge --abort
	if status := run(repoDir, "status", "--porcelain"); status != "" {
		t.Fatalf("expected clean tree after merge --abort, got %q", status)
	}

	// Rebase conflict also aborts cleanly
	rebaseConflictRes, err := bs.Sync(ctx, SyncRequest{
		Repo: "app",
		Mode: "rebase",
		Ref:  "main",
	})
	if err != nil {
		t.Fatalf("Sync conflicting rebase returned err: %v", err)
	}
	if rebaseConflictRes.OK || !rebaseConflictRes.Conflict || rebaseConflictRes.Rebased {
		t.Fatalf("expected conflict=true on diverging rebase: %+v", rebaseConflictRes)
	}

	// Push returns latest_commit_subject and up_to_date: true on second committed-only push
	committedOnlyTrue := true
	pushRes1, err := bs.Push(ctx, PushRequest{
		Alias:         "app",
		Branch:        "feat/w27-subject",
		CommittedOnly: &committedOnlyTrue,
	})
	if err != nil {
		t.Fatalf("Push 1 failed: %v", err)
	}
	if pushRes1.Status != "pushed" || pushRes1.LatestCommitSubject != "local change" {
		t.Fatalf("unexpected pushRes1: %+v", pushRes1)
	}
	pushRes2, err := bs.Push(ctx, PushRequest{
		Alias:         "app",
		Branch:        "feat/w27-subject",
		CommittedOnly: &committedOnlyTrue,
	})
	if err != nil {
		t.Fatalf("Push 2 failed: %v", err)
	}
	if pushRes2.Status != "no_changes" || !pushRes2.UpToDate {
		t.Fatalf("expected no_changes + up_to_date=true on second push: %+v", pushRes2)
	}
}
