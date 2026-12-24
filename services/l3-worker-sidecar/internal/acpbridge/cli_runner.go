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
}

// SessionSnapshot is the JSON-serializable state returned by GET /sessions/{id}.
type SessionSnapshot struct {
	SessionID       string            `json:"session_id"`
	Profile         string            `json:"profile"`
	NativeSessionID string            `json:"native_session_id,omitempty"`
	Cwd             string            `json:"cwd,omitempty"`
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
	return BuildAgentCommandWithResume(profile, prompt, "", getenv)
}

// BuildAgentCommandWithResume constructs the non-interactive CLI command, automatically
// passing `--resume <nativeSessionID>` for Claude Code or `codex exec resume <nativeSessionID>`
// for Codex when a prior native session ID exists.
func BuildAgentCommandWithResume(profile, prompt, nativeSessionID string, getenv func(string) string) (CommandSpec, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	p := strings.ToLower(strings.TrimSpace(profile))
	if p == "" {
		p = "claude-code"
	}
	resumeID := strings.TrimSpace(nativeSessionID)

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
			args = []string{"exec", "resume", resumeID, "--json", "--full-auto", prompt}
		} else {
			args = []string{"exec", "--json", "--full-auto", prompt}
		}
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
		if resumeID != "" {
			args = append(args, "--resume", resumeID)
		}
		args = append(args, prompt)
		return CommandSpec{Executable: fields[0], Args: args}, nil

	default:
		return CommandSpec{}, fmt.Errorf("unsupported agent profile %q", profile)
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
		if existing.nativeSessionID == "" && b.store != nil {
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
			b.sessions[id] = sess
			return sess
		}
	}
	return nil
}

func (b *Bridge) getOrCreateSession(sessionID, profile, cwd string) *managedSession {
	id := strings.TrimSpace(sessionID)
	if id == "" {
		id = newSessionID()
	}
	b.sessionsMu.Lock()
	defer b.sessionsMu.Unlock()

	if existing, ok := b.sessions[id]; ok {
		existing.mu.Lock()
		if profile != "" {
			existing.profile = profile
		}
		if cwd != "" {
			existing.cwd = cwd
		}
		if existing.nativeSessionID == "" && b.store != nil {
			if rec, found := b.store.Get(id); found && rec.NativeSessionID != "" {
				existing.nativeSessionID = rec.NativeSessionID
			}
		}
		existing.mu.Unlock()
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
		}
	}
	prof := firstNonEmpty(profile, b.cfg.Profile, "claude-code")
	dir := firstNonEmpty(cwd, b.cfg.WorkDir)
	sess := newManagedSession(id, prof, dir, nativeID, b.cfg.MaxBufferedEvents)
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
				if err := writeRaw(ev); err != nil {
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
			}
			_ = json.Unmarshal(req.Params, &params)
			sess := b.getOrCreateSession("", firstNonEmpty(params.Profile, params.Agent, defaultProfile), params.Cwd)
			attachSession(sess, false)
			snap := sess.snapshot()
			_ = writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"sessionId": snap.SessionID,
					"cwd":       snap.Cwd,
					"profile":   snap.Profile,
				},
			})

		case "session/load":
			var params struct {
				SessionID string `json:"sessionId"`
				Cwd       string `json:"cwd"`
				Agent     string `json:"agent"`
				Profile   string `json:"profile"`
			}
			_ = json.Unmarshal(req.Params, &params)
			sess := b.getOrCreateSession(params.SessionID, firstNonEmpty(params.Profile, params.Agent), params.Cwd)
			snap := sess.snapshot()
			_ = writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"sessionId":       snap.SessionID,
					"loaded":          true,
					"running":         snap.Running,
					"jobId":           snap.JobID,
					"nativeSessionId": snap.NativeSessionID,
					"lastResult":      snap.LastResult,
				},
			})
			// Replay buffered session/update events and attach live stream if still running.
			attachSession(sess, true)

		case "session/cancel":
			var params struct {
				SessionID string `json:"sessionId"`
			}
			_ = json.Unmarshal(req.Params, &params)
			sess := b.lookupOrHydrateSession(params.SessionID)
			cancelled := false
			if sess != nil {
				sess.mu.Lock()
				if sess.cancelJob != nil && sess.running {
					sess.cancelJob()
					cancelled = true
				}
				sess.mu.Unlock()
			}
			_ = writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"sessionId": params.SessionID,
					"cancelled": cancelled,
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
	promptText, sessID, cwdOverride, profileOverride, err := parsePromptParams(req.Params)
	if err != nil {
		_ = writeJSON(rpcErrorResp(req.ID, -32602, err.Error()))
		return
	}

	sess := b.getOrCreateSession(sessID, firstNonEmpty(profileOverride, defaultProfile), cwdOverride)
	sub := attachSession(sess, false)

	sess.mu.Lock()
	if sess.running {
		activeJob := sess.jobID
		sess.mu.Unlock()
		_ = writeJSON(rpcErrorResp(req.ID, -32009, fmt.Sprintf("session %s already has running job %s", sess.id, activeJob)))
		return
	}
	profile := firstNonEmpty(profileOverride, sess.profile, defaultProfile)
	cwd := firstNonEmpty(cwdOverride, sess.cwd, b.cfg.WorkDir)
	nativeID := sess.nativeSessionID
	sess.profile = profile
	sess.cwd = cwd

	spec, err := BuildAgentCommandWithResume(profile, promptText, nativeID, os.Getenv)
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

	cmd := exec.CommandContext(jobCtx, spec.Executable, spec.Args...)
	configureProcessGroup(cmd)
	if cwd != "" {
		cmd.Dir = cwd
	}
	cmd.Env = b.composeSubprocessEnv(cmd.Environ(), staticInjected)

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
			frame, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"sessionId": sess.id,
					"jobId":     jobID,
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"stream":        streamName,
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

		summary := strings.TrimSpace(outBuf.String())
		if summary == "" {
			summary = strings.TrimSpace(errBuf.String())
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
	return env
}

func parsePromptParams(raw json.RawMessage) (promptText, sessionID, cwd, profile string, err error) {
	var p struct {
		SessionID string          `json:"sessionId"`
		Cwd       string          `json:"cwd"`
		Agent     string          `json:"agent"`
		Profile   string          `json:"profile"`
		Prompt    json.RawMessage `json:"prompt"`
		Text      string          `json:"text"`
		Message   string          `json:"message"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return "", "", "", "", fmt.Errorf("invalid session/prompt params: %w", err)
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

	promptText = strings.TrimSpace(strings.Join(parts, "\n"))
	if promptText == "" {
		return "", "", "", "", errors.New("session/prompt requires non-empty prompt text")
	}
	return promptText, strings.TrimSpace(p.SessionID), strings.TrimSpace(p.Cwd), firstNonEmpty(p.Profile, p.Agent), nil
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

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}
