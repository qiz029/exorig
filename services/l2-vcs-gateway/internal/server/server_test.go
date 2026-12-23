package server

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/exorig/l2-vcs-gateway/internal/checkpoint"
	"github.com/exorig/l2-vcs-gateway/internal/driver"
	"github.com/exorig/l2-vcs-gateway/internal/gitbridge"
	"github.com/exorig/l2-vcs-gateway/internal/lease"
)

func makeTestJWT(secret []byte, claims map[string]any) string {
	header, _ := json.Marshal(map[string]string{"alg": "HS256", "typ": "JWT"})
	payload, _ := json.Marshal(claims)
	hEnc := base64.RawURLEncoding.EncodeToString(header)
	pEnc := base64.RawURLEncoding.EncodeToString(payload)
	input := hEnc + "." + pEnc
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(input))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return input + "." + sig
}

func doReq(t *testing.T, h http.Handler, method, path string, headers map[string]string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatal(err)
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestHTTPServerAuthLeasesHardGuardCheckpointsAndMCP(t *testing.T) {
	secret := []byte("test-hs256-secret-key")
	vcs := driver.NewMemoryDriver()
	leaseMgr := lease.NewManager(lease.NewMemoryStore(), vcs, lease.WithProtectedPrefixes("assets"))
	cpMgr := checkpoint.NewManager(checkpoint.NewMemoryStore())
	bridge := gitbridge.NewBridge(vcs, cpMgr, "s3://exorig-artifacts")

	srv := New(Config{
		Driver:      vcs,
		Leases:      leaseMgr,
		Checkpoints: cpMgr,
		Bridge:      bridge,
		DriverName:  "memory",
		Auth: AuthConfig{
			AllowTenantHeader: true,
			TokenVerifier:     HMACJWTVerifier{Secret: secret},
		},
	})

	// 1. /healthz works without auth.
	rec := doReq(t, srv, http.MethodGet, "/healthz", nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on /healthz, got %d: %s", rec.Code, rec.Body.String())
	}

	// 2. Protected route without auth returns 401.
	rec = doReq(t, srv, http.MethodGet, "/v1/leases", nil, nil)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without auth, got %d", rec.Code)
	}

	// 3. Bearer JWT auth extracts tenant_id cleanly.
	jwtTok := makeTestJWT(secret, map[string]any{
		"sub":       "user-123",
		"tenant_id": "tenant-jwt",
		"exp":       time.Now().Add(time.Hour).Unix(),
	})
	jwtHeaders := map[string]string{"Authorization": "Bearer " + jwtTok}

	rec = doReq(t, srv, http.MethodPost, "/v1/repos", jwtHeaders, map[string]any{
		"repo_id":        "ws-core",
		"default_branch": "main",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("InitRepo via JWT failed: %d %s", rec.Code, rec.Body.String())
	}

	// 4. Cross-tenant spoofing in body is rejected with 403.
	rec = doReq(t, srv, http.MethodPost, "/v1/leases/acquire", jwtHeaders, map[string]any{
		"tenant_id": "other-tenant",
		"repo_id":   "ws-core",
		"branch":    "main",
		"path":      "assets/scene.bin",
		"worker_id": "w1",
		"task_id":   "t1",
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on tenant spoofing, got %d", rec.Code)
	}

	// 5. Acquire lease + verify 409 structured LeaseConflict JSON on second worker.
	rec = doReq(t, srv, http.MethodPost, "/v1/leases/acquire", jwtHeaders, map[string]any{
		"repo_id":     "ws-core",
		"branch":      "main",
		"path":        "assets/scene.bin",
		"worker_id":   "worker-1",
		"task_id":     "task-1",
		"ttl_seconds": 120,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("Lease acquire failed: %d %s", rec.Code, rec.Body.String())
	}

	rec = doReq(t, srv, http.MethodPost, "/v1/leases/acquire", jwtHeaders, map[string]any{
		"repo_id":     "ws-core",
		"branch":      "main",
		"path":        "assets/scene.bin",
		"worker_id":   "worker-2",
		"task_id":     "task-2",
		"ttl_seconds": 120,
	})
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict, got %d %s", rec.Code, rec.Body.String())
	}
	var conflictBody struct {
		Conflict lease.LeaseConflict `json:"conflict"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &conflictBody); err != nil {
		t.Fatalf("unmarshal conflict body: %v", err)
	}
	if conflictBody.Conflict.HolderWorkerID != "worker-1" || conflictBody.Conflict.HolderTaskID != "task-1" || conflictBody.Conflict.Path != "assets/scene.bin" {
		t.Fatalf("unexpected conflict JSON payload: %+v", conflictBody.Conflict)
	}

	// 6. Hard lock enforcement on commit endpoint: worker-2 blocked with 409, worker-1 succeeds with 201!
	rec = doReq(t, srv, http.MethodPost, "/v1/repos/ws-core/commits", jwtHeaders, map[string]any{
		"branch":    "main",
		"worker_id": "worker-2",
		"task_id":   "task-2",
		"message":   "unauthorized overwrite",
		"files":     map[string]string{"assets/scene.bin": "bad"},
	})
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 on locked commit by worker-2, got %d %s", rec.Code, rec.Body.String())
	}

	rec = doReq(t, srv, http.MethodPost, "/v1/repos/ws-core/commits", jwtHeaders, map[string]any{
		"branch":    "main",
		"worker_id": "worker-1",
		"task_id":   "task-1",
		"message":   "valid leased commit",
		"files":     map[string]string{"assets/scene.bin": "binary-v2"},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 for worker-1 commit, got %d %s", rec.Code, rec.Body.String())
	}
	var commitRes driver.CommitResult
	_ = json.Unmarshal(rec.Body.Bytes(), &commitRes)

	// 7. Create SemanticCheckpoint via HTTP API.
	rec = doReq(t, srv, http.MethodPost, "/v1/checkpoints", jwtHeaders, map[string]any{
		"repo_id":      "ws-core",
		"branch":       "main",
		"revision":     commitRes.Revision,
		"task_id":      "task-1",
		"agent_id":     "worker-1",
		"intent":       "Update binary asset v2",
		"summary":      "Committed verified binary asset v2",
		"test_status":  "passed",
		"preview_urls": []string{"https://artifacts.exorig.internal/tenant-jwt/preview.png"},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("CreateCheckpoint failed: %d %s", rec.Code, rec.Body.String())
	}
	var cp checkpoint.SemanticCheckpoint
	_ = json.Unmarshal(rec.Body.Bytes(), &cp)

	// 8. MCP JSON-RPC tools/list and tools/call (checkpoint_list & bridge_export over bare git repo).
	headerAuth := map[string]string{"X-Tenant-Id": "tenant-jwt"}
	rec = doReq(t, srv, http.MethodPost, "/mcp", headerAuth, map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/list",
	})
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte("lease_acquire")) {
		t.Fatalf("MCP tools/list failed: %d %s", rec.Code, rec.Body.String())
	}

	// Real bare git repo export via HTTP /v1/bridge/export.
	bareDir := filepath.Join(t.TempDir(), "out.git")
	if err := os.MkdirAll(bareDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("git", "init", "--bare", "--initial-branch=main", bareDir).CombinedOutput(); err != nil {
		t.Fatalf("git init --bare failed: %v %s", err, string(out))
	}

	rec = doReq(t, srv, http.MethodPost, "/v1/bridge/export", headerAuth, map[string]any{
		"checkpoint_id":     cp.ID,
		"target_git_url":    bareDir,
		"base_branch":       "main",
		"large_file_policy": "manifest-pointer",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("HTTP bridge export failed: %d %s", rec.Code, rec.Body.String())
	}
	var expRes gitbridge.ExportResult
	_ = json.Unmarshal(rec.Body.Bytes(), &expRes)
	if expRes.PushBranch != "exorig/cp-"+cp.ID {
		t.Fatalf("unexpected export branch: %q", expRes.PushBranch)
	}
}
