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
	"github.com/exorig/l2-vcs-gateway/internal/repometa"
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

func seedBareRepoForHTTP(t *testing.T, name, filename, content string) string {
	t.Helper()
	root := t.TempDir()
	bareDir := filepath.Join(root, name+".git")
	if err := os.MkdirAll(bareDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("git", "init", "--bare", "--initial-branch=main", bareDir).CombinedOutput(); err != nil {
		t.Fatalf("git init --bare: %v %s", err, string(out))
	}
	seedDir := filepath.Join(root, "seed")
	if out, err := exec.Command("git", "clone", bareDir, seedDir).CombinedOutput(); err != nil {
		t.Fatalf("git clone: %v %s", err, string(out))
	}
	if err := os.WriteFile(filepath.Join(seedDir, filename), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"-C", seedDir, "add", "--all"},
		{"-C", seedDir, "-c", "user.name=Test", "-c", "user.email=test@exorig.internal", "commit", "-m", "init"},
		{"-C", seedDir, "push", "origin", "HEAD:refs/heads/main"},
	} {
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, string(out))
		}
	}
	return bareDir
}

func TestHTTPProjectMultiRepoBridgeEndpoints(t *testing.T) {
	vcs := driver.NewMemoryDriver()
	cpMgr := checkpoint.NewManager(checkpoint.NewMemoryStore())
	srv := New(Config{
		Driver:      vcs,
		Checkpoints: cpMgr,
		Bridge:      gitbridge.NewBridge(vcs, cpMgr, "s3://exorig-artifacts"),
		Auth:        AuthConfig{AllowTenantHeader: true},
	})

	repoA := seedBareRepoForHTTP(t, "web", "app.txt", "web-v1\n")
	repoB := seedBareRepoForHTTP(t, "api", "srv.txt", "api-v1\n")
	headers := map[string]string{"X-Tenant-Id": "tenant-proj"}

	mounts := []gitbridge.ProjectRepoMount{
		{RepoID: "r-web", Alias: "web", GitURL: repoA, DefaultBranch: "main", MountPath: "web", LargeFilePolicy: gitbridge.PolicyInline},
		{RepoID: "r-api", Alias: "api", GitURL: repoB, DefaultBranch: "main", MountPath: "api", LargeFilePolicy: gitbridge.PolicyManifestPointer},
	}

	// Reject overlapping mounts with 400 Bad Request.
	badRec := doReq(t, srv, http.MethodPost, "/v1/projects/proj-1/bridge/import", headers, map[string]any{
		"branch": "main",
		"repos": []gitbridge.ProjectRepoMount{
			{RepoID: "r1", Alias: "a", GitURL: repoA, MountPath: "app"},
			{RepoID: "r2", Alias: "b", GitURL: repoB, MountPath: "app/sub"},
		},
	})
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for overlapping mounts, got %d: %s", badRec.Code, badRec.Body.String())
	}

	// 1. Unified project import via HTTP.
	impRec := doReq(t, srv, http.MethodPost, "/v1/projects/proj-1/bridge/import", headers, map[string]any{
		"branch": "main",
		"repos":  mounts,
	})
	if impRec.Code != http.StatusOK {
		t.Fatalf("project bridge import failed: %d %s", impRec.Code, impRec.Body.String())
	}

	// 2. Commit change ONLY to `web/app.txt` and create checkpoint.
	comRec := doReq(t, srv, http.MethodPost, "/v1/repos/proj-1/commits", headers, map[string]any{
		"branch":    "main",
		"worker_id": "w1",
		"task_id":   "t1",
		"message":   "update web only",
		"files":     map[string]string{"web/app.txt": "web-v2\n"},
	})
	if comRec.Code != http.StatusCreated {
		t.Fatalf("commit failed: %d %s", comRec.Code, comRec.Body.String())
	}
	var comRes driver.CommitResult
	_ = json.Unmarshal(comRec.Body.Bytes(), &comRes)

	cpRec := doReq(t, srv, http.MethodPost, "/v1/checkpoints", headers, map[string]any{
		"id":          "http-cp-1",
		"repo_id":     "proj-1",
		"branch":      "main",
		"revision":    comRes.Revision,
		"task_id":     "t1",
		"agent_id":    "w1",
		"intent":      "Update web module",
		"summary":     "Updated web/app.txt",
		"test_status": "passed",
	})
	if cpRec.Code != http.StatusCreated {
		t.Fatalf("checkpoint create failed: %d %s", cpRec.Code, cpRec.Body.String())
	}

	// 3. Export project checkpoint via HTTP -> `web` exported, `api` skipped!
	expRec := doReq(t, srv, http.MethodPost, "/v1/projects/proj-1/bridge/export", headers, map[string]any{
		"checkpoint_id": "http-cp-1",
		"repos":         mounts,
	})
	if expRec.Code != http.StatusOK {
		t.Fatalf("project bridge export failed: %d %s", expRec.Code, expRec.Body.String())
	}
	var expRes gitbridge.ExportProjectCheckpointResult
	if err := json.Unmarshal(expRec.Body.Bytes(), &expRes); err != nil {
		t.Fatal(err)
	}
	if len(expRes.Exports) != 2 || expRes.Exports[0].Skipped || expRes.Exports[0].Branch != "exorig/cp-http-cp-1" || !expRes.Exports[1].Skipped {
		t.Fatalf("unexpected project export response: %+v", expRes)
	}

	// 4. Verify X-Git-Auth-Token header is accepted on bridge endpoints and NEVER echoed in responses.
	secretTok := "ghs_http_header_transient_secret_42"
	headersWithGitTok := map[string]string{
		"X-Tenant-Id":      "tenant-proj",
		"X-Git-Auth-Token": secretTok,
	}
	impWithTokRec := doReq(t, srv, http.MethodPost, "/v1/projects/proj-1/bridge/import", headersWithGitTok, map[string]any{
		"branch": "main",
		"repos":  mounts,
	})
	if impWithTokRec.Code != http.StatusOK {
		t.Fatalf("project bridge import with X-Git-Auth-Token failed: %d %s", impWithTokRec.Code, impWithTokRec.Body.String())
	}
	if bytes.Contains(impWithTokRec.Body.Bytes(), []byte(secretTok)) {
		t.Fatalf("SECURITY VIOLATION: response echoed X-Git-Auth-Token")
	}
}

func TestHealthzStoreReportingAndDurableRepoMetaAcrossRestart(t *testing.T) {
	sharedRepoMeta := repometa.NewMemoryStore()
	sharedCPStore := checkpoint.NewMemoryStore()

	// Server instance #1 (before Hub restart).
	vcs1 := driver.NewMemoryDriver()
	cpMgr1 := checkpoint.NewManager(sharedCPStore)
	srv1 := New(Config{
		Driver:              vcs1,
		Checkpoints:         cpMgr1,
		Bridge:              gitbridge.NewBridge(vcs1, cpMgr1, "s3://exorig-artifacts"),
		RepoMeta:            sharedRepoMeta,
		DriverName:          "memory",
		LeaseStoreName:      "dynamodb",
		CheckpointStoreName: "dynamodb",
		RepoMetaStoreName:   "s3",
		Auth:                AuthConfig{AllowTenantHeader: true},
	})

	// 1. /healthz reports durable store modes cleanly.
	hRec := doReq(t, srv1, http.MethodGet, "/healthz", nil, nil)
	if hRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on /healthz, got %d", hRec.Code)
	}
	var health map[string]any
	if err := json.Unmarshal(hRec.Body.Bytes(), &health); err != nil {
		t.Fatal(err)
	}
	if health["lease_store"] != "dynamodb" || health["checkpoint_store"] != "dynamodb" || health["repo_meta_store"] != "s3" {
		t.Fatalf("unexpected /healthz store fields: %+v", health)
	}

	// 2. Register repo, commit, create checkpoint, and export to bare repo.
	headers := map[string]string{"X-Tenant-Id": "tenant-durable"}
	rec := doReq(t, srv1, http.MethodPost, "/v1/repos", headers, map[string]any{
		"repo_id":        "ws-durable",
		"default_branch": "main",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("InitRepo failed: %d %s", rec.Code, rec.Body.String())
	}

	rec = doReq(t, srv1, http.MethodPost, "/v1/repos/ws-durable/commits", headers, map[string]any{
		"branch":    "main",
		"worker_id": "w1",
		"task_id":   "t1",
		"message":   "commit v1",
		"files":     map[string]string{"README.md": "hello durable\n"},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("Commit failed: %d %s", rec.Code, rec.Body.String())
	}
	var cRes driver.CommitResult
	_ = json.Unmarshal(rec.Body.Bytes(), &cRes)

	rec = doReq(t, srv1, http.MethodPost, "/v1/checkpoints", headers, map[string]any{
		"id":          "cp-durable-1",
		"repo_id":     "ws-durable",
		"branch":      "main",
		"revision":    cRes.Revision,
		"task_id":     "t1",
		"agent_id":    "w1",
		"intent":      "Durable checkpoint",
		"summary":     "Persists across Hub restart",
		"test_status": "passed",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("CreateCheckpoint failed: %d %s", rec.Code, rec.Body.String())
	}

	bareDir := filepath.Join(t.TempDir(), "durable-out.git")
	if err := os.MkdirAll(bareDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("git", "init", "--bare", "--initial-branch=main", bareDir).CombinedOutput(); err != nil {
		t.Fatalf("git init --bare: %v %s", err, string(out))
	}
	rec = doReq(t, srv1, http.MethodPost, "/v1/bridge/export", headers, map[string]any{
		"checkpoint_id":     "cp-durable-1",
		"target_git_url":    bareDir,
		"base_branch":       "main",
		"large_file_policy": "inline",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("Bridge export failed: %d %s", rec.Code, rec.Body.String())
	}

	// 3. Simulate Hub container restart: brand-new Server with fresh empty MemoryDriver,
	//    backed by the durable CheckpointStore and RepoMetaStore!
	vcs2 := driver.NewMemoryDriver()
	cpMgr2 := checkpoint.NewManager(sharedCPStore)
	srv2 := New(Config{
		Driver:              vcs2,
		Checkpoints:         cpMgr2,
		Bridge:              gitbridge.NewBridge(vcs2, cpMgr2, "s3://exorig-artifacts"),
		RepoMeta:            sharedRepoMeta,
		DriverName:          "memory",
		LeaseStoreName:      "dynamodb",
		CheckpointStoreName: "dynamodb",
		RepoMetaStoreName:   "s3",
		Auth:                AuthConfig{AllowTenantHeader: true},
	})

	// Checkpoints survive restart.
	cpListRec := doReq(t, srv2, http.MethodGet, "/v1/checkpoints", headers, nil)
	if cpListRec.Code != http.StatusOK || !bytes.Contains(cpListRec.Body.Bytes(), []byte("cp-durable-1")) {
		t.Fatalf("expected checkpoint to survive restart, got %d %s", cpListRec.Code, cpListRec.Body.String())
	}

	// Repo manifest and export history survive restart.
	reposRec := doReq(t, srv2, http.MethodGet, "/v1/repos", headers, nil)
	if reposRec.Code != http.StatusOK || !bytes.Contains(reposRec.Body.Bytes(), []byte("ws-durable")) {
		t.Fatalf("expected repo manifest to survive restart, got %d %s", reposRec.Code, reposRec.Body.String())
	}
	repoRec := doReq(t, srv2, http.MethodGet, "/v1/repos/ws-durable", headers, nil)
	if repoRec.Code != http.StatusOK || !bytes.Contains(repoRec.Body.Bytes(), []byte("exorig/cp-cp-durable-1")) {
		t.Fatalf("expected export metadata to survive restart, got %d %s", repoRec.Code, repoRec.Body.String())
	}
}
