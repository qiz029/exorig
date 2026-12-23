package gui

import "context"

// ExecRequest describes an interactive or graphical-session process execution request.
type ExecRequest struct {
	Command   string
	Args      []string
	WorkDir   string
	Env       []string
	Display   string // Optional override, e.g. ":0" on X11 or "winsta0\\default" on Windows
	SessionID uint32 // Optional target OS session (e.g., Windows Session 1)
}

// ExecResult reports the outcome of a GUI-session process launch.
type ExecResult struct {
	PID       int
	SessionID uint32
	ExitCode  int
	Stdout    string
	Stderr    string
	Backend   string
}

// CaptureOptions configures screen capture behavior.
type CaptureOptions struct {
	Display string
	Format  string // "png" (default)
}

// CaptureResult holds raw captured image bytes and dimensions.
type CaptureResult struct {
	Format   string
	Width    int
	Height   int
	ImagePNG []byte
	Backend  string
}

// InputEvent represents a synthetic mouse or keyboard input event.
type InputEvent struct {
	Kind   string // "mouse_move", "mouse_click", "key_press", "text"
	X      int
	Y      int
	Button string // "left", "right", "middle"
	Key    string
	Text   string
}

// Capabilities describes the OS-specific GUI primitives exposed by this build.
type Capabilities struct {
	Platform              string
	SupportsSessionLaunch bool
	SupportsScreenCapture bool
	SupportsInputInject   bool
	DefaultDisplay        string
}

// Controller defines OS-specific GUI execution, screen capture, and input injection primitives.
type Controller interface {
	Capabilities() Capabilities
	ExecInteractive(ctx context.Context, req ExecRequest) (ExecResult, error)
	CaptureScreen(ctx context.Context, opts CaptureOptions) (CaptureResult, error)
	InjectInput(ctx context.Context, evt InputEvent) error
}
