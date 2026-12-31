//go:build !windows

package acpbridge

import (
	"os/exec"
	"syscall"
	"time"
)

// configureProcessGroup isolates the agent subprocess in its own process group so explicit
// session/cancel or sidecar shutdown sends SIGINT first (with a 2s grace period before SIGKILL)
// to terminate the CLI and all spawned child processes cleanly.
func configureProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		pid := cmd.Process.Pid
		err := syscall.Kill(-pid, syscall.SIGINT)
		time.AfterFunc(2*time.Second, func() {
			_ = syscall.Kill(-pid, syscall.SIGKILL)
		})
		return err
	}
	cmd.WaitDelay = 2500 * time.Millisecond
}

func resolvePlatformCommand(executable string, args []string) (string, []string) {
	return executable, args
}

func platformDefaultEnv(_ []string) []string {
	return nil
}
