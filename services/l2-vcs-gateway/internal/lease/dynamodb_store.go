package lease

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
)

// DynamoDBAPI captures the subset of AWS SDK v2 DynamoDB operations used by DynamoDBStore.
type DynamoDBAPI interface {
	PutItem(ctx context.Context, params *dynamodb.PutItemInput, optFns ...func(*dynamodb.Options)) (*dynamodb.PutItemOutput, error)
	GetItem(ctx context.Context, params *dynamodb.GetItemInput, optFns ...func(*dynamodb.Options)) (*dynamodb.GetItemOutput, error)
	DeleteItem(ctx context.Context, params *dynamodb.DeleteItemInput, optFns ...func(*dynamodb.Options)) (*dynamodb.DeleteItemOutput, error)
	Scan(ctx context.Context, params *dynamodb.ScanInput, optFns ...func(*dynamodb.Options)) (*dynamodb.ScanOutput, error)
}

type dynamoLeaseItem struct {
	LeaseKey     string `dynamodbav:"lease_key"` // Partition key in `exorig-leases`
	TenantID     string `dynamodbav:"tenant_id"` // GSI `by-tenant-worker` PK
	RepoID       string `dynamodbav:"repo_id"`
	Branch       string `dynamodbav:"branch"`
	Path         string `dynamodbav:"path"`
	WorkerID     string `dynamodbav:"worker_id"` // GSI `by-tenant-worker` SK
	TaskID       string `dynamodbav:"task_id"`
	TTLSeconds   int    `dynamodbav:"ttl_seconds"`
	AcquiredAt   string `dynamodbav:"acquired_at"`
	RenewedAt    string `dynamodbav:"renewed_at"`
	ExpiresAtISO string `dynamodbav:"expires_at_iso"`
	ExpiresAt    int64  `dynamodbav:"expires_at"` // DynamoDB native TTL attribute (Unix seconds)
}

// DynamoDBStore persists leases in Amazon DynamoDB (`exorig-leases`) using conditional
// writes for atomic exclusivity and the native Unix-epoch TTL attribute (`expires_at`).
type DynamoDBStore struct {
	client    DynamoDBAPI
	tableName string
}

// NewDynamoDBStore creates a DynamoDB-backed lease Store.
func NewDynamoDBStore(client DynamoDBAPI, tableName string) *DynamoDBStore {
	if tableName == "" {
		tableName = "exorig-leases"
	}
	return &DynamoDBStore{
		client:    client,
		tableName: tableName,
	}
}

func dynamoLeaseKey(tenantID, repoID, branch, path string) string {
	return LeaseKey{
		TenantID: tenantID,
		RepoID:   repoID,
		Branch:   branch,
		Path:     path,
	}.CanonicalID()
}

func toDynamoItem(l Lease) dynamoLeaseItem {
	return dynamoLeaseItem{
		LeaseKey:     dynamoLeaseKey(l.TenantID, l.RepoID, l.Branch, l.Path),
		TenantID:     l.TenantID,
		RepoID:       l.RepoID,
		Branch:       l.Branch,
		Path:         l.Path,
		WorkerID:     l.WorkerID,
		TaskID:       l.TaskID,
		TTLSeconds:   l.TTLSeconds,
		AcquiredAt:   l.AcquiredAt.UTC().Format(time.RFC3339Nano),
		RenewedAt:    l.RenewedAt.UTC().Format(time.RFC3339Nano),
		ExpiresAtISO: l.ExpiresAt.UTC().Format(time.RFC3339Nano),
		ExpiresAt:    l.ExpiresAt.UTC().Unix(),
	}
}

func fromDynamoItem(it dynamoLeaseItem) (Lease, error) {
	acq, err := time.Parse(time.RFC3339Nano, it.AcquiredAt)
	if err != nil {
		acq = time.Unix(0, 0).UTC()
	}
	ren, err := time.Parse(time.RFC3339Nano, it.RenewedAt)
	if err != nil {
		ren = acq
	}
	exp, err := time.Parse(time.RFC3339Nano, it.ExpiresAtISO)
	if err != nil {
		exp = time.Unix(it.ExpiresAt, 0).UTC()
	}
	return Lease{
		TenantID:   it.TenantID,
		RepoID:     it.RepoID,
		Branch:     it.Branch,
		Path:       it.Path,
		WorkerID:   it.WorkerID,
		TaskID:     it.TaskID,
		TTLSeconds: it.TTLSeconds,
		AcquiredAt: acq,
		RenewedAt:  ren,
		ExpiresAt:  exp,
	}, nil
}

func (s *DynamoDBStore) Acquire(ctx context.Context, candidate Lease, now time.Time) (*Lease, error) {
	item := toDynamoItem(candidate)
	av, err := attributevalue.MarshalMap(item)
	if err != nil {
		return nil, fmt.Errorf("marshal dynamo lease: %w", err)
	}

	nowEpoch := strconv.FormatInt(now.UTC().Unix(), 10)
	_, err = s.client.PutItem(ctx, &dynamodb.PutItemInput{
		TableName: aws.String(s.tableName),
		Item:      av,
		// Succeeds only if item does not exist, OR existing lease is expired, OR owned by same worker+task.
		ConditionExpression: aws.String(
			"attribute_not_exists(lease_key) OR expires_at <= :now OR (worker_id = :wid AND task_id = :tid)",
		),
		ExpressionAttributeValues: map[string]types.AttributeValue{
			":now": &types.AttributeValueMemberN{Value: nowEpoch},
			":wid": &types.AttributeValueMemberS{Value: candidate.WorkerID},
			":tid": &types.AttributeValueMemberS{Value: candidate.TaskID},
		},
	})
	if err != nil {
		var ccf *types.ConditionalCheckFailedException
		if errors.As(err, &ccf) {
			// Read current holder to populate structured LeaseConflict payload.
			holder, getErr := s.Get(ctx, LeaseKey{
				TenantID: candidate.TenantID,
				RepoID:   candidate.RepoID,
				Branch:   candidate.Branch,
				Path:     candidate.Path,
			}, now)
			if getErr == nil && holder != nil {
				return nil, &LeaseConflict{
					TenantID:       holder.TenantID,
					RepoID:         holder.RepoID,
					Branch:         holder.Branch,
					Path:           holder.Path,
					HolderWorkerID: holder.WorkerID,
					HolderTaskID:   holder.TaskID,
					ExpiresAt:      holder.ExpiresAt,
					Message: fmt.Sprintf("path %q is exclusively leased by worker %q (task %q) until %s",
						holder.Path, holder.WorkerID, holder.TaskID, holder.ExpiresAt.UTC().Format(time.RFC3339)),
				}
			}
			return nil, &LeaseConflict{
				TenantID: candidate.TenantID,
				RepoID:   candidate.RepoID,
				Branch:   candidate.Branch,
				Path:     candidate.Path,
				Message:  fmt.Sprintf("path %q is already leased by another active worker", candidate.Path),
			}
		}
		return nil, fmt.Errorf("dynamodb acquire lease: %w", err)
	}

	out := candidate
	return &out, nil
}

func (s *DynamoDBStore) Renew(ctx context.Context, key LeaseKey, workerID, taskID string, ttlSeconds int, now time.Time) (*Lease, error) {
	existing, err := s.Get(ctx, key, now)
	if err != nil {
		return nil, err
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
	return s.Acquire(ctx, *existing, now)
}

func (s *DynamoDBStore) Release(ctx context.Context, key LeaseKey, workerID, taskID string, force bool, now time.Time) error {
	if !force {
		existing, err := s.Get(ctx, key, now)
		if errors.Is(err, ErrLeaseNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		if existing.WorkerID != workerID || (taskID != "" && existing.TaskID != taskID) {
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
	}

	_, err := s.client.DeleteItem(ctx, &dynamodb.DeleteItemInput{
		TableName: aws.String(s.tableName),
		Key: map[string]types.AttributeValue{
			"lease_key": &types.AttributeValueMemberS{Value: key.CanonicalID()},
		},
	})
	if err != nil {
		return fmt.Errorf("dynamodb release lease: %w", err)
	}
	return nil
}

func (s *DynamoDBStore) Get(ctx context.Context, key LeaseKey, now time.Time) (*Lease, error) {
	res, err := s.client.GetItem(ctx, &dynamodb.GetItemInput{
		TableName:      aws.String(s.tableName),
		ConsistentRead: aws.Bool(true),
		Key: map[string]types.AttributeValue{
			"lease_key": &types.AttributeValueMemberS{Value: key.CanonicalID()},
		},
	})
	if err != nil {
		return nil, fmt.Errorf("dynamodb get lease: %w", err)
	}
	if len(res.Item) == 0 {
		return nil, ErrLeaseNotFound
	}
	var it dynamoLeaseItem
	if err := attributevalue.UnmarshalMap(res.Item, &it); err != nil {
		return nil, fmt.Errorf("unmarshal dynamo lease: %w", err)
	}
	l, err := fromDynamoItem(it)
	if err != nil {
		return nil, err
	}
	if l.IsExpired(now) {
		return nil, ErrLeaseNotFound
	}
	return &l, nil
}

func (s *DynamoDBStore) List(ctx context.Context, filter ListFilter, now time.Time) ([]Lease, error) {
	out, err := s.client.Scan(ctx, &dynamodb.ScanInput{
		TableName: aws.String(s.tableName),
	})
	if err != nil {
		return nil, fmt.Errorf("dynamodb scan leases: %w", err)
	}
	var leases []Lease
	for _, raw := range out.Items {
		var it dynamoLeaseItem
		if err := attributevalue.UnmarshalMap(raw, &it); err != nil {
			continue
		}
		l, err := fromDynamoItem(it)
		if err != nil || l.IsExpired(now) {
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
		leases = append(leases, l)
	}
	sort.Slice(leases, func(i, j int) bool { return leases[i].Path < leases[j].Path })
	return leases, nil
}

func (s *DynamoDBStore) PurgeExpired(ctx context.Context, now time.Time) ([]Lease, error) {
	out, err := s.client.Scan(ctx, &dynamodb.ScanInput{
		TableName: aws.String(s.tableName),
	})
	if err != nil {
		return nil, fmt.Errorf("dynamodb scan for purge: %w", err)
	}
	var purged []Lease
	for _, raw := range out.Items {
		var it dynamoLeaseItem
		if err := attributevalue.UnmarshalMap(raw, &it); err != nil {
			continue
		}
		l, err := fromDynamoItem(it)
		if err != nil || !l.IsExpired(now) {
			continue
		}
		_, delErr := s.client.DeleteItem(ctx, &dynamodb.DeleteItemInput{
			TableName: aws.String(s.tableName),
			Key: map[string]types.AttributeValue{
				"lease_key": &types.AttributeValueMemberS{Value: it.LeaseKey},
			},
		})
		if delErr == nil {
			purged = append(purged, l)
		}
	}
	return purged, nil
}
