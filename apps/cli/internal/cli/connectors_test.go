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

func TestCLIWave29ConnectorsAndZeroLeakWorkerToolProxy(t *testing.T) {
	var createdBody map[string]any
	var updatedBody map[string]any
	var deletedName string
	var proxyAuthHeader string
	var proxyTargetHost string
	var proxyCustomHeader string
	var proxyBody []byte

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/connectors/templates":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"templates": []map[string]any{
					{
						"template":      "fal",
						"default_host":  "queue.fal.run",
						"allowed_hosts": []string{"fal.run", "queue.fal.run", "rest.alpha.fal.ai"},
						"auth_scheme":   "header",
						"header_name":   "Authorization",
						"header_prefix": "Key ",
						"description":   "fal.ai hosted inference",
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/connectors":
			_ = json.NewDecoder(r.Body).Decode(&createdBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"connector": map[string]any{
					"name":             createdBody["name"],
					"template":         createdBody["template"],
					"default_host":     "queue.fal.run",
					"allowed_hosts":    []string{"fal.run", "queue.fal.run"},
					"auth_scheme":      "header",
					"enabled":          true,
					"project_ids":      createdBody["project_ids"],
					"rate_limit_rpm":   60,
					"daily_call_limit": 1000,
					"calls_today":      0,
					"secret_hint":      "••••9999",
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/connectors":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"connectors": []map[string]any{
					{
						"name":             "fal",
						"template":         "fal",
						"default_host":     "queue.fal.run",
						"allowed_hosts":    []string{"fal.run", "queue.fal.run"},
						"auth_scheme":      "header",
						"enabled":          true,
						"project_ids":      []string{"prj-1"},
						"rate_limit_rpm":   60,
						"daily_call_limit": 1000,
						"calls_today":      4,
						"secret_hint":      "••••9999",
					},
				},
			})
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/connectors/fal":
			_ = json.NewDecoder(r.Body).Decode(&updatedBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"connector": map[string]any{
					"name":             "fal",
					"template":         "fal",
					"default_host":     "queue.fal.run",
					"allowed_hosts":    []string{"fal.run", "queue.fal.run"},
					"enabled":          false,
					"rate_limit_rpm":   30,
					"daily_call_limit": 500,
					"secret_hint":      "••••7777",
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/connectors/fal/audit":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"entries": []map[string]any{
					{
						"timestamp":  "2026-12-27T19:00:00Z",
						"worker_id":  "wrk-9",
						"project_id": "prj-1",
						"method":     "POST",
						"host":       "queue.fal.run",
						"path":       "/fal-ai/flux/schnell",
						"status":     200,
						"latency_ms": 212,
					},
				},
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/connectors/fal":
			deletedName = "fal"
			_ = json.NewEncoder(w).Encode(map[string]any{"deleted": true})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tools":
			proxyAuthHeader = r.Header.Get("Authorization")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tools": []map[string]any{
					{
						"name":             "fal",
						"template":         "fal",
						"description":      "Hosted inference",
						"default_host":     "queue.fal.run",
						"allowed_hosts":    []string{"fal.run", "queue.fal.run"},
						"rate_limit_rpm":   60,
						"daily_call_limit": 1000,
						"calls_today":      4,
						"proxy_base_url":   "/api/v1/tool-proxy/fal",
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tool-proxy/fal/fal-ai/flux/schnell":
			proxyAuthHeader = r.Header.Get("Authorization")
			proxyTargetHost = r.Header.Get("X-Exorig-Target-Host")
			proxyCustomHeader = r.Header.Get("X-Custom-Trace")
			proxyBody, _ = io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"request_id": "req-fal-123", "status": "IN_QUEUE"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// 1. Operator commands (WorkOS session)
	ownerSession := filepath.Join(t.TempDir(), "owner.json")
	if err := config.SaveSession(ownerSession, &config.Session{
		AccessToken: "tok-owner",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-w29",
		Email:       "owner@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}
	runOwner := func(stdin string, env map[string]string, args ...string) (string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			In:          strings.NewReader(stdin),
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: ownerSession,
			HTTPClient:  srv.Client(),
			Getenv: func(k string) string {
				if env != nil {
					return env[k]
				}
				return ""
			},
		})
		return out.String(), err
	}

	tplOut, err := runOwner("", nil, "connector", "templates")
	if err != nil || !strings.Contains(tplOut, "queue.fal.run") {
		t.Fatalf("connector templates failed: err=%v out=%s", err, tplOut)
	}

	rawSecret := "fal_live_secret_do_not_echo_9999"
	addOut, err := runOwner(rawSecret+"\n", nil, "connector", "add", "fal", "--template", "fal", "--secret-stdin", "--project", "prj-1", "--rpm", "60", "--daily-limit", "1000")
	if err != nil || createdBody["secret"] != rawSecret || !strings.Contains(addOut, "••••9999") {
		t.Fatalf("connector add failed: err=%v body=%+v out=%s", err, createdBody, addOut)
	}
	if strings.Contains(addOut, rawSecret) {
		t.Fatalf("raw secret leaked in stdout: %s", addOut)
	}

	listOut, err := runOwner("", nil, "connector", "list")
	if err != nil || !strings.Contains(listOut, "fal") || !strings.Contains(listOut, "••••9999") {
		t.Fatalf("connector list failed: err=%v out=%s", err, listOut)
	}

	rotatedSecret := "fal_rotated_secret_7777"
	updOut, err := runOwner("", map[string]string{"FAL_KEY": rotatedSecret}, "connector", "update", "fal", "--disable", "--rpm", "30", "--daily-limit", "500", "--rotate-secret-env", "FAL_KEY")
	if err != nil || updatedBody["secret"] != rotatedSecret || updatedBody["enabled"] != false || !strings.Contains(updOut, "••••7777") {
		t.Fatalf("connector update failed: err=%v body=%+v out=%s", err, updatedBody, updOut)
	}
	if strings.Contains(updOut, rotatedSecret) {
		t.Fatalf("rotated secret leaked in stdout: %s", updOut)
	}

	auditOut, err := runOwner("", nil, "connector", "audit", "fal", "--limit", "10")
	if err != nil || !strings.Contains(auditOut, "wrk-9") || !strings.Contains(auditOut, "/fal-ai/flux/schnell") {
		t.Fatalf("connector audit failed: err=%v out=%s", err, auditOut)
	}

	delOut, err := runOwner("", nil, "connector", "delete", "fal")
	if err != nil || deletedName != "fal" || !strings.Contains(delOut, "Deleted connector fal") {
		t.Fatalf("connector delete failed: err=%v out=%s", err, delOut)
	}

	// 2. Worker commands with ZERO session.json (EXORIG_BOARD_TOKEN + EXORIG_BOARD_API_URL auto-auth!)
	missingSession := filepath.Join(t.TempDir(), "no-session.json")
	runWorker := func(args ...string) (string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: missingSession,
			HTTPClient:  srv.Client(),
			Getenv: func(k string) string {
				switch k {
				case "EXORIG_BOARD_TOKEN":
					return "exb_worker_token_w29"
				case "EXORIG_BOARD_API_URL":
					return srv.URL
				default:
					return ""
				}
			},
		})
		return out.String(), err
	}

	toolsOut, err := runWorker("tool", "list")
	if err != nil || proxyAuthHeader != "Bearer exb_worker_token_w29" || !strings.Contains(toolsOut, "queue.fal.run") {
		t.Fatalf("tool list with worker auto-auth failed: err=%v auth=%q out=%s", err, proxyAuthHeader, toolsOut)
	}

	callOut, err := runWorker("tool", "call", "fal", "POST", "/fal-ai/flux/schnell", "--host", "queue.fal.run", "--header", "X-Custom-Trace: t-1", "--data", `{"prompt":"studio"}`, "--json")
	if err != nil || proxyTargetHost != "queue.fal.run" || proxyCustomHeader != "t-1" || !strings.Contains(string(proxyBody), "studio") || !strings.Contains(callOut, "req-fal-123") {
		t.Fatalf("tool call failed: err=%v host=%q hdr=%q body=%q out=%s", err, proxyTargetHost, proxyCustomHeader, string(proxyBody), callOut)
	}

	outFile := filepath.Join(t.TempDir(), "fal-resp.json")
	saveOut, err := runWorker("tool", "call", "fal", "POST", "/fal-ai/flux/schnell", "--data", `{"prompt":"file"}`, "--output", outFile, "--json")
	if err != nil || !strings.Contains(saveOut, "output_file") {
		t.Fatalf("tool call --output failed: err=%v out=%s", err, saveOut)
	}
	savedBytes, err := os.ReadFile(outFile)
	if err != nil || !strings.Contains(string(savedBytes), "req-fal-123") {
		t.Fatalf("expected response written to --output file, err=%v bytes=%q", err, string(savedBytes))
	}
}

func TestCLIWave291ToolGuideAsyncRunMediaDownloadZeroLeakAndCustomGuide(t *testing.T) {
	var cdnSawAuthHeader string
	cdnSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cdnSawAuthHeader = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write([]byte("PNG_FAKE_BYTES"))
	}))
	defer cdnSrv.Close()

	var uploadSawBytes []byte
	uploadSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		uploadSawBytes, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusOK)
	}))
	defer uploadSrv.Close()

	var createdGuide string
	var updatedGuide string
	pollCount := 0
	var statusHost string
	var responseHost string

	hubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/connectors":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			createdGuide, _ = body["usage_guide"].(string)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"connector": map[string]any{"name": "fal", "template": "fal", "default_host": "queue.fal.run", "enabled": true, "secret_hint": "••••1111", "usage_guide": createdGuide},
			})
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/connectors/fal":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			updatedGuide, _ = body["usage_guide"].(string)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"connector": map[string]any{"name": "fal", "template": "fal", "default_host": "queue.fal.run", "enabled": true, "secret_hint": "••••1111", "usage_guide": updatedGuide},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tools/fal/guide":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"name":          "fal",
				"template":      "fal",
				"default_host":  "queue.fal.run",
				"allowed_hosts": []string{"queue.fal.run", "fal.run", "api.fal.ai"},
				"usage_guide":   "Search models via --host api.fal.ai and run via exorig tool run fal",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tool-proxy/fal/fal-ai/flux/schnell":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"request_id":   "req-q-1",
				"status":       "IN_QUEUE",
				"status_url":   "https://queue.fal.run/fal-ai/flux/requests/req-q-1/status",
				"response_url": "https://queue.fal.run/fal-ai/flux/requests/req-q-1",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tool-proxy/fal/fal-ai/flux/requests/req-q-1/status":
			statusHost = r.Header.Get("X-Exorig-Target-Host")
			pollCount++
			w.Header().Set("Content-Type", "application/json")
			if pollCount == 1 {
				_ = json.NewEncoder(w).Encode(map[string]any{"status": "IN_PROGRESS"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "COMPLETED"})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tool-proxy/fal/fal-ai/flux/requests/req-q-1":
			responseHost = r.Header.Get("X-Exorig-Target-Host")
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"images": []map[string]any{
					{"url": cdnSrv.URL + "/render-01.png"},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-w291/artifacts/presign":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"upload_url":   uploadSrv.URL + "/put",
				"key":          "tenants/t/workers/wrk-w291/01-render-01.png",
				"filename":     "01-render-01.png",
				"content_type": "image/png",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer hubSrv.Close()

	// 1. Operator --guide-file & --guide
	ownerSession := filepath.Join(t.TempDir(), "owner.json")
	if err := config.SaveSession(ownerSession, &config.Session{
		AccessToken: "tok-owner-291",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-291",
		Email:       "owner@example.com",
		APIBaseURL:  hubSrv.URL,
	}); err != nil {
		t.Fatal(err)
	}
	guidePath := filepath.Join(t.TempDir(), "guide.md")
	if err := os.WriteFile(guidePath, []byte("Custom file guide"), 0o600); err != nil {
		t.Fatal(err)
	}
	var out, errOut bytes.Buffer
	if err := Execute(context.Background(), []string{"connector", "add", "fal", "--template", "fal", "--secret-stdin", "--guide-file", guidePath}, Dependencies{
		In:          strings.NewReader("fal_key_1111\n"),
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: ownerSession,
		HTTPClient:  hubSrv.Client(),
		Getenv:      func(string) string { return "" },
	}); err != nil || createdGuide != "Custom file guide" {
		t.Fatalf("connector add --guide-file failed: err=%v guide=%q", err, createdGuide)
	}
	out.Reset()
	if err := Execute(context.Background(), []string{"connector", "update", "fal", "--guide", "Updated inline guide"}, Dependencies{
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: ownerSession,
		HTTPClient:  hubSrv.Client(),
		Getenv:      func(string) string { return "" },
	}); err != nil || updatedGuide != "Updated inline guide" {
		t.Fatalf("connector update --guide failed: err=%v guide=%q", err, updatedGuide)
	}

	// 2. Worker auto-auth: exorig tool guide fal + exorig tool run fal ... --save-dir --upload-artifact
	missingSession := filepath.Join(t.TempDir(), "none.json")
	workerEnv := func(k string) string {
		switch k {
		case "EXORIG_BOARD_TOKEN":
			return "exb_worker_291"
		case "EXORIG_BOARD_API_URL":
			return hubSrv.URL
		case "EXORIG_WORKER_ID":
			return "wrk-w291"
		default:
			return ""
		}
	}
	out.Reset()
	if err := Execute(context.Background(), []string{"tool", "guide", "fal"}, Dependencies{
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: missingSession,
		HTTPClient:  hubSrv.Client(),
		Getenv:      workerEnv,
	}); err != nil || !strings.Contains(out.String(), "api.fal.ai") {
		t.Fatalf("tool guide failed: err=%v out=%s", err, out.String())
	}

	saveDir := filepath.Join(t.TempDir(), "fal-out")
	out.Reset()
	if err := Execute(context.Background(), []string{
		"tool", "run", "fal", "fal-ai/flux/schnell",
		"--data", `{"prompt":"studio"}`,
		"--poll-interval", "10ms",
		"--timeout", "10s",
		"--save-dir", saveDir,
		"--upload-artifact",
		"--json",
	}, Dependencies{
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: missingSession,
		HTTPClient:  hubSrv.Client(),
		Getenv:      workerEnv,
	}); err != nil {
		t.Fatalf("tool run failed: err=%v out=%s", err, out.String())
	}
	if pollCount != 2 || statusHost != "queue.fal.run" || responseHost != "queue.fal.run" {
		t.Fatalf("expected 2 proxy polls on queue.fal.run, got polls=%d statusHost=%q respHost=%q", pollCount, statusHost, responseHost)
	}
	if cdnSawAuthHeader != "" {
		t.Fatalf("SECURITY VIOLATION: CDN download must NEVER receive Authorization header, got %q", cdnSawAuthHeader)
	}
	savedFile := filepath.Join(saveDir, "01-render-01.png")
	b, err := os.ReadFile(savedFile)
	if err != nil || string(b) != "PNG_FAKE_BYTES" {
		t.Fatalf("expected downloaded media at %s, err=%v bytes=%q", savedFile, err, string(b))
	}
	if string(uploadSawBytes) != "PNG_FAKE_BYTES" {
		t.Fatalf("expected --upload-artifact to upload saved bytes, got %q", string(uploadSawBytes))
	}
}
