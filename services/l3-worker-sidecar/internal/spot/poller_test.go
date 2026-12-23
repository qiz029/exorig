package spot

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestPollerIMDSv2TokenRefreshAndEmergencyHook(t *testing.T) {
	var tokenCount atomic.Int32
	var pollCount atomic.Int32

	imds := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPut && r.URL.Path == imdsTokenPath:
			if r.Header.Get(tokenTTLHeader) == "" {
				http.Error(w, "missing ttl header", http.StatusBadRequest)
				return
			}
			n := tokenCount.Add(1)
			w.WriteHeader(http.StatusOK)
			if n == 1 {
				_, _ = w.Write([]byte("imdsv2-token-1"))
			} else {
				_, _ = w.Write([]byte("imdsv2-token-2"))
			}
		case r.Method == http.MethodGet && r.URL.Path == spotActionPath:
			tok := r.Header.Get(tokenAuthHeader)
			if tok == "" {
				http.Error(w, "IMDSv2 token required", http.StatusUnauthorized)
				return
			}
			n := pollCount.Add(1)
			switch n {
			case 1:
				// First poll: no Spot interruption yet
				w.WriteHeader(http.StatusNotFound)
			case 2:
				// Second poll: simulate expired token -> Poller must refresh via PUT /latest/api/token
				w.WriteHeader(http.StatusUnauthorized)
			default:
				if tok != "imdsv2-token-2" {
					http.Error(w, "expected refreshed token", http.StatusUnauthorized)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(InterruptionNotice{
					Action: "terminate",
					Time:   "2026-12-23T18:00:00Z",
				})
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer imds.Close()

	var triggered atomic.Bool
	var receivedNotice InterruptionNotice

	poller := NewPoller(Config{
		IMDSBaseURL:  imds.URL,
		PollInterval: 15 * time.Millisecond,
		OnInterruption: func(_ context.Context, notice InterruptionNotice) error {
			receivedNotice = notice
			triggered.Store(true)
			return nil
		},
	})

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	if err := poller.Run(ctx); err != nil {
		t.Fatalf("Poller.Run failed: %v", err)
	}
	if !triggered.Load() {
		t.Fatal("expected OnInterruption hook to trigger on Spot 2-minute notice")
	}
	if receivedNotice.Action != "terminate" {
		t.Fatalf("unexpected interruption notice: %+v", receivedNotice)
	}
	if tokenCount.Load() < 2 {
		t.Fatalf("expected IMDSv2 token refresh after 401, got %d token acquisitions", tokenCount.Load())
	}
}
