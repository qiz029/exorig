package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
)

// RemoteMcpServer represents a tenant-registered external remote MCP server proxied via ExoRig Hub.
type RemoteMcpServer struct {
	Name           string   `json:"name"`
	EndpointURL    string   `json:"endpoint_url"`
	Transport      string   `json:"transport,omitempty"`
	Description    string   `json:"description,omitempty"`
	AuthScheme     string   `json:"auth_scheme,omitempty"`
	HeaderName     string   `json:"header_name,omitempty"`
	HeaderPrefix   string   `json:"header_prefix,omitempty"`
	QueryParam     string   `json:"query_param,omitempty"`
	HasSecret      bool     `json:"has_secret"`
	SecretHint     string   `json:"secret_hint,omitempty"`
	Enabled        bool     `json:"enabled"`
	ProjectIDs     []string `json:"project_ids,omitempty"`
	RateLimitRPM   int      `json:"rate_limit_rpm"`
	DailyCallLimit int      `json:"daily_call_limit"`
	CallsToday     int      `json:"calls_today"`
	CostPerCallUSD float64  `json:"cost_per_call_usd,omitempty"`
	ProxyURL       string   `json:"proxy_url,omitempty"`
	CreatedAt      string   `json:"created_at,omitempty"`
	UpdatedAt      string   `json:"updated_at,omitempty"`
	LastUsedAt     string   `json:"last_used_at,omitempty"`
}

// CreateRemoteMcpServerRequest registers a new remote MCP server in Hub.
type CreateRemoteMcpServerRequest struct {
	Name           string   `json:"name"`
	EndpointURL    string   `json:"endpoint_url"`
	Transport      string   `json:"transport,omitempty"`
	Description    string   `json:"description,omitempty"`
	AuthScheme     string   `json:"auth_scheme,omitempty"`
	Secret         string   `json:"secret,omitempty"`
	HeaderName     string   `json:"header_name,omitempty"`
	HeaderPrefix   string   `json:"header_prefix,omitempty"`
	QueryParam     string   `json:"query_param,omitempty"`
	ProjectIDs     []string `json:"project_ids,omitempty"`
	RateLimitRPM   int      `json:"rate_limit_rpm,omitempty"`
	DailyCallLimit int      `json:"daily_call_limit,omitempty"`
	CostPerCallUSD float64  `json:"cost_per_call_usd,omitempty"`
	Enabled        *bool    `json:"enabled,omitempty"`
}

// UpdateRemoteMcpServerRequest patches fields on an existing remote MCP server.
type UpdateRemoteMcpServerRequest struct {
	EndpointURL    string   `json:"endpoint_url,omitempty"`
	Transport      string   `json:"transport,omitempty"`
	Description    *string  `json:"description,omitempty"`
	AuthScheme     string   `json:"auth_scheme,omitempty"`
	Secret         string   `json:"secret,omitempty"`
	HeaderName     *string  `json:"header_name,omitempty"`
	HeaderPrefix   *string  `json:"header_prefix,omitempty"`
	QueryParam     *string  `json:"query_param,omitempty"`
	ProjectIDs     []string `json:"project_ids,omitempty"`
	RateLimitRPM   *int     `json:"rate_limit_rpm,omitempty"`
	DailyCallLimit *int     `json:"daily_call_limit,omitempty"`
	CostPerCallUSD *float64 `json:"cost_per_call_usd,omitempty"`
	Enabled        *bool    `json:"enabled,omitempty"`
}

// TestRemoteMcpServerResult reports the result of probing a registered remote MCP server.
type TestRemoteMcpServerResult struct {
	OK                  bool           `json:"ok"`
	Status              int            `json:"status"`
	LatencyMS           int64          `json:"latency_ms"`
	ProtocolVersion     string         `json:"protocol_version,omitempty"`
	ServerInfo          map[string]any `json:"server_info,omitempty"`
	ToolsCount          int            `json:"tools_count"`
	ToolNames           []string       `json:"tool_names,omitempty"`
	InstructionsPreview string         `json:"instructions_preview,omitempty"`
	Error               string         `json:"error,omitempty"`
}

// RemoteMcpServerAuditEntry represents a proxied remote MCP call audit event.
type RemoteMcpServerAuditEntry struct {
	Timestamp        string  `json:"timestamp"`
	WorkerID         string  `json:"worker_id,omitempty"`
	ProjectID        string  `json:"project_id,omitempty"`
	ActorID          string  `json:"actor_id,omitempty"`
	Method           string  `json:"method,omitempty"`
	MCPMethod        string  `json:"mcp_method,omitempty"`
	ToolName         string  `json:"tool_name,omitempty"`
	Status           int     `json:"status"`
	LatencyMS        int64   `json:"latency_ms"`
	EstimatedCostUSD float64 `json:"estimated_cost_usd,omitempty"`
	BlockedReason    string  `json:"blocked_reason,omitempty"`
}

func (c *Client) ListRemoteMcpServers(ctx context.Context) ([]RemoteMcpServer, error) {
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/mcp-servers", nil, &raw); err != nil {
		return nil, err
	}
	var wrapped struct {
		Servers []RemoteMcpServer `json:"servers"`
	}
	if json.Unmarshal(raw, &wrapped) == nil && wrapped.Servers != nil {
		return wrapped.Servers, nil
	}
	var direct []RemoteMcpServer
	if err := json.Unmarshal(raw, &direct); err != nil {
		return nil, fmt.Errorf("decode remote mcp servers: %w", err)
	}
	return direct, nil
}

func (c *Client) CreateRemoteMcpServer(ctx context.Context, req CreateRemoteMcpServerRequest) (*RemoteMcpServer, error) {
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodPost, "/api/v1/mcp-servers", req, &raw); err != nil {
		return nil, err
	}
	var wrapped struct {
		Server *RemoteMcpServer `json:"server"`
	}
	if json.Unmarshal(raw, &wrapped) == nil && wrapped.Server != nil {
		return wrapped.Server, nil
	}
	var direct RemoteMcpServer
	if err := json.Unmarshal(raw, &direct); err != nil {
		return nil, fmt.Errorf("decode created remote mcp server: %w", err)
	}
	return &direct, nil
}

func (c *Client) UpdateRemoteMcpServer(ctx context.Context, name string, req UpdateRemoteMcpServerRequest) (*RemoteMcpServer, error) {
	var raw json.RawMessage
	p := fmt.Sprintf("/api/v1/mcp-servers/%s", url.PathEscape(name))
	if err := c.doJSON(ctx, http.MethodPatch, p, req, &raw); err != nil {
		return nil, err
	}
	var wrapped struct {
		Server *RemoteMcpServer `json:"server"`
	}
	if json.Unmarshal(raw, &wrapped) == nil && wrapped.Server != nil {
		return wrapped.Server, nil
	}
	var direct RemoteMcpServer
	if err := json.Unmarshal(raw, &direct); err != nil {
		return nil, fmt.Errorf("decode updated remote mcp server: %w", err)
	}
	return &direct, nil
}

func (c *Client) DeleteRemoteMcpServer(ctx context.Context, name string) error {
	p := fmt.Sprintf("/api/v1/mcp-servers/%s", url.PathEscape(name))
	return c.doJSON(ctx, http.MethodDelete, p, nil, nil)
}

func (c *Client) TestRemoteMcpServer(ctx context.Context, name string) (*TestRemoteMcpServerResult, error) {
	p := fmt.Sprintf("/api/v1/mcp-servers/%s/test", url.PathEscape(name))
	var res TestRemoteMcpServerResult
	if err := c.doJSON(ctx, http.MethodPost, p, map[string]any{}, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

func (c *Client) ListRemoteMcpServerAudit(ctx context.Context, name string, limit int) ([]RemoteMcpServerAuditEntry, error) {
	p := fmt.Sprintf("/api/v1/mcp-servers/%s/audit", url.PathEscape(name))
	if limit > 0 {
		p += "?limit=" + strconv.Itoa(limit)
	}
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodGet, p, nil, &raw); err != nil {
		return nil, err
	}
	var wrapped struct {
		Entries []RemoteMcpServerAuditEntry `json:"entries"`
	}
	if json.Unmarshal(raw, &wrapped) == nil && wrapped.Entries != nil {
		return wrapped.Entries, nil
	}
	var direct []RemoteMcpServerAuditEntry
	if err := json.Unmarshal(raw, &direct); err != nil {
		return nil, fmt.Errorf("decode remote mcp server audit: %w", err)
	}
	return direct, nil
}
