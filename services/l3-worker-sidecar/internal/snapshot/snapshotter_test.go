package snapshot

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestDualTrackSnapshotSaveAndRestore(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	storageRoot := filepath.Join(tmp, "s3-local")
	srcStateDir := filepath.Join(tmp, "state-src")
	dstStateDir := filepath.Join(tmp, "state-dst")

	// Populate agent native state directory with nested files
	if err := os.MkdirAll(filepath.Join(srcStateDir, "sessions"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcStateDir, "config.json"), []byte(`{"theme":"dark"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcStateDir, "sessions", "sess-42.jsonl"), []byte("{\"turn\":1}\n{\"turn\":2}\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	backend := NewLocalFileBackend("exorig-state", storageRoot)
	snap := NewSnapshotter(backend)

	manifest, err := snap.Save(ctx, SaveRequest{
		TenantID:     "tenant-omega",
		WorkerID:     "wrk-99",
		Seq:          3,
		AgentProfile: "claude-code",
		ACPSessionID: "sess-42",
		StateDir:     srcStateDir,
		Handoff: HandoffDocument{
			Objective:      "Refactor scheduler queue and verify benchmarks",
			VCSRevision:    "rev-7788",
			ActiveLeases:   []string{"assets/core/bundle.pak"},
			CompletedSteps: []string{"implemented priority queue"},
			PendingActions: []string{"run regression suite"},
			ArtifactURLs:   []string{"s3://exorig-artifacts/tenant-omega/preview-1.png"},
		},
	})
	if err != nil {
		t.Fatalf("Save failed: %v", err)
	}

	expectedArchiveURI := "s3://exorig-state/tenant-omega/workers/wrk-99/snapshots/3/state.tar.zst"
	expectedHandoffURI := "s3://exorig-state/tenant-omega/workers/wrk-99/snapshots/3/handoff.json"
	if manifest.NativeArchiveURI != expectedArchiveURI {
		t.Fatalf("unexpected NativeArchiveURI: got %q want %q", manifest.NativeArchiveURI, expectedArchiveURI)
	}
	if manifest.HandoffURI != expectedHandoffURI {
		t.Fatalf("unexpected HandoffURI: got %q want %q", manifest.HandoffURI, expectedHandoffURI)
	}
	if manifest.ArchiveSizeBytes <= 0 {
		t.Fatalf("expected non-empty tar.zst archive, got %d bytes", manifest.ArchiveSizeBytes)
	}

	// Verify both tracks exist on storage path
	for _, rel := range []string{
		"tenant-omega/workers/wrk-99/snapshots/3/state.tar.zst",
		"tenant-omega/workers/wrk-99/snapshots/3/handoff.json",
		"tenant-omega/workers/wrk-99/snapshots/3/manifest.json",
		"tenant-omega/workers/wrk-99/latest.json",
	} {
		if _, err := os.Stat(filepath.Join(storageRoot, filepath.FromSlash(rel))); err != nil {
			t.Fatalf("expected stored object %s: %v", rel, err)
		}
	}

	// Track 1 restore (same-agent lossless native archive + manifest)
	res, err := snap.Restore(ctx, RestoreRequest{
		TenantID:             "tenant-omega",
		WorkerID:             "wrk-99",
		TargetStateDir:       dstStateDir,
		RestoreNativeArchive: true,
	})
	if err != nil {
		t.Fatalf("Restore failed: %v", err)
	}
	if res.ExtractedFiles != 2 {
		t.Fatalf("expected 2 extracted files, got %d", res.ExtractedFiles)
	}
	if res.Manifest.ACPSessionID != "sess-42" || res.Manifest.Handoff.VCSRevision != "rev-7788" {
		t.Fatalf("manifest mismatch after restore: %+v", res.Manifest)
	}

	gotCfg, err := os.ReadFile(filepath.Join(dstStateDir, "config.json"))
	if err != nil || string(gotCfg) != `{"theme":"dark"}` {
		t.Fatalf("restored config.json mismatch: %q, err=%v", string(gotCfg), err)
	}
	gotSess, err := os.ReadFile(filepath.Join(dstStateDir, "sessions", "sess-42.jsonl"))
	if err != nil || string(gotSess) != "{\"turn\":1}\n{\"turn\":2}\n" {
		t.Fatalf("restored session log mismatch: %q, err=%v", string(gotSess), err)
	}

	// Track 2 restore only (cross-agent handoff without unpacking foreign native state)
	crossRes, err := snap.Restore(ctx, RestoreRequest{
		TenantID:             "tenant-omega",
		WorkerID:             "wrk-99",
		RestoreNativeArchive: false,
	})
	if err != nil {
		t.Fatalf("cross-agent restore failed: %v", err)
	}
	if crossRes.ExtractedFiles != 0 {
		t.Fatalf("expected 0 extracted files for handoff-only restore, got %d", crossRes.ExtractedFiles)
	}
	if crossRes.Manifest.Handoff.Objective != "Refactor scheduler queue and verify benchmarks" {
		t.Fatalf("handoff objective mismatch: %+v", crossRes.Manifest.Handoff)
	}
}
