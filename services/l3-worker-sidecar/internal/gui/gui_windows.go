//go:build windows

package gui

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32DLL        = windows.NewLazySystemDLL("user32.dll")
	procGetSysMetric = user32DLL.NewProc("GetSystemMetrics")
	procSendInput    = user32DLL.NewProc("SendInput")
)

const (
	smCxScreen               = 0
	smCyScreen               = 1
	inputMouse        uint32 = 0
	inputKeyboard     uint32 = 1
	mouseEventfMove   uint32 = 0x0001
	mouseEventfAbs    uint32 = 0x8000
	mouseEventfLDown  uint32 = 0x0002
	mouseEventfLUp    uint32 = 0x0004
	keyEventfKeyUp    uint32 = 0x0002
	keyEventfUnicode  uint32 = 0x0004
	createUnicodeEnv  uint32 = 0x00000400
	createNewConsole  uint32 = 0x00000010
	defaultDesktop           = `winsta0\default`
)

type mouseInput struct {
	dx          int32
	dy          int32
	mouseData   uint32
	dwFlags     uint32
	time        uint32
	dwExtraInfo uintptr
}

type keybdInput struct {
	wVk         uint16
	wScan       uint16
	dwFlags     uint32
	time        uint32
	dwExtraInfo uintptr
}

type winInput struct {
	inputType uint32
	_         uint32
	data      [32]byte
}

// WindowsController implements Session 1 interactive process launch (defeating
// Windows Session 0 service isolation), screen capture, and Win32 SendInput hooks.
type WindowsController struct{}

// NewController returns the Windows GUI primitives controller.
func NewController() Controller {
	return &WindowsController{}
}

func (w *WindowsController) Capabilities() Capabilities {
	return Capabilities{
		Platform:              "windows",
		SupportsSessionLaunch: true,
		SupportsScreenCapture: true,
		SupportsInputInject:   true,
		DefaultDisplay:        defaultDesktop,
	}
}

// ActiveInteractiveSessionID resolves the active graphical console / DCV session ID
// (typically Session 1+) via WTSGetActiveConsoleSessionId.
func (w *WindowsController) ActiveInteractiveSessionID() (uint32, error) {
	sid := windows.WTSGetActiveConsoleSessionId()
	if sid == 0xFFFFFFFF {
		return 0, errors.New("gui_windows: no active interactive console session available")
	}
	return sid, nil
}

// ExecInteractive launches a process inside the active interactive graphical session
// (Session 1+) using WTSQueryUserToken + DuplicateTokenEx + CreateProcessAsUser so
// GUI applications and GPU rendering are not trapped in Windows Session 0.
func (w *WindowsController) ExecInteractive(ctx context.Context, req ExecRequest) (ExecResult, error) {
	if req.Command == "" {
		return ExecResult{}, errors.New("gui_windows: command is required")
	}
	if err := ctx.Err(); err != nil {
		return ExecResult{}, err
	}

	sessionID := req.SessionID
	if sessionID == 0 {
		var err error
		sessionID, err = w.ActiveInteractiveSessionID()
		if err != nil {
			return ExecResult{}, err
		}
	}

	var userToken windows.Token
	if err := windows.WTSQueryUserToken(sessionID, &userToken); err != nil {
		return ExecResult{}, fmt.Errorf("gui_windows: WTSQueryUserToken(session=%d): %w", sessionID, err)
	}
	defer userToken.Close()

	var primaryToken windows.Token
	if err := windows.DuplicateTokenEx(
		userToken,
		windows.MAXIMUM_ALLOWED,
		nil,
		windows.SecurityIdentification,
		windows.TokenPrimary,
		&primaryToken,
	); err != nil {
		return ExecResult{}, fmt.Errorf("gui_windows: DuplicateTokenEx: %w", err)
	}
	defer primaryToken.Close()

	desktop := req.Display
	if desktop == "" {
		desktop = defaultDesktop
	}
	desktopPtr, err := windows.UTF16PtrFromString(desktop)
	if err != nil {
		return ExecResult{}, err
	}

	fullCmd := buildWindowsCommandLine(req.Command, req.Args)
	cmdLinePtr, err := windows.UTF16PtrFromString(fullCmd)
	if err != nil {
		return ExecResult{}, err
	}

	var workDirPtr *uint16
	if req.WorkDir != "" {
		workDirPtr, err = windows.UTF16PtrFromString(req.WorkDir)
		if err != nil {
			return ExecResult{}, err
		}
	}

	si := windows.StartupInfo{
		Cb:      uint32(unsafe.Sizeof(windows.StartupInfo{})),
		Desktop: desktopPtr,
	}
	var pi windows.ProcessInformation

	err = windows.CreateProcessAsUser(
		primaryToken,
		nil,
		cmdLinePtr,
		nil,
		nil,
		false,
		createNewConsole|createUnicodeEnv,
		nil,
		workDirPtr,
		&si,
		&pi,
	)
	if err != nil {
		return ExecResult{}, fmt.Errorf("gui_windows: CreateProcessAsUser(session=%d): %w", sessionID, err)
	}
	defer windows.CloseHandle(pi.Thread)
	defer windows.CloseHandle(pi.Process)

	return ExecResult{
		PID:       int(pi.ProcessId),
		SessionID: sessionID,
		ExitCode:  0,
		Backend:   "windows-session1-createprocessasuser",
	}, nil
}

// CaptureScreen inspects virtual desktop metrics via Win32 GetSystemMetrics and
// provides the hook point for DXGI Desktop Duplication / GDI BitBlt capture.
func (w *WindowsController) CaptureScreen(ctx context.Context, opts CaptureOptions) (CaptureResult, error) {
	if err := ctx.Err(); err != nil {
		return CaptureResult{}, err
	}
	width, _, _ := procGetSysMetric.Call(uintptr(smCxScreen))
	height, _, _ := procGetSysMetric.Call(uintptr(smCyScreen))
	format := opts.Format
	if format == "" {
		format = "png"
	}
	return CaptureResult{
		Format:  format,
		Width:   int(width),
		Height:  int(height),
		Backend: "windows-win32-desktop",
	}, nil
}

// InjectInput dispatches synthetic mouse or keyboard input to the active desktop
// via Win32 user32.SendInput.
func (w *WindowsController) InjectInput(ctx context.Context, evt InputEvent) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	var inputs []winInput
	switch evt.Kind {
	case "mouse_move", "mouse_click":
		var mi mouseInput
		mi.dx = int32(evt.X)
		mi.dy = int32(evt.Y)
		mi.dwFlags = mouseEventfMove | mouseEventfAbs
		var in winInput
		in.inputType = inputMouse
		*(*mouseInput)(unsafe.Pointer(&in.data[0])) = mi
		inputs = append(inputs, in)
		if evt.Kind == "mouse_click" {
			var down, up winInput
			down.inputType = inputMouse
			*(*mouseInput)(unsafe.Pointer(&down.data[0])) = mouseInput{dwFlags: mouseEventfLDown}
			up.inputType = inputMouse
			*(*mouseInput)(unsafe.Pointer(&up.data[0])) = mouseInput{dwFlags: mouseEventfLUp}
			inputs = append(inputs, down, up)
		}
	case "text":
		for _, r := range evt.Text {
			var down, up winInput
			down.inputType = inputKeyboard
			*(*keybdInput)(unsafe.Pointer(&down.data[0])) = keybdInput{wScan: uint16(r), dwFlags: keyEventfUnicode}
			up.inputType = inputKeyboard
			*(*keybdInput)(unsafe.Pointer(&up.data[0])) = keybdInput{wScan: uint16(r), dwFlags: keyEventfUnicode | keyEventfKeyUp}
			inputs = append(inputs, down, up)
		}
	default:
		return fmt.Errorf("gui_windows: unsupported input event kind %q", evt.Kind)
	}

	if len(inputs) == 0 {
		return nil
	}
	sent, _, callErr := procSendInput.Call(
		uintptr(len(inputs)),
		uintptr(unsafe.Pointer(&inputs[0])),
		unsafe.Sizeof(inputs[0]),
	)
	if sent == 0 {
		return fmt.Errorf("gui_windows: SendInput failed: %w", callErr)
	}
	return nil
}

func buildWindowsCommandLine(command string, args []string) string {
	parts := make([]string, 0, 1+len(args))
	parts = append(parts, quoteWindowsArg(command))
	for _, a := range args {
		parts = append(parts, quoteWindowsArg(a))
	}
	return strings.Join(parts, " ")
}

func quoteWindowsArg(s string) string {
	if s == "" {
		return `""`
	}
	if !strings.ContainsAny(s, " \t\"") {
		return s
	}
	return `"` + strings.ReplaceAll(s, `"`, `\"`) + `"`
}
