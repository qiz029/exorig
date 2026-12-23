package driver

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestMemoryDriverLifecycle(t *testing.T) {
	ctx := context.Background()
	d := NewMemoryDriver()

	repo, err := d.InitRepo(ctx, InitRepoRequest{
		TenantID:      "tenant-a",
		RepoID:        "workspace-1",
		DefaultBranch: "main",
	})
	if err != nil {
		t.Fatalf("InitRepo failed: %v", err)
	}
	if repo.DefaultBranch != "main" || repo.HeadRevision == "" {
		t.Fatalf("unexpected repo info: %+v", repo)
	}

	commit1, err := d.CommitRevision(ctx, CommitRevisionRequest{
		TenantID: "tenant-a",
		RepoID:   "workspace-1",
		Branch:   "main",
		Message:  "add initial files",
		Author:   "worker-1",
		Files: map[string][]byte{
			"src/main.go":         []byte("package main\n"),
			"assets/binary.dat":   []byte{0x01, 0x02, 0x03, 0x04},
			"docs/readme.md":      []byte("# Workspace\n"),
		},
	})
	if err != nil {
		t.Fatalf("CommitRevision failed: %v", err)
	}

	if _, err := d.CreateBranch(ctx, CreateBranchRequest{
		TenantID:   "tenant-a",
		RepoID:     "workspace-1",
		Branch:     "feature-x",
		FromBranch: "main",
	}); err != nil {
		t.Fatalf("CreateBranch failed: %v", err)
	}

	// Sparse hydration should only materialize matching subtrees.
	sparseDir := t.TempDir()
	syncRes, err := d.SyncWorkspace(ctx, SyncWorkspaceRequest{
		TenantID:     "tenant-a",
		RepoID:       "workspace-1",
		Branch:       "feature-x",
		WorkspaceDir: sparseDir,
		SparsePaths:  []string{"assets"},
	})
	if err != nil {
		t.Fatalf("SyncWorkspace sparse failed: %v", err)
	}
	if !reflect.DeepEqual(syncRes.HydratedPaths, []string{"assets/binary.dat"}) {
		t.Fatalf("expected only assets/binary.dat hydrated, got %v", syncRes.HydratedPaths)
	}
	if _, err := os.Stat(filepath.Join(sparseDir, "src/main.go")); !os.IsNotExist(err) {
		t.Fatalf("expected src/main.go NOT to exist in sparse workspace")
	}

	// Lock / status / unlock
	if _, err := d.Lock(ctx, DriverLockRequest{
		TenantID: "tenant-a",
		RepoID:   "workspace-1",
		Branch:   "feature-x",
		Paths:    []string{"assets/binary.dat"},
		Owner:    "worker-1",
	}); err != nil {
		t.Fatalf("Lock failed: %v", err)
	}
	locks, err := d.LockStatus(ctx, DriverLockStatusRequest{
		TenantID: "tenant-a",
		RepoID:   "workspace-1",
		Branch:   "feature-x",
	})
	if err != nil || len(locks) != 1 || locks[0].Path != "assets/binary.dat" || !locks[0].Advisory {
		t.Fatalf("unexpected LockStatus: %+v, err=%v", locks, err)
	}
	if err := d.Unlock(ctx, DriverUnlockRequest{
		TenantID: "tenant-a",
		RepoID:   "workspace-1",
		Branch:   "feature-x",
		Paths:    []string{"assets/binary.dat"},
		Owner:    "worker-1",
	}); err != nil {
		t.Fatalf("Unlock failed: %v", err)
	}

	// Export and Import round-trip
	exportDir := t.TempDir()
	expRes, err := d.ExportTree(ctx, ExportTreeRequest{
		TenantID: "tenant-a",
		RepoID:   "workspace-1",
		Revision: commit1.Revision,
		DestDir:  exportDir,
	})
	if err != nil {
		t.Fatalf("ExportTree failed: %v", err)
	}
	if len(expRes.ExportedPaths) != 3 {
		t.Fatalf("expected 3 exported paths, got %v", expRes.ExportedPaths)
	}

	if err := os.WriteFile(filepath.Join(exportDir, "new.txt"), []byte("imported"), 0o644); err != nil {
		t.Fatal(err)
	}
	impRes, err := d.ImportTree(ctx, ImportTreeRequest{
		TenantID:  "tenant-a",
		RepoID:    "workspace-1",
		Branch:    "feature-x",
		SourceDir: exportDir,
		Message:   "import updated tree",
		Author:    "bridge",
		Replace:   true,
	})
	if err != nil {
		t.Fatalf("ImportTree failed: %v", err)
	}
	if len(impRes.ImportedPaths) != 4 {
		t.Fatalf("expected 4 imported paths, got %v", impRes.ImportedPaths)
	}
}

type recordedCmd struct {
	Workdir string
	Name    string
	Args    []string
}

type mockRunner struct {
	calls  []recordedCmd
	stdout string
}

func (m *mockRunner) Run(_ context.Context, workdir string, _ []string, name string, args ...string) ([]byte, []byte, error) {
	m.calls = append(m.calls, recordedCmd{Workdir: workdir, Name: name, Args: append([]string(nil), args...)})
	return []byte(m.stdout), nil, nil
}

func TestLoreDriverCLIInvocations(t *testing.T) {
	ctx := context.Background()
	runner := &mockRunner{stdout: `{"revision":"lore-rev-42"}`}
	d := NewLoreDriver(LoreConfig{
		BinaryPath:    "/usr/local/bin/lore",
		ServerURL:     "lores://10.0.1.10:41337",
		WorkspaceRoot: t.TempDir(),
		Runner:        runner,
	})

	if _, err := d.InitRepo(ctx, InitRepoRequest{TenantID: "t1", RepoID: "r1", DefaultBranch: "main"}); err != nil {
		t.Fatalf("InitRepo: %v", err)
	}
	if _, err := d.SyncWorkspace(ctx, SyncWorkspaceRequest{
		TenantID:     "t1",
		RepoID:       "r1",
		Branch:       "main",
		WorkspaceDir: t.TempDir(),
		SparsePaths:  []string{"assets/meshes", "config/core.json"},
	}); err != nil {
		t.Fatalf("SyncWorkspace: %v", err)
	}
	if _, err := d.Lock(ctx, DriverLockRequest{
		TenantID: "t1",
		RepoID:   "r1",
		Branch:   "dev",
		Paths:    []string{"assets/large.bin"},
		Owner:    "worker-9",
	}); err != nil {
		t.Fatalf("Lock: %v", err)
	}
	runner.stdout = `[{"branch":"dev","path":"assets/large.bin","owner":"worker-9"}]`
	locks, err := d.LockStatus(ctx, DriverLockStatusRequest{
		TenantID: "t1",
		RepoID:   "r1",
		Branch:   "dev",
		Paths:    []string{"assets/large.bin"},
	})
	if err != nil {
		t.Fatalf("LockStatus: %v", err)
	}
	if len(locks) != 1 || locks[0].Path != "assets/large.bin" || !locks[0].Advisory {
		t.Fatalf("unexpected locks: %+v", locks)
	}
	if err := d.Unlock(ctx, DriverUnlockRequest{
		TenantID: "t1",
		RepoID:   "r1",
		Branch:   "dev",
		Paths:    []string{"assets/large.bin"},
		Owner:    "worker-9",
	}); err != nil {
		t.Fatalf("Unlock: %v", err)
	}

	if len(runner.calls) != 5 {
		t.Fatalf("expected 5 CLI calls, got %d", len(runner.calls))
	}
	if got := strings.Join(runner.calls[2].Args, " "); got != "lock lock --branch dev assets/large.bin" {
		t.Fatalf("unexpected lock command: %q", got)
	}
	if got := strings.Join(runner.calls[3].Args, " "); got != "lock query --branch dev assets/large.bin" {
		t.Fatalf("unexpected lock query command: %q", got)
	}
	if got := strings.Join(runner.calls[4].Args, " "); got != "lock unlock --branch dev assets/large.bin" {
		t.Fatalf("unexpected unlock command: %q", got)
	}
}
