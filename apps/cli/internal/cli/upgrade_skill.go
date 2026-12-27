package cli

import (
	"bufio"
	"context"
	"flag"
	"fmt"
	"path/filepath"
	"strings"
	"text/tabwriter"

	"github.com/exorig/cli/internal/config"
	"github.com/exorig/cli/internal/skill"
	"github.com/exorig/cli/internal/upgrade"
	"github.com/exorig/cli/internal/version"
)

func runVersion(args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("version", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	info := version.Current(skill.SHA256())
	if *asJSON {
		return writeJSON(deps.Out, info)
	}
	fmt.Fprintf(deps.Out, "exorig %s (commit=%s built=%s platform=%s skill_sha256=%s)\n",
		info.Version, info.Commit, info.BuiltAt, info.Platform, info.SkillSHA256[:12])
	return nil
}

func runSkill(args []string, deps Dependencies) error {
	if len(args) == 0 {
		return fmt.Errorf("usage: exorig skill <install|status> [flags]")
	}
	switch args[0] {
	case "install":
		return runSkillInstall(args[1:], deps)
	case "status":
		return runSkillStatus(args[1:], deps)
	default:
		return fmt.Errorf("unknown skill subcommand %q (expected install or status)", args[0])
	}
}

func runSkillInstall(args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("skill install", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	targetDir := fs.String("target", "", "Install strictly into a specific skills directory")
	allDirs := fs.Bool("all", false, "Install into canonical ~/.agents/skills and all known agent skill directories")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	home, err := deps.HomeDir()
	if err != nil {
		return err
	}
	res, err := skill.Install(skill.InstallOptions{
		HomeDir:   home,
		TargetDir: *targetDir,
		All:       *allDirs,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}

	fmt.Fprintf(deps.Out, "Skill %s (sha256: %s)\n", res.SkillName, res.EmbeddedSHA256[:12])
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "STATUS\tPATH")
	for _, t := range res.Targets {
		fmt.Fprintf(tw, "%s\t%s\n", t.Status, t.Path)
	}
	return tw.Flush()
}

func runSkillStatus(args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("skill status", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	home, err := deps.HomeDir()
	if err != nil {
		return err
	}
	res, err := skill.Status(home)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}

	syncLabel := "in sync"
	if !res.InSync {
		syncLabel = "out of sync (run 'exorig skill install')"
	}
	fmt.Fprintf(deps.Out, "Skill %s: %s (embedded sha256: %s)\n", res.SkillName, syncLabel, res.EmbeddedSHA256[:12])
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "STATUS\tPATH")
	for _, t := range res.Targets {
		fmt.Fprintf(tw, "%s\t%s\n", t.Status, t.Path)
	}
	return tw.Flush()
}

func runUpgrade(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("upgrade", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	checkOnly := fs.Bool("check", false, "Check for available updates without installing")
	targetVersion := fs.String("version", "", "Upgrade (or pin) to a specific release version (e.g. 0.1.0)")
	yes := fs.Bool("yes", false, "Skip confirmation prompt")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	releaseBase := version.ReleaseBaseURL(deps.Getenv)
	baseOpts := upgrade.Options{
		CurrentVersion: version.Version,
		TargetVersion:  *targetVersion,
		ReleaseBaseURL: releaseBase,
		Platform:       deps.Platform,
		ExecutablePath: deps.ExecutablePath,
		HTTPClient:     deps.HTTPClient,
		RunSkillSync:   deps.RunSkillSync,
	}

	if *checkOnly {
		baseOpts.CheckOnly = true
		res, err := upgrade.Run(ctx, baseOpts)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(deps.Out, res)
		}
		if res.UpdateAvailable {
			fmt.Fprintf(deps.Out, "Update available: exorig %s -> %s (%s)\nRun `exorig upgrade` to install.\n",
				res.CurrentVersion, res.LatestVersion, res.Platform)
		} else {
			fmt.Fprintf(deps.Out, "exorig %s is up to date (%s).\n", res.CurrentVersion, res.Platform)
		}
		return nil
	}

	// Interactive confirmation unless --yes or --json is set.
	if !*yes && !*asJSON {
		checkOpts := baseOpts
		checkOpts.CheckOnly = true
		preview, err := upgrade.Run(ctx, checkOpts)
		if err != nil {
			return err
		}
		if !preview.UpdateAvailable {
			fmt.Fprintf(deps.Out, "exorig %s is already up to date.\n", preview.CurrentVersion)
			return nil
		}
		fmt.Fprintf(deps.Out, "Upgrade exorig %s -> %s (%s)? [Y/n]: ", preview.CurrentVersion, preview.LatestVersion, preview.Platform)
		reader := bufio.NewReader(deps.In)
		line, _ := reader.ReadString('\n')
		answer := strings.ToLower(strings.TrimSpace(line))
		if answer == "n" || answer == "no" {
			fmt.Fprintln(deps.Out, "Upgrade cancelled.")
			return nil
		}
	}

	res, err := upgrade.Run(ctx, baseOpts)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	if !res.Upgraded {
		fmt.Fprintf(deps.Out, "exorig %s is already up to date.\n", res.CurrentVersion)
		return nil
	}
	fmt.Fprintf(deps.Out, "Upgraded exorig %s -> %s at %s (sha256: %s)\n",
		res.CurrentVersion, res.LatestVersion, res.ExecutablePath, res.SHA256[:12])
	if res.SkillSynced {
		fmt.Fprintln(deps.Out, "Embedded exorig-setup Skill synchronized.")
	} else if res.SkillSyncError != "" {
		fmt.Fprintf(deps.ErrOut, "Warning: binary upgraded, but skill sync reported: %s (run 'exorig skill install')\n", res.SkillSyncError)
	}
	return nil
}

func maybeNotifyUpdate(ctx context.Context, cmdName string, deps Dependencies) {
	var cachePath string
	if deps.SessionPath != "" {
		cachePath = filepath.Join(filepath.Dir(deps.SessionPath), "update-check.json")
	} else if home, err := deps.HomeDir(); err == nil && home != "" {
		cachePath = filepath.Join(home, ".exorig", "update-check.json")
	} else if sessPath, err := config.DefaultSessionPath(); err == nil {
		cachePath = filepath.Join(filepath.Dir(sessPath), "update-check.json")
	}

	upgrade.MaybePrintUpdateNotice(ctx, upgrade.NoticeOptions{
		Command:        cmdName,
		CurrentVersion: version.Version,
		ReleaseBaseURL: version.ReleaseBaseURL(deps.Getenv),
		CachePath:      cachePath,
		ErrOut:         deps.ErrOut,
		JSONOutput:     deps.JSON,
		IsTTY:          deps.IsTTY,
		HTTPClient:     deps.HTTPClient,
		Now:            deps.Now,
		Getenv:         deps.Getenv,
	})
}
