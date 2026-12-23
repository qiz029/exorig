package snapshot

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/klauspost/compress/zstd"
)

// Snapshotter performs streaming tar.zst + handoff.json dual-track state snapshots.
type Snapshotter struct {
	backend StorageBackend
}

// NewSnapshotter constructs a dual-track Snapshotter over the given storage backend.
func NewSnapshotter(backend StorageBackend) *Snapshotter {
	return &Snapshotter{backend: backend}
}

// SnapshotPrefix returns the canonical S3 prefix:
// {tenant_id}/workers/{worker_id}/snapshots/{seq}
func SnapshotPrefix(tenantID, workerID string, seq int) string {
	return fmt.Sprintf("%s/workers/%s/snapshots/%d", tenantID, workerID, seq)
}

// LatestKey returns the canonical S3 key for the latest snapshot manifest pointer.
func LatestKey(tenantID, workerID string) string {
	return fmt.Sprintf("%s/workers/%s/latest.json", tenantID, workerID)
}

// Save streams a tar.zst archive of req.StateDir AND writes standardized handoff.json
// and manifest.json to s3://{bucket}/{tenant_id}/workers/{worker_id}/snapshots/{seq}/.
func (s *Snapshotter) Save(ctx context.Context, req SaveRequest) (SnapshotManifest, error) {
	if req.TenantID == "" || req.WorkerID == "" {
		return SnapshotManifest{}, errors.New("snapshot: tenantID and workerID are required")
	}
	if req.Seq <= 0 {
		return SnapshotManifest{}, errors.New("snapshot: seq must be positive")
	}
	if req.StateDir == "" {
		return SnapshotManifest{}, errors.New("snapshot: stateDir is required")
	}

	prefix := SnapshotPrefix(req.TenantID, req.WorkerID, req.Seq)
	archiveKey := prefix + "/state.tar.zst"
	handoffKey := prefix + "/handoff.json"
	manifestKey := prefix + "/manifest.json"

	// Stream tar -> zstd -> pipe -> storage backend without materializing uncompressed tar on disk.
	pr, pw := io.Pipe()
	go func() {
		err := writeTarZst(req.StateDir, pw)
		_ = pw.CloseWithError(err)
	}()

	archiveSize, err := s.backend.PutObject(ctx, archiveKey, "application/zstd", pr)
	if err != nil {
		return SnapshotManifest{}, fmt.Errorf("upload native archive: %w", err)
	}

	now := time.Now().UTC().Format(time.RFC3339)
	handoff := req.Handoff
	if handoff.SchemaVersion == "" {
		handoff.SchemaVersion = "1.0"
	}
	handoff.WorkerID = req.WorkerID
	handoff.TenantID = req.TenantID
	if handoff.SourceAgent == "" {
		handoff.SourceAgent = req.AgentProfile
	}
	handoff.UpdatedAt = now

	handoffBytes, err := json.MarshalIndent(handoff, "", "  ")
	if err != nil {
		return SnapshotManifest{}, fmt.Errorf("marshal handoff.json: %w", err)
	}
	if _, err := s.backend.PutObject(ctx, handoffKey, "application/json", bytes.NewReader(handoffBytes)); err != nil {
		return SnapshotManifest{}, fmt.Errorf("upload handoff.json: %w", err)
	}

	bucket := s.backend.BucketName()
	manifest := SnapshotManifest{
		Seq:              req.Seq,
		WorkerID:         req.WorkerID,
		TenantID:         req.TenantID,
		AgentProfile:     req.AgentProfile,
		ACPSessionID:     req.ACPSessionID,
		NativeArchiveURI: fmt.Sprintf("s3://%s/%s", bucket, archiveKey),
		HandoffURI:       fmt.Sprintf("s3://%s/%s", bucket, handoffKey),
		ArchiveSizeBytes: archiveSize,
		Handoff:          handoff,
		CreatedAt:        now,
	}

	manifestBytes, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return SnapshotManifest{}, fmt.Errorf("marshal manifest.json: %w", err)
	}
	if _, err := s.backend.PutObject(ctx, manifestKey, "application/json", bytes.NewReader(manifestBytes)); err != nil {
		return SnapshotManifest{}, fmt.Errorf("upload manifest.json: %w", err)
	}
	if _, err := s.backend.PutObject(ctx, LatestKey(req.TenantID, req.WorkerID), "application/json", bytes.NewReader(manifestBytes)); err != nil {
		return SnapshotManifest{}, fmt.Errorf("upload latest.json: %w", err)
	}

	return manifest, nil
}

// Restore fetches the snapshot manifest (latest or specified seq) and optionally
// extracts the Track 1 tar.zst archive into req.TargetStateDir.
func (s *Snapshotter) Restore(ctx context.Context, req RestoreRequest) (RestoreResult, error) {
	if req.TenantID == "" || req.WorkerID == "" {
		return RestoreResult{}, errors.New("snapshot: tenantID and workerID are required")
	}

	manifestKey := LatestKey(req.TenantID, req.WorkerID)
	if req.Seq > 0 {
		manifestKey = SnapshotPrefix(req.TenantID, req.WorkerID, req.Seq) + "/manifest.json"
	}

	rc, err := s.backend.GetObject(ctx, manifestKey)
	if err != nil {
		return RestoreResult{}, fmt.Errorf("fetch manifest %s: %w", manifestKey, err)
	}
	defer rc.Close()

	var manifest SnapshotManifest
	if err := json.NewDecoder(rc).Decode(&manifest); err != nil {
		return RestoreResult{}, fmt.Errorf("decode manifest: %w", err)
	}

	extracted := 0
	if req.RestoreNativeArchive {
		if req.TargetStateDir == "" {
			return RestoreResult{}, errors.New("snapshot: targetStateDir required when RestoreNativeArchive is true")
		}
		archiveKey := SnapshotPrefix(req.TenantID, req.WorkerID, manifest.Seq) + "/state.tar.zst"
		arcStream, err := s.backend.GetObject(ctx, archiveKey)
		if err != nil {
			return RestoreResult{}, fmt.Errorf("fetch native archive %s: %w", archiveKey, err)
		}
		defer arcStream.Close()

		n, err := extractTarZst(arcStream, req.TargetStateDir)
		if err != nil {
			return RestoreResult{}, fmt.Errorf("extract native archive: %w", err)
		}
		extracted = n
	}

	return RestoreResult{
		Manifest:       manifest,
		ExtractedFiles: extracted,
		RestoredAt:     time.Now().UTC(),
	}, nil
}

func writeTarZst(sourceDir string, dst io.Writer) error {
	enc, err := zstd.NewWriter(dst, zstd.WithEncoderLevel(zstd.SpeedDefault))
	if err != nil {
		return fmt.Errorf("zstd writer: %w", err)
	}
	tw := tar.NewWriter(enc)

	walkErr := filepath.WalkDir(sourceDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(sourceDir, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}

		info, err := d.Info()
		if err != nil {
			return err
		}
		// Skip non-regular, non-directory entries (sockets, FIFOs) safely.
		if !info.Mode().IsRegular() && !info.IsDir() {
			return nil
		}

		hdr, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return err
		}
		hdr.Name = filepath.ToSlash(rel)

		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		if info.Mode().IsRegular() {
			f, err := os.Open(path)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(tw, f)
			closeErr := f.Close()
			if copyErr != nil {
				return copyErr
			}
			if closeErr != nil {
				return closeErr
			}
		}
		return nil
	})

	twErr := tw.Close()
	encErr := enc.Close()
	if walkErr != nil {
		return walkErr
	}
	if twErr != nil {
		return twErr
	}
	return encErr
}

func extractTarZst(src io.Reader, targetDir string) (int, error) {
	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		return 0, err
	}
	cleanTarget, err := filepath.Abs(targetDir)
	if err != nil {
		return 0, err
	}

	dec, err := zstd.NewReader(src)
	if err != nil {
		return 0, fmt.Errorf("zstd reader: %w", err)
	}
	defer dec.Close()

	tr := tar.NewReader(dec)
	count := 0
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return count, fmt.Errorf("read tar header: %w", err)
		}

		rel := filepath.Clean(filepath.FromSlash(hdr.Name))
		if rel == "." || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
			return count, fmt.Errorf("unsafe tar entry path: %q", hdr.Name)
		}
		destPath := filepath.Join(cleanTarget, rel)
		if !strings.HasPrefix(destPath, cleanTarget+string(filepath.Separator)) && destPath != cleanTarget {
			return count, fmt.Errorf("tar entry escapes target dir: %q", hdr.Name)
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(destPath, 0o755); err != nil {
				return count, err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(destPath), 0o755); err != nil {
				return count, err
			}
			mode := fs.FileMode(hdr.Mode) & 0o777
			if mode == 0 {
				mode = 0o644
			}
			f, err := os.OpenFile(destPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
			if err != nil {
				return count, err
			}
			_, copyErr := io.Copy(f, tr)
			closeErr := f.Close()
			if copyErr != nil {
				return count, copyErr
			}
			if closeErr != nil {
				return count, closeErr
			}
			count++
		}
	}
	return count, nil
}
