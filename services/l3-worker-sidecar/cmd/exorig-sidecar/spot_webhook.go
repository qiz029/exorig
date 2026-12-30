package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/exorig/l3-worker-sidecar/internal/spot"
)

const (
	spotWebhookAttemptTimeout = 25 * time.Second
	spotWebhookMaxAttempts    = 2
	spotWebhookRetryBackoff   = 1 * time.Second
)

type spotInterruptionWebhookPayload struct {
	Action     string `json:"action"`
	NoticeTime string `json:"notice_time"`
}

// notifyHubSpotInterruption notifies the ExoRig Hub of an EC2 Spot 2-minute interruption notice
// so the Hub can orchestrate an emergency pre-eviction snapshot and replacement.
// Retries once (up to 2 total attempts) with a 1s backoff on network errors or HTTP 5xx responses.
func notifyHubSpotInterruption(
	ctx context.Context,
	hubURL, workerID, boardToken string,
	notice spot.InterruptionNotice,
	client *http.Client,
) error {
	hubURL = strings.TrimSpace(hubURL)
	workerID = strings.TrimSpace(workerID)
	boardToken = strings.TrimSpace(boardToken)
	if hubURL == "" || workerID == "" || boardToken == "" {
		return fmt.Errorf("spot interruption webhook requires non-empty hubURL, workerID, and boardToken")
	}

	endpoint := fmt.Sprintf(
		"%s/api/v1/workers/%s/spot-interruption",
		strings.TrimRight(hubURL, "/"),
		url.PathEscape(workerID),
	)

	payloadBytes, err := json.Marshal(spotInterruptionWebhookPayload{
		Action:     notice.Action,
		NoticeTime: notice.Time,
	})
	if err != nil {
		return fmt.Errorf("marshal spot interruption payload: %w", err)
	}

	httpClient := client
	if httpClient == nil {
		httpClient = &http.Client{Timeout: spotWebhookAttemptTimeout}
	}

	var lastErr error
	for attempt := 1; attempt <= spotWebhookMaxAttempts; attempt++ {
		attemptCtx, cancel := context.WithTimeout(ctx, spotWebhookAttemptTimeout)
		req, err := http.NewRequestWithContext(attemptCtx, http.MethodPost, endpoint, bytes.NewReader(payloadBytes))
		if err != nil {
			cancel()
			return fmt.Errorf("build spot interruption webhook request: %w", err)
		}
		req.Header.Set("Authorization", "Bearer "+boardToken)
		req.Header.Set("Content-Type", "application/json")

		resp, err := httpClient.Do(req)
		if err != nil {
			cancel()
			lastErr = fmt.Errorf("spot interruption webhook attempt %d failed: %w", attempt, err)
			if ctx.Err() != nil {
				return lastErr
			}
		} else {
			bodySnippet, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			cancel()

			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				return nil
			}
			lastErr = fmt.Errorf(
				"spot interruption webhook attempt %d returned HTTP %d: %s",
				attempt,
				resp.StatusCode,
				strings.TrimSpace(string(bodySnippet)),
			)
			// Only retry on HTTP 5xx server errors.
			if resp.StatusCode < 500 {
				return lastErr
			}
		}

		if attempt < spotWebhookMaxAttempts {
			timer := time.NewTimer(spotWebhookRetryBackoff)
			select {
			case <-ctx.Done():
				timer.Stop()
				return fmt.Errorf("spot interruption webhook cancelled before retry: %w", ctx.Err())
			case <-timer.C:
			}
		}
	}

	return lastErr
}

// handleSpotInterruption notifies Hub first when Hub credentials are available,
// falling back to local executeEmergencySnapshot if Hub env vars are absent or the webhook fails.
func handleSpotInterruption(
	ctx context.Context,
	sidecar *sidecarServer,
	cfg serveConfig,
	notice spot.InterruptionNotice,
	client *http.Client,
) {
	var hubURL, boardToken, workerID string
	if sidecar != nil && sidecar.credState != nil {
		hubURL = strings.TrimSpace(sidecar.credState.GetEnv("EXORIG_HUB_URL"))
		boardToken = strings.TrimSpace(sidecar.credState.GetEnv("EXORIG_BOARD_TOKEN"))
		workerID = strings.TrimSpace(sidecar.credState.GetEnv("EXORIG_WORKER_ID"))
	}
	if hubURL == "" {
		hubURL = strings.TrimSpace(os.Getenv("EXORIG_HUB_URL"))
	}
	if hubURL == "" && sidecar != nil && sidecar.credState != nil {
		hubURL = strings.TrimSpace(sidecar.credState.GetEnv("EXORIG_BOARD_API_URL"))
	}
	if hubURL == "" {
		hubURL = strings.TrimSpace(os.Getenv("EXORIG_BOARD_API_URL"))
	}
	if boardToken == "" {
		boardToken = strings.TrimSpace(os.Getenv("EXORIG_BOARD_TOKEN"))
	}
	if workerID == "" {
		workerID = strings.TrimSpace(cfg.WorkerID)
	}
	if workerID == "" {
		workerID = strings.TrimSpace(os.Getenv("EXORIG_WORKER_ID"))
	}

	if hubURL != "" && boardToken != "" && workerID != "" {
		if err := notifyHubSpotInterruption(ctx, hubURL, workerID, boardToken, notice, client); err == nil {
			log.Printf("Hub acknowledged Spot interruption emergency pre-eviction save: worker=%s action=%s time=%s", workerID, notice.Action, notice.Time)
			return
		} else {
			log.Printf("Hub Spot interruption webhook failed (falling back to local emergency snapshot): worker=%s err=%v", workerID, err)
		}
	}

	if err := executeEmergencySnapshot(ctx, emergencySnapshotOpts{
		Reason:           "spot-interruption",
		TenantID:         cfg.TenantID,
		WorkerID:         workerID,
		Profile:          cfg.Profile,
		StateDir:         cfg.StateDir,
		Bucket:           cfg.SnapshotBucket,
		LocalDir:         cfg.SnapshotLocalDir,
		AWSRegion:        cfg.AWSRegion,
		PendingActionTag: fmt.Sprintf("spot_%s", notice.Action),
	}); err != nil {
		log.Printf("emergency snapshot warning: %v", err)
	}
}
