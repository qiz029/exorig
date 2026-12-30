package main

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
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/exorig/l3-worker-sidecar/internal/spot"
)

func TestNotifyHubSpotInterruptionRequestAndRetryOn503(t *testing.T) {
	type capturedReq struct {
		Method      string
		EscapedPath string
		AuthHeader  string
		ContentType string
		Payload     map[string]any
	}

	var mu sync.Mutex
	var captured []capturedReq
	var attempts atomic.Int32

	hubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := attempts.Add(1)
		raw, _ := io.ReadAll(r.Body)
		var payload map[string]any
		_ = json.Unmarshal(raw, &payload)

		mu.Lock()
		captured = append(captured, capturedReq{
			Method:      r.Method,
			EscapedPath: r.URL.EscapedPath(),
			AuthHeader:  r.Header.Get("Authorization"),
			ContentType: r.Header.Get("Content-Type"),
			Payload:     payload,
		})
		mu.Unlock()

		if n == 1 {
			http.Error(w, "temporary overload", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"saved"}`))
	}))
	defer hubSrv.Close()

	notice := spot.InterruptionNotice{
		Action: "terminate",
		Time:   "2026-12-30T20:00:00Z",
	}

	err := notifyHubSpotInterruption(
		context.Background(),
		hubSrv.URL+"/",
		"wrk/spot-42",
		"exb_spot_token_secret",
		notice,
		hubSrv.Client(),
	)
	if err != nil {
		t.Fatalf("notifyHubSpotInterruption failed: %v", err)
	}

	if got := attempts.Load(); got != 2 {
		t.Fatalf("expected exactly 2 attempts (503 then 200), got %d", got)
	}

	mu.Lock()
	defer mu.Unlock()
	for i, req := range captured {
		if req.Method != http.MethodPost {
			t.Fatalf("attempt %d: expected POST, got %s", i+1, req.Method)
		}
		wantPath := "/api/v1/workers/wrk%2Fspot-42/spot-interruption"
		if req.EscapedPath != wantPath {
			t.Fatalf("attempt %d: expected path %q, got %q", i+1, wantPath, req.EscapedPath)
		}
		if req.AuthHeader != "Bearer exb_spot_token_secret" {
			t.Fatalf("attempt %d: unexpected Authorization header %q", i+1, req.AuthHeader)
		}
		if req.ContentType != "application/json" {
			t.Fatalf("attempt %d: unexpected Content-Type %q", i+1, req.ContentType)
		}
		if req.Payload["action"] != "terminate" || req.Payload["notice_time"] != "2026-12-30T20:00:00Z" {
			t.Fatalf("attempt %d: unexpected JSON body %+v", i+1, req.Payload)
		}
	}
}

func TestNotifyHubSpotInterruptionNoRetryOn4xx(t *testing.T) {
	var attempts atomic.Int32
	hubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts.Add(1)
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	}))
	defer hubSrv.Close()

	err := notifyHubSpotInterruption(
		context.Background(),
		hubSrv.URL,
		"wrk-401",
		"bad-token",
		spot.InterruptionNotice{Action: "terminate", Time: "2026-12-30T20:00:00Z"},
		hubSrv.Client(),
	)
	if err == nil {
		t.Fatal("expected error on HTTP 401")
	}
	if got := attempts.Load(); got != 1 {
		t.Fatalf("expected 1 attempt on 4xx (no retry), got %d", got)
	}
}

func TestSpotInterruptionConcurrentSnapshotUploadNoDeadlock(t *testing.T) {
	tmp := t.TempDir()
	wsDir := filepath.Join(tmp, "workspace")
	stateDir := filepath.Join(tmp, "state")
	homeDir := filepath.Join(tmp, "home")
	for _, d := range []string{wsDir, stateDir, homeDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(stateDir, "session-state.json"), []byte(`{"step":12,"status":"active"}`), 0o644); err != nil {
		t.Fatal(err)
	}

	// Mock presigned S3 upload target.
	var uploadedMu sync.Mutex
	var uploadedBytes []byte
	presignedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		data, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		uploadedMu.Lock()
		uploadedBytes = append([]byte(nil), data...)
		uploadedMu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer presignedSrv.Close()

	sidecarToken := "sidecar-spot-concurrent-token"
	sidecar, err := newSidecarServer(serveConfig{
		Profile:      "claude-code",
		WorkspaceDir: wsDir,
		StateDir:     stateDir,
		AuthToken:    sidecarToken,
	}, homeDir, presignedSrv.Client())
	if err != nil {
		t.Fatalf("newSidecarServer: %v", err)
	}
	defer sidecar.Cleanup()

	sidecarHTTP := httptest.NewServer(sidecar)
	defer sidecarHTTP.Close()

	// Mock Hub that synchronously calls back into the live sidecarServer's POST /snapshot/upload
	// BEFORE replying 200 to POST /api/v1/workers/:id/spot-interruption.
	var snapshotCallbackDone atomic.Bool
	hubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/workers/wrk-spot-live/spot-interruption" {
			http.Error(w, "unexpected route: "+r.Method+" "+r.URL.Path, http.StatusNotFound)
			return
		}
		if r.Header.Get("Authorization") != "Bearer exb_live_board_token" {
			http.Error(w, "bad board token", http.StatusUnauthorized)
			return
		}

		// Concurrently call back into the live sidecar's POST /snapshot/upload.
		snapBody, _ := json.Marshal(map[string]string{
			"upload_url": presignedSrv.URL + "/emergency-spot-snap.tar.zst",
		})
		cbReq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, sidecarHTTP.URL+"/snapshot/upload", bytes.NewReader(snapBody))
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		cbReq.Header.Set("Authorization", "Bearer "+sidecarToken)
		cbReq.Header.Set("Content-Type", "application/json")

		cbResp, err := sidecarHTTP.Client().Do(cbReq)
		if err != nil {
			http.Error(w, "callback to sidecar /snapshot/upload failed: "+err.Error(), http.StatusBadGateway)
			return
		}
		cbRaw, _ := io.ReadAll(cbResp.Body)
		_ = cbResp.Body.Close()
		if cbResp.StatusCode != http.StatusOK {
			http.Error(w, "sidecar /snapshot/upload returned non-200: "+string(cbRaw), http.StatusBadGateway)
			return
		}

		var snapRes struct {
			Status string `json:"status"`
			Bytes  int64  `json:"bytes"`
		}
		if err := json.Unmarshal(cbRaw, &snapRes); err != nil || snapRes.Status != "uploaded" || snapRes.Bytes <= 0 {
			http.Error(w, "unexpected snapshot upload response: "+string(cbRaw), http.StatusBadGateway)
			return
		}
		snapshotCallbackDone.Store(true)

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"acknowledged","snapshot_bytes":` + jsonNumber(snapRes.Bytes) + `}`))
	}))
	defer hubSrv.Close()

	// Inject EXORIG_HUB_URL, EXORIG_BOARD_TOKEN, EXORIG_WORKER_ID via POST /credentials board_env.
	credPayload, _ := json.Marshal(map[string]any{
		"board_env": map[string]string{
			"EXORIG_HUB_URL":     hubSrv.URL,
			"EXORIG_BOARD_TOKEN": "exb_live_board_token",
			"EXORIG_WORKER_ID":   "wrk-spot-live",
		},
	})
	credReq, err := http.NewRequest(http.MethodPost, sidecarHTTP.URL+"/credentials", bytes.NewReader(credPayload))
	if err != nil {
		t.Fatal(err)
	}
	credReq.Header.Set("Authorization", "Bearer "+sidecarToken)
	credReq.Header.Set("Content-Type", "application/json")
	credResp, err := sidecarHTTP.Client().Do(credReq)
	if err != nil {
		t.Fatalf("POST /credentials failed: %v", err)
	}
	credRaw, _ := io.ReadAll(credResp.Body)
	_ = credResp.Body.Close()
	if credResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /credentials status %d: %s", credResp.StatusCode, string(credRaw))
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// Invoke handleSpotInterruption which resolves Hub env from credState and notifies Hub.
	notice := spot.InterruptionNotice{Action: "terminate", Time: "2026-12-30T20:05:00Z"}
	handleSpotInterruption(ctx, sidecar, sidecar.cfg, notice, hubSrv.Client())

	if !snapshotCallbackDone.Load() {
		t.Fatal("expected Hub callback to live sidecar /snapshot/upload to complete before 200")
	}

	uploadedMu.Lock()
	defer uploadedMu.Unlock()
	if len(uploadedBytes) == 0 {
		t.Fatal("expected non-empty snapshot archive uploaded to presigned URL during Spot webhook")
	}
}

func TestHandleSpotInterruptionFallbackToLocalEmergencySnapshot(t *testing.T) {
	t.Setenv("EXORIG_HUB_URL", "")
	t.Setenv("EXORIG_BOARD_API_URL", "")
	t.Setenv("EXORIG_BOARD_TOKEN", "")
	t.Setenv("EXORIG_WORKER_ID", "")

	newTestFixtures := func(t *testing.T) (*sidecarServer, serveConfig, string) {
		t.Helper()
		tmp := t.TempDir()
		wsDir := filepath.Join(tmp, "workspace")
		stateDir := filepath.Join(tmp, "state")
		localSnapDir := filepath.Join(tmp, "local-snaps")
		homeDir := filepath.Join(tmp, "home")
		for _, d := range []string{wsDir, stateDir, localSnapDir, homeDir} {
			if err := os.MkdirAll(d, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(stateDir, "agent.json"), []byte(`{"ok":true}`), 0o644); err != nil {
			t.Fatal(err)
		}
		cfg := serveConfig{
			Profile:          "claude-code",
			WorkspaceDir:     wsDir,
			StateDir:         stateDir,
			TenantID:         "tnt-spot",
			WorkerID:         "wrk-fallback",
			SnapshotBucket:   "exorig-state",
			SnapshotLocalDir: localSnapDir,
		}
		sidecar, err := newSidecarServer(cfg, homeDir, http.DefaultClient)
		if err != nil {
			t.Fatalf("newSidecarServer: %v", err)
		}
		t.Cleanup(sidecar.Cleanup)
		return sidecar, cfg, localSnapDir
	}

	hasLocalSnapshot := func(root string) bool {
		found := false
		_ = filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
			if err == nil && !d.IsDir() && strings.HasSuffix(path, "state.tar.zst") {
				found = true
			}
			return nil
		})
		return found
	}

	t.Run("skips local snapshot when Hub acknowledges", func(t *testing.T) {
		sidecar, cfg, localSnapDir := newTestFixtures(t)
		var called atomic.Bool
		hubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			called.Store(true)
			w.WriteHeader(http.StatusOK)
		}))
		defer hubSrv.Close()

		sidecar.credState.SetBoardEnv(map[string]string{
			"EXORIG_HUB_URL":     hubSrv.URL,
			"EXORIG_BOARD_TOKEN": "exb_ok",
			"EXORIG_WORKER_ID":   "wrk-hub-ack",
		})

		handleSpotInterruption(context.Background(), sidecar, cfg, spot.InterruptionNotice{Action: "terminate", Time: "2026-12-30T20:10:00Z"}, hubSrv.Client())
		if !called.Load() {
			t.Fatal("expected Hub webhook to be called")
		}
		if hasLocalSnapshot(localSnapDir) {
			t.Fatal("expected local emergency snapshot to be skipped when Hub acknowledged")
		}
	})

	t.Run("falls back to local snapshot when Hub env unavailable", func(t *testing.T) {
		sidecar, cfg, localSnapDir := newTestFixtures(t)
		handleSpotInterruption(context.Background(), sidecar, cfg, spot.InterruptionNotice{Action: "terminate", Time: "2026-12-30T20:10:00Z"}, http.DefaultClient)
		if !hasLocalSnapshot(localSnapDir) {
			t.Fatal("expected local emergency snapshot fallback when Hub env vars are absent")
		}
	})

	t.Run("falls back to local snapshot when Hub returns error", func(t *testing.T) {
		sidecar, cfg, localSnapDir := newTestFixtures(t)
		hubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Error(w, "forbidden", http.StatusForbidden)
		}))
		defer hubSrv.Close()

		sidecar.credState.SetBoardEnv(map[string]string{
			"EXORIG_HUB_URL":     hubSrv.URL,
			"EXORIG_BOARD_TOKEN": "exb_bad",
			"EXORIG_WORKER_ID":   "wrk-hub-err",
		})

		handleSpotInterruption(context.Background(), sidecar, cfg, spot.InterruptionNotice{Action: "terminate", Time: "2026-12-30T20:10:00Z"}, hubSrv.Client())
		if !hasLocalSnapshot(localSnapDir) {
			t.Fatal("expected local emergency snapshot fallback when Hub webhook returns an error")
		}
	})
}

func jsonNumber(n int64) string {
	b, _ := json.Marshal(n)
	return string(b)
}
