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
