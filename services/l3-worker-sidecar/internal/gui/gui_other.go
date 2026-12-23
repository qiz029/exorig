//go:build !windows && !linux

package gui

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"runtime"
)

// FallbackController provides portable process execution for non-Windows/Linux
// developer hosts (such as macOS) so unit tests run cleanly everywhere.
type FallbackController struct{}

// NewController returns the fallback controller on non-Windows/Linux hosts.
func NewController() Controller {
	return &FallbackController{}
}

func (f *FallbackController) Capabilities() Capabilities {
	return Capabilities{
		Platform:              runtime.GOOS + "-headless",
		SupportsSessionLaunch: true,
		SupportsScreenCapture: false,
		SupportsInputInject:   false,
	}
}

func (f *FallbackController) ExecInteractive(ctx context.Context, req ExecRequest) (ExecResult, error) {
	if req.Command == "" {
		return ExecResult{}, errors.New("gui: command is required")
	}
	cmd := exec.CommandContext(ctx, req.Command, req.Args...)
	if req.WorkDir != "" {
		cmd.Dir = req.WorkDir
	}
	if len(req.Env) > 0 {
		cmd.Env = append(cmd.Environ(), req.Env...)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	err := cmd.Run()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return ExecResult{}, fmt.Errorf("gui: exec %q: %w", req.Command, err)
		}
	}

	pid := 0
	if cmd.Process != nil {
		pid = cmd.Process.Pid
	}
	return ExecResult{
		PID:      pid,
		ExitCode: exitCode,
		Stdout:   stdout.String(),
		Stderr:   stderr.String(),
		Backend:  runtime.GOOS + "-fallback",
	}, nil
}

func (f *FallbackController) CaptureScreen(_ context.Context, _ CaptureOptions) (CaptureResult, error) {
	return CaptureResult{}, fmt.Errorf("gui: screen capture not supported on %s host", runtime.GOOS)
}

func (f *FallbackController) InjectInput(_ context.Context, _ InputEvent) error {
	return fmt.Errorf("gui: input injection not supported on %s host", runtime.GOOS)
}
