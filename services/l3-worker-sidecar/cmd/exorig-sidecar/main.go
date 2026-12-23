package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/exorig/l3-worker-sidecar/internal/acpbridge"
	"github.com/exorig/l3-worker-sidecar/internal/gui"
	"github.com/exorig/l3-worker-sidecar/internal/snapshot"
	"github.com/exorig/l3-worker-sidecar/internal/spot"
)

const defaultSidecarListenAddr = ":9443"

type serveConfig struct {
	ListenAddr       string
	Mode             string
	WorkspaceDir     string
	ScratchDir       string
	Profile          string
	AdapterCmd       string
	AuthToken        string
	TenantID         string
	WorkerID         string
	StateDir         string
	SnapshotBucket   string
	SnapshotLocalDir string
	AWSRegion        string
	EnableSpotPoller bool
}

func parseServeFlags(args []string) (serveConfig, error) {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(io.Discard)

	defaultListen := os.Getenv("EXORIG_LISTEN_ADDR")
	if defaultListen == "" {
		defaultListen = defaultSidecarListenAddr
	}
	defaultWorkspace := os.Getenv("EXORIG_WORKSPACE_DIR")
	if defaultWorkspace == "" {
		defaultWorkspace = "/workspace"
	}
	defaultScratch := os.Getenv("EXORIG_SCRATCH_DIR")
	defaultMode := os.Getenv("EXORIG_DISPLAY_MODE")
	if defaultMode == "" {
		defaultMode = "headless"
	}

	var cfg serveConfig
	fs.StringVar(&cfg.ListenAddr, "listen", defaultListen, "HTTP/WS listen address")
	fs.StringVar(&cfg.Mode, "mode", defaultMode, "Runtime display mode (headless|gui-session1|virtual-gui)")
	fs.StringVar(&cfg.WorkspaceDir, "workspace", defaultWorkspace, "Worker workspace directory")
	fs.StringVar(&cfg.ScratchDir, "scratch", defaultScratch, "Ephemeral NVMe scratch directory")
	fs.StringVar(&cfg.Profile, "profile", "claude-code", "ACP adapter profile (claude-code|codex|antigravity)")
	fs.StringVar(&cfg.AdapterCmd, "adapter-cmd", "", "Optional override command for ACP adapter")
	fs.StringVar(&cfg.AuthToken, "auth-token", os.Getenv("EXORIG_SIDECAR_TOKEN"), "Bearer token required on /acp WebSocket")
	fs.StringVar(&cfg.TenantID, "tenant-id", os.Getenv("EXORIG_TENANT_ID"), "Tenant ID for emergency S3 snapshots")
	fs.StringVar(&cfg.WorkerID, "worker-id", os.Getenv("EXORIG_WORKER_ID"), "Worker ID for emergency S3 snapshots")
	fs.StringVar(&cfg.StateDir, "state-dir", os.Getenv("EXORIG_STATE_DIR"), "Agent native state directory to snapshot")
	fs.StringVar(&cfg.SnapshotBucket, "snapshot-bucket", os.Getenv("EXORIG_SNAPSHOT_BUCKET"), "S3 bucket for dual-track snapshots")
	fs.StringVar(&cfg.SnapshotLocalDir, "snapshot-local-dir", os.Getenv("EXORIG_SNAPSHOT_LOCAL_DIR"), "Optional local snapshot directory override")
	fs.StringVar(&cfg.AWSRegion, "aws-region", os.Getenv("AWS_REGION"), "AWS region for S3 snapshot backend")
	fs.BoolVar(&cfg.EnableSpotPoller, "spot-poller", true, "Enable EC2 IMDSv2 2-minute Spot interruption poller")

	if err := fs.Parse(args); err != nil {
		return serveConfig{}, err
	}
	return cfg, nil
}

func main() {
	if len(os.Args) < 2 {
		if err := runServe(os.Args[1:]); err != nil {
			log.Fatal(err)
		}
		return
	}

	var err error
	switch os.Args[1] {
	case "serve":
		err = runServe(os.Args[2:])
	case "emergency-snapshot":
		err = runEmergencySnapshot(context.Background(), os.Args[2:], os.Stdout)
	case "gui-exec":
		err = runGuiExec(context.Background(), os.Args[2:], os.Stdout)
	case "screenshot":
		err = runScreenshot(context.Background(), os.Args[2:], gui.NewController(), os.Stdout)
	case "record-screen":
		err = runRecordScreen(context.Background(), os.Args[2:], os.Stdout)
	case "capabilities":
		caps := gui.NewController().Capabilities()
		err = json.NewEncoder(os.Stdout).Encode(caps)
	default:
		// Support direct flag invocation (e.g. `exorig-sidecar --mode gui-session1 --listen 0.0.0.0:9443 ...`)
		if strings.HasPrefix(os.Args[1], "-") {
			err = runServe(os.Args[1:])
		} else {
			err = fmt.Errorf("unknown subcommand %q (supported: serve, emergency-snapshot, gui-exec, screenshot, record-screen, capabilities)", os.Args[1])
		}
	}

	if err != nil {
		fmt.Fprintf(os.Stderr, "exorig-sidecar error: %v\n", err)
		os.Exit(1)
	}
}

func runServe(args []string) error {
	cfg, err := parseServeFlags(args)
	if err != nil {
		return fmt.Errorf("parse serve flags: %w", err)
	}

	bridge, err := acpbridge.New(acpbridge.Config{
		Profile:   cfg.Profile,
		Command:   cfg.AdapterCmd,
		WorkDir:   cfg.WorkspaceDir,
		AuthToken: cfg.AuthToken,
	})
	if err != nil {
		return fmt.Errorf("init acp bridge: %w", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	guiCtrl := gui.NewController()

	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":       "ok",
			"service":      "exorig-sidecar",
			"mode":         cfg.Mode,
			"workspace":    cfg.WorkspaceDir,
			"scratch":      cfg.ScratchDir,
			"capabilities": guiCtrl.Capabilities(),
		})
	})
	mux.Handle("/acp", bridge)

	srv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}

	if cfg.EnableSpotPoller {
		poller := spot.NewPoller(spot.Config{
			OnInterruption: func(pCtx context.Context, notice spot.InterruptionNotice) error {
				log.Printf("EC2 Spot interruption notice received: action=%s time=%s", notice.Action, notice.Time)
				if err := executeEmergencySnapshot(pCtx, emergencySnapshotOpts{
					Reason:           "spot-interruption",
					TenantID:         cfg.TenantID,
					WorkerID:         cfg.WorkerID,
					Profile:          cfg.Profile,
					StateDir:         cfg.StateDir,
					Bucket:           cfg.SnapshotBucket,
					LocalDir:         cfg.SnapshotLocalDir,
					AWSRegion:        cfg.AWSRegion,
					PendingActionTag: fmt.Sprintf("spot_%s", notice.Action),
				}); err != nil {
					log.Printf("emergency snapshot warning: %v", err)
				}
				stop()
				return nil
			},
		})
		go func() {
			if pErr := poller.Run(ctx); pErr != nil && ctx.Err() == nil {
				log.Printf("spot poller exited: %v", pErr)
			}
		}()
	}

	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()

	log.Printf("exorig-sidecar listening on %s (mode=%s profile=%s workspace=%s)", cfg.ListenAddr, cfg.Mode, cfg.Profile, cfg.WorkspaceDir)
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		return fmt.Errorf("server error: %w", err)
	}
	return nil
}

type emergencySnapshotOpts struct {
	Reason           string
	TenantID         string
	WorkerID         string
	Profile          string
	ACPSessionID     string
	StateDir         string
	Bucket           string
	LocalDir         string
	AWSRegion        string
	Seq              int
	PendingActionTag string
}

func runEmergencySnapshot(ctx context.Context, args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("emergency-snapshot", flag.ContinueOnError)
	fs.SetOutput(io.Discard)

	var opts emergencySnapshotOpts
	fs.StringVar(&opts.Reason, "reason", "emergency-stop", "Reason triggering the emergency snapshot")
	fs.StringVar(&opts.TenantID, "tenant-id", os.Getenv("EXORIG_TENANT_ID"), "Tenant ID")
	fs.StringVar(&opts.WorkerID, "worker-id", os.Getenv("EXORIG_WORKER_ID"), "Worker ID")
	fs.StringVar(&opts.Profile, "profile", envOrDefault("EXORIG_AGENT_PROFILE", "claude-code"), "ACP agent profile")
	fs.StringVar(&opts.ACPSessionID, "session-id", os.Getenv("EXORIG_ACP_SESSION_ID"), "Active ACP session ID")
	fs.StringVar(&opts.StateDir, "state-dir", os.Getenv("EXORIG_STATE_DIR"), "Agent native state directory")
	fs.StringVar(&opts.Bucket, "bucket", envOrDefault("EXORIG_SNAPSHOT_BUCKET", "exorig-state"), "S3 snapshot bucket")
	fs.StringVar(&opts.LocalDir, "local-dir", os.Getenv("EXORIG_SNAPSHOT_LOCAL_DIR"), "Local filesystem backend root (for testing)")
	fs.StringVar(&opts.AWSRegion, "aws-region", os.Getenv("AWS_REGION"), "AWS region")
	fs.IntVar(&opts.Seq, "seq", 0, "Snapshot sequence number (defaults to current unix timestamp)")

	if err := fs.Parse(args); err != nil {
		return err
	}

	manifest, err := executeEmergencySnapshotManifest(ctx, opts)
	if err != nil {
		return err
	}
	return json.NewEncoder(stdout).Encode(map[string]any{
		"status":   "saved",
		"reason":   opts.Reason,
		"manifest": manifest,
	})
}

func executeEmergencySnapshot(ctx context.Context, opts emergencySnapshotOpts) error {
	_, err := executeEmergencySnapshotManifest(ctx, opts)
	return err
}

func executeEmergencySnapshotManifest(ctx context.Context, opts emergencySnapshotOpts) (snapshot.SnapshotManifest, error) {
	if opts.TenantID == "" || opts.WorkerID == "" || opts.StateDir == "" {
		return snapshot.SnapshotManifest{}, fmt.Errorf("emergency-snapshot requires tenant-id, worker-id, and state-dir (via flags or EXORIG_* env)")
	}
	if opts.Seq <= 0 {
		opts.Seq = int(time.Now().Unix())
	}

	var backend snapshot.StorageBackend
	if opts.LocalDir != "" {
		bucket := opts.Bucket
		if bucket == "" {
			bucket = "exorig-state"
		}
		backend = snapshot.NewLocalFileBackend(bucket, opts.LocalDir)
	} else {
		if opts.Bucket == "" {
			return snapshot.SnapshotManifest{}, fmt.Errorf("emergency-snapshot requires --bucket or EXORIG_SNAPSHOT_BUCKET")
		}
		var err error
		backend, err = snapshot.NewDefaultS3Backend(ctx, opts.Bucket, opts.AWSRegion)
		if err != nil {
			return snapshot.SnapshotManifest{}, err
		}
	}

	pendingAction := opts.PendingActionTag
	if pendingAction == "" {
		pendingAction = "resume_after_" + strings.ReplaceAll(opts.Reason, "-", "_")
	}

	snap := snapshot.NewSnapshotter(backend)
	return snap.Save(ctx, snapshot.SaveRequest{
		TenantID:     opts.TenantID,
		WorkerID:     opts.WorkerID,
		Seq:          opts.Seq,
		AgentProfile: opts.Profile,
		ACPSessionID: opts.ACPSessionID,
		StateDir:     opts.StateDir,
		Handoff: snapshot.HandoffDocument{
			Objective:      fmt.Sprintf("Emergency snapshot triggered by %s", opts.Reason),
			PendingActions: []string{pendingAction},
		},
	})
}

func runGuiExec(ctx context.Context, args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("gui-exec", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	command := fs.String("command", "", "Command to launch in interactive graphical session")
	workDir := fs.String("workdir", "", "Working directory")
	display := fs.String("display", "", "Optional display/desktop target")
	if err := fs.Parse(args); err != nil {
		return err
	}

	ctrl := gui.NewController()
	res, err := ctrl.ExecInteractive(ctx, gui.ExecRequest{
		Command: *command,
		Args:    fs.Args(),
		WorkDir: *workDir,
		Display: *display,
	})
	if err != nil {
		return fmt.Errorf("gui-exec failed: %w", err)
	}
	return json.NewEncoder(stdout).Encode(res)
}

func runScreenshot(ctx context.Context, args []string, ctrl gui.Controller, stdout io.Writer) error {
	fs := flag.NewFlagSet("screenshot", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	format := fs.String("format", "png", "Output encoding: png or base64")
	display := fs.String("display", "", "Optional display target")
	if err := fs.Parse(args); err != nil {
		return err
	}

	res, err := ctrl.CaptureScreen(ctx, gui.CaptureOptions{
		Display: *display,
		Format:  "png",
	})
	if err != nil {
		return fmt.Errorf("screenshot failed: %w", err)
	}

	switch strings.ToLower(*format) {
	case "base64":
		_, err = fmt.Fprintln(stdout, base64.StdEncoding.EncodeToString(res.ImagePNG))
		return err
	case "png":
		_, err = stdout.Write(res.ImagePNG)
		return err
	default:
		return fmt.Errorf("unsupported screenshot format %q (expected png or base64)", *format)
	}
}

func runRecordScreen(ctx context.Context, args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("record-screen", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	seconds := fs.Int("seconds", 10, "Recording duration in seconds")
	outputURI := fs.String("output", "", "Destination file path or s3:// URI")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if *seconds <= 0 {
		return fmt.Errorf("record-screen --seconds must be positive, got %d", *seconds)
	}
	if *outputURI == "" {
		return fmt.Errorf("record-screen requires --output")
	}

	// Report target artifact URI cleanly; concrete OS media encoder hooks into this command.
	_, err := fmt.Fprintln(stdout, *outputURI)
	return err
}

func envOrDefault(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
