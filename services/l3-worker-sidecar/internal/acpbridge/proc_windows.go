//go:build windows

package acpbridge

import (
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

func configureProcessGroup(cmd *exec.Cmd) {
	cmd.WaitDelay = 2 * time.Second
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		// Terminate the full Windows process tree (e.g. node -> child tools) cleanly on cancel/steer.
		if err := exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(cmd.Process.Pid)).Run(); err == nil {
			return nil
		}
		return cmd.Process.Kill()
	}
}

func resolvePlatformCommand(executable string, args []string) (string, []string) {
	resolved, err := exec.LookPath(executable)
	if err != nil {
		return executable, args
	}
	if nodeBin, scriptPath, ok := resolveShimTarget(resolved, exec.LookPath); ok {
		nextArgs := make([]string, 0, len(args)+1)
		nextArgs = append(nextArgs, scriptPath)
		nextArgs = append(nextArgs, args...)
		return nodeBin, nextArgs
	}
	return resolved, args
}

func platformDefaultEnv(existing []string) []string {
	hasKey := func(target string) bool {
		prefix := strings.ToUpper(target) + "="
		for _, kv := range existing {
			if strings.HasPrefix(strings.ToUpper(kv), prefix) {
				if _, val, ok := strings.Cut(kv, "="); ok && strings.TrimSpace(val) != "" {
					return true
				}
			}
		}
		return false
	}

	var extra []string
	// Claude Code on Windows requires CLAUDE_CODE_GIT_BASH_PATH pointing to Git for Windows bash.exe.
	if !hasKey("CLAUDE_CODE_GIT_BASH_PATH") {
		candidates := []string{
			`C:\Program Files\Git\bin\bash.exe`,
			`C:\Program Files\Git\usr\bin\bash.exe`,
			`C:\Program Files (x86)\Git\bin\bash.exe`,
		}
		for _, c := range candidates {
			if _, err := os.Stat(c); err == nil {
				extra = append(extra, "CLAUDE_CODE_GIT_BASH_PATH="+c)
				break
			}
		}
	}
	return extra
}
