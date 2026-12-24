package checkpoint

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
)

type mockDynamoCheckpointsClient struct {
	mu          sync.RWMutex
	items       map[string]map[string]types.AttributeValue // "tenant::cpID" -> item
	lastTable   string
	queryCalls  int
	scanCalls   int
	lastIndex   string
}

func newMockDynamoCheckpointsClient() *mockDynamoCheckpointsClient {
	return &mockDynamoCheckpointsClient{
		items: make(map[string]map[string]types.AttributeValue),
	}
}

func attrS(m map[string]types.AttributeValue, k string) string {
	if v, ok := m[k].(*types.AttributeValueMemberS); ok {
		return v.Value
	}
	return ""
}

func (m *mockDynamoCheckpointsClient) PutItem(_ context.Context, in *dynamodb.PutItemInput, _ ...func(*dynamodb.Options)) (*dynamodb.PutItemOutput, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.lastTable = aws.ToString(in.TableName)
	k := attrS(in.Item, "tenant_id") + "::" + attrS(in.Item, "checkpoint_id")
	cp := make(map[string]types.AttributeValue, len(in.Item))
	for ak, av := range in.Item {
		cp[ak] = av
	}
	m.items[k] = cp
	return &dynamodb.PutItemOutput{}, nil
}

func (m *mockDynamoCheckpointsClient) GetItem(_ context.Context, in *dynamodb.GetItemInput, _ ...func(*dynamodb.Options)) (*dynamodb.GetItemOutput, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	m.lastTable = aws.ToString(in.TableName)
	k := attrS(in.Key, "tenant_id") + "::" + attrS(in.Key, "checkpoint_id")
	it, ok := m.items[k]
	if !ok {
		return &dynamodb.GetItemOutput{}, nil
	}
	return &dynamodb.GetItemOutput{Item: it}, nil
}

func (m *mockDynamoCheckpointsClient) Query(_ context.Context, in *dynamodb.QueryInput, _ ...func(*dynamodb.Options)) (*dynamodb.QueryOutput, error) {
	m.mu.Lock()
	m.queryCalls++
	m.lastTable = aws.ToString(in.TableName)
	m.lastIndex = aws.ToString(in.IndexName)
	m.mu.Unlock()

	m.mu.RLock()
	defer m.mu.RUnlock()

	var matched []map[string]types.AttributeValue
	if tid, ok := in.ExpressionAttributeValues[":tid"].(*types.AttributeValueMemberS); ok {
		for _, it := range m.items {
			if attrS(it, "tenant_id") == tid.Value {
				matched = append(matched, it)
			}
		}
	} else if task, ok := in.ExpressionAttributeValues[":task"].(*types.AttributeValueMemberS); ok {
		for _, it := range m.items {
			if attrS(it, "task_id") == task.Value {
				matched = append(matched, it)
			}
		}
	}
	return &dynamodb.QueryOutput{Items: matched}, nil
}

func (m *mockDynamoCheckpointsClient) Scan(_ context.Context, in *dynamodb.ScanInput, _ ...func(*dynamodb.Options)) (*dynamodb.ScanOutput, error) {
	m.mu.Lock()
	m.scanCalls++
	m.lastTable = aws.ToString(in.TableName)
	m.mu.Unlock()

	m.mu.RLock()
	defer m.mu.RUnlock()
	var out []map[string]types.AttributeValue
	for _, it := range m.items {
		out = append(out, it)
	}
	return &dynamodb.ScanOutput{Items: out}, nil
}

func TestDynamoDBCheckpointStoreRoundTripAndRestartPersistence(t *testing.T) {
	ctx := context.Background()
	mockDDB := newMockDynamoCheckpointsClient()

	// Manager #1 (before Hub restart) writes checkpoints into DynamoDB table.
	store1 := NewDynamoDBStore(mockDDB, "exorig-checkpoints")
	mgr1 := NewManager(store1)
	t1 := time.Date(2026, 12, 24, 10, 0, 0, 0, time.UTC)
	mgr1.now = func() time.Time { return t1 }

	cp1, err := mgr1.Create(ctx, CreateRequest{
		ID:          "cp-001",
		TenantID:    "tenant-alpha",
		RepoID:      "repo-core",
		Branch:      "main",
		Revision:    "rev-1",
		TaskID:      "task-10",
		AgentID:     "agent-1",
		Intent:      "Initial checkpoint",
		Summary:     "Persisted first revision",
		TestStatus:  TestStatusPassed,
		PreviewURLs: []string{"https://artifacts.exorig.dev/tenant-alpha/p1.png"},
		Metadata:    map[string]string{"commit": "abc123"},
	})
	if err != nil {
		t.Fatalf("Create cp-001 failed: %v", err)
	}

	t2 := t1.Add(5 * time.Minute)
	mgr1.now = func() time.Time { return t2 }
	_, err = mgr1.Create(ctx, CreateRequest{
		ID:         "cp-002",
		TenantID:   "tenant-alpha",
		RepoID:     "repo-core",
		Branch:     "feat/x",
		Revision:   "rev-2",
		TaskID:     "task-20",
		AgentID:    "agent-2",
		Intent:     "Second checkpoint",
		Summary:    "Persisted second revision",
		TestStatus: TestStatusPending,
	})
	if err != nil {
		t.Fatalf("Create cp-002 failed: %v", err)
	}

	// Tenant B checkpoint must be isolated.
	_, err = mgr1.Create(ctx, CreateRequest{
		ID:         "cp-001",
		TenantID:   "tenant-beta",
		RepoID:     "repo-other",
		Branch:     "main",
		Revision:   "rev-b1",
		TaskID:     "task-99",
		AgentID:    "agent-b",
		Intent:     "Beta checkpoint",
		Summary:    "Isolated tenant",
		TestStatus: TestStatusPassed,
	})
	if err != nil {
		t.Fatalf("Create beta cp failed: %v", err)
	}

	// Simulate Hub restart: brand-new DynamoDBStore + Manager backed by same DynamoDB state!
	store2 := NewDynamoDBStore(mockDDB, "exorig-checkpoints")
	mgr2 := NewManager(store2)

	got, err := mgr2.Get(ctx, "tenant-alpha", cp1.ID)
	if err != nil {
		t.Fatalf("Get after restart failed: %v", err)
	}
	if got.ID != "cp-001" || got.Revision != "rev-1" || got.TestStatus != TestStatusPassed || got.Metadata["commit"] != "abc123" {
		t.Fatalf("unexpected hydrated checkpoint: %+v", got)
	}
	if len(got.PreviewURLs) != 1 || got.PreviewURLs[0] != "https://artifacts.exorig.dev/tenant-alpha/p1.png" {
		t.Fatalf("unexpected preview_urls: %+v", got.PreviewURLs)
	}

	// Missing checkpoint returns ErrCheckpointNotFound.
	if _, err := mgr2.Get(ctx, "tenant-alpha", "does-not-exist"); !errors.Is(err, ErrCheckpointNotFound) {
		t.Fatalf("expected ErrCheckpointNotFound, got %v", err)
	}

	// List by tenant uses DynamoDB Query (never full Scan) and returns newest first.
	list, err := mgr2.List(ctx, ListFilter{TenantID: "tenant-alpha"})
	if err != nil {
		t.Fatalf("List by tenant failed: %v", err)
	}
	if len(list) != 2 || list[0].ID != "cp-002" || list[1].ID != "cp-001" {
		t.Fatalf("expected [cp-002, cp-001] newest-first, got %+v", list)
	}
	if mockDDB.queryCalls == 0 || mockDDB.scanCalls != 0 {
		t.Fatalf("expected Query (got %d) and 0 Scans (got %d)", mockDDB.queryCalls, mockDDB.scanCalls)
	}

	// Filter by branch & test_status works cleanly.
	filtered, err := mgr2.List(ctx, ListFilter{TenantID: "tenant-alpha", Branch: "feat/x", TestStatus: TestStatusPending})
	if err != nil || len(filtered) != 1 || filtered[0].ID != "cp-002" {
		t.Fatalf("unexpected filtered list: %+v err=%v", filtered, err)
	}

	// Query by task uses GSI `by-task`.
	byTask, err := mgr2.List(ctx, ListFilter{TaskID: "task-99"})
	if err != nil || len(byTask) != 1 || byTask[0].TenantID != "tenant-beta" {
		t.Fatalf("unexpected by-task query result: %+v err=%v", byTask, err)
	}
	if mockDDB.lastIndex != "by-task" {
		t.Fatalf("expected GSI by-task, got %q", mockDDB.lastIndex)
	}
}
