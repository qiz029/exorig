package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"text/tabwriter"

	"github.com/exorig/cli/internal/api"
)

func runCheckpoint(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("checkpoint requires a subcommand: list | create | attach | policy | promote | export")
	}
	switch args[0] {
	case "list":
		return runCheckpointList(ctx, args[1:], deps)
	case "create":
		return runCheckpointCreate(ctx, args[1:], deps)
	case "attach":
		return runCheckpointAttach(ctx, args[1:], deps)
	case "policy":
		return runCheckpointPolicy(ctx, args[1:], deps)
	case "promote":
		return runCheckpointPromote(ctx, args[1:], deps)
	case "export":
		return runCheckpointExport(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown checkpoint subcommand %q (expected list, create, attach, policy, promote, or export)", args[0])
	}
}

func runCheckpointList(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("checkpoint list", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, usedBoardToken, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}

	pid := firstNonEmptyStr(*projectID, deps.Getenv("EXORIG_PROJECT_ID"))
	if pid != "" {
		res, projErr := client.ListProjectCheckpoints(ctx, pid)
		if projErr == nil {
			if *asJSON {
				return writeJSON(deps.Out, res)
			}
			lastStr := "none"
			if res.HoursSinceLast != nil {
				lastStr = fmt.Sprintf("%.1fh ago", *res.HoursSinceLast)
			}
			dueStatus := "on cadence"
			if res.MilestoneDue {
				dueStatus = "MILESTONE DUE"
			} else if res.NextAllowedAt != "" {
				dueStatus = "next allowed " + res.NextAllowedAt
			}
			fmt.Fprintf(deps.Out, "Project %s · Cadence: min=%.1fh target=%.1fh · Last: %s · Status: %s\n",
				res.ProjectID, res.Policy.MinIntervalHours, res.Policy.TargetIntervalHours, lastStr, dueStatus)
			if len(res.Checkpoints) == 0 {
				fmt.Fprintln(deps.Out, "No milestone checkpoints recorded yet.")
				return nil
			}
			tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
			fmt.Fprintln(tw, "CHECKPOINT_ID\tTITLE\tBRANCH\tARTIFACTS\tPROMOTED\tCREATED_AT")
			for _, cp := range res.Checkpoints {
				promoted := "-"
				if postID := firstNonEmptyStr(cp.PromotedPostID, cp.ShowcasePostID); postID != "" {
					promoted = postID
				} else if cp.PromotedAt != "" {
					promoted = "yes"
				}
				fmt.Fprintf(tw, "%s\t%s\t%s\t%d\t%s\t%s\n",
					cp.CheckpointID,
					truncateLine(cp.Title, 64),
					fallbackStr(cp.Branch, "-"),
					len(cp.Artifacts),
					promoted,
					fallbackStr(cp.CreatedAt, "-"))
			}
			return tw.Flush()
		}
		if usedBoardToken || !api.IsNotFound(projErr) {
			return projErr
		}
		// Fallback to legacy /v1/checkpoints endpoint when talking to older control planes.
	}

	cps, err := client.ListCheckpointsByProject(ctx, pid)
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

func runCheckpointCreate(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("checkpoint create", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	title := fs.String("title", "", "Milestone checkpoint title (required)")
	explanation := fs.String("explanation", "", "Markdown explanation of this milestone")
	explanationFile := fs.String("explanation-file", "", "Path to a Markdown file with the milestone explanation")
	var artifacts multiStringFlag
	fs.Var(&artifacts, "artifact", "Local file path (auto-uploaded via presign) or existing S3 key starting with tenants/ (repeatable)")
	var captions multiStringFlag
	fs.Var(&captions, "caption", "Optional caption paired by order with --artifact (repeatable)")
	roundID := fs.String("round", "", "Optional board round ID")
	branch := fs.String("branch", "", "Optional Git branch name")
	var commits multiStringFlag
	fs.Var(&commits, "commit", "Optional Git commit SHA included in this milestone (repeatable)")
	var tasks multiStringFlag
	fs.Var(&tasks, "task", "Optional board task ID completed in this milestone (repeatable)")
	spendUSD := fs.Float64("spend-usd", 0, "Optional USD spend attribution for this milestone")
	force := fs.Bool("force", false, "Override the minimum cadence interval guard")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	explicit := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { explicit[f.Name] = true })

	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	titleVal := strings.TrimSpace(*title)
	if titleVal == "" {
		return errors.New("usage: exorig checkpoint create --title <title> (--explanation <md> | --explanation-file <path>) [--artifact <file-or-key>...] [--caption <text>...] [--branch <name>] [--commit <sha>...] [--task <id>...] [--force] [--project <id>] [--json]")
	}
	if strings.TrimSpace(*explanation) != "" && strings.TrimSpace(*explanationFile) != "" {
		return errors.New("specify either --explanation or --explanation-file, not both")
	}
	explanationMD := strings.TrimSpace(*explanation)
	if fpath := strings.TrimSpace(*explanationFile); fpath != "" {
		raw, rerr := os.ReadFile(fpath)
		if rerr != nil {
			return fmt.Errorf("read --explanation-file: %w", rerr)
		}
		explanationMD = strings.TrimSpace(string(raw))
	}
	if explanationMD == "" {
		return errors.New("either --explanation or --explanation-file with non-empty Markdown content is required")
	}

	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}

	resolvedArtifacts, err := resolveCheckpointArtifactsCLI(ctx, client, pid, []string(artifacts), []string(captions), deps)
	if err != nil {
		return err
	}

	req := api.CreateProjectCheckpointRequest{
		Title:         titleVal,
		ExplanationMD: explanationMD,
		Artifacts:     resolvedArtifacts,
		RoundID:       strings.TrimSpace(*roundID),
		Branch:        strings.TrimSpace(*branch),
		CommitSHAs:    normalizeBoardPaths([]string(commits)),
		TaskIDs:       normalizeBoardPaths([]string(tasks)),
		Force:         *force,
	}
	if explicit["spend-usd"] {
		v := *spendUSD
		req.SpendUSD = &v
	}

	res, err := client.CreateProjectCheckpoint(ctx, pid, req)
	if err != nil {
		if tooSoon, ok := api.IsMilestoneTooSoon(err); ok {
			if *asJSON {
				_ = writeJSON(deps.Out, tooSoon)
			} else {
				fmt.Fprintf(deps.ErrOut, "Milestone cadence guard triggered: %s\n  Min interval: %.1fh | Remaining: %.2fh | Next allowed: %s\n  Wait until the interval elapses, or re-run with --force to override.\n",
					fallbackStr(tooSoon.Message, "too soon since last milestone"),
					tooSoon.MinIntervalHours,
					tooSoon.RemainingHours,
					fallbackStr(tooSoon.NextAllowedAt, "-"))
			}
		}
		return err
	}

	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Created checkpoint %s: %s (artifacts=%d, branch=%s, cadence=%.1fh-%.1fh)\n",
		res.Checkpoint.CheckpointID,
		res.Checkpoint.Title,
		len(res.Checkpoint.Artifacts),
		fallbackStr(res.Checkpoint.Branch, "-"),
		res.Policy.MinIntervalHours,
		res.Policy.TargetIntervalHours)
	return nil
}

func runCheckpointAttach(ctx context.Context, args []string, deps Dependencies) error {
	cpID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("checkpoint attach", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	var artifacts multiStringFlag
	fs.Var(&artifacts, "artifact", "Local file path (auto-uploaded via presign) or existing S3 key starting with tenants/ (repeatable, required)")
	var captions multiStringFlag
	fs.Var(&captions, "caption", "Optional caption paired by order with --artifact (repeatable)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if cpID == "" && fs.NArg() > 0 {
		cpID = fs.Arg(0)
	}
	cpID = strings.TrimSpace(cpID)
	if cpID == "" || len(artifacts) == 0 {
		return errors.New("usage: exorig checkpoint attach <checkpoint-id> --artifact <local-file-or-s3-key>... [--caption <text>...] [--project <id>] [--json]")
	}
	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	resolvedArtifacts, err := resolveCheckpointArtifactsCLI(ctx, client, pid, []string(artifacts), []string(captions), deps)
	if err != nil {
		return err
	}
	res, err := client.AttachCheckpointArtifacts(ctx, pid, cpID, api.AttachCheckpointArtifactsRequest{
		Artifacts: resolvedArtifacts,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Attached %d artifact(s) to checkpoint %s (total=%d)\n",
		len(resolvedArtifacts), res.Checkpoint.CheckpointID, len(res.Checkpoint.Artifacts))
	return nil
}

func runCheckpointPolicy(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("checkpoint policy", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	minHours := fs.Float64("min-hours", 0, "Minimum hours required between milestone checkpoints")
	targetHours := fs.Float64("target-hours", 0, "Target hours between milestone checkpoints")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	explicit := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { explicit[f.Name] = true })

	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}

	if !explicit["min-hours"] && !explicit["target-hours"] {
		res, err := client.ListProjectCheckpoints(ctx, pid)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(deps.Out, map[string]any{
				"project_id":       res.ProjectID,
				"policy":           res.Policy,
				"hours_since_last": res.HoursSinceLast,
				"next_allowed_at":  res.NextAllowedAt,
				"milestone_due":    res.MilestoneDue,
			})
		}
		fmt.Fprintf(deps.Out, "Checkpoint policy for %s: min_interval_hours=%.1f target_interval_hours=%.1f (milestone_due=%v)\n",
			res.ProjectID, res.Policy.MinIntervalHours, res.Policy.TargetIntervalHours, res.MilestoneDue)
		return nil
	}

	var req api.UpdateCheckpointPolicyRequest
	if explicit["min-hours"] {
		if *minHours <= 0 {
			return errors.New("--min-hours must be greater than 0")
		}
		v := *minHours
		req.MinIntervalHours = &v
	}
	if explicit["target-hours"] {
		if *targetHours <= 0 {
			return errors.New("--target-hours must be greater than 0")
		}
		v := *targetHours
		req.TargetIntervalHours = &v
	}
	res, err := client.UpdateCheckpointPolicy(ctx, pid, req)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Updated checkpoint policy for %s: min_interval_hours=%.1f target_interval_hours=%.1f\n",
		pid, res.Policy.MinIntervalHours, res.Policy.TargetIntervalHours)
	return nil
}

func runCheckpointPromote(ctx context.Context, args []string, deps Dependencies) error {
	cpID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("checkpoint promote", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Project ID (defaults to EXORIG_PROJECT_ID)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if cpID == "" && fs.NArg() > 0 {
		cpID = fs.Arg(0)
	}
	cpID = strings.TrimSpace(cpID)
	if cpID == "" {
		return errors.New("usage: exorig checkpoint promote <checkpoint-id> [--project <id>] [--json]")
	}
	pid, err := resolveBoardProjectID(*projectID, deps)
	if err != nil {
		return err
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.PromoteCheckpointToShowcase(ctx, pid, cpID)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	postInfo := "post=created"
	if res.Post != nil {
		postInfo = fmt.Sprintf("post=%s (status=%s, title=%q)", res.Post.PostID, fallbackStr(res.Post.Status, "draft"), res.Post.Title)
	}
	fmt.Fprintf(deps.Out, "Promoted checkpoint %s to showcase: %s, staged_media=%d\n",
		res.Checkpoint.CheckpointID, postInfo, res.StagedMediaCount)
	return nil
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

func extractWorkerIDFromS3Key(key string) string {
	parts := strings.Split(strings.Trim(key, "/"), "/")
	for i := 0; i+1 < len(parts); i++ {
		if parts[i] == "workers" && parts[i+1] != "" {
			return parts[i+1]
		}
	}
	return ""
}

func resolveCheckpointArtifactsCLI(ctx context.Context, client *api.Client, projectID string, refs []string, captions []string, deps Dependencies) ([]api.CheckpointArtifactInput, error) {
	if len(refs) == 0 {
		return nil, nil
	}
	envWorkerID := strings.TrimSpace(deps.Getenv("EXORIG_WORKER_ID"))
	out := make([]api.CheckpointArtifactInput, 0, len(refs))

	for i, raw := range refs {
		ref := strings.TrimSpace(raw)
		if ref == "" {
			continue
		}
		caption := ""
		if i < len(captions) {
			caption = strings.TrimSpace(captions[i])
		}

		// Check if the reference is an existing local file on disk first.
		if info, statErr := os.Stat(ref); statErr == nil {
			if info.IsDir() {
				return nil, fmt.Errorf("artifact %q is a directory (pass individual files or S3 keys)", ref)
			}
			f, err := os.Open(ref)
			if err != nil {
				return nil, fmt.Errorf("open artifact file %s: %w", ref, err)
			}
			filename := filepath.Base(ref)
			ct := detectArtifactContentType(filename)
			presigned, err := client.PresignCheckpointArtifact(ctx, projectID, api.PresignCheckpointArtifactRequest{
				Filename:    filename,
				ContentType: ct,
			})
			if err != nil {
				f.Close()
				return nil, err
			}
			uploadCT := presigned.ContentType
			if uploadCT == "" {
				uploadCT = ct
			}
			uerr := client.UploadToPresignedURL(ctx, presigned.UploadURL, uploadCT, f, info.Size())
			f.Close()
			if uerr != nil {
				return nil, uerr
			}
			out = append(out, api.CheckpointArtifactInput{
				Key:         presigned.Key,
				Filename:    firstNonEmptyStr(presigned.Filename, filename),
				ContentType: uploadCT,
				SizeBytes:   info.Size(),
				WorkerID:    envWorkerID,
				Caption:     caption,
			})
			continue
		}

		// Otherwise bind an existing tenant S3 artifact key directly.
		if strings.HasPrefix(ref, "tenants/") {
			filename := path.Base(ref)
			workerID := firstNonEmptyStr(extractWorkerIDFromS3Key(ref), envWorkerID)
			out = append(out, api.CheckpointArtifactInput{
				Key:         ref,
				Filename:    filename,
				ContentType: detectArtifactContentType(filename),
				WorkerID:    workerID,
				Caption:     caption,
			})
			continue
		}

		return nil, fmt.Errorf("artifact %q not found as a local file and does not start with tenants/", ref)
	}
	return out, nil
}
