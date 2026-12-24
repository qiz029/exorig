package repometa

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
)

type mockS3Client struct {
	mu      sync.RWMutex
	objects map[string][]byte // "bucket/key" -> bytes
}

func newMockS3Client() *mockS3Client {
	return &mockS3Client{objects: make(map[string][]byte)}
}

func (m *mockS3Client) PutObject(_ context.Context, in *s3.PutObjectInput, _ ...func(*s3.Options)) (*s3.PutObjectOutput, error) {
	b, err := io.ReadAll(in.Body)
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.objects[aws.ToString(in.Bucket)+"/"+aws.ToString(in.Key)] = b
	return &s3.PutObjectOutput{}, nil
}

func (m *mockS3Client) GetObject(_ context.Context, in *s3.GetObjectInput, _ ...func(*s3.Options)) (*s3.GetObjectOutput, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	b, ok := m.objects[aws.ToString(in.Bucket)+"/"+aws.ToString(in.Key)]
	if !ok {
		return nil, &types.NoSuchKey{Message: aws.String("not found")}
	}
	return &s3.GetObjectOutput{
		Body: io.NopCloser(bytes.NewReader(append([]byte(nil), b...))),
	}, nil
}

func (m *mockS3Client) ListObjectsV2(_ context.Context, in *s3.ListObjectsV2Input, _ ...func(*s3.Options)) (*s3.ListObjectsV2Output, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	bucketPrefix := aws.ToString(in.Bucket) + "/"
	keyPrefix := aws.ToString(in.Prefix)
	var contents []types.Object
	for fullKey := range m.objects {
		if !strings.HasPrefix(fullKey, bucketPrefix) {
			continue
		}
		k := strings.TrimPrefix(fullKey, bucketPrefix)
		if strings.HasPrefix(k, keyPrefix) {
			keyCopy := k
			contents = append(contents, types.Object{Key: &keyCopy})
		}
	}
	return &s3.ListObjectsV2Output{Contents: contents}, nil
}

func TestS3RepoMetaStorePersistenceTenantIsolationAndURLScrubbing(t *testing.T) {
	ctx := context.Background()
	mockS3 := newMockS3Client()
	bucket := "exorig-lore-blobs-test"

	store1 := NewS3Store(mockS3, bucket)
	if err := store1.PutRepo(ctx, RepoManifest{
		TenantID:      "tenant-a",
		RepoID:        "repo-alpha",
		DefaultBranch: "main",
		Branches:      map[string]string{"main": "rev-1"},
	}); err != nil {
		t.Fatalf("PutRepo initial failed: %v", err)
	}

	// Update adds a new branch while preserving `main`.
	if err := store1.PutRepo(ctx, RepoManifest{
		TenantID: "tenant-a",
		RepoID:   "repo-alpha",
		Branches: map[string]string{"feat/ui": "rev-2"},
	}); err != nil {
		t.Fatalf("PutRepo branch update failed: %v", err)
	}

	// Tenant B repo isolated under tenant-b/repos/repo-beta/manifest.json.
	if err := store1.PutRepo(ctx, RepoManifest{
		TenantID:      "tenant-b",
		RepoID:        "repo-beta",
		DefaultBranch: "main",
		Branches:      map[string]string{"main": "rev-b1"},
	}); err != nil {
		t.Fatalf("PutRepo tenant-b failed: %v", err)
	}

	// Export record scrubs credentials from target_git_url.
	if err := store1.PutExport(ctx, ExportRecord{
		TenantID:     "tenant-a",
		RepoID:       "repo-alpha",
		CheckpointID: "cp-1",
		TargetGitURL: "https://x-access-token:SUPER_SECRET_PAT@github.com/org/repo.git?token=leak",
		PushBranch:   "exorig/cp-cp-1",
		BaseBranch:   "main",
		CommitSHA:    "deadbeef",
		Policy:       "manifest-pointer",
		ExportedAt:   time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC),
	}); err != nil {
		t.Fatalf("PutExport failed: %v", err)
	}

	// Verify exact S3 tenant-scoped key prefix `<tenantId>/repos/<repoId>/`.
	if _, ok := mockS3.objects[bucket+"/tenant-a/repos/repo-alpha/manifest.json"]; !ok {
		t.Fatalf("expected S3 key tenant-a/repos/repo-alpha/manifest.json")
	}
	if _, ok := mockS3.objects[bucket+"/tenant-a/repos/repo-alpha/exports/cp-1.json"]; !ok {
		t.Fatalf("expected S3 key tenant-a/repos/repo-alpha/exports/cp-1.json")
	}

	// Simulate Hub restart: brand-new S3Store reads back persisted repos & exports cleanly.
	store2 := NewS3Store(mockS3, bucket)
	reposA, err := store2.ListRepos(ctx, "tenant-a")
	if err != nil {
		t.Fatalf("ListRepos tenant-a failed: %v", err)
	}
	if len(reposA) != 1 || reposA[0].RepoID != "repo-alpha" || reposA[0].Branches["main"] != "rev-1" || reposA[0].Branches["feat/ui"] != "rev-2" {
		t.Fatalf("unexpected hydrated repos for tenant-a: %+v", reposA)
	}

	exports, err := store2.ListExports(ctx, "tenant-a", "repo-alpha")
	if err != nil || len(exports) != 1 {
		t.Fatalf("ListExports failed: %+v err=%v", exports, err)
	}
	if strings.Contains(exports[0].TargetGitURL, "SUPER_SECRET_PAT") || strings.Contains(exports[0].TargetGitURL, "token=leak") {
		t.Fatalf("SECURITY VIOLATION: secret leaked in persisted export URL: %q", exports[0].TargetGitURL)
	}
	if exports[0].TargetGitURL != "https://github.com/org/repo.git" {
		t.Fatalf("unexpected scrubbed URL: %q", exports[0].TargetGitURL)
	}

	// Path traversal in tenant/repo rejected.
	if err := store2.PutRepo(ctx, RepoManifest{TenantID: "../evil", RepoID: "r1"}); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("expected ErrInvalidArgument for traversal tenant_id, got %v", err)
	}
	if _, err := store2.GetRepo(ctx, "tenant-a", "missing-repo"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
}
