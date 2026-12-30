package cli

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
	"github.com/exorig/cli/internal/version"
)

func TestWave39CheckpointCLICommandsAndCadenceGuard(t *testing.T) {
	var presignedUploadCount int
	var uploadedBodies []string
	var lastCreateReq api.CreateProjectCheckpointRequest
	var lastAttachReq api.AttachCheckpointArtifactsRequest
	var lastPolicyReq api.UpdateCheckpointPolicyRequest
	var sawBoardAuth bool
	var srvURL string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer exb_foreman_cp_tok" {
			sawBoardAuth = true
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/prj-w39/checkpoints":
			hours := 6.5
			_ = json.NewEncoder(w).Encode(api.ListProjectCheckpointsResponse{
				ProjectID: "prj-w39",
				Checkpoints: []api.ProjectCheckpoint{
					{
						CheckpointID: "cp-w39-01",
						Title:        "Combat loop milestone",
						Branch:       "feat/combat-loop",
						Artifacts: []api.CheckpointArtifact{
							{Key: "tenants/t1/projects/prj-w39/checkpoints/shot.png", Filename: "shot.png"},
						},
						CreatedAt: "2026-12-29T12:00:00Z",
					},
				},
				Policy: api.CheckpointPolicy{
					MinIntervalHours:    5,
					TargetIntervalHours: 8,
					UpdatedAt:           "2026-12-29T00:00:00Z",
				},
				HoursSinceLast: &hours,
				NextAllowedAt:  "2026-12-29T17:00:00Z",
				MilestoneDue:   true,
			})

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-w39/checkpoints/presign":
			var req api.PresignCheckpointArtifactRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(api.PresignCheckpointArtifactResponse{
				Key:              "tenants/t1/projects/prj-w39/checkpoints/uploaded-" + req.Filename,
				Filename:         req.Filename,
				ContentType:      req.ContentType,
				UploadURL:        srvURL + "/s3-put/" + req.Filename,
				ExpiresInSeconds: 900,
			})

		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/s3-put/"):
			b, _ := io.ReadAll(r.Body)
			presignedUploadCount++
			uploadedBodies = append(uploadedBodies, string(b))
			w.WriteHeader(http.StatusOK)

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-w39/checkpoints":
			var req api.CreateProjectCheckpointRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			lastCreateReq = req
			if !req.Force && strings.Contains(req.Title, "Too Soon") {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error":              "milestone_too_soon",
					"message":            "Last milestone was 2.5h ago; minimum interval is 5h",
					"min_interval_hours": 5,
					"remaining_hours":    2.5,
					"next_allowed_at":    "2026-12-29T23:30:00Z",
				})
				return
			}
			arts := make([]api.CheckpointArtifact, 0, len(req.Artifacts))
			for _, a := range req.Artifacts {
				arts = append(arts, api.CheckpointArtifact{
					Key:         a.Key,
					Filename:    a.Filename,
					ContentType: a.ContentType,
					SizeBytes:   a.SizeBytes,
					WorkerID:    a.WorkerID,
					Caption:     a.Caption,
				})
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(api.CreateProjectCheckpointResponse{
				Checkpoint: api.ProjectCheckpoint{
					CheckpointID:  "cp-w39-02",
					ProjectID:     "prj-w39",
					Title:         req.Title,
					ExplanationMD: req.ExplanationMD,
					Branch:        req.Branch,
					CommitSHAs:    req.CommitSHAs,
					TaskIDs:       req.TaskIDs,
					Artifacts:     arts,
				},
				Policy: api.CheckpointPolicy{
					MinIntervalHours:    5,
					TargetIntervalHours: 8,
				},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-w39/checkpoints/cp-w39-02/artifacts":
			var req api.AttachCheckpointArtifactsRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			lastAttachReq = req
			arts := make([]api.CheckpointArtifact, 0, len(req.Artifacts))
			for _, a := range req.Artifacts {
				arts = append(arts, api.CheckpointArtifact{
					Key:      a.Key,
					Filename: a.Filename,
					Caption:  a.Caption,
				})
			}
			_ = json.NewEncoder(w).Encode(api.AttachCheckpointArtifactsResponse{
				Checkpoint: api.ProjectCheckpoint{
					CheckpointID: "cp-w39-02",
					Artifacts:    arts,
				},
			})

		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/projects/prj-w39/checkpoints/policy":
			var req api.UpdateCheckpointPolicyRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			lastPolicyReq = req
			_ = json.NewEncoder(w).Encode(api.UpdateCheckpointPolicyResponse{
				Policy: api.CheckpointPolicy{
					MinIntervalHours:    *req.MinIntervalHours,
					TargetIntervalHours: *req.TargetIntervalHours,
					UpdatedAt:           "2026-12-29T21:00:00Z",
				},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-w39/checkpoints/cp-w39-02/promote-showcase":
			_ = json.NewEncoder(w).Encode(api.PromoteCheckpointToShowcaseResponse{
				Checkpoint: api.ProjectCheckpoint{
					CheckpointID:   "cp-w39-02",
					Title:          "Playable physics build",
					PromotedPostID: "post-w39-1",
				},
				Post: &api.ShowcasePost{
					PostID: "post-w39-1",
					Slug:   "playable-physics-build",
					Title:  "Playable physics build",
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
	explFile := filepath.Join(tmpDir, "milestone.md")
	localImg := filepath.Join(tmpDir, "render.png")
	attachVid := filepath.Join(tmpDir, "clip.mp4")
	_ = os.WriteFile(explFile, []byte("## Milestone 2\n- Verified 60fps loop\n"), 0o600)
	_ = os.WriteFile(localImg, []byte("PNG-BYTES-123"), 0o600)
	_ = os.WriteFile(attachVid, []byte("MP4-BYTES-456"), 0o600)

	runForeman := func(args ...string) (string, string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: filepath.Join(tmpDir, "missing-session.json"),
			HTTPClient:  srv.Client(),
			Getenv: func(k string) string {
				switch k {
				case "EXORIG_BOARD_TOKEN":
					return "exb_foreman_cp_tok"
				case "EXORIG_BOARD_API_URL":
					return srv.URL
				case "EXORIG_PROJECT_ID":
					return "prj-w39"
				case "EXORIG_WORKER_ID":
					return "wrk-foreman-1"
				default:
					return ""
				}
			},
		})
		return out.String(), errOut.String(), err
	}

	// 0. Verify CLI version is populated
	if version.Version == "" || !strings.HasPrefix(version.Version, "0.1.") {
		t.Fatalf("unexpected CLI version %q", version.Version)
	}

	// 1. checkpoint list (human-readable + EXORIG_BOARD_TOKEN auto-auth)
	out, _, err := runForeman("checkpoint", "list")
	if err != nil {
		t.Fatalf("checkpoint list failed: %v", err)
	}
	if !sawBoardAuth {
		t.Fatalf("expected EXORIG_BOARD_TOKEN auth header")
	}
	if !strings.Contains(out, "cp-w39-01") || !strings.Contains(out, "MILESTONE DUE") || !strings.Contains(out, "min=5.0h target=8.0h") {
		t.Fatalf("unexpected checkpoint list output:\n%s", out)
	}

	// 2. checkpoint list --json
	out, _, err = runForeman("checkpoint", "list", "--json")
	if err != nil {
		t.Fatalf("checkpoint list --json failed: %v", err)
	}
	var listResp api.ListProjectCheckpointsResponse
	if err := json.Unmarshal([]byte(out), &listResp); err != nil || !listResp.MilestoneDue || len(listResp.Checkpoints) != 1 {
		t.Fatalf("unexpected checkpoint list JSON: err=%v resp=%+v", err, listResp)
	}

	// 3. checkpoint create with local file (auto presign+PUT) AND existing tenants/ S3 key + captions + branch/commit/task
	existingKey := "tenants/t1/workers/wrk-gpu-9/artifacts/demo.webm"
	out, _, err = runForeman(
		"checkpoint", "create",
		"--title", "Playable physics build",
		"--explanation-file", explFile,
		"--artifact", localImg,
		"--caption", "Hero frame",
		"--artifact", existingKey,
		"--caption", "Gameplay capture",
		"--branch", "feat/physics",
		"--commit", "abc1234",
		"--commit", "def5678",
		"--task", "tsk-10",
		"--task", "tsk-11",
		"--json",
	)
	if err != nil {
		t.Fatalf("checkpoint create failed: %v", err)
	}
	if presignedUploadCount != 1 || uploadedBodies[0] != "PNG-BYTES-123" {
		t.Fatalf("expected 1 presigned upload of localImg, got count=%d bodies=%v", presignedUploadCount, uploadedBodies)
	}
	if len(lastCreateReq.Artifacts) != 2 {
		t.Fatalf("expected 2 artifacts in create request, got %+v", lastCreateReq.Artifacts)
	}
	if lastCreateReq.Artifacts[0].Key != "tenants/t1/projects/prj-w39/checkpoints/uploaded-render.png" ||
		lastCreateReq.Artifacts[0].Caption != "Hero frame" ||
		lastCreateReq.Artifacts[0].WorkerID != "wrk-foreman-1" {
		t.Fatalf("unexpected uploaded artifact payload: %+v", lastCreateReq.Artifacts[0])
	}
	if lastCreateReq.Artifacts[1].Key != existingKey ||
		lastCreateReq.Artifacts[1].Caption != "Gameplay capture" ||
		lastCreateReq.Artifacts[1].WorkerID != "wrk-gpu-9" {
		t.Fatalf("unexpected S3 key artifact payload: %+v", lastCreateReq.Artifacts[1])
	}
	if lastCreateReq.Branch != "feat/physics" || len(lastCreateReq.CommitSHAs) != 2 || len(lastCreateReq.TaskIDs) != 2 {
		t.Fatalf("unexpected metadata in create request: %+v", lastCreateReq)
	}
	if !strings.Contains(out, `"checkpoint_id": "cp-w39-02"`) {
		t.Fatalf("unexpected create JSON output:\n%s", out)
	}

	// 4. 409 milestone_too_soon handling (human stderr guidance + --json structured output + --force override)
	_, errOut, err := runForeman(
		"checkpoint", "create",
		"--title", "Too Soon Checkpoint",
		"--explanation", "Early check",
	)
	if err == nil {
		t.Fatalf("expected error on 409 milestone_too_soon")
	}
	if _, ok := api.IsMilestoneTooSoon(err); !ok {
		t.Fatalf("expected MilestoneTooSoonError, got %T: %v", err, err)
	}
	if !strings.Contains(errOut, "2.50h") || !strings.Contains(errOut, "--force") {
		t.Fatalf("expected cadence guard guidance on stderr, got:\n%s", errOut)
	}

	// 4b. --json prints structured 409 payload
	out, _, err = runForeman(
		"checkpoint", "create",
		"--title", "Too Soon Checkpoint",
		"--explanation", "Early check",
		"--json",
	)
	if err == nil {
		t.Fatalf("expected error on 409 milestone_too_soon --json")
	}
	if !strings.Contains(out, `"error": "milestone_too_soon"`) || !strings.Contains(out, `"remaining_hours": 2.5`) {
		t.Fatalf("expected structured milestone_too_soon JSON, got:\n%s", out)
	}

	// 4c. --force bypasses cadence guard
	out, _, err = runForeman(
		"checkpoint", "create",
		"--title", "Too Soon Checkpoint",
		"--explanation", "Urgent release override",
		"--force",
	)
	if err != nil || !lastCreateReq.Force || !strings.Contains(out, "Created checkpoint cp-w39-02") {
		t.Fatalf("expected --force create to succeed: err=%v force=%v out=%q", err, lastCreateReq.Force, out)
	}

	// 5. checkpoint attach with local file + S3 key
	out, _, err = runForeman(
		"checkpoint", "attach", "cp-w39-02",
		"--artifact", attachVid,
		"--caption", "Walkthrough clip",
		"--artifact", "tenants/t1/workers/wrk-2/artifacts/perf.json",
	)
	if err != nil {
		t.Fatalf("checkpoint attach failed: %v", err)
	}
	if presignedUploadCount != 2 || len(lastAttachReq.Artifacts) != 2 ||
		lastAttachReq.Artifacts[0].Key != "tenants/t1/projects/prj-w39/checkpoints/uploaded-clip.mp4" ||
		lastAttachReq.Artifacts[1].Key != "tenants/t1/workers/wrk-2/artifacts/perf.json" {
		t.Fatalf("unexpected attach payload: uploads=%d req=%+v", presignedUploadCount, lastAttachReq)
	}
	if !strings.Contains(out, "Attached 2 artifact(s) to checkpoint cp-w39-02") {
		t.Fatalf("unexpected attach output:\n%s", out)
	}

	// 6. checkpoint policy read + update
	out, _, err = runForeman("checkpoint", "policy")
	if err != nil || !strings.Contains(out, "min_interval_hours=5.0 target_interval_hours=8.0") {
		t.Fatalf("checkpoint policy view failed: err=%v out=%q", err, out)
	}
	out, _, err = runForeman("checkpoint", "policy", "--min-hours", "6", "--target-hours", "10", "--json")
	if err != nil {
		t.Fatalf("checkpoint policy update failed: %v", err)
	}
	if lastPolicyReq.MinIntervalHours == nil || *lastPolicyReq.MinIntervalHours != 6 ||
		lastPolicyReq.TargetIntervalHours == nil || *lastPolicyReq.TargetIntervalHours != 10 {
		t.Fatalf("unexpected policy PATCH request: %+v", lastPolicyReq)
	}
	if !strings.Contains(out, `"target_interval_hours": 10`) {
		t.Fatalf("unexpected policy JSON output:\n%s", out)
	}

	// 7. checkpoint promote
	out, _, err = runForeman("checkpoint", "promote", "cp-w39-02")
	if err != nil {
		t.Fatalf("checkpoint promote failed: %v", err)
	}
	if !strings.Contains(out, "Promoted checkpoint cp-w39-02 to showcase") || !strings.Contains(out, "staged_media=2") {
		t.Fatalf("unexpected promote output:\n%s", out)
	}
}
