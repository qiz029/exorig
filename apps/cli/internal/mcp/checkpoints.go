package mcp

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/exorig/cli/internal/api"
)

func checkpointToolDefinitions() []toolDefinition {
	return []toolDefinition{
		{
			Name:        "exorig_checkpoint_list",
			Description: "List project milestone checkpoints, cadence policy (min/target interval hours), hours since last checkpoint, next allowed timestamp, and whether a milestone is due (auto-auths via EXORIG_BOARD_TOKEN inside Cloud Foreman/workers).",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"project_id": map[string]any{
						"type":        "string",
						"description": "Project ID (defaults to EXORIG_PROJECT_ID when running inside a cloud worker or Cloud Foreman).",
					},
				},
			},
		},
		{
			Name:        "exorig_checkpoint_create",
			Description: "Create a project milestone checkpoint with Markdown explanation, optional attached artifacts (existing S3 keys starting with tenants/ or local file paths auto-uploaded via presigned S3 PUT), Git branch/commit SHAs, and completed board task IDs. Respects the project's cadence policy (5-10h default) unless force=true.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"title"},
				"properties": map[string]any{
					"project_id":       map[string]any{"type": "string", "description": "Project ID (defaults to EXORIG_PROJECT_ID)."},
					"title":            map[string]any{"type": "string", "description": "Milestone checkpoint title."},
					"explanation_md":   map[string]any{"type": "string", "description": "Markdown explanation of milestone progress, test results, and playable/visual notes (required unless explanation_file is set)."},
					"explanation_file": map[string]any{"type": "string", "description": "Optional local path to a Markdown file for explanation_md."},
					"artifacts": map[string]any{
						"type":        "array",
						"description": "Optional list of artifacts to attach. Each item may be a string (local file path to auto-upload or existing S3 key starting with tenants/) or an object {key?, file_path?, filename?, content_type?, size_bytes?, worker_id?, caption?}.",
						"items": map[string]any{
							"oneOf": []map[string]any{
								{"type": "string"},
								{
									"type": "object",
									"properties": map[string]any{
										"key":          map[string]any{"type": "string"},
										"file_path":    map[string]any{"type": "string"},
										"path":         map[string]any{"type": "string"},
										"filename":     map[string]any{"type": "string"},
										"content_type": map[string]any{"type": "string"},
										"size_bytes":   map[string]any{"type": "integer"},
										"worker_id":    map[string]any{"type": "string"},
										"caption":      map[string]any{"type": "string"},
									},
								},
							},
						},
					},
					"round_id":    map[string]any{"type": "string", "description": "Optional board round ID."},
					"branch":      map[string]any{"type": "string", "description": "Optional Git branch name."},
					"commit_shas": map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "Optional Git commit SHAs included in this milestone."},
					"task_ids":    map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "Optional board task IDs completed in this milestone."},
					"spend_usd":   map[string]any{"type": "number", "description": "Optional USD spend attributed to this milestone."},
					"force":       map[string]any{"type": "boolean", "description": "Override the minimum cadence interval guard if creating a checkpoint early."},
				},
			},
		},
		{
			Name:        "exorig_checkpoint_promote_showcase",
			Description: "Promote a project milestone checkpoint to the public Showcase CMS, staging its explanation as a devlog post and visual artifacts as showcase media (auto-auths via EXORIG_BOARD_TOKEN).",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"checkpoint_id"},
				"properties": map[string]any{
					"project_id":    map[string]any{"type": "string", "description": "Project ID (defaults to EXORIG_PROJECT_ID)."},
					"checkpoint_id": map[string]any{"type": "string", "description": "Checkpoint ID to promote to Showcase."},
				},
			},
		},
	}
}

func extractWorkerIDFromKeyMCP(key string) string {
	parts := strings.Split(strings.Trim(key, "/"), "/")
	for i := 0; i+1 < len(parts); i++ {
		if parts[i] == "workers" && parts[i+1] != "" {
			return parts[i+1]
		}
	}
	return ""
}

func (s *Server) uploadOrBindCheckpointArtifact(ctx context.Context, client *api.Client, projectID, ref, filenameOverride, contentTypeOverride, workerID, caption string, sizeOverride int64) (api.CheckpointArtifactInput, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return api.CheckpointArtifactInput{}, errors.New("artifact entry requires a non-empty file_path or key")
	}
	envWorkerID := strings.TrimSpace(s.opts.Getenv("EXORIG_WORKER_ID"))
	if workerID == "" {
		workerID = envWorkerID
	}

	if info, statErr := os.Stat(ref); statErr == nil {
		if info.IsDir() {
			return api.CheckpointArtifactInput{}, fmt.Errorf("artifact %q is a directory", ref)
		}
		f, err := os.Open(ref)
		if err != nil {
			return api.CheckpointArtifactInput{}, fmt.Errorf("open artifact file %s: %w", ref, err)
		}
		defer f.Close()

		filename := filenameOverride
		if filename == "" {
			filename = filepath.Base(ref)
		}
		ct := contentTypeOverride
		if ct == "" {
			ct = detectShowcaseFileContentType(filename)
		}
		presigned, err := client.PresignCheckpointArtifact(ctx, projectID, api.PresignCheckpointArtifactRequest{
			Filename:    filename,
			ContentType: ct,
		})
		if err != nil {
			return api.CheckpointArtifactInput{}, err
		}
		uploadCT := presigned.ContentType
		if uploadCT == "" {
			uploadCT = ct
		}
		if err := client.UploadToPresignedURL(ctx, presigned.UploadURL, uploadCT, f, info.Size()); err != nil {
			return api.CheckpointArtifactInput{}, err
		}
		finalName := presigned.Filename
		if finalName == "" {
			finalName = filename
		}
		return api.CheckpointArtifactInput{
			Key:         presigned.Key,
			Filename:    finalName,
			ContentType: uploadCT,
			SizeBytes:   info.Size(),
			WorkerID:    workerID,
			Caption:     caption,
		}, nil
	}

	if strings.HasPrefix(ref, "tenants/") {
		filename := filenameOverride
		if filename == "" {
			filename = path.Base(ref)
		}
		ct := contentTypeOverride
		if ct == "" {
			ct = detectShowcaseFileContentType(filename)
		}
		wid := workerID
		if wid == "" {
			wid = extractWorkerIDFromKeyMCP(ref)
		}
		return api.CheckpointArtifactInput{
			Key:         ref,
			Filename:    filename,
			ContentType: ct,
			SizeBytes:   sizeOverride,
			WorkerID:    wid,
			Caption:     caption,
		}, nil
	}

	return api.CheckpointArtifactInput{}, fmt.Errorf("artifact %q not found locally and does not start with tenants/", ref)
}

func (s *Server) resolveCheckpointArtifactsMCP(ctx context.Context, client *api.Client, projectID string, raw any) ([]api.CheckpointArtifactInput, error) {
	items, ok := raw.([]any)
	if !ok || len(items) == 0 {
		return nil, nil
	}
	out := make([]api.CheckpointArtifactInput, 0, len(items))
	for _, item := range items {
		switch v := item.(type) {
		case string:
			art, err := s.uploadOrBindCheckpointArtifact(ctx, client, projectID, v, "", "", "", "", 0)
			if err != nil {
				return nil, err
			}
			out = append(out, art)
		case map[string]any:
			ref := strings.TrimSpace(strArg(v, "file_path", ""))
			if ref == "" {
				ref = strings.TrimSpace(strArg(v, "path", ""))
			}
			if ref == "" {
				ref = strings.TrimSpace(strArg(v, "key", ""))
			}
			var sizeBytes int64
			if rawSize, ok := v["size_bytes"].(float64); ok && rawSize > 0 {
				sizeBytes = int64(rawSize)
			}
			art, err := s.uploadOrBindCheckpointArtifact(
				ctx,
				client,
				projectID,
				ref,
				strings.TrimSpace(strArg(v, "filename", "")),
				strings.TrimSpace(strArg(v, "content_type", "")),
				strings.TrimSpace(strArg(v, "worker_id", "")),
				strings.TrimSpace(strArg(v, "caption", "")),
				sizeBytes,
			)
			if err != nil {
				return nil, err
			}
			out = append(out, art)
		default:
			return nil, fmt.Errorf("invalid artifact entry of type %T", item)
		}
	}
	return out, nil
}

func (s *Server) dispatchCheckpointTool(ctx context.Context, name string, args map[string]any) (any, error) {
	client, err := s.loadBoardClient(ctx)
	if err != nil {
		return nil, err
	}
	pid, err := s.resolveBoardProjectID(args)
	if err != nil {
		return nil, err
	}

	switch name {
	case "exorig_checkpoint_list":
		return client.ListProjectCheckpoints(ctx, pid)

	case "exorig_checkpoint_create":
		title := strings.TrimSpace(strArg(args, "title", ""))
		if title == "" {
			return nil, errors.New("title is required")
		}
		explanation := strings.TrimSpace(strArg(args, "explanation_md", ""))
		if expFile := strings.TrimSpace(strArg(args, "explanation_file", "")); expFile != "" {
			data, rerr := os.ReadFile(expFile)
			if rerr != nil {
				return nil, fmt.Errorf("read explanation_file: %w", rerr)
			}
			explanation = strings.TrimSpace(string(data))
		}
		if explanation == "" {
			return nil, errors.New("explanation_md or explanation_file is required")
		}

		artifacts, err := s.resolveCheckpointArtifactsMCP(ctx, client, pid, args["artifacts"])
		if err != nil {
			return nil, err
		}

		req := api.CreateProjectCheckpointRequest{
			Title:         title,
			ExplanationMD: explanation,
			Artifacts:     artifacts,
			RoundID:       strings.TrimSpace(strArg(args, "round_id", "")),
			Branch:        strings.TrimSpace(strArg(args, "branch", "")),
			CommitSHAs:    strSliceArg(args, "commit_shas"),
			TaskIDs:       strSliceArg(args, "task_ids"),
			Force:         boolArg(args, "force", false),
		}
		if rawSpend, ok := args["spend_usd"].(float64); ok && rawSpend >= 0 {
			v := rawSpend
			req.SpendUSD = &v
		}
		return client.CreateProjectCheckpoint(ctx, pid, req)

	case "exorig_checkpoint_promote_showcase":
		cpID := strings.TrimSpace(strArg(args, "checkpoint_id", ""))
		if cpID == "" {
			return nil, errors.New("checkpoint_id is required")
		}
		return client.PromoteCheckpointToShowcase(ctx, pid, cpID)

	default:
		return nil, fmt.Errorf("unknown checkpoint tool %q", name)
	}
}
