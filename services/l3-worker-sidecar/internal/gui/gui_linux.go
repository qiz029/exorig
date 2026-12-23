//go:build linux

package gui

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
)

// LinuxController implements headless / X11 / Wayland process execution,
// screen capture, and input injection hooks on Linux worker hosts.
type LinuxController struct{}

// NewController returns the Linux GUI/headless primitives controller.
func NewController() Controller {
	return &LinuxController{}
}

func (l *LinuxController) detectBackend() (backend string, display string) {
	if wd := os.Getenv("WAYLAND_DISPLAY"); wd != "" {
		return "wayland", wd
	}
	if d := os.Getenv("DISPLAY"); d != "" {
		return "x11", d
	}
	return "headless", ""
}

func (l *LinuxController) Capabilities() Capabilities {
	backend, display := l.detectBackend()
	hasDisplay := backend != "headless"
	return Capabilities{
		Platform:              "linux-" + backend,
		SupportsSessionLaunch: true,
		SupportsScreenCapture: hasDisplay,
		SupportsInputInject:   hasDisplay,
		DefaultDisplay:        display,
	}
}

// ExecInteractive executes a command wired to the configured X11/Wayland display
// (or headless shell when no display server is present).
func (l *LinuxController) ExecInteractive(ctx context.Context, req ExecRequest) (ExecResult, error) {
	if req.Command == "" {
		return ExecResult{}, errors.New("gui_linux: command is required")
	}

	backend, detectedDisplay := l.detectBackend()
	cmd := exec.CommandContext(ctx, req.Command, req.Args...)
	if req.WorkDir != "" {
		cmd.Dir = req.WorkDir
	}

	env := append([]string(nil), os.Environ()...)
	env = append(env, req.Env...)
	targetDisplay := req.Display
	if targetDisplay == "" {
		targetDisplay = detectedDisplay
	}
	if targetDisplay != "" {
		if backend == "wayland" {
			env = append(env, "WAYLAND_DISPLAY="+targetDisplay)
		} else {
			env = append(env, "DISPLAY="+targetDisplay)
		}
	}
	cmd.Env = env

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
			return ExecResult{}, fmt.Errorf("gui_linux: exec %q: %w", req.Command, err)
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
		Backend:  "linux-" + backend,
	}, nil
}

// CaptureScreen captures the active X11/Wayland display using grim (Wayland) or
// ImageMagick import (X11) when available.
func (l *LinuxController) CaptureScreen(ctx context.Context, opts CaptureOptions) (CaptureResult, error) {
	backend, display := l.detectBackend()
	if opts.Display != "" {
		display = opts.Display
	}
	if backend == "headless" && display == "" {
		return CaptureResult{}, errors.New("gui_linux: screen capture unavailable in headless mode (DISPLAY/WAYLAND_DISPLAY unset)")
	}

	var cmd *exec.Cmd
	if backend == "wayland" {
		cmd = exec.CommandContext(ctx, "grim", "-")
	} else {
		cmd = exec.CommandContext(ctx, "import", "-window", "root", "png:-")
		cmd.Env = append(os.Environ(), "DISPLAY="+display)
	}

	var out bytes.Buffer
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		return CaptureResult{}, fmt.Errorf("gui_linux: screen capture via %s failed: %w", backend, err)
	}

	return CaptureResult{
		Format:   "png",
		ImagePNG: out.Bytes(),
		Backend:  "linux-" + backend,
	}, nil
}

// InjectInput dispatches mouse/keyboard events via xdotool (X11) or ydotool (Wayland).
func (l *LinuxController) InjectInput(ctx context.Context, evt InputEvent) error {
	backend, display := l.detectBackend()
	if backend == "headless" {
		return errors.New("gui_linux: input injection unavailable in headless mode")
	}

	tool := "xdotool"
	if backend == "wayland" {
		tool = "ydotool"
	}

	var args []string
	switch evt.Kind {
	case "mouse_move":
		args = []string{"mousemove", strconv.Itoa(evt.X), strconv.Itoa(evt.Y)}
	case "mouse_click":
		btn := "1"
		if evt.Button == "right" {
			btn = "3"
		} else if evt.Button == "middle" {
			btn = "2"
		}
		args = []string{"mousemove", strconv.Itoa(evt.X), strconv.Itoa(evt.Y), "click", btn}
	case "text":
		args = []string{"type", "--", evt.Text}
	case "key_press":
		args = []string{"key", evt.Key}
	default:
		return fmt.Errorf("gui_linux: unsupported input kind %q", evt.Kind)
	}

	cmd := exec.CommandContext(ctx, tool, args...)
	if backend == "x11" && display != "" {
		cmd.Env = append(os.Environ(), "DISPLAY="+display)
	}
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("gui_linux: %s %v failed: %w", tool, args, err)
	}
	return nil
}
