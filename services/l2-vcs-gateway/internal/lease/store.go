package lease

import (
	"context"
	"fmt"
	"sort"
	"sync"
	"time"
)

// Store is the persistence backend for Lease records.
type Store interface {
	// Acquire atomically creates or refreshes a lease if unheld, expired, or held by the same worker+task.
	// Returns *LeaseConflict if held by another active worker/task.
	Acquire(ctx context.Context, candidate Lease, now time.Time) (*Lease, error)
	// Renew extends an existing active lease held by (worker_id, task_id).
	Renew(ctx context.Context, key LeaseKey, workerID, taskID string, ttlSeconds int, now time.Time) (*Lease, error)
	// Release deletes a lease if held by workerID (or unconditionally when force=true).
	Release(ctx context.Context, key LeaseKey, workerID, taskID string, force bool, now time.Time) error
	// Get returns an active lease or ErrLeaseNotFound if missing/expired.
	Get(ctx context.Context, key LeaseKey, now time.Time) (*Lease, error)
	// List returns all non-expired leases matching filter.
	List(ctx context.Context, filter ListFilter, now time.Time) ([]Lease, error)
	// PurgeExpired deletes and returns all expired leases as of now (anti-zombie sweep).
	PurgeExpired(ctx context.Context, now time.Time) ([]Lease, error)
}

// MemoryStore is a thread-safe in-memory lease Store with on-read expiration and background sweep support.
type MemoryStore struct {
	mu     sync.Mutex
	leases map[string]Lease
}

// NewMemoryStore creates an empty MemoryStore.
func NewMemoryStore() *MemoryStore {
	return &MemoryStore{
		leases: make(map[string]Lease),
	}
}

func (s *MemoryStore) Acquire(_ context.Context, candidate Lease, now time.Time) (*Lease, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	key := LeaseKey{
		TenantID: candidate.TenantID,
		RepoID:   candidate.RepoID,
		Branch:   candidate.Branch,
		Path:     candidate.Path,
	}.CanonicalID()

	if existing, ok := s.leases[key]; ok {
		if !existing.IsExpired(now) {
			if existing.WorkerID != candidate.WorkerID || existing.TaskID != candidate.TaskID {
				return nil, &LeaseConflict{
					TenantID:       existing.TenantID,
					RepoID:         existing.RepoID,
					Branch:         existing.Branch,
					Path:           existing.Path,
					HolderWorkerID: existing.WorkerID,
					HolderTaskID:   existing.TaskID,
					ExpiresAt:      existing.ExpiresAt,
					Message: fmt.Sprintf("path %q is exclusively leased by worker %q (task %q) until %s",
						existing.Path, existing.WorkerID, existing.TaskID, existing.ExpiresAt.UTC().Format(time.RFC3339)),
				}
			}
			// Idempotent re-acquire/refresh by the same owner preserves AcquiredAt.
			candidate.AcquiredAt = existing.AcquiredAt
		} else {
			// On-read eviction of expired zombie lease.
			delete(s.leases, key)
		}
	}

	s.leases[key] = candidate
	out := candidate
	return &out, nil
}

func (s *MemoryStore) Renew(_ context.Context, key LeaseKey, workerID, taskID string, ttlSeconds int, now time.Time) (*Lease, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	id := key.CanonicalID()
	existing, ok := s.leases[id]
	if !ok {
		return nil, ErrLeaseNotFound
	}
	if existing.IsExpired(now) {
		delete(s.leases, id)
		return nil, ErrLeaseExpired
	}
	if existing.WorkerID != workerID || (taskID != "" && existing.TaskID != taskID) {
		return nil, &LeaseConflict{
			TenantID:       existing.TenantID,
			RepoID:         existing.RepoID,
			Branch:         existing.Branch,
			Path:           existing.Path,
			HolderWorkerID: existing.WorkerID,
			HolderTaskID:   existing.TaskID,
			ExpiresAt:      existing.ExpiresAt,
			Message:        fmt.Sprintf("cannot renew lease on %q: held by worker %q (task %q)", existing.Path, existing.WorkerID, existing.TaskID),
		}
	}

	existing.TTLSeconds = ttlSeconds
	existing.RenewedAt = now
	existing.ExpiresAt = now.Add(time.Duration(ttlSeconds) * time.Second)
	s.leases[id] = existing
	out := existing
	return &out, nil
}

func (s *MemoryStore) Release(_ context.Context, key LeaseKey, workerID, taskID string, force bool, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	id := key.CanonicalID()
	existing, ok := s.leases[id]
	if !ok {
		return nil
	}
	if existing.IsExpired(now) {
		delete(s.leases, id)
		return nil
	}
	if !force && (existing.WorkerID != workerID || (taskID != "" && existing.TaskID != taskID)) {
		return &LeaseConflict{
			TenantID:       existing.TenantID,
			RepoID:         existing.RepoID,
			Branch:         existing.Branch,
			Path:           existing.Path,
			HolderWorkerID: existing.WorkerID,
			HolderTaskID:   existing.TaskID,
			ExpiresAt:      existing.ExpiresAt,
			Message:        fmt.Sprintf("cannot release lease on %q: held by worker %q (task %q)", existing.Path, existing.WorkerID, existing.TaskID),
		}
	}
	delete(s.leases, id)
	return nil
}

func (s *MemoryStore) Get(_ context.Context, key LeaseKey, now time.Time) (*Lease, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	id := key.CanonicalID()
	existing, ok := s.leases[id]
	if !ok {
		return nil, ErrLeaseNotFound
	}
	if existing.IsExpired(now) {
		delete(s.leases, id)
		return nil, ErrLeaseNotFound
	}
	out := existing
	return &out, nil
}

func (s *MemoryStore) List(_ context.Context, filter ListFilter, now time.Time) ([]Lease, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	var results []Lease
	for id, l := range s.leases {
		if l.IsExpired(now) {
			delete(s.leases, id)
			continue
		}
		if filter.TenantID != "" && l.TenantID != filter.TenantID {
			continue
		}
		if filter.RepoID != "" && l.RepoID != filter.RepoID {
			continue
		}
		if filter.Branch != "" && l.Branch != filter.Branch {
			continue
		}
		if filter.WorkerID != "" && l.WorkerID != filter.WorkerID {
			continue
		}
		if filter.TaskID != "" && l.TaskID != filter.TaskID {
			continue
		}
		results = append(results, l)
	}
	sort.Slice(results, func(i, j int) bool {
		if results[i].RepoID != results[j].RepoID {
			return results[i].RepoID < results[j].RepoID
		}
		if results[i].Branch != results[j].Branch {
			return results[i].Branch < results[j].Branch
		}
		return results[i].Path < results[j].Path
	})
	return results, nil
}

func (s *MemoryStore) PurgeExpired(_ context.Context, now time.Time) ([]Lease, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	var expired []Lease
	for id, l := range s.leases {
		if l.IsExpired(now) {
			expired = append(expired, l)
			delete(s.leases, id)
		}
	}
	return expired, nil
}
