package checkpoint

import (
	"context"
	"fmt"
	"sort"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
)

// DefaultCheckpointsTable is the canonical DynamoDB table provisioned by L0 storage.
const DefaultCheckpointsTable = "exorig-checkpoints"

// DynamoDBAPI captures the subset of AWS SDK v2 DynamoDB operations used by DynamoDBStore.
type DynamoDBAPI interface {
	PutItem(ctx context.Context, params *dynamodb.PutItemInput, optFns ...func(*dynamodb.Options)) (*dynamodb.PutItemOutput, error)
	GetItem(ctx context.Context, params *dynamodb.GetItemInput, optFns ...func(*dynamodb.Options)) (*dynamodb.GetItemOutput, error)
	Query(ctx context.Context, params *dynamodb.QueryInput, optFns ...func(*dynamodb.Options)) (*dynamodb.QueryOutput, error)
	Scan(ctx context.Context, params *dynamodb.ScanInput, optFns ...func(*dynamodb.Options)) (*dynamodb.ScanOutput, error)
}

// dynamoCheckpointItem maps 1:1 onto the `exorig-checkpoints` DynamoDB table schema:
//   - PK: tenant_id (S)
//   - SK: checkpoint_id (S)
//   - GSI `by-task`: PK task_id (S), SK created_at (S)
type dynamoCheckpointItem struct {
	TenantID     string            `dynamodbav:"tenant_id"`
	CheckpointID string            `dynamodbav:"checkpoint_id"`
	RepoID       string            `dynamodbav:"repo_id"`
	Branch       string            `dynamodbav:"branch"`
	Revision     string            `dynamodbav:"revision"`
	TaskID       string            `dynamodbav:"task_id"`
	AgentID      string            `dynamodbav:"agent_id"`
	Intent       string            `dynamodbav:"intent"`
	Summary      string            `dynamodbav:"summary"`
	TestStatus   string            `dynamodbav:"test_status"`
	PreviewURLs  []string          `dynamodbav:"preview_urls"`
	Metadata     map[string]string `dynamodbav:"metadata,omitempty"`
	CreatedAt    string            `dynamodbav:"created_at"`
}

// DynamoDBStore persists SemanticCheckpoint records durably in Amazon DynamoDB (`exorig-checkpoints`).
type DynamoDBStore struct {
	client    DynamoDBAPI
	tableName string
}

// NewDynamoDBStore constructs a DynamoDB-backed checkpoint Store.
func NewDynamoDBStore(client DynamoDBAPI, tableName string) *DynamoDBStore {
	if tableName == "" {
		tableName = DefaultCheckpointsTable
	}
	return &DynamoDBStore{
		client:    client,
		tableName: tableName,
	}
}

func toDynamoCheckpointItem(cp SemanticCheckpoint) dynamoCheckpointItem {
	previews := cp.PreviewURLs
	if previews == nil {
		previews = []string{}
	}
	var meta map[string]string
	if len(cp.Metadata) > 0 {
		meta = make(map[string]string, len(cp.Metadata))
		for k, v := range cp.Metadata {
			meta[k] = v
		}
	}
	return dynamoCheckpointItem{
		TenantID:     cp.TenantID,
		CheckpointID: cp.ID,
		RepoID:       cp.RepoID,
		Branch:       cp.Branch,
		Revision:     cp.Revision,
		TaskID:       cp.TaskID,
		AgentID:      cp.AgentID,
		Intent:       cp.Intent,
		Summary:      cp.Summary,
		TestStatus:   string(cp.TestStatus),
		PreviewURLs:  previews,
		Metadata:     meta,
		CreatedAt:    cp.CreatedAt.UTC().Format(time.RFC3339Nano),
	}
}

func fromDynamoCheckpointItem(it dynamoCheckpointItem) SemanticCheckpoint {
	createdAt, err := time.Parse(time.RFC3339Nano, it.CreatedAt)
	if err != nil {
		createdAt = time.Unix(0, 0).UTC()
	}
	previews := it.PreviewURLs
	if previews == nil {
		previews = []string{}
	}
	return SemanticCheckpoint{
		ID:          it.CheckpointID,
		TenantID:    it.TenantID,
		RepoID:      it.RepoID,
		Branch:      it.Branch,
		Revision:    it.Revision,
		TaskID:      it.TaskID,
		AgentID:     it.AgentID,
		Intent:      it.Intent,
		Summary:     it.Summary,
		TestStatus:  TestStatus(it.TestStatus),
		PreviewURLs: previews,
		Metadata:    it.Metadata,
		CreatedAt:   createdAt,
	}
}

func (s *DynamoDBStore) Put(ctx context.Context, cp SemanticCheckpoint) error {
	av, err := attributevalue.MarshalMap(toDynamoCheckpointItem(cp))
	if err != nil {
		return fmt.Errorf("marshal dynamo checkpoint: %w", err)
	}
	_, err = s.client.PutItem(ctx, &dynamodb.PutItemInput{
		TableName: aws.String(s.tableName),
		Item:      av,
	})
	if err != nil {
		return fmt.Errorf("dynamodb put checkpoint: %w", err)
	}
	return nil
}

func (s *DynamoDBStore) Get(ctx context.Context, tenantID, id string) (*SemanticCheckpoint, error) {
	res, err := s.client.GetItem(ctx, &dynamodb.GetItemInput{
		TableName:      aws.String(s.tableName),
		ConsistentRead: aws.Bool(true),
		Key: map[string]types.AttributeValue{
			"tenant_id":     &types.AttributeValueMemberS{Value: tenantID},
			"checkpoint_id": &types.AttributeValueMemberS{Value: id},
		},
	})
	if err != nil {
		return nil, fmt.Errorf("dynamodb get checkpoint: %w", err)
	}
	if len(res.Item) == 0 {
		return nil, ErrCheckpointNotFound
	}
	var it dynamoCheckpointItem
	if err := attributevalue.UnmarshalMap(res.Item, &it); err != nil {
		return nil, fmt.Errorf("unmarshal dynamo checkpoint: %w", err)
	}
	cp := fromDynamoCheckpointItem(it)
	return &cp, nil
}

func (s *DynamoDBStore) List(ctx context.Context, filter ListFilter) ([]SemanticCheckpoint, error) {
	var rawItems []map[string]types.AttributeValue

	switch {
	case filter.TenantID != "":
		var startKey map[string]types.AttributeValue
		for {
			out, err := s.client.Query(ctx, &dynamodb.QueryInput{
				TableName:              aws.String(s.tableName),
				KeyConditionExpression: aws.String("tenant_id = :tid"),
				ExpressionAttributeValues: map[string]types.AttributeValue{
					":tid": &types.AttributeValueMemberS{Value: filter.TenantID},
				},
				ExclusiveStartKey: startKey,
			})
			if err != nil {
				return nil, fmt.Errorf("dynamodb query checkpoints by tenant: %w", err)
			}
			rawItems = append(rawItems, out.Items...)
			if len(out.LastEvaluatedKey) == 0 {
				break
			}
			startKey = out.LastEvaluatedKey
		}

	case filter.TaskID != "":
		var startKey map[string]types.AttributeValue
		for {
			out, err := s.client.Query(ctx, &dynamodb.QueryInput{
				TableName:              aws.String(s.tableName),
				IndexName:              aws.String("by-task"),
				KeyConditionExpression: aws.String("task_id = :task"),
				ExpressionAttributeValues: map[string]types.AttributeValue{
					":task": &types.AttributeValueMemberS{Value: filter.TaskID},
				},
				ExclusiveStartKey: startKey,
			})
			if err != nil {
				return nil, fmt.Errorf("dynamodb query checkpoints by task: %w", err)
			}
			rawItems = append(rawItems, out.Items...)
			if len(out.LastEvaluatedKey) == 0 {
				break
			}
			startKey = out.LastEvaluatedKey
		}

	default:
		var startKey map[string]types.AttributeValue
		for {
			out, err := s.client.Scan(ctx, &dynamodb.ScanInput{
				TableName:         aws.String(s.tableName),
				ExclusiveStartKey: startKey,
			})
			if err != nil {
				return nil, fmt.Errorf("dynamodb scan checkpoints: %w", err)
			}
			rawItems = append(rawItems, out.Items...)
			if len(out.LastEvaluatedKey) == 0 {
				break
			}
			startKey = out.LastEvaluatedKey
		}
	}

	var results []SemanticCheckpoint
	for _, raw := range rawItems {
		var it dynamoCheckpointItem
		if err := attributevalue.UnmarshalMap(raw, &it); err != nil {
			continue
		}
		cp := fromDynamoCheckpointItem(it)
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
		results = append(results, cp)
	}

	sort.Slice(results, func(i, j int) bool {
		return results[i].CreatedAt.After(results[j].CreatedAt)
	})
	return results, nil
}
