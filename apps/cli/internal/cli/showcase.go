package cli

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"text/tabwriter"

	"github.com/exorig/cli/internal/api"
)

var validShowcasePlatforms = []string{"macos", "windows", "linux", "web", "other"}
var validAgentPublishModes = []string{"disabled", "draft_only", "publish"}

func runShowcase(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("showcase requires a subcommand: status | profile | project | media | release | post")
	}
	switch args[0] {
	case "status":
		return runShowcaseStatus(ctx, args[1:], deps)
	case "profile":
		return runShowcaseProfile(ctx, args[1:], deps)
	case "project":
		return runShowcaseProject(ctx, args[1:], deps)
	case "media":
		return runShowcaseMedia(ctx, args[1:], deps)
	case "release":
		return runShowcaseRelease(ctx, args[1:], deps)
	case "post":
		return runShowcasePost(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown showcase subcommand %q (expected status, profile, project, media, release, or post)", args[0])
	}
}

func runShowcaseStatus(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("showcase status", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	projectID := fs.String("project", "", "Optional project ID (used automatically with EXORIG_BOARD_TOKEN)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	client, usedBoardToken, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	pid := strings.TrimSpace(*projectID)
	if usedBoardToken && pid == "" {
		pid = strings.TrimSpace(deps.Getenv("EXORIG_PROJECT_ID"))
	}
	if pid != "" {
		rec, err := client.GetProjectShowcase(ctx, pid)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(deps.Out, rec)
		}
		st := "draft"
		if rec.Published {
			st = "published"
		}
		fmt.Fprintf(deps.Out, "Project %s (%s): status=%s agent_publish=%s media=%d releases=%d posts=%d\n",
			rec.ProjectID, fallbackStr(rec.Slug, "-"), st,
			fallbackStr(rec.AgentPublishMode, "disabled"),
			len(rec.Media), len(rec.Releases), len(rec.Posts))
		return nil
	}

	res, err := client.GetShowcaseOverview(ctx)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Showcase: %s (@%s) — %s\n",
		fallbackStr(res.Profile.DisplayName, res.Profile.Handle),
		res.Profile.Handle,
		fallbackStr(res.PublicURL, fmt.Sprintf("https://%s.exorig.dev", res.Profile.Handle)))
	if len(res.Projects) == 0 {
		fmt.Fprintln(deps.Out, "No projects configured for showcase yet.")
		return nil
	}
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "PROJECT_ID\tSLUG\tSTATUS\tAGENT_POLICY\tMEDIA\tRELEASES\tPOSTS\tTITLE")
	for _, p := range res.Projects {
		st := "draft"
		if p.Published {
			st = "published"
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%d\t%d\t%d\t%s\n",
			p.ProjectID, fallbackStr(p.Slug, "-"), st,
			fallbackStr(p.AgentPublishMode, "disabled"),
			len(p.Media), len(p.Releases), len(p.Posts), fallbackStr(p.Title, p.ProjectName))
	}
	return tw.Flush()
}

func runShowcaseProfile(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) > 0 {
		switch args[0] {
		case "upload-avatar":
			return runShowcaseProfileAssetUpload(ctx, "avatar", args[1:], deps)
		case "upload-banner":
			return runShowcaseProfileAssetUpload(ctx, "banner", args[1:], deps)
		case "delete-avatar":
			return runShowcaseProfileAssetDelete(ctx, "avatar", args[1:], deps)
		case "delete-banner":
			return runShowcaseProfileAssetDelete(ctx, "banner", args[1:], deps)
		}
	}

	fs := flag.NewFlagSet("showcase profile", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	handle := fs.String("handle", "", "Public subdomain handle (<handle>.exorig.dev)")
	name := fs.String("name", "", "Public creator display name")
	bio := fs.String("bio", "", "Short public bio")
	website := fs.String("website", "", "Optional public website URL")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	explicit := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { explicit[f.Name] = true })

	req := api.UpdateShowcaseProfileRequest{
		Handle: strings.ToLower(strings.TrimSpace(*handle)),
	}
	if explicit["name"] {
		v := strings.TrimSpace(*name)
		req.DisplayName = &v
	}
	if explicit["bio"] {
		v := strings.TrimSpace(*bio)
		req.Bio = &v
	}
	if explicit["website"] {
		v := strings.TrimSpace(*website)
		req.WebsiteURL = &v
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.UpdateShowcaseProfile(ctx, req)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Updated showcase profile @%s (%s) -> %s\n",
		res.Profile.Handle, res.Profile.DisplayName,
		fallbackStr(res.PublicURL, fmt.Sprintf("https://%s.exorig.dev", res.Profile.Handle)))
	return nil
}

func runShowcaseProfileAssetUpload(ctx context.Context, slot string, args []string, deps Dependencies) error {
	localFile, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("showcase profile upload-"+slot, flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if localFile == "" && fs.NArg() > 0 {
		localFile = fs.Arg(0)
	}
	localFile = strings.TrimSpace(localFile)
	if localFile == "" {
		return fmt.Errorf("usage: exorig showcase profile upload-%s <file> [--json]", slot)
	}
	f, err := os.Open(localFile)
	if err != nil {
		return fmt.Errorf("open %s file %s: %w", slot, localFile, err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return fmt.Errorf("stat %s file %s: %w", slot, localFile, err)
	}
	if info.IsDir() {
		return fmt.Errorf("%s is a directory", localFile)
	}

	filename := filepath.Base(localFile)
	ct := detectArtifactContentType(filename)

	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	presigned, err := client.PresignProfileAsset(ctx, api.PresignProfileAssetRequest{
		Slot:        slot,
		Filename:    filename,
		ContentType: ct,
		SizeBytes:   info.Size(),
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
	updated, err := client.RegisterProfileAsset(ctx, api.RegisterProfileAssetRequest{
		Slot:        slot,
		S3Key:       presigned.S3Key,
		ContentType: uploadCT,
		SizeBytes:   info.Size(),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, updated)
	}
	fmt.Fprintf(deps.Out, "Uploaded showcase profile %s (%s, %d bytes)\n", slot, filename, info.Size())
	return nil
}

func runShowcaseProfileAssetDelete(ctx context.Context, slot string, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("showcase profile delete-"+slot, flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	updated, err := client.DeleteProfileAsset(ctx, slot)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, updated)
	}
	fmt.Fprintf(deps.Out, "Removed showcase profile %s\n", slot)
	return nil
}

func runShowcaseProject(ctx context.Context, args []string, deps Dependencies) error {
	projectID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("showcase project", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	publish := fs.Bool("publish", false, "Publish this project to your public showcase")
	unpublish := fs.Bool("unpublish", false, "Unpublish this project back to draft")
	agentPublish := fs.String("agent-publish", "", "Agent publishing policy: disabled|draft_only|publish")
	slug := fs.String("slug", "", "URL slug on https://<handle>.exorig.dev/<slug>")
	title := fs.String("title", "", "Public project title")
	tagline := fs.String("tagline", "", "Short one-line tagline")
	desc := fs.String("description", "", "Markdown description text")
	descFile := fs.String("description-file", "", "Path to a markdown file for description")
	tagsCSV := fs.String("tags", "", "Comma-separated project tags")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if projectID == "" && fs.NArg() > 0 {
		projectID = fs.Arg(0)
	}
	projectID = firstNonEmptyStr(projectID, deps.Getenv("EXORIG_PROJECT_ID"))
	if projectID == "" {
		return errors.New("usage: exorig showcase project <project-id> [--publish|--unpublish] [--agent-publish disabled|draft_only|publish] [--slug ...] [--title ...] [--tagline ...] [--description ...|--description-file ...] [--tags a,b] [--json]")
	}
	if *publish && *unpublish {
		return errors.New("cannot specify both --publish and --unpublish")
	}
	if *desc != "" && *descFile != "" {
		return errors.New("specify either --description or --description-file, not both")
	}

	explicit := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { explicit[f.Name] = true })

	req := api.UpsertProjectShowcaseRequest{
		Slug: strings.ToLower(strings.TrimSpace(*slug)),
	}
	if explicit["agent-publish"] {
		mode := strings.ToLower(strings.TrimSpace(*agentPublish))
		if err := validateEnum("--agent-publish", mode, validAgentPublishModes); err != nil {
			return err
		}
		req.AgentPublishMode = mode
	}
	if *publish {
		b := true
		req.Published = &b
	} else if *unpublish {
		b := false
		req.Published = &b
	}
	if explicit["title"] {
		v := strings.TrimSpace(*title)
		req.Title = &v
	}
	if explicit["tagline"] {
		v := strings.TrimSpace(*tagline)
		req.Tagline = &v
	}
	if *descFile != "" {
		b, rerr := os.ReadFile(*descFile)
		if rerr != nil {
			return fmt.Errorf("read --description-file: %w", rerr)
		}
		v := strings.TrimSpace(string(b))
		req.DescriptionMarkdown = &v
	} else if explicit["description"] {
		v := strings.TrimSpace(*desc)
		req.DescriptionMarkdown = &v
	}
	if explicit["tags"] {
		req.Tags = normalizeBoardPaths([]string{*tagsCSV})
	}

	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	rec, err := client.UpsertProjectShowcase(ctx, projectID, req)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, rec)
	}
	st := "draft"
	if rec.Published {
		st = "published"
	}
	fmt.Fprintf(deps.Out, "Saved showcase for %s (slug=%s, status=%s, agent_publish=%s, title=%s)\n",
		rec.ProjectID, rec.Slug, st, fallbackStr(rec.AgentPublishMode, "disabled"), rec.Title)
	return nil
}

func detectShowcaseMediaKind(filename, contentType string) string {
	lower := strings.ToLower(filename)
	if strings.HasSuffix(lower, ".mp4") || strings.HasSuffix(lower, ".webm") || strings.HasPrefix(contentType, "video/") {
		return "video"
	}
	if strings.HasSuffix(lower, ".glb") || strings.HasSuffix(lower, ".gltf") {
		return "model"
	}
	return "image"
}

func splitTwoPositionals(args []string) (pos []string, flagArgs []string) {
	for i := 0; i < len(args); i++ {
		if strings.HasPrefix(args[i], "-") {
			return pos, args[i:]
		}
		pos = append(pos, args[i])
		if len(pos) == 2 {
			return pos, args[i+1:]
		}
	}
	return pos, nil
}

func splitLeadingPositionals(args []string) (pos []string, flagArgs []string) {
	for i := 0; i < len(args); i++ {
		if strings.HasPrefix(args[i], "-") {
			return pos, args[i:]
		}
		pos = append(pos, args[i])
	}
	return pos, nil
}

func runShowcaseMedia(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("usage: exorig showcase media <list|upload|delete|reorder|approve> ...")
	}
	switch args[0] {
	case "list":
		return runShowcaseMediaList(ctx, args[1:], deps)
	case "upload":
		return runShowcaseMediaUpload(ctx, args[1:], deps)
	case "delete":
		return runShowcaseMediaDelete(ctx, args[1:], deps)
	case "reorder":
		return runShowcaseMediaReorder(ctx, args[1:], deps)
	case "approve":
		return runShowcaseMediaApprove(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown showcase media subcommand %q (expected list, upload, delete, reorder, or approve)", args[0])
	}
}

func runShowcaseMediaList(ctx context.Context, args []string, deps Dependencies) error {
	projectID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("showcase media list", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if projectID == "" && fs.NArg() > 0 {
		projectID = fs.Arg(0)
	}
	projectID = firstNonEmptyStr(projectID, deps.Getenv("EXORIG_PROJECT_ID"))
	if projectID == "" {
		return errors.New("usage: exorig showcase media list <project-id> [--json]")
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	rec, err := client.GetProjectShowcase(ctx, projectID)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, rec.Media)
	}
	if len(rec.Media) == 0 {
		fmt.Fprintln(deps.Out, "No showcase media items.")
		return nil
	}
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "MEDIA_ID\tORDER\tKIND\tSTATUS\tCOVER\tTITLE")
	for _, m := range rec.Media {
		cover := ""
		if rec.CoverMediaID == m.MediaID {
			cover = "yes"
		}
		fmt.Fprintf(tw, "%s\t%d\t%s\t%s\t%s\t%s\n",
			m.MediaID, m.Order, m.Kind, fallbackStr(m.Status, "published"), cover, fallbackStr(m.Title, "-"))
	}
	return tw.Flush()
}

func runShowcaseMediaUpload(ctx context.Context, args []string, deps Dependencies) error {
	pos, flagArgs := splitTwoPositionals(args)
	fs := flag.NewFlagSet("showcase media upload", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	setCover := fs.Bool("cover", false, "Set uploaded media as project album cover")
	title := fs.String("title", "", "Optional media title")
	caption := fs.String("caption", "", "Optional media caption")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	for _, extra := range fs.Args() {
		pos = append(pos, extra)
	}
	if len(pos) < 2 {
		return errors.New("usage: exorig showcase media upload <project-id> <file> [--cover] [--title ...] [--caption ...] [--json]")
	}
	projectID := strings.TrimSpace(pos[0])
	localFile := strings.TrimSpace(pos[1])

	f, err := os.Open(localFile)
	if err != nil {
		return fmt.Errorf("open media file %s: %w", localFile, err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return fmt.Errorf("stat media file %s: %w", localFile, err)
	}
	if info.IsDir() {
		return fmt.Errorf("%s is a directory", localFile)
	}

	filename := filepath.Base(localFile)
	ct := detectArtifactContentType(filename)
	kind := detectShowcaseMediaKind(filename, ct)

	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	presigned, err := client.PresignShowcaseMedia(ctx, projectID, api.PresignShowcaseMediaRequest{
		Filename:    filename,
		ContentType: ct,
		Kind:        kind,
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
	reg, err := client.RegisterShowcaseMedia(ctx, projectID, api.RegisterShowcaseMediaRequest{
		MediaID:     presigned.MediaID,
		Kind:        kind,
		S3Key:       presigned.S3Key,
		ContentType: uploadCT,
		SizeBytes:   info.Size(),
		Title:       firstNonEmptyStr(*title, filename),
		Caption:     strings.TrimSpace(*caption),
		SetCover:    *setCover,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, reg)
	}
	fmt.Fprintf(deps.Out, "Uploaded showcase media %s (%s, status=%s, %d bytes, cover=%v)\n",
		reg.Media.MediaID, reg.Media.Kind, fallbackStr(reg.Media.Status, "published"), info.Size(), *setCover)
	return nil
}

func runShowcaseMediaDelete(ctx context.Context, args []string, deps Dependencies) error {
	pos, flagArgs := splitTwoPositionals(args)
	fs := flag.NewFlagSet("showcase media delete", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	for _, extra := range fs.Args() {
		pos = append(pos, extra)
	}
	if len(pos) < 2 {
		return errors.New("usage: exorig showcase media delete <project-id> <media-id> [--json]")
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	rec, err := client.DeleteShowcaseMedia(ctx, strings.TrimSpace(pos[0]), strings.TrimSpace(pos[1]))
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, rec)
	}
	fmt.Fprintf(deps.Out, "Deleted showcase media %s from %s\n", pos[1], pos[0])
	return nil
}

func runShowcaseMediaReorder(ctx context.Context, args []string, deps Dependencies) error {
	pos, flagArgs := splitLeadingPositionals(args)
	fs := flag.NewFlagSet("showcase media reorder", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	for _, extra := range fs.Args() {
		pos = append(pos, extra)
	}
	if len(pos) < 2 {
		return errors.New("usage: exorig showcase media reorder <project-id> <media-id-1> <media-id-2>... [--json]")
	}
	projectID := strings.TrimSpace(pos[0])
	mediaIDs := make([]string, 0, len(pos)-1)
	for _, id := range pos[1:] {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			mediaIDs = append(mediaIDs, trimmed)
		}
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	rec, err := client.ReorderShowcaseMedia(ctx, projectID, mediaIDs)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, rec)
	}
	fmt.Fprintf(deps.Out, "Reordered %d showcase media items for %s\n", len(mediaIDs), projectID)
	return nil
}

func runShowcaseMediaApprove(ctx context.Context, args []string, deps Dependencies) error {
	pos, flagArgs := splitTwoPositionals(args)
	fs := flag.NewFlagSet("showcase media approve", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	for _, extra := range fs.Args() {
		pos = append(pos, extra)
	}
	if len(pos) < 2 {
		return errors.New("usage: exorig showcase media approve <project-id> <media-id> [--json]")
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.UpdateShowcaseMedia(ctx, strings.TrimSpace(pos[0]), strings.TrimSpace(pos[1]), api.UpdateShowcaseMediaRequest{
		Status: "published",
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Approved showcase media %s -> published\n", pos[1])
	return nil
}

func runShowcaseRelease(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("usage: exorig showcase release <list|upload|delete|approve> ...")
	}
	switch args[0] {
	case "list":
		return runShowcaseReleaseList(ctx, args[1:], deps)
	case "upload":
		return runShowcaseReleaseUpload(ctx, args[1:], deps)
	case "delete":
		return runShowcaseReleaseDelete(ctx, args[1:], deps)
	case "approve":
		return runShowcaseReleaseApprove(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown showcase release subcommand %q (expected list, upload, delete, or approve)", args[0])
	}
}

func runShowcaseReleaseList(ctx context.Context, args []string, deps Dependencies) error {
	projectID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("showcase release list", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if projectID == "" && fs.NArg() > 0 {
		projectID = fs.Arg(0)
	}
	projectID = firstNonEmptyStr(projectID, deps.Getenv("EXORIG_PROJECT_ID"))
	if projectID == "" {
		return errors.New("usage: exorig showcase release list <project-id> [--json]")
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	rec, err := client.GetProjectShowcase(ctx, projectID)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, rec.Releases)
	}
	if len(rec.Releases) == 0 {
		fmt.Fprintln(deps.Out, "No showcase releases.")
		return nil
	}
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "RELEASE_ID\tVERSION\tPLATFORM\tSTATUS\tDOWNLOADS\tFILENAME")
	for _, r := range rec.Releases {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%d\t%s\n",
			r.ReleaseID, r.Version, r.Platform, fallbackStr(r.Status, "published"), r.DownloadCount, r.Filename)
	}
	return tw.Flush()
}

func runShowcaseReleaseUpload(ctx context.Context, args []string, deps Dependencies) error {
	pos, flagArgs := splitTwoPositionals(args)
	fs := flag.NewFlagSet("showcase release upload", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	ver := fs.String("version", "", "Release version string (required, e.g. 0.1.0)")
	platform := fs.String("platform", "", "Target platform: macos|windows|linux|web|other (required)")
	label := fs.String("label", "", "Optional build label (e.g. Apple Silicon)")
	notes := fs.String("notes", "", "Optional release notes")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	for _, extra := range fs.Args() {
		pos = append(pos, extra)
	}
	if len(pos) < 2 || strings.TrimSpace(*ver) == "" || strings.TrimSpace(*platform) == "" {
		return errors.New("usage: exorig showcase release upload <project-id> <file> --version <v> --platform macos|windows|linux|web|other [--label ...] [--notes ...] [--json]")
	}
	plat := strings.ToLower(strings.TrimSpace(*platform))
	if err := validateEnum("--platform", plat, validShowcasePlatforms); err != nil {
		return err
	}
	projectID := strings.TrimSpace(pos[0])
	localFile := strings.TrimSpace(pos[1])

	f, err := os.Open(localFile)
	if err != nil {
		return fmt.Errorf("open release file %s: %w", localFile, err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return fmt.Errorf("stat release file %s: %w", localFile, err)
	}
	if info.IsDir() {
		return fmt.Errorf("%s is a directory", localFile)
	}

	hasher := sha256.New()
	if _, err := io.Copy(hasher, f); err != nil {
		return fmt.Errorf("hash release file: %w", err)
	}
	digestHex := hex.EncodeToString(hasher.Sum(nil))
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return fmt.Errorf("rewind release file: %w", err)
	}

	filename := filepath.Base(localFile)
	ct := detectArtifactContentType(filename)

	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	presigned, err := client.PresignShowcaseRelease(ctx, projectID, api.PresignShowcaseReleaseRequest{
		Filename:    filename,
		ContentType: ct,
		Version:     strings.TrimSpace(*ver),
		Platform:    plat,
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
	reg, err := client.RegisterShowcaseRelease(ctx, projectID, api.RegisterShowcaseReleaseRequest{
		ReleaseID:    presigned.ReleaseID,
		Version:      strings.TrimSpace(*ver),
		Platform:     plat,
		Label:        strings.TrimSpace(*label),
		Filename:     filename,
		S3Key:        presigned.S3Key,
		ContentType:  uploadCT,
		SizeBytes:    info.Size(),
		SHA256:       digestHex,
		ReleaseNotes: strings.TrimSpace(*notes),
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, reg)
	}
	fmt.Fprintf(deps.Out, "Published showcase release %s v%s (%s, status=%s, %s, %d bytes)\n",
		reg.Release.ReleaseID, reg.Release.Version, reg.Release.Platform, fallbackStr(reg.Release.Status, "published"), reg.Release.Filename, info.Size())
	return nil
}

func runShowcaseReleaseDelete(ctx context.Context, args []string, deps Dependencies) error {
	pos, flagArgs := splitTwoPositionals(args)
	fs := flag.NewFlagSet("showcase release delete", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	for _, extra := range fs.Args() {
		pos = append(pos, extra)
	}
	if len(pos) < 2 {
		return errors.New("usage: exorig showcase release delete <project-id> <release-id> [--json]")
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	rec, err := client.DeleteShowcaseRelease(ctx, strings.TrimSpace(pos[0]), strings.TrimSpace(pos[1]))
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, rec)
	}
	fmt.Fprintf(deps.Out, "Deleted showcase release %s from %s\n", pos[1], pos[0])
	return nil
}

func runShowcaseReleaseApprove(ctx context.Context, args []string, deps Dependencies) error {
	pos, flagArgs := splitTwoPositionals(args)
	fs := flag.NewFlagSet("showcase release approve", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	for _, extra := range fs.Args() {
		pos = append(pos, extra)
	}
	if len(pos) < 2 {
		return errors.New("usage: exorig showcase release approve <project-id> <release-id> [--json]")
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.UpdateShowcaseRelease(ctx, strings.TrimSpace(pos[0]), strings.TrimSpace(pos[1]), api.UpdateShowcaseReleaseRequest{
		Status: "published",
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Approved showcase release %s -> published\n", pos[1])
	return nil
}

func runShowcasePost(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("usage: exorig showcase post <list|create|update|delete> ...")
	}
	switch args[0] {
	case "list":
		return runShowcasePostList(ctx, args[1:], deps)
	case "create":
		return runShowcasePostCreate(ctx, args[1:], deps)
	case "update":
		return runShowcasePostUpdate(ctx, args[1:], deps)
	case "delete":
		return runShowcasePostDelete(ctx, args[1:], deps)
	default:
		return fmt.Errorf("unknown showcase post subcommand %q (expected list, create, update, or delete)", args[0])
	}
}

func runShowcasePostList(ctx context.Context, args []string, deps Dependencies) error {
	projectID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("showcase post list", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if projectID == "" && fs.NArg() > 0 {
		projectID = fs.Arg(0)
	}
	projectID = firstNonEmptyStr(projectID, deps.Getenv("EXORIG_PROJECT_ID"))
	if projectID == "" {
		return errors.New("usage: exorig showcase post list <project-id> [--json]")
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	posts, err := client.ListShowcasePosts(ctx, projectID)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, posts)
	}
	if len(posts) == 0 {
		fmt.Fprintln(deps.Out, "No showcase posts.")
		return nil
	}
	tw := tabwriter.NewWriter(deps.Out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "POST_ID\tSLUG\tSTATUS\tTITLE")
	for _, p := range posts {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n", p.PostID, p.Slug, fallbackStr(p.Status, "draft"), p.Title)
	}
	return tw.Flush()
}

func runShowcasePostCreate(ctx context.Context, args []string, deps Dependencies) error {
	projectID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("showcase post create", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	title := fs.String("title", "", "Post headline (required)")
	slug := fs.String("slug", "", "Optional URL slug")
	body := fs.String("body", "", "Post Markdown body")
	bodyFile := fs.String("body-file", "", "Path to Markdown file for post body")
	tagsCSV := fs.String("tags", "", "Comma-separated tags")
	cover := fs.String("cover", "", "Optional cover media ID")
	author := fs.String("author", "", "Optional author label")
	publish := fs.Bool("publish", false, "Publish immediately (agents in draft_only still stage as draft)")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if projectID == "" && fs.NArg() > 0 {
		projectID = fs.Arg(0)
	}
	projectID = firstNonEmptyStr(projectID, deps.Getenv("EXORIG_PROJECT_ID"))
	if projectID == "" || strings.TrimSpace(*title) == "" {
		return errors.New("usage: exorig showcase post create <project-id> --title <title> [--body ...|--body-file ...] [--slug ...] [--tags a,b] [--cover <media-id>] [--publish] [--json]")
	}
	if *body != "" && *bodyFile != "" {
		return errors.New("specify either --body or --body-file, not both")
	}
	bodyText := strings.TrimSpace(*body)
	if *bodyFile != "" {
		b, err := os.ReadFile(*bodyFile)
		if err != nil {
			return fmt.Errorf("read --body-file: %w", err)
		}
		bodyText = strings.TrimSpace(string(b))
	}
	if bodyText == "" {
		return errors.New("post body is required (--body or --body-file)")
	}
	status := "draft"
	if *publish {
		status = "published"
	}
	req := api.CreateShowcasePostRequest{
		Title:        strings.TrimSpace(*title),
		Slug:         strings.ToLower(strings.TrimSpace(*slug)),
		BodyMarkdown: bodyText,
		Status:       status,
		CoverMediaID: strings.TrimSpace(*cover),
		AuthorLabel:  strings.TrimSpace(*author),
	}
	if strings.TrimSpace(*tagsCSV) != "" {
		req.Tags = normalizeBoardPaths([]string{*tagsCSV})
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.CreateShowcasePost(ctx, projectID, req)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Created showcase post %s (slug=%s, status=%s, title=%s)\n",
		res.Post.PostID, res.Post.Slug, res.Post.Status, res.Post.Title)
	return nil
}

func runShowcasePostUpdate(ctx context.Context, args []string, deps Dependencies) error {
	pos, flagArgs := splitTwoPositionals(args)
	fs := flag.NewFlagSet("showcase post update", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	title := fs.String("title", "", "Updated post headline")
	slug := fs.String("slug", "", "Updated URL slug")
	body := fs.String("body", "", "Updated Markdown body")
	bodyFile := fs.String("body-file", "", "Path to Markdown file for updated body")
	tagsCSV := fs.String("tags", "", "Updated comma-separated tags")
	cover := fs.String("cover", "", "Updated cover media ID")
	publish := fs.Bool("publish", false, "Publish post")
	unpublish := fs.Bool("unpublish", false, "Revert post to draft")
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	for _, extra := range fs.Args() {
		pos = append(pos, extra)
	}
	if len(pos) < 2 {
		return errors.New("usage: exorig showcase post update <project-id> <post-id> [--title ...] [--body ...|--body-file ...] [--tags ...] [--publish|--unpublish] [--json]")
	}
	if *publish && *unpublish {
		return errors.New("cannot specify both --publish and --unpublish")
	}
	if *body != "" && *bodyFile != "" {
		return errors.New("specify either --body or --body-file, not both")
	}

	explicit := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { explicit[f.Name] = true })

	req := api.UpdateShowcasePostRequest{}
	if explicit["title"] {
		v := strings.TrimSpace(*title)
		req.Title = &v
	}
	if explicit["slug"] {
		v := strings.ToLower(strings.TrimSpace(*slug))
		req.Slug = &v
	}
	if *bodyFile != "" {
		b, err := os.ReadFile(*bodyFile)
		if err != nil {
			return fmt.Errorf("read --body-file: %w", err)
		}
		v := strings.TrimSpace(string(b))
		req.BodyMarkdown = &v
	} else if explicit["body"] {
		v := strings.TrimSpace(*body)
		req.BodyMarkdown = &v
	}
	if explicit["tags"] {
		req.Tags = normalizeBoardPaths([]string{*tagsCSV})
	}
	if explicit["cover"] {
		v := strings.TrimSpace(*cover)
		req.CoverMediaID = &v
	}
	if *publish {
		req.Status = "published"
	} else if *unpublish {
		req.Status = "draft"
	}

	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	res, err := client.UpdateShowcasePost(ctx, strings.TrimSpace(pos[0]), strings.TrimSpace(pos[1]), req)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, res)
	}
	fmt.Fprintf(deps.Out, "Updated showcase post %s (status=%s, title=%s)\n",
		res.Post.PostID, res.Post.Status, res.Post.Title)
	return nil
}

func runShowcasePostDelete(ctx context.Context, args []string, deps Dependencies) error {
	pos, flagArgs := splitTwoPositionals(args)
	fs := flag.NewFlagSet("showcase post delete", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	for _, extra := range fs.Args() {
		pos = append(pos, extra)
	}
	if len(pos) < 2 {
		return errors.New("usage: exorig showcase post delete <project-id> <post-id> [--json]")
	}
	client, err := loadBoardClient(ctx, deps)
	if err != nil {
		return err
	}
	rec, err := client.DeleteShowcasePost(ctx, strings.TrimSpace(pos[0]), strings.TrimSpace(pos[1]))
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(deps.Out, rec)
	}
	fmt.Fprintf(deps.Out, "Deleted showcase post %s from %s\n", pos[1], pos[0])
	return nil
}
