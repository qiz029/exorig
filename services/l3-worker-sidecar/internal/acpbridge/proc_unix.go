//go:build !windows

package acpbridge

import (
	"os/exec"
	"syscall"
	"time"
)

// configureProcessGroup isolates the agent subprocess in its own process group so explicit
// session/cancel or sidecar shutdown terminates the CLI and all spawned child processes cleanly.
func configureProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	cmd.WaitDelay = 2 * time.Second
}
