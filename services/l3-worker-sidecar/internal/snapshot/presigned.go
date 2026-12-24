package snapshot

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// UploadPresigned packs stateDir as tar.zst and uploads it via HTTP PUT to a presigned S3 URL
// with an exact Content-Length (so S3 presigned PUT never fails with chunked encoding).
func UploadPresigned(ctx context.Context, client *http.Client, stateDir, uploadURL string) (int64, error) {
	if strings.TrimSpace(stateDir) == "" {
		return 0, errors.New("snapshot: state_dir is required")
	}
	if err := validateHTTPURL(uploadURL); err != nil {
		return 0, fmt.Errorf("snapshot: invalid upload_url: %w", err)
	}
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		return 0, fmt.Errorf("snapshot: ensure state_dir: %w", err)
	}

	tmp, err := os.CreateTemp("", "exorig-snap-upload-*.tar.zst")
	if err != nil {
		return 0, fmt.Errorf("snapshot: create temp archive: %w", err)
	}
	tmpPath := tmp.Name()
	defer func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}()

	if err := writeTarZst(stateDir, tmp); err != nil {
		return 0, fmt.Errorf("snapshot: pack tar.zst: %w", err)
	}
	if _, err := tmp.Seek(0, io.SeekStart); err != nil {
		return 0, fmt.Errorf("snapshot: rewind archive: %w", err)
	}
	info, err := tmp.Stat()
	if err != nil {
		return 0, fmt.Errorf("snapshot: stat archive: %w", err)
	}

	if client == nil {
		client = &http.Client{Timeout: 5 * time.Minute}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, uploadURL, tmp)
	if err != nil {
		return 0, fmt.Errorf("snapshot: build PUT request: %w", err)
	}
	req.ContentLength = info.Size()
	req.Header.Set("Content-Type", "application/zstd")

	resp, err := client.Do(req)
	if err != nil {
		return 0, fmt.Errorf("snapshot: presigned upload failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return 0, fmt.Errorf("snapshot: presigned upload HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return info.Size(), nil
}

// RestorePresigned streams a tar.zst archive via HTTP GET from a presigned S3 URL
// and extracts it safely into targetDir.
func RestorePresigned(ctx context.Context, client *http.Client, downloadURL, targetDir string) (int, error) {
	if strings.TrimSpace(targetDir) == "" {
		return 0, errors.New("snapshot: target_dir is required")
	}
	if err := validateHTTPURL(downloadURL); err != nil {
		return 0, fmt.Errorf("snapshot: invalid download_url: %w", err)
	}

	if client == nil {
		client = &http.Client{Timeout: 5 * time.Minute}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, downloadURL, nil)
	if err != nil {
		return 0, fmt.Errorf("snapshot: build GET request: %w", err)
	}

	resp, err := client.Do(req)
	if err != nil {
		return 0, fmt.Errorf("snapshot: presigned download failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return 0, fmt.Errorf("snapshot: presigned download HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	extracted, err := extractTarZst(resp.Body, targetDir)
	if err != nil {
		return 0, fmt.Errorf("snapshot: extract presigned archive: %w", err)
	}
	return extracted, nil
}

// UploadSnapshotBundlePresigned packs state/, credential-free agent_homes/, and workspace/
// overlays into a tar.zst archive and uploads it via HTTP PUT with exact Content-Length.
func UploadSnapshotBundlePresigned(ctx context.Context, client *http.Client, opts BundleOptions, uploadURL string) (int64, []string, error) {
	if strings.TrimSpace(opts.StateDir) == "" && strings.TrimSpace(opts.WorkspaceDir) == "" {
		return 0, nil, errors.New("snapshot: state_dir is required")
	}
	if err := validateHTTPURL(uploadURL); err != nil {
		return 0, nil, fmt.Errorf("snapshot: invalid upload_url: %w", err)
	}

	tmp, err := os.CreateTemp("", "exorig-bundle-upload-*.tar.zst")
	if err != nil {
		return 0, nil, fmt.Errorf("snapshot: create temp archive: %w", err)
	}
	tmpPath := tmp.Name()
	defer func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}()

	warnings, err := PackSnapshotBundle(ctx, opts, tmp)
	if err != nil {
		return 0, warnings, fmt.Errorf("snapshot: pack bundle tar.zst: %w", err)
	}
	if _, err := tmp.Seek(0, io.SeekStart); err != nil {
		return 0, warnings, fmt.Errorf("snapshot: rewind archive: %w", err)
	}
	info, err := tmp.Stat()
	if err != nil {
		return 0, warnings, fmt.Errorf("snapshot: stat archive: %w", err)
	}

	if client == nil {
		client = &http.Client{Timeout: 5 * time.Minute}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, uploadURL, tmp)
	if err != nil {
		return 0, warnings, fmt.Errorf("snapshot: build PUT request: %w", err)
	}
	req.ContentLength = info.Size()
	req.Header.Set("Content-Type", "application/zstd")

	resp, err := client.Do(req)
	if err != nil {
		return 0, warnings, fmt.Errorf("snapshot: presigned upload failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return 0, warnings, fmt.Errorf("snapshot: presigned upload HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return info.Size(), warnings, nil
}

// RestoreSnapshotBundlePresigned downloads a structured (or legacy flat) tar.zst snapshot
// from a presigned URL and restores state/, credential-free agent_homes/, and workspace/ overlays.
func RestoreSnapshotBundlePresigned(ctx context.Context, client *http.Client, downloadURL string, opts BundleOptions) (BundleRestoreResult, error) {
	if strings.TrimSpace(opts.StateDir) == "" && strings.TrimSpace(opts.WorkspaceDir) == "" {
		return BundleRestoreResult{}, errors.New("snapshot: target_dir is required")
	}
	if err := validateHTTPURL(downloadURL); err != nil {
		return BundleRestoreResult{}, fmt.Errorf("snapshot: invalid download_url: %w", err)
	}

	if client == nil {
		client = &http.Client{Timeout: 5 * time.Minute}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, downloadURL, nil)
	if err != nil {
		return BundleRestoreResult{}, fmt.Errorf("snapshot: build GET request: %w", err)
	}

	resp, err := client.Do(req)
	if err != nil {
		return BundleRestoreResult{}, fmt.Errorf("snapshot: presigned download failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return BundleRestoreResult{}, fmt.Errorf("snapshot: presigned download HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	res, err := RestoreSnapshotBundle(ctx, resp.Body, opts)
	if err != nil {
		return res, fmt.Errorf("snapshot: restore presigned bundle: %w", err)
	}
	return res, nil
}

func validateHTTPURL(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return errors.New("must be a valid http(s) URL")
	}
	if !strings.EqualFold(u.Scheme, "http") && !strings.EqualFold(u.Scheme, "https") {
		return fmt.Errorf("unsupported URL scheme %q", u.Scheme)
	}
	return nil
}
