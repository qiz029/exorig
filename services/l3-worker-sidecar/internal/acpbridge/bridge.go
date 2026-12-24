package acpbridge

import (
	"bufio"
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/exorig/l3-worker-sidecar/internal/creds"
	"github.com/gorilla/websocket"
)

// Config configures the stdio <-> WebSocket ACP bridge.
type Config struct {
	// Profile selects a built-in adapter ("claude-code", "codex", "antigravity")
	// when Command is empty.
	Profile string
	// Command overrides the adapter executable path (useful for custom/mock adapters).
	Command string
	// Args are passed to the adapter command.
	Args []string
	// Env specifies additional environment variables ("KEY=VALUE") for the subprocess.
	Env []string
	// ExtraEnvProvider dynamically supplies runtime-injected env vars (e.g. from POST /credentials).
	ExtraEnvProvider func() []string
	// Credential optionally materializes a decrypted tenant credential into env /
	// 0600 auth bundle files for the subprocess lifetime, scrubbing & deleting on exit.
	Credential *creds.Payload
	// WorkDir sets the working directory of the spawned adapter subprocess.
	WorkDir string
	// StateDir stores persistent native session mappings (e.g. <scratch>/state/agent-sessions.json).
	StateDir string
	// AuthToken, when non-empty, requires callers to present Bearer <AuthToken>
	// via Authorization header or ?token=<AuthToken>.
	AuthToken string
	// MaxLineBytes bounds a single newline-delimited JSON-RPC frame (default 4 MiB).
	MaxLineBytes int
	// MaxBufferedEvents bounds the per-session ring buffer of session/update notifications.
	MaxBufferedEvents int
}

// Bridge proxies newline-delimited JSON-RPC over stdio of an ACP adapter
// subprocess (when Command is explicitly set) OR serves native ACP JSON-RPC 2.0
// sessions directly by executing non-interactive agent CLIs (`claude`, `codex`, `antigravity`).
type Bridge struct {
	cfg             Config
	explicitCommand bool
	upgrader        websocket.Upgrader

	serverCtx    context.Context
	serverCancel context.CancelFunc
	sessionsMu   sync.Mutex
	sessions     map[string]*managedSession
	store        *sessionStore
}

// New creates a new ACP WebSocket bridge.
func New(cfg Config) (*Bridge, error) {
	explicitCmd := strings.TrimSpace(cfg.Command) != ""
	if !explicitCmd {
		if cfg.Profile == "" {
			return nil, errors.New("acpbridge: either Profile or Command must be configured")
		}
		if _, err := ResolveProfile(cfg.Profile); err != nil {
			return nil, err
		}
	}
	if cfg.MaxLineBytes <= 0 {
		cfg.MaxLineBytes = 4 * 1024 * 1024
	}
	if cfg.MaxBufferedEvents <= 0 {
		cfg.MaxBufferedEvents = defaultMaxBufferedEvents
	}
	srvCtx, srvCancel := context.WithCancel(context.Background())
	b := &Bridge{
		cfg:             cfg,
		explicitCommand: explicitCmd,
		serverCtx:       srvCtx,
		serverCancel:    srvCancel,
		sessions:        make(map[string]*managedSession),
		store:           newSessionStore(cfg.StateDir),
		upgrader: websocket.Upgrader{
			ReadBufferSize:  64 * 1024,
			WriteBufferSize: 64 * 1024,
			CheckOrigin: func(r *http.Request) bool {
				return true
			},
		},
	}
	// Pre-hydrate persisted sessions from disk if present.
	if b.store != nil {
		if all, err := b.store.LoadAll(); err == nil {
			for id, rec := range all {
				sess := newManagedSession(id, firstNonEmpty(rec.Profile, cfg.Profile, "claude-code"), firstNonEmpty(rec.Cwd, cfg.WorkDir), rec.NativeSessionID, cfg.MaxBufferedEvents)
				sess.model = strings.TrimSpace(rec.Model)
				sess.effort = strings.TrimSpace(rec.Effort)
				b.sessions[id] = sess
			}
		}
	}
	return b, nil
}

// Close cancels all active background agent jobs cleanly on sidecar shutdown.
func (b *Bridge) Close() {
	if b.serverCancel != nil {
		b.serverCancel()
	}
}

// ServeHTTP authenticates incoming WebSocket upgrade requests and serves either
// the explicit stdio adapter proxy or the built-in non-interactive CLI ACP runner.
func (b *Bridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !b.authenticate(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	ws, err := b.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()

	if b.explicitCommand {
		_ = b.proxyConnection(r.Context(), ws)
		return
	}
	_ = b.serveNativeACP(r.Context(), ws)
}

func (b *Bridge) authenticate(r *http.Request) bool {
	if b.cfg.AuthToken == "" {
		return true
	}
	var presented string
	if auth := r.Header.Get("Authorization"); strings.HasPrefix(auth, "Bearer ") {
		presented = strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
	} else if q := r.URL.Query().Get("token"); q != "" {
		presented = q
	}
	if presented == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(presented), []byte(b.cfg.AuthToken)) == 1
}

func (b *Bridge) proxyConnection(parentCtx context.Context, ws *websocket.Conn) error {
	ctx, cancel := context.WithCancel(parentCtx)
	defer cancel()

	cmd := exec.CommandContext(ctx, b.cfg.Command, b.cfg.Args...)
	if b.cfg.WorkDir != "" {
		cmd.Dir = b.cfg.WorkDir
	}

	var injected *creds.InjectedCredentials
	if b.cfg.Credential != nil {
		var injErr error
		injected, injErr = creds.Inject(*b.cfg.Credential)
		if injErr != nil {
			_ = ws.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(websocket.CloseInternalServerErr, "credential injection failed"),
				time.Now().Add(time.Second),
			)
			return fmt.Errorf("acpbridge: inject credentials: %w", injErr)
		}
		defer func() { _ = injected.Cleanup() }()
	}

	if len(b.cfg.Env) > 0 || (injected != nil && len(injected.Env) > 0) || b.cfg.ExtraEnvProvider != nil {
		cmd.Env = b.composeSubprocessEnv(cmd.Environ(), injected)
	}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return fmt.Errorf("acpbridge: stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("acpbridge: stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return fmt.Errorf("acpbridge: stderr pipe: %w", err)
	}

	if err := cmd.Start(); err != nil {
		_ = ws.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseInternalServerErr, "adapter start failed"),
			time.Now().Add(time.Second),
		)
		return fmt.Errorf("acpbridge: start command %q: %w", b.cfg.Command, err)
	}

	// Drain stderr so subprocess never blocks on a full pipe.
	go func() {
		_, _ = io.Copy(io.Discard, stderr)
	}()

	var wsWriteMu sync.Mutex
	var wg sync.WaitGroup
	errCh := make(chan error, 2)

	// Subprocess stdout (newline-delimited JSON-RPC) -> WebSocket text frames.
	wg.Add(1)
	go func() {
		defer wg.Done()
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 64*1024), b.cfg.MaxLineBytes)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" {
				continue
			}
			wsWriteMu.Lock()
			writeErr := ws.WriteMessage(websocket.TextMessage, []byte(line))
			wsWriteMu.Unlock()
			if writeErr != nil {
				cancel()
				errCh <- writeErr
				return
			}
		}
		if scanErr := scanner.Err(); scanErr != nil {
			cancel()
			errCh <- scanErr
			return
		}
		// Subprocess closed stdout -> close WS cleanly.
		wsWriteMu.Lock()
		_ = ws.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseNormalClosure, "adapter exited"),
			time.Now().Add(time.Second),
		)
		wsWriteMu.Unlock()
		cancel()
		errCh <- nil
	}()

	// WebSocket text frames -> subprocess stdin (newline-delimited JSON-RPC).
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer stdin.Close()
		for {
			msgType, payload, readErr := ws.ReadMessage()
			if readErr != nil {
				cancel()
				errCh <- readErr
				return
			}
			if msgType != websocket.TextMessage && msgType != websocket.BinaryMessage {
				continue
			}
			trimmed := strings.TrimRight(string(payload), "\r\n")
			if trimmed == "" {
				continue
			}
			if _, writeErr := io.WriteString(stdin, trimmed+"\n"); writeErr != nil {
				cancel()
				errCh <- writeErr
				return
			}
		}
	}()

	// Close websocket when context cancels so the WS reader goroutine unblocks.
	go func() {
		<-ctx.Done()
		_ = ws.Close()
	}()

	wg.Wait()
	_ = cmd.Wait()

	select {
	case err := <-errCh:
		return err
	default:
		return nil
	}
}
