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

func runShowcase(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("showcase requires a subcommand: status | profile | project | media | release")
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
	default:
		return fmt.Errorf("unknown showcase subcommand %q (expected status, profile, project, media, or release)", args[0])
	}
}

func runShowcaseStatus(ctx context.Context, args []string, deps Dependencies) error {
	fs := flag.NewFlagSet("showcase status", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	asJSON := fs.Bool("json", deps.JSON, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	client, _, err := loadAuthenticatedClient(ctx, deps)
	if err != nil {
		return err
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
	fmt.Fprintln(tw, "PROJECT_ID\tSLUG\tSTATUS\tMEDIA\tRELEASES\tTITLE")
	for _, p := range res.Projects {
		st := "draft"
		if p.Published {
			st = "published"
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%d\t%d\t%s\n",
			p.ProjectID, fallbackStr(p.Slug, "-"), st, len(p.Media), len(p.Releases), fallbackStr(p.Title, p.ProjectName))
	}
	return tw.Flush()
}

func runShowcaseProfile(ctx context.Context, args []string, deps Dependencies) error {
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
	client, _, err := loadAuthenticatedClient(ctx, deps)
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

func runShowcaseProject(ctx context.Context, args []string, deps Dependencies) error {
	projectID, flagArgs := extractLeadingPositional(args)
	fs := flag.NewFlagSet("showcase project", flag.ContinueOnError)
	fs.SetOutput(deps.ErrOut)
	publish := fs.Bool("publish", false, "Publish this project to your public showcase")
	unpublish := fs.Bool("unpublish", false, "Unpublish this project back to draft")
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
	projectID = strings.TrimSpace(projectID)
	if projectID == "" {
		return errors.New("usage: exorig showcase project <project-id> [--publish|--unpublish] [--slug ...] [--title ...] [--tagline ...] [--description ...|--description-file ...] [--tags a,b] [--json]")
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

	client, _, err := loadAuthenticatedClient(ctx, deps)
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
	fmt.Fprintf(deps.Out, "Saved showcase for %s (slug=%s, status=%s, title=%s)\n",
		rec.ProjectID, rec.Slug, st, rec.Title)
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

func runShowcaseMedia(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 || args[0] != "upload" {
		return errors.New("usage: exorig showcase media upload <project-id> <file> [--cover] [--title ...] [--caption ...] [--json]")
	}
	pos, flagArgs := splitTwoPositionals(args[1:])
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

	client, _, err := loadAuthenticatedClient(ctx, deps)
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
	fmt.Fprintf(deps.Out, "Uploaded showcase media %s (%s, %d bytes, cover=%v)\n",
		reg.Media.MediaID, reg.Media.Kind, info.Size(), *setCover)
	return nil
}

func runShowcaseRelease(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 || args[0] != "upload" {
		return errors.New("usage: exorig showcase release upload <project-id> <file> --version <v> --platform macos|windows|linux|web|other [--label ...] [--notes ...] [--json]")
	}
	pos, flagArgs := splitTwoPositionals(args[1:])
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

	// Compute SHA256 digest before rewinding for S3 PUT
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

	client, _, err := loadAuthenticatedClient(ctx, deps)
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
	fmt.Fprintf(deps.Out, "Published showcase release %s v%s (%s, %s, %d bytes)\n",
		reg.Release.ReleaseID, reg.Release.Version, reg.Release.Platform, reg.Release.Filename, info.Size())
	return nil
}
