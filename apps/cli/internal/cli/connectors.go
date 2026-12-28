package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"text/tabwriter"

	"github.com/exorig/cli/internal/api"
)

var (
	validConnectorTemplates  = []string{"fal", "openai", "replicate", "elevenlabs", "custom"}
	validConnectorAuthScheme = []string{"header", "bearer", "basic", "query"}
)

func runConnector(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("connector requires a subcommand: templates | list | add | update | delete | audit")
	}
	switch args[0] {
	case "templates":
		return runConnectorTemplates(ctx, args[1:], deps)
	case "list", "ls":
		return runConnectorList(ctx, args[1:], deps)
	case "add", "create":
		return runConnectorAdd(ctx, args[1:], deps)
	case "update":
		return runConnectorUpdate(ctx, args[1:], deps)
	case "delete", "rm":
		return runConnectorDelete(ctx, args[1:], deps)
	case "audit":
		return runConnectorAudit(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown connector subcommand %q (expected templates, list, add, update, delete, or audit)", args[0])
	}
}

func runConnectorTemplates(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("connector templates", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	templates, err := client.ListConnectorTemplates(ctx)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, map[string]any{"templates": templates})
	}
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "TEMPLATE\tDEFAULT_HOST\tAUTH_SCHEME\tALLOWED_HOSTS\tDESCRIPTION")
	for _, t := range templates {
		tid := firstNonEmptyStr(t.Template, t.ID, t.Name)
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\n",
			tid, t.DefaultHost, t.AuthScheme, strings.Join(t.AllowedHosts, ","), t.Description)
	}
	return tw.Flush()
}

func runConnectorList(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("connector list", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	items, err := client.ListConnectors(ctx)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, map[string]any{"connectors": items})
	}
	if len(items) == 0 {
		fmt.Fprintln(deps.Out, "No tool connectors configured yet. Add one with: exorig connector add fal --template fal --secret-stdin")
		return nil
	}
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "NAME\tTEMPLATE\tENABLED\tSECRET\tDEFAULT_HOST\tRPM\tTODAY/DAILY\tPROJECTS")
	for _, c := range items {
		projScope := "all"
		if len(c.ProjectIDs) > 0 {
			projScope = strings.Join(c.ProjectIDs, ",")
		}
		daily := fmt.Sprintf("%d/%d", c.CallsToday, c.DailyCallLimit)
		if c.DailyCallLimit <= 0 {
			daily = fmt.Sprintf("%d/unlim", c.CallsToday)
		}
		fmt.Fprintf(tw, "%s\t%s\t%v\t%s\t%s\t%d\t%s\t%s\n",
			c.Name, c.Template, c.Enabled, fallbackStr(c.SecretHint, "••••"), c.DefaultHost, c.RateLimitRPM, daily, projScope)
	}
	return tw.Flush()
}

func readSecretInput(deps Dependencies, rawSecret, envVar string, fromStdin bool) (string, error) {
	sources := 0
	if strings.TrimSpace(rawSecret) != "" {
		sources++
	}
	if strings.TrimSpace(envVar) != "" {
		sources++
	}
	if fromStdin {
		sources++
	}
	if sources > 1 {
		return "", errors.New("specify only one secret source (--secret-stdin, --secret-env, or --secret)")
	}
	if fromStdin {
		if deps.In == nil {
			return "", errors.New("stdin is unavailable for --secret-stdin")
		}
		b, err := io.ReadAll(io.LimitReader(deps.In, 64*1024))
		if err != nil {
			return "", fmt.Errorf("read secret from stdin: %w", err)
		}
		val := strings.TrimSpace(string(b))
		if val == "" {
			return "", errors.New("secret read from stdin was empty")
		}
		return val, nil
	}
	if ev := strings.TrimSpace(envVar); ev != "" {
		val := strings.TrimSpace(deps.Getenv(ev))
		if val == "" {
			return "", fmt.Errorf("environment variable %s is empty or not set", ev)
		}
		return val, nil
	}
	return strings.TrimSpace(rawSecret), nil
}

func runConnectorAdd(ctx context.Context, args []string, deps Dependencies) error {
	namePos, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("connector add", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	nameFlag := fs.String("name", "", "Connector name (lowercase alphanumeric + hyphens, 1..32 chars)")
	template := fs.String("template", "custom", "Connector template: fal|openai|replicate|elevenlabs|custom")
	desc := fs.String("desc", "", "Optional connector description")
	secretVal := fs.String("secret", "", "API secret value (prefer --secret-stdin or --secret-env)")
	secretStdin := fs.Bool("secret-stdin", false, "Read API secret from stdin (never echoed)")
	secretEnv := fs.String("secret-env", "", "Read API secret from environment variable (never echoed)")
	host := fs.String("host", "", "Default upstream HTTPS host (required for custom template)")
	var allowHosts multiStringFlag
	fs.Var(&allowHosts, "allow-host", "Allowed upstream HTTPS hostname (repeatable)")
	authScheme := fs.String("auth-scheme", "", "Auth scheme for custom connectors: header|bearer|basic|query")
	headerName := fs.String("header-name", "", "Auth header name (for header scheme)")
	headerPrefix := fs.String("header-prefix", "", "Auth header prefix (e.g. 'Key ' or 'Bearer ')")
	queryParam := fs.String("query-param", "", "Query parameter name (for query scheme)")
	var projectIDs multiStringFlag
	fs.Var(&projectIDs, "project", "Restrict connector to project ID (repeatable; omit for all projects)")
	rpm := fs.Int("rpm", 0, "Rate limit in requests per minute")
	dailyLimit := fs.Int("daily-limit", 0, "Daily call limit (UTC)")
	disable := fs.Bool("disable", false, "Create connector in disabled state")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	name := firstNonEmptyStr(*nameFlag, namePos)
	if name == "" && fs.NArg() > 0 {
		name = strings.TrimSpace(fs.Arg(0))
	}
	if name == "" {
		return errors.New("usage: exorig connector add <name> --template fal|openai|replicate|elevenlabs|custom (--secret-stdin | --secret-env VAR | --secret VAL) [flags]")
	}
	tpl := strings.ToLower(strings.TrimSpace(*template))
	if err := validateEnum("--template", tpl, validConnectorTemplates); err != nil {
		return err
	}
	scheme := strings.ToLower(strings.TrimSpace(*authScheme))
	if scheme != "" {
		if err := validateEnum("--auth-scheme", scheme, validConnectorAuthScheme); err != nil {
			return err
		}
	}
	secret, err := readSecretInput(deps, *secretVal, *secretEnv, *secretStdin)
	if err != nil {
		return err
	}
	if secret == "" {
		return errors.New("a secret is required via --secret-stdin, --secret-env VAR, or --secret")
	}

	enabled := !*disable
	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	created, err := client.CreateConnector(ctx, api.CreateConnectorRequest{
		Name:           name,
		Template:       tpl,
		Description:    strings.TrimSpace(*desc),
		Secret:         secret,
		DefaultHost:    strings.TrimSpace(*host),
		AllowedHosts:   normalizeBoardPaths([]string(allowHosts)),
		AuthScheme:     scheme,
		HeaderName:     strings.TrimSpace(*headerName),
		HeaderPrefix:   *headerPrefix,
		QueryParam:     strings.TrimSpace(*queryParam),
		Enabled:        &enabled,
		ProjectIDs:     normalizeBoardPaths([]string(projectIDs)),
		RateLimitRPM:   *rpm,
		DailyCallLimit: *dailyLimit,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, created)
	}
	fmt.Fprintf(deps.Out, "Saved connector %s (template=%s, host=%s, secret=%s, enabled=%v)\n",
		created.Name, created.Template, created.DefaultHost, fallbackStr(created.SecretHint, "••••"), created.Enabled)
	return nil
}

func runConnectorUpdate(ctx context.Context, args []string, deps Dependencies) error {
	name, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("connector update", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	desc := fs.String("desc", "", "Update description")
	host := fs.String("host", "", "Update default upstream HTTPS host")
	var allowHosts multiStringFlag
	fs.Var(&allowHosts, "allow-host", "Replace allowed upstream HTTPS hosts (repeatable)")
	var projectIDs multiStringFlag
	fs.Var(&projectIDs, "project", "Replace allowed project IDs (repeatable)")
	rpm := fs.Int("rpm", -1, "Update requests-per-minute limit")
	dailyLimit := fs.Int("daily-limit", -1, "Update daily call limit")
	enable := fs.Bool("enable", false, "Enable connector")
	disable := fs.Bool("disable", false, "Disable connector")
	rotateStdin := fs.Bool("rotate-secret-stdin", false, "Rotate secret reading from stdin (never echoed)")
	rotateEnv := fs.String("rotate-secret-env", "", "Rotate secret reading from env var (never echoed)")
	secretVal := fs.String("secret", "", "Rotate secret directly")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if name == "" && fs.NArg() > 0 {
		name = strings.TrimSpace(fs.Arg(0))
	}
	if name == "" {
		return errors.New("usage: exorig connector update <name> [--enable|--disable] [--rpm N] [--daily-limit N] [--rotate-secret-stdin|--rotate-secret-env VAR] [--json]")
	}
	if *enable && *disable {
		return errors.New("cannot specify both --enable and --disable")
	}

	explicit := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { explicit[f.Name] = true })

	secret, err := readSecretInput(deps, *secretVal, *rotateEnv, *rotateStdin)
	if err != nil {
		return err
	}

	req := api.UpdateConnectorRequest{
		Secret:       secret,
		DefaultHost:  strings.TrimSpace(*host),
		AllowedHosts: normalizeBoardPaths([]string(allowHosts)),
		ProjectIDs:   normalizeBoardPaths([]string(projectIDs)),
	}
	if explicit["desc"] {
		d := strings.TrimSpace(*desc)
		req.Description = &d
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

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	updated, err := client.UpdateConnector(ctx, name, req)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, updated)
	}
	fmt.Fprintf(deps.Out, "Updated connector %s (enabled=%v, secret=%s, rpm=%d, daily_limit=%d)\n",
		updated.Name, updated.Enabled, fallbackStr(updated.SecretHint, "••••"), updated.RateLimitRPM, updated.DailyCallLimit)
	return nil
}

func runConnectorDelete(ctx context.Context, args []string, deps Dependencies) error {
	name, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("connector delete", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if name == "" && fs.NArg() > 0 {
		name = strings.TrimSpace(fs.Arg(0))
	}
	if name == "" {
		return errors.New("usage: exorig connector delete <name> [--json]")
	}
	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	if err := client.DeleteConnector(ctx, name); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, map[string]any{"name": name, "deleted": true})
	}
	fmt.Fprintf(deps.Out, "Deleted connector %s and revoked its stored secret.\n", name)
	return nil
}

func runConnectorAudit(ctx context.Context, args []string, deps Dependencies) error {
	name, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("connector audit", flag.ContinueOnError)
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
		return errors.New("usage: exorig connector audit <name> [--limit 50] [--json]")
	}
	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	entries, err := client.GetConnectorAudit(ctx, name, *limit)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, map[string]any{"connector": name, "entries": entries})
	}
	if len(entries) == 0 {
		fmt.Fprintf(deps.Out, "No audit events recorded for connector %s yet.\n", name)
		return nil
	}
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "TIMESTAMP\tACTOR\tMETHOD\tHOST\tPATH\tSTATUS\tLATENCY\tBLOCKED")
	for _, e := range entries {
		actor := firstNonEmptyStr(e.WorkerID, e.ActorID, "-")
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%d\t%dms\t%s\n",
			formatShortTimestamp(e.Timestamp), actor, e.Method, e.Host, e.Path, e.Status, e.LatencyMS, fallbackStr(e.BlockedReason, "-"))
	}
	return tw.Flush()
}

func runTool(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("tool requires a subcommand: list | call")
	}
	switch args[0] {
	case "list", "ls":
		return runToolList(ctx, args[1:], deps)
	case "call":
		return runToolCall(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown tool subcommand %q (expected list or call)", args[0])
	}
}

func runToolList(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("tool list", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	// Automatically uses WorkOS session OR worker-scoped EXORIG_BOARD_TOKEN + EXORIG_BOARD_API_URL
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	tools, err := client.ListTools(ctx)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, map[string]any{"tools": tools})
	}
	if len(tools) == 0 {
		fmt.Fprintln(deps.Out, "No authorized external API tools available for this workspace/project.")
		return nil
	}
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "TOOL\tTEMPLATE\tDEFAULT_HOST\tALLOWED_HOSTS\tRPM\tTODAY/DAILY\tDESCRIPTION")
	for _, t := range tools {
		daily := fmt.Sprintf("%d/%d", t.CallsToday, t.DailyCallLimit)
		if t.DailyCallLimit <= 0 {
			daily = fmt.Sprintf("%d/unlim", t.CallsToday)
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%d\t%s\t%s\n",
			t.Name, t.Template, t.DefaultHost, strings.Join(t.AllowedHosts, ","), t.RateLimitRPM, daily, t.Description)
	}
	return tw.Flush()
}

func splitToolCallArgs(args []string) (positionals []string, flagArgs []string) {
	for i := 0; i < len(args); i++ {
		if strings.HasPrefix(args[i], "-") {
			return positionals, args[i:]
		}
		positionals = append(positionals, args[i])
		if len(positionals) == 3 {
			return positionals, args[i+1:]
		}
	}
	return positionals, nil
}

func parseKeyValueHeaders(items []string) (map[string]string, error) {
	if len(items) == 0 {
		return nil, nil
	}
	headers := make(map[string]string, len(items))
	for _, raw := range items {
		k, v, ok := strings.Cut(raw, ":")
		if !ok || strings.TrimSpace(k) == "" {
			return nil, fmt.Errorf("invalid --header %q (expected 'Header-Name: value')", raw)
		}
		headers[strings.TrimSpace(k)] = strings.TrimSpace(v)
	}
	return headers, nil
}

func runToolCall(ctx context.Context, args []string, deps Dependencies) error {
	pos, flagArgs := splitToolCallArgs(args)
	fs := flag.NewFlagSet("tool call", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	host := fs.String("host", "", "Optional target host override (must be in connector allowed_hosts)")
	data := fs.String("data", "", "Optional inline request body (JSON or text)")
	dataFile := fs.String("data-file", "", "Optional file path to read request body from")
	var rawHeaders multiStringFlag
	fs.Var(&rawHeaders, "header", "Optional upstream HTTP header in 'Key: Value' format (repeatable)")
	outputFile := fs.String("output", "", "Optional file path to write response body to")
	asJSON := fs.Bool("json", deps.JSON, "Output structured JSON response")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	for _, extra := range fs.Args() {
		pos = append(pos, extra)
	}
	if len(pos) < 3 {
		return errors.New("usage: exorig tool call <connector> <METHOD> <path> [--host <h>] [--data '<json>' | --data-file <f>] [--header 'K: V'...] [--output <file>] [--json]")
	}
	connector := strings.TrimSpace(pos[0])
	method := strings.ToUpper(strings.TrimSpace(pos[1]))
	path := strings.TrimSpace(pos[2])

	if *data != "" && *dataFile != "" {
		return errors.New("specify either --data or --data-file, not both")
	}
	var body []byte
	if *dataFile != "" {
		b, err := os.ReadFile(*dataFile)
		if err != nil {
			return fmt.Errorf("read --data-file: %w", err)
		}
		body = b
	} else if *data != "" {
		body = []byte(*data)
	}

	headers, err := parseKeyValueHeaders([]string(rawHeaders))
	if err != nil {
		return err
	}

	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	resp, err := client.CallToolProxy(ctx, api.ToolProxyCallRequest{
		Connector:  connector,
		Method:     method,
		Path:       path,
		TargetHost: strings.TrimSpace(*host),
		Headers:    headers,
		Body:       body,
	})
	if err != nil {
		return err
	}

	if outPath := strings.TrimSpace(*outputFile); outPath != "" {
		if err := os.WriteFile(outPath, resp.Body, 0o644); err != nil {
			return fmt.Errorf("write --output %s: %w", outPath, err)
		}
		if *asJSON {
			_ = writeJSON(deps.Out, map[string]any{
				"status":       resp.StatusCode,
				"content_type": resp.ContentType,
				"output_file":  outPath,
				"bytes":        len(resp.Body),
			})
		} else {
			fmt.Fprintf(deps.Out, "HTTP %d · saved %d bytes to %s (%s)\n", resp.StatusCode, len(resp.Body), outPath, fallbackStr(resp.ContentType, "application/octet-stream"))
		}
		if resp.StatusCode >= 400 {
			return fmt.Errorf("tool proxy returned HTTP %d", resp.StatusCode)
		}
		return nil
	}

	if *asJSON {
		payload := map[string]any{
			"status":       resp.StatusCode,
			"content_type": resp.ContentType,
		}
		var parsed any
		if len(bytes.TrimSpace(resp.Body)) > 0 && json.Unmarshal(resp.Body, &parsed) == nil {
			payload["data"] = parsed
		} else {
			payload["body"] = string(resp.Body)
		}
		_ = writeJSON(deps.Out, payload)
	} else if len(resp.Body) > 0 {
		var pretty bytes.Buffer
		if json.Indent(&pretty, bytes.TrimSpace(resp.Body), "", "  ") == nil {
			fmt.Fprintln(deps.Out, pretty.String())
		} else {
			_, _ = deps.Out.Write(resp.Body)
			if resp.Body[len(resp.Body)-1] != '\n' {
				fmt.Fprintln(deps.Out)
			}
		}
	}

	if resp.StatusCode >= 400 {
		return fmt.Errorf("tool proxy returned HTTP %d", resp.StatusCode)
	}
	return nil
}
