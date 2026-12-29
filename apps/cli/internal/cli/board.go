package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/exorig/cli/internal/api"
	"github.com/exorig/cli/internal/config"
)

var validReviewDecisions = []string{"approved", "rejected", "cancelled"}

// loadWorkerClient authenticates worker & board commands via normal WorkOS session when logged in,
// or automatically falls back to worker/foreman-scoped EXORIG_BOARD_TOKEN + EXORIG_BOARD_API_URL
// inside cloud containers with zero manual login required.
func loadWorkerClient(ctx context.Context, deps Dependencies) (*api.Client, bool, error) {
	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err == nil {
		return client, false, nil
	}
	boardToken := strings.TrimSpace(deps.Getenv("EXORIG_BOARD_TOKEN"))
	if boardToken == "" {
		return nil, false, err
	}
	baseURL := firstNonEmptyStr(
		deps.Getenv("EXORIG_BOARD_API_URL"),
		deps.Getenv("EXORIG_API_URL"),
		config.DefaultAPIBaseURL,
	)
	c := api.NewClient(baseURL, boardToken, "")
	if deps.HTTPClient != nil {
		c.HTTPClient = deps.HTTPClient
	}
	return c, true, nil
}

// loadBoardClient authenticates board commands via normal WorkOS session when logged in,
// or automatically falls back to worker-scoped EXORIG_BOARD_TOKEN + EXORIG_BOARD_API_URL
// inside cloud worker containers with zero manual login required.
func loadBoardClient(ctx context.Context, deps Dependencies) (*api.Client, error) {
	c, _, err := loadWorkerClient(ctx, deps)
	return c, err
}

func resolveBoardProjectID(flagVal string, deps Dependencies) (string, error) {
	pid := firstNonEmptyStr(flagVal, deps.Getenv("EXORIG_PROJECT_ID"))
	if pid == "" {
		return "", errors.New("project ID is required (pass --project <id> or set EXORIG_PROJECT_ID)")
	}
	return pid, nil
}

func normalizeBoardPaths(raw []string) []string {
	var out []string
	for _, entry := range raw {
		for _, part := range strings.Split(entry, ",") {
			p := strings.TrimSpace(part)
			if p != "" {
				out = append(out, p)
			}
		}
	}
	return out
}

func runBoard(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("board requires a subcommand: state | read | wait | watch | post | task | lock | round")
	}
	switch args[0] {
	case "state":
		return runBoardState(ctx, args[1:], deps)
	case "read":
		return runBoardRead(ctx, args[1:], deps)
	case "wait":
		return runBoardWait(ctx, args[1:], deps)
	case "watch":
		return runBoardWatch(ctx, args[1:], deps)
	case "post":
		return runBoardPost(ctx, args[1:], deps)
	case "task":
		return runBoardTask(ctx, args[1:], deps)
	case "submit":
		return runBoardTaskSubmit(ctx, args[1:], deps)
	case "review":
		return runBoardTaskReview(ctx, args[1:], deps)
	case "lock":
		return runBoardLock(ctx, args[1:], deps)
	case "round":
		return runBoardRound(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown board subcommand %q (expected state, read, wait, watch, post, task, lock, or round)", args[0])
	}
}

func runBoardState(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("board state", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	round := fs.Int("round", 0, "Optional round filter")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.GetBoardState(ctx, pid, *round)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	pausedLabel := "active"
	budgetInfo := ""
	if res.RoundState != nil {
		if res.RoundState.Paused {
			pausedLabel = "PAUSED"
		}
		totalSpent := res.RoundState.TotalSpentUSD
		if totalSpent == 0 && res.RoundState.SpentUSD > 0 {
			totalSpent = res.RoundState.SpentUSD
		}
		machineSpent := res.RoundState.MachineSpentUSD
		if machineSpent == 0 && totalSpent > 0 && res.RoundState.ToolSpentUSD == 0 {
			machineSpent = totalSpent
		}
		capStr := "unlim"
		if res.RoundState.BudgetUSD > 0 {
			capStr = formatUSD(res.RoundState.BudgetUSD)
		}
		if res.RoundState.BudgetUSD > 0 || totalSpent > 0 || res.RoundState.ToolSpentUSD > 0 {
			budgetInfo = fmt.Sprintf(" | Machine: %s | Tools: %s | Total: %s / %s",
				formatUSD(machineSpent), formatUSD(res.RoundState.ToolSpentUSD), formatUSD(totalSpent), capStr)
		}
	}
	fmt.Fprintf(deps.Out, "Board %s · head=#%d · Round #%d (%s)%s\n",
		res.ProjectID, res.HeadSeq, res.CurrentRound, pausedLabel, budgetInfo)
	fmt.Fprintf(deps.Out, "Counts: open=%d in_progress=%d pending_review=%d approved=%d rejected=%d cancelled=%d\n",
		res.Counts.Open, res.Counts.InProgress, res.Counts.PendingReview, res.Counts.Approved, res.Counts.Rejected, res.Counts.Cancelled)
	allTasks := make([]api.BoardTask, 0, len(res.OpenTasks)+len(res.InProgressTasks)+len(res.PendingReviewTasks))
	allTasks = append(allTasks, res.OpenTasks...)
	allTasks = append(allTasks, res.InProgressTasks...)
	allTasks = append(allTasks, res.PendingReviewTasks...)
	if len(allTasks) > 0 {
		tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
		fmt.Fprintln(tw, "TASK_ID\tSTATUS\tOWNER\tLEASE_EXPIRES\tREV\tTITLE")
		for _, t := range allTasks {
			owner := firstNonEmptyStr(t.OwnerWorkerID, t.OwnerActorID, "-")
			rev := firstNonEmptyStr(t.SubmittedRevision, t.BaseRevision, "-")
			if t.LatestRevision > 0 {
				if rev != "-" {
					rev = fmt.Sprintf("rev #%d (%s)", t.LatestRevision, rev)
				} else {
					rev = fmt.Sprintf("rev #%d", t.LatestRevision)
				}
			}
			fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\n", t.TaskID, t.Status, owner, fallbackStr(t.LeaseExpiresAt, "-"), rev, t.Title)
		}
		if err := tw.Flush(); err != nil {
			return err
		}
	}
	if len(res.ActiveLocks) > 0 {
		fmt.Fprintf(deps.Out, "\nActive Locks (%d):\n", len(res.ActiveLocks))
		lw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
		fmt.Fprintln(lw, "PATH\tOWNER\tTASK_ID\tLEASE_EXPIRES")
		for _, l := range res.ActiveLocks {
			owner := firstNonEmptyStr(l.OwnerWorkerID, l.OwnerActorID, "-")
			fmt.Fprintf(lw, "%s\t%s\t%s\t%s\n", l.Path, owner, fallbackStr(l.TaskID, "-"), fallbackStr(l.LeaseExpiresAt, "-"))
		}
		return lw.Flush()
	}
	return nil
}

func runBoardRead(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("board read", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	since := fs.Int("since", 0, "Return events with seq > since")
	round := fs.Int("round", 0, "Optional round filter")
	limit := fs.Int("limit", 100, "Maximum events to fetch (1..500)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.ReadBoardEvents(ctx, pid, *since, *round, *limit)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	if len(res.Events) == 0 {
		fmt.Fprintf(deps.Out, "No board events after #%d (head=#%d).\n", *since, res.HeadSeq)
		return nil
	}
	for _, ev := range res.Events {
		printBoardEventLine(deps, ev)
	}
	return nil
}

func runBoardWait(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("board wait", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	since := fs.Int("since", 0, "Wait for events with seq > since")
	round := fs.Int("round", 0, "Optional round filter")
	totalTimeout := fs.Duration("timeout", 30*time.Minute, "Maximum total time to wait across 45s chunks")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	if *totalTimeout <= 0 {
		return errors.New("--timeout must be greater than 0")
	}

	deadline := deps.Now().Add(*totalTimeout)
	var lastResp *api.BoardWaitResponse
	for {
		rem := deadline.Sub(deps.Now())
		if rem <= 0 {
			if lastResp == nil {
				lastResp = &api.BoardWaitResponse{HeadSeq: *since, TimedOut: true}
			}
			lastResp.TimedOut = true
			if *asJSON {
				_ = writeJSON(deps.Out, lastResp)
			} else {
				fmt.Fprintf(deps.Out, "Timed out waiting for board events after #%d (head=#%d)\n", *since, lastResp.HeadSeq)
			}
			return fmt.Errorf("timed out waiting for board events after %s", totalTimeout.String())
		}
		chunk := 45
		if sec := int(rem.Seconds()); sec < chunk {
			chunk = sec
		}
		if chunk < 1 {
			chunk = 1
		}
		client, err := loadBoardClient(ctx, deps)
		if err != nil {
			return err
		}
		resp, err := client.WaitBoardEvents(ctx, pid, *since, *round, chunk)
		if err != nil {
			return err
		}
		lastResp = resp
		if !resp.TimedOut || len(resp.Events) > 0 {
			break
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}
	}

	if *asJSON {
		return writeJSON(deps.Out, lastResp)
	}
	for _, ev := range lastResp.Events {
		printBoardEventLine(deps, ev)
	}
	return nil
}

func runBoardWatch(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("board watch", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	since := fs.Int("since", 0, "Stream events after seq")
	round := fs.Int("round", 0, "Optional round filter")
	asJSON := fs.Bool("json", deps.JSON, "Output raw JSON events (NDJSON)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	return client.WatchBoardEvents(ctx, pid, *since, *round, func(ev api.SSEEvent) error {
		if *asJSON {
			fmt.Fprintln(deps.Out, strings.TrimSpace(string(ev.Data)))
			return nil
		}
		var be api.BoardEvent
		if json.Unmarshal(ev.Data, &be) == nil && (be.Seq > 0 || be.Type != "") {
			printBoardEventLine(deps, be)
			return nil
		}
		fmt.Fprintf(deps.Out, "[%s] %s\n", fallbackStr(ev.Event, "event"), strings.TrimSpace(string(ev.Data)))
		return nil
	})
}

func runBoardPost(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("board post", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	message := fs.String("message", "", "Message text to append (required)")
	corrects := fs.Int("corrects", 0, "Optional prior seq to correct via event.corrected")
	taskID := fs.String("task", "", "Optional task ID reference")
	round := fs.Int("round", 0, "Optional round number")
	var artifacts multiStringFlag
	fs.Var(&artifacts, "artifact", "Optional artifact URL (repeatable)")
	idempKey := fs.String("key", "", "Optional idempotency key")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	msg := strings.TrimSpace(*message)
	if msg == "" && fs.NArg() > 0 {
		msg = strings.TrimSpace(strings.Join(fs.Args(), " "))
	}
	if msg == "" {
		return errors.New(`usage: exorig board post [--project <id>] --message "..." [--corrects <seq>] [--task <id>] [--artifact <url>...] [--key <idemp>] [--json]`)
	}
	evType := "note"
	if *corrects > 0 {
		evType = "event.corrected"
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.PostBoardEvent(ctx, pid, api.BoardPostEventRequest{
		Type:           evType,
		Message:        msg,
		CorrectsSeq:    *corrects,
		TaskID:         strings.TrimSpace(*taskID),
		Round:          *round,
		ArtifactURLs:   []string(artifacts),
		IdempotencyKey: strings.TrimSpace(*idempKey),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	printBoardEventLine(deps, res.Event)
	return nil
}

func runBoardTask(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("board task requires a subcommand: create | claim | renew | release | submit | review")
	}
	switch args[0] {
	case "create":
		return runBoardTaskCreate(ctx, args[1:], deps)
	case "claim":
		return runBoardTaskClaim(ctx, args[1:], deps)
	case "renew":
		return runBoardTaskRenew(ctx, args[1:], deps)
	case "release":
		return runBoardTaskRelease(ctx, args[1:], deps)
	case "submit":
		return runBoardTaskSubmit(ctx, args[1:], deps)
	case "review":
		return runBoardTaskReview(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown board task subcommand %q (expected create, claim, renew, release, submit, or review)", args[0])
	}
}

func runBoardTaskCreate(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("board task create", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	title := fs.String("title", "", "Task title (required)")
	desc := fs.String("desc", "", "Optional task description")
	round := fs.Int("round", 0, "Optional round number")
	baseRev := fs.String("base-rev", "", "Optional base VCS revision")
	loreRev := fs.String("lore-rev", "", "Alias for --base-rev")
	var lockPaths multiStringFlag
	fs.Var(&lockPaths, "lock", "Optional file path to lock exclusively on claim (repeatable)")
	var artifacts multiStringFlag
	fs.Var(&artifacts, "artifact", "Optional artifact URL (repeatable)")
	idempKey := fs.String("key", "", "Optional idempotency key")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	cleanTitle := strings.TrimSpace(*title)
	if cleanTitle == "" {
		return errors.New(`usage: exorig board task create [--project <id>] --title "..." [--desc "..."] [--round <n>] [--base-rev <rev>] [--lock <path>...] [--artifact <url>...] [--key <idemp>] [--json]`)
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.CreateBoardTask(ctx, pid, api.BoardTaskCreateRequest{
		Title:          cleanTitle,
		Description:    strings.TrimSpace(*desc),
		Round:          *round,
		BaseRevision:   firstNonEmptyStr(*baseRev, *loreRev),
		LockPaths:      normalizeBoardPaths([]string(lockPaths)),
		ArtifactURLs:   []string(artifacts),
		IdempotencyKey: strings.TrimSpace(*idempKey),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Created task %s (%s) [seq=#%d, status=%s]\n",
		res.Task.TaskID, res.Task.Title, res.Event.Seq, res.Task.Status)
	return nil
}

func runBoardTaskClaim(ctx context.Context, args []string, deps Dependencies) error {
	taskID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("board task claim", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	ttl := fs.Int("ttl", 600, "Lease TTL in seconds (60..3600)")
	var lockPaths multiStringFlag
	fs.Var(&lockPaths, "lock", "Optional file path to lock exclusively on claim (repeatable)")
	idempKey := fs.String("key", "", "Optional idempotency key")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if taskID == "" && fs.NArg() > 0 {
		taskID = fs.Arg(0)
	}
	taskID = strings.TrimSpace(taskID)
	if taskID == "" {
		return errors.New("usage: exorig board task claim <task-id> [--project <id>] [--ttl 600] [--lock <path>...] [--key <idemp>] [--json]")
	}
	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.ClaimBoardTask(ctx, pid, taskID, api.BoardTaskClaimRequest{
		LeaseTTLSec:    *ttl,
		LockPaths:      normalizeBoardPaths([]string(lockPaths)),
		IdempotencyKey: strings.TrimSpace(*idempKey),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Claimed task %s (lease_token=%s, expires=%s, seq=#%d)\n",
		res.Task.TaskID, res.LeaseToken, res.LeaseExpiresAt, res.Event.Seq)
	return nil
}

func runBoardTaskRenew(ctx context.Context, args []string, deps Dependencies) error {
	taskID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("board task renew", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	lease := fs.String("lease", "", "Active lease token (required)")
	ttl := fs.Int("ttl", 600, "Lease TTL in seconds (60..3600)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if taskID == "" && fs.NArg() > 0 {
		taskID = fs.Arg(0)
	}
	taskID = strings.TrimSpace(taskID)
	cleanLease := strings.TrimSpace(*lease)
	if taskID == "" || cleanLease == "" {
		return errors.New("usage: exorig board task renew <task-id> --lease <token> [--project <id>] [--ttl 600] [--json]")
	}
	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.RenewBoardTask(ctx, pid, taskID, api.BoardTaskRenewRequest{
		LeaseToken:  cleanLease,
		LeaseTTLSec: *ttl,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Renewed lease on task %s (expires=%s)\n", res.Task.TaskID, res.LeaseExpiresAt)
	return nil
}

func runBoardTaskRelease(ctx context.Context, args []string, deps Dependencies) error {
	taskID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("board task release", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	lease := fs.String("lease", "", "Optional lease token (required for worker role)")
	reason := fs.String("reason", "", "Optional release reason")
	idempKey := fs.String("key", "", "Optional idempotency key")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if taskID == "" && fs.NArg() > 0 {
		taskID = fs.Arg(0)
	}
	taskID = strings.TrimSpace(taskID)
	if taskID == "" {
		return errors.New(`usage: exorig board task release <task-id> [--lease <token>] [--reason "..."] [--project <id>] [--json]`)
	}
	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.ReleaseBoardTask(ctx, pid, taskID, api.BoardTaskReleaseRequest{
		LeaseToken:     strings.TrimSpace(*lease),
		Reason:         strings.TrimSpace(*reason),
		IdempotencyKey: strings.TrimSpace(*idempKey),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Released task %s back to %s (seq=#%d)\n", res.Task.TaskID, res.Task.Status, res.Event.Seq)
	return nil
}

func runBoardTaskSubmit(ctx context.Context, args []string, deps Dependencies) error {
	taskID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("board task submit", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	lease := fs.String("lease", "", "Active lease token (required for first submit from claimed; optional when resubmitting)")
	leaseToken := fs.String("lease-token", "", "Alias for --lease")
	summary := fs.String("summary", "", "Summary of completed work (required)")
	branch := fs.String("branch", "", "Optional Git branch name")
	commit := fs.String("commit", "", "Optional Git commit SHA")
	rev := fs.String("rev", "", "Optional submitted VCS revision")
	loreRev := fs.String("lore-rev", "", "Alias for --rev")
	var artifacts multiStringFlag
	fs.Var(&artifacts, "artifact", "Optional artifact URL (repeatable)")
	idempKey := fs.String("key", "", "Optional idempotency key")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if taskID == "" && fs.NArg() > 0 {
		taskID = fs.Arg(0)
	}
	taskID = strings.TrimSpace(taskID)
	cleanLease := firstNonEmptyStr(*lease, *leaseToken)
	cleanSummary := strings.TrimSpace(*summary)
	if taskID == "" || cleanSummary == "" {
		return errors.New(`usage: exorig board task submit <task-id> [--lease <token>] --summary "..." [--branch ...] [--commit ...] [--rev <rev>] [--artifact <url>...] [--project <id>] [--key <idemp>] [--json]`)
	}
	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.SubmitBoardTask(ctx, pid, taskID, api.BoardTaskSubmitRequest{
		LeaseToken:        cleanLease,
		Summary:           cleanSummary,
		Branch:            strings.TrimSpace(*branch),
		Commit:            strings.TrimSpace(*commit),
		SubmittedRevision: firstNonEmptyStr(*rev, *loreRev),
		ArtifactURLs:      []string(artifacts),
		IdempotencyKey:    strings.TrimSpace(*idempKey),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	revSuffix := ""
	if res.Task.LatestRevision > 0 {
		revSuffix = fmt.Sprintf(", revision #%d", res.Task.LatestRevision)
	}
	fmt.Fprintf(deps.Out, "Submitted task %s for review (seq=#%d, status=%s%s)\n", res.Task.TaskID, res.Event.Seq, res.Task.Status, revSuffix)
	return nil
}

func runBoardTaskReview(ctx context.Context, args []string, deps Dependencies) error {
	taskID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("board task review", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	decision := fs.String("decision", "", "Review decision: approved|rejected|cancelled (required)")
	note := fs.String("note", "", "Optional review note")
	revision := fs.Int("revision", 0, "Optional submission revision number to pin approval against (returns 409 on stale revision)")
	commit := fs.String("commit", "", "Optional commit SHA / submitted revision to pin approval against")
	noReopen := fs.Bool("no-reopen", false, "When rejecting, do not reopen the task")
	idempKey := fs.String("key", "", "Optional idempotency key")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if taskID == "" && fs.NArg() > 0 {
		taskID = fs.Arg(0)
	}
	taskID = strings.TrimSpace(taskID)
	cleanDecision := strings.TrimSpace(*decision)
	if taskID == "" || cleanDecision == "" {
		return errors.New(`usage: exorig board task review <task-id> --decision approved|rejected|cancelled [--revision <N>] [--commit <sha>] [--note "..."] [--no-reopen] [--project <id>] [--key <idemp>] [--json]`)
	}
	if err := validateEnum("--decision", cleanDecision, validReviewDecisions); err != nil {
		return err
	}
	if *revision < 0 {
		return fmt.Errorf("invalid value %d for --revision (must be positive integer)", *revision)
	}
	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	reopen := !*noReopen
	var revPtr *int
	if *revision > 0 {
		r := *revision
		revPtr = &r
	}
	res, err := client.ReviewBoardTask(ctx, pid, taskID, api.BoardTaskReviewRequest{
		Decision:       cleanDecision,
		Note:           strings.TrimSpace(*note),
		Reopen:         &reopen,
		Revision:       revPtr,
		Commit:         strings.TrimSpace(*commit),
		IdempotencyKey: strings.TrimSpace(*idempKey),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	approvedSuffix := ""
	if res.Task.ApprovedRevision > 0 {
		approvedSuffix = fmt.Sprintf(", approved revision #%d", res.Task.ApprovedRevision)
	}
	fmt.Fprintf(deps.Out, "Reviewed task %s -> %s (status=%s, seq=#%d%s)\n",
		res.Task.TaskID, cleanDecision, res.Task.Status, res.Event.Seq, approvedSuffix)
	return nil
}

func runBoardLock(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("board lock requires a subcommand: acquire | release")
	}
	switch args[0] {
	case "acquire":
		return runBoardLockAcquire(ctx, args[1:], deps)
	case "release":
		return runBoardLockRelease(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown board lock subcommand %q (expected acquire or release)", args[0])
	}
}

func runBoardLockAcquire(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("board lock acquire", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	var paths multiStringFlag
	fs.Var(&paths, "path", "Normalized file path to lock exclusively (repeatable)")
	taskID := fs.String("task", "", "Optional task ID associated with the lock")
	ttl := fs.Int("ttl", 600, "Optional lock lease TTL in seconds")
	idempKey := fs.String("key", "", "Optional idempotency key")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	normalized := normalizeBoardPaths([]string(paths))
	if len(normalized) == 0 {
		return errors.New("usage: exorig board lock acquire --path <path>... [--task <id>] [--ttl 600] [--project <id>] [--key <idemp>] [--json]")
	}
	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.AcquireBoardLocks(ctx, pid, api.BoardLockAcquireRequest{
		Paths:          normalized,
		TaskID:         strings.TrimSpace(*taskID),
		LeaseTTLSec:    *ttl,
		IdempotencyKey: strings.TrimSpace(*idempKey),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	locks := res.AcquiredLocks
	if len(locks) == 0 {
		locks = res.Locks
	}
	fmt.Fprintf(deps.Out, "Acquired %d exclusive lock(s) (expires=%s)\n", len(locks), fallbackStr(res.LeaseExpiresAt, "-"))
	for _, l := range locks {
		fmt.Fprintf(deps.Out, "  %s (owner=%s, task=%s)\n", l.Path, firstNonEmptyStr(l.OwnerWorkerID, l.OwnerActorID, "-"), fallbackStr(l.TaskID, "-"))
	}
	return nil
}

func runBoardLockRelease(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("board lock release", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	var paths multiStringFlag
	fs.Var(&paths, "path", "Normalized file path to release (repeatable)")
	taskID := fs.String("task", "", "Optional task ID whose locks to release")
	lease := fs.String("lease", "", "Optional lease token")
	leaseToken := fs.String("lease-token", "", "Alias for --lease")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	normalized := normalizeBoardPaths([]string(paths))
	tok := firstNonEmptyStr(*lease, *leaseToken)
	tid := strings.TrimSpace(*taskID)
	if len(normalized) == 0 && tok == "" && tid == "" {
		return errors.New("usage: exorig board lock release [--path <path>...] [--task <id>] [--lease <token>] [--project <id>] [--json]")
	}
	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.ReleaseBoardLocks(ctx, pid, api.BoardLockReleaseRequest{
		Paths:      normalized,
		LeaseToken: tok,
		TaskID:     tid,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	count := res.ReleasedCount
	if count == 0 {
		count = len(res.ReleasedPaths)
	}
	fmt.Fprintf(deps.Out, "Released %d path lock(s)\n", count)
	return nil
}

func runBoardRound(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("board round requires an action: start | pause | resume | budget")
	}
	sub := strings.ToLower(strings.TrimSpace(args[0]))
	action := sub
	if sub == "budget" {
		action = "set_budget"
	}
	switch action {
	case "start", "pause", "resume", "set_budget":
	default:
		return fmt.Errorf("unknown board round subcommand %q (expected start, pause, resume, or budget)", args[0])
	}

	fs := flag.NewFlagSet("board round "+sub, flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	round := fs.Int("round", 0, "Optional round number")
	budgetUSD := fs.Float64("budget-usd", -1, "Optional round USD budget limit")
	note := fs.String("note", "", "Optional note")
	idempKey := fs.String("key", "", "Optional idempotency key")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	var budgetPtr *float64
	if *budgetUSD >= 0 {
		v := *budgetUSD
		budgetPtr = &v
	} else if action == "set_budget" {
		return errors.New("--budget-usd is required for `exorig board round budget`")
	}

	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.ManageBoardRound(ctx, pid, api.BoardRoundRequest{
		Action:         action,
		Round:          *round,
		BudgetUSD:      budgetPtr,
		Note:           strings.TrimSpace(*note),
		IdempotencyKey: strings.TrimSpace(*idempKey),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Round #%d updated (action=%s, paused=%v, budget=%s, seq=#%d)\n",
		res.RoundState.Round, action, res.RoundState.Paused, formatUSD(res.RoundState.BudgetUSD), res.Event.Seq)
	return nil
}

func runAccount(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 || args[0] != "overview" {
		return errors.New("usage: exorig account overview [--json]")
	}
	fs := flag.NewFlagSet("account overview", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.GetAccountOverview(ctx)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Account %s · Machines: %d / %d · Monthly Spend: %s / %s (hard_stop=%v)\n",
		res.TenantID, res.RunningMachines, res.MaxConcurrentMachines,
		formatUSD(res.SpentUSDMonthly), formatUSD(res.BudgetUSDMonthly), res.HardStopTriggered)
	if len(res.Projects) == 0 {
		return nil
	}
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "PROJECT_ID\tNAME\tROUND\tSTATE\tROUND_SPEND\tWORKERS\tOPEN/PROG/REV\tHEAD")
	for _, p := range res.Projects {
		st := "active"
		if p.Paused {
			st = "paused"
		}
		spendStr := formatUSD(p.RoundSpentUSD)
		if p.RoundBudgetUSD > 0 {
			spendStr += " / " + formatUSD(p.RoundBudgetUSD)
		}
		fmt.Fprintf(tw, "%s\t%s\t#%d\t%s\t%s\t%d\t%d/%d/%d\t#%d\n",
			p.ProjectID, p.Name, p.CurrentRound, st, spendStr, p.RunningWorkers,
			p.OpenTasks, p.InProgressTasks, p.PendingReviewTasks, p.HeadSeq)
	}
	return tw.Flush()
}

func printBoardEventLine(deps Dependencies, ev api.BoardEvent) {
	ts := formatShortTimestamp(ev.Timestamp)
	body := firstNonEmptyStr(ev.Message, ev.Summary)
	if ev.CorrectsSeq > 0 {
		body = fmt.Sprintf("(corrects #%d) %s", ev.CorrectsSeq, body)
	}
	if ev.TaskID != "" {
		body = fmt.Sprintf("[%s] %s", ev.TaskID, body)
	}
	fmt.Fprintf(deps.Out, "#%d [%s] [%s:%s] %s: %s\n",
		ev.Seq, ts, fallbackStr(ev.ActorRole, "actor"), fallbackStr(ev.ActorID, "-"), fallbackStr(ev.Type, "event"), body)
}
