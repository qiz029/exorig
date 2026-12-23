package lease

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/exorig/l2-vcs-gateway/internal/driver"
)

// ManagerOption customizes a LeaseManager.
type ManagerOption func(*Manager)

// WithClock overrides the clock (used for deterministic TTL testing).
func WithClock(nowFn func() time.Time) ManagerOption {
	return func(m *Manager) {
		if nowFn != nil {
			m.now = nowFn
		}
	}
}

// WithProtectedPrefixes configures path prefixes (e.g. "assets/", "binaries/") that
// ALWAYS require an active lease held by the committing worker/task.
func WithProtectedPrefixes(prefixes ...string) ManagerOption {
	return func(m *Manager) {
		for _, p := range prefixes {
			if norm := NormalizePath(p); norm != "" {
				m.protectedPrefixes = append(m.protectedPrefixes, norm)
			}
		}
	}
}

// Manager coordinates AI-native TTL lease locks, mirrors advisory locks to the underlying
// VcsDriver, enforces hard locks before commit, and automatically reaps expired zombie locks.
type Manager struct {
	store             Store
	vcs               driver.VcsDriver // optional; if non-nil, advisory locks are mirrored
	now               func() time.Time
	protectedPrefixes []string

	reaperMu     sync.Mutex
	reaperCancel context.CancelFunc
	reaperDone   chan struct{}
}

// NewManager creates a LeaseManager backed by store and optional VcsDriver.
func NewManager(store Store, vcs driver.VcsDriver, opts ...ManagerOption) *Manager {
	if store == nil {
		store = NewMemoryStore()
	}
	m := &Manager{
		store: store,
		vcs:   vcs,
		now:   func() time.Time { return time.Now().UTC() },
	}
	for _, opt := range opts {
		opt(m)
	}
	return m
}

// StartReaper starts a background goroutine that periodically purges expired leases
// and releases mirrored advisory locks on the underlying VCS driver (anti-zombie lock).
func (m *Manager) StartReaper(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		interval = 10 * time.Second
	}
	m.reaperMu.Lock()
	defer m.reaperMu.Unlock()
	if m.reaperCancel != nil {
		return
	}
	rCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	m.reaperCancel = cancel
	m.reaperDone = done

	go func() {
		defer close(done)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-rCtx.Done():
				return
			case <-ticker.C:
				_, _ = m.ReapExpired(rCtx)
			}
		}
	}()
}

// StopReaper stops the background reaper goroutine cleanly.
func (m *Manager) StopReaper() {
	m.reaperMu.Lock()
	cancel := m.reaperCancel
	done := m.reaperDone
	m.reaperCancel = nil
	m.reaperDone = nil
	m.reaperMu.Unlock()

	if cancel != nil {
		cancel()
		<-done
	}
}

// ReapExpired sweeps expired leases immediately and force-unlocks them in the underlying VCS driver.
func (m *Manager) ReapExpired(ctx context.Context) ([]Lease, error) {
	expired, err := m.store.PurgeExpired(ctx, m.now())
	if err != nil {
		return nil, err
	}
	if m.vcs != nil {
		for _, l := range expired {
			_ = m.vcs.Unlock(ctx, driver.DriverUnlockRequest{
				TenantID: l.TenantID,
				RepoID:   l.RepoID,
				Branch:   l.Branch,
				Paths:    []string{l.Path},
				Owner:    l.WorkerID,
				Force:    true,
			})
		}
	}
	return expired, nil
}

// Acquire obtains exclusive leases for one or more paths. If acquiring multiple paths
// fails midway due to a conflict, previously acquired paths in this call are rolled back.
func (m *Manager) Acquire(ctx context.Context, req AcquireRequest) ([]Lease, error) {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" || req.WorkerID == "" || req.TaskID == "" {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, branch, worker_id, and task_id are required", ErrInvalidArgument)
	}
	ttl, err := normalizeTTL(req.TTLSeconds)
	if err != nil {
		return nil, err
	}

	rawPaths := make([]string, 0, len(req.Paths)+1)
	if req.Path != "" {
		rawPaths = append(rawPaths, req.Path)
	}
	rawPaths = append(rawPaths, req.Paths...)
	if len(rawPaths) == 0 {
		return nil, fmt.Errorf("%w: at least one path is required", ErrInvalidArgument)
	}

	seen := make(map[string]struct{}, len(rawPaths))
	paths := make([]string, 0, len(rawPaths))
	for _, rp := range rawPaths {
		norm := NormalizePath(rp)
		if norm == "" {
			return nil, fmt.Errorf("%w: invalid path %q", ErrInvalidArgument, rp)
		}
		if _, dup := seen[norm]; !dup {
			seen[norm] = struct{}{}
			paths = append(paths, norm)
		}
	}

	now := m.now()
	acquired := make([]Lease, 0, len(paths))
	for _, p := range paths {
		candidate := Lease{
			TenantID:   req.TenantID,
			RepoID:     req.RepoID,
			Branch:     req.Branch,
			Path:       p,
			WorkerID:   req.WorkerID,
			TaskID:     req.TaskID,
			TTLSeconds: ttl,
			AcquiredAt: now,
			RenewedAt:  now,
			ExpiresAt:  now.Add(time.Duration(ttl) * time.Second),
		}
		l, err := m.store.Acquire(ctx, candidate, now)
		if err != nil {
			// Roll back partial batch acquisitions.
			for _, prev := range acquired {
				_ = m.store.Release(ctx, LeaseKey{
					TenantID: prev.TenantID,
					RepoID:   prev.RepoID,
					Branch:   prev.Branch,
					Path:     prev.Path,
				}, req.WorkerID, req.TaskID, false, now)
			}
			return nil, err
		}
		acquired = append(acquired, *l)
	}

	// Best-effort advisory lock mirror to underlying VCS driver (e.g. Lore).
	if m.vcs != nil {
		_, _ = m.vcs.Lock(ctx, driver.DriverLockRequest{
			TenantID: req.TenantID,
			RepoID:   req.RepoID,
			Branch:   req.Branch,
			Paths:    paths,
			Owner:    req.WorkerID,
			Reason:   "task:" + req.TaskID,
		})
	}

	return acquired, nil
}

// Renew extends an active lease owned by (worker_id, task_id).
func (m *Manager) Renew(ctx context.Context, req RenewRequest) (*Lease, error) {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" || req.Path == "" || req.WorkerID == "" {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, branch, path, and worker_id are required", ErrInvalidArgument)
	}
	ttl, err := normalizeTTL(req.TTLSeconds)
	if err != nil {
		return nil, err
	}
	norm := NormalizePath(req.Path)
	if norm == "" {
		return nil, fmt.Errorf("%w: invalid path %q", ErrInvalidArgument, req.Path)
	}
	return m.store.Renew(ctx, LeaseKey{
		TenantID: req.TenantID,
		RepoID:   req.RepoID,
		Branch:   req.Branch,
		Path:     norm,
	}, req.WorkerID, req.TaskID, ttl, m.now())
}

// Release releases a lease and mirrors the unlock to the underlying VCS driver.
func (m *Manager) Release(ctx context.Context, req ReleaseRequest) error {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" || req.Path == "" {
		return fmt.Errorf("%w: tenant_id, repo_id, branch, and path are required", ErrInvalidArgument)
	}
	if !req.Force && req.WorkerID == "" {
		return fmt.Errorf("%w: worker_id is required unless force=true", ErrInvalidArgument)
	}
	norm := NormalizePath(req.Path)
	if norm == "" {
		return fmt.Errorf("%w: invalid path %q", ErrInvalidArgument, req.Path)
	}
	if err := m.store.Release(ctx, LeaseKey{
		TenantID: req.TenantID,
		RepoID:   req.RepoID,
		Branch:   req.Branch,
		Path:     norm,
	}, req.WorkerID, req.TaskID, req.Force, m.now()); err != nil {
		return err
	}
	if m.vcs != nil {
		_ = m.vcs.Unlock(ctx, driver.DriverUnlockRequest{
			TenantID: req.TenantID,
			RepoID:   req.RepoID,
			Branch:   req.Branch,
			Paths:    []string{norm},
			Owner:    req.WorkerID,
			Force:    req.Force,
		})
	}
	return nil
}

// List returns all non-expired leases matching filter.
func (m *Manager) List(ctx context.Context, filter ListFilter) ([]Lease, error) {
	return m.store.List(ctx, filter, m.now())
}

// CheckCommitAllowed enforces HARD lease lock semantics prior to committing changes,
// even when the underlying VCS backend (such as Lore) only supports advisory locks:
//  1. If ANY modified path is actively leased by another worker or task, commit is
//     rejected with a structured *LeaseConflict.
//  2. If a modified path is under a configured protected prefix (or RequireExplicitLease=true),
//     the committing worker+task MUST hold an active, unexpired lease on that path;
//     otherwise commit is rejected with ErrLeaseRequired.
func (m *Manager) CheckCommitAllowed(ctx context.Context, req CommitCheckRequest) error {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" || req.WorkerID == "" {
		return fmt.Errorf("%w: tenant_id, repo_id, branch, and worker_id are required", ErrInvalidArgument)
	}
	now := m.now()
	for _, rawPath := range req.Paths {
		norm := NormalizePath(rawPath)
		if norm == "" {
			continue
		}
		active, err := m.store.Get(ctx, LeaseKey{
			TenantID: req.TenantID,
			RepoID:   req.RepoID,
			Branch:   req.Branch,
			Path:     norm,
		}, now)
		if err != nil && !errors.Is(err, ErrLeaseNotFound) {
			return err
		}
		if active != nil {
			if active.WorkerID != req.WorkerID || (req.TaskID != "" && active.TaskID != req.TaskID) {
				return &LeaseConflict{
					TenantID:       active.TenantID,
					RepoID:         active.RepoID,
					Branch:         active.Branch,
					Path:           active.Path,
					HolderWorkerID: active.WorkerID,
					HolderTaskID:   active.TaskID,
					ExpiresAt:      active.ExpiresAt,
					Message: fmt.Sprintf("commit blocked: path %q is exclusively leased by worker %q (task %q) until %s",
						active.Path, active.WorkerID, active.TaskID, active.ExpiresAt.UTC().Format(time.RFC3339)),
				}
			}
			continue
		}
		// No active lease exists on this path. Check if a lease is mandatory.
		if req.RequireExplicitLease || m.isProtectedPath(norm) {
			return fmt.Errorf("%w: path %q requires an active lease held by worker %q", ErrLeaseRequired, norm, req.WorkerID)
		}
	}
	return nil
}

func (m *Manager) isProtectedPath(normPath string) bool {
	for _, prefix := range m.protectedPrefixes {
		if normPath == prefix || strings.HasPrefix(normPath, prefix+"/") {
			return true
		}
	}
	return false
}
