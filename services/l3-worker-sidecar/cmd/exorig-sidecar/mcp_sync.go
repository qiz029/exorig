package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

const (
	codexManagedMcpBegin = "# BEGIN EXORIG MANAGED REMOTE MCP"
	codexManagedMcpEnd   = "# END EXORIG MANAGED REMOTE MCP"
	exorigMcpProxyMarker = "/api/v1/mcp-proxy/"
)

// RemoteMcpConfig describes a Hub-proxied remote MCP server to configure for local agents.
type RemoteMcpConfig struct {
	Name      string `json:"name"`
	URL       string `json:"url"`
	Transport string `json:"transport,omitempty"`
}

func normalizeRemoteMcpConfigs(servers []RemoteMcpConfig) []RemoteMcpConfig {
	byName := make(map[string]RemoteMcpConfig, len(servers))
	for _, s := range servers {
		name := strings.TrimSpace(s.Name)
		u := strings.TrimSpace(s.URL)
		if name == "" || u == "" || strings.EqualFold(name, "exorig") {
			continue
		}
		byName[name] = RemoteMcpConfig{
			Name:      name,
			URL:       u,
			Transport: strings.TrimSpace(s.Transport),
		}
	}
	names := make([]string, 0, len(byName))
	for n := range byName {
		names = append(names, n)
	}
	sort.Strings(names)
	out := make([]RemoteMcpConfig, 0, len(names))
	for _, n := range names {
		out = append(out, byName[n])
	}
	return out
}

// syncRemoteMcpConfigs idempotently updates both ${homeDir}/.claude.json and
// ${homeDir}/.codex/config.toml with the provided Hub-proxied remote MCP servers.
func syncRemoteMcpConfigs(homeDir string, servers []RemoteMcpConfig, boardToken string) error {
	targetHome := strings.TrimSpace(homeDir)
	if targetHome == "" {
		var err error
		targetHome, err = os.UserHomeDir()
		if err != nil {
			return fmt.Errorf("resolve home dir: %w", err)
		}
	}

	normalized := normalizeRemoteMcpConfigs(servers)
	token := strings.TrimSpace(boardToken)

	claudePath := filepath.Join(targetHome, ".claude.json")
	if err := syncClaudeMcpConfig(claudePath, normalized, token); err != nil {
		return err
	}

	codexPath := filepath.Join(targetHome, ".codex", "config.toml")
	if err := syncCodexMcpConfig(codexPath, normalized); err != nil {
		return err
	}
	return nil
}

func syncClaudeMcpConfig(claudePath string, servers []RemoteMcpConfig, boardToken string) error {
	root := make(map[string]any)

	raw, err := os.ReadFile(claudePath)
	if err != nil {
		if !os.IsNotExist(err) {
			return fmt.Errorf("read %s: %w", claudePath, err)
		}
	} else if len(strings.TrimSpace(string(raw))) > 0 {
		// Fail-soft if .claude.json is malformed: do not clobber user file or abort sync.
		if err := json.Unmarshal(raw, &root); err != nil || root == nil {
			return nil
		}
	}

	var mcpServers map[string]any
	if existing, ok := root["mcpServers"]; ok && existing != nil {
		if m, ok := existing.(map[string]any); ok {
			mcpServers = m
		} else {
			// Fail-soft if mcpServers has unexpected non-object structure.
			return nil
		}
	} else {
		mcpServers = make(map[string]any)
	}

	desired := make(map[string]RemoteMcpConfig, len(servers))
	for _, s := range servers {
		desired[s.Name] = s
	}

	// Prune stale ExoRig-managed proxy entries while preserving mcpServers.exorig
	// and all non-ExoRig user entries.
	for name, val := range mcpServers {
		if strings.EqualFold(name, "exorig") {
			continue
		}
		if _, keep := desired[name]; keep {
			continue
		}
		if isManagedProxyEntry(val) {
			delete(mcpServers, name)
		}
	}

	// Upsert desired remote MCP servers.
	for _, s := range servers {
		entry := map[string]any{
			"type": "http",
			"url":  s.URL,
		}
		if boardToken != "" {
			entry["headers"] = map[string]any{
				"Authorization": "Bearer " + boardToken,
			}
		}
		mcpServers[s.Name] = entry
	}

	root["mcpServers"] = mcpServers

	encoded, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return fmt.Errorf("encode %s: %w", claudePath, err)
	}
	encoded = append(encoded, '\n')
	if err := atomicWriteFile(claudePath, encoded, 0o600); err != nil {
		return fmt.Errorf("write %s: %w", claudePath, err)
	}
	return nil
}

func isManagedProxyEntry(val any) bool {
	m, ok := val.(map[string]any)
	if !ok {
		return false
	}
	u, ok := m["url"].(string)
	if !ok {
		return false
	}
	return strings.Contains(u, exorigMcpProxyMarker)
}

func formatTomlKeySegment(name string) string {
	bare := len(name) > 0
	for _, r := range name {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_') {
			bare = false
			break
		}
	}
	if bare {
		return name
	}
	return strconv.Quote(name)
}

func buildCodexManagedMcpBlock(servers []RemoteMcpConfig) string {
	if len(servers) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString(codexManagedMcpBegin)
	b.WriteByte('\n')
	for i, s := range servers {
		if i > 0 {
			b.WriteByte('\n')
		}
		fmt.Fprintf(&b, "[mcp_servers.%s]\n", formatTomlKeySegment(s.Name))
		fmt.Fprintf(&b, "url = %s\n", strconv.Quote(s.URL))
		b.WriteString("bearer_token_env_var = \"EXORIG_BOARD_TOKEN\"\n")
	}
	b.WriteString(codexManagedMcpEnd)
	return b.String()
}

func syncCodexMcpConfig(codexPath string, servers []RemoteMcpConfig) error {
	existing := ""
	raw, err := os.ReadFile(codexPath)
	if err != nil {
		if !os.IsNotExist(err) {
			return fmt.Errorf("read %s: %w", codexPath, err)
		}
	} else {
		existing = string(raw)
	}

	// Normalize CRLF -> LF for clean marker replacement.
	existing = strings.ReplaceAll(existing, "\r\n", "\n")
	managedBlock := buildCodexManagedMcpBlock(servers)

	updated := replaceCodexManagedSection(existing, managedBlock)
	if err := atomicWriteFile(codexPath, []byte(updated), 0o644); err != nil {
		return fmt.Errorf("write %s: %w", codexPath, err)
	}
	return nil
}

func replaceCodexManagedSection(existing, managedBlock string) string {
	beginIdx := strings.Index(existing, codexManagedMcpBegin)
	endIdx := -1
	if beginIdx >= 0 {
		if relEnd := strings.Index(existing[beginIdx:], codexManagedMcpEnd); relEnd >= 0 {
			endIdx = beginIdx + relEnd + len(codexManagedMcpEnd)
		}
	}

	var before, after string
	if beginIdx >= 0 && endIdx > beginIdx {
		before = existing[:beginIdx]
		after = existing[endIdx:]
	} else {
		before = existing
		after = ""
	}

	beforeTrimmed := strings.TrimRight(before, " \t\n")
	afterTrimmed := strings.TrimLeft(after, " \t\n")

	var parts []string
	if beforeTrimmed != "" {
		parts = append(parts, beforeTrimmed)
	}
	if managedBlock != "" {
		parts = append(parts, managedBlock)
	}
	if afterTrimmed != "" {
		parts = append(parts, afterTrimmed)
	}

	if len(parts) == 0 {
		return ""
	}
	return strings.Join(parts, "\n\n") + "\n"
}
