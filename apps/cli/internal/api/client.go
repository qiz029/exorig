package api

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Client communicates with the ExoRig Multi-Tenant Control Plane API.
type Client struct {
	BaseURL     string
	AccessToken string
	TenantID    string
	HTTPClient  *http.Client
}

// NewClient constructs an authenticated tenant-scoped Control Plane client.
func NewClient(baseURL, accessToken, tenantID string) *Client {
	return &Client{
		BaseURL:     strings.TrimRight(baseURL, "/"),
		AccessToken: accessToken,
		TenantID:    tenantID,
		HTTPClient:  &http.Client{Timeout: 30 * time.Second},
	}
}

type BudgetSummary struct {
	TenantID              string  `json:"tenant_id"`
	BillingPeriod         string  `json:"billing_period"`
	BudgetUSDMonthly      float64 `json:"budget_usd_monthly"`
	SpentUSD              float64 `json:"spent_usd"`
	RunningMachines       int     `json:"running_machines"`
	MaxConcurrentMachines int     `json:"max_concurrent_machines"`
	HardStopTriggered     bool    `json:"hard_stop_triggered"`
}

type MachineSpec struct {
	OS             string `json:"os"`
	Compute        string `json:"compute"`
	Display        string `json:"display"`
	ScratchNVMe    bool   `json:"scratch_nvme"`
	Pricing        string `json:"pricing"`
	ImageID        string `json:"image_id,omitempty"`
	TTLIdleMinutes int    `json:"ttl_idle_minutes"`
	TTLMaxMinutes  int    `json:"ttl_max_minutes"`
}

type Worker struct {
	WorkerID     string      `json:"worker_id"`
	Name         string      `json:"name"`
	TenantID     string      `json:"tenant_id"`
	Agent        string      `json:"agent"`
	State        string      `json:"state"`
	MachineID    string      `json:"machine_id,omitempty"`
	InstanceType string      `json:"instance_type,omitempty"`
	Spec         MachineSpec `json:"spec"`
	SnapshotSeq  int         `json:"snapshot_seq"`
	GPUPaused    bool        `json:"gpu_paused"`
}

type StatusResponse struct {
	TenantID string        `json:"tenant_id"`
	Budget   BudgetSummary `json:"budget"`
	Workers  []Worker      `json:"workers"`
}

type SpawnWorkerRequest struct {
	Name           string `json:"name,omitempty"`
	Agent          string `json:"agent"`
	OS             string `json:"os"`
	Compute        string `json:"compute"`
	Display        string `json:"display"`
	Pricing        string `json:"pricing"`
	ImageID        string `json:"image_id,omitempty"`
	ScratchNVMe    bool   `json:"scratch_nvme"`
	TTLIdleMinutes int    `json:"ttl_idle_minutes"`
	TTLMaxMinutes  int    `json:"ttl_max_minutes"`
}

type ResumeWorkerRequest struct {
	Agent string `json:"agent,omitempty"`
}

type DCVStreamTicket struct {
	WorkerID       string `json:"worker_id"`
	MachineID      string `json:"machine_id"`
	DCVURL         string `json:"dcv_url"`
	ExpiresAt      string `json:"expires_at"`
	MaxBitrateKbps int    `json:"max_bitrate_kbps"`
}

type Checkpoint struct {
	CheckpointID string `json:"checkpoint_id"`
	LoreRevision string `json:"lore_revision"`
	Branch       string `json:"branch"`
	TaskID       string `json:"task_id"`
	WorkerID     string `json:"worker_id"`
	Agent        string `json:"agent"`
	Intent       string `json:"intent"`
	Summary      string `json:"summary"`
	TestStatus   string `json:"test_status"`
	CreatedAt    string `json:"created_at"`
}

type ExportCheckpointRequest struct {
	LargeFilePolicy string `json:"large_file_policy"`
	TargetGitURL    string `json:"target_git_url,omitempty"`
}

type ExportCheckpointResult struct {
	CheckpointID    string `json:"checkpoint_id"`
	Branch          string `json:"branch"`
	PRURL           string `json:"pr_url"`
	LargeFilePolicy string `json:"large_file_policy"`
}

func (c *Client) doJSON(ctx context.Context, method, path string, body any, out any) error {
	if c.BaseURL == "" {
		return fmt.Errorf("API base URL is empty; pass --api-url or set EXORIG_API_URL")
	}
	var reader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("encode request body: %w", err)
		}
		reader = bytes.NewReader(encoded)
	}

	req, err := http.NewRequestWithContext(ctx, method, c.BaseURL+path, reader)
	if err != nil {
		return fmt.Errorf("build HTTP request: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.AccessToken != "" {
		req.Header.Set("Authorization", "Bearer "+c.AccessToken)
	}
	if c.TenantID != "" {
		req.Header.Set("X-Tenant-Id", c.TenantID)
	}

	httpClient := c.HTTPClient
	if httpClient == nil {
		httpClient = http.DefaultClient
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("%s %s failed: %w", method, path, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return fmt.Errorf("%s %s returned %d: %s", method, path, resp.StatusCode, strings.TrimSpace(string(msg)))
	}

	if out != nil {
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			return fmt.Errorf("decode response from %s: %w", path, err)
		}
	}
	return nil
}

func (c *Client) GetStatus(ctx context.Context) (*StatusResponse, error) {
	var resp StatusResponse
	if err := c.doJSON(ctx, http.MethodGet, "/v1/status", nil, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) SpawnWorker(ctx context.Context, req SpawnWorkerRequest) (*Worker, error) {
	var worker Worker
	if err := c.doJSON(ctx, http.MethodPost, "/v1/workers", req, &worker); err != nil {
		return nil, err
	}
	return &worker, nil
}

func (c *Client) ListWorkers(ctx context.Context) ([]Worker, error) {
	var workers []Worker
	if err := c.doJSON(ctx, http.MethodGet, "/v1/workers", nil, &workers); err != nil {
		return nil, err
	}
	return workers, nil
}

func (c *Client) StopWorker(ctx context.Context, workerID string) (*Worker, error) {
	var worker Worker
	path := fmt.Sprintf("/v1/workers/%s/stop", url.PathEscape(workerID))
	if err := c.doJSON(ctx, http.MethodPost, path, nil, &worker); err != nil {
		return nil, err
	}
	return &worker, nil
}

func (c *Client) ResumeWorker(ctx context.Context, workerID, agent string) (*Worker, error) {
	var worker Worker
	path := fmt.Sprintf("/v1/workers/%s/resume", url.PathEscape(workerID))
	if err := c.doJSON(ctx, http.MethodPost, path, ResumeWorkerRequest{Agent: agent}, &worker); err != nil {
		return nil, err
	}
	return &worker, nil
}

func (c *Client) GetDCVTicket(ctx context.Context, workerID string, ttlMinutes int) (*DCVStreamTicket, error) {
	var ticket DCVStreamTicket
	path := fmt.Sprintf("/v1/workers/%s/dcv?ttl_minutes=%d", url.PathEscape(workerID), ttlMinutes)
	if err := c.doJSON(ctx, http.MethodPost, path, nil, &ticket); err != nil {
		return nil, err
	}
	return &ticket, nil
}

func (c *Client) ListCheckpoints(ctx context.Context) ([]Checkpoint, error) {
	var checkpoints []Checkpoint
	if err := c.doJSON(ctx, http.MethodGet, "/v1/checkpoints", nil, &checkpoints); err != nil {
		return nil, err
	}
	return checkpoints, nil
}

func (c *Client) ExportCheckpoint(ctx context.Context, checkpointID string, req ExportCheckpointRequest) (*ExportCheckpointResult, error) {
	var result ExportCheckpointResult
	path := fmt.Sprintf("/v1/checkpoints/%s/export", url.PathEscape(checkpointID))
	if err := c.doJSON(ctx, http.MethodPost, path, req, &result); err != nil {
		return nil, err
	}
	return &result, nil
}
