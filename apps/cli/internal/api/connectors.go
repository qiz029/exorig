package api

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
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
	UsageGuide   string   `json:"usage_guide,omitempty"`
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
	RateLimitRPM     int                `json:"rate_limit_rpm"`
	DailyCallLimit   int                `json:"daily_call_limit"`
	CallsToday       int                `json:"calls_today"`
	CallsTodayDate   string             `json:"calls_today_date,omitempty"`
	CostPerCallUSD   float64            `json:"cost_per_call_usd,omitempty"`
	EndpointCostsUSD map[string]float64 `json:"endpoint_costs_usd,omitempty"`
	SecretHint       string             `json:"secret_hint,omitempty"`
	UsageGuide     string   `json:"usage_guide,omitempty"`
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
	RateLimitRPM     int                `json:"rate_limit_rpm,omitempty"`
	DailyCallLimit   int                `json:"daily_call_limit,omitempty"`
	CostPerCallUSD   float64            `json:"cost_per_call_usd,omitempty"`
	EndpointCostsUSD map[string]float64 `json:"endpoint_costs_usd,omitempty"`
	UsageGuide       string             `json:"usage_guide,omitempty"`
}

type UpdateConnectorRequest struct {
	Description      *string            `json:"description,omitempty"`
	Secret           string             `json:"secret,omitempty"`
	DefaultHost      string             `json:"default_host,omitempty"`
	AllowedHosts     []string           `json:"allowed_hosts,omitempty"`
	AuthScheme       string             `json:"auth_scheme,omitempty"`
	HeaderName       string             `json:"header_name,omitempty"`
	HeaderPrefix     string             `json:"header_prefix,omitempty"`
	QueryParam       string             `json:"query_param,omitempty"`
	Enabled          *bool              `json:"enabled,omitempty"`
	ProjectIDs       []string           `json:"project_ids,omitempty"`
	RateLimitRPM     *int               `json:"rate_limit_rpm,omitempty"`
	DailyCallLimit   *int               `json:"daily_call_limit,omitempty"`
	CostPerCallUSD   *float64           `json:"cost_per_call_usd,omitempty"`
	EndpointCostsUSD map[string]float64 `json:"endpoint_costs_usd,omitempty"`
	UsageGuide       *string            `json:"usage_guide,omitempty"`
}

type ConnectorAuditEntry struct {
	Timestamp        string  `json:"timestamp"`
	WorkerID         string  `json:"worker_id,omitempty"`
	ProjectID        string  `json:"project_id,omitempty"`
	ActorID          string  `json:"actor_id,omitempty"`
	Method           string  `json:"method"`
	Host             string  `json:"host"`
	Path             string  `json:"path"`
	Status           int     `json:"status"`
	LatencyMS        int64   `json:"latency_ms"`
	EstimatedCostUSD float64 `json:"estimated_cost_usd,omitempty"`
	TaskID           string  `json:"task_id,omitempty"`
	Round            int     `json:"round,omitempty"`
	BlockedReason    string  `json:"blocked_reason,omitempty"`
}

type ToolDiscoveryEntry struct {
	Name             string             `json:"name"`
	Template         string             `json:"template"`
	Description      string             `json:"description,omitempty"`
	DefaultHost      string             `json:"default_host"`
	AllowedHosts     []string           `json:"allowed_hosts"`
	RateLimitRPM     int                `json:"rate_limit_rpm"`
	DailyCallLimit   int                `json:"daily_call_limit"`
	CallsToday       int                `json:"calls_today"`
	CostPerCallUSD   float64            `json:"cost_per_call_usd,omitempty"`
	EndpointCostsUSD map[string]float64 `json:"endpoint_costs_usd,omitempty"`
	ProxyBaseURL     string             `json:"proxy_base_url,omitempty"`
	HasGuide         bool               `json:"has_guide,omitempty"`
}

type ToolGuideResponse struct {
	Name             string             `json:"name"`
	Template         string             `json:"template"`
	Description      string             `json:"description,omitempty"`
	DefaultHost      string             `json:"default_host"`
	AllowedHosts     []string           `json:"allowed_hosts"`
	ProxyBaseURL     string             `json:"proxy_base_url,omitempty"`
	RateLimitRPM     int                `json:"rate_limit_rpm"`
	DailyCallLimit   int                `json:"daily_call_limit"`
	CallsToday       int                `json:"calls_today"`
	CostPerCallUSD   float64            `json:"cost_per_call_usd,omitempty"`
	EndpointCostsUSD map[string]float64 `json:"endpoint_costs_usd,omitempty"`
	UsageGuide       string             `json:"usage_guide"`
}

type ToolRunOptions struct {
	Connector    string
	Endpoint     string
	Body         []byte
	TargetHost   string
	Sync         bool
	PollInterval time.Duration
	Timeout      time.Duration
	SaveDir      string
	MediaClient  *http.Client
}

type SavedMediaFile struct {
	URL         string `json:"url"`
	LocalPath   string `json:"local_path"`
	Filename    string `json:"filename"`
	SizeBytes   int64  `json:"size_bytes"`
	ContentType string `json:"content_type,omitempty"`
}

type ToolRunResult struct {
	Connector   string           `json:"connector"`
	Endpoint    string           `json:"endpoint"`
	Status      int              `json:"status"`
	RequestID   string           `json:"request_id,omitempty"`
	Polled      bool             `json:"polled"`
	PollCount   int              `json:"poll_count,omitempty"`
	ContentType string           `json:"content_type,omitempty"`
	Data        any              `json:"data,omitempty"`
	RawBody     string           `json:"body,omitempty"`
	SavedFiles  []SavedMediaFile `json:"saved_files,omitempty"`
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

func (c *Client) GetToolGuide(ctx context.Context, name string) (*ToolGuideResponse, error) {
	path := fmt.Sprintf("/api/v1/tools/%s/guide", url.PathEscape(name))
	var resp ToolGuideResponse
	if err := c.doJSON(ctx, http.MethodGet, path, nil, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func parseUpstreamURLForProxy(rawURL string) (host string, pathAndQuery string, err error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return "", "", fmt.Errorf("invalid upstream URL %q: %w", rawURL, err)
	}
	if u.Scheme != "https" && u.Scheme != "http" {
		return "", "", fmt.Errorf("unsupported upstream URL scheme %q", u.Scheme)
	}
	if u.Host == "" {
		return "", "", fmt.Errorf("upstream URL %q missing host", rawURL)
	}
	return u.Hostname(), u.RequestURI(), nil
}

var mediaFileExtensions = map[string]bool{
	".png": true, ".jpg": true, ".jpeg": true, ".webp": true, ".gif": true,
	".mp4": true, ".webm": true, ".mov": true,
	".glb": true, ".gltf": true, ".obj": true, ".fbx": true, ".stl": true,
	".wav": true, ".mp3": true, ".ogg": true, ".flac": true, ".m4a": true,
	".pdf": true, ".zip": true,
}

var mediaContainerKeys = map[string]bool{
	"images": true, "image": true, "video": true, "videos": true,
	"audio": true, "audio_file": true, "model_mesh": true, "mesh": true,
	"file": true, "files": true, "output": true, "outputs": true,
	"artifacts": true, "data": true,
}

// ExtractMediaURLs recursively collects unique HTTP(S) media URLs from a tool response JSON payload.
func ExtractMediaURLs(payload any) []string {
	seen := map[string]bool{}
	var out []string
	addURL := func(raw string, insideMediaField bool) {
		s := strings.TrimSpace(raw)
		if !strings.HasPrefix(s, "https://") && !strings.HasPrefix(s, "http://") {
			return
		}
		if seen[s] {
			return
		}
		u, err := url.Parse(s)
		if err != nil || u.Host == "" {
			return
		}
		ext := strings.ToLower(path.Ext(u.Path))
		if mediaFileExtensions[ext] || insideMediaField {
			seen[s] = true
			out = append(out, s)
		}
	}

	var walk func(v any, insideMediaField bool)
	walk = func(v any, insideMediaField bool) {
		switch typed := v.(type) {
		case string:
			addURL(typed, insideMediaField)
		case []any:
			for _, item := range typed {
				walk(item, insideMediaField)
			}
		case map[string]any:
			if rawURL, ok := typed["url"].(string); ok {
				addURL(rawURL, insideMediaField)
			}
			for k, val := range typed {
				lk := strings.ToLower(k)
				if lk == "status_url" || lk == "response_url" || lk == "cancel_url" {
					continue
				}
				walk(val, insideMediaField || mediaContainerKeys[lk])
			}
		}
	}
	walk(payload, false)
	return out
}

func safeMediaFilename(idx int, rawURL, contentType string) string {
	base := ""
	if u, err := url.Parse(rawURL); err == nil {
		base = path.Base(u.Path)
	}
	base = strings.TrimSpace(base)
	if base == "" || base == "/" || base == "." || base == ".." {
		base = "media"
	}
	// Strip any unsafe characters
	var clean strings.Builder
	for _, r := range base {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '.' || r == '-' || r == '_' {
			clean.WriteRune(r)
		} else {
			clean.WriteByte('_')
		}
	}
	name := clean.String()
	if name == "" || strings.HasPrefix(name, ".") {
		name = "media" + name
	}
	if path.Ext(name) == "" {
		ct := strings.ToLower(strings.TrimSpace(strings.Split(contentType, ";")[0]))
		switch ct {
		case "image/png":
			name += ".png"
		case "image/jpeg":
			name += ".jpg"
		case "image/webp":
			name += ".webp"
		case "video/mp4":
			name += ".mp4"
		case "video/webm":
			name += ".webm"
		case "model/gltf-binary":
			name += ".glb"
		case "audio/mpeg":
			name += ".mp3"
		case "audio/wav", "audio/x-wav":
			name += ".wav"
		default:
			name += ".bin"
		}
	}
	return fmt.Sprintf("%02d-%s", idx+1, name)
}

// DownloadMediaFiles downloads external media URLs into saveDir WITHOUT attaching any ExoRig auth tokens.
func DownloadMediaFiles(ctx context.Context, urls []string, saveDir string, httpClient *http.Client) ([]SavedMediaFile, error) {
	if len(urls) == 0 {
		return nil, nil
	}
	if err := os.MkdirAll(saveDir, 0o755); err != nil {
		return nil, fmt.Errorf("create --save-dir %s: %w", saveDir, err)
	}
	dlClient := httpClient
	if dlClient == nil {
		dlClient = &http.Client{Timeout: 120 * time.Second}
	}
	saved := make([]SavedMediaFile, 0, len(urls))
	for i, rawURL := range urls {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
		if err != nil {
			return saved, fmt.Errorf("build media download request for %s: %w", rawURL, err)
		}
		// Explicitly NEVER attach EXORIG_BOARD_TOKEN or Authorization headers to external CDN hosts!
		resp, err := dlClient.Do(req)
		if err != nil {
			return saved, fmt.Errorf("download media %s: %w", rawURL, err)
		}
		data, readErr := io.ReadAll(io.LimitReader(resp.Body, 128*1024*1024))
		resp.Body.Close()
		if readErr != nil {
			return saved, fmt.Errorf("read media %s: %w", rawURL, readErr)
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return saved, fmt.Errorf("download media %s failed with HTTP %d", rawURL, resp.StatusCode)
		}
		ct := resp.Header.Get("Content-Type")
		fname := safeMediaFilename(i, rawURL, ct)
		fullPath := filepath.Join(saveDir, fname)
		if err := os.WriteFile(fullPath, data, 0o644); err != nil {
			return saved, fmt.Errorf("write media file %s: %w", fullPath, err)
		}
		saved = append(saved, SavedMediaFile{
			URL:         rawURL,
			LocalPath:   fullPath,
			Filename:    fname,
			SizeBytes:   int64(len(data)),
			ContentType: ct,
		})
	}
	return saved, nil
}

// RunToolAsync submits a POST call through the tool proxy, automatically polls async queue
// endpoints (status_url -> response_url) through the tool proxy, and optionally downloads media outputs.
func (c *Client) RunToolAsync(ctx context.Context, opts ToolRunOptions) (*ToolRunResult, error) {
	endpoint := strings.TrimSpace(opts.Endpoint)
	if endpoint == "" {
		endpoint = "/"
	}
	if !strings.HasPrefix(endpoint, "/") {
		endpoint = "/" + endpoint
	}
	targetHost := strings.TrimSpace(opts.TargetHost)
	if opts.Sync && targetHost == "" && strings.EqualFold(strings.TrimSpace(opts.Connector), "fal") {
		targetHost = "fal.run"
	}
	pollInterval := opts.PollInterval
	if pollInterval <= 0 {
		pollInterval = 2 * time.Second
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = 10 * time.Minute
	}

	resp, err := c.CallToolProxy(ctx, ToolProxyCallRequest{
		Connector:  opts.Connector,
		Method:     http.MethodPost,
		Path:       endpoint,
		TargetHost: targetHost,
		Body:       opts.Body,
	})
	if err != nil {
		return nil, err
	}

	result := &ToolRunResult{
		Connector:   opts.Connector,
		Endpoint:    endpoint,
		Status:      resp.StatusCode,
		ContentType: resp.ContentType,
	}
	var parsed any
	if len(bytes.TrimSpace(resp.Body)) > 0 && json.Unmarshal(resp.Body, &parsed) == nil {
		result.Data = parsed
	} else {
		result.RawBody = string(resp.Body)
	}
	if resp.StatusCode >= 400 {
		return result, fmt.Errorf("tool run submit returned HTTP %d", resp.StatusCode)
	}

	// Detect async queue job (fal queue: status_url / response_url / request_id; replicate: urls.get)
	if !opts.Sync {
		if m, ok := parsed.(map[string]any); ok {
			statusURL, _ := m["status_url"].(string)
			responseURL, _ := m["response_url"].(string)
			reqID, _ := m["request_id"].(string)
			if reqID == "" {
				reqID, _ = m["id"].(string)
			}
			result.RequestID = reqID
			if statusURL == "" {
				if urlsMap, ok := m["urls"].(map[string]any); ok {
					if getURL, ok := urlsMap["get"].(string); ok && getURL != "" {
						statusURL = getURL
						responseURL = getURL
					}
				}
			}
			initialStatus := strings.ToUpper(strings.TrimSpace(fmt.Sprint(m["status"])))
			needsPoll := statusURL != "" || (reqID != "" && (initialStatus == "IN_QUEUE" || initialStatus == "IN_PROGRESS" || initialStatus == "QUEUED" || initialStatus == "STARTING" || initialStatus == "PROCESSING"))

			if needsPoll && statusURL != "" {
				result.Polled = true
				deadline := time.Now().Add(timeout)
				for {
					if time.Now().After(deadline) {
						return result, fmt.Errorf("timed out after %s waiting for async tool job %s", timeout.String(), reqID)
					}
					select {
					case <-ctx.Done():
						return result, ctx.Err()
					case <-time.After(pollInterval):
					}
					sHost, sPath, perr := parseUpstreamURLForProxy(statusURL)
					if perr != nil {
						return result, perr
					}
					sResp, serr := c.CallToolProxy(ctx, ToolProxyCallRequest{
						Connector:  opts.Connector,
						Method:     http.MethodGet,
						Path:       sPath,
						TargetHost: sHost,
					})
					if serr != nil {
						return result, serr
					}
					result.PollCount++
					result.Status = sResp.StatusCode
					result.ContentType = sResp.ContentType
					var statusObj map[string]any
					if json.Unmarshal(sResp.Body, &statusObj) != nil {
						result.RawBody = string(sResp.Body)
						if sResp.StatusCode >= 400 {
							return result, fmt.Errorf("tool run status poll returned HTTP %d", sResp.StatusCode)
						}
						continue
					}
					result.Data = statusObj
					st := strings.ToUpper(strings.TrimSpace(fmt.Sprint(statusObj["status"])))
					switch st {
					case "COMPLETED", "SUCCEEDED":
						if responseURL != "" && responseURL != statusURL {
							rHost, rPath, rerr := parseUpstreamURLForProxy(responseURL)
							if rerr != nil {
								return result, rerr
							}
							finalResp, ferr := c.CallToolProxy(ctx, ToolProxyCallRequest{
								Connector:  opts.Connector,
								Method:     http.MethodGet,
								Path:       rPath,
								TargetHost: rHost,
							})
							if ferr != nil {
								return result, ferr
							}
							result.Status = finalResp.StatusCode
							result.ContentType = finalResp.ContentType
							var finalParsed any
							if json.Unmarshal(finalResp.Body, &finalParsed) == nil {
								result.Data = finalParsed
							} else {
								result.RawBody = string(finalResp.Body)
							}
							if finalResp.StatusCode >= 400 {
								return result, fmt.Errorf("tool run fetch response returned HTTP %d", finalResp.StatusCode)
							}
						}
						goto DONE_POLLING
					case "FAILED", "ERROR", "CANCELLED", "CANCELED":
						return result, fmt.Errorf("async tool job %s ended with status %s", reqID, st)
					}
				}
			}
		}
	}

DONE_POLLING:
	if saveDir := strings.TrimSpace(opts.SaveDir); saveDir != "" && result.Data != nil {
		urls := ExtractMediaURLs(result.Data)
		saved, derr := DownloadMediaFiles(ctx, urls, saveDir, opts.MediaClient)
		result.SavedFiles = saved
		if derr != nil {
			return result, derr
		}
	}
	return result, nil
}
