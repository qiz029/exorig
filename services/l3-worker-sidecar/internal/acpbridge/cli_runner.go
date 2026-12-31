package acpbridge

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/exorig/l3-worker-sidecar/internal/creds"
	"github.com/gorilla/websocket"
)

const defaultMaxBufferedEvents = 512

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

// CommandSpec represents the resolved non-interactive CLI invocation for an agent profile.
type CommandSpec struct {
	Executable string
	Args       []string
	ExtraEnv   []string
}

// AgentCommandOptions configures optional resume, model, and reasoning effort flags.
type AgentCommandOptions struct {
	NativeSessionID string
	Model           string
	Effort          string
}

// CancelSessionResult reports the outcome of cancelling an active session turn.
type CancelSessionResult struct {
	SessionID       string `json:"session_id"`
	Cancelled       bool   `json:"cancelled"`
	Running         bool   `json:"running"`
	NativeSessionID string `json:"native_session_id,omitempty"`
	StopReason      string `json:"stop_reason"`
}

// CancelSession gracefully interrupts the active turn for sessionID (SIGINT -> 2s grace -> SIGKILL),
// emits a structured cancellation event, and preserves the native session ID for seamless resume.
func (b *Bridge) CancelSession(sessionID string) (CancelSessionResult, bool) {
	sess := b.lookupOrHydrateSession(strings.TrimSpace(sessionID))
	if sess == nil {
		return CancelSessionResult{}, false
	}

	var cancelFn context.CancelFunc
	var jobID string
	var nativeID string
	var cancelled bool

	sess.mu.Lock()
	nativeID = sess.nativeSessionID
	jobID = sess.jobID
	if sess.cancelJob != nil && sess.running {
		cancelFn = sess.cancelJob
		cancelled = true
		ts := time.Now().UTC().Format(time.RFC3339Nano)
		frame, _ := json.Marshal(map[string]any{
			"jsonrpc":   "2.0",
			"method":    "session/update",
			"timestamp": ts,
			"params": map[string]any{
				"sessionId":   sess.id,
				"jobId":       jobID,
				"timestamp":   ts,
				"stop_reason": "cancelled",
				"stopReason":  "cancelled",
				"update": map[string]any{
					"sessionUpdate": "turn_cancelled",
					"timestamp":     ts,
					"stop_reason":   "cancelled",
					"stopReason":    "cancelled",
					"content": map[string]any{
						"type": "text",
						"text": "Turn interrupted by user",
					},
				},
			},
		})
		sess.appendEventLocked(frame)
	}
	running := sess.running
	sess.mu.Unlock()

	if cancelFn != nil {
		cancelFn()
	}

	return CancelSessionResult{
		SessionID:       sess.id,
		Cancelled:       cancelled,
		Running:         running,
		NativeSessionID: nativeID,
		StopReason:      "cancelled",
	}, true
}

// SessionSnapshot is the JSON-serializable state returned by GET /sessions/{id}.
type SessionSnapshot struct {
	SessionID       string            `json:"session_id"`
	Profile         string            `json:"profile"`
	NativeSessionID string            `json:"native_session_id,omitempty"`
	Cwd             string            `json:"cwd,omitempty"`
	Model           string            `json:"model,omitempty"`
	Effort          string            `json:"effort,omitempty"`
	Running         bool              `json:"running"`
	JobID           string            `json:"job_id,omitempty"`
	Events          []json.RawMessage `json:"events"`
	LastResult      map[string]any    `json:"last_result,omitempty"`
	ExitCode        int               `json:"exit_code"`
	Error           string            `json:"error,omitempty"`
	UpdatedAt       string            `json:"updated_at"`
}

type subMessage struct {
	frame json.RawMessage
	flush chan struct{}
}

type sessionSubscriber struct {
	id   uint64
	ch   chan subMessage
	done chan struct{}
}

func (sub *sessionSubscriber) flush(wsDone <-chan struct{}) {
	if sub == nil {
		return
	}
	ack := make(chan struct{})
	select {
	case sub.ch <- subMessage{flush: ack}:
	case <-wsDone:
		return
	case <-sub.done:
		return
	}
	select {
	case <-ack:
	case <-wsDone:
	case <-sub.done:
	}
}

type managedSession struct {
	mu              sync.Mutex
	id              string
	profile         string
	nativeSessionID string
	cwd             string
	model           string
	effort          string
	running         bool
	jobID           string
	cancelJob       context.CancelFunc
	events          []json.RawMessage
	maxEvents       int
	lastResult      map[string]any
	exitCode        int
	lastError       string
	updatedAt       time.Time
	nextSubID       uint64
	subs            map[uint64]*sessionSubscriber
	jobDoneCh       chan struct{}
}

func newManagedSession(id, profile, cwd, nativeID string, maxEvents int) *managedSession {
	if maxEvents <= 0 {
		maxEvents = defaultMaxBufferedEvents
	}
	return &managedSession{
		id:              id,
		profile:         profile,
		nativeSessionID: nativeID,
		cwd:             cwd,
		maxEvents:       maxEvents,
		updatedAt:       time.Now().UTC(),
		subs:            make(map[uint64]*sessionSubscriber),
	}
}

func (s *managedSession) appendEventLocked(frame json.RawMessage) {
	if len(s.events) >= s.maxEvents {
		copy(s.events, s.events[1:])
		s.events[len(s.events)-1] = frame
	} else {
		s.events = append(s.events, frame)
	}
	s.updatedAt = time.Now().UTC()
	for _, sub := range s.subs {
		msg := subMessage{frame: frame}
		select {
		case sub.ch <- msg:
		default:
			// Drop oldest buffered frame for slow subscriber so job never blocks.
			select {
			case dropped := <-sub.ch:
				if dropped.flush != nil {
					close(dropped.flush)
				}
			default:
			}
			select {
			case sub.ch <- msg:
			default:
			}
		}
	}
}

func (s *managedSession) subscribeAndReplay() (*sessionSubscriber, []json.RawMessage) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.nextSubID++
	sub := &sessionSubscriber{
		id:   s.nextSubID,
		ch:   make(chan subMessage, 128),
		done: make(chan struct{}),
	}
	s.subs[sub.id] = sub
	replay := make([]json.RawMessage, len(s.events))
	copy(replay, s.events)
	return sub, replay
}

func (s *managedSession) unsubscribe(sub *sessionSubscriber) {
	if sub == nil {
		return
	}
	s.mu.Lock()
	if _, ok := s.subs[sub.id]; ok {
		delete(s.subs, sub.id)
		close(sub.done)
	}
	s.mu.Unlock()
}

func (s *managedSession) snapshot() SessionSnapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	evCopy := make([]json.RawMessage, len(s.events))
	copy(evCopy, s.events)
	var resCopy map[string]any
	if s.lastResult != nil {
		resCopy = make(map[string]any, len(s.lastResult))
		for k, v := range s.lastResult {
			resCopy[k] = v
		}
	}
	return SessionSnapshot{
		SessionID:       s.id,
		Profile:         s.profile,
		NativeSessionID: s.nativeSessionID,
		Cwd:             s.cwd,
		Model:           s.model,
		Effort:          s.effort,
		Running:         s.running,
		JobID:           s.jobID,
		Events:          evCopy,
		LastResult:      resCopy,
		ExitCode:        s.exitCode,
		Error:           s.lastError,
		UpdatedAt:       s.updatedAt.UTC().Format(time.RFC3339),
	}
}

// BuildAgentCommand constructs the real non-interactive CLI command for a prompt execution.
func BuildAgentCommand(profile, prompt string, getenv func(string) string) (CommandSpec, error) {
	return BuildAgentCommandWithOptions(profile, prompt, AgentCommandOptions{}, getenv)
}

// BuildAgentCommandWithResume constructs the non-interactive CLI command, automatically
// passing `--resume <nativeSessionID>` for Claude Code or `codex exec resume <nativeSessionID>`
// for Codex when a prior native session ID exists.
func BuildAgentCommandWithResume(profile, prompt, nativeSessionID string, getenv func(string) string) (CommandSpec, error) {
	return BuildAgentCommandWithOptions(profile, prompt, AgentCommandOptions{NativeSessionID: nativeSessionID}, getenv)
}

// BuildAgentCommandWithOptions constructs the non-interactive CLI command with optional
// native session resume, model selection, and reasoning effort configuration.
func BuildAgentCommandWithOptions(profile, prompt string, opts AgentCommandOptions, getenv func(string) string) (CommandSpec, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	p := strings.ToLower(strings.TrimSpace(profile))
	if p == "" {
		p = "claude-code"
	}
	resumeID := strings.TrimSpace(opts.NativeSessionID)
	model := strings.TrimSpace(opts.Model)
	effort := strings.ToLower(strings.TrimSpace(opts.Effort))

	switch p {
	case "claude-code", "claude":
		bin := strings.TrimSpace(getenv("EXORIG_CLAUDE_CMD"))
		if bin == "" {
			bin = "claude"
		}
		args := []string{
			"-p", prompt,
			"--output-format", "stream-json",
			"--verbose",
			"--dangerously-skip-permissions",
		}
		if model != "" {
			args = append(args, "--model", model)
		}
		if effort != "" {
			normEffort, err := normalizeClaudeEffort(effort)
			if err != nil {
				return CommandSpec{}, err
			}
			args = append(args, "--effort", normEffort)
		}
		if resumeID != "" {
			args = append(args, "--resume", resumeID)
		}
		return CommandSpec{Executable: bin, Args: args}, nil

	case "codex":
		bin := strings.TrimSpace(getenv("EXORIG_CODEX_CMD"))
		if bin == "" {
			bin = "codex"
		}
		var args []string
		if resumeID != "" {
			args = []string{
				"exec", "resume", resumeID,
				"--json",
				"--skip-git-repo-check",
				"--dangerously-bypass-approvals-and-sandbox",
			}
		} else {
			args = []string{
				"exec",
				"--json",
				"--skip-git-repo-check",
				"--dangerously-bypass-approvals-and-sandbox",
			}
		}
		if model != "" {
			args = append(args, "-m", model)
		}
		if effort != "" {
			normEffort, err := normalizeCodexEffort(effort)
			if err != nil {
				return CommandSpec{}, err
			}
			args = append(args, "-c", "model_reasoning_effort="+normEffort)
		}
		args = append(args, prompt)
		return CommandSpec{Executable: bin, Args: args}, nil

	case "antigravity":
		raw := strings.TrimSpace(getenv("EXORIG_ANTIGRAVITY_CMD"))
		if raw == "" {
			raw = "antigravity"
		}
		fields := strings.Fields(raw)
		if len(fields) == 0 {
			fields = []string{"antigravity"}
		}
		args := append([]string(nil), fields[1:]...)
		var extraEnv []string
		if model != "" {
			args = append(args, "--model", model)
			extraEnv = append(extraEnv, "EXORIG_MODEL="+model)
		}
		if effort != "" {
			extraEnv = append(extraEnv, "EXORIG_EFFORT="+effort)
		}
		if resumeID != "" {
			args = append(args, "--resume", resumeID)
		}
		args = append(args, prompt)
		return CommandSpec{Executable: fields[0], Args: args, ExtraEnv: extraEnv}, nil

	default:
		return CommandSpec{}, fmt.Errorf("unsupported agent profile %q", profile)
	}
}

func normalizeClaudeEffort(effort string) (string, error) {
	switch effort {
	case "low", "medium", "high", "max":
		return effort, nil
	case "xhigh":
		return "max", nil
	default:
		return "", fmt.Errorf("unsupported claude-code reasoning effort %q (valid: low, medium, high, max)", effort)
	}
}

func normalizeCodexEffort(effort string) (string, error) {
	switch effort {
	case "low", "medium", "high", "xhigh":
		return effort, nil
	case "max":
		return "xhigh", nil
	default:
		return "", fmt.Errorf("unsupported codex reasoning effort %q (valid: low, medium, high, xhigh)", effort)
	}
}

// GetSessionSnapshot returns the current state and buffered events for a session (backing GET /sessions/{id}).
func (b *Bridge) GetSessionSnapshot(sessionID string) (SessionSnapshot, bool) {
	sess := b.lookupOrHydrateSession(sessionID)
	if sess == nil {
		return SessionSnapshot{}, false
	}
	return sess.snapshot(), true
}

func (b *Bridge) lookupOrHydrateSession(sessionID string) *managedSession {
	id := strings.TrimSpace(sessionID)
	if id == "" {
		return nil
	}
	b.sessionsMu.Lock()
	defer b.sessionsMu.Unlock()

	if existing, ok := b.sessions[id]; ok {
		// Also check if a restored agent-sessions.json populated a nativeSessionID after startup.
		existing.mu.Lock()
		emptyNative := existing.nativeSessionID == ""
		existing.mu.Unlock()
		if emptyNative && b.store != nil {
			if rec, found := b.store.Get(id); found && rec.NativeSessionID != "" {
				existing.mu.Lock()
				if existing.nativeSessionID == "" {
					existing.nativeSessionID = rec.NativeSessionID
				}
				existing.mu.Unlock()
			}
		}
		return existing
	}

	if b.store != nil {
		if rec, found := b.store.Get(id); found {
			sess := newManagedSession(id, firstNonEmpty(rec.Profile, b.cfg.Profile, "claude-code"), firstNonEmpty(rec.Cwd, b.cfg.WorkDir), rec.NativeSessionID, b.cfg.MaxBufferedEvents)
			sess.model = strings.TrimSpace(rec.Model)
			sess.effort = strings.TrimSpace(rec.Effort)
			b.sessions[id] = sess
			return sess
		}
	}
	return nil
}

func (b *Bridge) getOrCreateSession(sessionID, profile, cwd, model, effort string) *managedSession {
	id := strings.TrimSpace(sessionID)
	if id == "" {
		id = newSessionID()
	}
	model = strings.TrimSpace(model)
	effort = strings.TrimSpace(effort)

	b.sessionsMu.Lock()
	defer b.sessionsMu.Unlock()

	if existing, ok := b.sessions[id]; ok {
		changed := false
		existing.mu.Lock()
		if profile != "" && profile != existing.profile {
			existing.profile = profile
			changed = true
		}
		if cwd != "" && cwd != existing.cwd {
			existing.cwd = cwd
			changed = true
		}
		if model != "" && model != existing.model {
			existing.model = model
			changed = true
		}
		if effort != "" && effort != existing.effort {
			existing.effort = effort
			changed = true
		}
		if existing.nativeSessionID == "" && b.store != nil {
			if rec, found := b.store.Get(id); found {
				if rec.NativeSessionID != "" {
					existing.nativeSessionID = rec.NativeSessionID
				}
				if existing.model == "" && rec.Model != "" {
					existing.model = rec.Model
				}
				if existing.effort == "" && rec.Effort != "" {
					existing.effort = rec.Effort
				}
			}
		}
		existing.mu.Unlock()
		if changed {
			b.persistSessionLocked(existing)
		}
		return existing
	}

	var nativeID string
	if b.store != nil {
		if rec, found := b.store.Get(id); found {
			nativeID = rec.NativeSessionID
			if profile == "" {
				profile = rec.Profile
			}
			if cwd == "" {
				cwd = rec.Cwd
			}
			if model == "" {
				model = rec.Model
			}
			if effort == "" {
				effort = rec.Effort
			}
		}
	}
	prof := firstNonEmpty(profile, b.cfg.Profile, "claude-code")
	dir := firstNonEmpty(cwd, b.cfg.WorkDir)
	sess := newManagedSession(id, prof, dir, nativeID, b.cfg.MaxBufferedEvents)
	sess.model = model
	sess.effort = effort
	b.sessions[id] = sess
	b.persistSessionLocked(sess)
	return sess
}

func (b *Bridge) persistSessionLocked(sess *managedSession) {
	if b.store == nil || sess == nil {
		return
	}
	sess.mu.Lock()
	rec := PersistedSession{
		Profile:         sess.profile,
		NativeSessionID: sess.nativeSessionID,
		Cwd:             sess.cwd,
		Model:           sess.model,
		Effort:          sess.effort,
		UpdatedAt:       time.Now().UTC().Format(time.RFC3339),
	}
	id := sess.id
	sess.mu.Unlock()
	_ = b.store.Put(id, rec)
}

// serveNativeACP handles ACP JSON-RPC 2.0 sessions over WebSocket.
// CRITICAL: Agent subprocesses run under b.serverCtx (NOT the WebSocket request context),
// so a WebSocket disconnect NEVER kills an active agent turn!
func (b *Bridge) serveNativeACP(_ context.Context, ws *websocket.Conn) error {
	wsDone := make(chan struct{})
	defer close(wsDone)

	var injected *creds.InjectedCredentials
	if b.cfg.Credential != nil {
		var err error
		injected, err = creds.Inject(*b.cfg.Credential)
		if err != nil {
			_ = ws.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(websocket.CloseInternalServerErr, "credential injection failed"),
				time.Now().Add(time.Second),
			)
			return fmt.Errorf("acpbridge: inject credentials: %w", err)
		}
		defer func() { _ = injected.Cleanup() }()
	}

	var writeMu sync.Mutex
	writeRaw := func(payload []byte) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		return ws.WriteMessage(websocket.TextMessage, payload)
	}
	writeJSON := func(v any) error {
		payload, err := json.Marshal(v)
		if err != nil {
			return err
		}
		return writeRaw(payload)
	}

	// Track active subscriptions opened by this WebSocket connection and clean them up on disconnect.
	var connSubsMu sync.Mutex
	type activeSub struct {
		sess *managedSession
		sub  *sessionSubscriber
	}
	connSubs := make(map[string]activeSub)
	attachSession := func(sess *managedSession, replayExisting bool) *sessionSubscriber {
		connSubsMu.Lock()
		if existing, already := connSubs[sess.id]; already {
			connSubsMu.Unlock()
			return existing.sub
		}
		sub, replay := sess.subscribeAndReplay()
		connSubs[sess.id] = activeSub{sess: sess, sub: sub}
		connSubsMu.Unlock()

		if replayExisting {
			for _, ev := range replay {
				if err := writeRaw(tagReplayedFrame(ev)); err != nil {
					return sub
				}
			}
		}

		go func() {
			for {
				select {
				case <-wsDone:
					return
				case <-sub.done:
					return
				case msg := <-sub.ch:
					if msg.flush != nil {
						close(msg.flush)
						continue
					}
					if err := writeRaw(msg.frame); err != nil {
						return
					}
				}
			}
		}()
		return sub
	}
	defer func() {
		connSubsMu.Lock()
		for _, as := range connSubs {
			as.sess.unsubscribe(as.sub)
		}
		connSubsMu.Unlock()
	}()

	defaultProfile := firstNonEmpty(b.cfg.Profile, "claude-code")

	for {
		msgType, raw, err := ws.ReadMessage()
		if err != nil {
			return err
		}
		if msgType != websocket.TextMessage && msgType != websocket.BinaryMessage {
			continue
		}
		var req rpcRequest
		if err := json.Unmarshal(raw, &req); err != nil {
			_ = writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      nil,
				"error":   map[string]any{"code": -32700, "message": "parse error"},
			})
			continue
		}

		switch req.Method {
		case "initialize":
			_ = writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"protocolVersion": 1,
					"agentCapabilities": map[string]any{
						"loadSession": true,
					},
					"agentInfo": map[string]any{
						"name":    "exorig-sidecar",
						"profile": defaultProfile,
					},
				},
			})

		case "session/new":
			var params struct {
				Cwd     string `json:"cwd"`
				Agent   string `json:"agent"`
				Profile string `json:"profile"`
				Model   string `json:"model"`
				Effort  string `json:"effort"`
			}
			_ = json.Unmarshal(req.Params, &params)
			sess := b.getOrCreateSession("", firstNonEmpty(params.Profile, params.Agent, defaultProfile), params.Cwd, params.Model, params.Effort)
			attachSession(sess, false)
			snap := sess.snapshot()
			res := map[string]any{
				"sessionId": snap.SessionID,
				"cwd":       snap.Cwd,
				"profile":   snap.Profile,
			}
			if snap.Model != "" {
				res["model"] = snap.Model
			}
			if snap.Effort != "" {
				res["effort"] = snap.Effort
			}
			_ = writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  res,
			})

		case "session/load":
			var params struct {
				SessionID string `json:"sessionId"`
				Cwd       string `json:"cwd"`
				Agent     string `json:"agent"`
				Profile   string `json:"profile"`
				Model     string `json:"model"`
				Effort    string `json:"effort"`
			}
			_ = json.Unmarshal(req.Params, &params)
			sess := b.getOrCreateSession(params.SessionID, firstNonEmpty(params.Profile, params.Agent), params.Cwd, params.Model, params.Effort)
			snap := sess.snapshot()
			res := map[string]any{
				"sessionId":       snap.SessionID,
				"loaded":          true,
				"running":         snap.Running,
				"jobId":           snap.JobID,
				"nativeSessionId": snap.NativeSessionID,
				"lastResult":      snap.LastResult,
			}
			if snap.Model != "" {
				res["model"] = snap.Model
			}
			if snap.Effort != "" {
				res["effort"] = snap.Effort
			}
			_ = writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  res,
			})
			// Replay buffered session/update events and attach live stream if still running.
			attachSession(sess, true)

		case "session/cancel":
			var params struct {
				SessionID string `json:"sessionId"`
			}
			_ = json.Unmarshal(req.Params, &params)
			cancelRes, _ := b.CancelSession(params.SessionID)
			_ = writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"sessionId":       firstNonEmpty(cancelRes.SessionID, params.SessionID),
					"cancelled":       cancelRes.Cancelled,
					"nativeSessionId": cancelRes.NativeSessionID,
					"stopReason":      "cancelled",
					"stop_reason":     "cancelled",
				},
			})

		case "session/prompt":
			b.handleNativePrompt(req, defaultProfile, injected, attachSession, writeJSON, wsDone)

		default:
			_ = writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"error": map[string]any{
					"code":    -32601,
					"message": fmt.Sprintf("method not found: %s", req.Method),
				},
			})
		}
	}
}

func (b *Bridge) handleNativePrompt(
	req rpcRequest,
	defaultProfile string,
	staticInjected *creds.InjectedCredentials,
	attachSession func(sess *managedSession, replay bool) *sessionSubscriber,
	writeJSON func(any) error,
	wsDone <-chan struct{},
) {
	parsed, err := parsePromptParams(req.Params)
	if err != nil {
		_ = writeJSON(rpcErrorResp(req.ID, -32602, err.Error()))
		return
	}

	sess := b.getOrCreateSession(parsed.SessionID, firstNonEmpty(parsed.Profile, defaultProfile), parsed.Cwd, "", "")
	sub := attachSession(sess, false)

	sess.mu.Lock()
	if sess.running {
		activeJob := sess.jobID
		sess.mu.Unlock()
		_ = writeJSON(rpcErrorResp(req.ID, -32009, fmt.Sprintf("session %s already has running job %s", sess.id, activeJob)))
		return
	}
	profile := firstNonEmpty(parsed.Profile, sess.profile, defaultProfile)
	cwd := firstNonEmpty(parsed.Cwd, sess.cwd, b.cfg.WorkDir)
	model := firstNonEmpty(parsed.Model, sess.model)
	effort := firstNonEmpty(parsed.Effort, sess.effort)
	nativeID := sess.nativeSessionID
	sess.profile = profile
	sess.cwd = cwd

	spec, err := BuildAgentCommandWithOptions(profile, parsed.PromptText, AgentCommandOptions{
		NativeSessionID: nativeID,
		Model:           model,
		Effort:          effort,
	}, os.Getenv)
	if err != nil {
		sess.mu.Unlock()
		_ = writeJSON(rpcErrorResp(req.ID, -32602, err.Error()))
		return
	}

	// Job context is tied strictly to b.serverCtx (NOT the WebSocket connection!).
	jobCtx, jobCancel := context.WithCancel(b.serverCtx)
	jobID := newJobID()
	jobDone := make(chan struct{})
	sess.running = true
	sess.jobID = jobID
	sess.cancelJob = jobCancel
	sess.lastError = ""
	sess.jobDoneCh = jobDone
	sess.updatedAt = time.Now().UTC()
	sess.mu.Unlock()

	execBin, execArgs := resolvePlatformCommand(spec.Executable, spec.Args)
	cmd := exec.CommandContext(jobCtx, execBin, execArgs...)
	configureProcessGroup(cmd)
	if cwd != "" {
		cmd.Dir = cwd
	}
	cmd.Env = b.composeSubprocessEnv(cmd.Environ(), staticInjected)
	if len(spec.ExtraEnv) > 0 {
		cmd.Env = append(cmd.Env, spec.ExtraEnv...)
	}

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		b.finishJobWithError(sess, jobCancel, jobDone, fmt.Sprintf("stdout pipe: %v", err))
		_ = writeJSON(rpcErrorResp(req.ID, -32000, fmt.Sprintf("stdout pipe: %v", err)))
		return
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		b.finishJobWithError(sess, jobCancel, jobDone, fmt.Sprintf("stderr pipe: %v", err))
		_ = writeJSON(rpcErrorResp(req.ID, -32000, fmt.Sprintf("stderr pipe: %v", err)))
		return
	}

	if err := cmd.Start(); err != nil {
		msg := fmt.Sprintf("start agent CLI %q: %v", spec.Executable, err)
		b.finishJobWithError(sess, jobCancel, jobDone, msg)
		_ = writeJSON(rpcErrorResp(req.ID, -32000, msg))
		return
	}

	// Run subprocess lifecycle in a decoupled goroutine so WS disconnects NEVER abort it!
	go func() {
		defer close(jobDone)
		defer jobCancel()

		const maxSummaryBytes = 64 * 1024
		var outMu sync.Mutex
		var outBuf strings.Builder
		var errBuf strings.Builder

		emitUpdate := func(streamName, line string) {
			ts := time.Now().UTC().Format(time.RFC3339Nano)
			frame, _ := json.Marshal(map[string]any{
				"jsonrpc":   "2.0",
				"method":    "session/update",
				"timestamp": ts,
				"params": map[string]any{
					"sessionId": sess.id,
					"jobId":     jobID,
					"timestamp": ts,
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"stream":        streamName,
						"timestamp":     ts,
						"content": map[string]any{
							"type": "text",
							"text": line,
						},
					},
				},
			})

			var capturedNativeID string
			if streamName == "stdout" {
				capturedNativeID = extractNativeSessionID(line)
			}

			sess.mu.Lock()
			if capturedNativeID != "" && capturedNativeID != sess.nativeSessionID {
				sess.nativeSessionID = capturedNativeID
			}
			sess.appendEventLocked(frame)
			sess.mu.Unlock()

			if capturedNativeID != "" {
				b.persistSessionLocked(sess)
			}
		}

		streamPipe := func(r io.Reader, streamName string, collector *strings.Builder) {
			scanner := bufio.NewScanner(r)
			scanner.Buffer(make([]byte, 32*1024), b.cfg.MaxLineBytes)
			for scanner.Scan() {
				line := scanner.Text()
				outMu.Lock()
				if collector.Len() < maxSummaryBytes {
					if collector.Len() > 0 {
						collector.WriteByte('\n')
					}
					collector.WriteString(line)
				}
				outMu.Unlock()
				emitUpdate(streamName, line)
			}
		}

		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			streamPipe(stdout, "stdout", &outBuf)
		}()
		go func() {
			defer wg.Done()
			streamPipe(stderr, "stderr", &errBuf)
		}()

		wg.Wait()
		waitErr := cmd.Wait()

		exitCode := 0
		stopReason := "end_turn"
		var errDetail string
		if waitErr != nil {
			if errors.Is(jobCtx.Err(), context.Canceled) {
				stopReason = "cancelled"
			} else {
				stopReason = "error"
			}
			errDetail = waitErr.Error()
			var exitErr *exec.ExitError
			if errors.As(waitErr, &exitErr) {
				exitCode = exitErr.ExitCode()
			} else {
				exitCode = 1
			}
		}

		stdoutStr := strings.TrimSpace(outBuf.String())
		stderrStr := strings.TrimSpace(errBuf.String())

		if stopReason != "cancelled" {
			if detectedErr := detectAgentOutputError(stdoutStr, stderrStr); detectedErr != "" {
				stopReason = "error"
				if exitCode == 0 {
					exitCode = 1
				}
				if errDetail == "" {
					errDetail = detectedErr
				}
			}
		}

		summary := stdoutStr
		if summary == "" {
			summary = stderrStr
		}

		sess.mu.Lock()
		result := map[string]any{
			"sessionId":       sess.id,
			"jobId":           jobID,
			"stopReason":      stopReason,
			"exitCode":        exitCode,
			"output":          summary,
			"nativeSessionId": sess.nativeSessionID,
		}
		if errDetail != "" {
			result["error"] = errDetail
		}
		sess.running = false
		sess.cancelJob = nil
		sess.exitCode = exitCode
		sess.lastError = errDetail
		sess.lastResult = result
		sess.updatedAt = time.Now().UTC()
		sess.mu.Unlock()

		b.persistSessionLocked(sess)
	}()

	// Wait for either the job to finish OR this WebSocket to disconnect.
	// If wsDone closes first, we simply return without cancelling the running job!
	go func() {
		select {
		case <-wsDone:
			return
		case <-jobDone:
			// Flush all prior session/update frames through this connection's subscriber before sending the final result.
			sub.flush(wsDone)
			select {
			case <-wsDone:
				return
			default:
			}
			sess.mu.Lock()
			res := sess.lastResult
			sess.mu.Unlock()
			_ = writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  res,
			})
		}
	}()
}

func (b *Bridge) finishJobWithError(sess *managedSession, cancel context.CancelFunc, done chan struct{}, msg string) {
	cancel()
	sess.mu.Lock()
	sess.running = false
	sess.cancelJob = nil
	sess.exitCode = 1
	sess.lastError = msg
	sess.updatedAt = time.Now().UTC()
	sess.mu.Unlock()
	close(done)
}

func (b *Bridge) composeSubprocessEnv(base []string, staticInjected *creds.InjectedCredentials) []string {
	env := append([]string(nil), base...)
	env = append(env, b.cfg.Env...)
	if staticInjected != nil {
		env = append(env, staticInjected.Env...)
	}
	if b.cfg.ExtraEnvProvider != nil {
		env = append(env, b.cfg.ExtraEnvProvider()...)
	}
	if defaults := platformDefaultEnv(env); len(defaults) > 0 {
		env = append(env, defaults...)
	}
	return env
}

type parsedPromptParams struct {
	PromptText string
	SessionID  string
	Cwd        string
	Profile    string
	Model      string
	Effort     string
}

func parsePromptParams(raw json.RawMessage) (parsedPromptParams, error) {
	var p struct {
		SessionID string          `json:"sessionId"`
		Cwd       string          `json:"cwd"`
		Agent     string          `json:"agent"`
		Profile   string          `json:"profile"`
		Model     string          `json:"model"`
		Effort    string          `json:"effort"`
		Prompt    json.RawMessage `json:"prompt"`
		Text      string          `json:"text"`
		Message   string          `json:"message"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return parsedPromptParams{}, fmt.Errorf("invalid session/prompt params: %w", err)
	}

	var parts []string
	if len(p.Prompt) > 0 {
		var strPrompt string
		if err := json.Unmarshal(p.Prompt, &strPrompt); err == nil && strings.TrimSpace(strPrompt) != "" {
			parts = append(parts, strPrompt)
		} else {
			var blocks []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			}
			if err := json.Unmarshal(p.Prompt, &blocks); err == nil {
				for _, blk := range blocks {
					if strings.TrimSpace(blk.Text) != "" {
						parts = append(parts, blk.Text)
					}
				}
			}
		}
	}
	if len(parts) == 0 && strings.TrimSpace(p.Text) != "" {
		parts = append(parts, p.Text)
	}
	if len(parts) == 0 && strings.TrimSpace(p.Message) != "" {
		parts = append(parts, p.Message)
	}

	promptText := strings.TrimSpace(strings.Join(parts, "\n"))
	if promptText == "" {
		return parsedPromptParams{}, errors.New("session/prompt requires non-empty prompt text")
	}
	return parsedPromptParams{
		PromptText: promptText,
		SessionID:  strings.TrimSpace(p.SessionID),
		Cwd:        strings.TrimSpace(p.Cwd),
		Profile:    firstNonEmpty(p.Profile, p.Agent),
		Model:      strings.TrimSpace(p.Model),
		Effort:     strings.TrimSpace(p.Effort),
	}, nil
}

var agentAuthAndCLIErrorMarkers = []string{
	"not logged in",
	"please run /login",
	"invalid api key",
	"authentication_error",
	"unexpected argument",
}

func containsErrorMarker(s string) bool {
	lower := strings.ToLower(s)
	for _, marker := range agentAuthAndCLIErrorMarkers {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

// detectAgentOutputError inspects structured JSON output (Claude stream-json / Codex --json)
// and stderr/stdout auth/CLI error markers so turns that fail authentication or CLI validation
// never report stopReason="end_turn" even if the CLI exits with status 0.
func detectAgentOutputError(stdoutText, stderrText string) string {
	sawNonErrorResultJSON := false

	for _, rawLine := range strings.Split(stdoutText, "\n") {
		line := strings.TrimSpace(rawLine)
		if !strings.HasPrefix(line, "{") {
			continue
		}
		var obj map[string]any
		if err := json.Unmarshal([]byte(line), &obj); err != nil {
			continue
		}

		isErr, _ := obj["is_error"].(bool)
		subtype, _ := obj["subtype"].(string)
		typ, _ := obj["type"].(string)
		msgText := extractJSONMessage(obj)

		if isErr || strings.HasPrefix(strings.ToLower(subtype), "error_") || strings.EqualFold(typ, "error") || strings.EqualFold(typ, "turn.failed") {
			if msgText != "" {
				return msgText
			}
			return line
		}
		if msgText != "" && containsErrorMarker(msgText) {
			return msgText
		}
		if strings.EqualFold(typ, "result") && !isErr {
			sawNonErrorResultJSON = true
		}
	}

	if stderrText != "" && containsErrorMarker(stderrText) {
		return stderrText
	}
	if !sawNonErrorResultJSON && stdoutText != "" && containsErrorMarker(stdoutText) {
		return stdoutText
	}
	return ""
}

func extractJSONMessage(obj map[string]any) string {
	for _, key := range []string{"result", "error", "message"} {
		if v, ok := obj[key].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
		if nested, ok := obj[key].(map[string]any); ok {
			if m, ok := nested["message"].(string); ok && strings.TrimSpace(m) != "" {
				return strings.TrimSpace(m)
			}
		}
	}
	return ""
}

func rpcErrorResp(id json.RawMessage, code int, message string) map[string]any {
	return map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"error": map[string]any{
			"code":    code,
			"message": message,
		},
	}
}

func newSessionID() string {
	var buf [6]byte
	_, _ = rand.Read(buf[:])
	return "sess-" + hex.EncodeToString(buf[:])
}

func newJobID() string {
	var buf [6]byte
	_, _ = rand.Read(buf[:])
	return "job-" + hex.EncodeToString(buf[:])
}

func tagReplayedFrame(raw json.RawMessage) json.RawMessage {
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil || obj == nil {
		return raw
	}
	obj["replayed"] = true
	if params, ok := obj["params"].(map[string]any); ok {
		params["replayed"] = true
		if upd, ok := params["update"].(map[string]any); ok {
			upd["replayed"] = true
		}
	}
	tagged, err := json.Marshal(obj)
	if err != nil {
		return raw
	}
	return tagged
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}
