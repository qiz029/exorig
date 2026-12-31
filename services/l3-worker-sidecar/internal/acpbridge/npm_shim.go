package acpbridge

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var npmCmdScriptPattern = regexp.MustCompile(`(?i)["']?(?:%~?dp0%?[\\/]?|\.\.[\\/])?([^"'\r\n%]+?\.(?:m?js|cjs))["']?`)

// parseNpmCmdShim inspects a Windows npm-generated .cmd/.bat wrapper script and
// extracts the underlying Node.js entrypoint script path so we can invoke
// `node.exe <script.js> <args...>` directly without passing prompts through cmd.exe
// (which corrupts/truncates multiline prompts and shell metacharacters like &, |, %).
func parseNpmCmdShim(cmdContent, cmdDir string) (string, bool) {
	if strings.TrimSpace(cmdContent) == "" || strings.TrimSpace(cmdDir) == "" {
		return "", false
	}
	lower := strings.ToLower(cmdContent)
	if !strings.Contains(lower, "node") && !strings.Contains(lower, "%_prog%") {
		return "", false
	}

	for _, rawLine := range strings.Split(cmdContent, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(strings.ToLower(line), "rem ") || strings.HasPrefix(line, "::") {
			continue
		}
		if !strings.Contains(line, "%*") {
			continue
		}
		matches := npmCmdScriptPattern.FindAllStringSubmatch(line, -1)
		for _, m := range matches {
			if len(m) < 2 {
				continue
			}
			rel := strings.TrimSpace(m[1])
			rel = strings.TrimPrefix(rel, `\`)
			rel = strings.TrimPrefix(rel, `/`)
			if rel == "" {
				continue
			}
			// Normalize Windows backslashes so filepath.Join works uniformly across OSes in tests.
			relNative := filepath.FromSlash(strings.ReplaceAll(rel, `\`, "/"))
			candidate := filepath.Clean(filepath.Join(cmdDir, relNative))
			return candidate, true
		}
	}
	return "", false
}

// resolveShimTarget resolves an npm .cmd/.bat shim file to (nodeExecutable, scriptPath)
// when the referenced JS entrypoint exists on disk.
func resolveShimTarget(cmdPath string, lookPath func(string) (string, error)) (string, string, bool) {
	ext := strings.ToLower(filepath.Ext(cmdPath))
	if ext != ".cmd" && ext != ".bat" {
		return "", "", false
	}
	raw, err := os.ReadFile(cmdPath)
	if err != nil {
		return "", "", false
	}
	scriptPath, ok := parseNpmCmdShim(string(raw), filepath.Dir(cmdPath))
	if !ok {
		return "", "", false
	}
	if _, err := os.Stat(scriptPath); err != nil {
		return "", "", false
	}
	nodeBin := "node"
	if lookPath != nil {
		if resolvedNode, err := lookPath("node"); err == nil && resolvedNode != "" {
			nodeBin = resolvedNode
		}
	}
	return nodeBin, scriptPath, true
}
