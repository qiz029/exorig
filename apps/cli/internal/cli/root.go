package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/exorig/cli/internal/api"
	"github.com/exorig/cli/internal/auth"
	"github.com/exorig/cli/internal/config"
	"github.com/exorig/cli/internal/mcp"
	"github.com/exorig/cli/internal/presets"
	"github.com/exorig/cli/internal/version"
)

var (
	validAgents        = []string{"claude-code", "codex", "antigravity"}
	validWorkerRoles   = []string{"worker", "foreman"}
	validEfforts       = []string{"low", "medium", "high", "max", "xhigh"}
	validDataDiskTypes = []string{"st1", "sc1", "gp3"}
	validOS            = []string{"windows", "linux"}
	validCompute       = []string{"cpu-small", "cpu-large", "gpu-l4", "gpu-a10g"}
	validDisplay       = []string{"headless", "virtual-gui"}
	validPricing       = []string{"spot", "on-demand"}
	validPolicies      = []string{"inline", "git-lfs", "manifest-pointer"}
	validBYOKProviders = []string{"anthropic", "openai", "google"}
	validAuthProviders = []string{config.AuthProviderWorkOS, config.AuthProviderCognito}
	validPresets       = presets.ValidNames()
	validCredAuthModes = []string{"api_key", "oauth_token", "auth_bundle"}
	validProviders     = []string{"auto", "aws-ec2", "modal"}
)

// Dependencies allows injecting IO, env lookup, home dir, HTTP client, session path, and browser launcher in tests.
type Dependencies struct {
	In          io.Reader
	Out         io.Writer
	ErrOut      io.Writer
	SessionPath string
	HTTPClient  *http.Client
	OpenBrowser func(url string) error
	RunCommand  func(ctx context.Context, name string, args ...string) ([]byte, error)
	Now              func() time.Time
	Getenv           func(string) string
	HomeDir          func() (string, error)
	ExecutablePath   string
	Platform         string
	WorkOSAPIBaseURL string
	PollInterval     time.Duration
	RunSkillSync     func(ctx context.Context, exePath string) ([]byte, error)
	IsTTY            func(io.Writer) bool
	JSON             bool
}

func (d *Dependencies) normalize() {
	if d.In == nil {
		d.In = os.Stdin
	}
	if d.Out == nil {
		d.Out = os.Stdout
	}
	if d.ErrOut == nil {
		d.ErrOut = os.Stderr
	}
	if d.OpenBrowser == nil {
		d.OpenBrowser = auth.OpenBrowserURL
	}
	if d.RunCommand == nil {
		d.RunCommand = func(ctx context.Context, name string, args ...string) ([]byte, error) {
			return exec.CommandContext(ctx, name, args...).Output()
		}
	}
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.Getenv == nil {
		d.Getenv = os.Getenv
	}
	if d.HomeDir == nil {
		d.HomeDir = os.UserHomeDir
	}
}

// Execute parses CLI arguments and executes the requested command.
func Execute(ctx context.Context, args []string, deps Dependencies) error {
	deps.normalize()
	// Support global --json flag before or after subcommands (e.g. `exorig --json status` or `exorig status --json`).
	var filtered []string
	for _, a := range args {
		if a == "--json" || a == "-json" || a == "--json=true" {
			deps.JSON = true
			continue
		}
		filtered = append(filtered, a)
	}
	args = filtered
	if len(args) == 0 {
		printUsage(deps.Out)
		return nil
	}

	var cmdErr error
	switch args[0] {
	case "-h", "--help", "help":
		printUsage(deps.Out)
		return nil
	case "version", "--version":
		return runVersion(args[1:], deps)
	case "skill":
		cmdErr = runSkill(args[1:], deps)
	case "upgrade":
		return runUpgrade(ctx, args[1:], deps)
	case "mcp":
		return runMCP(ctx, args[1:], deps)
	case "login":
		cmdErr = runLogin(ctx, args[1:], deps)
	case "whoami":
		cmdErr = runWhoami(ctx, args[1:], deps)
	case "status":
		cmdErr = runStatus(ctx, args[1:], deps)
	case "tenant":
		cmdErr = runTenant(ctx, args[1:], deps)
	case "project":
		cmdErr = runProject(ctx, args[1:], deps)
	case "git":
		cmdErr = runGit(ctx, args[1:], deps)
	case "git-credential":
		return runGitCredential(ctx, args[1:], deps)
	case "credentials", "creds":
		cmdErr = runCredentials(ctx, args[1:], deps)
	case "byok":
		cmdErr = runBYOK(ctx, args[1:], deps)
	case "worker":
		cmdErr = runWorker(ctx, args[1:], deps)
	case "board":
		cmdErr = runBoard(ctx, args[1:], deps)
	case "connector", "connectors":
		cmdErr = runConnector(ctx, args[1:], deps)
	case "tool", "tools":
		cmdErr = runTool(ctx, args[1:], deps)
	case "account":
		cmdErr = runAccount(ctx, args[1:], deps)
	case "showcase":
		cmdErr = runShowcase(ctx, args[1:], deps)
	case "artifact":
		cmdErr = runArtifact(ctx, args[1:], deps)
	case "dcv", "desktop":
		cmdErr = runDCV(ctx, args[1:], deps)
	case "checkpoint":
		cmdErr = runCheckpoint(ctx, args[1:], deps)
	default:
		printUsage(deps.ErrOut)
		return fmt.Errorf("unknown command %q", args[0])
	}

	if cmdErr == nil {
		maybeNotifyUpdate(ctx, args[0], deps)
	}
	return cmdErr
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, `exorig - Multi-Tenant Cloud Agent Workstation CLI

Usage:
  exorig [--json] <command> [subcommand] [flags]

Commands:
  mcp                                  Start stdio Model Context Protocol (MCP) server for coding agents
  login                                Authenticate via unified WorkOS/Cognito OIDC
  whoami                               Show authenticated operator, tenant claim, and onboarding status
  status                               Show tenant realtime budget usage and active workers
  tenant status                        Show tenant profile, monthly budget limit, and concurrency cap
  tenant bootstrap [flags]             Create initial workspace (bootstrap administrator only)
  tenant invite create [flags]         Generate a single-use invite code for a new tenant (admin)
  tenant redeem <code>                 Redeem an invite code to provision/join a tenant
  project list                         List projects and mounted repositories in your workspace
  project create <name> [flags]        Create a new project (--default-image <tag>)
  project update <project-id> [flags]  Update project settings (--default-image <tag>)
  project repo add <project-id> [...]  Attach an external Git repository to a project
  git status                           Show GitHub App installations and PAT fallback status
  git connect [--no-open]              Open the GitHub App installation URL to authorize repos
  git repos                            List private and public GitHub repos accessible to this workspace
  git sync [--from-env VAR|--from-gh]  Upload a Fine-Grained GitHub PAT securely (never prints plaintext)
  credentials list [--provider ...]    List multi-account AI subscriptions & API keys (alias: creds)
  credentials add <claude|codex|antigravity> [flags]  Add a subscription token/bundle or API key
  credentials sync <claude|codex|antigravity> [flags] Sync local subscription credentials securely
  credentials set-default <id>         Mark a saved credential profile as default for its provider
  credentials delete <id>              Remove a saved credential profile
  byok list                            List legacy default BYOK LLM providers (masked last4 only)
  byok set <anthropic|openai|google>   Store/rotate a BYOK API key securely (stdin or --from-env)
  byok delete <anthropic|openai|google> Remove a BYOK API key from tenant Secrets Manager
  worker presets [--json]              List named machine presets, specs, and On-Demand/Spot hourly rates
  worker spawn [flags]                 Provision a cloud worker (--preset 4c8g|8c16g|16c32g|gpu-4c16g|gpu-8c32g|win-gpu-8c32g, --spot, --role worker|foreman)
  worker list                          List tenant workers and their compute state
  worker prompt <worker-id> [flags]    Send a prompt instruction to a running worker (--prompt, --model, --effort)
  worker queue add|list|clear <id>     Manage server-side prompt queue for autonomous multi-turn execution
  worker push [<worker-id>] [flags]    Push committed changes to branch without opening a PR (--branch, --dry-run, --include-dirty, --pr; old behavior: --include-dirty --pr)
  worker logs <worker-id> [flags]      View or stream live worker boot, agent, and snapshot logs (--follow|-f, --tail)
  worker artifacts <worker-id>         List S3 artifacts with preview URLs for a worker
  worker pull-artifact <id> --path <p> Pull a file from worker /workspace or /scratch into S3 artifacts
  worker stop <worker-id>              Snapshot worker state to S3 and stop underlying machine
  worker ttl [<worker-id>] [--json]    Inspect worker TTL deadline & remaining lifetime (auto-auths inside workers)
  worker extend <id> --add-minutes N   Dynamically extend a running worker's max TTL deadline (owner/foreman)
  worker resume <worker-id> [flags]    Restore worker asynchronously (--agent, --model, --effort, --auto-push-branch, --auto-push-pr)
  worker delete <worker-id> [--force]  Safely delete worker (verifies EC2 termination + EBS cleanup; blocks on unpushed commits unless --force|-f)
  artifact list|upload|upload-dir      List or upload artifacts to S3 (auto-auths via EXORIG_BOARD_TOKEN inside workers)
  desktop open <worker-id> [flags]     Open remote desktop session in browser (alias: dcv open)
  dcv open <worker-id> [flags]         Open remote desktop session in browser (--no-browser, --json)
  checkpoint list                      List semantic checkpoints
  checkpoint export <id> [flags]       Export checkpoint to external Git PR branch
  board state|read|wait|watch|post     Per-project append-only event board (auto-auths inside workers)
  board task create|claim|renew|release|submit|review  Atomic leased tasks with VCS revision & lock paths
  board lock acquire|release [flags]   Exclusive path locks for non-mergeable files
  board round start|pause|resume|budget  Manage project rounds and per-round USD spend caps
  connector templates|list|add|update|delete|audit  Manage zero-leak external API tool connectors (owner/foreman)
  tool list [--json]                   List authorized external API tools (auto-auths inside workers)
  tool guide <name> [--json]           Read the usage guide (model discovery, pricing, examples) for a tool
  tool call <name> <METHOD> <path>     Call an external API through the zero-leak tool proxy (auto-auths inside workers)
  tool run <name> <endpoint> [flags]   Submit async tool job, auto-poll via proxy, and optionally download media (--save-dir)
  account overview [--json]            Read-only global machine cap & cross-project board rollups
  showcase status|profile|project|media|release|post  Manage per-tenant public project showcase CMS (https://<handle>.exorig.dev)
  skill install [flags]                Install/sync embedded exorig-setup Skill to agent directories
  skill status                         Check embedded Skill sync status across agent directories
  upgrade [--check] [--version <v>]    Self-upgrade CLI binary (SHA256 verified) and sync Skill
  version                              Print CLI version, commit, platform, and embedded Skill SHA256`)
}

func runLogin(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)

	envAuthProvider := strings.TrimSpace(deps.Getenv("EXORIG_AUTH_PROVIDER"))
	envAuthority := strings.TrimSpace(deps.Getenv("EXORIG_OIDC_AUTHORITY"))
	envClientID := strings.TrimSpace(deps.Getenv("EXORIG_OIDC_CLIENT_ID"))
	envAPIURL := strings.TrimSpace(deps.Getenv("EXORIG_API_URL"))
	if envAPIURL == "" {
		envAPIURL = config.DefaultAPIBaseURL
	}
	envWebURL := strings.TrimSpace(deps.Getenv("EXORIG_WEB_URL"))

	authProvider := fs.String("auth-provider", envAuthProvider, "Auth provider: workos|cognito (auto-discovered from control plane if omitted)")
	authority := fs.String("authority", envAuthority, "OIDC issuer/authority URL (auto-discovered from control plane if omitted)")
	clientID := fs.String("client-id", envClientID, "OIDC public client ID (auto-discovered from control plane if omitted)")
	apiURL := fs.String("api-url", envAPIURL, "ExoRig Control Plane API base URL (default https://api.exorig.dev)")
	webURL := fs.String("web-url", envWebURL, "Optional Web Console URL for /cli-auth approval (auto-discovered if omitted)")
	scopes := fs.String("scopes", "openid profile email", "OAuth2 scopes")
	deviceFlow := fs.Bool("device", false, "Use OAuth2 Device Authorization Flow (default for WorkOS)")
	usePKCE := fs.Bool("pkce", false, "Force localhost PKCE callback flow instead of Device Flow")
	refreshOnly := fs.Bool("refresh", false, "Refresh the existing stored session immediately using its refresh_token")
	noBrowser := fs.Bool("no-browser", false, "Do not attempt to open system browser automatically")

	if err := fs.Parse(args); err != nil {
		return err
	}

	if *refreshOnly {
		refreshed, err := auth.ForceRefreshSession(ctx, deps.SessionPath, deps.HTTPClient, deps.Now(), resolveWorkOSBaseURL(deps))
		if err != nil {
			return err
		}
		if deps.JSON {
			return writeJSON(deps.Out, map[string]any{
				"refreshed":     true,
				"tenant_id":     refreshed.TenantID,
				"email":         refreshed.Email,
				"auth_provider": refreshed.AuthProvider,
				"expires_at":    refreshed.ExpiresAt,
			})
		}
		fmt.Fprintf(deps.Out, "Refreshed session for %s (tenant: %s, expires: %s).\n",
			fallbackStr(refreshed.Email, refreshed.Subject),
			fallbackStr(refreshed.TenantID, "(pending onboarding)"),
			refreshed.ExpiresAt.Format(time.RFC3339))
		return nil
	}

	provVal := strings.ToLower(strings.TrimSpace(*authProvider))
	authVal := strings.TrimSpace(*authority)
	clientVal := strings.TrimSpace(*clientID)
	apiVal := strings.TrimSpace(*apiURL)
	webVal := strings.TrimSpace(*webURL)

	// Auto-discover any auth fields not explicitly set via CLI flags or environment variables.
	// Note: WebConsoleURL remains strictly opt-in via --web-url / EXORIG_WEB_URL so PKCE login
	// routes directly to the real OIDC AuthorizationEndpoint rather than /cli-auth.
	if provVal == "" || authVal == "" || clientVal == "" {
		discovered, discErr := auth.DiscoverControlPlaneAuthConfig(ctx, deps.HTTPClient, apiVal)
		if discErr == nil && discovered != nil {
			if provVal == "" && discovered.AuthProvider != "" {
				provVal = discovered.AuthProvider
			}
			if authVal == "" && discovered.Authority != "" {
				authVal = discovered.Authority
			}
			if clientVal == "" && discovered.ClientID != "" {
				clientVal = discovered.ClientID
			}
		} else if authVal == "" || clientVal == "" {
			return fmt.Errorf("failed to discover auth configuration from %s/api/v1/auth/config: %w (pass --authority and --client-id, or set EXORIG_OIDC_AUTHORITY and EXORIG_OIDC_CLIENT_ID to override)",
				strings.TrimRight(apiVal, "/"), discErr)
		}
	}

	if authVal == "" || clientVal == "" {
		return errors.New("missing OIDC authority or client_id; ensure control plane /api/v1/auth/config is configured or pass --authority and --client-id")
	}
	if provVal != "" {
		if err := validateEnum("--auth-provider", provVal, validAuthProviders); err != nil {
			return err
		}
	}

	resolvedProvider := config.ResolveAuthProvider(provVal, authVal)

	// Default to WorkOS Device Flow unless --pkce is explicitly requested, avoiding
	// localhost redirect_uri mismatches on bare `exorig login`.
	effectiveDeviceFlow := *deviceFlow || (resolvedProvider == config.AuthProviderWorkOS && !*usePKCE)

	workosAPI := strings.TrimSpace(deps.WorkOSAPIBaseURL)
	if workosAPI == "" {
		workosAPI = strings.TrimSpace(deps.Getenv("EXORIG_WORKOS_API_URL"))
	}

	sess, err := auth.Login(ctx, auth.LoginOptions{
		AuthProvider:     resolvedProvider,
		Authority:        authVal,
		ClientID:         clientVal,
		APIBaseURL:       apiVal,
		WebConsoleURL:    webVal,
		WorkOSAPIBaseURL: workosAPI,
		Scopes:           *scopes,
		UseDeviceFlow:    effectiveDeviceFlow,
		NoBrowser:        *noBrowser,
		HTTPClient:       deps.HTTPClient,
		OpenBrowser:      deps.OpenBrowser,
		Out:              deps.Out,
		PollInterval:     deps.PollInterval,
	})
	if err != nil {
		return err
	}

	if err := config.SaveSession(deps.SessionPath, sess); err != nil {
		return err
	}

	path := deps.SessionPath
	if path == "" {
		path, _ = config.DefaultSessionPath()
	}
	fmt.Fprintf(deps.Out, "Authenticated as %s (tenant: %s, provider: %s) via %s.\nSession saved securely to %s\n",
		fallbackStr(sess.Email, sess.Subject), fallbackStr(sess.TenantID, "(pending onboarding)"),
		fallbackStr(sess.AuthProvider, resolvedProvider), sess.AuthFlow, path)
	return nil
}

func runMCP(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("mcp", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	if err := fs.Parse(args); err != nil {
		return err
	}
	srv := mcp.NewServer(mcp.Options{
		ServerVersion:    version.Version,
		SessionPath:      deps.SessionPath,
		HTTPClient:       deps.HTTPClient,
		Now:              deps.Now,
		Getenv:           deps.Getenv,
		HomeDir:          deps.HomeDir,
		WorkOSAPIBaseURL: resolveWorkOSBaseURL(deps),
	})
	return srv.Serve(ctx, deps.In, deps.Out)
}

func resolveWorkOSBaseURL(deps Dependencies) string {
	if v := strings.TrimSpace(deps.WorkOSAPIBaseURL); v != "" {
		return v
	}
	return strings.TrimSpace(deps.Getenv("EXORIG_WORKOS_API_URL"))
}

func runWhoami(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("whoami", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	sess, err := auth.EnsureValidSession(ctx, deps.SessionPath, deps.HTTPClient, deps.Now(), resolveWorkOSBaseURL(deps))
	if err != nil {
		// Fall back to displaying stored session metadata if offline or refresh_token is absent/revoked.
		stored, loadErr := config.LoadSession(deps.SessionPath)
		if loadErr != nil {
			return loadErr
		}
		sess = stored
	}

	needsOnboarding := sess.TenantID == ""
	isAdmin := false
	if !sess.IsExpired(deps.Now()) && sess.APIBaseURL != "" && deps.HTTPClient != nil {
		token := sess.IDToken
		if sess.AuthProvider == config.AuthProviderWorkOS || token == "" {
			token = sess.AccessToken
		}
		client := api.NewClient(sess.APIBaseURL, token, sess.TenantID)
		client.HTTPClient = deps.HTTPClient
		if me, merr := client.GetMe(ctx); merr == nil {
			needsOnboarding = me.NeedsOnboarding
			isAdmin = me.IsAdmin
			if me.TenantID != "" {
				sess.TenantID = me.TenantID
			}
		}
	}

	if *asJSON || deps.JSON {
		return writeJSON(deps.Out, map[string]any{
			"tenant_id":        sess.TenantID,
			"org_id":           sess.OrgID,
			"sub":              sess.Subject,
			"email":            sess.Email,
			"name":             sess.Name,
			"api_base_url":     sess.APIBaseURL,
			"auth_provider":    fallbackStr(sess.AuthProvider, config.AuthProviderCognito),
			"auth_flow":        sess.AuthFlow,
			"needs_onboarding": needsOnboarding,
			"is_admin":         isAdmin,
			"expires_at":       sess.ExpiresAt,
			"expired":          sess.IsExpired(deps.Now()),
		})
	}

	fmt.Fprintf(deps.Out, "Tenant:        %s\n", fallbackStr(sess.TenantID, "(pending onboarding)"))
	if sess.OrgID != "" {
		fmt.Fprintf(deps.Out, "Org ID:        %s\n", sess.OrgID)
	}
	fmt.Fprintf(deps.Out, "Identity:      %s (%s)\n", fallbackStr(sess.Email, "unknown"), fallbackStr(sess.Subject, "n/a"))
	fmt.Fprintf(deps.Out, "Auth Provider: %s\n", fallbackStr(sess.AuthProvider, config.AuthProviderCognito))
	fmt.Fprintf(deps.Out, "Auth Flow:     %s\n", fallbackStr(sess.AuthFlow, "oidc"))
	fmt.Fprintf(deps.Out, "API URL:       %s\n", fallbackStr(sess.APIBaseURL, config.DefaultAPIBaseURL))
	fmt.Fprintf(deps.Out, "Expires At:    %s (expired=%v)\n", sess.ExpiresAt.Format(time.RFC3339), sess.IsExpired(deps.Now()))
	return nil
}

func runStatus(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, sess, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	status, err := client.GetStatus(ctx)
	if err != nil {
		return err
	}

	if *asJSON {
		return writeJSON(deps.Out, status)
	}

	pct := 0.0
	if status.Budget.BudgetUSDMonthly > 0 {
		pct = (status.Budget.SpentUSD / status.Budget.BudgetUSDMonthly) * 100
	}
	stateLabel := "NOMINAL"
	if status.Budget.HardStopTriggered || pct >= 100 {
		stateLabel = "HARD-STOP (100%)"
	} else if pct >= 80 {
		stateLabel = "WARNING (>=80%)"
	}

	fmt.Fprintf(deps.Out, "Tenant:   %s (%s)\n", fallbackStr(status.TenantID, sess.TenantID), fallbackStr(sess.Email, sess.Subject))
	fmt.Fprintf(deps.Out, "Budget:   %s / %s (%.1f%%) [%s]\n",
		formatUSD(status.Budget.SpentUSD), formatUSD(status.Budget.BudgetUSDMonthly), pct, stateLabel)
	fmt.Fprintf(deps.Out, "Machines: %d / %d running\n\n", status.Budget.RunningMachines, status.Budget.MaxConcurrentMachines)

	return renderWorkersTable(deps.Out, status.Workers)
}

func runTenant(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("tenant requires a subcommand: status | bootstrap | invite | redeem")
	}
	switch args[0] {
	case "status":
		return runTenantStatus(ctx, args[1:], deps)
	case "bootstrap":
		return runTenantBootstrap(ctx, args[1:], deps)
	case "invite":
		if len(args) < 2 || args[1] != "create" {
			return errors.New("usage: exorig tenant invite create [--budget 150] [--max-workers 4]")
		}
		return runTenantInviteCreate(ctx, args[2:], deps)
	case "redeem":
		return runTenantRedeem(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown tenant subcommand %q (expected status, bootstrap, invite, or redeem)", args[0])
	}
}

func runTenantBootstrap(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("tenant bootstrap", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	name := fs.String("name", "My ExoRig Workspace", "Workspace display name")
	budget := fs.Float64("budget", 150, "Monthly USD budget limit")
	maxWorkers := fs.Int("max-workers", 4, "Maximum concurrent machines")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *budget <= 0 {
		return errors.New("--budget must be greater than 0")
	}
	if *maxWorkers <= 0 {
		return errors.New("--max-workers must be greater than 0")
	}

	client, sess, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	profile, err := client.BootstrapWorkspace(ctx, api.BootstrapWorkspaceRequest{
		WorkspaceName:         strings.TrimSpace(*name),
		BudgetUSDMonthly:      *budget,
		MaxConcurrentMachines: *maxWorkers,
	})
	if err != nil {
		return err
	}
	if profile.TenantID != "" {
		sess.TenantID = profile.TenantID
		_ = config.SaveSession(deps.SessionPath, sess)
	}
	if *asJSON || deps.JSON {
		return writeJSON(deps.Out, profile)
	}
	fmt.Fprintf(deps.Out, "Bootstrapped workspace %s (%s) budget=$%.2f/mo max_workers=%d\n",
		profile.TenantID, fallbackStr(profile.Name, profile.TenantID), profile.BudgetUSDMonthly, profile.MaxConcurrentMachines)
	return nil
}

func runTenantStatus(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("tenant status", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	profile, err := client.GetTenant(ctx)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, profile)
	}

	spent := profile.SpentUSD
	if spent == 0 && profile.SpentUSDCurrentMonth > 0 {
		spent = profile.SpentUSDCurrentMonth
	}
	pct := 0.0
	if profile.BudgetUSDMonthly > 0 {
		pct = (spent / profile.BudgetUSDMonthly) * 100
	}
	fmt.Fprintf(deps.Out, "Tenant ID:        %s\n", profile.TenantID)
	if profile.Name != "" {
		fmt.Fprintf(deps.Out, "Name:             %s\n", profile.Name)
	}
	fmt.Fprintf(deps.Out, "Role:             %s\n", fallbackStr(profile.Role, "operator"))
	fmt.Fprintf(deps.Out, "Monthly Budget:   %s / %s (%.1f%%)\n", formatUSD(spent), formatUSD(profile.BudgetUSDMonthly), pct)
	fmt.Fprintf(deps.Out, "Concurrent Cap:   %d / %d workers\n", profile.RunningMachines, profile.MaxConcurrentMachines)
	fmt.Fprintf(deps.Out, "Hard-Stop Active: %v\n", profile.HardStopTriggered)
	return nil
}

func runTenantInviteCreate(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("tenant invite create", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	budget := fs.Float64("budget", 150, "Default monthly USD budget limit for invited tenant")
	maxWorkers := fs.Int("max-workers", 4, "Maximum concurrent workers for invited tenant")
	expiresHours := fs.Int("expires-hours", 72, "Invite expiration window in hours")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *budget <= 0 {
		return errors.New("--budget must be greater than 0")
	}
	if *maxWorkers <= 0 {
		return errors.New("--max-workers must be greater than 0")
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	inv, err := client.CreateTenantInvite(ctx, api.CreateInviteRequest{
		BudgetUSDMonthly:      *budget,
		MaxConcurrentMachines: *maxWorkers,
		ExpiresInHours:        *expiresHours,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, inv)
	}

	code := inv.EffectiveCode()
	fmt.Fprintf(deps.Out, "Invite Code:  %s\n", code)
	fmt.Fprintf(deps.Out, "Budget Cap:   $%.2f/mo\n", inv.BudgetUSDMonthly)
	fmt.Fprintf(deps.Out, "Max Workers:  %d\n", inv.MaxConcurrentMachines)
	if inv.ExpiresAt != "" {
		fmt.Fprintf(deps.Out, "Expires At:   %s\n", inv.ExpiresAt)
	}
	fmt.Fprintf(deps.Out, "Share cmd:    exorig tenant redeem %s\n", code)
	return nil
}

func runTenantRedeem(ctx context.Context, args []string, deps Dependencies) error {
	code, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("tenant redeem", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	tenantName := fs.String("name", "", "Optional display name for the new tenant")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if code == "" && fs.NArg() > 0 {
		code = fs.Arg(0)
	}
	code = strings.TrimSpace(code)
	if code == "" {
		return errors.New("usage: exorig tenant redeem <invite-code>")
	}

	client, sess, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.RedeemInvite(ctx, api.RedeemInviteRequest{
		Code:       code,
		TenantName: *tenantName,
	})
	if err != nil {
		return err
	}

	// Update stored session tenant_id locally and instruct user to refresh JWT via `exorig login`
	if res.TenantID != "" {
		sess.TenantID = res.TenantID
		_ = config.SaveSession(deps.SessionPath, sess)
	}

	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Redeemed invite! Assigned tenant=%s role=%s\n", res.TenantID, fallbackStr(res.Role, "operator"))
	fmt.Fprintln(deps.Out, "Run `exorig login` to refresh your OIDC JWT with the new custom:tenant_id claim.")
	return nil
}

func runBYOK(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("byok requires a subcommand: list | set | delete")
	}
	switch args[0] {
	case "list":
		return runBYOKList(ctx, args[1:], deps)
	case "set":
		return runBYOKSet(ctx, args[1:], deps)
	case "delete":
		return runBYOKDelete(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown byok subcommand %q (expected list, set, or delete)", args[0])
	}
}

func runBYOKList(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("byok list", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	items, err := client.ListBYOK(ctx)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, items)
	}

	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "PROVIDER\tSTATUS\tMASKED_KEY\tUPDATED_AT")
	for _, it := range items {
		status := "not-configured"
		masked := "-"
		if it.Configured {
			status = "configured"
			masked = "••••" + fallbackStr(it.Last4, "****")
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n", it.Provider, status, masked, fallbackStr(it.UpdatedAt, "-"))
	}
	return tw.Flush()
}

func runBYOKSet(ctx context.Context, args []string, deps Dependencies) error {
	provider, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("byok set", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	fromEnv := fs.String("from-env", "", "Read API key securely from the named environment variable")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if provider == "" && fs.NArg() > 0 {
		provider = fs.Arg(0)
	}
	provider = strings.ToLower(strings.TrimSpace(provider))
	if provider == "" {
		return errors.New("usage: exorig byok set <anthropic|openai|google> [--from-env ENV_VAR]")
	}
	if err := validateEnum("provider", provider, validBYOKProviders); err != nil {
		return err
	}

	var apiKey string
	if *fromEnv != "" {
		apiKey = strings.TrimSpace(deps.Getenv(*fromEnv))
		if apiKey == "" {
			return fmt.Errorf("environment variable %s is unset or empty", *fromEnv)
		}
	} else {
		var err error
		apiKey, err = ReadSecret(deps.In, deps.ErrOut, fmt.Sprintf("Enter %s API key (hidden): ", provider))
		if err != nil {
			return err
		}
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.SetBYOK(ctx, provider, apiKey)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Stored %s BYOK credential in tenant Secrets Manager (masked: ••••%s)\n",
		fallbackStr(res.Provider, provider), fallbackStr(res.Last4, "****"))
	return nil
}

func runBYOKDelete(ctx context.Context, args []string, deps Dependencies) error {
	provider, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("byok delete", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if provider == "" && fs.NArg() > 0 {
		provider = fs.Arg(0)
	}
	provider = strings.ToLower(strings.TrimSpace(provider))
	if provider == "" {
		return errors.New("usage: exorig byok delete <anthropic|openai|google>")
	}
	if err := validateEnum("provider", provider, validBYOKProviders); err != nil {
		return err
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	if err := client.DeleteBYOK(ctx, provider); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, map[string]any{"provider": provider, "configured": false})
	}
	fmt.Fprintf(deps.Out, "Deleted %s BYOK credential from tenant vault.\n", provider)
	return nil
}

func runWorker(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("worker requires a subcommand: spawn | list | inspect | prompt | interrupt | steer | wait | watch | queue | push | sync | logs | artifacts | pull-artifact | pull-artifacts | stop | resume | delete")
	}
	switch args[0] {
	case "presets":
		return runWorkerPresets(args[1:], deps)
	case "spawn":
		return runWorkerSpawn(ctx, args[1:], deps)
	case "list":
		return runWorkerList(ctx, args[1:], deps)
	case "inspect":
		return runWorkerInspect(ctx, args[1:], deps)
	case "prompt":
		return runWorkerPrompt(ctx, args[1:], deps)
	case "interrupt":
		return runWorkerInterrupt(ctx, args[1:], deps)
	case "steer":
		return runWorkerSteer(ctx, args[1:], deps)
	case "wait":
		return runWorkerWait(ctx, args[1:], deps)
	case "watch":
		return runWorkerWatch(ctx, args[1:], deps)
	case "queue":
		return runWorkerQueue(ctx, args[1:], deps)
	case "push":
		return runWorkerPush(ctx, args[1:], deps)
	case "sync":
		return runWorkerSync(ctx, args[1:], deps)
	case "logs":
		return runWorkerLogs(ctx, args[1:], deps)
	case "artifacts":
		return runWorkerArtifacts(ctx, args[1:], deps)
	case "pull-artifact":
		return runWorkerPullArtifact(ctx, args[1:], deps)
	case "pull-artifacts":
		return runWorkerPullArtifacts(ctx, args[1:], deps)
	case "stop":
		return runWorkerStop(ctx, args[1:], deps)
	case "ttl":
		return runWorkerTTL(ctx, args[1:], deps)
	case "extend":
		return runWorkerExtend(ctx, args[1:], deps)
	case "resume":
		return runWorkerResume(ctx, args[1:], deps)
	case "delete":
		return runWorkerDelete(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown worker subcommand %q (expected presets, spawn, list, inspect, prompt, interrupt, steer, wait, watch, queue, push, sync, logs, artifacts, pull-artifact, pull-artifacts, stop, ttl, extend, resume, or delete)", args[0])
	}
}

func runWorkerPresets(args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("worker presets", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, map[string]any{
			"presets": presets.Canonical,
		})
	}
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "PRESET\tALIASES\tOS\tSPEC\tGPU\tON-DEMAND\tSPOT\tRECOMMENDED USE")
	for _, p := range presets.Canonical {
		aliasStr := "-"
		if len(p.Aliases) > 0 {
			aliasStr = strings.Join(p.Aliases, ",")
		}
		gpuStr := fallbackStr(p.GPU, "-")
		spotStr := "-"
		if p.SpotSupported && p.SpotUSDPerHr > 0 {
			spotStr = fmt.Sprintf("~$%.2f/h", p.SpotUSDPerHr)
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%dc / %dGB\t%s\t$%.2f/h\t%s\t%s\n",
			p.Name, aliasStr, p.OS, p.VCPU, p.MemoryGB, gpuStr, p.OnDemandUSDPerHr, spotStr, p.RecommendedUse)
	}
	return tw.Flush()
}

func runWorkerSpawn(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("worker spawn", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)

	projectID := fs.String("project", "", "Optional project ID to associate this worker with")
	agent := fs.String("agent", "claude-code", "Agent adapter: claude-code|codex|antigravity")
	role := fs.String("role", "worker", "Worker role: worker|foreman (foreman is owner-only cloud coordinator)")
	preset := fs.String("preset", "", "Machine preset: 4c8g|8c16g|16c32g|gpu-4c16g|gpu-8c32g|win-gpu-8c32g (aliases: code-cpu|gpu-render|desktop-gpu)")
	credentialID := fs.String("credential", "auto", "Credential profile ID or 'auto' (load-balance across accounts)")
	provider := fs.String("provider", "auto", "Compute provider: auto|aws-ec2|modal")
	objective := fs.String("objective", "", "Optional initial objective/prompt for the worker")
	model := fs.String("model", "", "Optional model override for the selected agent (e.g. claude-opus-4-7, gpt-5.4)")
	effort := fs.String("effort", "", "Optional reasoning effort: low|medium|high|max|xhigh")
	autoPushBranch := fs.String("auto-push-branch", "", "Optional Git branch to automatically push after each completed turn")
	autoPushCommittedOnly := fs.Bool("auto-push-committed-only", true, "When auto-pushing, push only already-committed changes (default: true; pass --auto-push-committed-only=false to include dirty files)")
	autoPushPR := fs.Bool("auto-push-pr", false, "Automatically open a GitHub Pull Request on auto-push (default: false)")
	autoPushInterval := fs.Int("auto-push-interval", -1, "Optional periodic auto-push interval in minutes when --auto-push-branch is set (default 15, 0 to disable)")
	autoArtifactsDir := fs.String("auto-artifacts-dir", "", "Optional container directory to automatically collect artifacts from after each completed turn")
	round := fs.Int("round", 0, "Optional board round number to bind this worker to for round spend tracking")
	osName := fs.String("os", "", "Machine OS: windows|linux")
	compute := fs.String("compute", "", "Compute tier: cpu-small|cpu-large|gpu-l4|gpu-a10g")
	display := fs.String("display", "", "Display mode: headless|virtual-gui")
	pricing := fs.String("pricing", "", "Pricing mode: on-demand|spot (default: on-demand)")
	spot := fs.Bool("spot", false, "Shorthand for --pricing spot (~60% cheaper on Linux presets)")
	name := fs.String("name", "", "Optional worker name")
	imageRef := fs.String("image", "", "Optional custom container/environment image reference (e.g. ECR or registry tag)")
	imageID := fs.String("image-id", "", "Alias for --image (optional container/AMI image reference)")
	vcpu := fs.Int("vcpu", 4, "CPU core count for cloud worker (default 4; supports 4/8/16, range 1..16)")
	memoryGB := fs.Int("memory-gb", 0, "Optional RAM allocation in GiB (range 1..64)")
	diskGB := fs.Int("disk-gb", 0, "Optional persistent root disk size in GiB for AWS EC2 (150..2000; default 150)")
	dataDiskGB := fs.Int("data-disk-gb", 0, "Optional persistent D: data disk size in GiB for AWS EC2 (0 or 125..4096)")
	dataDiskType := fs.String("data-disk-type", "st1", "Persistent D: data disk EBS volume type: st1|sc1|gp3")
	scratchNVMe := fs.Bool("scratch-nvme", false, "Attach local NVMe scratch disk")
	ttlIdle := fs.Int("ttl-idle", 20, "Idle timeout in minutes")
	ttlMax := fs.Int("ttl-max", 240, "Max lifetime in minutes")
	noWait := fs.Bool("no-wait", false, "Return immediately while worker boots asynchronously")
	waitTimeout := fs.Duration("wait-timeout", 5*time.Minute, "Maximum time to wait for an async booting worker to reach running state")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")

	if err := fs.Parse(args); err != nil {
		return err
	}

	explicit := map[string]bool{}
	fs.Visit(func(f *flag.Flag) {
		explicit[f.Name] = true
	})

	resolvedOS := *osName
	resolvedCompute := *compute
	resolvedDisplay := *display
	resolvedScratch := *scratchNVMe
	resolvedVCPU := *vcpu
	resolvedMemoryGB := *memoryGB
	if strings.TrimSpace(*preset) != "" {
		p, ok := presets.Lookup(*preset)
		if !ok {
			return fmt.Errorf("invalid value %q for --preset (allowed: %s)", *preset, strings.Join(validPresets, ", "))
		}
		if resolvedOS == "" {
			resolvedOS = p.OS
		}
		if resolvedCompute == "" {
			resolvedCompute = p.Compute
		}
		if resolvedDisplay == "" {
			resolvedDisplay = p.Display
		}
		if !explicit["scratch-nvme"] && p.ScratchNVMe {
			resolvedScratch = true
		}
		if !explicit["vcpu"] && p.VCPU > 0 {
			resolvedVCPU = p.VCPU
		}
		if !explicit["memory-gb"] && p.MemoryGB > 0 {
			resolvedMemoryGB = p.MemoryGB
		}
	}
	if resolvedOS == "" {
		resolvedOS = "linux"
	}
	if resolvedCompute == "" {
		resolvedCompute = "cpu-small"
	}
	if resolvedDisplay == "" {
		resolvedDisplay = "headless"
	}
	resolvedPricing := strings.ToLower(strings.TrimSpace(*pricing))
	if *spot {
		if resolvedPricing != "" && resolvedPricing != "spot" {
			return errors.New("cannot combine --spot with --pricing " + resolvedPricing)
		}
		resolvedPricing = "spot"
	}
	if resolvedPricing == "" {
		resolvedPricing = "on-demand"
	}

	if err := validateEnum("--agent", *agent, validAgents); err != nil {
		return err
	}
	resolvedRole := strings.ToLower(strings.TrimSpace(*role))
	if resolvedRole == "" {
		resolvedRole = "worker"
	}
	if err := validateEnum("--role", resolvedRole, validWorkerRoles); err != nil {
		return err
	}
	if err := validateEnum("--os", resolvedOS, validOS); err != nil {
		return err
	}
	if err := validateEnum("--compute", resolvedCompute, validCompute); err != nil {
		return err
	}
	if err := validateEnum("--display", resolvedDisplay, validDisplay); err != nil {
		return err
	}
	if err := validateEnum("--pricing", resolvedPricing, validPricing); err != nil {
		return err
	}
	if err := validateEnum("--provider", *provider, validProviders); err != nil {
		return err
	}
	if ef := strings.TrimSpace(*effort); ef != "" {
		if err := validateEnum("--effort", ef, validEfforts); err != nil {
			return err
		}
	}
	if resolvedVCPU < 1 || resolvedVCPU > 16 {
		return fmt.Errorf("invalid value %d for --vcpu (allowed range: 1..16, recommended: 4, 8, or 16)", resolvedVCPU)
	}
	if resolvedMemoryGB < 0 || resolvedMemoryGB > 64 {
		return fmt.Errorf("invalid value %d for --memory-gb (allowed range: 1..64)", resolvedMemoryGB)
	}
	if *diskGB != 0 && (*diskGB < 150 || *diskGB > 2000) {
		return fmt.Errorf("invalid value %d for --disk-gb (allowed range: 150..2000)", *diskGB)
	}
	if *dataDiskGB != 0 && (*dataDiskGB < 125 || *dataDiskGB > 4096) {
		return fmt.Errorf("invalid value %d for --data-disk-gb (allowed: 0 or 125..4096)", *dataDiskGB)
	}
	if *autoPushInterval < -1 || *autoPushInterval > 1440 {
		return fmt.Errorf("invalid value %d for --auto-push-interval (allowed: 0..1440 minutes)", *autoPushInterval)
	}
	var resolvedAutoPushInterval *int
	if *autoPushInterval >= 0 {
		v := *autoPushInterval
		resolvedAutoPushInterval = &v
	}
	resolvedDataDiskType := strings.TrimSpace(*dataDiskType)
	if *dataDiskGB > 0 {
		if resolvedDataDiskType == "" {
			resolvedDataDiskType = "st1"
		}
		if err := validateEnum("--data-disk-type", resolvedDataDiskType, validDataDiskTypes); err != nil {
			return err
		}
	} else {
		resolvedDataDiskType = ""
	}

	client, usedBoardToken, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}

	resolvedProjectID := strings.TrimSpace(*projectID)
	if resolvedProjectID == "" && usedBoardToken {
		resolvedProjectID = strings.TrimSpace(deps.Getenv("EXORIG_PROJECT_ID"))
	}

	resolvedImage := strings.TrimSpace(*imageRef)
	if resolvedImage == "" {
		resolvedImage = strings.TrimSpace(*imageID)
	}

	worker, err := client.SpawnWorker(ctx, api.SpawnWorkerRequest{
		ProjectID:      resolvedProjectID,
		Name:           *name,
		Agent:          *agent,
		Role:           resolvedRole,
		CredentialID:   strings.TrimSpace(*credentialID),
		Provider:       *provider,
		Objective:               strings.TrimSpace(*objective),
		Model:                   strings.TrimSpace(*model),
		Effort:                  strings.TrimSpace(*effort),
		AutoPushBranch:          strings.TrimSpace(*autoPushBranch),
		AutoPushCommittedOnly:   *autoPushCommittedOnly,
		AutoPushIncludeDirty:    explicit["auto-push-committed-only"] && !*autoPushCommittedOnly,
		AutoPushCreatePR:        *autoPushPR,
		AutoPushIntervalMinutes: resolvedAutoPushInterval,
		AutoCollectArtifactsDir: strings.TrimSpace(*autoArtifactsDir),
		Round:                   *round,
		Async:                   true,
		OS:             resolvedOS,
		Compute:        resolvedCompute,
		Display:        resolvedDisplay,
		Pricing:        resolvedPricing,
		ImageID:        resolvedImage,
		VCPU:                  resolvedVCPU,
		MemoryGB:              resolvedMemoryGB,
		RootDiskGB:            *diskGB,
		DataDiskGB:            *dataDiskGB,
		DataDiskType:          resolvedDataDiskType,
		ScratchNVMe:           resolvedScratch,
		TTLIdleMinutes: *ttlIdle,
		TTLMaxMinutes:  *ttlMax,
	})
	if err != nil {
		return err
	}

	if !*noWait && worker.State == "booting" {
		fmt.Fprintf(deps.ErrOut, "Worker %s booting (waiting up to %s; safe to Ctrl-C without stopping)...\n",
			worker.WorkerID, waitTimeout.String())
		pollInterval := deps.PollInterval
		if pollInterval <= 0 {
			pollInterval = 3 * time.Second
		}
		deadline := time.Now().Add(*waitTimeout)
		for worker.State == "booting" {
			if time.Now().After(deadline) {
				fmt.Fprintf(deps.ErrOut, "Worker %s is still booting (phase=%s). Do NOT re-run spawn; check status with: exorig worker list\n",
					worker.WorkerID, fallbackStr(worker.BootPhase, "provisioning_machine"))
				break
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(pollInterval):
			}
			polled, perr := client.GetWorker(ctx, worker.WorkerID)
			if perr != nil {
				continue
			}
			worker = polled
			if worker.ErrorMessage != "" {
				return fmt.Errorf("worker %s failed to boot: %s", worker.WorkerID, worker.ErrorMessage)
			}
			if worker.State == "stopped" || worker.State == "failed" {
				return fmt.Errorf("worker %s stopped while booting (phase=%s)", worker.WorkerID, fallbackStr(worker.BootPhase, "unknown"))
			}
		}
	}

	if *asJSON {
		return writeJSON(deps.Out, worker)
	}
	fmt.Fprintf(deps.Out, "Spawned worker %s (%s) role=%s agent=%s os=%s compute=%s display=%s state=%s\n",
		worker.WorkerID, fallbackStr(worker.Name, worker.WorkerID), fallbackStr(worker.Role, resolvedRole), worker.Agent,
		worker.Spec.OS, worker.Spec.Compute, worker.Spec.Display, worker.State)
	return nil
}

func runWorkerList(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("worker list", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Optional project ID filter")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, usedBoardToken, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	resolvedProjectID := strings.TrimSpace(*projectID)
	if resolvedProjectID == "" && usedBoardToken {
		resolvedProjectID = strings.TrimSpace(deps.Getenv("EXORIG_PROJECT_ID"))
	}
	workers, err := client.ListWorkersByProject(ctx, resolvedProjectID)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, workers)
	}
	return renderWorkersTable(deps.Out, workers)
}

func runWorkerInspect(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker inspect", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	workerID = strings.TrimSpace(workerID)
	if workerID == "" {
		return errors.New("usage: exorig worker inspect <worker-id> [--json]")
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	wk, err := client.GetWorker(ctx, workerID)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, wk)
	}
	prov := wk.ActualProvider
	if prov == "" {
		prov = fallbackStr(wk.Spec.Provider, "auto")
	}
	fmt.Fprintf(deps.Out, "Worker:      %s (%s)\n", wk.WorkerID, fallbackStr(wk.Name, wk.WorkerID))
	fmt.Fprintf(deps.Out, "Role:        %s\n", fallbackStr(wk.Role, "worker"))
	fmt.Fprintf(deps.Out, "State:       %s\n", formatWorkerStateLabel(wk.State))
	fmt.Fprintf(deps.Out, "Provider:    %s (%s)\n", prov, fallbackStr(wk.InstanceType, wk.Spec.Compute))
	fmt.Fprintf(deps.Out, "Rate:        %s\n", formatWorkerHourlyRate(*wk))
	fmt.Fprintf(deps.Out, "Agent:       %s (model=%s, effort=%s)\n", wk.Agent, fallbackStr(wk.Model, "default"), fallbackStr(wk.Effort, "default"))
	fmt.Fprintf(deps.Out, "Spec:        os=%s compute=%s display=%s pricing=%s\n", wk.Spec.OS, wk.Spec.Compute, wk.Spec.Display, fallbackStr(wk.Spec.Pricing, "on-demand"))
	fmt.Fprintf(deps.Out, "Snapshots:   #%d (est. cost %s)\n", wk.SnapshotSeq, formatUSD(wk.EstimatedCostUSD))
	if wk.DeadlineAt != "" {
		rem := formatRemainingTTL(wk.DeadlineAt, deps.Now())
		warnSuffix := ""
		if wk.TTLWarningSentAt != "" {
			warnSuffix = " [15m warning sent]"
		}
		fmt.Fprintf(deps.Out, "Deadline:    %s (%s remaining)%s\n", wk.DeadlineAt, rem, warnSuffix)
	}
	if wk.AutoPushBranch != "" {
		intervalStr := "15m (default)"
		if wk.AutoPushIntervalMinutes != nil {
			if *wk.AutoPushIntervalMinutes == 0 {
				intervalStr = "disabled"
			} else {
				intervalStr = fmt.Sprintf("%dm", *wk.AutoPushIntervalMinutes)
			}
		}
		fmt.Fprintf(deps.Out, "Auto-Push:   %s (interval=%s, committed_only=%v, create_pr=%v)\n", wk.AutoPushBranch, intervalStr, wk.AutoPushCommittedOnly, wk.AutoPushCreatePR)
	}
	if wk.LastPushStatus != "" {
		pushLine := wk.LastPushStatus
		if wk.LastPushedBranch != "" {
			pushLine += " (" + wk.LastPushedBranch + ")"
		}
		if wk.LastPushError != "" {
			pushLine += " — " + wk.LastPushError
		}
		fmt.Fprintf(deps.Out, "Last Push:   %s\n", pushLine)
	}
	if wk.ErrorMessage != "" {
		fmt.Fprintf(deps.Out, "Error:       %s\n", wk.ErrorMessage)
	}
	return nil
}

func runWorkerTTL(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker ttl", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	workerID = firstNonEmptyStr(workerID, deps.Getenv("EXORIG_WORKER_ID"))
	if workerID == "" {
		return errors.New("usage: exorig worker ttl [<worker-id>] [--json] (defaults to EXORIG_WORKER_ID inside cloud workers)")
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.GetWorkerTTL(ctx, workerID)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	warnStr := ""
	if res.WarningSent {
		warnStr = " [WARNING: <=15m remaining]"
	}
	fmt.Fprintf(deps.Out, "Sandbox %s · Deadline: %s · Remaining: %dm (%ds) · Max TTL: %dm · Idle TTL: %dm%s\n",
		res.WorkerID, fallbackStr(res.DeadlineAt, "-"), res.RemainingMinutes, res.RemainingSeconds,
		res.TTLMaxMinutes, res.TTLIdleMinutes, warnStr)
	if len(res.ActiveTaskLeases) > 0 {
		fmt.Fprintf(deps.Out, "Active Task Leases (%d):\n", len(res.ActiveTaskLeases))
		tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
		fmt.Fprintln(tw, "TASK_ID\tROUND\tLEASE_EXPIRES\tREMAINING\tTITLE")
		for _, lease := range res.ActiveTaskLeases {
			fmt.Fprintf(tw, "%s\t#%d\t%s\t%ds\t%s\n",
				lease.TaskID, lease.Round, fallbackStr(lease.LeaseExpiresAt, "-"), lease.RemainingSeconds, fallbackStr(lease.Title, "-"))
		}
		return tw.Flush()
	}
	return nil
}

func runWorkerExtend(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker extend", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	addMinutes := fs.Int("add-minutes", 0, "Minutes to add to the worker's deadline (15..1440)")
	ttlMax := fs.Int("ttl-max", 0, "Optional new total max TTL in minutes")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	workerID = strings.TrimSpace(workerID)
	if workerID == "" || (*addMinutes <= 0 && *ttlMax <= 0) {
		return errors.New("usage: exorig worker extend <worker-id> --add-minutes <N> [--ttl-max <M>] [--json]")
	}
	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.ExtendWorkerTTL(ctx, workerID, api.ExtendWorkerTTLRequest{
		AddMinutes:    *addMinutes,
		TTLMaxMinutes: *ttlMax,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Extended worker %s · New deadline: %s (%dm remaining, max=%dm)\n",
		res.WorkerID, fallbackStr(res.DeadlineAt, "-"), res.RemainingMinutes, res.TTLMaxMinutes)
	return nil
}

func formatRemainingTTL(deadlineAt string, now time.Time) string {
	t, err := time.Parse(time.RFC3339, strings.TrimSpace(deadlineAt))
	if err != nil {
		return "-"
	}
	d := t.Sub(now)
	if d <= 0 {
		return "0m"
	}
	mins := int(d.Minutes())
	if mins >= 60 {
		return fmt.Sprintf("%dh%02dm", mins/60, mins%60)
	}
	return fmt.Sprintf("%dm", mins)
}

func runWorkerInterrupt(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker interrupt", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	workerID = strings.TrimSpace(workerID)
	if workerID == "" {
		return errors.New("usage: exorig worker interrupt <worker-id> [--json]")
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.InterruptWorker(ctx, workerID)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	if res.Interrupted {
		fmt.Fprintf(deps.Out, "Interrupted active turn on worker %s (active_turn=%v, queue_depth=%d)\n",
			res.WorkerID, res.ActiveTurn, res.QueueDepth)
	} else {
		fmt.Fprintf(deps.Out, "No active turn to interrupt on worker %s (queue_depth=%d)\n",
			res.WorkerID, res.QueueDepth)
	}
	return nil
}

func runWorkerSteer(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	var promptPositional string
	if workerID != "" && len(flagArgs) > 0 && len(flagArgs[0]) > 0 && flagArgs[0][0] != '-' {
		promptPositional = flagArgs[0]
		flagArgs = flagArgs[1:]
	}
	fs := flag.NewFlagSet("worker steer", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	promptFlag := fs.String("prompt", "", "New instruction to steer the worker toward immediately")
	model := fs.String("model", "", "Optional model override")
	effort := fs.String("effort", "", "Optional reasoning effort: low|medium|high|max|xhigh")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
		if fs.NArg() > 1 && promptPositional == "" {
			promptPositional = strings.Join(fs.Args()[1:], " ")
		}
	} else if promptPositional == "" && fs.NArg() > 0 {
		promptPositional = strings.Join(fs.Args(), " ")
	}
	workerID = strings.TrimSpace(workerID)
	prompt := strings.TrimSpace(*promptFlag)
	if prompt == "" {
		prompt = strings.TrimSpace(promptPositional)
	}
	if workerID == "" || prompt == "" {
		return errors.New(`usage: exorig worker steer <worker-id> "<prompt>" [--model <id>] [--effort <level>] [--json]`)
	}
	if ef := strings.TrimSpace(*effort); ef != "" {
		if err := validateEnum("--effort", ef, validEfforts); err != nil {
			return err
		}
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.SteerWorker(ctx, workerID, api.SteerWorkerRequest{
		Prompt: prompt,
		Model:  strings.TrimSpace(*model),
		Effort: strings.TrimSpace(*effort),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	if res.QueuedNext {
		fmt.Fprintf(deps.Out, "Interrupted current turn and prioritized steer prompt at head of queue on worker %s (queue_depth=%d)\n",
			res.WorkerID, res.QueueDepth)
		return nil
	}
	fmt.Fprintf(deps.Out, "Steered worker %s (interrupted=%v, stop_reason=%s)\n",
		res.WorkerID, res.Interrupted, fallbackStr(res.StopReason, "dispatched"))
	if res.Output != "" {
		fmt.Fprintln(deps.Out, res.Output)
	} else if res.Summary != "" {
		fmt.Fprintln(deps.Out, res.Summary)
	}
	return nil
}

func runWorkerWait(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker wait", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	totalTimeout := fs.Duration("timeout", 30*time.Minute, "Maximum total time to wait across chunked polls (e.g. 30m, 5m)")
	includeQueue := fs.Bool("all", false, "Wait until the active turn AND all queued prompts finish")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	workerID = strings.TrimSpace(workerID)
	if workerID == "" {
		return errors.New("usage: exorig worker wait <worker-id> [--timeout 30m] [--all] [--json]")
	}
	if *totalTimeout <= 0 {
		return errors.New("--timeout must be greater than 0")
	}

	started := deps.Now()
	deadline := started.Add(*totalTimeout)
	var lastResp *api.WaitWorkerResponse

	for {
		remaining := deadline.Sub(deps.Now())
		if remaining <= 0 {
			if lastResp == nil {
				lastResp = &api.WaitWorkerResponse{WorkerID: workerID, TimedOut: true}
			}
			lastResp.TimedOut = true
			lastResp.ElapsedMS = deps.Now().Sub(started).Milliseconds()
			if *asJSON {
				_ = writeJSON(deps.Out, lastResp)
			} else {
				fmt.Fprintf(deps.Out, "Timed out waiting for worker %s after %s (state=%s, active_turn=%v, queue_depth=%d)\n",
					workerID, totalTimeout.String(), fallbackStr(lastResp.State, "unknown"), lastResp.ActiveTurn, lastResp.QueueDepth)
			}
			return fmt.Errorf("timed out waiting for worker %s after %s", workerID, totalTimeout.String())
		}

		chunkSec := 45
		if remSec := int(remaining.Seconds()); remSec < chunkSec {
			chunkSec = remSec
		}
		if chunkSec < 1 {
			chunkSec = 1
		}

		// Refresh authenticated client per chunk so short-lived tokens rotate seamlessly.
		client, _, err := loadWorkerClient(ctx, deps)
		if err != nil {
			return err
		}
		resp, err := client.WaitWorker(ctx, workerID, chunkSec, *includeQueue)
		if err != nil {
			return err
		}
		lastResp = resp
		if !resp.TimedOut {
			break
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}
	}

	if *asJSON {
		if err := writeJSON(deps.Out, lastResp); err != nil {
			return err
		}
	} else {
		fmt.Fprintf(deps.Out, "Worker %s finished (state=%s, status=%s, queue_depth=%d, elapsed=%dms)\n",
			lastResp.WorkerID, fallbackStr(lastResp.State, "running"),
			fallbackStr(lastResp.LastTurnStatus, "completed"), lastResp.QueueDepth, lastResp.ElapsedMS)
		if lastResp.LastResultSummary != "" {
			fmt.Fprintf(deps.Out, "Summary: %s\n", lastResp.LastResultSummary)
		}
		if lastResp.LastPushedBranch != "" {
			fmt.Fprintf(deps.Out, "Branch:  %s\n", lastResp.LastPushedBranch)
		}
		if lastResp.LastPRURL != "" {
			fmt.Fprintf(deps.Out, "PR:      %s\n", lastResp.LastPRURL)
		}
	}

	statusLower := strings.ToLower(strings.TrimSpace(lastResp.LastTurnStatus))
	if lastResp.State == "unreachable" || statusLower == "failed" || statusLower == "error" {
		return fmt.Errorf("worker %s ended with state=%s status=%s",
			lastResp.WorkerID, fallbackStr(lastResp.State, "unknown"), fallbackStr(lastResp.LastTurnStatus, "error"))
	}
	return nil
}

func runWorkerWatch(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("worker watch", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	workerFilter := fs.String("worker", "", "Optional worker ID to filter events")
	asJSON := fs.Bool("json", deps.JSON, "Output raw JSON events (NDJSON)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	filterID := strings.TrimSpace(*workerFilter)
	if filterID == "" && fs.NArg() > 0 {
		filterID = strings.TrimSpace(fs.Arg(0))
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	return client.WatchEvents(ctx, func(ev api.SSEEvent) error {
		var parsed struct {
			Type      string `json:"type"`
			Event     string `json:"event"`
			WorkerID  string `json:"worker_id"`
			WorkerCam string `json:"workerId"`
			Timestamp string `json:"timestamp"`
			Summary   string `json:"summary"`
			Message   string `json:"message"`
			State     string `json:"state"`
			Status    string `json:"status"`
			Branch    string `json:"branch"`
			PRURL     string `json:"pr_url"`
		}
		_ = json.Unmarshal(ev.Data, &parsed)
		wid := firstNonEmptyStr(parsed.WorkerID, parsed.WorkerCam)
		if filterID != "" && wid != filterID {
			return nil
		}
		if *asJSON {
			fmt.Fprintln(deps.Out, strings.TrimSpace(string(ev.Data)))
			return nil
		}
		evName := firstNonEmptyStr(ev.Event, parsed.Type, parsed.Event, "event")
		ts := formatShortTimestamp(parsed.Timestamp)
		detail := firstNonEmptyStr(parsed.Summary, parsed.Message, parsed.PRURL, parsed.Branch, parsed.Status, parsed.State)
		if wid == "" {
			wid = "-"
		}
		if detail != "" {
			fmt.Fprintf(deps.Out, "[%s] [%s] %s: %s\n", ts, wid, evName, detail)
		} else {
			fmt.Fprintf(deps.Out, "[%s] [%s] %s\n", ts, wid, evName)
		}
		return nil
	})
}

func runWorkerSync(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker sync", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	repoAlias := fs.String("repo", "", "Optional repository alias to sync in a multi-repo workspace")
	alias := fs.String("alias", "", "Alias for --repo")
	doMerge := fs.Bool("merge", false, "Merge origin/<ref> into current branch after fetch")
	doRebase := fs.Bool("rebase", false, "Rebase current branch onto origin/<ref> after fetch")
	ref := fs.String("ref", "", "Optional target branch/ref to merge or rebase (default: repo default branch)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	workerID = strings.TrimSpace(workerID)
	if workerID == "" {
		return errors.New("usage: exorig worker sync <worker-id> [--repo <alias>] [--merge | --rebase] [--ref <branch>] [--json]")
	}
	if *doMerge && *doRebase {
		return errors.New("cannot pass both --merge and --rebase")
	}
	mode := "fetch"
	if *doMerge {
		mode = "merge"
	} else if *doRebase {
		mode = "rebase"
	}
	targetRepo := strings.TrimSpace(*repoAlias)
	if targetRepo == "" {
		targetRepo = strings.TrimSpace(*alias)
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.SyncWorker(ctx, workerID, api.SyncWorkerRequest{
		Alias: targetRepo,
		Repo:  targetRepo,
		Mode:  mode,
		Ref:   strings.TrimSpace(*ref),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		if err := writeJSON(deps.Out, res); err != nil {
			return err
		}
		if res.Conflict {
			return fmt.Errorf("sync conflict on worker %s: %s", workerID, fallbackStr(res.Message, "conflict detected"))
		}
		return nil
	}
	if len(res.Repos) > 0 {
		fmt.Fprintf(deps.Out, "Synced %d repository(s) on worker %s (mode=%s):\n", len(res.Repos), workerID, fallbackStr(res.Mode, mode))
		for _, r := range res.Repos {
			sha := firstNonEmptyStr(r.HeadAfter, r.HeadSHA)
			fmt.Fprintf(deps.Out, "  - %s (%s): %s %s\n", fallbackStr(r.Alias, r.MountPath), fallbackStr(r.Branch, "origin"), fallbackStr(r.Status, "synced"), sha)
		}
		if res.Conflict {
			return fmt.Errorf("sync conflict on worker %s: %s", workerID, fallbackStr(res.Message, "conflict detected"))
		}
		return nil
	}
	msgSuffix := ""
	if res.Message != "" {
		msgSuffix = ": " + res.Message
	}
	shaInfo := ""
	if res.HeadBefore != "" && res.HeadAfter != "" && res.HeadBefore != res.HeadAfter {
		shaInfo = fmt.Sprintf(" %s->%s", shortSHA(res.HeadBefore), shortSHA(res.HeadAfter))
	} else if res.HeadAfter != "" {
		shaInfo = " " + shortSHA(res.HeadAfter)
	}
	fmt.Fprintf(deps.Out, "Synced worker %s (mode=%s%s%s)\n", workerID, fallbackStr(res.Mode, mode), shaInfo, msgSuffix)
	if res.Conflict {
		return fmt.Errorf("sync conflict on worker %s: %s", workerID, fallbackStr(res.Message, "conflict detected"))
	}
	return nil
}

func runWorkerPrompt(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker prompt", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	promptText := fs.String("prompt", "", "Prompt instruction to send to the worker")
	model := fs.String("model", "", "Optional per-prompt model override")
	effort := fs.String("effort", "", "Optional per-prompt reasoning effort: low|medium|high|max|xhigh")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	p := strings.TrimSpace(*promptText)
	if p == "" {
		if workerID != "" && fs.NArg() > 0 && fs.Arg(0) != workerID {
			p = strings.TrimSpace(strings.Join(fs.Args(), " "))
		} else if fs.NArg() > 1 {
			p = strings.TrimSpace(strings.Join(fs.Args()[1:], " "))
		}
	}
	if workerID == "" || p == "" {
		return errors.New(`usage: exorig worker prompt <worker-id> --prompt "<instruction>" [--model <id>] [--effort <level>]`)
	}
	if ef := strings.TrimSpace(*effort); ef != "" {
		if err := validateEnum("--effort", ef, validEfforts); err != nil {
			return err
		}
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.PromptWorkerWithOptions(ctx, workerID, api.PromptWorkerRequest{
		Prompt: p,
		Model:  strings.TrimSpace(*model),
		Effort: strings.TrimSpace(*effort),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		if werr := writeJSON(deps.Out, res); werr != nil {
			return werr
		}
	} else {
		fmt.Fprintf(deps.Out, "Worker %s finished (stop_reason=%s)\n", workerID, fallbackStr(res.StopReason, "completed"))
		if res.Output != "" {
			fmt.Fprintln(deps.Out, res.Output)
		} else if res.Summary != "" {
			fmt.Fprintln(deps.Out, res.Summary)
		}
	}
	if strings.EqualFold(strings.TrimSpace(res.StopReason), "error") || res.ExitCode != 0 {
		return fmt.Errorf("worker prompt failed (stop_reason=%s, exit_code=%d)", fallbackStr(res.StopReason, "error"), res.ExitCode)
	}
	return nil
}

type multiStringFlag []string

func (m *multiStringFlag) String() string { return strings.Join(*m, "; ") }
func (m *multiStringFlag) Set(val string) error {
	*m = append(*m, val)
	return nil
}

func runWorkerQueue(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("worker queue requires a subcommand: add | list | clear")
	}
	switch args[0] {
	case "add":
		return runWorkerQueueAdd(ctx, args[1:], deps)
	case "list":
		return runWorkerQueueList(ctx, args[1:], deps)
	case "clear":
		return runWorkerQueueClear(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown worker queue subcommand %q (expected add, list, or clear)", args[0])
	}
}

func runWorkerQueueAdd(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker queue add", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	var prompts multiStringFlag
	fs.Var(&prompts, "prompt", "Prompt instruction to enqueue (repeatable)")
	model := fs.String("model", "", "Optional model override for queued prompts")
	effort := fs.String("effort", "", "Optional reasoning effort: low|medium|high|max|xhigh")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	workerID = strings.TrimSpace(workerID)
	if ef := strings.TrimSpace(*effort); ef != "" {
		if err := validateEnum("--effort", ef, validEfforts); err != nil {
			return err
		}
	}
	items := make([]api.QueuePromptInput, 0, len(prompts))
	for _, rawP := range prompts {
		trimmed := strings.TrimSpace(rawP)
		if trimmed != "" {
			items = append(items, api.QueuePromptInput{
				Prompt: trimmed,
				Model:  strings.TrimSpace(*model),
				Effort: strings.TrimSpace(*effort),
			})
		}
	}
	if workerID == "" || len(items) == 0 {
		return errors.New(`usage: exorig worker queue add <worker-id> --prompt "..." [--prompt "..."] [--model <id>] [--effort <level>] [--json]`)
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	resp, err := client.QueueWorkerPrompts(ctx, workerID, api.QueueAddRequest{Prompts: items})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, resp)
	}
	fmt.Fprintf(deps.Out, "Queued %d prompt(s) on worker %s (total pending=%d)\n", resp.Queued, workerID, len(resp.Queue))
	return nil
}

func runWorkerQueueList(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker queue list", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	workerID = strings.TrimSpace(workerID)
	if workerID == "" {
		return errors.New("usage: exorig worker queue list <worker-id> [--json]")
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	resp, err := client.GetWorkerQueue(ctx, workerID)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, resp)
	}
	if resp.ActivePrompt != nil {
		preview := firstNonEmptyStr(resp.ActivePrompt.Preview, resp.ActivePrompt.Prompt)
		elapsed := formatElapsedSeconds(resp.ActivePrompt.ElapsedSec)
		fmt.Fprintf(deps.Out, "ACTIVE (running, %s): %s\n", elapsed, preview)
	} else if resp.ActiveTurn {
		fmt.Fprintln(deps.Out, "ACTIVE (running)")
	}
	pending := resp.Queue
	if len(pending) == 0 && len(resp.Pending) > 0 {
		pending = resp.Pending
	}
	if len(pending) == 0 {
		if resp.ActivePrompt == nil && !resp.ActiveTurn {
			fmt.Fprintf(deps.Out, "Queue for worker %s is empty (active_turn=%v).\n", workerID, resp.ActiveTurn)
		} else {
			fmt.Fprintln(deps.Out, "PENDING: (none)")
		}
		return nil
	}
	fmt.Fprintf(deps.Out, "PENDING (%d):\n", len(pending))
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tMODEL\tEFFORT\tPROMPT")
	for _, it := range pending {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n", it.ID, fallbackStr(it.Model, "-"), fallbackStr(it.Effort, "-"), it.Prompt)
	}
	return tw.Flush()
}

func runWorkerQueueClear(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker queue clear", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	workerID = strings.TrimSpace(workerID)
	if workerID == "" {
		return errors.New("usage: exorig worker queue clear <worker-id> [--json]")
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	resp, err := client.ClearWorkerQueue(ctx, workerID)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, resp)
	}
	fmt.Fprintf(deps.Out, "Cleared %d queued prompt(s) on worker %s\n", resp.Cleared, workerID)
	return nil
}

func runWorkerPush(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker push", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	branch := fs.String("branch", "", "Target Git branch name (defaults to checked-out feature branch or assigned branch)")
	message := fs.String("message", "", "Optional commit message when --include-dirty is set")
	includeDirty := fs.Bool("include-dirty", false, "Stage and commit uncommitted working-tree changes before pushing (default: false, pushes committed commits only)")
	openPR := fs.Bool("pr", false, "Open/update a GitHub Pull Request for the pushed branch (default: false)")
	dryRun := fs.Bool("dry-run", false, "Preview target branch, commits to push, and uncommitted file count without pushing")
	noPR := fs.Bool("no-pr", false, "Deprecated (default is already no PR): suppress Pull Request creation")
	committedOnly := fs.Bool("committed-only", true, "Deprecated alias (default is already committed-only): push only already-committed changes")
	baseBranch := fs.String("base", "", "Optional PR base branch (defaults to repository default branch)")
	alias := fs.String("alias", "", "Optional repository alias in a multi-repo workspace")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	explicit := map[string]bool{}
	fs.Visit(func(f *flag.Flag) {
		explicit[f.Name] = true
	})
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	workerID = firstNonEmptyStr(workerID, deps.Getenv("EXORIG_WORKER_ID"))
	if workerID == "" {
		return errors.New(`usage: exorig worker push [<worker-id>] [--branch <name>] [--include-dirty] [--pr] [--dry-run] [--message "<msg>"] [--base <branch>] [--json]`)
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	wantIncludeDirty := *includeDirty
	if explicit["committed-only"] && !*committedOnly && !explicit["include-dirty"] {
		wantIncludeDirty = true
	}
	wantCommittedOnly := !wantIncludeDirty
	wantCreatePR := *openPR && !*noPR

	res, err := client.PushWorker(ctx, workerID, api.PushWorkerRequest{
		Alias:         strings.TrimSpace(*alias),
		Branch:        strings.TrimSpace(*branch),
		CommitMessage: strings.TrimSpace(*message),
		CreatePR:      &wantCreatePR,
		BaseBranch:    strings.TrimSpace(*baseBranch),
		CommittedOnly: &wantCommittedOnly,
		IncludeDirty:  &wantIncludeDirty,
		DryRun:        *dryRun,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	targetBranch := firstNonEmptyStr(res.TargetBranch, res.Branch, "-")
	openPRLabel := "no"
	if wantCreatePR || res.CreatePR {
		openPRLabel = "yes"
	}
	fmt.Fprintf(deps.Out, "Target branch: %s | Commits: %d | Uncommitted files: %d | Open PR: %s\n",
		targetBranch, res.CommitsToPush, res.UncommittedFilesCount, openPRLabel)
	if *dryRun || res.DryRun || res.Status == "dry_run" {
		fmt.Fprintf(deps.Out, "Dry run only — nothing was committed or pushed on worker %s.\n", workerID)
		return nil
	}
	if res.Status == "no_changes" {
		fmt.Fprintf(deps.Out, "Worker %s has no committed changes to push (branch=%s)\n", workerID, targetBranch)
		return nil
	}
	fmt.Fprintf(deps.Out, "Pushed worker %s -> branch %s (commit=%s, files=%d)\n",
		workerID, targetBranch, fallbackStr(res.CommitSHA, "-"), res.FilesChanged)
	if res.PRURL != "" {
		fmt.Fprintf(deps.Out, "Pull Request: %s\n", res.PRURL)
	}
	return nil
}

func runWorkerLogs(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker logs", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	follow := fs.Bool("follow", false, "Stream live worker logs until stopped or Ctrl-C")
	followShort := fs.Bool("f", false, "Shorthand for --follow")
	tail := fs.Int("tail", 200, "Number of recent log lines to fetch initially")
	sinceFlag := fs.Int("since", 0, "Fetch entries with seq > since")
	readable := fs.Bool("readable", false, "Format raw agent JSONL stream lines into concise human-readable summaries")
	rawMode := fs.Bool("raw", false, "Keep raw log messages unformatted (default unless --readable is passed)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON (or NDJSON with --follow)")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	workerID = strings.TrimSpace(workerID)
	if workerID == "" {
		return errors.New("usage: exorig worker logs <worker-id> [--follow|-f] [--tail 200] [--readable|--raw] [--json]")
	}

	useReadable := *readable && !*rawMode && !*asJSON
	isFollow := *follow || *followShort
	since := *sinceFlag
	pollInterval := deps.PollInterval
	if pollInterval <= 0 {
		pollInterval = 1500 * time.Millisecond
	}

	for {
		// Re-resolve authenticated client per iteration so 5-min WorkOS tokens auto-rotate
		// seamlessly during long overnight --follow sessions!
		client, _, err := loadWorkerClient(ctx, deps)
		if err != nil {
			return err
		}
		tailArg := *tail
		if since > 0 {
			tailArg = 0
		}
		resp, err := client.GetWorkerLogs(ctx, workerID, since, tailArg)
		if err != nil {
			return err
		}

		if *asJSON && !isFollow {
			return writeJSON(deps.Out, resp)
		}

		for _, entry := range resp.Entries {
			if *asJSON {
				if err := json.NewEncoder(deps.Out).Encode(entry); err != nil {
					return err
				}
			} else if useReadable {
				if formatted, keep := formatReadableLogEntry(entry); keep {
					fmt.Fprintln(deps.Out, formatted)
				}
			} else {
				ts := fallbackStr(entry.Timestamp, "-")
				src := fallbackStr(entry.Source, "system")
				fmt.Fprintf(deps.Out, "[%s] [%s] %s\n", ts, src, entry.Message)
			}
			if entry.Seq > since {
				since = entry.Seq
			}
		}
		if resp.NextSince > since {
			since = resp.NextSince
		}

		if !isFollow || resp.State == "stopped" || resp.State == "terminated" {
			return nil
		}

		select {
		case <-ctx.Done():
			return nil
		case <-time.After(pollInterval):
		}
	}
}

func runWorkerStop(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker stop", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	workerID = strings.TrimSpace(workerID)
	if workerID == "" {
		return errors.New("usage: exorig worker stop <worker-id>")
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	worker, err := client.StopWorker(ctx, workerID)
	if err != nil {
		return err
	}

	snapshotFailed := (worker.LastSnapshotSaved != nil && !*worker.LastSnapshotSaved) ||
		strings.TrimSpace(worker.LastSnapshotError) != ""
	snapshotErrMsg := strings.TrimSpace(worker.LastSnapshotError)
	if snapshotFailed && snapshotErrMsg == "" {
		snapshotErrMsg = "unknown pre-stop snapshot error"
	}

	if snapshotFailed {
		fmt.Fprintf(deps.ErrOut, "WARNING: snapshot FAILED before stop: %s\n", snapshotErrMsg)
	}

	if *asJSON {
		outObj := map[string]any{
			"worker_id":      worker.WorkerID,
			"state":          worker.State,
			"snapshot_seq":   worker.SnapshotSeq,
			"snapshot_saved": !snapshotFailed,
		}
		if snapshotErrMsg != "" {
			outObj["snapshot_error"] = snapshotErrMsg
			outObj["last_snapshot_error"] = snapshotErrMsg
		}
		if err := writeJSON(deps.Out, outObj); err != nil {
			return err
		}
		if snapshotFailed {
			return fmt.Errorf("worker %s stopped, but pre-stop snapshot failed: %s", worker.WorkerID, snapshotErrMsg)
		}
		return nil
	}

	fmt.Fprintf(deps.Out, "Stopped worker %s (state=%s, snapshot_seq=%d)\n",
		worker.WorkerID, worker.State, worker.SnapshotSeq)
	if snapshotFailed {
		return fmt.Errorf("worker %s stopped, but pre-stop snapshot failed: %s", worker.WorkerID, snapshotErrMsg)
	}
	return nil
}

func runWorkerResume(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker resume", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	agent := fs.String("agent", "", "Optional target agent adapter to switch to: claude-code|codex|antigravity")
	model := fs.String("model", "", "Optional model override on resume")
	effort := fs.String("effort", "", "Optional reasoning effort on resume: low|medium|high|max|xhigh")
	autoPushBranch := fs.String("auto-push-branch", "", "Optional Git branch to automatically push after each completed turn")
	autoPushCommittedOnly := fs.Bool("auto-push-committed-only", true, "When auto-pushing, push only already-committed changes (default: true; pass --auto-push-committed-only=false to include dirty files)")
	autoPushPR := fs.Bool("auto-push-pr", false, "Automatically open a GitHub Pull Request on auto-push (default: false)")
	autoPushInterval := fs.Int("auto-push-interval", -1, "Optional periodic auto-push interval in minutes when --auto-push-branch is set (default 15, 0 to disable)")
	autoArtifactsDir := fs.String("auto-artifacts-dir", "", "Optional container directory to automatically collect artifacts from after each completed turn")
	noWait := fs.Bool("no-wait", false, "Return immediately while worker resumes asynchronously")
	waitTimeout := fs.Duration("wait-timeout", 5*time.Minute, "Maximum time to wait for an async resuming worker to reach running state")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	explicit := map[string]bool{}
	fs.Visit(func(f *flag.Flag) {
		explicit[f.Name] = true
	})
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	if workerID == "" {
		return errors.New("usage: exorig worker resume <worker-id> [--agent claude-code|codex|antigravity] [--no-wait] [--wait-timeout 5m]")
	}
	if *agent != "" {
		if err := validateEnum("--agent", *agent, validAgents); err != nil {
			return err
		}
	}
	if ef := strings.TrimSpace(*effort); ef != "" {
		if err := validateEnum("--effort", ef, validEfforts); err != nil {
			return err
		}
	}
	if *autoPushInterval < -1 || *autoPushInterval > 1440 {
		return fmt.Errorf("invalid value %d for --auto-push-interval (allowed: 0..1440 minutes)", *autoPushInterval)
	}
	var resolvedAutoPushInterval *int
	if *autoPushInterval >= 0 {
		v := *autoPushInterval
		resolvedAutoPushInterval = &v
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	worker, err := client.ResumeWorkerWithOptions(ctx, workerID, api.ResumeWorkerRequest{
		Agent:                   *agent,
		Model:                   strings.TrimSpace(*model),
		Effort:                  strings.TrimSpace(*effort),
		AutoPushBranch:          strings.TrimSpace(*autoPushBranch),
		AutoPushCommittedOnly:   *autoPushCommittedOnly,
		AutoPushIncludeDirty:    explicit["auto-push-committed-only"] && !*autoPushCommittedOnly,
		AutoPushCreatePR:        *autoPushPR,
		AutoPushIntervalMinutes: resolvedAutoPushInterval,
		AutoCollectArtifactsDir: strings.TrimSpace(*autoArtifactsDir),
	})
	if err != nil {
		return err
	}

	if !*noWait && worker.State == "booting" {
		fmt.Fprintf(deps.ErrOut, "Worker %s resuming (waiting up to %s; safe to Ctrl-C without stopping)...\n",
			worker.WorkerID, waitTimeout.String())
		pollInterval := deps.PollInterval
		if pollInterval <= 0 {
			pollInterval = 3 * time.Second
		}
		deadline := time.Now().Add(*waitTimeout)
		for worker.State == "booting" {
			if time.Now().After(deadline) {
				fmt.Fprintf(deps.ErrOut, "Worker %s is still resuming (phase=%s). Check status with: exorig worker list\n",
					worker.WorkerID, fallbackStr(worker.BootPhase, "provisioning_machine"))
				break
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(pollInterval):
			}
			polled, perr := client.GetWorker(ctx, worker.WorkerID)
			if perr != nil {
				continue
			}
			worker = polled
			if worker.ErrorMessage != "" {
				return fmt.Errorf("worker %s failed to resume: %s", worker.WorkerID, worker.ErrorMessage)
			}
			if worker.State == "stopped" || worker.State == "failed" {
				return fmt.Errorf("worker %s stopped while resuming (phase=%s)", worker.WorkerID, fallbackStr(worker.BootPhase, "unknown"))
			}
		}
	}

	if *asJSON {
		return writeJSON(deps.Out, worker)
	}
	fmt.Fprintf(deps.Out, "Resumed worker %s agent=%s state=%s (snapshot_seq=%d)\n",
		worker.WorkerID, worker.Agent, worker.State, worker.SnapshotSeq)
	return nil
}

func runWorkerDelete(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker delete", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	forceLong := fs.Bool("force", false, "Discard unpushed local commits and force-delete worker")
	forceShort := fs.Bool("f", false, "Shorthand for --force")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	workerID = strings.TrimSpace(workerID)
	if workerID == "" {
		return errors.New("usage: exorig worker delete <worker-id> [--force|-f] [--json]")
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	force := *forceLong || *forceShort
	res, err := client.DeleteWorker(ctx, workerID, force)
	if err != nil {
		var unpushed *api.UnpushedCommitsError
		if errors.As(err, &unpushed) {
			branch := fallbackStr(unpushed.Details.Branch, "HEAD")
			fmt.Fprintf(deps.ErrOut, "Refusing to delete worker %s: %d unpushed commit(s) on branch %s.\n",
				workerID, unpushed.Details.Count, branch)
			for _, c := range unpushed.Details.Commits {
				short := firstNonEmptyStr(c.ShortHash, c.Hash)
				fmt.Fprintf(deps.ErrOut, "  %s  %s\n", short, c.Subject)
			}
			fmt.Fprintf(deps.ErrOut, "Push first with: exorig worker push %s\n", workerID)
			fmt.Fprintf(deps.ErrOut, "Or discard commits with: exorig worker delete %s --force\n", workerID)
			return unpushed
		}
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	if len(res.DeletedVolumeIDs) > 0 {
		fmt.Fprintf(deps.Out, "Deleted worker %s (instance terminated, EBS volumes verified removed: %s)\n",
			workerID, strings.Join(res.DeletedVolumeIDs, ", "))
		return nil
	}
	fmt.Fprintf(deps.Out, "Deleted worker %s (instance terminated, EBS volumes verified removed)\n", workerID)
	return nil
}

func runWorkerArtifacts(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker artifacts", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	workerID = strings.TrimSpace(workerID)
	if workerID == "" {
		return errors.New("usage: exorig worker artifacts <worker-id> [--json]")
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	resp, err := client.ListWorkerArtifacts(ctx, workerID)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, resp)
	}
	if len(resp.Artifacts) == 0 {
		fmt.Fprintf(deps.Out, "No artifacts found for worker %s.\n", workerID)
		return nil
	}
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "FILENAME\tTYPE\tSIZE\tPREVIEW_URL")
	for _, a := range resp.Artifacts {
		fmt.Fprintf(tw, "%s\t%s\t%d\t%s\n", a.Filename, fallbackStr(a.ContentType, "application/octet-stream"), a.SizeBytes, a.PreviewURL)
	}
	return tw.Flush()
}

func runWorkerPullArtifact(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker pull-artifact", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	containerPath := fs.String("path", "", "Path inside worker /workspace or /scratch (required)")
	filename := fs.String("name", "", "Optional target artifact filename")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	workerID = strings.TrimSpace(workerID)
	cleanPath := strings.TrimSpace(*containerPath)
	if workerID == "" || cleanPath == "" {
		return errors.New("usage: exorig worker pull-artifact <worker-id> --path <container-path> [--name <filename>] [--json]")
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.PullWorkerArtifact(ctx, workerID, api.PullArtifactRequest{
		Path:     cleanPath,
		Filename: strings.TrimSpace(*filename),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Pulled artifact %s (%d bytes, %s)\nPreview: %s\n",
		res.Filename, res.SizeBytes, fallbackStr(res.ContentType, "application/octet-stream"), res.PreviewURL)
	return nil
}

func parseExtensionsList(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		ext := strings.ToLower(strings.TrimSpace(p))
		if ext == "" {
			continue
		}
		if !strings.HasPrefix(ext, ".") {
			ext = "." + ext
		}
		if !slices.Contains(out, ext) {
			out = append(out, ext)
		}
	}
	return out
}

func detectArtifactContentType(filename string) string {
	switch strings.ToLower(filepath.Ext(filename)) {
	case ".glb":
		return "model/gltf-binary"
	case ".gltf":
		return "model/gltf+json"
	case ".mp4":
		return "video/mp4"
	case ".webm":
		return "video/webm"
	case ".mov":
		return "video/quicktime"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	case ".svg":
		return "image/svg+xml"
	case ".json":
		return "application/json"
	case ".txt", ".log":
		return "text/plain; charset=utf-8"
	case ".md":
		return "text/markdown; charset=utf-8"
	case ".csv":
		return "text/csv; charset=utf-8"
	}
	if ct := mime.TypeByExtension(filepath.Ext(filename)); ct != "" {
		return ct
	}
	return "application/octet-stream"
}

func sanitizeRelativeArtifactName(rel string) string {
	flat := strings.ReplaceAll(filepath.ToSlash(rel), "/", "__")
	var b strings.Builder
	for i, r := range flat {
		ok := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-'
		if !ok {
			b.WriteByte('_')
			continue
		}
		if i == 0 && (r == '.' || r == '_' || r == '-') {
			b.WriteString("a")
		}
		b.WriteRune(r)
	}
	out := b.String()
	if out == "" {
		return "artifact.bin"
	}
	if len(out) > 200 {
		ext := filepath.Ext(out)
		maxBase := 200 - len(ext)
		if maxBase < 1 {
			out = out[:200]
		} else {
			out = out[:maxBase] + ext
		}
	}
	return out
}

func runWorkerPullArtifacts(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker pull-artifacts", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	containerDir := fs.String("dir", "", "Directory path inside worker /workspace or /scratch (required)")
	extCSV := fs.String("ext", "", "Optional comma-separated file extensions (e.g. \".png,.mp4,.glb,.json\")")
	maxFiles := fs.Int("max-files", 50, "Maximum number of files to pull (1..100)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	workerID = strings.TrimSpace(workerID)
	cleanDir := strings.TrimSpace(*containerDir)
	if workerID == "" || cleanDir == "" {
		return errors.New(`usage: exorig worker pull-artifacts <worker-id> --dir <container-dir> [--ext ".png,.mp4,.glb,.json"] [--max-files 50] [--json]`)
	}
	if *maxFiles < 1 || *maxFiles > 100 {
		return fmt.Errorf("invalid value %d for --max-files (allowed range: 1..100)", *maxFiles)
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.PullWorkerArtifactsDir(ctx, workerID, api.PullArtifactsDirRequest{
		Dir:        cleanDir,
		Extensions: parseExtensionsList(*extCSV),
		MaxFiles:   *maxFiles,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Pulled %d artifact(s) from %s on worker %s", len(res.Uploaded), res.Dir, res.WorkerID)
	if len(res.Errors) > 0 {
		fmt.Fprintf(deps.Out, " (%d error(s))", len(res.Errors))
	}
	fmt.Fprintln(deps.Out)
	if len(res.Uploaded) > 0 {
		tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
		fmt.Fprintln(tw, "FILENAME\tTYPE\tSIZE\tPREVIEW_URL")
		for _, a := range res.Uploaded {
			fmt.Fprintf(tw, "%s\t%s\t%d\t%s\n", a.Filename, fallbackStr(a.ContentType, "application/octet-stream"), a.SizeBytes, a.PreviewURL)
		}
		if err := tw.Flush(); err != nil {
			return err
		}
	}
	return nil
}

func runArtifact(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("artifact requires a subcommand: list | upload | upload-dir")
	}
	switch args[0] {
	case "list":
		return runArtifactList(ctx, args[1:], deps)
	case "upload":
		return runArtifactUpload(ctx, args[1:], deps)
	case "upload-dir":
		return runArtifactUploadDir(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown artifact subcommand %q (expected list, upload, or upload-dir)", args[0])
	}
}

func runArtifactList(ctx context.Context, args []string, deps Dependencies) error {
	posWorker, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("artifact list", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	workerFlag := fs.String("worker", "", "Target worker ID (defaults to EXORIG_WORKER_ID inside cloud workers)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if posWorker == "" && fs.NArg() > 0 {
		posWorker = fs.Arg(0)
	}
	wid := firstNonEmptyStr(*workerFlag, posWorker, deps.Getenv("EXORIG_WORKER_ID"))
	if wid == "" {
		return errors.New("usage: exorig artifact list [--worker <worker-id>] [--json]")
	}
	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.ListWorkerArtifacts(ctx, wid)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	if len(res.Artifacts) == 0 {
		fmt.Fprintf(deps.Out, "No artifacts stored for worker %s\n", wid)
		return nil
	}
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "FILENAME\tSIZE\tTYPE\tKEY")
	for _, a := range res.Artifacts {
		fmt.Fprintf(tw, "%s\t%d\t%s\t%s\n", a.Filename, a.SizeBytes, a.ContentType, a.Key)
	}
	return tw.Flush()
}

func runArtifactUpload(ctx context.Context, args []string, deps Dependencies) error {
	localFile, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("artifact upload", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	workerID := fs.String("worker", "", "Target worker ID (defaults to EXORIG_WORKER_ID inside cloud workers)")
	name := fs.String("name", "", "Optional artifact filename (defaults to local file basename)")
	contentType := fs.String("content-type", "", "Optional MIME content type (auto-detected from extension)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if localFile == "" && fs.NArg() > 0 {
		localFile = fs.Arg(0)
	}
	localFile = strings.TrimSpace(localFile)
	wid := firstNonEmptyStr(*workerID, deps.Getenv("EXORIG_WORKER_ID"))
	if localFile == "" || wid == "" {
		return errors.New("usage: exorig artifact upload <local-file> [--worker <worker-id>] [--name <filename>] [--json]")
	}

	f, err := os.Open(localFile)
	if err != nil {
		return fmt.Errorf("open local artifact %s: %w", localFile, err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return fmt.Errorf("stat local artifact %s: %w", localFile, err)
	}
	if info.IsDir() {
		return fmt.Errorf("%s is a directory; use `exorig artifact upload-dir` instead", localFile)
	}

	targetName := strings.TrimSpace(*name)
	if targetName == "" {
		targetName = filepath.Base(localFile)
	}
	ct := strings.TrimSpace(*contentType)
	if ct == "" {
		ct = detectArtifactContentType(targetName)
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	presigned, err := client.PresignWorkerArtifact(ctx, wid, api.PresignArtifactRequest{
		Filename:    targetName,
		ContentType: ct,
	})
	if err != nil {
		return err
	}
	uploadCT := presigned.ContentType
	if uploadCT == "" {
		uploadCT = ct
	}
	if err := client.UploadToPresignedURL(ctx, presigned.UploadURL, uploadCT, f, info.Size()); err != nil {
		return err
	}

	out := map[string]any{
		"worker_id":    wid,
		"key":          presigned.Key,
		"filename":     presigned.Filename,
		"content_type": uploadCT,
		"size_bytes":   info.Size(),
		"uploaded":     true,
	}
	if *asJSON {
		return writeJSON(deps.Out, out)
	}
	fmt.Fprintf(deps.Out, "Uploaded %s (%d bytes) to worker %s (key=%s)\n", presigned.Filename, info.Size(), wid, presigned.Key)
	return nil
}

func runArtifactUploadDir(ctx context.Context, args []string, deps Dependencies) error {
	const maxArtifactFileBytes = 200 * 1024 * 1024 // 200 MiB
	localDir, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("artifact upload-dir", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	workerID := fs.String("worker", "", "Target worker ID (defaults to EXORIG_WORKER_ID inside cloud workers)")
	extCSV := fs.String("ext", "", "Optional comma-separated file extensions (e.g. \".png,.mp4,.glb,.json\")")
	maxFiles := fs.Int("max-files", 100, "Maximum number of files to upload (1..200)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if localDir == "" && fs.NArg() > 0 {
		localDir = fs.Arg(0)
	}
	localDir = strings.TrimSpace(localDir)
	wid := firstNonEmptyStr(*workerID, deps.Getenv("EXORIG_WORKER_ID"))
	if localDir == "" || wid == "" {
		return errors.New(`usage: exorig artifact upload-dir <local-dir> [--worker <worker-id>] [--ext ".png,.mp4,.glb,.json"] [--json]`)
	}
	if *maxFiles < 1 || *maxFiles > 200 {
		return fmt.Errorf("invalid value %d for --max-files (allowed range: 1..200)", *maxFiles)
	}

	absDir, err := filepath.Abs(localDir)
	if err != nil {
		return fmt.Errorf("resolve directory %s: %w", localDir, err)
	}
	dirInfo, err := os.Stat(absDir)
	if err != nil {
		return fmt.Errorf("stat directory %s: %w", localDir, err)
	}
	if !dirInfo.IsDir() {
		return fmt.Errorf("%s is not a directory; use `exorig artifact upload` for single files", localDir)
	}

	allowedExts := parseExtensionsList(*extCSV)
	type candidate struct {
		fullPath string
		filename string
		size     int64
		ct       string
	}
	var candidates []candidate
	walkErr := filepath.WalkDir(absDir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path == absDir {
			return nil
		}
		name := d.Name()
		if strings.HasPrefix(name, ".") || name == ".git" || name == "node_modules" {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 || !d.Type().IsRegular() {
			return nil
		}
		if len(allowedExts) > 0 {
			ext := strings.ToLower(filepath.Ext(name))
			if !slices.Contains(allowedExts, ext) {
				return nil
			}
		}
		info, ierr := d.Info()
		if ierr != nil || info.Size() > maxArtifactFileBytes {
			return nil
		}
		if len(candidates) >= *maxFiles {
			return nil
		}
		rel, rerr := filepath.Rel(absDir, path)
		if rerr != nil {
			rel = name
		}
		targetName := sanitizeRelativeArtifactName(rel)
		candidates = append(candidates, candidate{
			fullPath: path,
			filename: targetName,
			size:     info.Size(),
			ct:       detectArtifactContentType(targetName),
		})
		return nil
	})
	if walkErr != nil {
		return fmt.Errorf("scan directory %s: %w", localDir, walkErr)
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}

	uploaded := make([]map[string]any, 0, len(candidates))
	uploadErrs := make([]map[string]string, 0)
	for _, item := range candidates {
		f, oerr := os.Open(item.fullPath)
		if oerr != nil {
			uploadErrs = append(uploadErrs, map[string]string{"path": item.fullPath, "error": oerr.Error()})
			continue
		}
		presigned, perr := client.PresignWorkerArtifact(ctx, wid, api.PresignArtifactRequest{
			Filename:    item.filename,
			ContentType: item.ct,
		})
		if perr != nil {
			_ = f.Close()
			uploadErrs = append(uploadErrs, map[string]string{"path": item.fullPath, "error": perr.Error()})
			continue
		}
		uploadCT := presigned.ContentType
		if uploadCT == "" {
			uploadCT = item.ct
		}
		uerr := client.UploadToPresignedURL(ctx, presigned.UploadURL, uploadCT, f, item.size)
		_ = f.Close()
		if uerr != nil {
			uploadErrs = append(uploadErrs, map[string]string{"path": item.fullPath, "error": uerr.Error()})
			continue
		}
		uploaded = append(uploaded, map[string]any{
			"key":          presigned.Key,
			"filename":     presigned.Filename,
			"content_type": uploadCT,
			"size_bytes":   item.size,
		})
	}

	out := map[string]any{
		"worker_id": wid,
		"dir":       localDir,
		"uploaded":  uploaded,
		"errors":    uploadErrs,
	}
	if *asJSON {
		if err := writeJSON(deps.Out, out); err != nil {
			return err
		}
	} else {
		fmt.Fprintf(deps.Out, "Uploaded %d artifact(s) from %s to worker %s", len(uploaded), localDir, wid)
		if len(uploadErrs) > 0 {
			fmt.Fprintf(deps.Out, " (%d error(s))", len(uploadErrs))
		}
		fmt.Fprintln(deps.Out)
		for _, u := range uploaded {
			fmt.Fprintf(deps.Out, "  - %s (%v bytes, %v)\n", u["filename"], u["size_bytes"], u["content_type"])
		}
	}
	if len(uploadErrs) > 0 && len(uploaded) == 0 {
		return fmt.Errorf("all %d artifact upload(s) failed", len(uploadErrs))
	}
	return nil
}

func runDCV(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) > 0 && args[0] == "open" {
		args = args[1:]
	}
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("desktop", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	ttl := fs.Int("ttl", 30, "Remote desktop ticket TTL in minutes (legacy fallback)")
	noOpen := fs.Bool("no-open", false, "Print desktop session URL without launching browser")
	noBrowser := fs.Bool("no-browser", false, "Print desktop session URL without launching browser")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	if workerID == "" {
		return errors.New("usage: exorig desktop open <worker-id> [--no-browser] [--json]")
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}

	skipBrowser := *noOpen || *noBrowser || *asJSON
	session, err := client.RequestDesktopSession(ctx, workerID)
	if err == nil {
		if !skipBrowser {
			if bErr := deps.OpenBrowser(session.URL); bErr != nil {
				fmt.Fprintf(deps.ErrOut, "Warning: could not open browser (%v)\n", bErr)
			}
		}
		if *asJSON {
			return writeJSON(deps.Out, session)
		}
		fmt.Fprintf(deps.Out, "Remote Desktop Session (%s):\n", session.WorkerID)
		fmt.Fprintf(deps.Out, "  URL:      %s\n", session.URL)
		if session.Username != "" {
			fmt.Fprintf(deps.Out, "  Username: %s\n", session.Username)
		}
		if session.Password != "" {
			fmt.Fprintf(deps.Out, "  Password: %s\n", session.Password)
		}
		if session.ExpiresAt != "" {
			fmt.Fprintf(deps.Out, "  Expires:  %s\n", session.ExpiresAt)
		}
		return nil
	}

	if api.IsNotFound(err) {
		ticket, legacyErr := client.GetDCVTicket(ctx, workerID, *ttl)
		if legacyErr != nil {
			return err
		}
		if !skipBrowser {
			if bErr := deps.OpenBrowser(ticket.DCVURL); bErr != nil {
				fmt.Fprintf(deps.ErrOut, "Warning: could not open browser (%v)\n", bErr)
			}
		}
		if *asJSON {
			return writeJSON(deps.Out, ticket)
		}
		fmt.Fprintf(deps.Out, "Remote Desktop Stream URL (%s, expires %s):\n  %s\n",
			ticket.WorkerID, ticket.ExpiresAt, ticket.DCVURL)
		return nil
	}

	return err
}

func runCheckpoint(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("checkpoint requires a subcommand: list | export")
	}
	switch args[0] {
	case "list":
		return runCheckpointList(ctx, args[1:], deps)
	case "export":
		return runCheckpointExport(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown checkpoint subcommand %q (expected list or export)", args[0])
	}
}

func runCheckpointList(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("checkpoint list", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Optional project ID filter")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	cps, err := client.ListCheckpointsByProject(ctx, strings.TrimSpace(*projectID))
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, cps)
	}

	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tREVISION\tTESTS\tAGENT\tINTENT")
	for _, cp := range cps {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\n", cp.CheckpointID, cp.LoreRevision, cp.TestStatus, cp.Agent, cp.Intent)
	}
	return tw.Flush()
}

func runProject(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("project requires a subcommand: list | create | update | repo")
	}
	switch args[0] {
	case "list":
		return runProjectList(ctx, args[1:], deps)
	case "create":
		return runProjectCreate(ctx, args[1:], deps)
	case "update":
		return runProjectUpdate(ctx, args[1:], deps)
	case "repo":
		if len(args) < 2 || args[1] != "add" {
			return errors.New("usage: exorig project repo add <project-id> --alias <alias> --url <git-url> --mount <path> [--branch main] [--policy inline|git-lfs|manifest-pointer]")
		}
		return runProjectRepoAdd(ctx, args[2:], deps)
	default:
		return fmt.Errorf("unknown project subcommand %q (expected list, create, update, or repo)", args[0])
	}
}

func runProjectList(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("project list", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	projects, err := client.ListProjects(ctx)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, projects)
	}

	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tNAME\tPRESET\tAGENT\tREPOS")
	for _, p := range projects {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%d\n", p.ProjectID, p.Name, p.DefaultMachinePreset, p.DefaultAgent, len(p.Repos))
	}
	return tw.Flush()
}

func runProjectCreate(ctx context.Context, args []string, deps Dependencies) error {
	name, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("project create", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	preset := fs.String("preset", "code-cpu", "Default machine preset: code-cpu|gpu-render|desktop-gpu")
	agent := fs.String("agent", "claude-code", "Default coding agent: claude-code|codex|antigravity")
	defaultImage := fs.String("default-image", "", "Optional default container/environment image tag for project workers")
	desc := fs.String("description", "", "Optional project description")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if name == "" && fs.NArg() > 0 {
		name = fs.Arg(0)
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return errors.New("usage: exorig project create <name> [--default-image <tag>]")
	}
	if err := validateEnum("--preset", *preset, validPresets); err != nil {
		return err
	}
	if err := validateEnum("--agent", *agent, validAgents); err != nil {
		return err
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	project, err := client.CreateProject(ctx, api.CreateProjectRequest{
		Name:                 name,
		Description:          strings.TrimSpace(*desc),
		DefaultMachinePreset: *preset,
		DefaultAgent:         *agent,
		DefaultImageID:       strings.TrimSpace(*defaultImage),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, project)
	}
	fmt.Fprintf(deps.Out, "Created project %s (%s) preset=%s agent=%s\n",
		project.ProjectID, project.Name, project.DefaultMachinePreset, project.DefaultAgent)
	return nil
}

func runProjectUpdate(ctx context.Context, args []string, deps Dependencies) error {
	projectID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("project update", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	defaultImage := fs.String("default-image", "", "Default environment image tag for project workers (pass empty string to clear)")
	name := fs.String("name", "", "Optional updated project name")
	desc := fs.String("description", "", "Optional updated project description")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if projectID == "" && fs.NArg() > 0 {
		projectID = fs.Arg(0)
	}
	projectID = strings.TrimSpace(projectID)
	if projectID == "" {
		return errors.New("usage: exorig project update <project-id> --default-image <tag> [--json]")
	}

	req := api.UpdateProjectRequest{
		Name:        strings.TrimSpace(*name),
		Description: strings.TrimSpace(*desc),
	}
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "default-image" {
			v := strings.TrimSpace(*defaultImage)
			req.DefaultImageID = &v
		}
	})
	if req.DefaultImageID == nil && req.Name == "" && req.Description == "" {
		return errors.New("specify at least one field to update (e.g. --default-image <tag>)")
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	project, err := client.UpdateProject(ctx, projectID, req)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, project)
	}
	fmt.Fprintf(deps.Out, "Updated project %s (%s) default_image=%s\n",
		project.ProjectID, project.Name, fallbackStr(project.DefaultImageID, "(platform default)"))
	return nil
}

func runProjectRepoAdd(ctx context.Context, args []string, deps Dependencies) error {
	projectID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("project repo add", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	alias := fs.String("alias", "", "Short alias for the repository (required)")
	gitURL := fs.String("url", "", "External Git repository URL (required)")
	mountPath := fs.String("mount", "", "Workspace relative mount path (required)")
	branch := fs.String("branch", "main", "Default Git branch")
	policy := fs.String("policy", "inline", "Large file policy: inline|git-lfs|manifest-pointer")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if projectID == "" && fs.NArg() > 0 {
		projectID = fs.Arg(0)
	}
	projectID = strings.TrimSpace(projectID)
	if projectID == "" || strings.TrimSpace(*alias) == "" || strings.TrimSpace(*gitURL) == "" || strings.TrimSpace(*mountPath) == "" {
		return errors.New("usage: exorig project repo add <project-id> --alias <alias> --url <git-url> --mount <path> [--branch main] [--policy inline|git-lfs|manifest-pointer]")
	}
	if err := validateEnum("--policy", *policy, validPolicies); err != nil {
		return err
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	repo, err := client.AddProjectRepo(ctx, projectID, api.AddProjectRepoRequest{
		Alias:           strings.TrimSpace(*alias),
		GitURL:          strings.TrimSpace(*gitURL),
		DefaultBranch:   strings.TrimSpace(*branch),
		MountPath:       strings.TrimLeft(strings.TrimSpace(*mountPath), "/"),
		LargeFilePolicy: *policy,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, repo)
	}
	fmt.Fprintf(deps.Out, "Attached repo %s (%s) to project %s at /workspace/%s (branch=%s, policy=%s)\n",
		repo.Alias, repo.GitURL, projectID, repo.MountPath, repo.DefaultBranch, repo.LargeFilePolicy)
	return nil
}

func runGit(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("git requires a subcommand: status | connect | repos | sync")
	}
	switch args[0] {
	case "status":
		return runGitStatus(ctx, args[1:], deps)
	case "connect":
		return runGitConnect(ctx, args[1:], deps)
	case "repos":
		return runGitRepos(ctx, args[1:], deps)
	case "sync":
		return runGitSync(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown git subcommand %q (expected status, connect, repos, or sync)", args[0])
	}
}

func runGitStatus(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("git status", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	status, err := client.GetGitHubStatus(ctx)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, status)
	}

	fmt.Fprintf(deps.Out, "GitHub App Configured: %v\n", status.AppConfigured)
	if status.AppSlug != "" {
		fmt.Fprintf(deps.Out, "GitHub App Slug:       %s\n", status.AppSlug)
	}
	if status.InstallURL != "" {
		fmt.Fprintf(deps.Out, "Install URL:           %s\n", status.InstallURL)
	}
	if status.PATConfigured {
		fmt.Fprintf(deps.Out, "PAT Fallback:          configured (masked: ••••%s)\n", fallbackStr(status.PATLast4, "****"))
	} else {
		fmt.Fprintf(deps.Out, "PAT Fallback:          not configured\n")
	}
	if len(status.Installations) == 0 {
		fmt.Fprintln(deps.Out, "Installations:         none (run `exorig git connect` to authorize repos)")
		return nil
	}
	fmt.Fprintln(deps.Out, "\nInstallations:")
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "INSTALLATION_ID\tACCOUNT\tTYPE\tREPOS")
	for _, inst := range status.Installations {
		fmt.Fprintf(tw, "%d\t@%s\t%s\t%s\n", inst.InstallationID, inst.AccountLogin, inst.AccountType, inst.RepositorySelection)
	}
	return tw.Flush()
}

func runGitConnect(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("git connect", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	noOpen := fs.Bool("no-open", false, "Print the GitHub App install URL without launching a browser")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	status, err := client.GetGitHubStatus(ctx)
	if err != nil {
		return err
	}
	if !status.AppConfigured || status.InstallURL == "" {
		return errors.New("GitHub App is not configured on this control plane; use `exorig git sync --from-gh` or `--from-env GITHUB_TOKEN` instead")
	}

	opened := false
	if !*noOpen {
		if err := deps.OpenBrowser(status.InstallURL); err != nil {
			fmt.Fprintf(deps.ErrOut, "Warning: could not open browser (%v)\n", err)
		} else {
			opened = true
		}
	}
	if *asJSON {
		return writeJSON(deps.Out, map[string]any{
			"app_slug":    status.AppSlug,
			"install_url": status.InstallURL,
			"opened":      opened,
		})
	}
	fmt.Fprintf(deps.Out, "Open this URL to install the ExoRig GitHub App and select repositories:\n  %s\n", status.InstallURL)
	return nil
}

func runGitRepos(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("git repos", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	repos, err := client.ListGitHubRepos(ctx)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, map[string]any{"repos": repos})
	}
	if len(repos) == 0 {
		fmt.Fprintln(deps.Out, "No authorized GitHub repositories found. Run `exorig git connect` or `exorig git sync --from-gh`.")
		return nil
	}
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "FULL_NAME\tVISIBILITY\tDEFAULT_BRANCH\tCLONE_URL")
	for _, r := range repos {
		vis := "public"
		if r.Private {
			vis = "private"
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n", r.FullName, vis, fallbackStr(r.DefaultBranch, "main"), r.CloneURL)
	}
	return tw.Flush()
}

func runGitSync(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("git sync", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	fromEnv := fs.String("from-env", "", "Read Fine-Grained GitHub PAT from the named environment variable")
	fromGH := fs.Bool("from-gh", false, "Read GitHub token directly from `gh auth token` (never prints plaintext)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *fromEnv != "" && *fromGH {
		return errors.New("specify at most one of --from-env or --from-gh")
	}

	var token string
	switch {
	case *fromGH:
		raw, err := deps.RunCommand(ctx, "gh", "auth", "token")
		if err != nil {
			return errors.New("failed to read token from `gh auth token`; ensure GitHub CLI is installed and authenticated (`gh auth login`)")
		}
		token = strings.TrimSpace(string(raw))
		if token == "" {
			return errors.New("`gh auth token` returned an empty token")
		}
	case *fromEnv != "":
		token = strings.TrimSpace(deps.Getenv(*fromEnv))
		if token == "" {
			return fmt.Errorf("environment variable %s is unset or empty", *fromEnv)
		}
	default:
		var err error
		token, err = ReadSecret(deps.In, deps.ErrOut, "Enter Fine-Grained GitHub PAT (hidden): ")
		if err != nil {
			return err
		}
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.SetGitHubPAT(ctx, token)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Synced GitHub PAT securely to workspace vault (masked: ••••%s)\n", fallbackStr(res.PATLast4, "****"))
	return nil
}

func resolveCredentialProvider(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "claude", "claude-code", "anthropic":
		return "anthropic", nil
	case "codex", "openai":
		return "openai", nil
	case "antigravity", "gemini", "google":
		return "google", nil
	default:
		return "", fmt.Errorf("unknown provider %q (allowed: claude|codex|antigravity or anthropic|openai|google)", raw)
	}
}

func runCredentials(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("credentials requires a subcommand: list | add | sync | set-default | delete")
	}
	switch args[0] {
	case "list":
		return runCredentialsList(ctx, args[1:], deps)
	case "add":
		return runCredentialsAdd(ctx, args[1:], deps)
	case "sync":
		return runCredentialsSync(ctx, args[1:], deps)
	case "set-default":
		return runCredentialsSetDefault(ctx, args[1:], deps)
	case "delete":
		return runCredentialsDelete(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown credentials subcommand %q (expected list, add, sync, set-default, or delete)", args[0])
	}
}

func runCredentialsList(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("credentials list", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	providerFlag := fs.String("provider", "", "Optional provider filter: anthropic|openai|google (or claude|codex|antigravity)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	provider := ""
	if strings.TrimSpace(*providerFlag) != "" {
		var err error
		provider, err = resolveCredentialProvider(*providerFlag)
		if err != nil {
			return err
		}
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	items, err := client.ListCredentials(ctx, provider)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, items)
	}

	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tPROVIDER\tLABEL\tMODE\tDEFAULT\tMASKED\tACTIVE_WORKERS")
	for _, it := range items {
		def := ""
		if it.IsDefault {
			def = "yes"
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t••••%s\t%d\n",
			it.CredentialID, it.Provider, it.Label, it.AuthMode, def, fallbackStr(it.Last4, "****"), it.ActiveWorkers)
	}
	return tw.Flush()
}

func runCredentialsAdd(ctx context.Context, args []string, deps Dependencies) error {
	target, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("credentials add", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	label := fs.String("label", "", "Account label (required, e.g. 'Claude Max #1')")
	mode := fs.String("mode", "api_key", "Auth mode: api_key|oauth_token|auth_bundle")
	fromEnv := fs.String("from-env", "", "Read secret/bundle from the named environment variable")
	fromFile := fs.String("from-file", "", "Read secret/bundle from the given file path")
	isDefault := fs.Bool("default", false, "Set this account as default for its provider")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if target == "" && fs.NArg() > 0 {
		target = fs.Arg(0)
	}
	provider, err := resolveCredentialProvider(target)
	if err != nil {
		return errors.New("usage: exorig credentials add <claude|codex|antigravity> --label <name> --mode api_key|oauth_token|auth_bundle [--from-env VAR | --from-file PATH] [--default]")
	}
	cleanLabel := strings.TrimSpace(*label)
	if cleanLabel == "" {
		return errors.New("--label is required")
	}
	if err := validateEnum("--mode", *mode, validCredAuthModes); err != nil {
		return err
	}

	rawValue, err := readCredentialInput(*mode, *fromEnv, *fromFile, provider, deps)
	if err != nil {
		return err
	}

	req := api.CreateCredentialRequest{
		Provider:  provider,
		Label:     cleanLabel,
		AuthMode:  *mode,
		IsDefault: *isDefault,
	}
	if *mode == "auth_bundle" {
		if !json.Valid([]byte(rawValue)) {
			return errors.New("credential bundle is not valid JSON")
		}
		req.AuthBundleJSON = rawValue
	} else {
		req.SecretValue = rawValue
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	created, err := client.CreateCredential(ctx, req)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, created)
	}
	fmt.Fprintf(deps.Out, "Saved credential %s (%s · %s · %s · masked: ••••%s)\n",
		created.CredentialID, created.Label, created.Provider, created.AuthMode, fallbackStr(created.Last4, "****"))
	return nil
}

func runCredentialsSync(ctx context.Context, args []string, deps Dependencies) error {
	target, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("credentials sync", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	label := fs.String("label", "", "Account label (required, e.g. 'Codex Pro #1')")
	fromFile := fs.String("from-file", "", "Optional explicit path to local credential file")
	isDefault := fs.Bool("default", false, "Set this account as default for its provider")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if target == "" && fs.NArg() > 0 {
		target = fs.Arg(0)
	}
	provider, err := resolveCredentialProvider(target)
	if err != nil {
		return errors.New("usage: exorig credentials sync <claude|codex|antigravity> --label <name> [--from-file PATH] [--default]")
	}
	cleanLabel := strings.TrimSpace(*label)
	if cleanLabel == "" {
		return errors.New("--label is required")
	}

	req := api.CreateCredentialRequest{
		Provider:  provider,
		Label:     cleanLabel,
		IsDefault: *isDefault,
	}

	home, homeErr := deps.HomeDir()
	switch provider {
	case "anthropic":
		req.AuthMode = "oauth_token"
		if *fromFile != "" {
			data, rerr := os.ReadFile(*fromFile)
			if rerr != nil {
				return fmt.Errorf("read token file: %w", rerr)
			}
			req.SecretValue = strings.TrimSpace(string(data))
		} else if tok := strings.TrimSpace(deps.Getenv("CLAUDE_CODE_OAUTH_TOKEN")); tok != "" {
			req.SecretValue = tok
		} else {
			fmt.Fprintln(deps.ErrOut, "Tip: run `claude setup-token` first to obtain your Claude subscription OAuth token.")
			tok, rerr := ReadSecret(deps.In, deps.ErrOut, "Paste Claude OAuth token (hidden): ")
			if rerr != nil {
				return rerr
			}
			req.SecretValue = tok
		}
		if req.SecretValue == "" {
			return errors.New("Claude OAuth token is empty; run `claude setup-token` or set CLAUDE_CODE_OAUTH_TOKEN")
		}

	case "openai":
		req.AuthMode = "auth_bundle"
		path := *fromFile
		if path == "" {
			if homeErr != nil {
				return fmt.Errorf("resolve home directory for ~/.codex/auth.json: %w", homeErr)
			}
			path = filepath.Join(home, ".codex", "auth.json")
		}
		data, rerr := os.ReadFile(path)
		if rerr != nil {
			if errors.Is(rerr, os.ErrNotExist) {
				return fmt.Errorf("Codex credentials file not found at %s; run `codex login --device-auth` first or pass --from-file", path)
			}
			return fmt.Errorf("read Codex credentials file %s: %w", path, rerr)
		}
		bundle := strings.TrimSpace(string(data))
		if !json.Valid([]byte(bundle)) {
			return fmt.Errorf("Codex credentials file %s is not valid JSON", path)
		}
		req.AuthBundleJSON = bundle

	case "google":
		if *fromFile != "" {
			data, rerr := os.ReadFile(*fromFile)
			if rerr != nil {
				return fmt.Errorf("read Antigravity credentials file: %w", rerr)
			}
			content := strings.TrimSpace(string(data))
			if json.Valid([]byte(content)) {
				req.AuthMode = "auth_bundle"
				req.AuthBundleJSON = content
			} else {
				req.AuthMode = "oauth_token"
				req.SecretValue = content
			}
		} else if tok := strings.TrimSpace(deps.Getenv("ANTIGRAVITY_OAUTH_TOKEN")); tok != "" {
			req.AuthMode = "oauth_token"
			req.SecretValue = tok
		} else if tok := strings.TrimSpace(deps.Getenv("GEMINI_OAUTH_TOKEN")); tok != "" {
			req.AuthMode = "oauth_token"
			req.SecretValue = tok
		} else {
			defaultPath := ""
			if homeErr == nil {
				defaultPath = filepath.Join(home, ".gemini", "oauth_creds.json")
			}
			if defaultPath != "" {
				if data, rerr := os.ReadFile(defaultPath); rerr == nil {
					bundle := strings.TrimSpace(string(data))
					if !json.Valid([]byte(bundle)) {
						return fmt.Errorf("credentials file %s is not valid JSON", defaultPath)
					}
					req.AuthMode = "auth_bundle"
					req.AuthBundleJSON = bundle
				}
			}
			if req.AuthBundleJSON == "" && req.SecretValue == "" {
				tok, rerr := ReadSecret(deps.In, deps.ErrOut, "Paste Antigravity OAuth token (or pass --from-file ~/.gemini/oauth_creds.json): ")
				if rerr != nil {
					return rerr
				}
				req.AuthMode = "oauth_token"
				req.SecretValue = tok
			}
		}
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	created, err := client.CreateCredential(ctx, req)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, created)
	}
	fmt.Fprintf(deps.Out, "Synced %s account %q (%s · %s · masked: ••••%s)\n",
		created.Provider, created.Label, created.CredentialID, created.AuthMode, fallbackStr(created.Last4, "****"))
	return nil
}

func runCredentialsSetDefault(ctx context.Context, args []string, deps Dependencies) error {
	credID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("credentials set-default", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if credID == "" && fs.NArg() > 0 {
		credID = fs.Arg(0)
	}
	credID = strings.TrimSpace(credID)
	if credID == "" {
		return errors.New("usage: exorig credentials set-default <credential-id>")
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	tr := true
	updated, err := client.UpdateCredential(ctx, credID, api.UpdateCredentialRequest{IsDefault: &tr})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, updated)
	}
	fmt.Fprintf(deps.Out, "Set default %s credential to %s (%s)\n", updated.Provider, updated.CredentialID, updated.Label)
	return nil
}

func runCredentialsDelete(ctx context.Context, args []string, deps Dependencies) error {
	credID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("credentials delete", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if credID == "" && fs.NArg() > 0 {
		credID = fs.Arg(0)
	}
	credID = strings.TrimSpace(credID)
	if credID == "" {
		return errors.New("usage: exorig credentials delete <credential-id>")
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	if err := client.DeleteCredential(ctx, credID); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, map[string]any{"credential_id": credID, "deleted": true})
	}
	fmt.Fprintf(deps.Out, "Deleted credential %s\n", credID)
	return nil
}

func readCredentialInput(mode, fromEnv, fromFile, provider string, deps Dependencies) (string, error) {
	if fromFile != "" {
		data, err := os.ReadFile(fromFile)
		if err != nil {
			return "", fmt.Errorf("read credential file: %w", err)
		}
		val := strings.TrimSpace(string(data))
		if val == "" {
			return "", errors.New("credential file is empty")
		}
		return val, nil
	}
	if fromEnv != "" {
		val := strings.TrimSpace(deps.Getenv(fromEnv))
		if val == "" {
			return "", fmt.Errorf("environment variable %s is unset or empty", fromEnv)
		}
		return val, nil
	}
	prompt := fmt.Sprintf("Enter %s %s (hidden): ", provider, mode)
	return ReadSecret(deps.In, deps.ErrOut, prompt)
}

func runCheckpointExport(ctx context.Context, args []string, deps Dependencies) error {
	cpID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("checkpoint export", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	policy := fs.String("policy", "manifest-pointer", "Large file policy: inline|git-lfs|manifest-pointer")
	targetGit := fs.String("target-git", "", "Optional target external Git URL")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if cpID == "" && fs.NArg() > 0 {
		cpID = fs.Arg(0)
	}
	if cpID == "" {
		return errors.New("usage: exorig checkpoint export <checkpoint-id> --policy inline|git-lfs|manifest-pointer")
	}
	if err := validateEnum("--policy", *policy, validPolicies); err != nil {
		return err
	}

	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	result, err := client.ExportCheckpoint(ctx, cpID, api.ExportCheckpointRequest{
		LargeFilePolicy: *policy,
		TargetGitURL:    *targetGit,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, result)
	}
	fmt.Fprintf(deps.Out, "Exported checkpoint %s -> branch %s (policy=%s)\nPull Request: %s\n",
		result.CheckpointID, result.Branch, result.LargeFilePolicy, result.PRURL)
	return nil
}

func loadAuthenticatedClient(ctx context.Context, deps Dependencies) (*api.Client, *config.Session, error) {
	sess, err := auth.EnsureValidSession(ctx, deps.SessionPath, deps.HTTPClient, deps.Now(), resolveWorkOSBaseURL(deps))
	if err != nil {
		return nil, nil, err
	}
	token := sess.IDToken
	if sess.AuthProvider == config.AuthProviderWorkOS || token == "" {
		token = sess.AccessToken
	}
	client := api.NewClient(sess.APIBaseURL, token, sess.TenantID)
	if deps.HTTPClient != nil {
		client.HTTPClient = deps.HTTPClient
	}
	return client, sess, nil
}

func formatWorkerStateLabel(state string) string {
	if state == "unreachable" {
		return "unreachable (billing stopped)"
	}
	return state
}

func formatWorkerHourlyRate(wk api.Worker) string {
	if wk.State == "stopped" || wk.State == "unreachable" || wk.GPUPaused {
		return "$0.00/h"
	}
	if wk.HourlyRateUSD > 0 {
		return fmt.Sprintf("$%.2f/h", wk.HourlyRateUSD)
	}
	return "-"
}

func renderWorkersTable(w io.Writer, workers []api.Worker) error {
	tw := tabwriter.NewWriter(w, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tNAME\tROLE\tAGENT\tMODEL\tPROVIDER\tSTATE\tOS\tCOMPUTE\tRATE\tTTL_LEFT\tDISPLAY\tGPU_PAUSED")
	now := time.Now().UTC()
	for _, wk := range workers {
		prov := wk.ActualProvider
		if prov == "" {
			prov = fallbackStr(wk.Spec.Provider, "auto")
		}
		modelCol := fallbackStr(wk.Model, "-")
		if wk.Effort != "" {
			if modelCol == "-" {
				modelCol = "(" + wk.Effort + ")"
			} else {
				modelCol = modelCol + " (" + wk.Effort + ")"
			}
		}
		ttlCol := "-"
		if wk.DeadlineAt != "" && wk.State == "running" {
			ttlCol = formatRemainingTTL(wk.DeadlineAt, now)
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%v\n",
			wk.WorkerID, wk.Name, fallbackStr(wk.Role, "worker"), wk.Agent, modelCol, prov, formatWorkerStateLabel(wk.State),
			wk.Spec.OS, wk.Spec.Compute, formatWorkerHourlyRate(wk), ttlCol, wk.Spec.Display, wk.GPUPaused)
	}
	return tw.Flush()
}

func validateEnum(flagName, value string, allowed []string) error {
	if !slices.Contains(allowed, value) {
		return fmt.Errorf("invalid value %q for %s (allowed: %v)", value, flagName, allowed)
	}
	return nil
}

func extractLeadingPositional(args []string) (string, []string) {
	if len(args) > 0 && len(args[0]) > 0 && args[0][0] != '-' {
		return args[0], args[1:]
	}
	return "", args
}

func writeJSON(w io.Writer, v any) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

func fallbackStr(v, fallback string) string {
	if v == "" {
		return fallback
	}
	return v
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func shortSHA(sha string) string {
	s := strings.TrimSpace(sha)
	if len(s) > 7 {
		return s[:7]
	}
	return s
}

func formatElapsedSeconds(sec float64) string {
	total := int(sec)
	if total < 0 {
		total = 0
	}
	if total >= 3600 {
		return fmt.Sprintf("%dh%02dm", total/3600, (total%3600)/60)
	}
	if total >= 60 {
		return fmt.Sprintf("%dm%02ds", total/60, total%60)
	}
	return fmt.Sprintf("%ds", total)
}

func formatShortTimestamp(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "--:--:--"
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, trimmed); err == nil {
			return t.UTC().Format("15:04:05")
		}
	}
	if len(trimmed) >= 8 {
		return trimmed[len(trimmed)-8:]
	}
	return trimmed
}

func truncateLine(s string, maxLen int) string {
	oneLine := strings.Join(strings.Fields(s), " ")
	if len(oneLine) <= maxLen {
		return oneLine
	}
	return oneLine[:maxLen-1] + "…"
}

func formatReadableLogEntry(entry api.WorkerLogEntry) (string, bool) {
	ts := formatShortTimestamp(entry.Timestamp)
	msg := strings.TrimSpace(entry.Message)
	if msg == "" {
		return "", false
	}
	if strings.HasPrefix(msg, "{") && strings.HasSuffix(msg, "}") {
		var obj map[string]any
		if json.Unmarshal([]byte(msg), &obj) == nil {
			evType, _ := obj["type"].(string)
			switch evType {
			case "rate_limit_event":
				if info, ok := obj["rate_limit_info"].(map[string]any); ok {
					if st, _ := info["status"].(string); st == "allowed" {
						return "", false
					}
				}
				return fmt.Sprintf("[%s] rate_limit: %s", ts, truncateLine(msg, 120)), true
			case "assistant":
				if m, ok := obj["message"].(map[string]any); ok {
					if content, ok := m["content"].([]any); ok {
						parts := make([]string, 0, len(content))
						for _, rawPart := range content {
							pm, ok := rawPart.(map[string]any)
							if !ok {
								continue
							}
							pt, _ := pm["type"].(string)
							switch pt {
							case "text":
								if txt, _ := pm["text"].(string); strings.TrimSpace(txt) != "" {
									parts = append(parts, truncateLine(txt, 160))
								}
							case "tool_use":
								name, _ := pm["name"].(string)
								if name != "" {
									parts = append(parts, "tool:"+name)
								}
							}
						}
						if len(parts) > 0 {
							return fmt.Sprintf("[%s] assistant: %s", ts, strings.Join(parts, " | ")), true
						}
					}
				}
			case "tool_use", "item.started", "item.completed":
				name := ""
				if n, ok := obj["name"].(string); ok {
					name = n
				} else if item, ok := obj["item"].(map[string]any); ok {
					if n, ok := item["type"].(string); ok {
						name = n
					}
					if cmd, ok := item["command"].(string); ok && cmd != "" {
						return fmt.Sprintf("[%s] tool(%s): %s", ts, fallbackStr(name, "exec"), truncateLine(cmd, 140)), true
					}
					if txt, ok := item["text"].(string); ok && txt != "" {
						return fmt.Sprintf("[%s] assistant: %s", ts, truncateLine(txt, 160)), true
					}
				}
				return fmt.Sprintf("[%s] tool: %s", ts, fallbackStr(name, evType)), true
			case "result":
				resText, _ := obj["result"].(string)
				sub, _ := obj["subtype"].(string)
				return fmt.Sprintf("[%s] result(%s): %s", ts, fallbackStr(sub, "done"), truncateLine(firstNonEmptyStr(resText, "completed"), 160)), true
			case "user":
				return "", false
			}
		}
	}
	src := fallbackStr(entry.Source, "system")
	return fmt.Sprintf("[%s] [%s] %s", ts, src, truncateLine(msg, 220)), true
}

func formatUSD(amount float64) string {
	if amount > 0 && amount < 0.01 {
		return fmt.Sprintf("$%.4f", amount)
	}
	return fmt.Sprintf("$%.2f", amount)
}
