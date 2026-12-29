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

func TestWave32ShowcaseCLICommands(t *testing.T) {
	var profileBody map[string]any
	var projectBody map[string]any
	var mediaRegBody map[string]any
	var releaseRegBody map[string]any
	var uploadedKeys []string

	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/showcase":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"profile": map[string]any{
					"handle":       "alice",
					"display_name": "Alice Labs",
				},
				"public_url": "https://alice.exorig.dev",
				"projects": []map[string]any{
					{
						"project_id": "prj-1",
						"name":       "Synth Studio",
						"showcase": map[string]any{
							"project_id": "prj-1",
							"slug":       "synth-studio",
							"published":  true,
							"title":      "Synth Studio",
							"media":      []any{map[string]any{"media_id": "m1"}},
							"releases":   []any{map[string]any{"release_id": "r1"}},
						},
					},
					{
						"project_id":  "prj-2",
						"name":        "Draft Lab",
						"description": "Not yet published",
					},
				},
			})
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/showcase/profile":
			_ = json.NewDecoder(r.Body).Decode(&profileBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"profile": map[string]any{
					"handle":       profileBody["handle"],
					"display_name": profileBody["display_name"],
					"bio":          profileBody["bio"],
					"website_url":  profileBody["website_url"],
				},
				"public_url": "https://" + profileBody["handle"].(string) + ".exorig.dev",
			})
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/showcase/projects/prj-1":
			_ = json.NewDecoder(r.Body).Decode(&projectBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"showcase": map[string]any{
					"project_id": "prj-1",
					"slug":       projectBody["slug"],
					"published":  projectBody["published"],
					"title":      projectBody["title"],
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/showcase/projects/prj-1/media/presign":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"upload_url":   srvURL + "/s3-put/media-1",
				"s3_key":       "showcase/t1/prj-1/media/med-1-hero.png",
				"media_id":     "med-1",
				"content_type": "image/png",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/showcase/projects/prj-1/media":
			_ = json.NewDecoder(r.Body).Decode(&mediaRegBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"media": map[string]any{
					"media_id":     "med-1",
					"kind":         mediaRegBody["kind"],
					"content_type": mediaRegBody["content_type"],
					"size_bytes":   mediaRegBody["size_bytes"],
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/showcase/projects/prj-1/releases/presign":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"upload_url":   srvURL + "/s3-put/rel-1",
				"s3_key":       "showcase/t1/prj-1/releases/rel-1-app.dmg",
				"release_id":   "rel-1",
				"content_type": "application/octet-stream",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/showcase/projects/prj-1/releases":
			_ = json.NewDecoder(r.Body).Decode(&releaseRegBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"release": map[string]any{
					"release_id": "rel-1",
					"version":    releaseRegBody["version"],
					"platform":   releaseRegBody["platform"],
					"filename":   releaseRegBody["filename"],
				},
			})
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/s3-put/"):
			_, _ = io.Copy(io.Discard, r.Body)
			uploadedKeys = append(uploadedKeys, r.URL.Path)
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
		AccessToken: "tok-w32",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-w32",
		Email:       "alice@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	descFile := filepath.Join(tmpDir, "desc.md")
	_ = os.WriteFile(descFile, []byte("# Synth Studio\nFast native workbench."), 0o600)
	imgFile := filepath.Join(tmpDir, "hero.png")
	_ = os.WriteFile(imgFile, []byte("fake-png-bytes"), 0o600)
	dmgFile := filepath.Join(tmpDir, "app.dmg")
	_ = os.WriteFile(dmgFile, []byte("fake-dmg-payload"), 0o600)

	var out, errOut bytes.Buffer
	deps := Dependencies{
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: sessPath,
		HTTPClient:  srv.Client(),
	}

	// 1. showcase status
	if err := Execute(context.Background(), []string{"showcase", "status"}, deps); err != nil {
		t.Fatalf("showcase status failed: %v", err)
	}
	if !strings.Contains(out.String(), "https://alice.exorig.dev") || !strings.Contains(out.String(), "synth-studio") || !strings.Contains(out.String(), "Draft Lab") {
		t.Fatalf("unexpected showcase status output:\n%s", out.String())
	}

	// 2. showcase profile
	out.Reset()
	if err := Execute(context.Background(), []string{
		"showcase", "profile", "--handle", "alice-labs", "--name", "Alice Labs", "--bio", "Maker", "--website", "https://alice.example.com",
	}, deps); err != nil {
		t.Fatalf("showcase profile failed: %v", err)
	}
	if profileBody["handle"] != "alice-labs" || profileBody["display_name"] != "Alice Labs" {
		t.Fatalf("unexpected profile patch body: %#v", profileBody)
	}

	// 3. showcase project --publish
	out.Reset()
	if err := Execute(context.Background(), []string{
		"showcase", "project", "prj-1", "--publish", "--slug", "synth-studio", "--title", "Synth Studio",
		"--tagline", "Shader workbench", "--description-file", descFile, "--tags", "desktop,3d",
	}, deps); err != nil {
		t.Fatalf("showcase project failed: %v", err)
	}
	if projectBody["published"] != true || projectBody["slug"] != "synth-studio" {
		t.Fatalf("unexpected project upsert body: %#v", projectBody)
	}

	// 4. showcase media upload --cover
	out.Reset()
	if err := Execute(context.Background(), []string{
		"showcase", "media", "upload", "prj-1", imgFile, "--cover", "--title", "Hero", "--caption", "Main screen",
	}, deps); err != nil {
		t.Fatalf("showcase media upload failed: %v", err)
	}
	if mediaRegBody["kind"] != "image" || mediaRegBody["set_as_cover"] != true {
		t.Fatalf("unexpected media register body: %#v", mediaRegBody)
	}

	// 5. showcase release upload
	out.Reset()
	if err := Execute(context.Background(), []string{
		"showcase", "release", "upload", "prj-1", dmgFile,
		"--version", "1.2.0", "--platform", "macos", "--label", "Apple Silicon", "--notes", "Initial release",
	}, deps); err != nil {
		t.Fatalf("showcase release upload failed: %v", err)
	}
	if releaseRegBody["version"] != "1.2.0" || releaseRegBody["platform"] != "macos" || releaseRegBody["sha256"] == "" {
		t.Fatalf("unexpected release register body: %#v", releaseRegBody)
	}
	if len(uploadedKeys) != 2 {
		t.Fatalf("expected 2 presigned S3 PUT uploads, got %v", uploadedKeys)
	}
}
