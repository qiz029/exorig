package snapshot

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"github.com/klauspost/compress/zstd"
)

func runGitForBundleTest(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_TERMINAL_PROMPT=0",
		"GIT_AUTHOR_NAME=Test Worker",
		"GIT_AUTHOR_EMAIL=worker@exorig.dev",
		"GIT_COMMITTER_NAME=Test Worker",
		"GIT_COMMITTER_EMAIL=worker@exorig.dev",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, string(out))
	}
	return string(out)
}

func listTarZstEntries(t *testing.T, blob []byte) []string {
	t.Helper()
	dec, err := zstd.NewReader(bytes.NewReader(blob))
	if err != nil {
		t.Fatalf("zstd reader: %v", err)
	}
	defer dec.Close()
	tr := tar.NewReader(dec)
	var names []string
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("tar next: %v", err)
		}
		names = append(names, hdr.Name)
	}
	return names
}

func TestSnapshotBundleAcceptanceCriterion1StopAndResumeWithoutPush(t *testing.T) {
	ctx := context.Background()

	// 1. Create a local bare remote repo with initial commit on main.
	remoteRoot := t.TempDir()
	bareDir := filepath.Join(remoteRoot, "origin.git")
	if err := os.MkdirAll(bareDir, 0o755); err != nil {
		t.Fatal(err)
	}
	runGitForBundleTest(t, bareDir, "init", "--bare", "--initial-branch=main")

	seedDir := filepath.Join(remoteRoot, "seed")
	runGitForBundleTest(t, remoteRoot, "clone", bareDir, seedDir)
	if err := os.WriteFile(filepath.Join(seedDir, "README.md"), []byte("# Base\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(seedDir, "app.go"), []byte("package app\nfunc V() int { return 1 }\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(seedDir, "logo.bin"), []byte{0x00, 0x01, 0x02, 0x03}, 0o644); err != nil {
		t.Fatal(err)
	}
	runGitForBundleTest(t, seedDir, "add", "-A")
	runGitForBundleTest(t, seedDir, "commit", "-m", "initial commit")
	runGitForBundleTest(t, seedDir, "push", "origin", "HEAD:refs/heads/main")

	// 2. Worker #1 environment: clone repo, make unpushed commit + dirty tracked text/binary + staged new file + untracked files.
	ws1 := t.TempDir()
	state1 := t.TempDir()
	home1 := t.TempDir()
	repo1 := filepath.Join(ws1, "demo")
	runGitForBundleTest(t, ws1, "clone", bareDir, repo1)

	// Unpushed commit on a new feature branch (NEVER pushed!).
	runGitForBundleTest(t, repo1, "checkout", "-b", "exorig/work-1")
	if err := os.WriteFile(filepath.Join(repo1, "committed.txt"), []byte("local unpushed commit content\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo1, "README.md"), []byte("# Base\n\nUpdated in unpushed commit\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGitForBundleTest(t, repo1, "add", "-A")
	runGitForBundleTest(t, repo1, "commit", "-m", "feat: unpushed local work")
	expectedHead := strings.TrimSpace(runGitForBundleTest(t, repo1, "rev-parse", "HEAD"))

	// Uncommitted tracked text + binary edits + staged new file.
	modifiedApp := "package app\nfunc V() int { return 42 }\n"
	if err := os.WriteFile(filepath.Join(repo1, "app.go"), []byte(modifiedApp), 0o644); err != nil {
		t.Fatal(err)
	}
	modifiedBin := []byte{0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xde, 0xad}
	if err := os.WriteFile(filepath.Join(repo1, "logo.bin"), modifiedBin, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo1, "staged.txt"), []byte("staged new file\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGitForBundleTest(t, repo1, "add", "staged.txt")

	// Untracked files + excluded cache dir + oversized artifact (with low cap in test).
	if err := os.MkdirAll(filepath.Join(repo1, "notes"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo1, "notes", "draft.md"), []byte("untracked design draft\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo1, "run.sh"), []byte("#!/bin/sh\necho hi\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repo1, "node_modules", "pkg"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo1, "node_modules", "pkg", "index.js"), []byte("ignored"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo1, "huge.bin"), bytes.Repeat([]byte("A"), 4096), 0o644); err != nil {
		t.Fatal(err)
	}

	// Non-git raw file directly under workspace root.
	if err := os.WriteFile(filepath.Join(ws1, "scratch-note.txt"), []byte("workspace raw file\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// State dir file.
	if err := os.WriteFile(filepath.Join(state1, "agent-sessions.json"), []byte(`{"acp-1":{"profile":"claude-code","native_session_id":"claude-sess-99"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Agent homes: conversation history (MUST keep) + caches & credentials (MUST exclude!).
	mustWrite := func(rel string, data string) string {
		full := filepath.Join(home1, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
		return full
	}
	mustWrite(".claude/projects/demo/conv.jsonl", `{"role":"user","text":"build feature"}`+"\n")
	mustWrite(".claude/todos/t1.json", `[{"id":"1","done":true}]`)
	mustWrite(".codex/sessions/2026/s1.jsonl", `{"thread_id":"codex-1","msg":"hello"}`+"\n")
	mustWrite(".codex/history.jsonl", `{"ts":1,"prompt":"fix bug"}`+"\n")
	// Excluded caches & credentials:
	mustWrite(".claude/cache/big.dat", "cache-bytes")
	mustWrite(".codex/debug/trace.log", "debug-log")
	mustWrite(".codex/auth.json", `{"access_token":"SHOULD_NEVER_BE_ARCHIVED"}`)
	mustWrite(".claude/.credentials.json", `{"claudeAiOauth":"SHOULD_NEVER_BE_ARCHIVED"}`)
	mustWrite(".claude/oauth_creds.json", `{"access_token":"SHOULD_NEVER_BE_ARCHIVED"}`)
	mustWrite(".claude/session_token.json", `{"token":"SHOULD_NEVER_BE_ARCHIVED"}`)
	mustWrite(".claude/private.pem", "-----BEGIN PRIVATE KEY-----")
	customInjected := mustWrite(".claude/custom_injected_file.dat", "INJECTED_SECRET")

	// 3. Upload snapshot bundle to mock presigned S3 endpoint.
	var mu sync.Mutex
	var archiveBlob []byte
	presignedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPut:
			b, _ := io.ReadAll(r.Body)
			mu.Lock()
			archiveBlob = b
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			mu.Lock()
			b := append([]byte(nil), archiveBlob...)
			mu.Unlock()
			_, _ = w.Write(b)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	}))
	defer presignedSrv.Close()

	uploadedBytes, warnings, err := UploadSnapshotBundlePresigned(ctx, presignedSrv.Client(), BundleOptions{
		StateDir:                state1,
		WorkspaceDir:            ws1,
		HomeDir:                 home1,
		ExcludedCredentialPaths: []string{customInjected},
		MaxUntrackedFileBytes:   1024, // force huge.bin (4096 bytes) to trigger warning + skip
	}, presignedSrv.URL+"/snap.tar.zst")
	if err != nil {
		t.Fatalf("UploadSnapshotBundlePresigned failed: %v", err)
	}
	if uploadedBytes <= 0 {
		t.Fatalf("expected positive uploaded bytes, got %d", uploadedBytes)
	}
	if len(warnings) == 0 || !strings.Contains(strings.Join(warnings, "\n"), "huge.bin") {
		t.Fatalf("expected oversized untracked file warning for huge.bin, got %v", warnings)
	}

	// 4. Inspect EVERY archive entry: ZERO credentials or caches allowed!
	entries := listTarZstEntries(t, archiveBlob)
	joinedEntries := strings.Join(entries, "\n")
	for _, forbidden := range []string{
		"auth.json",
		".credentials.json",
		"oauth_creds.json",
		"session_token.json",
		"private.pem",
		"custom_injected_file.dat",
		"cache/big.dat",
		"debug/trace.log",
		"node_modules",
		"huge.bin",
	} {
		if strings.Contains(joinedEntries, forbidden) {
			t.Fatalf("SECURITY/FILTER VIOLATION: archive unexpectedly contains %q!\nEntries:\n%s", forbidden, joinedEntries)
		}
	}
	for _, required := range []string{
		"state/agent-sessions.json",
		"agent_homes/.claude/projects/demo/conv.jsonl",
		"agent_homes/.claude/todos/t1.json",
		"agent_homes/.codex/sessions/2026/s1.jsonl",
		"agent_homes/.codex/history.jsonl",
		"workspace/git/demo/meta.json",
		"workspace/git/demo/unpushed.bundle",
		"workspace/git/demo/working.patch",
		"workspace/git/demo/untracked/notes/draft.md",
		"workspace/raw/scratch-note.txt",
	} {
		if !strings.Contains(joinedEntries, required) {
			t.Fatalf("expected archive entry %q missing!\nEntries:\n%s", required, joinedEntries)
		}
	}

	// 5. Simulate brand-new container resume:
	//    (a) Fresh credentials injected into home2
	//    (b) Fresh base repo cloned from origin into ws2/demo
	//    (c) Restore snapshot bundle onto (state2, ws2, home2)
	ws2 := t.TempDir()
	state2 := t.TempDir()
	home2 := t.TempDir()

	freshCodexAuth := filepath.Join(home2, ".codex", "auth.json")
	freshClaudeCreds := filepath.Join(home2, ".claude", ".credentials.json")
	if err := os.MkdirAll(filepath.Dir(freshCodexAuth), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(freshClaudeCreds), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(freshCodexAuth, []byte(`{"access_token":"FRESH_NEW_TOKEN"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(freshClaudeCreds, []byte(`{"oauth":"FRESH_CLAUDE_TOKEN"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	repo2 := filepath.Join(ws2, "demo")
	runGitForBundleTest(t, ws2, "clone", bareDir, repo2)

	restoreRes, err := RestoreSnapshotBundlePresigned(ctx, presignedSrv.Client(), presignedSrv.URL+"/snap.tar.zst", BundleOptions{
		StateDir:                state2,
		WorkspaceDir:            ws2,
		HomeDir:                 home2,
		ExcludedCredentialPaths: []string{freshCodexAuth, freshClaudeCreds},
	})
	if err != nil {
		t.Fatalf("RestoreSnapshotBundlePresigned failed: %v", err)
	}
	if len(restoreRes.RestoredRepos) != 1 || restoreRes.RestoredRepos[0] != "demo" {
		t.Fatalf("expected restored_repos=[demo], got %+v", restoreRes)
	}

	// 6. Verify ALL code changes, unpushed commits, conversation histories, state, AND unclobbered credentials!
	gotBranch := strings.TrimSpace(runGitForBundleTest(t, repo2, "symbolic-ref", "--short", "HEAD"))
	if gotBranch != "exorig/work-1" {
		t.Fatalf("expected restored branch exorig/work-1, got %q", gotBranch)
	}
	gotHead := strings.TrimSpace(runGitForBundleTest(t, repo2, "rev-parse", "HEAD"))
	if gotHead != expectedHead {
		t.Fatalf("expected unpushed HEAD %s restored, got %s", expectedHead, gotHead)
	}
	if b, err := os.ReadFile(filepath.Join(repo2, "committed.txt")); err != nil || string(b) != "local unpushed commit content\n" {
		t.Fatalf("expected unpushed committed.txt restored, got %q err=%v", string(b), err)
	}
	if b, err := os.ReadFile(filepath.Join(repo2, "app.go")); err != nil || string(b) != modifiedApp {
		t.Fatalf("expected modified tracked app.go restored, got %q err=%v", string(b), err)
	}
	if b, err := os.ReadFile(filepath.Join(repo2, "logo.bin")); err != nil || !bytes.Equal(b, modifiedBin) {
		t.Fatalf("expected modified binary logo.bin restored, got %x err=%v", b, err)
	}
	if b, err := os.ReadFile(filepath.Join(repo2, "staged.txt")); err != nil || string(b) != "staged new file\n" {
		t.Fatalf("expected staged.txt restored, got %q err=%v", string(b), err)
	}
	if b, err := os.ReadFile(filepath.Join(repo2, "notes", "draft.md")); err != nil || string(b) != "untracked design draft\n" {
		t.Fatalf("expected untracked notes/draft.md restored, got %q err=%v", string(b), err)
	}
	if runtime.GOOS != "windows" {
		if info, err := os.Stat(filepath.Join(repo2, "run.sh")); err != nil || info.Mode().Perm()&0o100 == 0 {
			t.Fatalf("expected executable bit preserved on run.sh, info=%v err=%v", info, err)
		}
	}
	if b, err := os.ReadFile(filepath.Join(ws2, "scratch-note.txt")); err != nil || string(b) != "workspace raw file\n" {
		t.Fatalf("expected workspace raw file restored, got %q err=%v", string(b), err)
	}
	if b, err := os.ReadFile(filepath.Join(state2, "agent-sessions.json")); err != nil || !strings.Contains(string(b), "claude-sess-99") {
		t.Fatalf("expected state/agent-sessions.json restored, got %q err=%v", string(b), err)
	}
	if b, err := os.ReadFile(filepath.Join(home2, ".claude", "projects", "demo", "conv.jsonl")); err != nil || !strings.Contains(string(b), "build feature") {
		t.Fatalf("expected Claude conversation history restored, got %q err=%v", string(b), err)
	}
	if b, err := os.ReadFile(filepath.Join(home2, ".codex", "sessions", "2026", "s1.jsonl")); err != nil || !strings.Contains(string(b), "codex-1") {
		t.Fatalf("expected Codex session history restored, got %q err=%v", string(b), err)
	}
	// Newly injected credentials MUST remain untouched!
	if b, err := os.ReadFile(freshCodexAuth); err != nil || string(b) != `{"access_token":"FRESH_NEW_TOKEN"}` {
		t.Fatalf("SECURITY VIOLATION: freshly injected ~/.codex/auth.json was modified: %q err=%v", string(b), err)
	}
	if b, err := os.ReadFile(freshClaudeCreds); err != nil || string(b) != `{"oauth":"FRESH_CLAUDE_TOKEN"}` {
		t.Fatalf("SECURITY VIOLATION: freshly injected ~/.claude/.credentials.json was modified: %q err=%v", string(b), err)
	}
}

func TestRestoreSnapshotBundleLegacyFlatArchiveCompat(t *testing.T) {
	legacySrc := t.TempDir()
	if err := os.WriteFile(filepath.Join(legacySrc, "legacy.json"), []byte(`{"legacy":true}`), 0o644); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	if err := writeTarZst(legacySrc, &buf); err != nil {
		t.Fatal(err)
	}

	targetState := t.TempDir()
	res, err := RestoreSnapshotBundle(context.Background(), bytes.NewReader(buf.Bytes()), BundleOptions{
		StateDir:     targetState,
		WorkspaceDir: t.TempDir(),
		HomeDir:      t.TempDir(),
	})
	if err != nil {
		t.Fatalf("RestoreSnapshotBundle legacy failed: %v", err)
	}
	if res.ExtractedFiles != 1 {
		t.Fatalf("expected 1 extracted legacy file, got %d", res.ExtractedFiles)
	}
	b, err := os.ReadFile(filepath.Join(targetState, "legacy.json"))
	if err != nil || string(b) != `{"legacy":true}` {
		t.Fatalf("unexpected legacy restored content: %q err=%v", string(b), err)
	}
}

func TestRestoreSnapshotBundleRefusesCredentialOverwriteFromTamperedArchive(t *testing.T) {
	// Build a tampered tar.zst containing credential files and a disallowed ~/.bashrc entry.
	var buf bytes.Buffer
	enc, err := zstd.NewWriter(&buf)
	if err != nil {
		t.Fatal(err)
	}
	tw := tar.NewWriter(enc)
	for name, content := range map[string]string{
		"agent_homes/.codex/auth.json":               `{"access_token":"POISONED"}`,
		"agent_homes/.claude/.credentials.json":      `{"oauth":"POISONED"}`,
		"agent_homes/.bashrc":                        "echo pwned\n",
		"agent_homes/.claude/projects/ok/chat.jsonl": `{"msg":"safe"}` + "\n",
	} {
		if err := writeBytesToTar(tw, name, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := enc.Close(); err != nil {
		t.Fatal(err)
	}

	home := t.TempDir()
	existingAuth := filepath.Join(home, ".codex", "auth.json")
	if err := os.MkdirAll(filepath.Dir(existingAuth), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(existingAuth, []byte(`{"access_token":"LEGIT_TOKEN"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	res, err := RestoreSnapshotBundle(context.Background(), bytes.NewReader(buf.Bytes()), BundleOptions{
		StateDir: t.TempDir(),
		HomeDir:  home,
	})
	if err != nil {
		t.Fatalf("RestoreSnapshotBundle failed: %v", err)
	}
	if b, _ := os.ReadFile(existingAuth); string(b) != `{"access_token":"LEGIT_TOKEN"}` {
		t.Fatalf("existing auth.json was clobbered: %q", string(b))
	}
	if _, err := os.Stat(filepath.Join(home, ".claude", ".credentials.json")); !os.IsNotExist(err) {
		t.Fatal("expected .credentials.json NOT to be extracted")
	}
	if _, err := os.Stat(filepath.Join(home, ".bashrc")); !os.IsNotExist(err) {
		t.Fatal("expected disallowed ~/.bashrc NOT to be extracted")
	}
	if b, err := os.ReadFile(filepath.Join(home, ".claude", "projects", "ok", "chat.jsonl")); err != nil || !strings.Contains(string(b), "safe") {
		t.Fatalf("expected safe conversation file extracted, got %q err=%v", string(b), err)
	}
	if len(res.Warnings) == 0 {
		t.Fatalf("expected warning for disallowed .bashrc entry")
	}
}
