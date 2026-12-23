package lease

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"
)

var (
	ErrLeaseNotFound     = errors.New("lease not found")
	ErrLeaseExpired      = errors.New("lease expired")
	ErrLeaseRequired     = errors.New("active lease required for protected path")
	ErrInvalidArgument   = errors.New("invalid lease argument")
	DefaultTTLSeconds    = 300
	MaxTTLSeconds        = 3600
)

// Lease represents an exclusive, TTL-bounded lock on a repository path.
type Lease struct {
	TenantID   string    `json:"tenant_id"`
	RepoID     string    `json:"repo_id"`
	Branch     string    `json:"branch"`
	Path       string    `json:"path"`
	WorkerID   string    `json:"worker_id"`
	TaskID     string    `json:"task_id"`
	TTLSeconds int       `json:"ttl_seconds"`
	AcquiredAt time.Time `json:"acquired_at"`
	RenewedAt  time.Time `json:"renewed_at"`
	ExpiresAt  time.Time `json:"expires_at"`
}

// IsExpired reports whether the lease has expired at the given timestamp.
func (l Lease) IsExpired(now time.Time) bool {
	return !now.Before(l.ExpiresAt)
}

// LeaseConflict is a structured error returned when a path is exclusively locked
// by another active worker/task.
type LeaseConflict struct {
	TenantID       string    `json:"tenant_id"`
	RepoID         string    `json:"repo_id"`
	Branch         string    `json:"branch"`
	Path           string    `json:"path"`
	HolderWorkerID string    `json:"holder_worker_id"`
	HolderTaskID   string    `json:"holder_task_id"`
	ExpiresAt      time.Time `json:"expires_at"`
	Message        string    `json:"message"`
}

func (c *LeaseConflict) Error() string {
	if c.Message != "" {
		return c.Message
	}
	return fmt.Sprintf("lease conflict on %s (held by worker=%s task=%s until %s)",
		c.Path, c.HolderWorkerID, c.HolderTaskID, c.ExpiresAt.UTC().Format(time.RFC3339))
}

// AcquireRequest requests an exclusive lease on one or more paths.
type AcquireRequest struct {
	TenantID   string   `json:"tenant_id"`
	RepoID     string   `json:"repo_id"`
	Branch     string   `json:"branch"`
	Path       string   `json:"path,omitempty"`
	Paths      []string `json:"paths,omitempty"`
	WorkerID   string   `json:"worker_id"`
	TaskID     string   `json:"task_id"`
	TTLSeconds int      `json:"ttl_seconds,omitempty"`
}

// RenewRequest extends an existing lease owned by (worker_id, task_id).
type RenewRequest struct {
	TenantID   string `json:"tenant_id"`
	RepoID     string `json:"repo_id"`
	Branch     string `json:"branch"`
	Path       string `json:"path"`
	WorkerID   string `json:"worker_id"`
	TaskID     string `json:"task_id"`
	TTLSeconds int    `json:"ttl_seconds,omitempty"`
}

// ReleaseRequest explicitly releases an active lease.
type ReleaseRequest struct {
	TenantID string `json:"tenant_id"`
	RepoID   string `json:"repo_id"`
	Branch   string `json:"branch"`
	Path     string `json:"path"`
	WorkerID string `json:"worker_id"`
	TaskID   string `json:"task_id,omitempty"`
	Force    bool   `json:"force,omitempty"`
}

// ListFilter filters active leases.
type ListFilter struct {
	TenantID string `json:"tenant_id"`
	RepoID   string `json:"repo_id,omitempty"`
	Branch   string `json:"branch,omitempty"`
	WorkerID string `json:"worker_id,omitempty"`
	TaskID   string `json:"task_id,omitempty"`
}

// CommitCheckRequest validates whether a worker is allowed to commit changes to Paths.
type CommitCheckRequest struct {
	TenantID             string   `json:"tenant_id"`
	RepoID               string   `json:"repo_id"`
	Branch               string   `json:"branch"`
	WorkerID             string   `json:"worker_id"`
	TaskID               string   `json:"task_id"`
	Paths                []string `json:"paths"`
	RequireExplicitLease bool     `json:"require_explicit_lease,omitempty"`
}

// LeaseKey identifies a single exclusive lock scope.
type LeaseKey struct {
	TenantID string
	RepoID   string
	Branch   string
	Path     string
}

func (k LeaseKey) CanonicalID() string {
	return fmt.Sprintf("%s#%s#%s#%s", k.TenantID, k.RepoID, k.Branch, NormalizePath(k.Path))
}

// NormalizePath cleans relative repository paths consistently across platforms.
func NormalizePath(p string) string {
	p = strings.ReplaceAll(strings.TrimSpace(p), "\\", "/")
	p = strings.TrimPrefix(p, "/")
	if p == "" {
		return ""
	}
	cleaned := filepath.ToSlash(filepath.Clean(p))
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return ""
	}
	return cleaned
}

func normalizeTTL(ttl int) (int, error) {
	if ttl == 0 {
		return DefaultTTLSeconds, nil
	}
	if ttl < 1 || ttl > MaxTTLSeconds {
		return 0, fmt.Errorf("%w: ttl_seconds must be between 1 and %d", ErrInvalidArgument, MaxTTLSeconds)
	}
	return ttl, nil
}
