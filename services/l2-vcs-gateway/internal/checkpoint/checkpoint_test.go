package checkpoint

import (
	"context"
	"errors"
	"testing"
)

func TestCheckpointCreateGetListAndTenantIsolation(t *testing.T) {
	ctx := context.Background()
	mgr := NewManager(NewMemoryStore())

	cp1, err := mgr.Create(ctx, CreateRequest{
		TenantID:    "tenant-1",
		RepoID:      "repo-alpha",
		Branch:      "main",
		Revision:    "rev-000012",
		TaskID:      "task-42",
		AgentID:     "agent-builder-1",
		Intent:      "Refactor physics integration step",
		Summary:     "Stabilized fixed-timestep accumulator and added regression tests",
		TestStatus:  TestStatusPassed,
		PreviewURLs: []string{"https://artifacts.exorig.internal/tenant-1/cp-1/frame-01.png"},
	})
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	if cp1.ID == "" || cp1.TestStatus != TestStatusPassed || len(cp1.PreviewURLs) != 1 {
		t.Fatalf("unexpected checkpoint: %+v", cp1)
	}

	got, err := mgr.Get(ctx, "tenant-1", cp1.ID)
	if err != nil || got.Revision != "rev-000012" {
		t.Fatalf("Get failed: got=%+v err=%v", got, err)
	}

	// Cross-tenant lookup MUST fail.
	if _, err := mgr.Get(ctx, "tenant-2", cp1.ID); !errors.Is(err, ErrCheckpointNotFound) {
		t.Fatalf("expected ErrCheckpointNotFound for other tenant, got %v", err)
	}

	// Invalid status rejected.
	if _, err := mgr.Create(ctx, CreateRequest{
		TenantID:   "tenant-1",
		RepoID:     "repo-alpha",
		Branch:     "main",
		Revision:   "rev-000013",
		TaskID:     "task-43",
		AgentID:    "agent-1",
		Intent:     "test",
		Summary:    "test",
		TestStatus: TestStatus("unknown"),
	}); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("expected ErrInvalidArgument for bad status, got %v", err)
	}

	list, err := mgr.List(ctx, ListFilter{TenantID: "tenant-1", TaskID: "task-42"})
	if err != nil || len(list) != 1 || list[0].ID != cp1.ID {
		t.Fatalf("unexpected filtered list: %+v err=%v", list, err)
	}
}
