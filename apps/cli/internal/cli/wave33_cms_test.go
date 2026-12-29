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
	"time"

	"github.com/exorig/cli/internal/config"
)

func TestWave33ShowcaseCMSCLICommands(t *testing.T) {
	var seenCalls []string
	var reorderBody map[string]any
	var projectBody map[string]any
	var createPostBody map[string]any
	var updatePostBody map[string]any
	var seenBoardAuth string

	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenCalls = append(seenCalls, r.Method+" "+r.URL.Path)
		if strings.HasPrefix(r.Header.Get("Authorization"), "Bearer exb_") {
			seenBoardAuth = r.Header.Get("Authorization")
		}
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/showcase/profile/assets/presign":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			slot, _ := body["slot"].(string)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"upload_url":   srvURL + "/s3-put/profile-" + slot,
				"s3_key":       "showcase/t1/profile/" + slot + "-asset.png",
				"slot":         slot,
				"content_type": "image/png",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/showcase/profile/assets":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"profile":    map[string]any{"handle": "alice", "display_name": "Alice Labs"},
				"public_url": "https://alice.exorig.dev",
			})
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/showcase/projects/prj-33":
			_ = json.NewDecoder(r.Body).Decode(&projectBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"showcase": map[string]any{
					"project_id":         "prj-33",
					"slug":               "aurora",
					"published":          true,
					"agent_publish_mode": projectBody["agent_publish_mode"],
					"title":              "Aurora",
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/showcase/projects/prj-33":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"project_id": "prj-33",
				"showcase": map[string]any{
					"project_id":         "prj-33",
					"slug":               "aurora",
					"published":          true,
					"agent_publish_mode": "draft_only",
					"title":              "Aurora",
					"media": []map[string]any{
						{"media_id": "m1", "kind": "image", "order": 0, "status": "published", "title": "First"},
						{"media_id": "m2", "kind": "image", "order": 1, "status": "draft", "title": "Second"},
					},
					"releases": []map[string]any{
						{"release_id": "r1", "version": "1.0.0", "platform": "macos", "status": "draft", "filename": "app.dmg"},
					},
					"posts": []map[string]any{},
				},
			})
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/showcase/projects/prj-33/media/order":
			_ = json.NewDecoder(r.Body).Decode(&reorderBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"showcase": map[string]any{"project_id": "prj-33"},
			})
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/showcase/projects/prj-33/media/m2":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"media": map[string]any{"media_id": "m2", "status": "published"},
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/showcase/projects/prj-33/media/m2":
			_ = json.NewEncoder(w).Encode(map[string]any{"showcase": map[string]any{"project_id": "prj-33"}})
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/showcase/projects/prj-33/releases/r1":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"release": map[string]any{"release_id": "r1", "status": "published"},
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/showcase/projects/prj-33/releases/r1":
			_ = json.NewEncoder(w).Encode(map[string]any{"showcase": map[string]any{"project_id": "prj-33"}})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/showcase/projects/prj-33/posts":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"posts": []map[string]any{
					{"post_id": "p1", "slug": "devlog-1", "title": "Devlog 1", "status": "draft"},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/showcase/projects/prj-33/posts":
			_ = json.NewDecoder(r.Body).Decode(&createPostBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"post": map[string]any{
					"post_id": "p2",
					"slug":    "release-notes",
					"title":   createPostBody["title"],
					"status":  createPostBody["status"],
				},
			})
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/showcase/projects/prj-33/posts/p2":
			_ = json.NewDecoder(r.Body).Decode(&updatePostBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"post": map[string]any{
					"post_id": "p2",
					"slug":    "release-notes",
					"title":   "Release Notes",
					"status":  updatePostBody["status"],
				},
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/showcase/projects/prj-33/posts/p2":
			_ = json.NewEncoder(w).Encode(map[string]any{"showcase": map[string]any{"project_id": "prj-33"}})
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/s3-put/"):
			_, _ = io.Copy(io.Discard, r.Body)
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	tmpDir := t.TempDir()
	sessPath := filepath.Join(tmpDir, "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "tok-owner-w33",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-w33",
		Email:       "alice@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	avatarFile := filepath.Join(tmpDir, "avatar.png")
	bannerFile := filepath.Join(tmpDir, "banner.png")
	_ = os.WriteFile(avatarFile, []byte("png-avatar"), 0o600)
	_ = os.WriteFile(bannerFile, []byte("png-banner"), 0o600)

	var out, errOut bytes.Buffer
	deps := Dependencies{
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: sessPath,
		HTTPClient:  srv.Client(),
	}

	cmds := [][]string{
		{"showcase", "profile", "upload-avatar", avatarFile},
		{"showcase", "profile", "upload-banner", bannerFile},
		{"showcase", "project", "prj-33", "--agent-publish", "draft_only"},
		{"showcase", "media", "list", "prj-33"},
		{"showcase", "media", "reorder", "prj-33", "m2", "m1"},
		{"showcase", "media", "approve", "prj-33", "m2"},
		{"showcase", "media", "delete", "prj-33", "m2"},
		{"showcase", "release", "list", "prj-33"},
		{"showcase", "release", "approve", "prj-33", "r1"},
		{"showcase", "release", "delete", "prj-33", "r1"},
		{"showcase", "post", "list", "prj-33"},
		{"showcase", "post", "create", "prj-33", "--title", "Release Notes", "--body", "Shipped CMS!", "--tags", "cms,v1", "--publish"},
		{"showcase", "post", "update", "prj-33", "p2", "--unpublish"},
		{"showcase", "post", "delete", "prj-33", "p2"},
	}

	for _, cmd := range cmds {
		out.Reset()
		errOut.Reset()
		if err := Execute(context.Background(), cmd, deps); err != nil {
			t.Fatalf("command %v failed: %v (stderr=%s)", cmd, err, errOut.String())
		}
	}

	if projectBody["agent_publish_mode"] != "draft_only" {
		t.Fatalf("expected agent_publish_mode=draft_only, got %#v", projectBody)
	}
	if ids, ok := reorderBody["media_ids"].([]any); !ok || len(ids) != 2 || ids[0] != "m2" || ids[1] != "m1" {
		t.Fatalf("unexpected reorder payload: %#v", reorderBody)
	}
	if createPostBody["title"] != "Release Notes" || createPostBody["status"] != "published" {
		t.Fatalf("unexpected create post body: %#v", createPostBody)
	}
	if updatePostBody["status"] != "draft" {
		t.Fatalf("unexpected update post body: %#v", updatePostBody)
	}

	// Verify zero-login EXORIG_BOARD_TOKEN + EXORIG_PROJECT_ID fallback inside cloud workers
	workerDeps := Dependencies{
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: filepath.Join(tmpDir, "missing-session.json"),
		HTTPClient:  srv.Client(),
		Getenv: func(k string) string {
			switch k {
			case "EXORIG_BOARD_TOKEN":
				return "exb_worker_showcase_tok"
			case "EXORIG_BOARD_API_URL":
				return srv.URL
			case "EXORIG_PROJECT_ID":
				return "prj-33"
			default:
				return ""
			}
		},
	}
	out.Reset()
	if err := Execute(context.Background(), []string{"showcase", "status"}, workerDeps); err != nil {
		t.Fatalf("worker EXORIG_BOARD_TOKEN showcase status failed: %v", err)
	}
	if seenBoardAuth != "Bearer exb_worker_showcase_tok" {
		t.Fatalf("expected EXORIG_BOARD_TOKEN auth header, got %q", seenBoardAuth)
	}
	if !strings.Contains(out.String(), "agent_publish=draft_only") {
		t.Fatalf("unexpected worker showcase status output: %s", out.String())
	}
}
