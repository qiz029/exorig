package acpbridge

import "fmt"

// AdapterProfile defines how to launch a supported ACP agent adapter over stdio.
type AdapterProfile struct {
	Name        string
	Command     string
	DefaultArgs []string
	StateDir    string
}

var builtinProfiles = map[string]AdapterProfile{
	"claude-code": {
		Name:        "claude-code",
		Command:     "claude-agent-acp",
		DefaultArgs: []string{"--stdio"},
		StateDir:    ".claude",
	},
	"codex": {
		Name:        "codex",
		Command:     "codex-acp",
		DefaultArgs: []string{"--stdio"},
		StateDir:    ".codex",
	},
	"antigravity": {
		Name:        "antigravity",
		Command:     "antigravity-acp",
		DefaultArgs: []string{"--stdio"},
		StateDir:    ".gemini",
	},
}

// ResolveProfile returns a built-in ACP adapter profile by name.
func ResolveProfile(name string) (AdapterProfile, error) {
	p, ok := builtinProfiles[name]
	if !ok {
		return AdapterProfile{}, fmt.Errorf("unknown ACP adapter profile %q", name)
	}
	cp := p
	cp.DefaultArgs = append([]string(nil), p.DefaultArgs...)
	return cp, nil
}

// ListProfiles returns all built-in ACP adapter profile names.
func ListProfiles() []string {
	return []string{"antigravity", "claude-code", "codex"}
}
