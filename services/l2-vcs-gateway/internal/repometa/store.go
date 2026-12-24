package repometa

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
)

var (
	ErrNotFound        = errors.New("repo metadata not found")
	ErrInvalidArgument = errors.New("invalid repo metadata argument")
)

// RepoManifest persists L2 repository registration and branch head revisions across Hub restarts.
type RepoManifest struct {
	TenantID      string            `json:"tenant_id"`
	RepoID        string            `json:"repo_id"`
	DefaultBranch string            `json:"default_branch"`
	Branches      map[string]string `json:"branches"`
	Metadata      map[string]string `json:"metadata,omitempty"`
	CreatedAt     time.Time         `json:"created_at"`
	UpdatedAt     time.Time         `json:"updated_at"`
}

// ExportRecord persists durable Git bridge export metadata under <tenantId>/repos/<repoId>/exports/.
type ExportRecord struct {
	TenantID     string    `json:"tenant_id"`
	RepoID       string    `json:"repo_id"`
	CheckpointID string    `json:"checkpoint_id"`
	TargetGitURL string    `json:"target_git_url"`
	PushBranch   string    `json:"push_branch"`
	BaseBranch   string    `json:"base_branch,omitempty"`
	CommitSHA    string    `json:"commit_sha,omitempty"`
	Policy       string    `json:"policy,omitempty"`
	ExportedAt   time.Time `json:"exported_at"`
}

// Store persists tenant-scoped repository manifests and export metadata.
type Store interface {
	PutRepo(ctx context.Context, manifest RepoManifest) error
	GetRepo(ctx context.Context, tenantID, repoID string) (*RepoManifest, error)
	ListRepos(ctx context.Context, tenantID string) ([]RepoManifest, error)
	PutExport(ctx context.Context, rec ExportRecord) error
	ListExports(ctx context.Context, tenantID, repoID string) ([]ExportRecord, error)
}

func validateSegment(name, value string) error {
	v := strings.TrimSpace(value)
	if v == "" || strings.Contains(v, "..") || strings.ContainsAny(v, "/\\\x00") {
		return fmt.Errorf("%w: invalid %s %q", ErrInvalidArgument, name, value)
	}
	return nil
}

// ScrubGitURL strips userinfo, tokens, and query strings before persisting export target URLs.
func ScrubGitURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme == "" {
		return trimmed
	}
	u.User = nil
	u.RawQuery = ""
	u.Fragment = ""
	return u.String()
}

func cloneManifest(m RepoManifest) RepoManifest {
	out := m
	out.Branches = make(map[string]string, len(m.Branches))
	for k, v := range m.Branches {
		out.Branches[k] = v
	}
	if m.Metadata != nil {
		out.Metadata = make(map[string]string, len(m.Metadata))
		for k, v := range m.Metadata {
			out.Metadata[k] = v
		}
	}
	return out
}

// MemoryStore is a thread-safe in-memory RepoManifest & ExportRecord store for offline tests.
type MemoryStore struct {
	mu      sync.RWMutex
	repos   map[string]RepoManifest   // "tenant::repo" -> manifest
	exports map[string][]ExportRecord // "tenant::repo" -> records
}

// NewMemoryStore creates an in-memory repometa Store.
func NewMemoryStore() *MemoryStore {
	return &MemoryStore{
		repos:   make(map[string]RepoManifest),
		exports: make(map[string][]ExportRecord),
	}
}

func memKey(tenantID, repoID string) string {
	return tenantID + "::" + repoID
}

func (m *MemoryStore) PutRepo(_ context.Context, manifest RepoManifest) error {
	if err := validateSegment("tenant_id", manifest.TenantID); err != nil {
		return err
	}
	if err := validateSegment("repo_id", manifest.RepoID); err != nil {
		return err
	}
	now := time.Now().UTC()
	if manifest.CreatedAt.IsZero() {
		manifest.CreatedAt = now
	}
	if manifest.UpdatedAt.IsZero() {
		manifest.UpdatedAt = now
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	k := memKey(manifest.TenantID, manifest.RepoID)
	if existing, ok := m.repos[k]; ok {
		if !existing.CreatedAt.IsZero() {
			manifest.CreatedAt = existing.CreatedAt
		}
		merged := cloneManifest(existing)
		if manifest.DefaultBranch != "" {
			merged.DefaultBranch = manifest.DefaultBranch
		}
		for b, rev := range manifest.Branches {
			merged.Branches[b] = rev
		}
		if len(manifest.Metadata) > 0 {
			if merged.Metadata == nil {
				merged.Metadata = make(map[string]string)
			}
			for mk, mv := range manifest.Metadata {
				merged.Metadata[mk] = mv
			}
		}
		merged.UpdatedAt = manifest.UpdatedAt
		m.repos[k] = merged
		return nil
	}
	m.repos[k] = cloneManifest(manifest)
	return nil
}

func (m *MemoryStore) GetRepo(_ context.Context, tenantID, repoID string) (*RepoManifest, error) {
	if err := validateSegment("tenant_id", tenantID); err != nil {
		return nil, err
	}
	if err := validateSegment("repo_id", repoID); err != nil {
		return nil, err
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	rec, ok := m.repos[memKey(tenantID, repoID)]
	if !ok {
		return nil, ErrNotFound
	}
	out := cloneManifest(rec)
	return &out, nil
}

func (m *MemoryStore) ListRepos(_ context.Context, tenantID string) ([]RepoManifest, error) {
	if err := validateSegment("tenant_id", tenantID); err != nil {
		return nil, err
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	var out []RepoManifest
	for _, rec := range m.repos {
		if rec.TenantID == tenantID {
			out = append(out, cloneManifest(rec))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].RepoID < out[j].RepoID })
	return out, nil
}

func (m *MemoryStore) PutExport(_ context.Context, rec ExportRecord) error {
	if err := validateSegment("tenant_id", rec.TenantID); err != nil {
		return err
	}
	if err := validateSegment("repo_id", rec.RepoID); err != nil {
		return err
	}
	if err := validateSegment("checkpoint_id", rec.CheckpointID); err != nil {
		return err
	}
	rec.TargetGitURL = ScrubGitURL(rec.TargetGitURL)
	if rec.ExportedAt.IsZero() {
		rec.ExportedAt = time.Now().UTC()
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	k := memKey(rec.TenantID, rec.RepoID)
	list := m.exports[k]
	replaced := false
	for i := range list {
		if list[i].CheckpointID == rec.CheckpointID {
			list[i] = rec
			replaced = true
			break
		}
	}
	if !replaced {
		list = append(list, rec)
	}
	m.exports[k] = list
	return nil
}

func (m *MemoryStore) ListExports(_ context.Context, tenantID, repoID string) ([]ExportRecord, error) {
	if err := validateSegment("tenant_id", tenantID); err != nil {
		return nil, err
	}
	if err := validateSegment("repo_id", repoID); err != nil {
		return nil, err
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	list := append([]ExportRecord(nil), m.exports[memKey(tenantID, repoID)]...)
	sort.Slice(list, func(i, j int) bool { return list[i].ExportedAt.After(list[j].ExportedAt) })
	return list, nil
}

// S3API captures the subset of AWS SDK v2 S3 operations used by S3Store.
type S3API interface {
	PutObject(ctx context.Context, params *s3.PutObjectInput, optFns ...func(*s3.Options)) (*s3.PutObjectOutput, error)
	GetObject(ctx context.Context, params *s3.GetObjectInput, optFns ...func(*s3.Options)) (*s3.GetObjectOutput, error)
	ListObjectsV2(ctx context.Context, params *s3.ListObjectsV2Input, optFns ...func(*s3.Options)) (*s3.ListObjectsV2Output, error)
}

// S3Store persists tenant-scoped repo manifests and export metadata under
// s3://<bucket>/<tenantId>/repos/<repoId>/ (KMS-encrypted bucket provisioned by L0).
type S3Store struct {
	client S3API
	bucket string
}

// NewS3Store constructs an S3-backed repometa Store.
func NewS3Store(client S3API, bucket string) *S3Store {
	return &S3Store{
		client: client,
		bucket: strings.TrimSpace(bucket),
	}
}

func repoManifestKey(tenantID, repoID string) string {
	return fmt.Sprintf("%s/repos/%s/manifest.json", tenantID, repoID)
}

func repoExportKey(tenantID, repoID, checkpointID string) string {
	return fmt.Sprintf("%s/repos/%s/exports/%s.json", tenantID, repoID, checkpointID)
}

func (s *S3Store) PutRepo(ctx context.Context, manifest RepoManifest) error {
	if err := validateSegment("tenant_id", manifest.TenantID); err != nil {
		return err
	}
	if err := validateSegment("repo_id", manifest.RepoID); err != nil {
		return err
	}
	now := time.Now().UTC()
	if manifest.UpdatedAt.IsZero() {
		manifest.UpdatedAt = now
	}

	// Merge with existing manifest if present so branch updates preserve prior branches.
	if existing, err := s.GetRepo(ctx, manifest.TenantID, manifest.RepoID); err == nil && existing != nil {
		merged := cloneManifest(*existing)
		if manifest.DefaultBranch != "" {
			merged.DefaultBranch = manifest.DefaultBranch
		}
		for b, rev := range manifest.Branches {
			merged.Branches[b] = rev
		}
		if len(manifest.Metadata) > 0 {
			if merged.Metadata == nil {
				merged.Metadata = make(map[string]string)
			}
			for mk, mv := range manifest.Metadata {
				merged.Metadata[mk] = mv
			}
		}
		merged.UpdatedAt = manifest.UpdatedAt
		manifest = merged
	} else {
		if manifest.CreatedAt.IsZero() {
			manifest.CreatedAt = now
		}
		if manifest.Branches == nil {
			manifest.Branches = map[string]string{}
		}
	}

	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal repo manifest: %w", err)
	}
	_, err = s.client.PutObject(ctx, &s3.PutObjectInput{
		Bucket:      aws.String(s.bucket),
		Key:         aws.String(repoManifestKey(manifest.TenantID, manifest.RepoID)),
		Body:        bytes.NewReader(data),
		ContentType: aws.String("application/json"),
	})
	if err != nil {
		return fmt.Errorf("s3 put repo manifest: %w", err)
	}
	return nil
}

func (s *S3Store) GetRepo(ctx context.Context, tenantID, repoID string) (*RepoManifest, error) {
	if err := validateSegment("tenant_id", tenantID); err != nil {
		return nil, err
	}
	if err := validateSegment("repo_id", repoID); err != nil {
		return nil, err
	}
	out, err := s.client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(repoManifestKey(tenantID, repoID)),
	})
	if err != nil {
		var noKey *types.NoSuchKey
		if errors.As(err, &noKey) || strings.Contains(err.Error(), "NoSuchKey") || strings.Contains(err.Error(), "NotFound") {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("s3 get repo manifest: %w", err)
	}
	defer out.Body.Close()

	var manifest RepoManifest
	if err := json.NewDecoder(io.LimitReader(out.Body, 4<<20)).Decode(&manifest); err != nil {
		return nil, fmt.Errorf("decode repo manifest: %w", err)
	}
	if manifest.Branches == nil {
		manifest.Branches = map[string]string{}
	}
	return &manifest, nil
}

func (s *S3Store) ListRepos(ctx context.Context, tenantID string) ([]RepoManifest, error) {
	if err := validateSegment("tenant_id", tenantID); err != nil {
		return nil, err
	}
	prefix := fmt.Sprintf("%s/repos/", tenantID)
	var manifests []RepoManifest
	var token *string
	for {
		out, err := s.client.ListObjectsV2(ctx, &s3.ListObjectsV2Input{
			Bucket:            aws.String(s.bucket),
			Prefix:            aws.String(prefix),
			ContinuationToken: token,
		})
		if err != nil {
			return nil, fmt.Errorf("s3 list repo manifests: %w", err)
		}
		for _, obj := range out.Contents {
			k := aws.ToString(obj.Key)
			if !strings.HasSuffix(k, "/manifest.json") {
				continue
			}
			rel := strings.TrimPrefix(k, prefix)
			repoID := strings.TrimSuffix(rel, "/manifest.json")
			if repoID == "" || strings.Contains(repoID, "/") {
				continue
			}
			m, err := s.GetRepo(ctx, tenantID, repoID)
			if err == nil && m != nil {
				manifests = append(manifests, *m)
			}
		}
		if !aws.ToBool(out.IsTruncated) || out.NextContinuationToken == nil {
			break
		}
		token = out.NextContinuationToken
	}
	sort.Slice(manifests, func(i, j int) bool { return manifests[i].RepoID < manifests[j].RepoID })
	return manifests, nil
}

func (s *S3Store) PutExport(ctx context.Context, rec ExportRecord) error {
	if err := validateSegment("tenant_id", rec.TenantID); err != nil {
		return err
	}
	if err := validateSegment("repo_id", rec.RepoID); err != nil {
		return err
	}
	if err := validateSegment("checkpoint_id", rec.CheckpointID); err != nil {
		return err
	}
	rec.TargetGitURL = ScrubGitURL(rec.TargetGitURL)
	if rec.ExportedAt.IsZero() {
		rec.ExportedAt = time.Now().UTC()
	}
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal export record: %w", err)
	}
	_, err = s.client.PutObject(ctx, &s3.PutObjectInput{
		Bucket:      aws.String(s.bucket),
		Key:         aws.String(repoExportKey(rec.TenantID, rec.RepoID, rec.CheckpointID)),
		Body:        bytes.NewReader(data),
		ContentType: aws.String("application/json"),
	})
	if err != nil {
		return fmt.Errorf("s3 put export record: %w", err)
	}
	return nil
}

func (s *S3Store) ListExports(ctx context.Context, tenantID, repoID string) ([]ExportRecord, error) {
	if err := validateSegment("tenant_id", tenantID); err != nil {
		return nil, err
	}
	if err := validateSegment("repo_id", repoID); err != nil {
		return nil, err
	}
	prefix := fmt.Sprintf("%s/repos/%s/exports/", tenantID, repoID)
	var records []ExportRecord
	var token *string
	for {
		out, err := s.client.ListObjectsV2(ctx, &s3.ListObjectsV2Input{
			Bucket:            aws.String(s.bucket),
			Prefix:            aws.String(prefix),
			ContinuationToken: token,
		})
		if err != nil {
			return nil, fmt.Errorf("s3 list export records: %w", err)
		}
		for _, obj := range out.Contents {
			k := aws.ToString(obj.Key)
			if !strings.HasSuffix(k, ".json") {
				continue
			}
			getOut, err := s.client.GetObject(ctx, &s3.GetObjectInput{
				Bucket: aws.String(s.bucket),
				Key:    aws.String(k),
			})
			if err != nil {
				continue
			}
			var rec ExportRecord
			decodeErr := json.NewDecoder(io.LimitReader(getOut.Body, 4<<20)).Decode(&rec)
			_ = getOut.Body.Close()
			if decodeErr == nil {
				records = append(records, rec)
			}
		}
		if !aws.ToBool(out.IsTruncated) || out.NextContinuationToken == nil {
			break
		}
		token = out.NextContinuationToken
	}
	sort.Slice(records, func(i, j int) bool { return records[i].ExportedAt.After(records[j].ExportedAt) })
	return records, nil
}
