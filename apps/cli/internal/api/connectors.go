package api

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/exorig/cli/internal/version"
)

type ConnectorTemplate struct {
	ID           string   `json:"id,omitempty"`
	Template     string   `json:"template,omitempty"`
	Name         string   `json:"name,omitempty"`
	Label        string   `json:"label,omitempty"`
	Description  string   `json:"description,omitempty"`
	DefaultHost  string   `json:"default_host"`
	AllowedHosts []string `json:"allowed_hosts"`
	AuthScheme   string   `json:"auth_scheme"`
	HeaderName   string   `json:"header_name,omitempty"`
	HeaderPrefix string   `json:"header_prefix,omitempty"`
	QueryParam   string   `json:"query_param,omitempty"`
}

type ConnectorRecord struct {
	Name           string   `json:"name"`
	Template       string   `json:"template"`
	Description    string   `json:"description,omitempty"`
	DefaultHost    string   `json:"default_host"`
	AllowedHosts   []string `json:"allowed_hosts"`
	AuthScheme     string   `json:"auth_scheme"`
	HeaderName     string   `json:"header_name,omitempty"`
	HeaderPrefix   string   `json:"header_prefix,omitempty"`
	QueryParam     string   `json:"query_param,omitempty"`
	Enabled        bool     `json:"enabled"`
	ProjectIDs     []string `json:"project_ids"`
	RateLimitRPM   int      `json:"rate_limit_rpm"`
	DailyCallLimit int      `json:"daily_call_limit"`
	CallsToday     int      `json:"calls_today"`
	CallsTodayDate string   `json:"calls_today_date,omitempty"`
	SecretHint     string   `json:"secret_hint,omitempty"`
	CreatedAt      string   `json:"created_at,omitempty"`
	UpdatedAt      string   `json:"updated_at,omitempty"`
	LastUsedAt     string   `json:"last_used_at,omitempty"`
}

type CreateConnectorRequest struct {
	Name           string   `json:"name"`
	Template       string   `json:"template"`
	Description    string   `json:"description,omitempty"`
	Secret         string   `json:"secret"`
	DefaultHost    string   `json:"default_host,omitempty"`
	AllowedHosts   []string `json:"allowed_hosts,omitempty"`
	AuthScheme     string   `json:"auth_scheme,omitempty"`
	HeaderName     string   `json:"header_name,omitempty"`
	HeaderPrefix   string   `json:"header_prefix,omitempty"`
	QueryParam     string   `json:"query_param,omitempty"`
	Enabled        *bool    `json:"enabled,omitempty"`
	ProjectIDs     []string `json:"project_ids,omitempty"`
	RateLimitRPM   int      `json:"rate_limit_rpm,omitempty"`
	DailyCallLimit int      `json:"daily_call_limit,omitempty"`
}

type UpdateConnectorRequest struct {
	Description    *string  `json:"description,omitempty"`
	Secret         string   `json:"secret,omitempty"`
	DefaultHost    string   `json:"default_host,omitempty"`
	AllowedHosts   []string `json:"allowed_hosts,omitempty"`
	AuthScheme     string   `json:"auth_scheme,omitempty"`
	HeaderName     string   `json:"header_name,omitempty"`
	HeaderPrefix   string   `json:"header_prefix,omitempty"`
	QueryParam     string   `json:"query_param,omitempty"`
	Enabled        *bool    `json:"enabled,omitempty"`
	ProjectIDs     []string `json:"project_ids,omitempty"`
	RateLimitRPM   *int     `json:"rate_limit_rpm,omitempty"`
	DailyCallLimit *int     `json:"daily_call_limit,omitempty"`
}

type ConnectorAuditEntry struct {
	Timestamp     string `json:"timestamp"`
	WorkerID      string `json:"worker_id,omitempty"`
	ProjectID     string `json:"project_id,omitempty"`
	ActorID       string `json:"actor_id,omitempty"`
	Method        string `json:"method"`
	Host          string `json:"host"`
	Path          string `json:"path"`
	Status        int    `json:"status"`
	LatencyMS     int64  `json:"latency_ms"`
	BlockedReason string `json:"blocked_reason,omitempty"`
}

type ToolDiscoveryEntry struct {
	Name           string   `json:"name"`
	Template       string   `json:"template"`
	Description    string   `json:"description,omitempty"`
	DefaultHost    string   `json:"default_host"`
	AllowedHosts   []string `json:"allowed_hosts"`
	RateLimitRPM   int      `json:"rate_limit_rpm"`
	DailyCallLimit int      `json:"daily_call_limit"`
	CallsToday     int      `json:"calls_today"`
	ProxyBaseURL   string   `json:"proxy_base_url,omitempty"`
}

type ToolProxyCallRequest struct {
	Connector  string
	Method     string
	Path       string
	TargetHost string
	Headers    map[string]string
	Body       []byte
}

type ToolProxyCallResponse struct {
	StatusCode  int
	ContentType string
	Headers     http.Header
	Body        []byte
}

func (c *Client) ListConnectorTemplates(ctx context.Context) ([]ConnectorTemplate, error) {
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/connectors/templates", nil, &raw); err != nil {
		return nil, err
	}
	var wrapped struct {
		Templates []ConnectorTemplate `json:"templates"`
	}
	if json.Unmarshal(raw, &wrapped) == nil && wrapped.Templates != nil {
		return wrapped.Templates, nil
	}
	var direct []ConnectorTemplate
	if err := json.Unmarshal(raw, &direct); err != nil {
		return nil, fmt.Errorf("decode connector templates: %w", err)
	}
	return direct, nil
}

func (c *Client) ListConnectors(ctx context.Context) ([]ConnectorRecord, error) {
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/connectors", nil, &raw); err != nil {
		return nil, err
	}
	var wrapped struct {
		Connectors []ConnectorRecord `json:"connectors"`
	}
	if json.Unmarshal(raw, &wrapped) == nil && wrapped.Connectors != nil {
		return wrapped.Connectors, nil
	}
	var direct []ConnectorRecord
	if err := json.Unmarshal(raw, &direct); err != nil {
		return nil, fmt.Errorf("decode connectors: %w", err)
	}
	return direct, nil
}

func (c *Client) CreateConnector(ctx context.Context, req CreateConnectorRequest) (*ConnectorRecord, error) {
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodPost, "/api/v1/connectors", req, &raw); err != nil {
		return nil, err
	}
	var wrapped struct {
		Connector *ConnectorRecord `json:"connector"`
	}
	if json.Unmarshal(raw, &wrapped) == nil && wrapped.Connector != nil {
		return wrapped.Connector, nil
	}
	var direct ConnectorRecord
	if err := json.Unmarshal(raw, &direct); err != nil {
		return nil, fmt.Errorf("decode created connector: %w", err)
	}
	return &direct, nil
}

func (c *Client) UpdateConnector(ctx context.Context, name string, req UpdateConnectorRequest) (*ConnectorRecord, error) {
	var raw json.RawMessage
	path := fmt.Sprintf("/api/v1/connectors/%s", url.PathEscape(name))
	if err := c.doJSON(ctx, http.MethodPatch, path, req, &raw); err != nil {
		return nil, err
	}
	var wrapped struct {
		Connector *ConnectorRecord `json:"connector"`
	}
	if json.Unmarshal(raw, &wrapped) == nil && wrapped.Connector != nil {
		return wrapped.Connector, nil
	}
	var direct ConnectorRecord
	if err := json.Unmarshal(raw, &direct); err != nil {
		return nil, fmt.Errorf("decode updated connector: %w", err)
	}
	return &direct, nil
}

func (c *Client) DeleteConnector(ctx context.Context, name string) error {
	path := fmt.Sprintf("/api/v1/connectors/%s", url.PathEscape(name))
	return c.doJSON(ctx, http.MethodDelete, path, nil, nil)
}

func (c *Client) GetConnectorAudit(ctx context.Context, name string, limit int) ([]ConnectorAuditEntry, error) {
	path := fmt.Sprintf("/api/v1/connectors/%s/audit", url.PathEscape(name))
	if limit > 0 {
		path += "?limit=" + strconv.Itoa(limit)
	}
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodGet, path, nil, &raw); err != nil {
		return nil, err
	}
	var wrapped struct {
		Entries []ConnectorAuditEntry `json:"entries"`
		Audit   []ConnectorAuditEntry `json:"audit"`
	}
	if json.Unmarshal(raw, &wrapped) == nil {
		if wrapped.Entries != nil {
			return wrapped.Entries, nil
		}
		if wrapped.Audit != nil {
			return wrapped.Audit, nil
		}
	}
	var direct []ConnectorAuditEntry
	if err := json.Unmarshal(raw, &direct); err != nil {
		return nil, fmt.Errorf("decode connector audit: %w", err)
	}
	return direct, nil
}

func (c *Client) ListTools(ctx context.Context) ([]ToolDiscoveryEntry, error) {
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/tools", nil, &raw); err != nil {
		return nil, err
	}
	var wrapped struct {
		Tools []ToolDiscoveryEntry `json:"tools"`
	}
	if json.Unmarshal(raw, &wrapped) == nil && wrapped.Tools != nil {
		return wrapped.Tools, nil
	}
	var direct []ToolDiscoveryEntry
	if err := json.Unmarshal(raw, &direct); err != nil {
		return nil, fmt.Errorf("decode tools: %w", err)
	}
	return direct, nil
}

func (c *Client) CallToolProxy(ctx context.Context, req ToolProxyCallRequest) (*ToolProxyCallResponse, error) {
	if c.BaseURL == "" {
		return nil, fmt.Errorf("API base URL is empty; pass --api-url or set EXORIG_API_URL")
	}
	method := strings.ToUpper(strings.TrimSpace(req.Method))
	if method == "" {
		method = http.MethodGet
	}
	relPath := strings.TrimSpace(req.Path)
	if relPath == "" {
		relPath = "/"
	}
	if !strings.HasPrefix(relPath, "/") && !strings.HasPrefix(relPath, "?") {
		relPath = "/" + relPath
	}
	fullURL := fmt.Sprintf("%s/api/v1/tool-proxy/%s%s", c.BaseURL, url.PathEscape(req.Connector), relPath)

	var bodyReader io.Reader
	if len(req.Body) > 0 {
		bodyReader = bytes.NewReader(req.Body)
	}
	httpReq, err := http.NewRequestWithContext(ctx, method, fullURL, bodyReader)
	if err != nil {
		return nil, fmt.Errorf("build tool proxy request: %w", err)
	}
	httpReq.Header.Set("X-ExoRig-CLI-Version", version.Version)
	if c.AccessToken != "" {
		httpReq.Header.Set("Authorization", "Bearer "+c.AccessToken)
	}
	if c.TenantID != "" {
		httpReq.Header.Set("X-Tenant-Id", c.TenantID)
	}
	if host := strings.TrimSpace(req.TargetHost); host != "" {
		httpReq.Header.Set("X-Exorig-Target-Host", host)
	}

	hasContentType := false
	for k, v := range req.Headers {
		key := strings.TrimSpace(k)
		if key == "" {
			continue
		}
		lower := strings.ToLower(key)
		// Never allow callers to override auth/host/exorig control headers via custom headers
		if lower == "authorization" || lower == "host" || strings.HasPrefix(lower, "x-exorig-") {
			continue
		}
		if lower == "content-type" {
			hasContentType = true
		}
		httpReq.Header.Set(key, v)
	}
	if len(req.Body) > 0 && !hasContentType {
		trimmed := bytes.TrimSpace(req.Body)
		if len(trimmed) > 0 && (trimmed[0] == '{' || trimmed[0] == '[') {
			httpReq.Header.Set("Content-Type", "application/json")
		}
	}

	httpClient := c.httpClientWithMinTimeout(120 * time.Second)
	resp, err := httpClient.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("%s %s failed: %w", method, fullURL, err)
	}
	defer resp.Body.Close()

	// Cap response read at 64 MiB for safety (supports large generated images/audio/binary outputs)
	respBody, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024*1024))
	if err != nil {
		return nil, fmt.Errorf("read tool proxy response: %w", err)
	}

	return &ToolProxyCallResponse{
		StatusCode:  resp.StatusCode,
		ContentType: resp.Header.Get("Content-Type"),
		Headers:     resp.Header.Clone(),
		Body:        respBody,
	}, nil
}
