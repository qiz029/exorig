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

func TestReplayedEventsPreserveOriginalTimestampAndSetReplayedFlag(t *testing.T) {
	tmp := t.TempDir()
	fakeScript := filepath.Join(tmp, "fake-claude.sh")
	scriptBody := "#!/bin/sh\necho '{\"type\":\"assistant\",\"message\":\"hello-ts\"}'\n"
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

	dial := func() *websocket.Conn {
		c, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
		if err != nil {
			t.Fatalf("dial ws: %v", err)
		}
		return c
	}

	// 1. Run initial prompt on WS #1 and capture original live timestamp
	ws1 := dial()
	_ = ws1.WriteJSON(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "session/new", "params": map[string]any{"cwd": tmp}})
	var newResp struct {
		Result struct {
			SessionID string `json:"sessionId"`
		} `json:"result"`
	}
	if err := ws1.ReadJSON(&newResp); err != nil {
		t.Fatalf("read session/new: %v", err)
	}
	sessionID := newResp.Result.SessionID

	_ = ws1.WriteJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "session/prompt",
		"params": map[string]any{
			"sessionId": sessionID,
			"prompt":    []map[string]any{{"type": "text", "text": "ping"}},
		},
	})

	var liveTS string
	for {
		_, raw, err := ws1.ReadMessage()
		if err != nil {
			t.Fatalf("read ws1: %v", err)
		}
		var frame map[string]any
		_ = json.Unmarshal(raw, &frame)
		if frame["method"] == "session/update" {
			ts, _ := frame["timestamp"].(string)
			if ts == "" {
				t.Fatalf("live frame missing timestamp: %s", string(raw))
			}
			if _, err := time.Parse(time.RFC3339Nano, ts); err != nil {
				t.Fatalf("invalid RFC3339 timestamp %q: %v", ts, err)
			}
			if replayed, _ := frame["replayed"].(bool); replayed {
				t.Fatalf("live frame must not have replayed=true")
			}
			liveTS = ts
		}
		if frame["id"] != nil {
			break
		}
	}
	_ = ws1.Close()

	if liveTS == "" {
		t.Fatalf("did not receive live session/update frame")
	}

	// Sleep briefly so replay wall-clock time differs from original event timestamp
	time.Sleep(25 * time.Millisecond)

	// 2. Reconnect on WS #2 via session/load -> replayed frame must preserve liveTS and set replayed=true
	ws2 := dial()
	defer ws2.Close()
	_ = ws2.WriteJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "session/load",
		"params":  map[string]any{"sessionId": sessionID, "cwd": tmp},
	})

	var gotReplay bool
	_ = ws2.SetReadDeadline(time.Now().Add(2 * time.Second))
	for !gotReplay {
		_, raw, err := ws2.ReadMessage()
		if err != nil {
			t.Fatalf("read ws2 replay: %v", err)
		}
		var frame map[string]any
		_ = json.Unmarshal(raw, &frame)
		if frame["method"] == "session/update" {
			gotReplay = true
			replayTS, _ := frame["timestamp"].(string)
			if replayTS != liveTS {
				t.Fatalf("expected preserved timestamp %q, got %q", liveTS, replayTS)
			}
			replayed, _ := frame["replayed"].(bool)
			if !replayed {
				t.Fatalf("expected replayed=true on replayed frame: %s", string(raw))
			}
			params, _ := frame["params"].(map[string]any)
			if params["replayed"] != true || params["timestamp"] != liveTS {
				t.Fatalf("expected params.replayed=true & preserved params.timestamp, got: %v", params)
			}
		}
	}
}
