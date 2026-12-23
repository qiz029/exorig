package snapshot

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

// StorageBackend abstracts object storage so S3 is used in production and
// LocalFileBackend can be used in deterministic unit tests.
type StorageBackend interface {
	BucketName() string
	PutObject(ctx context.Context, key string, contentType string, body io.Reader) (int64, error)
	GetObject(ctx context.Context, key string) (io.ReadCloser, error)
}

// LocalFileBackend stores objects under a root directory mirroring S3 key prefixes.
type LocalFileBackend struct {
	bucket  string
	rootDir string
}

// NewLocalFileBackend creates a filesystem-backed StorageBackend rooted at rootDir.
func NewLocalFileBackend(bucket, rootDir string) *LocalFileBackend {
	return &LocalFileBackend{bucket: bucket, rootDir: rootDir}
}

func (l *LocalFileBackend) BucketName() string {
	return l.bucket
}

func (l *LocalFileBackend) PutObject(_ context.Context, key string, _ string, body io.Reader) (int64, error) {
	fullPath := filepath.Join(l.rootDir, filepath.FromSlash(key))
	if err := os.MkdirAll(filepath.Dir(fullPath), 0o755); err != nil {
		return 0, fmt.Errorf("local backend mkdir: %w", err)
	}
	f, err := os.Create(fullPath)
	if err != nil {
		return 0, fmt.Errorf("local backend create %s: %w", fullPath, err)
	}
	defer f.Close()

	n, err := io.Copy(f, body)
	if err != nil {
		return 0, fmt.Errorf("local backend write %s: %w", fullPath, err)
	}
	return n, nil
}

func (l *LocalFileBackend) GetObject(_ context.Context, key string) (io.ReadCloser, error) {
	fullPath := filepath.Join(l.rootDir, filepath.FromSlash(key))
	f, err := os.Open(fullPath)
	if err != nil {
		return nil, fmt.Errorf("local backend open %s: %w", fullPath, err)
	}
	return f, nil
}

// S3API is the minimal subset of AWS SDK v2 S3 Client methods required by S3Backend.
type S3API interface {
	PutObject(ctx context.Context, params *s3.PutObjectInput, optFns ...func(*s3.Options)) (*s3.PutObjectOutput, error)
	GetObject(ctx context.Context, params *s3.GetObjectInput, optFns ...func(*s3.Options)) (*s3.GetObjectOutput, error)
}

// S3Backend stores dual-track worker snapshots in Amazon S3.
type S3Backend struct {
	bucket string
	client S3API
}

// NewS3Backend creates an S3Backend using an existing S3 client.
func NewS3Backend(bucket string, client S3API) *S3Backend {
	return &S3Backend{bucket: bucket, client: client}
}

// NewDefaultS3Backend loads default AWS credentials/region and creates an S3Backend.
func NewDefaultS3Backend(ctx context.Context, bucket, region string) (*S3Backend, error) {
	var opts []func(*awsconfig.LoadOptions) error
	if region != "" {
		opts = append(opts, awsconfig.WithRegion(region))
	}
	cfg, err := awsconfig.LoadDefaultConfig(ctx, opts...)
	if err != nil {
		return nil, fmt.Errorf("load aws config: %w", err)
	}
	return &S3Backend{
		bucket: bucket,
		client: s3.NewFromConfig(cfg),
	}, nil
}

func (s *S3Backend) BucketName() string {
	return s.bucket
}

func (s *S3Backend) PutObject(ctx context.Context, key string, contentType string, body io.Reader) (int64, error) {
	// Buffer into a bytes.Reader so AWS SDK v2 can compute content-length and retry safely.
	data, err := io.ReadAll(body)
	if err != nil {
		return 0, fmt.Errorf("s3 backend read body: %w", err)
	}
	_, err = s.client.PutObject(ctx, &s3.PutObjectInput{
		Bucket:        aws.String(s.bucket),
		Key:           aws.String(key),
		Body:          bytes.NewReader(data),
		ContentLength: aws.Int64(int64(len(data))),
		ContentType:   aws.String(contentType),
	})
	if err != nil {
		return 0, fmt.Errorf("s3 PutObject %s: %w", key, err)
	}
	return int64(len(data)), nil
}

func (s *S3Backend) GetObject(ctx context.Context, key string) (io.ReadCloser, error) {
	out, err := s.client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(key),
	})
	if err != nil {
		return nil, fmt.Errorf("s3 GetObject %s: %w", key, err)
	}
	return out.Body, nil
}
