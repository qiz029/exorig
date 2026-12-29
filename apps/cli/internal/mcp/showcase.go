package mcp

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"mime"
	"os"
	"path/filepath"
	"strings"

	"github.com/exorig/cli/internal/api"
)

func showcaseToolDefinitions() []toolDefinition {
	return []toolDefinition{
		{
			Name:        "exorig_showcase_status",
			Description: "Inspect the tenant's public showcase overview or a specific project's showcase media, releases, devlog posts, and agent_publish_mode (auto-auths via EXORIG_BOARD_TOKEN inside workers).",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"project_id": map[string]any{
						"type":        "string",
						"description": "Optional project ID (defaults to EXORIG_PROJECT_ID when running inside a cloud worker).",
					},
				},
			},
		},
		{
			Name:        "exorig_showcase_upload_media",
			Description: "Upload a local image, MP4/WebM video, or GLB/GLTF 3D model to a project's showcase gallery via presigned S3 PUT. Respects the project's agent_publish_mode (agents in draft_only automatically stage as draft).",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"file_path"},
				"properties": map[string]any{
					"project_id": map[string]any{"type": "string", "description": "Project ID (defaults to EXORIG_PROJECT_ID)."},
					"file_path":  map[string]any{"type": "string", "description": "Absolute or relative local path to the image, video, or GLB file."},
					"title":      map[string]any{"type": "string", "description": "Optional display title."},
					"caption":    map[string]any{"type": "string", "description": "Optional media caption."},
					"set_cover":  map[string]any{"type": "boolean", "description": "Set as project album cover (owner only; ignored for draft-only agents)."},
				},
			},
		},
		{
			Name:        "exorig_showcase_upload_release",
			Description: "Upload a downloadable client build (DMG/ZIP/EXE/AppImage/etc.) to a project's showcase releases with SHA256 digest via presigned S3 PUT. Respects agent_publish_mode.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"file_path", "version", "platform"},
				"properties": map[string]any{
					"project_id":    map[string]any{"type": "string", "description": "Project ID (defaults to EXORIG_PROJECT_ID)."},
					"file_path":     map[string]any{"type": "string", "description": "Local path to the build archive/installer."},
					"version":       map[string]any{"type": "string", "description": "Version string (e.g. 1.0.0)."},
					"platform":      map[string]any{"type": "string", "enum": []string{"macos", "windows", "linux", "web", "other"}},
					"label":         map[string]any{"type": "string", "description": "Optional build label (e.g. Apple Silicon)."},
					"release_notes": map[string]any{"type": "string", "description": "Optional Markdown release notes."},
				},
			},
		},
		{
			Name:        "exorig_showcase_create_post",
			Description: "Create a project devlog / update post on the project's showcase. Agents in draft_only automatically stage the post as draft for owner approval.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"title"},
				"properties": map[string]any{
					"project_id":     map[string]any{"type": "string", "description": "Project ID (defaults to EXORIG_PROJECT_ID)."},
					"title":          map[string]any{"type": "string", "description": "Post headline."},
					"slug":           map[string]any{"type": "string", "description": "Optional URL slug."},
					"body_markdown":  map[string]any{"type": "string", "description": "Markdown body text (required unless body_file is given)."},
					"body_file":      map[string]any{"type": "string", "description": "Optional local path to Markdown file for body."},
					"tags":           map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
					"cover_media_id": map[string]any{"type": "string", "description": "Optional cover image media ID."},
					"author_label":   map[string]any{"type": "string", "description": "Optional author display label."},
					"publish":        map[string]any{"type": "boolean", "description": "Request published status (still forced to draft for workers or draft_only mode)."},
				},
			},
		},
		{
			Name:        "exorig_showcase_approve_draft",
			Description: "Owner-only: approve and publish a staged draft showcase media item, release build, or devlog post.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"project_id", "kind", "item_id"},
				"properties": map[string]any{
					"project_id": map[string]any{"type": "string", "description": "Project ID."},
					"kind":       map[string]any{"type": "string", "enum": []string{"media", "release", "post"}},
					"item_id":    map[string]any{"type": "string", "description": "Media ID, Release ID, or Post ID to approve."},
				},
			},
		},
	}
}

func detectShowcaseFileContentType(filename string) string {
	ext := strings.ToLower(filepath.Ext(filename))
	switch ext {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	case ".mp4":
		return "video/mp4"
	case ".webm":
		return "video/webm"
	case ".glb":
		return "model/gltf-binary"
	case ".gltf":
		return "model/gltf+json"
	}
	if ct := mime.TypeByExtension(ext); ct != "" {
		return ct
	}
	return "application/octet-stream"
}

func detectShowcaseMediaKindMCP(filename, contentType string) string {
	lower := strings.ToLower(filename)
	if strings.HasSuffix(lower, ".mp4") || strings.HasSuffix(lower, ".webm") || strings.HasPrefix(contentType, "video/") {
		return "video"
	}
	if strings.HasSuffix(lower, ".glb") || strings.HasSuffix(lower, ".gltf") {
		return "model"
	}
	return "image"
}

func (s *Server) dispatchShowcaseTool(ctx context.Context, name string, args map[string]any) (any, error) {
	client, usedBoardToken, err := s.loadWorkerClient(ctx)
	if err != nil {
		return nil, err
	}

	switch name {
	case "exorig_showcase_status":
		pid := strings.TrimSpace(strArg(args, "project_id", ""))
		if usedBoardToken && pid == "" {
			pid = strings.TrimSpace(s.opts.Getenv("EXORIG_PROJECT_ID"))
		}
		if pid != "" {
			return client.GetProjectShowcase(ctx, pid)
		}
		return client.GetShowcaseOverview(ctx)

	case "exorig_showcase_upload_media":
		pid, err := s.resolveBoardProjectID(args)
		if err != nil {
			return nil, err
		}
		filePath := strings.TrimSpace(strArg(args, "file_path", ""))
		if filePath == "" {
			return nil, errors.New("file_path is required")
		}
		f, err := os.Open(filePath)
		if err != nil {
			return nil, fmt.Errorf("open media file: %w", err)
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			return nil, fmt.Errorf("stat media file: %w", err)
		}
		if info.IsDir() {
			return nil, fmt.Errorf("%s is a directory", filePath)
		}
		filename := filepath.Base(filePath)
		ct := detectShowcaseFileContentType(filename)
		kind := detectShowcaseMediaKindMCP(filename, ct)

		presigned, err := client.PresignShowcaseMedia(ctx, pid, api.PresignShowcaseMediaRequest{
			Filename:    filename,
			ContentType: ct,
			Kind:        kind,
		})
		if err != nil {
			return nil, err
		}
		uploadCT := presigned.ContentType
		if uploadCT == "" {
			uploadCT = ct
		}
		if err := client.UploadToPresignedURL(ctx, presigned.UploadURL, uploadCT, f, info.Size()); err != nil {
			return nil, err
		}
		title := strings.TrimSpace(strArg(args, "title", ""))
		if title == "" {
			title = filename
		}
		return client.RegisterShowcaseMedia(ctx, pid, api.RegisterShowcaseMediaRequest{
			MediaID:     presigned.MediaID,
			Kind:        kind,
			S3Key:       presigned.S3Key,
			ContentType: uploadCT,
			SizeBytes:   info.Size(),
			Title:       title,
			Caption:     strings.TrimSpace(strArg(args, "caption", "")),
			SetCover:    boolArg(args, "set_cover", false),
		})

	case "exorig_showcase_upload_release":
		pid, err := s.resolveBoardProjectID(args)
		if err != nil {
			return nil, err
		}
		filePath := strings.TrimSpace(strArg(args, "file_path", ""))
		version := strings.TrimSpace(strArg(args, "version", ""))
		platform := strings.ToLower(strings.TrimSpace(strArg(args, "platform", "")))
		if filePath == "" || version == "" || platform == "" {
			return nil, errors.New("file_path, version, and platform are required")
		}
		f, err := os.Open(filePath)
		if err != nil {
			return nil, fmt.Errorf("open release file: %w", err)
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			return nil, fmt.Errorf("stat release file: %w", err)
		}
		if info.IsDir() {
			return nil, fmt.Errorf("%s is a directory", filePath)
		}
		h := sha256.New()
		if _, err := io.Copy(h, f); err != nil {
			return nil, fmt.Errorf("hash release file: %w", err)
		}
		digest := hex.EncodeToString(h.Sum(nil))
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return nil, fmt.Errorf("rewind release file: %w", err)
		}
		filename := filepath.Base(filePath)
		ct := detectShowcaseFileContentType(filename)
		presigned, err := client.PresignShowcaseRelease(ctx, pid, api.PresignShowcaseReleaseRequest{
			Filename:    filename,
			ContentType: ct,
			Version:     version,
			Platform:    platform,
		})
		if err != nil {
			return nil, err
		}
		uploadCT := presigned.ContentType
		if uploadCT == "" {
			uploadCT = ct
		}
		if err := client.UploadToPresignedURL(ctx, presigned.UploadURL, uploadCT, f, info.Size()); err != nil {
			return nil, err
		}
		return client.RegisterShowcaseRelease(ctx, pid, api.RegisterShowcaseReleaseRequest{
			ReleaseID:    presigned.ReleaseID,
			Version:      version,
			Platform:     platform,
			Label:        strings.TrimSpace(strArg(args, "label", "")),
			Filename:     filename,
			S3Key:        presigned.S3Key,
			ContentType:  uploadCT,
			SizeBytes:    info.Size(),
			SHA256:       digest,
			ReleaseNotes: strings.TrimSpace(strArg(args, "release_notes", "")),
		})

	case "exorig_showcase_create_post":
		pid, err := s.resolveBoardProjectID(args)
		if err != nil {
			return nil, err
		}
		title := strings.TrimSpace(strArg(args, "title", ""))
		if title == "" {
			return nil, errors.New("title is required")
		}
		body := strings.TrimSpace(strArg(args, "body_markdown", ""))
		if bodyFile := strings.TrimSpace(strArg(args, "body_file", "")); bodyFile != "" {
			data, rerr := os.ReadFile(bodyFile)
			if rerr != nil {
				return nil, fmt.Errorf("read body_file: %w", rerr)
			}
			body = strings.TrimSpace(string(data))
		}
		if body == "" {
			return nil, errors.New("body_markdown or body_file is required")
		}
		status := "draft"
		if boolArg(args, "publish", false) {
			status = "published"
		}
		return client.CreateShowcasePost(ctx, pid, api.CreateShowcasePostRequest{
			Title:        title,
			Slug:         strings.ToLower(strings.TrimSpace(strArg(args, "slug", ""))),
			BodyMarkdown: body,
			Status:       status,
			CoverMediaID: strings.TrimSpace(strArg(args, "cover_media_id", "")),
			Tags:         strSliceArg(args, "tags"),
			AuthorLabel:  strings.TrimSpace(strArg(args, "author_label", "")),
		})

	case "exorig_showcase_approve_draft":
		pid, err := s.resolveBoardProjectID(args)
		if err != nil {
			return nil, err
		}
		kind := strings.ToLower(strings.TrimSpace(strArg(args, "kind", "")))
		itemID := strings.TrimSpace(strArg(args, "item_id", ""))
		if itemID == "" {
			return nil, errors.New("item_id is required")
		}
		switch kind {
		case "media":
			return client.UpdateShowcaseMedia(ctx, pid, itemID, api.UpdateShowcaseMediaRequest{Status: "published"})
		case "release":
			return client.UpdateShowcaseRelease(ctx, pid, itemID, api.UpdateShowcaseReleaseRequest{Status: "published"})
		case "post":
			return client.UpdateShowcasePost(ctx, pid, itemID, api.UpdateShowcasePostRequest{Status: "published"})
		default:
			return nil, fmt.Errorf("invalid kind %q (expected media, release, or post)", kind)
		}

	default:
		return nil, fmt.Errorf("unknown showcase tool %q", name)
	}
}
