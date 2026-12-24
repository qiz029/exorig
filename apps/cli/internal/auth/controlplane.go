package auth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// ControlPlaneAuthConfig holds public OIDC/WorkOS login settings advertised by
// GET <apiBaseURL>/api/v1/auth/config so `exorig login` works with zero env vars.
type ControlPlaneAuthConfig struct {
	AuthProvider string `json:"auth_provider"`
	Authority    string `json:"authority"`
	ClientID     string `json:"client_id"`
	WebURL       string `json:"web_url"`
}

// DiscoverControlPlaneAuthConfig fetches public OIDC configuration from the ExoRig Control Plane.
func DiscoverControlPlaneAuthConfig(ctx context.Context, httpClient *http.Client, apiBaseURL string) (*ControlPlaneAuthConfig, error) {
	base := strings.TrimRight(strings.TrimSpace(apiBaseURL), "/")
	if base == "" {
		return nil, errors.New("API base URL is empty")
	}
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 10 * time.Second}
	}

	endpoint := base + "/api/v1/auth/config"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, fmt.Errorf("build auth config request: %w", err)
	}
	req.Header.Set("Accept", "application/json")

	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("request %s: %w", endpoint, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("GET %s returned HTTP %d: %s", endpoint, resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var cfg ControlPlaneAuthConfig
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&cfg); err != nil {
		return nil, fmt.Errorf("decode %s: %w", endpoint, err)
	}
	cfg.AuthProvider = strings.ToLower(strings.TrimSpace(cfg.AuthProvider))
	cfg.Authority = strings.TrimSpace(cfg.Authority)
	cfg.ClientID = strings.TrimSpace(cfg.ClientID)
	cfg.WebURL = strings.TrimSpace(cfg.WebURL)

	if cfg.Authority == "" || cfg.ClientID == "" {
		return nil, fmt.Errorf("GET %s returned incomplete auth config (authority=%q, client_id=%q)", endpoint, cfg.Authority, cfg.ClientID)
	}
	return &cfg, nil
}
