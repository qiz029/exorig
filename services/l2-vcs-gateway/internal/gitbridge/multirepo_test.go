package gitbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/exorig/l2-vcs-gateway/internal/checkpoint"
	"github.com/exorig/l2-vcs-gateway/internal/driver"
)

func initNamedBareRepo(t *testing.T, name string, files map[string]string) (bareDir string, mainSHA string) {
	t.Helper()
	root := t.TempDir()
	bareDir = filepath.Join(root, name+".git")
	if err := os.MkdirAll(bareDir, 0o755); err != nil {
		t.Fatal(err)
	}
	mustGit(t, bareDir, "init", "--bare", "--initial-branch=main")

	seedDir := filepath.Join(root, "seed-"+name)
	mustGit(t, root, "clone", bareDir, seedDir)
	for rel, content := range files {
		full := filepath.Join(seedDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mustGit(t, seedDir, "add", "--all")
	mustGit(t, seedDir, "-c", "user.name=Tester", "-c", "user.email=test@exorig.internal", "commit", "-m", "seed "+name)
	mustGit(t, seedDir, "push", "origin", "HEAD:refs/heads/main")
	mainSHA = mustGit(t, bareDir, "rev-parse", "refs/heads/main")
	return bareDir, mainSHA
}

func TestValidateProjectRepoMounts(t *testing.T) {
	// Valid mounts including /workspace/ prefix normalization.
	valid, err := ValidateProjectRepoMounts([]ProjectRepoMount{
		{RepoID: "repo-fe", Alias: "frontend", GitURL: "https://example.com/fe.git", MountPath: "/workspace/frontend"},
		{RepoID: "repo-be", Alias: "backend", GitURL: "https://example.com/be.git", MountPath: "./services/backend/"},
	})
	if err != nil {
		t.Fatalf("expected valid mounts, got err: %v", err)
	}
	if valid[0].MountPath != "frontend" || valid[1].MountPath != "services/backend" {
		t.Fatalf("unexpected normalized mount paths: %+v", valid)
	}

	// Reject path traversal.
	_, err = ValidateProjectRepoMounts([]ProjectRepoMount{
		{RepoID: "r1", Alias: "a", GitURL: "https://example.com/a.git", MountPath: "../escape"},
	})
	if !errors.Is(err, ErrInvalidMountPath) {
		t.Fatalf("expected ErrInvalidMountPath for traversal, got %v", err)
	}

	// Reject overlapping mount subtrees.
	_, err = ValidateProjectRepoMounts([]ProjectRepoMount{
		{RepoID: "r1", Alias: "a", GitURL: "https://example.com/a.git", MountPath: "apps"},
		{RepoID: "r2", Alias: "b", GitURL: "https://example.com/b.git", MountPath: "apps/web"},
	})
	if !errors.Is(err, ErrOverlappingMounts) {
		t.Fatalf("expected ErrOverlappingMounts, got %v", err)
	}

	// Reject reserved VCS directories.
	_, err = ValidateProjectRepoMounts([]ProjectRepoMount{
		{RepoID: "r1", Alias: "a", GitURL: "https://example.com/a.git", MountPath: ".git/hooks"},
	})
	if !errors.Is(err, ErrInvalidMountPath) {
		t.Fatalf("expected ErrInvalidMountPath for .git, got %v", err)
	}
}

func TestMultiRepoUnifiedImportAndSplitPRCheckpointExport(t *testing.T) {
	ctx := context.Background()

	frontendBare, feMainSHA := initNamedBareRepo(t, "frontend", map[string]string{
		"README.md":    "# Frontend\n",
		"src/index.ts": "export const version = 1;\n",
	})
	backendBare, beMainSHA := initNamedBareRepo(t, "backend", map[string]string{
		"README.md":   "# Backend\n",
		"cmd/main.go": "package main\n",
	})

	vcs := driver.NewMemoryDriver()
	cpMgr := checkpoint.NewManager(checkpoint.NewMemoryStore())
	bridge := NewBridge(vcs, cpMgr, "s3://exorig-artifacts")

	mounts := []ProjectRepoMount{
		{
			RepoID:          "repo-fe",
			Alias:           "frontend",
			GitURL:          frontendBare,
			DefaultBranch:   "main",
			MountPath:       "/workspace/frontend",
			LargeFilePolicy: PolicyInline,
		},
		{
			RepoID:          "repo-be",
			Alias:           "backend",
			GitURL:          backendBare,
			DefaultBranch:   "main",
			MountPath:       "backend",
			LargeFilePolicy: PolicyManifestPointer,
		},
	}

	// 1. Unified import of BOTH bare repos into one project workspace branch.
	impRes, err := bridge.ImportProjectRepos(ctx, ImportProjectReposRequest{
		TenantID:  "tenant-multi",
		ProjectID: "proj-unified",
		Branch:    "main",
		Repos:     mounts,
	})
	if err != nil {
		t.Fatalf("ImportProjectRepos failed: %v", err)
	}
	if len(impRes.Repos) != 2 || impRes.Repos[0].SourceCommitSHA != feMainSHA || impRes.Repos[1].SourceCommitSHA != beMainSHA {
		t.Fatalf("unexpected import result: %+v", impRes)
	}

	// Verify unified tree contains both mounted subtrees.
	checkTree := t.TempDir()
	expTree, err := vcs.ExportTree(ctx, driver.ExportTreeRequest{
		TenantID: "tenant-multi",
		RepoID:   "proj-unified",
		Branch:   "main",
		DestDir:  checkTree,
	})
	if err != nil {
		t.Fatalf("ExportTree unified failed: %v", err)
	}
	if len(expTree.ExportedPaths) != 4 {
		t.Fatalf("expected 4 files in unified workspace, got %v", expTree.ExportedPaths)
	}

	// 2. Single-repo-only change (frontend ONLY): backend MUST be cleanly skipped!
	singleCommit, err := vcs.CommitRevision(ctx, driver.CommitRevisionRequest{
		TenantID: "tenant-multi",
		RepoID:   "proj-unified",
		Branch:   "main",
		Message:  "update frontend only",
		Author:   "worker-fe",
		Files: map[string][]byte{
			"frontend/src/index.ts": []byte("export const version = 2;\n"),
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	cpSingle, err := cpMgr.Create(ctx, checkpoint.CreateRequest{
		ID:         "20261223-fe-only",
		TenantID:   "tenant-multi",
		RepoID:     "proj-unified",
		Branch:     "main",
		Revision:   singleCommit.Revision,
		TaskID:     "task-101",
		AgentID:    "agent-fe",
		Intent:     "Bump frontend version to 2",
		Summary:    "Updated frontend entrypoint without modifying backend",
		TestStatus: checkpoint.TestStatusPassed,
	})
	if err != nil {
		t.Fatal(err)
	}

	singleExp, err := bridge.ExportProjectCheckpoint(ctx, ExportProjectCheckpointRequest{
		TenantID:                "tenant-multi",
		ProjectID:               "proj-unified",
		CheckpointID:            cpSingle.ID,
		Repos:                   mounts,
		LargeFileThresholdBytes: 1024,
	})
	if err != nil {
		t.Fatalf("ExportProjectCheckpoint (single repo) failed: %v", err)
	}
	if len(singleExp.Exports) != 2 {
		t.Fatalf("expected 2 export outcomes, got %d", len(singleExp.Exports))
	}
	if singleExp.Exports[0].Skipped || singleExp.Exports[0].Branch != "exorig/cp-20261223-fe-only" {
		t.Fatalf("expected frontend pushed on exorig/cp-20261223-fe-only, got %+v", singleExp.Exports[0])
	}
	if !singleExp.Exports[1].Skipped || singleExp.Exports[1].Branch != "" {
		t.Fatalf("expected untouched backend skipped, got %+v", singleExp.Exports[1])
	}

	// Verify backend.git does NOT have branch exorig/cp-20261223-fe-only, and main is untouched in both!
	beBranches := mustGit(t, backendBare, "for-each-ref", "--format=%(refname:short)", "refs/heads")
	if strings.Contains(beBranches, "exorig/cp-20261223-fe-only") {
		t.Fatalf("untouched backend repo should NOT have received a branch push: %s", beBranches)
	}
	if mustGit(t, frontendBare, "rev-parse", "refs/heads/main") != feMainSHA {
		t.Fatalf("SECURITY VIOLATION: frontend main mutated")
	}
	if mustGit(t, backendBare, "rev-parse", "refs/heads/main") != beMainSHA {
		t.Fatalf("SECURITY VIOLATION: backend main mutated")
	}

	// 3. Cross-repo change (BOTH frontend and backend, with large binary in backend under manifest-pointer):
	largeBin := bytes.Repeat([]byte{0x42, 0x99}, 1024) // 2048 bytes > 1024 threshold
	crossCommit, err := vcs.CommitRevision(ctx, driver.CommitRevisionRequest{
		TenantID: "tenant-multi",
		RepoID:   "proj-unified",
		Branch:   "main",
		Message:  "cross-repo feature update",
		Author:   "worker-fullstack",
		Files: map[string][]byte{
			"frontend/src/index.ts": []byte("export const version = 3;\n"),
			"backend/cmd/main.go":   []byte("package main\n// v3\n"),
			"backend/data/blob.bin": largeBin,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	cpCross, err := cpMgr.Create(ctx, checkpoint.CreateRequest{
		ID:          "20261223-cross",
		TenantID:    "tenant-multi",
		RepoID:      "proj-unified",
		Branch:      "main",
		Revision:    crossCommit.Revision,
		TaskID:      "task-102",
		AgentID:     "agent-coord",
		Intent:      "Ship v3 API contract across frontend and backend",
		Summary:     "Coordinated client/server v3 update with binary snapshot artifact",
		TestStatus:  checkpoint.TestStatusPassed,
		PreviewURLs: []string{"https://artifacts.exorig.internal/tenant-multi/v3-preview.png"},
	})
	if err != nil {
		t.Fatal(err)
	}

	crossExp, err := bridge.ExportProjectCheckpoint(ctx, ExportProjectCheckpointRequest{
		TenantID:                "tenant-multi",
		ProjectID:               "proj-unified",
		CheckpointID:            cpCross.ID,
		Repos:                   mounts,
		LargeFileThresholdBytes: 1024,
	})
	if err != nil {
		t.Fatalf("ExportProjectCheckpoint (cross-repo) failed: %v", err)
	}

	wantBranch := "exorig/cp-20261223-cross"
	for _, out := range crossExp.Exports {
		if out.Skipped {
			t.Fatalf("expected repo %q NOT skipped in cross-repo export: %+v", out.Alias, out)
		}
		if out.Branch != wantBranch {
			t.Fatalf("expected branch %q for %q, got %q", wantBranch, out.Alias, out.Branch)
		}
	}

	// Verify cross-linked companion PR references in both PR bodies!
	if !strings.Contains(crossExp.Exports[0].PRBody, "Companion PRs from Same Checkpoint") ||
		!strings.Contains(crossExp.Exports[0].PRBody, "`backend`") {
		t.Fatalf("frontend PR body missing companion link to backend:\n%s", crossExp.Exports[0].PRBody)
	}
	if !strings.Contains(crossExp.Exports[1].PRBody, "Companion PRs from Same Checkpoint") ||
		!strings.Contains(crossExp.Exports[1].PRBody, "`frontend`") {
		t.Fatalf("backend PR body missing companion link to frontend:\n%s", crossExp.Exports[1].PRBody)
	}

	// Verify `main` is STILL untouched in BOTH bare repos!
	if mustGit(t, frontendBare, "rev-parse", "refs/heads/main") != feMainSHA {
		t.Fatalf("SECURITY VIOLATION: frontend main mutated on cross-repo export")
	}
	if mustGit(t, backendBare, "rev-parse", "refs/heads/main") != beMainSHA {
		t.Fatalf("SECURITY VIOLATION: backend main mutated on cross-repo export")
	}

	// Clone exported branches from both bare repos and inspect contents.
	feVerify := filepath.Join(t.TempDir(), "fe-verify")
	mustGit(t, t.TempDir(), "clone", "--branch", wantBranch, frontendBare, feVerify)
	feContent, err := os.ReadFile(filepath.Join(feVerify, "src/index.ts"))
	if err != nil || string(feContent) != "export const version = 3;\n" {
		t.Fatalf("unexpected frontend exported content: %q err=%v", string(feContent), err)
	}

	beVerify := filepath.Join(t.TempDir(), "be-verify")
	mustGit(t, t.TempDir(), "clone", "--branch", wantBranch, backendBare, beVerify)
	beContent, err := os.ReadFile(filepath.Join(beVerify, "cmd/main.go"))
	if err != nil || !strings.Contains(string(beContent), "// v3") {
		t.Fatalf("unexpected backend exported content: %q err=%v", string(beContent), err)
	}
	// Oversized backend binary must be replaced by manifest-pointer entry!
	if _, err := os.Stat(filepath.Join(beVerify, "data/blob.bin")); !os.IsNotExist(err) {
		t.Fatalf("manifest-pointer policy must exclude oversized binary from backend git commit")
	}
	manifestBytes, err := os.ReadFile(filepath.Join(beVerify, ManifestRelPath))
	if err != nil {
		t.Fatalf("backend missing %s: %v", ManifestRelPath, err)
	}
	var manifest AssetManifest
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		t.Fatalf("invalid backend manifest json: %v", err)
	}
	if len(manifest.Artifacts) != 1 || manifest.Artifacts[0].Path != "data/blob.bin" {
		t.Fatalf("unexpected backend manifest: %+v", manifest)
	}
}
