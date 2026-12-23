package checkpoint

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"sort"
	"sync"
	"time"
)

var (
	ErrCheckpointNotFound = errors.New("checkpoint not found")
	ErrInvalidArgument    = errors.New("invalid checkpoint argument")
)

// TestStatus captures the verification state attached to a semantic checkpoint.
type TestStatus string

const (
	TestStatusPending TestStatus = "pending"
	TestStatusPassed  TestStatus = "passed"
	TestStatusFailed  TestStatus = "failed"
	TestStatusSkipped TestStatus = "skipped"
)

func (s TestStatus) Valid() bool {
	switch s {
	case TestStatusPending, TestStatusPassed, TestStatusFailed, TestStatusSkipped:
		return true
	default:
		return false
	}
}

// SemanticCheckpoint binds a VCS revision to agent intent, verification status, and preview evidence.
type SemanticCheckpoint struct {
	ID          string            `json:"id"`
	TenantID    string            `json:"tenant_id"`
	RepoID      string            `json:"repo_id"`
	Branch      string            `json:"branch"`
	Revision    string            `json:"revision"`
	TaskID      string            `json:"task_id"`
	AgentID     string            `json:"agent_id"`
	Intent      string            `json:"intent"`
	Summary     string            `json:"summary"`
	TestStatus  TestStatus        `json:"test_status"`
	PreviewURLs []string          `json:"preview_urls"`
	Metadata    map[string]string `json:"metadata,omitempty"`
	CreatedAt   time.Time         `json:"created_at"`
}

// CreateRequest defines inputs to create a SemanticCheckpoint.
type CreateRequest struct {
	ID          string            `json:"id,omitempty"`
	TenantID    string            `json:"tenant_id"`
	RepoID      string            `json:"repo_id"`
	Branch      string            `json:"branch"`
	Revision    string            `json:"revision"`
	TaskID      string            `json:"task_id"`
	AgentID     string            `json:"agent_id"`
	Intent      string            `json:"intent"`
	Summary     string            `json:"summary"`
	TestStatus  TestStatus        `json:"test_status,omitempty"`
	PreviewURLs []string          `json:"preview_urls,omitempty"`
	Metadata    map[string]string `json:"metadata,omitempty"`
}

// ListFilter narrows listed checkpoints.
type ListFilter struct {
	TenantID   string     `json:"tenant_id"`
	RepoID     string     `json:"repo_id,omitempty"`
	Branch     string     `json:"branch,omitempty"`
	TaskID     string     `json:"task_id,omitempty"`
	AgentID    string     `json:"agent_id,omitempty"`
	TestStatus TestStatus `json:"test_status,omitempty"`
}

// Store persists SemanticCheckpoint records.
type Store interface {
	Put(ctx context.Context, cp SemanticCheckpoint) error
	Get(ctx context.Context, tenantID, id string) (*SemanticCheckpoint, error)
	List(ctx context.Context, filter ListFilter) ([]SemanticCheckpoint, error)
}

// MemoryStore is a thread-safe in-memory checkpoint store.
type MemoryStore struct {
	mu    sync.RWMutex
	items map[string]SemanticCheckpoint // "tenant::id" -> checkpoint
}

// NewMemoryStore creates a new MemoryStore.
func NewMemoryStore() *MemoryStore {
	return &MemoryStore{
		items: make(map[string]SemanticCheckpoint),
	}
}

func cpKey(tenantID, id string) string {
	return tenantID + "::" + id
}

func cloneCheckpoint(cp SemanticCheckpoint) SemanticCheckpoint {
	out := cp
	out.PreviewURLs = append([]string{}, cp.PreviewURLs...)
	if cp.Metadata != nil {
		out.Metadata = make(map[string]string, len(cp.Metadata))
		for k, v := range cp.Metadata {
			out.Metadata[k] = v
		}
	}
	return out
}

func (s *MemoryStore) Put(_ context.Context, cp SemanticCheckpoint) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.items[cpKey(cp.TenantID, cp.ID)] = cloneCheckpoint(cp)
	return nil
}

func (s *MemoryStore) Get(_ context.Context, tenantID, id string) (*SemanticCheckpoint, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	cp, ok := s.items[cpKey(tenantID, id)]
	if !ok {
		return nil, ErrCheckpointNotFound
	}
	out := cloneCheckpoint(cp)
	return &out, nil
}

func (s *MemoryStore) List(_ context.Context, filter ListFilter) ([]SemanticCheckpoint, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var results []SemanticCheckpoint
	for _, cp := range s.items {
		if filter.TenantID != "" && cp.TenantID != filter.TenantID {
			continue
		}
		if filter.RepoID != "" && cp.RepoID != filter.RepoID {
			continue
		}
		if filter.Branch != "" && cp.Branch != filter.Branch {
			continue
		}
		if filter.TaskID != "" && cp.TaskID != filter.TaskID {
			continue
		}
		if filter.AgentID != "" && cp.AgentID != filter.AgentID {
			continue
		}
		if filter.TestStatus != "" && cp.TestStatus != filter.TestStatus {
			continue
		}
		results = append(results, cloneCheckpoint(cp))
	}
	sort.Slice(results, func(i, j int) bool {
		return results[i].CreatedAt.After(results[j].CreatedAt)
	})
	return results, nil
}

// Manager manages creation, lookup, and evidence attachment for SemanticCheckpoints.
type Manager struct {
	store Store
	now   func() time.Time
}

// NewManager creates a SemanticCheckpoint Manager.
func NewManager(store Store) *Manager {
	if store == nil {
		store = NewMemoryStore()
	}
	return &Manager{
		store: store,
		now:   func() time.Time { return time.Now().UTC() },
	}
}

// Create validates and stores a new SemanticCheckpoint.
func (m *Manager) Create(ctx context.Context, req CreateRequest) (*SemanticCheckpoint, error) {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" || req.Revision == "" {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, branch, and revision are required", ErrInvalidArgument)
	}
	if req.TaskID == "" || req.AgentID == "" || req.Intent == "" || req.Summary == "" {
		return nil, fmt.Errorf("%w: task_id, agent_id, intent, and summary are required", ErrInvalidArgument)
	}
	status := req.TestStatus
	if status == "" {
		status = TestStatusPending
	}
	if !status.Valid() {
		return nil, fmt.Errorf("%w: invalid test_status %q", ErrInvalidArgument, status)
	}

	now := m.now()
	id := req.ID
	if id == "" {
		id = generateCheckpointID(now)
	}
	previews := req.PreviewURLs
	if previews == nil {
		previews = []string{}
	}
	cp := SemanticCheckpoint{
		ID:          id,
		TenantID:    req.TenantID,
		RepoID:      req.RepoID,
		Branch:      req.Branch,
		Revision:    req.Revision,
		TaskID:      req.TaskID,
		AgentID:     req.AgentID,
		Intent:      req.Intent,
		Summary:     req.Summary,
		TestStatus:  status,
		PreviewURLs: previews,
		Metadata:    req.Metadata,
		CreatedAt:   now,
	}
	if err := m.store.Put(ctx, cp); err != nil {
		return nil, err
	}
	out := cloneCheckpoint(cp)
	return &out, nil
}

// Get retrieves a tenant-scoped SemanticCheckpoint by ID.
func (m *Manager) Get(ctx context.Context, tenantID, id string) (*SemanticCheckpoint, error) {
	if tenantID == "" || id == "" {
		return nil, fmt.Errorf("%w: tenant_id and id are required", ErrInvalidArgument)
	}
	return m.store.Get(ctx, tenantID, id)
}

// List returns matching SemanticCheckpoints sorted newest first.
func (m *Manager) List(ctx context.Context, filter ListFilter) ([]SemanticCheckpoint, error) {
	return m.store.List(ctx, filter)
}

func generateCheckpointID(now time.Time) string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("%s-%s", now.UTC().Format("20060102-150405"), hex.EncodeToString(b[:]))
}
