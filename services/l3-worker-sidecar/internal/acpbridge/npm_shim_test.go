package acpbridge

import (
	"os"
	"path/filepath"
	"testing"
)

func TestParseNpmCmdShim_ClaudeAndCodex(t *testing.T) {
	claudeCmd := `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\@anthropic-ai\claude-code\cli.js" %*
`
	tmpDir := t.TempDir()
	claudeScript := filepath.Join(tmpDir, "node_modules", "@anthropic-ai", "claude-code", "cli.js")
	if err := os.MkdirAll(filepath.Dir(claudeScript), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(claudeScript, []byte("// claude"), 0o644); err != nil {
		t.Fatalf("write script: %v", err)
	}
	cmdPath := filepath.Join(tmpDir, "claude.cmd")
	if err := os.WriteFile(cmdPath, []byte(claudeCmd), 0o644); err != nil {
		t.Fatalf("write cmd: %v", err)
	}

	nodeBin, resolvedScript, ok := resolveShimTarget(cmdPath, func(name string) (string, error) {
		if name == "node" {
			return `C:\Program Files\nodejs\node.exe`, nil
		}
		return name, nil
	})
	if !ok {
		t.Fatalf("expected resolveShimTarget to resolve claude.cmd")
	}
	if nodeBin != `C:\Program Files\nodejs\node.exe` {
		t.Fatalf("unexpected nodeBin: %q", nodeBin)
	}
	if resolvedScript != claudeScript {
		t.Fatalf("expected %q, got %q", claudeScript, resolvedScript)
	}

	codexCmd := `@ECHO off
"%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*
`
	codexScript := filepath.Join(tmpDir, "node_modules", "@openai", "codex", "bin", "codex.js")
	if err := os.MkdirAll(filepath.Dir(codexScript), 0o755); err != nil {
		t.Fatalf("mkdir codex: %v", err)
	}
	if err := os.WriteFile(codexScript, []byte("// codex"), 0o644); err != nil {
		t.Fatalf("write codex script: %v", err)
	}
	codexCmdPath := filepath.Join(tmpDir, "codex.cmd")
	if err := os.WriteFile(codexCmdPath, []byte(codexCmd), 0o644); err != nil {
		t.Fatalf("write codex cmd: %v", err)
	}
	_, resolvedCodex, ok := resolveShimTarget(codexCmdPath, nil)
	if !ok || resolvedCodex != codexScript {
		t.Fatalf("expected codex shim to resolve to %q, got ok=%v path=%q", codexScript, ok, resolvedCodex)
	}

	// Non-.cmd binaries must not be rewritten.
	exePath := filepath.Join(tmpDir, "claude.exe")
	if err := os.WriteFile(exePath, []byte("MZ"), 0o644); err != nil {
		t.Fatalf("write exe: %v", err)
	}
	if _, _, ok := resolveShimTarget(exePath, nil); ok {
		t.Fatalf("expected .exe not to be treated as npm cmd shim")
	}
}
