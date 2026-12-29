package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/exorig/cli/internal/api"
)

func TestWave39CheckpointMCPTools(t *testing.T) {
	var uploadedCount int
	var lastCreateReq api.CreateProjectCheckpointRequest
	var srvURL string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/prj-cp/checkpoints":
			h := 7.2
			_ = json.NewEncoder(w).Encode(api.ListProjectCheckpointsResponse{
				ProjectID: "prj-cp",
				Checkpoints: []api.ProjectCheckpoint{
					{CheckpointID: "cp-1", Title: "Initial playable"},
				},
				Policy: api.CheckpointPolicy{
					MinIntervalHours:    5,
					TargetIntervalHours: 8,
				},
				HoursSinceLast: &h,
				NextAllowedAt:  "2026-12-29T18:00:00Z",
				MilestoneDue:   true,
			})

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-cp/checkpoints/presign":
			var req api.PresignCheckpointArtifactRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(api.PresignCheckpointArtifactResponse{
				Key:              "tenants/t1/projects/prj-cp/checkpoints/mcp-" + req.Filename,
				Filename:         req.Filename,
				ContentType:      req.ContentType,
				UploadURL:        srvURL + "/s3-put/" + req.Filename,
				ExpiresInSeconds: 900,
			})

		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/s3-put/"):
			_, _ = io.Copy(io.Discard, r.Body)
			uploadedCount++
			w.WriteHeader(http.StatusOK)

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-cp/checkpoints":
			var req api.CreateProjectCheckpointRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			lastCreateReq = req
			if !req.Force && req.Title == "Early Guard Test" {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error":              "milestone_too_soon",
					"message":            "Minimum 5h interval not reached",
					"min_interval_hours": 5,
					"remaining_hours":    3.25,
					"next_allowed_at":    "2026-12-30T01:15:00Z",
				})
				return
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(api.CreateProjectCheckpointResponse{
				Checkpoint: api.ProjectCheckpoint{
					CheckpointID:  "cp-2",
					ProjectID:     "prj-cp",
					Title:         req.Title,
					ExplanationMD: req.ExplanationMD,
					Branch:        req.Branch,
					CommitSHAs:    req.CommitSHAs,
					TaskIDs:       req.TaskIDs,
				},
				Policy: api.CheckpointPolicy{
					MinIntervalHours:    5,
					TargetIntervalHours: 8,
				},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-cp/checkpoints/cp-2/promote-showcase":
			_ = json.NewEncoder(w).Encode(api.PromoteCheckpointToShowcaseResponse{
				Checkpoint: api.ProjectCheckpoint{
					CheckpointID:   "cp-2",
					Title:          "Lighting milestone",
					PromotedPostID: "post-mcp-1",
				},
				Post: &api.ShowcasePost{
					PostID: "post-mcp-1",
					Slug:   "lighting-milestone",
					Title:  "Lighting milestone",
					Status: "draft",
				},
				StagedMediaCount: 2,
			})

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	tmpDir := t.TempDir()
	localShot := filepath.Join(tmpDir, "frame.png")
	_ = os.WriteFile(localShot, []byte("fake-png-data"), 0o600)

	s := NewServer(Options{
		SessionPath: filepath.Join(tmpDir, "no-session.json"),
		HTTPClient:  srv.Client(),
		Getenv: func(k string) string {
			switch k {
			case "EXORIG_BOARD_TOKEN":
				return "exb_mcp_cp_tok"
			case "EXORIG_BOARD_API_URL":
				return srv.URL
			case "EXORIG_PROJECT_ID":
				return "prj-cp"
			case "EXORIG_WORKER_ID":
				return "wrk-foreman-mcp"
			default:
				return ""
			}
		},
	})

	// 1. Verify all 3 Wave 39 checkpoint tools and schemas are advertised in tools/list
	tools := s.listTools()
	found := map[string]toolDefinition{}
	for _, td := range tools {
		if strings.HasPrefix(td.Name, "exorig_checkpoint_") {
			found[td.Name] = td
		}
	}
	for _, want := range []string{
		"exorig_checkpoint_list",
		"exorig_checkpoint_create",
		"exorig_checkpoint_promote_showcase",
	} {
		td, ok := found[want]
		if !ok {
			t.Fatalf("expected MCP tool %s to be registered", want)
		}
		if td.InputSchema == nil || td.InputSchema["type"] != "object" {
			t.Fatalf("invalid InputSchema for %s: %+v", want, td.InputSchema)
		}
	}

	// 2. Call tools over JSON-RPC stdio (list, create with mixed local+S3 artifacts, 409 milestone_too_soon, force create, promote)
	requests := []map[string]any{
		{
			"jsonrpc": "2.0", "id": 1, "method": "tools/call",
			"params": map[string]any{"name": "exorig_checkpoint_list", "arguments": map[string]any{}},
		},
		{
			"jsonrpc": "2.0", "id": 2, "method": "tools/call",
			"params": map[string]any{
				"name": "exorig_checkpoint_create",
				"arguments": map[string]any{
					"title":          "Lighting milestone",
					"explanation_md": "## Summary\n- Dynamic lighting verified",
					"branch":         "feat/lighting",
					"commit_shas":    []string{"111aaaa", "222bbbb"},
					"task_ids":       []string{"tsk-1"},
					"artifacts": []any{
						localShot,
						map[string]any{
							"key":     "tenants/t1/workers/wrk-gpu-2/artifacts/flythrough.mp4",
							"caption": "Camera flythrough",
						},
					},
				},
			},
		},
		{
			"jsonrpc": "2.0", "id": 3, "method": "tools/call",
			"params": map[string]any{
				"name": "exorig_checkpoint_create",
				"arguments": map[string]any{
					"title":          "Early Guard Test",
					"explanation_md": "Too early",
				},
			},
		},
		{
			"jsonrpc": "2.0", "id": 4, "method": "tools/call",
			"params": map[string]any{
				"name": "exorig_checkpoint_create",
				"arguments": map[string]any{
					"title":          "Early Guard Test",
					"explanation_md": "Forced milestone",
					"force":          true,
				},
			},
		},
		{
			"jsonrpc": "2.0", "id": 5, "method": "tools/call",
			"params": map[string]any{
				"name": "exorig_checkpoint_promote_showcase",
				"arguments": map[string]any{
					"checkpoint_id": "cp-2",
				},
			},
		},
	}

	var inBuf bytes.Buffer
	for _, r := range requests {
		b, _ := json.Marshal(r)
		inBuf.Write(b)
		inBuf.WriteByte('\n')
	}
	var outBuf bytes.Buffer
	if err := s.Serve(context.Background(), &inBuf, &outBuf); err != nil {
		t.Fatalf("Serve failed: %v", err)
	}

	lines := strings.Split(strings.TrimSpace(outBuf.String()), "\n")
	if len(lines) != len(requests) {
		t.Fatalf("expected %d responses, got %d:\n%s", len(requests), len(lines), outBuf.String())
	}

	decodeLine := func(idx int) callToolResult {
		var resp struct {
			Result callToolResult `json:"result"`
			Error  *rpcError      `json:"error"`
		}
		if err := json.Unmarshal([]byte(lines[idx]), &resp); err != nil {
			t.Fatalf("unmarshal line %d: %v", idx, err)
		}
		if resp.Error != nil {
			t.Fatalf("unexpected RPC error on line %d: %+v", idx, resp.Error)
		}
		return resp.Result
	}

	// #1: list
	res1 := decodeLine(0)
	if res1.IsError || !strings.Contains(res1.Content[0].Text, `"milestone_due": true`) {
		t.Fatalf("unexpected list response: %+v", res1)
	}

	// #2: create with local upload + S3 key
	res2 := decodeLine(1)
	if res2.IsError || !strings.Contains(res2.Content[0].Text, `"checkpoint_id": "cp-2"`) {
		t.Fatalf("unexpected create response: %+v", res2)
	}
	if uploadedCount != 1 {
		t.Fatalf("expected 1 presigned local upload, got %d", uploadedCount)
	}

	// #3: 409 milestone_too_soon -> isError=true with cadence error details
	res3 := decodeLine(2)
	if !res3.IsError || !strings.Contains(res3.Content[0].Text, "milestone_too_soon") || !strings.Contains(res3.Content[0].Text, "3.25h") {
		t.Fatalf("expected milestone_too_soon error on call #3, got: %+v", res3)
	}

	// #4: force=true succeeds
	res4 := decodeLine(3)
	if res4.IsError || !lastCreateReq.Force {
		t.Fatalf("expected force=true create to succeed, got: %+v (force=%v)", res4, lastCreateReq.Force)
	}

	// #5: promote-showcase
	res5 := decodeLine(4)
	if res5.IsError || !strings.Contains(res5.Content[0].Text, `"staged_media_count": 2`) || !strings.Contains(res5.Content[0].Text, `"post-mcp-1"`) {
		t.Fatalf("unexpected promote response: %+v", res5)
	}
}
