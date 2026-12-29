package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
)

type CheckpointPolicy struct {
	MinIntervalHours    float64 `json:"min_interval_hours"`
	TargetIntervalHours float64 `json:"target_interval_hours"`
	UpdatedAt           string  `json:"updated_at,omitempty"`
}

type CheckpointArtifactInput struct {
	Key         string `json:"key"`
	Filename    string `json:"filename,omitempty"`
	ContentType string `json:"content_type,omitempty"`
	SizeBytes   int64  `json:"size_bytes,omitempty"`
	WorkerID    string `json:"worker_id,omitempty"`
	Caption     string `json:"caption,omitempty"`
}

type CheckpointArtifact struct {
	ArtifactID  string `json:"artifact_id,omitempty"`
	Key         string `json:"key"`
	Filename    string `json:"filename,omitempty"`
	ContentType string `json:"content_type,omitempty"`
	SizeBytes   int64  `json:"size_bytes,omitempty"`
	WorkerID    string `json:"worker_id,omitempty"`
	Caption     string `json:"caption,omitempty"`
	PreviewURL  string `json:"preview_url,omitempty"`
	Kind        string `json:"kind,omitempty"`
	CreatedAt   string `json:"created_at,omitempty"`
}

type ProjectCheckpoint struct {
	CheckpointID   string               `json:"checkpoint_id"`
	ProjectID      string               `json:"project_id,omitempty"`
	TenantID       string               `json:"tenant_id,omitempty"`
	Number         int                  `json:"number,omitempty"`
	Title          string               `json:"title"`
	ExplanationMD  string               `json:"explanation_md,omitempty"`
	Artifacts      []CheckpointArtifact `json:"artifacts,omitempty"`
	RoundID        string               `json:"round_id,omitempty"`
	Branch         string               `json:"branch,omitempty"`
	CommitSHAs     []string             `json:"commit_shas,omitempty"`
	TaskIDs        []string             `json:"task_ids,omitempty"`
	SpendUSD       *float64             `json:"spend_usd,omitempty"`
	CreatedBy      string               `json:"created_by,omitempty"`
	AuthorRole     string               `json:"author_role,omitempty"`
	PromotedPostID string               `json:"promoted_post_id,omitempty"`
	ShowcasePostID string               `json:"showcase_post_id,omitempty"`
	PromotedAt     string               `json:"promoted_at,omitempty"`
	CreatedAt      string               `json:"created_at,omitempty"`
	UpdatedAt      string               `json:"updated_at,omitempty"`
}

type ListProjectCheckpointsResponse struct {
	ProjectID      string              `json:"project_id"`
	Checkpoints    []ProjectCheckpoint `json:"checkpoints"`
	Policy         CheckpointPolicy    `json:"policy"`
	HoursSinceLast *float64            `json:"hours_since_last"`
	NextAllowedAt  string              `json:"next_allowed_at,omitempty"`
	MilestoneDue   bool                `json:"milestone_due"`
}

type CreateProjectCheckpointRequest struct {
	Title         string                    `json:"title"`
	ExplanationMD string                    `json:"explanation_md"`
	Artifacts     []CheckpointArtifactInput `json:"artifacts,omitempty"`
	RoundID       string                    `json:"round_id,omitempty"`
	Branch        string                    `json:"branch,omitempty"`
	CommitSHAs    []string                  `json:"commit_shas,omitempty"`
	TaskIDs       []string                  `json:"task_ids,omitempty"`
	SpendUSD      *float64                  `json:"spend_usd,omitempty"`
	Force         bool                      `json:"force,omitempty"`
}

type CreateProjectCheckpointResponse struct {
	Checkpoint ProjectCheckpoint `json:"checkpoint"`
	Policy     CheckpointPolicy  `json:"policy"`
}

type PresignCheckpointArtifactRequest struct {
	Filename    string `json:"filename"`
	ContentType string `json:"content_type,omitempty"`
}

type PresignCheckpointArtifactResponse struct {
	Key              string `json:"key"`
	Filename         string `json:"filename"`
	ContentType      string `json:"content_type"`
	UploadURL        string `json:"upload_url"`
	ExpiresInSeconds int    `json:"expires_in_seconds"`
}

type AttachCheckpointArtifactsRequest struct {
	Artifacts []CheckpointArtifactInput `json:"artifacts"`
}

type AttachCheckpointArtifactsResponse struct {
	Checkpoint ProjectCheckpoint `json:"checkpoint"`
}

type UpdateCheckpointPolicyRequest struct {
	MinIntervalHours    *float64 `json:"min_interval_hours,omitempty"`
	TargetIntervalHours *float64 `json:"target_interval_hours,omitempty"`
}

type UpdateCheckpointPolicyResponse struct {
	Policy CheckpointPolicy `json:"policy"`
}

type PromoteCheckpointToShowcaseResponse struct {
	Checkpoint       ProjectCheckpoint `json:"checkpoint"`
	Post             *ShowcasePost     `json:"post,omitempty"`
	StagedMediaCount int               `json:"staged_media_count"`
}

// MilestoneTooSoonError is returned when POST /api/v1/projects/:projectId/checkpoints
// responds with HTTP 409 {"error":"milestone_too_soon", ...}.
type MilestoneTooSoonError struct {
	ErrorCode        string  `json:"error"`
	Message          string  `json:"message"`
	MinIntervalHours float64 `json:"min_interval_hours"`
	RemainingHours   float64 `json:"remaining_hours"`
	NextAllowedAt    string  `json:"next_allowed_at,omitempty"`
}

func (e *MilestoneTooSoonError) Error() string {
	msg := strings.TrimSpace(e.Message)
	if msg == "" {
		msg = fmt.Sprintf("minimum milestone interval (%.1fh) has not elapsed", e.MinIntervalHours)
	}
	var details []string
	if e.RemainingHours > 0 {
		details = append(details, fmt.Sprintf("remaining=%.2fh", e.RemainingHours))
	}
	if e.NextAllowedAt != "" {
		details = append(details, "next_allowed_at="+e.NextAllowedAt)
	}
	if len(details) > 0 {
		return fmt.Sprintf("milestone_too_soon: %s (%s; pass --force / force=true to override)", msg, strings.Join(details, ", "))
	}
	return fmt.Sprintf("milestone_too_soon: %s (pass --force / force=true to override)", msg)
}

// IsMilestoneTooSoon extracts a structured MilestoneTooSoonError if err represents
// a 409 cadence guard rejection.
func IsMilestoneTooSoon(err error) (*MilestoneTooSoonError, bool) {
	var target *MilestoneTooSoonError
	if errors.As(err, &target) && target != nil {
		return target, true
	}
	return nil, false
}

func checkpointsBasePath(projectID string) string {
	return fmt.Sprintf("/api/v1/projects/%s/checkpoints", url.PathEscape(projectID))
}

func (c *Client) ListProjectCheckpoints(ctx context.Context, projectID string) (*ListProjectCheckpointsResponse, error) {
	var resp ListProjectCheckpointsResponse
	if err := c.doJSON(ctx, http.MethodGet, checkpointsBasePath(projectID), nil, &resp); err != nil {
		return nil, err
	}
	if resp.ProjectID == "" {
		resp.ProjectID = projectID
	}
	return &resp, nil
}

func (c *Client) CreateProjectCheckpoint(ctx context.Context, projectID string, req CreateProjectCheckpointRequest) (*CreateProjectCheckpointResponse, error) {
	var resp CreateProjectCheckpointResponse
	err := c.doJSON(ctx, http.MethodPost, checkpointsBasePath(projectID), req, &resp)
	if err != nil {
		var se *httpStatusError
		if errors.As(err, &se) && se.StatusCode == http.StatusConflict {
			var tooSoon MilestoneTooSoonError
			if jerr := json.Unmarshal([]byte(se.Body), &tooSoon); jerr == nil && tooSoon.ErrorCode == "milestone_too_soon" {
				return nil, &tooSoon
			}
		}
		return nil, err
	}
	return &resp, nil
}

func (c *Client) PresignCheckpointArtifact(ctx context.Context, projectID string, req PresignCheckpointArtifactRequest) (*PresignCheckpointArtifactResponse, error) {
	var resp PresignCheckpointArtifactResponse
	if err := c.doJSON(ctx, http.MethodPost, checkpointsBasePath(projectID)+"/presign", req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) AttachCheckpointArtifacts(ctx context.Context, projectID, checkpointID string, req AttachCheckpointArtifactsRequest) (*AttachCheckpointArtifactsResponse, error) {
	var resp AttachCheckpointArtifactsResponse
	path := fmt.Sprintf("%s/%s/artifacts", checkpointsBasePath(projectID), url.PathEscape(checkpointID))
	if err := c.doJSON(ctx, http.MethodPost, path, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) UpdateCheckpointPolicy(ctx context.Context, projectID string, req UpdateCheckpointPolicyRequest) (*UpdateCheckpointPolicyResponse, error) {
	var resp UpdateCheckpointPolicyResponse
	if err := c.doJSON(ctx, http.MethodPatch, checkpointsBasePath(projectID)+"/policy", req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) PromoteCheckpointToShowcase(ctx context.Context, projectID, checkpointID string) (*PromoteCheckpointToShowcaseResponse, error) {
	var resp PromoteCheckpointToShowcaseResponse
	path := fmt.Sprintf("%s/%s/promote-showcase", checkpointsBasePath(projectID), url.PathEscape(checkpointID))
	if err := c.doJSON(ctx, http.MethodPost, path, map[string]any{}, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}
