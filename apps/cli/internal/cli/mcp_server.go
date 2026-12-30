package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"text/tabwriter"

	"github.com/exorig/cli/internal/api"
)

var (
	validMcpTransports  = []string{"streamable-http", "sse"}
	validMcpAuthSchemes = []string{"none", "bearer", "header", "query"}
)

const (
	cliCodexManagedMcpBegin = "# BEGIN EXORIG MANAGED REMOTE MCP"
	cliCodexManagedMcpEnd   = "# END EXORIG MANAGED REMOTE MCP"
	cliExorigMcpProxyMarker = "/api/v1/mcp-proxy/"
)

type localMcpSyncTarget struct {
	Name      string `json:"name"`
	URL       string `json:"url"`
	Transport string `json:"transport,omitempty"`
}

func runMcpServer(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("mcp-server requires a subcommand: list | add | update | test | delete | audit | sync")
	}
	switch args[0] {
	case "list", "ls":
		return runMcpServerList(ctx, args[1:], deps)
	case "add", "create":
		return runMcpServerAdd(ctx, args[1:], deps)
	case "update":
		return runMcpServerUpdate(ctx, args[1:], deps)
	case "test":
		return runMcpServerTest(ctx, args[1:], deps)
	case "delete", "rm":
		return runMcpServerDelete(ctx, args[1:], deps)
	case "audit":
		return runMcpServerAudit(ctx, args[1:], deps)
	case "sync":
		return runMcpServerSync(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown mcp-server subcommand %q (expected list, add, update, test, delete, audit, or sync)", args[0])
	}
}

func runMcpServerList(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("mcp-server list", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	// Works with both Owner Hub session AND worker EXORIG_BOARD_TOKEN.
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	servers, err := client.ListRemoteMcpServers(ctx)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, map[string]any{"servers": servers})
	}
	if len(servers) == 0 {
		fmt.Fprintln(deps.Out, "No remote MCP servers registered yet. Add one with: exorig mcp-server add --name <name> --url <https://...>")
		return nil
	}
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "NAME\tENABLED\tTRANSPORT\tAUTH\tENDPOINT_URL\tPROXY_URL\tTODAY/DAILY\tPROJECTS")
	for _, s := range servers {
		projScope := "all"
		if len(s.ProjectIDs) > 0 {
			projScope = strings.Join(s.ProjectIDs, ",")
		}
		daily := fmt.Sprintf("%d/%d", s.CallsToday, s.DailyCallLimit)
		if s.DailyCallLimit <= 0 {
			daily = fmt.Sprintf("%d/unlim", s.CallsToday)
		}
		authLabel := fallbackStr(s.AuthScheme, "none")
		if s.HasSecret && s.SecretHint != "" {
			authLabel += " (" + s.SecretHint + ")"
		}
		fmt.Fprintf(tw, "%s\t%v\t%s\t%s\t%s\t%s\t%s\t%s\n",
			s.Name, s.Enabled, fallbackStr(s.Transport, "streamable-http"), authLabel,
			s.EndpointURL, fallbackStr(s.ProxyURL, "-"), daily, projScope)
	}
	return tw.Flush()
}

func runMcpServerAdd(ctx context.Context, args []string, deps Dependencies) error {
	namePos, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("mcp-server add", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	nameFlag := fs.String("name", "", "Remote MCP server name (lowercase alphanumeric + hyphens)")
	endpointURL := fs.String("url", "", "Upstream remote MCP endpoint URL (https://...)")
	transport := fs.String("transport", "streamable-http", "MCP transport: streamable-http|sse")
	authScheme := fs.String("auth", "", "Auth scheme: none|bearer|header|query")
	secretVal := fs.String("secret", "", "Auth secret value (prefer --secret-env or --secret-stdin)")
	secretEnv := fs.String("secret-env", "", "Read auth secret from environment variable (never echoed)")
	secretStdin := fs.Bool("secret-stdin", false, "Read auth secret from stdin (never echoed)")
	headerName := fs.String("header-name", "", "Auth header name (for header scheme)")
	headerPrefix := fs.String("header-prefix", "", "Auth header prefix (e.g. 'Bearer ')")
	queryParam := fs.String("query-param", "", "Query parameter name (for query scheme)")
	var projectIDs multiStringFlag
	fs.Var(&projectIDs, "project", "Restrict MCP server to project ID (repeatable; omit for all projects)")
	description := fs.String("description", "", "Optional description")
	rpm := fs.Int("rpm", 0, "Rate limit in requests per minute")
	dailyLimit := fs.Int("daily-limit", 0, "Daily call limit (UTC)")
	cost := fs.Float64("cost", 0, "Estimated USD cost per call (>= 0)")
	disable := fs.Bool("disable", false, "Create MCP server in disabled state")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	name := firstNonEmptyStr(*nameFlag, namePos)
	if name == "" && fs.NArg() > 0 {
		name = strings.TrimSpace(fs.Arg(0))
	}
	u := strings.TrimSpace(*endpointURL)
	if name == "" || u == "" {
		return errors.New("usage: exorig mcp-server add --name <name> --url <https://...> [--transport streamable-http|sse] [--auth none|bearer|header|query] [--secret <val> | --secret-env <VAR>] [--json]")
	}
	if !strings.HasPrefix(u, "https://") && !strings.HasPrefix(u, "http://") {
		return fmt.Errorf("invalid --url %q (must start with https:// or http://)", u)
	}
	tr := strings.ToLower(strings.TrimSpace(*transport))
	if err := validateEnum("--transport", tr, validMcpTransports); err != nil {
		return err
	}
	secret, err := readSecretInput(deps, *secretVal, *secretEnv, *secretStdin)
	if err != nil {
		return err
	}
	authVal := strings.ToLower(strings.TrimSpace(*authScheme))
	if authVal != "" {
		if err := validateEnum("--auth", authVal, validMcpAuthSchemes); err != nil {
			return err
		}
	} else if secret != "" {
		authVal = "bearer"
	} else {
		authVal = "none"
	}
	if *cost < 0 {
		return errors.New("--cost must be >= 0")
	}

	enabled := !*disable
	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	created, err := client.CreateRemoteMcpServer(ctx, api.CreateRemoteMcpServerRequest{
		Name:           name,
		EndpointURL:    u,
		Transport:      tr,
		Description:    strings.TrimSpace(*description),
		AuthScheme:     authVal,
		Secret:         secret,
		HeaderName:     strings.TrimSpace(*headerName),
		HeaderPrefix:   *headerPrefix,
		QueryParam:     strings.TrimSpace(*queryParam),
		ProjectIDs:     normalizeBoardPaths([]string(projectIDs)),
		RateLimitRPM:   *rpm,
		DailyCallLimit: *dailyLimit,
		CostPerCallUSD: *cost,
		Enabled:        &enabled,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, created)
	}
	fmt.Fprintf(deps.Out, "Registered remote MCP server %s (transport=%s, auth=%s, enabled=%v, proxy=%s)\n",
		created.Name, fallbackStr(created.Transport, tr), fallbackStr(created.AuthScheme, authVal),
		created.Enabled, fallbackStr(created.ProxyURL, created.EndpointURL))
	return nil
}

func runMcpServerUpdate(ctx context.Context, args []string, deps Dependencies) error {
	name, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("mcp-server update", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	endpointURL := fs.String("url", "", "Update upstream remote MCP endpoint URL")
	transport := fs.String("transport", "", "Update transport: streamable-http|sse")
	enable := fs.Bool("enable", false, "Enable MCP server")
	disable := fs.Bool("disable", false, "Disable MCP server")
	authScheme := fs.String("auth", "", "Update auth scheme: none|bearer|header|query")
	secretVal := fs.String("secret", "", "Rotate auth secret directly")
	secretEnv := fs.String("secret-env", "", "Rotate auth secret from env var (never echoed)")
	secretStdin := fs.Bool("secret-stdin", false, "Rotate auth secret from stdin (never echoed)")
	headerName := fs.String("header-name", "", "Update auth header name")
	headerPrefix := fs.String("header-prefix", "", "Update auth header prefix")
	queryParam := fs.String("query-param", "", "Update query parameter name")
	description := fs.String("description", "", "Update description")
	var projectIDs multiStringFlag
	fs.Var(&projectIDs, "project", "Replace allowed project IDs (repeatable)")
	rpm := fs.Int("rpm", -1, "Update rate limit in requests per minute")
	dailyLimit := fs.Int("daily-limit", -1, "Update daily call limit")
	cost := fs.Float64("cost", -1, "Update estimated USD cost per call (>= 0)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if name == "" && fs.NArg() > 0 {
		name = strings.TrimSpace(fs.Arg(0))
	}
	if name == "" {
		return errors.New("usage: exorig mcp-server update <name> [--url ...] [--enable|--disable] [--auth ...] [--secret ...|--secret-env ...] [--description ...] [--project ...] [--json]")
	}
	if *enable && *disable {
		return errors.New("cannot specify both --enable and --disable")
	}

	explicit := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { explicit[f.Name] = true })

	tr := strings.ToLower(strings.TrimSpace(*transport))
	if tr != "" {
		if err := validateEnum("--transport", tr, validMcpTransports); err != nil {
			return err
		}
	}
	authVal := strings.ToLower(strings.TrimSpace(*authScheme))
	if authVal != "" {
		if err := validateEnum("--auth", authVal, validMcpAuthSchemes); err != nil {
			return err
		}
	}
	u := strings.TrimSpace(*endpointURL)
	if u != "" && !strings.HasPrefix(u, "https://") && !strings.HasPrefix(u, "http://") {
		return fmt.Errorf("invalid --url %q (must start with https:// or http://)", u)
	}
	secret, err := readSecretInput(deps, *secretVal, *secretEnv, *secretStdin)
	if err != nil {
		return err
	}

	req := api.UpdateRemoteMcpServerRequest{
		EndpointURL: u,
		Transport:   tr,
		AuthScheme:  authVal,
		Secret:      secret,
		ProjectIDs:  normalizeBoardPaths([]string(projectIDs)),
	}
	if explicit["description"] {
		d := strings.TrimSpace(*description)
		req.Description = &d
	}
	if explicit["header-name"] {
		h := strings.TrimSpace(*headerName)
		req.HeaderName = &h
	}
	if explicit["header-prefix"] {
		p := *headerPrefix
		req.HeaderPrefix = &p
	}
	if explicit["query-param"] {
		q := strings.TrimSpace(*queryParam)
		req.QueryParam = &q
	}
	if *enable {
		b := true
		req.Enabled = &b
	} else if *disable {
		b := false
		req.Enabled = &b
	}
	if *rpm >= 0 {
		v := *rpm
		req.RateLimitRPM = &v
	}
	if *dailyLimit >= 0 {
		v := *dailyLimit
		req.DailyCallLimit = &v
	}
	if explicit["cost"] {
		if *cost < 0 {
			return errors.New("--cost must be >= 0")
		}
		v := *cost
		req.CostPerCallUSD = &v
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	updated, err := client.UpdateRemoteMcpServer(ctx, name, req)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, updated)
	}
	fmt.Fprintf(deps.Out, "Updated remote MCP server %s (enabled=%v, auth=%s, url=%s)\n",
		updated.Name, updated.Enabled, fallbackStr(updated.AuthScheme, "none"), updated.EndpointURL)
	return nil
}

func runMcpServerTest(ctx context.Context, args []string, deps Dependencies) error {
	name, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("mcp-server test", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if name == "" && fs.NArg() > 0 {
		name = strings.TrimSpace(fs.Arg(0))
	}
	if name == "" {
		return errors.New("usage: exorig mcp-server test <name> [--json]")
	}
	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.TestRemoteMcpServer(ctx, name)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	statusWord := "OK"
	if !res.OK {
		statusWord = "FAILED"
	}
	fmt.Fprintf(deps.Out, "Remote MCP test %s: %s (HTTP %d, latency=%dms)\n", name, statusWord, res.Status, res.LatencyMS)
	if res.ProtocolVersion != "" {
		fmt.Fprintf(deps.Out, "  Protocol:    %s\n", res.ProtocolVersion)
	}
	if len(res.ServerInfo) > 0 {
		infoName, _ := res.ServerInfo["name"].(string)
		infoVer, _ := res.ServerInfo["version"].(string)
		if infoName != "" {
			if infoVer != "" {
				fmt.Fprintf(deps.Out, "  Server:      %s %s\n", infoName, infoVer)
			} else {
				fmt.Fprintf(deps.Out, "  Server:      %s\n", infoName)
			}
		} else if rawInfo, merr := json.Marshal(res.ServerInfo); merr == nil {
			fmt.Fprintf(deps.Out, "  Server:      %s\n", string(rawInfo))
		}
	}
	fmt.Fprintf(deps.Out, "  Tools (%d):  %s\n", res.ToolsCount, fallbackStr(strings.Join(res.ToolNames, ", "), "(none)"))
	if res.InstructionsPreview != "" {
		fmt.Fprintf(deps.Out, "  Preview:     %s\n", truncateLine(res.InstructionsPreview, 160))
	}
	if res.Error != "" {
		fmt.Fprintf(deps.Out, "  Error:       %s\n", res.Error)
	}
	return nil
}

func runMcpServerDelete(ctx context.Context, args []string, deps Dependencies) error {
	name, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("mcp-server delete", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if name == "" && fs.NArg() > 0 {
		name = strings.TrimSpace(fs.Arg(0))
	}
	if name == "" {
		return errors.New("usage: exorig mcp-server delete <name> [--json]")
	}
	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	if err := client.DeleteRemoteMcpServer(ctx, name); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, map[string]any{"deleted": true, "name": name})
	}
	fmt.Fprintf(deps.Out, "Deleted remote MCP server %s and revoked its stored secret.\n", name)
	return nil
}

func runMcpServerAudit(ctx context.Context, args []string, deps Dependencies) error {
	name, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("mcp-server audit", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	limit := fs.Int("limit", 50, "Maximum audit entries to fetch")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if name == "" && fs.NArg() > 0 {
		name = strings.TrimSpace(fs.Arg(0))
	}
	if name == "" {
		return errors.New("usage: exorig mcp-server audit <name> [--limit 50] [--json]")
	}
	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	entries, err := client.ListRemoteMcpServerAudit(ctx, name, *limit)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, map[string]any{"server": name, "entries": entries})
	}
	if len(entries) == 0 {
		fmt.Fprintf(deps.Out, "No audit events recorded for remote MCP server %s yet.\n", name)
		return nil
	}
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "TIMESTAMP\tACTOR\tMCP_METHOD\tTOOL\tSTATUS\tLATENCY\tBLOCKED")
	for _, e := range entries {
		actor := firstNonEmptyStr(e.WorkerID, e.ActorID, "-")
		method := firstNonEmptyStr(e.MCPMethod, e.Method, "-")
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%d\t%dms\t%s\n",
			formatShortTimestamp(e.Timestamp), actor, method, fallbackStr(e.ToolName, "-"),
			e.Status, e.LatencyMS, fallbackStr(e.BlockedReason, "-"))
	}
	return tw.Flush()
}

func runMcpServerSync(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("mcp-server sync", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	claudeConfigPath := fs.String("claude-config", "", "Override path to Claude Code config (default ~/.claude.json)")
	codexConfigPath := fs.String("codex-config", "", "Override path to Codex config (default ~/.codex/config.toml)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	servers, err := client.ListRemoteMcpServers(ctx)
	if err != nil {
		return err
	}

	targets := make([]localMcpSyncTarget, 0, len(servers))
	for _, s := range servers {
		if !s.Enabled {
			continue
		}
		name := strings.TrimSpace(s.Name)
		if name == "" || strings.EqualFold(name, "exorig") {
			continue
		}
		proxyURL := strings.TrimSpace(s.ProxyURL)
		if proxyURL == "" {
			proxyURL = strings.TrimRight(client.BaseURL, "/") + "/api/v1/mcp-proxy/" + url.PathEscape(name)
		}
		targets = append(targets, localMcpSyncTarget{
			Name:      name,
			URL:       proxyURL,
			Transport: strings.TrimSpace(s.Transport),
		})
	}
	sort.Slice(targets, func(i, j int) bool { return targets[i].Name < targets[j].Name })

	cPath := strings.TrimSpace(*claudeConfigPath)
	xPath := strings.TrimSpace(*codexConfigPath)
	if cPath == "" || xPath == "" {
		home, herr := deps.HomeDir()
		if herr != nil {
			return fmt.Errorf("resolve home directory: %w", herr)
		}
		if cPath == "" {
			cPath = filepath.Join(home, ".claude.json")
		}
		if xPath == "" {
			xPath = filepath.Join(home, ".codex", "config.toml")
		}
	}

	bearerToken := strings.TrimSpace(client.AccessToken)
	if err := syncLocalClaudeMcpConfig(cPath, targets, bearerToken); err != nil {
		return err
	}
	if err := syncLocalCodexMcpConfig(xPath, targets); err != nil {
		return err
	}

	names := make([]string, 0, len(targets))
	for _, t := range targets {
		names = append(names, t.Name)
	}
	if *asJSON {
		return writeJSON(deps.Out, map[string]any{
			"synced":        true,
			"count":         len(names),
			"servers":       names,
			"claude_config": cPath,
			"codex_config":  xPath,
		})
	}
	fmt.Fprintf(deps.Out, "Synced %d remote MCP server(s) (%s) to %s and %s\n",
		len(names), fallbackStr(strings.Join(names, ", "), "none"), cPath, xPath)
	return nil
}

func atomicWriteLocalFile(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".exorig-mcp-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func syncLocalClaudeMcpConfig(claudePath string, servers []localMcpSyncTarget, bearerToken string) error {
	root := make(map[string]any)
	raw, err := os.ReadFile(claudePath)
	if err != nil {
		if !os.IsNotExist(err) {
			return fmt.Errorf("read %s: %w", claudePath, err)
		}
	} else if len(strings.TrimSpace(string(raw))) > 0 {
		// Fail-soft if .claude.json is malformed: preserve user file untouched.
		if err := json.Unmarshal(raw, &root); err != nil || root == nil {
			return nil
		}
	}

	var mcpServers map[string]any
	if existing, ok := root["mcpServers"]; ok && existing != nil {
		if m, ok := existing.(map[string]any); ok {
			mcpServers = m
		} else {
			return nil
		}
	} else {
		mcpServers = make(map[string]any)
	}

	desired := make(map[string]localMcpSyncTarget, len(servers))
	for _, s := range servers {
		desired[s.Name] = s
	}

	for name, val := range mcpServers {
		if strings.EqualFold(name, "exorig") {
			continue
		}
		if _, keep := desired[name]; keep {
			continue
		}
		if m, ok := val.(map[string]any); ok {
			if u, ok := m["url"].(string); ok && strings.Contains(u, cliExorigMcpProxyMarker) {
				delete(mcpServers, name)
			}
		}
	}

	for _, s := range servers {
		entry := map[string]any{
			"type": "http",
			"url":  s.URL,
		}
		if bearerToken != "" {
			entry["headers"] = map[string]any{
				"Authorization": "Bearer " + bearerToken,
			}
		}
		mcpServers[s.Name] = entry
	}
	root["mcpServers"] = mcpServers

	encoded, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return fmt.Errorf("encode %s: %w", claudePath, err)
	}
	encoded = append(encoded, '\n')
	if err := atomicWriteLocalFile(claudePath, encoded, 0o600); err != nil {
		return fmt.Errorf("write %s: %w", claudePath, err)
	}
	return nil
}

func formatCLITomlKeySegment(name string) string {
	bare := len(name) > 0
	for _, r := range name {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_') {
			bare = false
			break
		}
	}
	if bare {
		return name
	}
	return strconv.Quote(name)
}

func buildCLICodexManagedMcpBlock(servers []localMcpSyncTarget) string {
	if len(servers) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString(cliCodexManagedMcpBegin)
	b.WriteByte('\n')
	for i, s := range servers {
		if i > 0 {
			b.WriteByte('\n')
		}
		fmt.Fprintf(&b, "[mcp_servers.%s]\n", formatCLITomlKeySegment(s.Name))
		fmt.Fprintf(&b, "url = %s\n", strconv.Quote(s.URL))
		b.WriteString("bearer_token_env_var = \"EXORIG_BOARD_TOKEN\"\n")
	}
	b.WriteString(cliCodexManagedMcpEnd)
	return b.String()
}

func syncLocalCodexMcpConfig(codexPath string, servers []localMcpSyncTarget) error {
	existing := ""
	raw, err := os.ReadFile(codexPath)
	if err != nil {
		if !os.IsNotExist(err) {
			return fmt.Errorf("read %s: %w", codexPath, err)
		}
	} else {
		existing = string(raw)
	}

	existing = strings.ReplaceAll(existing, "\r\n", "\n")
	managedBlock := buildCLICodexManagedMcpBlock(servers)

	beginIdx := strings.Index(existing, cliCodexManagedMcpBegin)
	endIdx := -1
	if beginIdx >= 0 {
		if relEnd := strings.Index(existing[beginIdx:], cliCodexManagedMcpEnd); relEnd >= 0 {
			endIdx = beginIdx + relEnd + len(cliCodexManagedMcpEnd)
		}
	}

	var before, after string
	if beginIdx >= 0 && endIdx > beginIdx {
		before = existing[:beginIdx]
		after = existing[endIdx:]
	} else {
		before = existing
		after = ""
	}

	beforeTrimmed := strings.TrimRight(before, " \t\n")
	afterTrimmed := strings.TrimLeft(after, " \t\n")

	var parts []string
	if beforeTrimmed != "" {
		parts = append(parts, beforeTrimmed)
	}
	if managedBlock != "" {
		parts = append(parts, managedBlock)
	}
	if afterTrimmed != "" {
		parts = append(parts, afterTrimmed)
	}

	updated := ""
	if len(parts) > 0 {
		updated = strings.Join(parts, "\n\n") + "\n"
	}

	if err := atomicWriteLocalFile(codexPath, []byte(updated), 0o644); err != nil {
		return fmt.Errorf("write %s: %w", codexPath, err)
	}
	return nil
}
