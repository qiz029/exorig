package spot

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	DefaultIMDSBaseURL  = "http://169.254.169.254"
	imdsTokenPath       = "/latest/api/token"
	spotActionPath      = "/latest/meta-data/spot/instance-action"
	tokenTTLHeader      = "X-aws-ec2-metadata-token-ttl-seconds"
	tokenAuthHeader     = "X-aws-ec2-metadata-token"
	defaultTokenTTLSecs = "21600"
)

// InterruptionNotice represents the EC2 IMDSv2 Spot 2-minute interruption payload.
type InterruptionNotice struct {
	Action string `json:"action"`
	Time   string `json:"time"`
}

// Config configures the EC2 IMDSv2 Spot interruption poller.
type Config struct {
	// IMDSBaseURL defaults to http://169.254.169.254.
	IMDSBaseURL string
	// PollInterval defaults to 5 seconds (AWS recommended Spot polling cadence).
	PollInterval time.Duration
	// HTTPClient defaults to a client with a 2-second timeout.
	HTTPClient *http.Client
	// OnInterruption is invoked immediately upon receiving a 2-minute Spot notice.
	// It should trigger an emergency dual-track snapshot and graceful shutdown.
	OnInterruption func(ctx context.Context, notice InterruptionNotice) error
}

// Poller polls EC2 IMDSv2 for Spot Instance 2-minute interruption notices.
type Poller struct {
	cfg     Config
	tokenMu sync.Mutex
	token   string
}

// NewPoller constructs a Spot IMDSv2 interruption poller.
func NewPoller(cfg Config) *Poller {
	if cfg.IMDSBaseURL == "" {
		cfg.IMDSBaseURL = DefaultIMDSBaseURL
	}
	cfg.IMDSBaseURL = strings.TrimRight(cfg.IMDSBaseURL, "/")
	if cfg.PollInterval <= 0 {
		cfg.PollInterval = 5 * time.Second
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: 2 * time.Second}
	}
	return &Poller{cfg: cfg}
}

// AcquireToken fetches a fresh IMDSv2 session token via PUT /latest/api/token.
func (p *Poller) AcquireToken(ctx context.Context) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, p.cfg.IMDSBaseURL+imdsTokenPath, nil)
	if err != nil {
		return "", fmt.Errorf("spot imdsv2 build token request: %w", err)
	}
	req.Header.Set(tokenTTLHeader, defaultTokenTTLSecs)

	resp, err := p.cfg.HTTPClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("spot imdsv2 token request: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("spot imdsv2 token status %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if err != nil {
		return "", fmt.Errorf("spot imdsv2 read token: %w", err)
	}
	token := strings.TrimSpace(string(raw))
	if token == "" {
		return "", fmt.Errorf("spot imdsv2 returned empty token")
	}

	p.tokenMu.Lock()
	p.token = token
	p.tokenMu.Unlock()
	return token, nil
}

// CheckOnce performs one IMDSv2 poll for a Spot interruption notice.
// Returns (notice, true, nil) when a termination/stop notice is active,
// or (zero, false, nil) on HTTP 404 (no interruption scheduled).
func (p *Poller) CheckOnce(ctx context.Context) (InterruptionNotice, bool, error) {
	token, err := p.getOrAcquireToken(ctx)
	if err != nil {
		return InterruptionNotice{}, false, err
	}

	notice, active, statusCode, err := p.querySpotAction(ctx, token)
	if err == nil && statusCode == http.StatusUnauthorized {
		// Token expired; refresh once and retry immediately.
		token, err = p.AcquireToken(ctx)
		if err != nil {
			return InterruptionNotice{}, false, err
		}
		notice, active, statusCode, err = p.querySpotAction(ctx, token)
	}
	if err != nil {
		return InterruptionNotice{}, false, err
	}
	if statusCode == http.StatusNotFound {
		return InterruptionNotice{}, false, nil
	}
	if statusCode != http.StatusOK {
		return InterruptionNotice{}, false, fmt.Errorf("spot imdsv2 unexpected status %d", statusCode)
	}
	return notice, active, nil
}

// Run polls continuously until either ctx is cancelled or a Spot interruption
// notice triggers OnInterruption.
func (p *Poller) Run(ctx context.Context) error {
	ticker := time.NewTicker(p.cfg.PollInterval)
	defer ticker.Stop()

	for {
		notice, active, err := p.CheckOnce(ctx)
		if err == nil && active {
			if p.cfg.OnInterruption != nil {
				return p.cfg.OnInterruption(ctx, notice)
			}
			return nil
		}

		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

func (p *Poller) getOrAcquireToken(ctx context.Context) (string, error) {
	p.tokenMu.Lock()
	tok := p.token
	p.tokenMu.Unlock()
	if tok != "" {
		return tok, nil
	}
	return p.AcquireToken(ctx)
}

func (p *Poller) querySpotAction(ctx context.Context, token string) (InterruptionNotice, bool, int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.cfg.IMDSBaseURL+spotActionPath, nil)
	if err != nil {
		return InterruptionNotice{}, false, 0, err
	}
	req.Header.Set(tokenAuthHeader, token)

	resp, err := p.cfg.HTTPClient.Do(req)
	if err != nil {
		return InterruptionNotice{}, false, 0, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusUnauthorized {
		_, _ = io.Copy(io.Discard, resp.Body)
		return InterruptionNotice{}, false, resp.StatusCode, nil
	}
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, resp.Body)
		return InterruptionNotice{}, false, resp.StatusCode, nil
	}

	var notice InterruptionNotice
	if err := json.NewDecoder(resp.Body).Decode(&notice); err != nil {
		return InterruptionNotice{}, false, resp.StatusCode, fmt.Errorf("decode spot notice: %w", err)
	}
	return notice, true, http.StatusOK, nil
}
