package lease

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
	"github.com/exorig/l2-vcs-gateway/internal/driver"
)

func TestLeaseAcquireConflictRenewReleaseAndHardCommitGuard(t *testing.T) {
	ctx := context.Background()
	vcs := driver.NewMemoryDriver()
	if _, err := vcs.InitRepo(ctx, driver.InitRepoRequest{TenantID: "t1", RepoID: "repo1"}); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 23, 18, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		mu.Lock()
		now = now.Add(d)
		mu.Unlock()
	}

	mgr := NewManager(NewMemoryStore(), vcs,
		WithClock(clock),
		WithProtectedPrefixes("binaries"),
	)

	// 1. Worker A acquires exclusive lease on binaries/blob.bin for 60s.
	acquired, err := mgr.Acquire(ctx, AcquireRequest{
		TenantID:   "t1",
		RepoID:     "repo1",
		Branch:     "main",
		Path:       "binaries/blob.bin",
		WorkerID:   "worker-a",
		TaskID:     "task-1",
		TTLSeconds: 60,
	})
	if err != nil {
		t.Fatalf("Acquire failed: %v", err)
	}
	if len(acquired) != 1 || acquired[0].ExpiresAt != now.Add(60*time.Second) {
		t.Fatalf("unexpected acquired lease: %+v", acquired)
	}

	// Verify advisory lock was mirrored to underlying VCS driver.
	vcsLocks, err := vcs.LockStatus(ctx, driver.DriverLockStatusRequest{
		TenantID: "t1", RepoID: "repo1", Branch: "main",
	})
	if err != nil || len(vcsLocks) != 1 {
		t.Fatalf("expected mirrored advisory lock, got %+v err=%v", vcsLocks, err)
	}

	// 2. Worker B tries to acquire same path -> structured LeaseConflict JSON.
	_, err = mgr.Acquire(ctx, AcquireRequest{
		TenantID:   "t1",
		RepoID:     "repo1",
		Branch:     "main",
		Path:       "binaries/blob.bin",
		WorkerID:   "worker-b",
		TaskID:     "task-2",
		TTLSeconds: 60,
	})
	var conflict *LeaseConflict
	if !errors.As(err, &conflict) {
		t.Fatalf("expected *LeaseConflict, got %v", err)
	}
	if conflict.HolderWorkerID != "worker-a" || conflict.HolderTaskID != "task-1" || conflict.Path != "binaries/blob.bin" {
		t.Fatalf("unexpected conflict payload: %+v", conflict)
	}
	payloadBytes, _ := json.Marshal(conflict)
	var decoded map[string]any
	if err := json.Unmarshal(payloadBytes, &decoded); err != nil {
		t.Fatalf("conflict json unmarshal failed: %v", err)
	}
	if decoded["holder_worker_id"] != "worker-a" || decoded["holder_task_id"] != "task-1" {
		t.Fatalf("unexpected conflict json: %s", string(payloadBytes))
	}

	// 3. Hard commit guard blocks Worker B even though underlying VCS lock is advisory.
	err = mgr.CheckCommitAllowed(ctx, CommitCheckRequest{
		TenantID: "t1",
		RepoID:   "repo1",
		Branch:   "main",
		WorkerID: "worker-b",
		TaskID:   "task-2",
		Paths:    []string{"binaries/blob.bin"},
	})
	if !errors.As(err, &conflict) {
		t.Fatalf("expected hard commit guard conflict for worker-b, got %v", err)
	}

	// 4. Hard commit guard blocks unleased commit to protected prefix.
	err = mgr.CheckCommitAllowed(ctx, CommitCheckRequest{
		TenantID: "t1",
		RepoID:   "repo1",
		Branch:   "main",
		WorkerID: "worker-a",
		TaskID:   "task-1",
		Paths:    []string{"binaries/other.bin"},
	})
	if !errors.Is(err, ErrLeaseRequired) {
		t.Fatalf("expected ErrLeaseRequired for unleased protected path, got %v", err)
	}

	// 5. Worker A IS allowed to commit its leased path.
	if err := mgr.CheckCommitAllowed(ctx, CommitCheckRequest{
		TenantID: "t1",
		RepoID:   "repo1",
		Branch:   "main",
		WorkerID: "worker-a",
		TaskID:   "task-1",
		Paths:    []string{"binaries/blob.bin"},
	}); err != nil {
		t.Fatalf("expected worker-a commit allowed, got %v", err)
	}

	// 6. Renew extends TTL.
	advance(30 * time.Second)
	renewed, err := mgr.Renew(ctx, RenewRequest{
		TenantID:   "t1",
		RepoID:     "repo1",
		Branch:     "main",
		Path:       "binaries/blob.bin",
		WorkerID:   "worker-a",
		TaskID:     "task-1",
		TTLSeconds: 120,
	})
	if err != nil {
		t.Fatalf("Renew failed: %v", err)
	}
	if !renewed.ExpiresAt.Equal(clock().Add(120 * time.Second)) {
		t.Fatalf("unexpected renewed expiry: %v", renewed.ExpiresAt)
	}

	// 7. Anti-zombie lock: advance past expiry; dead Worker A's lease auto-expires!
	advance(121 * time.Second)
	list, err := mgr.List(ctx, ListFilter{TenantID: "t1"})
	if err != nil || len(list) != 0 {
		t.Fatalf("expected 0 active leases after expiry, got %+v err=%v", list, err)
	}

	// Worker B can now acquire cleanly without manual intervention.
	acquiredB, err := mgr.Acquire(ctx, AcquireRequest{
		TenantID:   "t1",
		RepoID:     "repo1",
		Branch:     "main",
		Path:       "binaries/blob.bin",
		WorkerID:   "worker-b",
		TaskID:     "task-2",
		TTLSeconds: 60,
	})
	if err != nil || len(acquiredB) != 1 || acquiredB[0].WorkerID != "worker-b" {
		t.Fatalf("expected worker-b to acquire after zombie expiry, got %+v err=%v", acquiredB, err)
	}

	// Release cleans up lease and advisory lock.
	if err := mgr.Release(ctx, ReleaseRequest{
		TenantID: "t1",
		RepoID:   "repo1",
		Branch:   "main",
		Path:     "binaries/blob.bin",
		WorkerID: "worker-b",
		TaskID:   "task-2",
	}); err != nil {
		t.Fatalf("Release failed: %v", err)
	}
	vcsLocks, _ = vcs.LockStatus(ctx, driver.DriverLockStatusRequest{TenantID: "t1", RepoID: "repo1", Branch: "main"})
	if len(vcsLocks) != 0 {
		t.Fatalf("expected mirrored advisory lock cleared on release, got %+v", vcsLocks)
	}
}

func TestLeaseBackgroundReaperCleansZombieLocks(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	vcs := driver.NewMemoryDriver()
	_, _ = vcs.InitRepo(ctx, driver.InitRepoRequest{TenantID: "t1", RepoID: "r1"})

	var mu sync.Mutex
	now := time.Date(2026, 12, 23, 18, 0, 0, 0, time.UTC)
	mgr := NewManager(NewMemoryStore(), vcs, WithClock(func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}))

	_, err := mgr.Acquire(ctx, AcquireRequest{
		TenantID: "t1", RepoID: "r1", Branch: "main",
		Path: "data/pack.bin", WorkerID: "dead-worker", TaskID: "t-99", TTLSeconds: 10,
	})
	if err != nil {
		t.Fatal(err)
	}

	mgr.StartReaper(ctx, 15*time.Millisecond)
	defer mgr.StopReaper()

	mu.Lock()
	now = now.Add(20 * time.Second)
	mu.Unlock()

	deadline := time.Now().Add(500 * time.Millisecond)
	for time.Now().Before(deadline) {
		locks, _ := vcs.LockStatus(ctx, driver.DriverLockStatusRequest{TenantID: "t1", RepoID: "r1", Branch: "main"})
		if len(locks) == 0 {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("background reaper did not unlock expired zombie lease in underlying VCS driver")
}

// mockDynamoDB simulates conditional PutItem/GetItem/DeleteItem/Scan for DynamoDBStore unit tests.
type mockDynamoDB struct {
	mu    sync.Mutex
	items map[string]map[string]types.AttributeValue
}

func newMockDynamoDB() *mockDynamoDB {
	return &mockDynamoDB{items: make(map[string]map[string]types.AttributeValue)}
}

func (m *mockDynamoDB) keyOf(av map[string]types.AttributeValue) string {
	return av["lease_key"].(*types.AttributeValueMemberS).Value
}

func (m *mockDynamoDB) PutItem(_ context.Context, in *dynamodb.PutItemInput, _ ...func(*dynamodb.Options)) (*dynamodb.PutItemOutput, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	k := m.keyOf(in.Item)
	if existing, ok := m.items[k]; ok && in.ConditionExpression != nil {
		nowVal, _ := strconv.ParseInt(in.ExpressionAttributeValues[":now"].(*types.AttributeValueMemberN).Value, 10, 64)
		expVal, _ := strconv.ParseInt(existing["expires_at"].(*types.AttributeValueMemberN).Value, 10, 64)
		wid := in.ExpressionAttributeValues[":wid"].(*types.AttributeValueMemberS).Value
		tid := in.ExpressionAttributeValues[":tid"].(*types.AttributeValueMemberS).Value
		ewid := existing["worker_id"].(*types.AttributeValueMemberS).Value
		etid := existing["task_id"].(*types.AttributeValueMemberS).Value
		if !(expVal <= nowVal || (ewid == wid && etid == tid)) {
			msg := "conditional check failed"
			return nil, &types.ConditionalCheckFailedException{Message: &msg}
		}
	}
	m.items[k] = in.Item
	return &dynamodb.PutItemOutput{}, nil
}

func (m *mockDynamoDB) GetItem(_ context.Context, in *dynamodb.GetItemInput, _ ...func(*dynamodb.Options)) (*dynamodb.GetItemOutput, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	k := m.keyOf(in.Key)
	return &dynamodb.GetItemOutput{Item: m.items[k]}, nil
}

func (m *mockDynamoDB) DeleteItem(_ context.Context, in *dynamodb.DeleteItemInput, _ ...func(*dynamodb.Options)) (*dynamodb.DeleteItemOutput, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.items, m.keyOf(in.Key))
	return &dynamodb.DeleteItemOutput{}, nil
}

func (m *mockDynamoDB) Scan(_ context.Context, _ *dynamodb.ScanInput, _ ...func(*dynamodb.Options)) (*dynamodb.ScanOutput, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var items []map[string]types.AttributeValue
	for _, it := range m.items {
		items = append(items, it)
	}
	return &dynamodb.ScanOutput{Items: items}, nil
}

func TestDynamoDBStoreConditionalAcquireAndTTLExpiry(t *testing.T) {
	ctx := context.Background()
	ddb := newMockDynamoDB()
	store := NewDynamoDBStore(ddb, "exorig-leases")
	now := time.Date(2026, 12, 23, 18, 0, 0, 0, time.UTC)

	l1 := Lease{
		TenantID: "t1", RepoID: "r1", Branch: "main", Path: "assets/data.bin",
		WorkerID: "w1", TaskID: "task-1", TTLSeconds: 30,
		AcquiredAt: now, RenewedAt: now, ExpiresAt: now.Add(30 * time.Second),
	}
	if _, err := store.Acquire(ctx, l1, now); err != nil {
		t.Fatalf("first acquire failed: %v", err)
	}

	// Competing worker gets structured LeaseConflict with holder details.
	l2 := l1
	l2.WorkerID = "w2"
	l2.TaskID = "task-2"
	_, err := store.Acquire(ctx, l2, now.Add(5*time.Second))
	var conflict *LeaseConflict
	if !errors.As(err, &conflict) {
		t.Fatalf("expected *LeaseConflict, got %v", err)
	}
	if conflict.HolderWorkerID != "w1" || conflict.HolderTaskID != "task-1" {
		t.Fatalf("unexpected conflict holder: %+v", conflict)
	}

	// After TTL expiration, competing worker succeeds atomically.
	later := now.Add(31 * time.Second)
	l2.AcquiredAt = later
	l2.RenewedAt = later
	l2.ExpiresAt = later.Add(30 * time.Second)
	got, err := store.Acquire(ctx, l2, later)
	if err != nil || got.WorkerID != "w2" {
		t.Fatalf("expected w2 acquire after ttl expiry, got %+v err=%v", got, err)
	}

	list, err := store.List(ctx, ListFilter{TenantID: "t1"}, later)
	if err != nil || len(list) != 1 || list[0].WorkerID != "w2" {
		t.Fatalf("unexpected list: %+v err=%v", list, err)
	}
}
