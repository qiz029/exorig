package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"text/tabwriter"
	"time"

	"github.com/exorig/cli/internal/api"
	"github.com/exorig/cli/internal/auth"
	"github.com/exorig/cli/internal/config"
)

const Version = "0.1.0"

var (
	validAgents   = []string{"claude-code", "codex", "antigravity"}
	validOS       = []string{"windows", "linux"}
	validCompute  = []string{"cpu-small", "cpu-large", "gpu-l4", "gpu-a10g"}
	validDisplay  = []string{"headless", "virtual-gui"}
	validPricing  = []string{"spot", "on-demand"}
	validPolicies = []string{"inline", "git-lfs", "manifest-pointer"}
)

// Dependencies allows injecting IO, HTTP client, session path, and browser launcher in tests.
type Dependencies struct {
	Out         io.Writer
	ErrOut      io.Writer
	SessionPath string
	HTTPClient  *http.Client
	OpenBrowser func(url string) error
	Now         func() time.Time
}

func (d *Dependencies) normalize() {
	if d.Out == nil {
		d.Out = os.Stdout
	}
	if d.ErrOut == nil {
		d.ErrOut = os.Stderr
	}
	if d.OpenBrowser == nil {
		d.OpenBrowser = auth.OpenBrowserURL
	}
	if d.Now == nil {
		d.Now = time.Now
	}
}

// Execute parses CLI arguments and executes the requested command.
func Execute(ctx context.Context, args []string, deps Dependencies) error {
	deps.normalize()
	if len(args) == 0 {
		printUsage(deps.Out)
		return nil
	}

	switch args[0] {
	case "-h", "--help", "help":
		printUsage(deps.Out)
		return nil
	case "version", "--version":
		fmt.Fprintf(deps.Out, "exorig %s\n", Version)
		return nil
	case "login":
		return runLogin(ctx, args[1:], deps)
	case "whoami":
		return runWhoami(ctx, args[1:], deps)
	case "status":
		return runStatus(ctx, args[1:], deps)
	case "worker":
		return runWorker(ctx, args[1:], deps)
	case "dcv":
		return runDCV(ctx, args[1:], deps)
	case "checkpoint":
		return runCheckpoint(ctx, args[1:], deps)
	default:
		printUsage(deps.ErrOut)
		return fmt.Errorf("unknown command %q", args[0])
	}
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, `exorig - Multi-Tenant Cloud Agent Workstation CLI

Usage:
  exorig <command> [subcommand] [flags]

Commands:
  login                                Authenticate via unified Cognito/Web OIDC (PKCE + Device Flow fallback)
  whoami                               Show authenticated operator, tenant claim, and session metadata
  status                               Show tenant L0 realtime budget usage and active workers
  worker spawn [flags]                 Provision a cloud worker machine (L1 + L3)
  worker list                          List tenant workers and their compute state
  worker stop <worker-id>              Snapshot worker state to S3 and stop underlying machine
  worker resume <worker-id> [flags]    Restore worker from S3 snapshot (optionally switching --agent)
  dcv <worker-id>                      Fetch NICE DCV stream ticket URL and open browser
  checkpoint list                      List L2 semantic checkpoints
  checkpoint export <id> [flags]       Export L2 checkpoint to external Git PR branch
  version                              Print CLI version`)
}

func runLogin(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)

	authority := fs.String("authority", os.Getenv("EXORIG_OIDC_AUTHORITY"), "OIDC issuer/authority URL")
	clientID := fs.String("client-id", os.Getenv("EXORIG_OIDC_CLIENT_ID"), "OIDC public client ID")
	apiURL := fs.String("api-url", os.Getenv("EXORIG_API_URL"), "ExoRig Control Plane API base URL")
	webURL := fs.String("web-url", os.Getenv("EXORIG_WEB_URL"), "Optional Web Console URL for /cli-auth approval")
	scopes := fs.String("scopes", "openid profile email", "OAuth2 scopes")
	deviceFlow := fs.Bool("device", false, "Use OAuth2 Device Authorization Flow instead of localhost PKCE")
	noBrowser := fs.Bool("no-browser", false, "Do not attempt to open system browser automatically")

	if err := fs.Parse(args); err != nil {
		return err
	}

	sess, err := auth.Login(ctx, auth.LoginOptions{
		Authority:     *authority,
		ClientID:      *clientID,
		APIBaseURL:    *apiURL,
		WebConsoleURL: *webURL,
		Scopes:        *scopes,
		UseDeviceFlow: *deviceFlow,
		NoBrowser:     *noBrowser,
		HTTPClient:    deps.HTTPClient,
		OpenBrowser:   deps.OpenBrowser,
		Out:           deps.Out,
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
	fmt.Fprintf(deps.Out, "Authenticated as %s (tenant: %s) via %s.\nSession saved securely to %s\n",
		fallbackStr(sess.Email, sess.Subject), sess.TenantID, sess.AuthFlow, path)
	return nil
}

func runWhoami(_ context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("whoami", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	sess, err := config.LoadSession(deps.SessionPath)
	if err != nil {
		return err
	}

	if *asJSON {
		return writeJSON(deps.Out, map[string]any{
			"tenant_id":    sess.TenantID,
			"sub":          sess.Subject,
			"email":        sess.Email,
			"name":         sess.Name,
			"api_base_url": sess.APIBaseURL,
			"auth_flow":    sess.AuthFlow,
			"expires_at":   sess.ExpiresAt,
			"expired":      sess.IsExpired(deps.Now()),
		})
	}

	fmt.Fprintf(deps.Out, "Tenant:     %s\n", sess.TenantID)
	fmt.Fprintf(deps.Out, "Identity:   %s (%s)\n", fallbackStr(sess.Email, "unknown"), fallbackStr(sess.Subject, "n/a"))
	fmt.Fprintf(deps.Out, "Auth Flow:  %s\n", fallbackStr(sess.AuthFlow, "oidc"))
	fmt.Fprintf(deps.Out, "API URL:    %s\n", fallbackStr(sess.APIBaseURL, "(unset)"))
	fmt.Fprintf(deps.Out, "Expires At: %s (expired=%v)\n", sess.ExpiresAt.Format(time.RFC3339), sess.IsExpired(deps.Now()))
	return nil
}

func runStatus(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, sess, err := loadAuthenticatedClient(deps)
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
	fmt.Fprintf(deps.Out, "Budget:   $%.2f / $%.2f (%.1f%%) [%s]\n",
		status.Budget.SpentUSD, status.Budget.BudgetUSDMonthly, pct, stateLabel)
	fmt.Fprintf(deps.Out, "Machines: %d / %d running\n\n", status.Budget.RunningMachines, status.Budget.MaxConcurrentMachines)

	return renderWorkersTable(deps.Out, status.Workers)
}

func runWorker(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("worker requires a subcommand: spawn | list | stop | resume")
	}
	switch args[0] {
	case "spawn":
		return runWorkerSpawn(ctx, args[1:], deps)
	case "list":
		return runWorkerList(ctx, args[1:], deps)
	case "stop":
		return runWorkerStop(ctx, args[1:], deps)
	case "resume":
		return runWorkerResume(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown worker subcommand %q (expected spawn, list, stop, or resume)", args[0])
	}
}

func runWorkerSpawn(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("worker spawn", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)

	agent := fs.String("agent", "claude-code", "Agent adapter: claude-code|codex|antigravity")
	osName := fs.String("os", "linux", "Machine OS: windows|linux")
	compute := fs.String("compute", "cpu-small", "Compute tier: cpu-small|cpu-large|gpu-l4|gpu-a10g")
	display := fs.String("display", "headless", "Display mode: headless|virtual-gui")
	pricing := fs.String("pricing", "spot", "Pricing mode: spot|on-demand")
	name := fs.String("name", "", "Optional worker name")
	imageID := fs.String("image-id", "", "Optional golden AMI ID")
	scratchNVMe := fs.Bool("scratch-nvme", false, "Attach local NVMe scratch disk")
	ttlIdle := fs.Int("ttl-idle", 20, "Idle timeout in minutes")
	ttlMax := fs.Int("ttl-max", 240, "Max lifetime in minutes")
	asJSON := fs.Bool("json", false, "Output JSON")

	if err := fs.Parse(args); err != nil {
		return err
	}

	if err := validateEnum("--agent", *agent, validAgents); err != nil {
		return err
	}
	if err := validateEnum("--os", *osName, validOS); err != nil {
		return err
	}
	if err := validateEnum("--compute", *compute, validCompute); err != nil {
		return err
	}
	if err := validateEnum("--display", *display, validDisplay); err != nil {
		return err
	}
	if err := validateEnum("--pricing", *pricing, validPricing); err != nil {
		return err
	}

	client, _, err := loadAuthenticatedClient(deps)
	if err != nil {
		return err
	}

	worker, err := client.SpawnWorker(ctx, api.SpawnWorkerRequest{
		Name:           *name,
		Agent:          *agent,
		OS:             *osName,
		Compute:        *compute,
		Display:        *display,
		Pricing:        *pricing,
		ImageID:        *imageID,
		ScratchNVMe:    *scratchNVMe,
		TTLIdleMinutes: *ttlIdle,
		TTLMaxMinutes:  *ttlMax,
	})
	if err != nil {
		return err
	}

	if *asJSON {
		return writeJSON(deps.Out, worker)
	}
	fmt.Fprintf(deps.Out, "Spawned worker %s (%s) agent=%s os=%s compute=%s display=%s state=%s\n",
		worker.WorkerID, fallbackStr(worker.Name, worker.WorkerID), worker.Agent,
		worker.Spec.OS, worker.Spec.Compute, worker.Spec.Display, worker.State)
	return nil
}

func runWorkerList(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("worker list", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, _, err := loadAuthenticatedClient(deps)
	if err != nil {
		return err
	}
	workers, err := client.ListWorkers(ctx)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, workers)
	}
	return renderWorkersTable(deps.Out, workers)
}

func runWorkerStop(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("worker stop", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return errors.New("usage: exorig worker stop <worker-id>")
	}
	workerID := fs.Arg(0)

	client, _, err := loadAuthenticatedClient(deps)
	if err != nil {
		return err
	}
	worker, err := client.StopWorker(ctx, workerID)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, worker)
	}
	fmt.Fprintf(deps.Out, "Stopped worker %s (state=%s, snapshot_seq=%d)\n",
		worker.WorkerID, worker.State, worker.SnapshotSeq)
	return nil
}

func runWorkerResume(ctx context.Context, args []string, deps Dependencies) error {
	// Support both `exorig worker resume <id> --agent codex` and `exorig worker resume --agent codex <id>`
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("worker resume", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	agent := fs.String("agent", "", "Optional target agent adapter to switch to: claude-code|codex|antigravity")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	if workerID == "" {
		return errors.New("usage: exorig worker resume <worker-id> [--agent claude-code|codex|antigravity]")
	}
	if *agent != "" {
		if err := validateEnum("--agent", *agent, validAgents); err != nil {
			return err
		}
	}

	client, _, err := loadAuthenticatedClient(deps)
	if err != nil {
		return err
	}
	worker, err := client.ResumeWorker(ctx, workerID, *agent)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, worker)
	}
	fmt.Fprintf(deps.Out, "Resumed worker %s agent=%s state=%s (snapshot_seq=%d)\n",
		worker.WorkerID, worker.Agent, worker.State, worker.SnapshotSeq)
	return nil
}

func runDCV(ctx context.Context, args []string, deps Dependencies) error {
	workerID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("dcv", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	ttl := fs.Int("ttl", 30, "NICE DCV ticket TTL in minutes")
	noOpen := fs.Bool("no-open", false, "Print DCV URL without launching browser")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if workerID == "" && fs.NArg() > 0 {
		workerID = fs.Arg(0)
	}
	if workerID == "" {
		return errors.New("usage: exorig dcv <worker-id> [--ttl 30] [--no-open]")
	}

	client, _, err := loadAuthenticatedClient(deps)
	if err != nil {
		return err
	}
	ticket, err := client.GetDCVTicket(ctx, workerID, *ttl)
	if err != nil {
		return err
	}
	if !*noOpen {
		if err := deps.OpenBrowser(ticket.DCVURL); err != nil {
			fmt.Fprintf(deps.ErrOut, "Warning: could not open browser (%v)\n", err)
		}
	}
	if *asJSON {
		return writeJSON(deps.Out, ticket)
	}
	fmt.Fprintf(deps.Out, "NICE DCV Stream URL (%s, expires %s):\n  %s\n",
		ticket.WorkerID, ticket.ExpiresAt, ticket.DCVURL)
	return nil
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
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, _, err := loadAuthenticatedClient(deps)
	if err != nil {
		return err
	}
	cps, err := client.ListCheckpoints(ctx)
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

func runCheckpointExport(ctx context.Context, args []string, deps Dependencies) error {
	cpID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("checkpoint export", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	policy := fs.String("policy", "manifest-pointer", "Large file policy: inline|git-lfs|manifest-pointer")
	targetGit := fs.String("target-git", "", "Optional target external Git URL")
	asJSON := fs.Bool("json", false, "Output JSON")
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

	client, _, err := loadAuthenticatedClient(deps)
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

func loadAuthenticatedClient(deps Dependencies) (*api.Client, *config.Session, error) {
	sess, err := config.LoadSession(deps.SessionPath)
	if err != nil {
		return nil, nil, err
	}
	if sess.IsExpired(deps.Now()) {
		return nil, nil, errors.New("stored OIDC session has expired; run `exorig login` to re-authenticate")
	}
	client := api.NewClient(sess.APIBaseURL, sess.AccessToken, sess.TenantID)
	if deps.HTTPClient != nil {
		client.HTTPClient = deps.HTTPClient
	}
	return client, sess, nil
}

func renderWorkersTable(w io.Writer, workers []api.Worker) error {
	tw := tabwriter.NewWriter(w, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tNAME\tAGENT\tSTATE\tOS\tCOMPUTE\tDISPLAY\tGPU_PAUSED")
	for _, wk := range workers {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%v\n",
			wk.WorkerID, wk.Name, wk.Agent, wk.State, wk.Spec.OS, wk.Spec.Compute, wk.Spec.Display, wk.GPUPaused)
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
