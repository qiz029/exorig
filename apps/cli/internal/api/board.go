package api

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/exorig/cli/internal/version"
)

type BoardEvent struct {
	Seq               int            `json:"seq"`
	Timestamp         string         `json:"timestamp"`
	Type              string         `json:"type"`
	ActorID           string         `json:"actor_id"`
	ActorRole         string         `json:"actor_role"`
	ProjectID         string         `json:"project_id,omitempty"`
	Round             int            `json:"round,omitempty"`
	TaskID            string         `json:"task_id,omitempty"`
	CorrectsSeq       int            `json:"corrects_seq,omitempty"`
	Message           string         `json:"message,omitempty"`
	Summary           string         `json:"summary,omitempty"`
	Branch            string         `json:"branch,omitempty"`
	Commit            string         `json:"commit,omitempty"`
	BaseRevision      string         `json:"base_revision,omitempty"`
	SubmittedRevision string         `json:"submitted_revision,omitempty"`
	LockPaths         []string       `json:"lock_paths,omitempty"`
	Paths             []string       `json:"paths,omitempty"`
	ArtifactURLs      []string       `json:"artifact_urls,omitempty"`
	IdempotencyKey    string         `json:"idempotency_key,omitempty"`
	Deduplicated      bool           `json:"deduplicated,omitempty"`
	Data              map[string]any `json:"data,omitempty"`
}

type BoardTaskSubmission struct {
	Revision          int      `json:"revision"`
	SubmittedBy       string   `json:"submitted_by"`
	SubmittedAt       string   `json:"submitted_at"`
	Summary           string   `json:"summary"`
	Branch            string   `json:"branch,omitempty"`
	Commit            string   `json:"commit,omitempty"`
	SubmittedRevision string   `json:"submitted_revision,omitempty"`
	ArtifactURLs      []string `json:"artifact_urls,omitempty"`
}

type BoardTask struct {
	TaskID            string                `json:"task_id"`
	ProjectID         string                `json:"project_id,omitempty"`
	Round             int                   `json:"round,omitempty"`
	Title             string                `json:"title"`
	Description       string                `json:"description,omitempty"`
	Status            string                `json:"status"`
	OwnerWorkerID     string                `json:"owner_worker_id,omitempty"`
	OwnerActorID      string                `json:"owner_actor_id,omitempty"`
	LeaseExpiresAt    string                `json:"lease_expires_at,omitempty"`
	Summary           string                `json:"summary,omitempty"`
	Branch            string                `json:"branch,omitempty"`
	Commit            string                `json:"commit,omitempty"`
	BaseRevision      string                `json:"base_revision,omitempty"`
	SubmittedRevision string                `json:"submitted_revision,omitempty"`
	LatestRevision    int                   `json:"latest_revision,omitempty"`
	SubmittedBy       string                `json:"submitted_by,omitempty"`
	SubmissionHistory []BoardTaskSubmission `json:"submission_history,omitempty"`
	ApprovedRevision  int                   `json:"approved_revision,omitempty"`
	ApprovedCommit    string                `json:"approved_commit,omitempty"`
	ToolSpentUSD      float64               `json:"tool_spent_usd,omitempty"`
	LockPaths         []string              `json:"lock_paths,omitempty"`
	ArtifactURLs      []string              `json:"artifact_urls,omitempty"`
	ReviewDecision    string                `json:"review_decision,omitempty"`
	ReviewNote        string                `json:"review_note,omitempty"`
	CreatedAt         string                `json:"created_at,omitempty"`
	UpdatedAt         string                `json:"updated_at,omitempty"`
}

type BoardPathLock struct {
	Path           string `json:"path"`
	OwnerWorkerID  string `json:"owner_worker_id,omitempty"`
	OwnerActorID   string `json:"owner_actor_id,omitempty"`
	TaskID         string `json:"task_id,omitempty"`
	LeaseToken     string `json:"lease_token,omitempty"`
	LeaseExpiresAt string `json:"lease_expires_at,omitempty"`
	AcquiredAt     string `json:"acquired_at,omitempty"`
}

type BoardRoundState struct {
	Round                int     `json:"round"`
	Paused               bool    `json:"paused"`
	BudgetUSD            float64 `json:"budget_usd,omitempty"`
	SpentUSD             float64 `json:"spent_usd,omitempty"`
	MachineSpentUSD      float64 `json:"machine_spent_usd"`
	ToolSpentUSD         float64 `json:"tool_spent_usd"`
	TotalSpentUSD        float64 `json:"total_spent_usd"`
	BudgetWarningEmitted bool    `json:"budget_warning_emitted,omitempty"`
	Note                 string  `json:"note,omitempty"`
	StartedAt            string  `json:"started_at,omitempty"`
	UpdatedAt            string  `json:"updated_at,omitempty"`
}

type BoardStateCounts struct {
	Open          int `json:"open"`
	InProgress    int `json:"in_progress"`
	PendingReview int `json:"pending_review"`
	Approved      int `json:"approved"`
	Rejected      int `json:"rejected"`
	Cancelled     int `json:"cancelled"`
}

type BoardActiveWorker struct {
	WorkerID string `json:"worker_id"`
	Name     string `json:"name,omitempty"`
	Agent    string `json:"agent,omitempty"`
	State    string `json:"state,omitempty"`
	Round    int    `json:"round,omitempty"`
}

type BoardStateResponse struct {
	ProjectID          string              `json:"project_id"`
	HeadSeq            int                 `json:"head_seq"`
	CurrentRound       int                 `json:"current_round"`
	RoundState         *BoardRoundState    `json:"round_state,omitempty"`
	Counts             BoardStateCounts    `json:"counts"`
	OpenTasks          []BoardTask         `json:"open_tasks"`
	InProgressTasks    []BoardTask         `json:"in_progress_tasks"`
	PendingReviewTasks []BoardTask         `json:"pending_review_tasks"`
	CompletedTasks     []BoardTask         `json:"completed_tasks,omitempty"`
	ActiveWorkers      []BoardActiveWorker `json:"active_workers,omitempty"`
	ActiveLocks        []BoardPathLock     `json:"active_locks,omitempty"`
}

type BoardEventsResponse struct {
	Events  []BoardEvent `json:"events"`
	HeadSeq int          `json:"head_seq"`
	HasMore bool         `json:"has_more"`
}

type BoardWaitResponse struct {
	Events   []BoardEvent `json:"events"`
	HeadSeq  int          `json:"head_seq"`
	TimedOut bool         `json:"timed_out"`
}

type BoardPostEventRequest struct {
	Type           string   `json:"type"`
	Message        string   `json:"message"`
	CorrectsSeq    int      `json:"corrects_seq,omitempty"`
	TaskID         string   `json:"task_id,omitempty"`
	Round          int      `json:"round,omitempty"`
	ArtifactURLs   []string `json:"artifact_urls,omitempty"`
	IdempotencyKey string   `json:"idempotency_key,omitempty"`
}

type BoardPostEventResponse struct {
	Event        BoardEvent `json:"event"`
	Deduplicated bool       `json:"deduplicated,omitempty"`
	HeadSeq      int        `json:"head_seq,omitempty"`
}

type BoardTaskCreateRequest struct {
	Title          string   `json:"title"`
	Description    string   `json:"description,omitempty"`
	Round          int      `json:"round,omitempty"`
	BaseRevision   string   `json:"base_revision,omitempty"`
	LockPaths      []string `json:"lock_paths,omitempty"`
	ArtifactURLs   []string `json:"artifact_urls,omitempty"`
	IdempotencyKey string   `json:"idempotency_key,omitempty"`
}

type BoardTaskCreateResponse struct {
	Task         BoardTask  `json:"task"`
	Event        BoardEvent `json:"event"`
	Deduplicated bool       `json:"deduplicated,omitempty"`
}

type BoardTaskClaimRequest struct {
	LeaseTTLSec    int      `json:"lease_ttl_sec,omitempty"`
	LockPaths      []string `json:"lock_paths,omitempty"`
	IdempotencyKey string   `json:"idempotency_key,omitempty"`
}

type BoardTaskClaimResponse struct {
	Task           BoardTask       `json:"task"`
	LeaseToken     string          `json:"lease_token"`
	LeaseExpiresAt string          `json:"lease_expires_at"`
	AcquiredLocks  []BoardPathLock `json:"acquired_locks,omitempty"`
	Event          BoardEvent      `json:"event"`
	Deduplicated   bool            `json:"deduplicated,omitempty"`
}

type BoardTaskRenewRequest struct {
	LeaseToken  string `json:"lease_token"`
	LeaseTTLSec int    `json:"lease_ttl_sec,omitempty"`
}

type BoardTaskRenewResponse struct {
	Task           BoardTask `json:"task"`
	LeaseToken     string    `json:"lease_token"`
	LeaseExpiresAt string    `json:"lease_expires_at"`
}

type BoardTaskReleaseRequest struct {
	LeaseToken     string `json:"lease_token,omitempty"`
	Reason         string `json:"reason,omitempty"`
	IdempotencyKey string `json:"idempotency_key,omitempty"`
}

type BoardTaskReleaseResponse struct {
	Task         BoardTask  `json:"task"`
	Event        BoardEvent `json:"event"`
	Deduplicated bool       `json:"deduplicated,omitempty"`
}

type BoardTaskSubmitRequest struct {
	LeaseToken        string   `json:"lease_token,omitempty"`
	Summary           string   `json:"summary"`
	Branch            string   `json:"branch,omitempty"`
	Commit            string   `json:"commit,omitempty"`
	SubmittedRevision string   `json:"submitted_revision,omitempty"`
	ArtifactURLs      []string `json:"artifact_urls,omitempty"`
	IdempotencyKey    string   `json:"idempotency_key,omitempty"`
}

type BoardLockAcquireRequest struct {
	Paths          []string `json:"paths"`
	TaskID         string   `json:"task_id,omitempty"`
	LeaseTTLSec    int      `json:"lease_ttl_sec,omitempty"`
	IdempotencyKey string   `json:"idempotency_key,omitempty"`
}

type BoardLockAcquireResponse struct {
	Locks          []BoardPathLock `json:"locks,omitempty"`
	AcquiredLocks  []BoardPathLock `json:"acquired_locks,omitempty"`
	LeaseToken     string          `json:"lease_token,omitempty"`
	LeaseExpiresAt string          `json:"lease_expires_at,omitempty"`
	Event          *BoardEvent     `json:"event,omitempty"`
	Deduplicated   bool            `json:"deduplicated,omitempty"`
}

type BoardLockReleaseRequest struct {
	Paths      []string `json:"paths,omitempty"`
	LeaseToken string   `json:"lease_token,omitempty"`
	TaskID     string   `json:"task_id,omitempty"`
}

type BoardLockReleaseResponse struct {
	ReleasedPaths []string    `json:"released_paths,omitempty"`
	ReleasedCount int         `json:"released_count,omitempty"`
	Event         *BoardEvent `json:"event,omitempty"`
}

type BoardTaskSubmitResponse struct {
	Task         BoardTask  `json:"task"`
	Event        BoardEvent `json:"event"`
	Deduplicated bool       `json:"deduplicated,omitempty"`
}

type BoardTaskReviewRequest struct {
	Decision       string `json:"decision"`
	Note           string `json:"note,omitempty"`
	Reopen         *bool  `json:"reopen,omitempty"`
	Revision       *int   `json:"revision,omitempty"`
	Commit         string `json:"commit,omitempty"`
	IdempotencyKey string `json:"idempotency_key,omitempty"`
}

type BoardTaskReviewResponse struct {
	Task         BoardTask  `json:"task"`
	Event        BoardEvent `json:"event"`
	Deduplicated bool       `json:"deduplicated,omitempty"`
}

type BoardRoundRequest struct {
	Action         string   `json:"action"`
	Round          int      `json:"round,omitempty"`
	BudgetUSD      *float64 `json:"budget_usd,omitempty"`
	Note           string   `json:"note,omitempty"`
	IdempotencyKey string   `json:"idempotency_key,omitempty"`
}

type BoardRoundResponse struct {
	RoundState   BoardRoundState `json:"round_state"`
	Event        BoardEvent      `json:"event"`
	Deduplicated bool            `json:"deduplicated,omitempty"`
}

type AccountOverviewProject struct {
	ProjectID          string  `json:"project_id"`
	Name               string  `json:"name"`
	CurrentRound       int     `json:"current_round"`
	Paused             bool    `json:"paused"`
	RoundBudgetUSD     float64 `json:"round_budget_usd,omitempty"`
	RoundSpentUSD      float64 `json:"round_spent_usd,omitempty"`
	RunningWorkers     int     `json:"running_workers"`
	OpenTasks          int     `json:"open_tasks"`
	InProgressTasks    int     `json:"in_progress_tasks"`
	PendingReviewTasks int     `json:"pending_review_tasks"`
	HeadSeq            int     `json:"head_seq"`
}

type AccountOverviewResponse struct {
	TenantID              string                   `json:"tenant_id"`
	MaxConcurrentMachines int                      `json:"max_concurrent_machines"`
	RunningMachines       int                      `json:"running_machines"`
	BudgetUSDMonthly      float64                  `json:"budget_usd_monthly"`
	SpentUSDMonthly       float64                  `json:"spent_usd_monthly"`
	HardStopTriggered     bool                     `json:"hard_stop_triggered"`
	Projects              []AccountOverviewProject `json:"projects"`
}

func boardBasePath(projectID string) string {
	return fmt.Sprintf("/api/v1/projects/%s/board", url.PathEscape(projectID))
}

func (c *Client) GetBoardState(ctx context.Context, projectID string, round int) (*BoardStateResponse, error) {
	q := url.Values{}
	if round > 0 {
		q.Set("round", strconv.Itoa(round))
	}
	path := boardBasePath(projectID) + "/state"
	if enc := q.Encode(); enc != "" {
		path += "?" + enc
	}
	var resp BoardStateResponse
	if err := c.doJSON(ctx, http.MethodGet, path, nil, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) ReadBoardEvents(ctx context.Context, projectID string, since, round, limit int) (*BoardEventsResponse, error) {
	q := url.Values{}
	if since > 0 {
		q.Set("since", strconv.Itoa(since))
	}
	if round > 0 {
		q.Set("round", strconv.Itoa(round))
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	path := boardBasePath(projectID) + "/events"
	if enc := q.Encode(); enc != "" {
		path += "?" + enc
	}
	var resp BoardEventsResponse
	if err := c.doJSON(ctx, http.MethodGet, path, nil, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) WaitBoardEvents(ctx context.Context, projectID string, since, round, timeoutSec int) (*BoardWaitResponse, error) {
	if timeoutSec < 1 {
		timeoutSec = 45
	}
	if timeoutSec > 55 {
		timeoutSec = 55
	}
	q := url.Values{}
	q.Set("since", strconv.Itoa(since))
	q.Set("timeout_sec", strconv.Itoa(timeoutSec))
	if round > 0 {
		q.Set("round", strconv.Itoa(round))
	}
	path := boardBasePath(projectID) + "/wait?" + q.Encode()
	waitClient := c.httpClientWithMinTimeout(time.Duration(timeoutSec+15) * time.Second)
	var resp BoardWaitResponse
	if err := c.doJSONWithClient(ctx, waitClient, http.MethodGet, path, nil, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) WatchBoardEvents(ctx context.Context, projectID string, since, round int, onEvent func(SSEEvent) error) error {
	if c.BaseURL == "" {
		return fmt.Errorf("API base URL is empty; pass --api-url or set EXORIG_API_URL")
	}
	q := url.Values{}
	if since > 0 {
		q.Set("since", strconv.Itoa(since))
	}
	if round > 0 {
		q.Set("round", strconv.Itoa(round))
	}
	path := boardBasePath(projectID) + "/stream"
	if enc := q.Encode(); enc != "" {
		path += "?" + enc
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+path, nil)
	if err != nil {
		return fmt.Errorf("build board SSE request: %w", err)
	}
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("X-ExoRig-CLI-Version", version.Version)
	if c.AccessToken != "" {
		req.Header.Set("Authorization", "Bearer "+c.AccessToken)
	}
	if c.TenantID != "" {
		req.Header.Set("X-Tenant-Id", c.TenantID)
	}

	sseClient := &http.Client{Timeout: 0}
	if c.HTTPClient != nil && c.HTTPClient.Transport != nil {
		sseClient.Transport = c.HTTPClient.Transport
	}
	resp, err := sseClient.Do(req)
	if err != nil {
		return fmt.Errorf("GET %s failed: %w", path, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return &httpStatusError{
			Method:     http.MethodGet,
			Path:       path,
			StatusCode: resp.StatusCode,
			Body:       strings.TrimSpace(string(msg)),
		}
	}

	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 64*1024), 2*1024*1024)
	var evType, evID string
	var dataLines []string

	flush := func() error {
		if len(dataLines) == 0 {
			evType, evID = "", ""
			return nil
		}
		ev := SSEEvent{
			Event: evType,
			ID:    evID,
			Data:  json.RawMessage(strings.Join(dataLines, "\n")),
		}
		evType, evID, dataLines = "", "", nil
		if onEvent != nil {
			return onEvent(ev)
		}
		return nil
	}

	for scanner.Scan() {
		line := strings.TrimRight(scanner.Text(), "\r")
		if line == "" {
			if err := flush(); err != nil {
				return err
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		if strings.HasPrefix(line, "event:") {
			evType = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		} else if strings.HasPrefix(line, "id:") {
			evID = strings.TrimSpace(strings.TrimPrefix(line, "id:"))
		} else if strings.HasPrefix(line, "data:") {
			dataLines = append(dataLines, strings.TrimSpace(strings.TrimPrefix(line, "data:")))
		}
	}
	if err := flush(); err != nil {
		return err
	}
	if err := scanner.Err(); err != nil && !errors.Is(err, context.Canceled) {
		return err
	}
	return nil
}

func (c *Client) PostBoardEvent(ctx context.Context, projectID string, req BoardPostEventRequest) (*BoardPostEventResponse, error) {
	var resp BoardPostEventResponse
	if err := c.doJSON(ctx, http.MethodPost, boardBasePath(projectID)+"/events", req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) CreateBoardTask(ctx context.Context, projectID string, req BoardTaskCreateRequest) (*BoardTaskCreateResponse, error) {
	var resp BoardTaskCreateResponse
	if err := c.doJSON(ctx, http.MethodPost, boardBasePath(projectID)+"/tasks", req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) ClaimBoardTask(ctx context.Context, projectID, taskID string, req BoardTaskClaimRequest) (*BoardTaskClaimResponse, error) {
	var resp BoardTaskClaimResponse
	path := fmt.Sprintf("%s/tasks/%s/claim", boardBasePath(projectID), url.PathEscape(taskID))
	if err := c.doJSON(ctx, http.MethodPost, path, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) RenewBoardTask(ctx context.Context, projectID, taskID string, req BoardTaskRenewRequest) (*BoardTaskRenewResponse, error) {
	var resp BoardTaskRenewResponse
	path := fmt.Sprintf("%s/tasks/%s/renew", boardBasePath(projectID), url.PathEscape(taskID))
	if err := c.doJSON(ctx, http.MethodPost, path, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) ReleaseBoardTask(ctx context.Context, projectID, taskID string, req BoardTaskReleaseRequest) (*BoardTaskReleaseResponse, error) {
	var resp BoardTaskReleaseResponse
	path := fmt.Sprintf("%s/tasks/%s/release", boardBasePath(projectID), url.PathEscape(taskID))
	if err := c.doJSON(ctx, http.MethodPost, path, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) SubmitBoardTask(ctx context.Context, projectID, taskID string, req BoardTaskSubmitRequest) (*BoardTaskSubmitResponse, error) {
	var resp BoardTaskSubmitResponse
	path := fmt.Sprintf("%s/tasks/%s/submit", boardBasePath(projectID), url.PathEscape(taskID))
	if err := c.doJSON(ctx, http.MethodPost, path, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) ReviewBoardTask(ctx context.Context, projectID, taskID string, req BoardTaskReviewRequest) (*BoardTaskReviewResponse, error) {
	var resp BoardTaskReviewResponse
	path := fmt.Sprintf("%s/tasks/%s/review", boardBasePath(projectID), url.PathEscape(taskID))
	if err := c.doJSON(ctx, http.MethodPost, path, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) ManageBoardRound(ctx context.Context, projectID string, req BoardRoundRequest) (*BoardRoundResponse, error) {
	var resp BoardRoundResponse
	if err := c.doJSON(ctx, http.MethodPost, boardBasePath(projectID)+"/rounds", req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) AcquireBoardLocks(ctx context.Context, projectID string, req BoardLockAcquireRequest) (*BoardLockAcquireResponse, error) {
	var resp BoardLockAcquireResponse
	if err := c.doJSON(ctx, http.MethodPost, boardBasePath(projectID)+"/locks/acquire", req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) ReleaseBoardLocks(ctx context.Context, projectID string, req BoardLockReleaseRequest) (*BoardLockReleaseResponse, error) {
	var resp BoardLockReleaseResponse
	if err := c.doJSON(ctx, http.MethodPost, boardBasePath(projectID)+"/locks/release", req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) GetAccountOverview(ctx context.Context) (*AccountOverviewResponse, error) {
	var resp AccountOverviewResponse
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/account/overview", nil, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}
