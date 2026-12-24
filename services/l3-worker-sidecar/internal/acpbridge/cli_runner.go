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

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type acpSessionState struct {
	ID      string
	Profile string
	WorkDir string
}

// CommandSpec represents the resolved non-interactive CLI invocation for an agent profile.
type CommandSpec struct {
	Executable string
	Args       []string
}

// BuildAgentCommand constructs the real non-interactive CLI command for a prompt execution.
// Overridable via EXORIG_CLAUDE_CMD, EXORIG_CODEX_CMD, and EXORIG_ANTIGRAVITY_CMD for testing or custom paths.
func BuildAgentCommand(profile, prompt string, getenv func(string) string) (CommandSpec, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	p := strings.ToLower(strings.TrimSpace(profile))
	if p == "" {
		p = "claude-code"
	}
	switch p {
	case "claude-code", "claude":
		bin := strings.TrimSpace(getenv("EXORIG_CLAUDE_CMD"))
		if bin == "" {
			bin = "claude"
		}
		return CommandSpec{
			Executable: bin,
			Args: []string{
				"-p", prompt,
				"--output-format", "stream-json",
				"--verbose",
				"--dangerously-skip-permissions",
			},
		}, nil
	case "codex":
		bin := strings.TrimSpace(getenv("EXORIG_CODEX_CMD"))
		if bin == "" {
			bin = "codex"
		}
		return CommandSpec{
			Executable: bin,
			Args:       []string{"exec", "--json", "--full-auto", prompt},
		}, nil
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
		args = append(args, prompt)
		return CommandSpec{
			Executable: fields[0],
			Args:       args,
		}, nil
	default:
		return CommandSpec{}, fmt.Errorf("unsupported agent profile %q", profile)
	}
}

// serveNativeACP handles ACP JSON-RPC 2.0 sessions directly over WebSocket by executing
// the configured non-interactive coding agent CLI (`claude`, `codex`, `antigravity`)
// on `session/prompt` and streaming stdout/stderr as `session/update` notifications.
func (b *Bridge) serveNativeACP(parentCtx context.Context, ws *websocket.Conn) error {
	ctx, cancel := context.WithCancel(parentCtx)
	defer cancel()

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
	writeJSON := func(v any) error {
		payload, err := json.Marshal(v)
		if err != nil {
			return err
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		return ws.WriteMessage(websocket.TextMessage, payload)
	}

	defaultProfile := b.cfg.Profile
	if defaultProfile == "" {
		defaultProfile = "claude-code"
	}
	sessions := make(map[string]*acpSessionState)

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
			sessID := newSessionID()
			cwd := strings.TrimSpace(params.Cwd)
			if cwd == "" {
				cwd = b.cfg.WorkDir
			}
			prof := firstNonEmpty(params.Profile, params.Agent, defaultProfile)
			sessions[sessID] = &acpSessionState{
				ID:      sessID,
				Profile: prof,
				WorkDir: cwd,
			}
			_ = writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"sessionId": sessID,
					"cwd":       cwd,
					"profile":   prof,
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
			sessID := strings.TrimSpace(params.SessionID)
			if sessID == "" {
				sessID = newSessionID()
			}
			cwd := strings.TrimSpace(params.Cwd)
			if cwd == "" {
				cwd = b.cfg.WorkDir
			}
			prof := firstNonEmpty(params.Profile, params.Agent, defaultProfile)
			sessions[sessID] = &acpSessionState{
				ID:      sessID,
				Profile: prof,
				WorkDir: cwd,
			}
			_ = writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"sessionId": sessID,
					"loaded":    true,
				},
			})

		case "session/prompt":
			b.handleNativePrompt(ctx, req, sessions, defaultProfile, injected, writeJSON)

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
	ctx context.Context,
	req rpcRequest,
	sessions map[string]*acpSessionState,
	defaultProfile string,
	staticInjected *creds.InjectedCredentials,
	writeJSON func(any) error,
) {
	promptText, sessID, cwdOverride, profileOverride, err := parsePromptParams(req.Params)
	if err != nil {
		_ = writeJSON(map[string]any{
			"jsonrpc": "2.0",
			"id":      req.ID,
			"error":   map[string]any{"code": -32602, "message": err.Error()},
		})
		return
	}

	sess := sessions[sessID]
	if sess == nil {
		if sessID == "" {
			sessID = newSessionID()
		}
		sess = &acpSessionState{
			ID:      sessID,
			Profile: defaultProfile,
			WorkDir: b.cfg.WorkDir,
		}
		sessions[sessID] = sess
	}

	profile := firstNonEmpty(profileOverride, sess.Profile, defaultProfile)
	cwd := firstNonEmpty(cwdOverride, sess.WorkDir, b.cfg.WorkDir)

	spec, err := BuildAgentCommand(profile, promptText, os.Getenv)
	if err != nil {
		_ = writeJSON(map[string]any{
			"jsonrpc": "2.0",
			"id":      req.ID,
			"error":   map[string]any{"code": -32602, "message": err.Error()},
		})
		return
	}

	cmd := exec.CommandContext(ctx, spec.Executable, spec.Args...)
	if cwd != "" {
		cmd.Dir = cwd
	}
	cmd.Env = b.composeSubprocessEnv(cmd.Environ(), staticInjected)

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = writeJSON(rpcErrorResp(req.ID, -32000, fmt.Sprintf("stdout pipe: %v", err)))
		return
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = writeJSON(rpcErrorResp(req.ID, -32000, fmt.Sprintf("stderr pipe: %v", err)))
		return
	}

	if err := cmd.Start(); err != nil {
		_ = writeJSON(rpcErrorResp(req.ID, -32000, fmt.Sprintf("start agent CLI %q: %v", spec.Executable, err)))
		return
	}

	const maxSummaryBytes = 64 * 1024
	var outMu sync.Mutex
	var outBuf strings.Builder
	var errBuf strings.Builder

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

			_ = writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"sessionId": sess.ID,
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
		stopReason = "error"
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

	result := map[string]any{
		"sessionId":  sess.ID,
		"stopReason": stopReason,
		"exitCode":   exitCode,
		"output":     summary,
	}
	if errDetail != "" {
		result["error"] = errDetail
	}
	_ = writeJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      req.ID,
		"result":  result,
	})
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

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}
