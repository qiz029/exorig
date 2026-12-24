package acpbridge

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const agentSessionsFilename = "agent-sessions.json"

// PersistedSession records the mapping from an ACP session ID to the agent's native session ID
// (e.g. Claude Code `session_id` or Codex `thread_id`) for seamless `--resume` across turns
// and container snapshot restores.
type PersistedSession struct {
	Profile         string `json:"profile"`
	NativeSessionID string `json:"native_session_id,omitempty"`
	Cwd             string `json:"cwd,omitempty"`
	Model           string `json:"model,omitempty"`
	Effort          string `json:"effort,omitempty"`
	UpdatedAt       string `json:"updated_at"`
}

type sessionStore struct {
	mu   sync.Mutex
	path string
}

func newSessionStore(stateDir string) *sessionStore {
	if strings.TrimSpace(stateDir) == "" {
		return nil
	}
	return &sessionStore{
		path: filepath.Join(stateDir, agentSessionsFilename),
	}
}

func (s *sessionStore) Path() string {
	if s == nil {
		return ""
	}
	return s.path
}

func (s *sessionStore) LoadAll() (map[string]PersistedSession, error) {
	if s == nil {
		return map[string]PersistedSession{}, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.loadLocked()
}

func (s *sessionStore) Get(acpSessionID string) (PersistedSession, bool) {
	if s == nil || acpSessionID == "" {
		return PersistedSession{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	all, err := s.loadLocked()
	if err != nil {
		return PersistedSession{}, false
	}
	rec, ok := all[acpSessionID]
	return rec, ok
}

func (s *sessionStore) Put(acpSessionID string, rec PersistedSession) error {
	if s == nil || acpSessionID == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	all, err := s.loadLocked()
	if err != nil {
		all = make(map[string]PersistedSession)
	}
	if rec.UpdatedAt == "" {
		rec.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	}
	all[acpSessionID] = rec
	return s.saveLocked(all)
}

func (s *sessionStore) loadLocked() (map[string]PersistedSession, error) {
	data, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return map[string]PersistedSession{}, nil
		}
		return nil, err
	}
	var out map[string]PersistedSession
	if err := json.Unmarshal(data, &out); err != nil {
		return nil, err
	}
	if out == nil {
		out = map[string]PersistedSession{}
	}
	return out, nil
}

func (s *sessionStore) saveLocked(all map[string]PersistedSession) error {
	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(all, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}

// extractNativeSessionID parses JSON stdout lines from Claude Code (`stream-json`: "session_id")
// or Codex (`--json`: "thread_id" / "session_id") to capture the agent's native session identifier.
func extractNativeSessionID(line string) string {
	trimmed := strings.TrimSpace(line)
	if !strings.HasPrefix(trimmed, "{") {
		return ""
	}
	var obj map[string]any
	if err := json.Unmarshal([]byte(trimmed), &obj); err != nil {
		return ""
	}
	for _, key := range []string{"session_id", "thread_id", "sessionId", "threadId"} {
		if v, ok := obj[key].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	if nested, ok := obj["session"].(map[string]any); ok {
		if v, ok := nested["id"].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	if nested, ok := obj["thread"].(map[string]any); ok {
		if v, ok := nested["id"].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}
