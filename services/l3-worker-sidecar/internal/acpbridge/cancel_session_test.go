package acpbridge

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestCancelSessionInterruptsSubprocessAndPreservesNativeSessionID(t *testing.T) {
	tmp := t.TempDir()
	fakeScript := filepath.Join(tmp, "fake-claude-slow.sh")
	scriptBody := "#!/bin/sh\necho '{\"type\":\"system\",\"session_id\":\"claude-native-keep-77\"}'\nsleep 30\n"
	if err := os.WriteFile(fakeScript, []byte(scriptBody), 0o755); err != nil {
		t.Fatalf("write fake script: %v", err)
	}
	t.Setenv("EXORIG_CLAUDE_CMD", fakeScript)

	bridge, err := New(Config{
		Profile:  "claude-code",
		WorkDir:  tmp,
		StateDir: filepath.Join(tmp, "state"),
	})
	if err != nil {
		t.Fatalf("new bridge: %v", err)
	}
	defer bridge.Close()

	srv := httptest.NewServer(bridge)
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	ws, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer ws.Close()

	_ = ws.WriteJSON(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "session/new", "params": map[string]any{"cwd": tmp}})
	var newResp struct {
		Result struct {
			SessionID string `json:"sessionId"`
		} `json:"result"`
	}
	if err := ws.ReadJSON(&newResp); err != nil {
		t.Fatalf("read session/new: %v", err)
	}
	sessionID := newResp.Result.SessionID

	_ = ws.WriteJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "session/prompt",
		"params": map[string]any{
			"sessionId": sessionID,
			"prompt":    []map[string]any{{"type": "text", "text": "long running task"}},
		},
	})

	// Wait for native session ID to be captured while subprocess is running
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		snap, ok := bridge.GetSessionSnapshot(sessionID)
		if ok && snap.Running && snap.NativeSessionID == "claude-native-keep-77" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	cancelRes, ok := bridge.CancelSession(sessionID)
	if !ok {
		t.Fatalf("CancelSession returned ok=false")
	}
	if !cancelRes.Cancelled {
		t.Fatalf("expected Cancelled=true, got %+v", cancelRes)
	}
	if cancelRes.NativeSessionID != "claude-native-keep-77" {
		t.Fatalf("expected preserved native session ID, got %q", cancelRes.NativeSessionID)
	}
	if cancelRes.StopReason != "cancelled" {
		t.Fatalf("expected stop_reason=cancelled, got %q", cancelRes.StopReason)
	}

	// Wait for subprocess to finish cleanly and verify stopReason=cancelled + nativeSessionID preserved
	deadline = time.Now().Add(4 * time.Second)
	var finalSnap SessionSnapshot
	for time.Now().Before(deadline) {
		finalSnap, _ = bridge.GetSessionSnapshot(sessionID)
		if !finalSnap.Running {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if finalSnap.Running {
		t.Fatalf("expected session to stop running after cancel")
	}
	if finalSnap.NativeSessionID != "claude-native-keep-77" {
		t.Fatalf("expected native session ID preserved after cancel, got %q", finalSnap.NativeSessionID)
	}
	if finalSnap.LastResult["stopReason"] != "cancelled" {
		t.Fatalf("expected LastResult.stopReason=cancelled, got %v", finalSnap.LastResult)
	}

	// Verify structured turn_cancelled event was appended
	foundCancelEvent := false
	for _, raw := range finalSnap.Events {
		var obj map[string]any
		_ = json.Unmarshal(raw, &obj)
		params, _ := obj["params"].(map[string]any)
		if params != nil && params["stop_reason"] == "cancelled" {
			foundCancelEvent = true
			break
		}
	}
	if !foundCancelEvent {
		t.Fatalf("expected structured stop_reason=cancelled event in session buffer")
	}
}
