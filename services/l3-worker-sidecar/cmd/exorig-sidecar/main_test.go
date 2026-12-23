package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/exorig/l3-worker-sidecar/internal/gui"
)

type stubGuiController struct {
	png []byte
}

func (s stubGuiController) Capabilities() gui.Capabilities {
	return gui.Capabilities{Platform: "stub", SupportsScreenCapture: true}
}

func (s stubGuiController) ExecInteractive(_ context.Context, _ gui.ExecRequest) (gui.ExecResult, error) {
	return gui.ExecResult{ExitCode: 0}, nil
}

func (s stubGuiController) CaptureScreen(_ context.Context, _ gui.CaptureOptions) (gui.CaptureResult, error) {
	return gui.CaptureResult{Format: "png", Width: 1, Height: 1, ImagePNG: s.png, Backend: "stub"}, nil
}

func (s stubGuiController) InjectInput(_ context.Context, _ gui.InputEvent) error {
	return nil
}

func TestParseServeFlagsL1Alignment(t *testing.T) {
	// Default port must be 9443 to align with L1 Security Groups & Packer scripts
	defaultCfg, err := parseServeFlags(nil)
	if err != nil {
		t.Fatalf("parseServeFlags(nil) failed: %v", err)
	}
	if defaultCfg.ListenAddr != ":9443" {
		t.Fatalf("expected default listen :9443, got %q", defaultCfg.ListenAddr)
	}

	// Windows Packer Session 1 launcher invocation
	winCfg, err := parseServeFlags([]string{
		"--mode", "gui-session1",
		"--listen", "0.0.0.0:9443",
		"--workspace", `C:\workspace`,
		"--scratch", `D:\scratch`,
	})
	if err != nil {
		t.Fatalf("parseServeFlags(windows args) failed: %v", err)
	}
	if winCfg.Mode != "gui-session1" || winCfg.ListenAddr != "0.0.0.0:9443" || winCfg.WorkspaceDir != `C:\workspace` || winCfg.ScratchDir != `D:\scratch` {
		t.Fatalf("unexpected winCfg: %+v", winCfg)
	}

	// Linux systemd invocation
	linuxCfg, err := parseServeFlags([]string{
		"--listen", "0.0.0.0:9443",
		"--workspace", "/workspace",
		"--scratch", "/mnt/scratch",
	})
	if err != nil {
		t.Fatalf("parseServeFlags(linux args) failed: %v", err)
	}
	if linuxCfg.WorkspaceDir != "/workspace" || linuxCfg.ScratchDir != "/mnt/scratch" {
		t.Fatalf("unexpected linuxCfg: %+v", linuxCfg)
	}
}

func TestEmergencySnapshotSubcommand(t *testing.T) {
	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "agent-state")
	storageDir := filepath.Join(tmp, "s3-local")
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, "session.json"), []byte(`{"ok":true}`), 0o644); err != nil {
		t.Fatal(err)
	}

	var out bytes.Buffer
	err := runEmergencySnapshot(context.Background(), []string{
		"--reason", "budget-hard-stop",
		"--tenant-id", "tenant-1",
		"--worker-id", "wrk-1",
		"--state-dir", stateDir,
		"--local-dir", storageDir,
		"--bucket", "exorig-state",
		"--seq", "7",
	}, &out)
	if err != nil {
		t.Fatalf("runEmergencySnapshot failed: %v", err)
	}

	var payload struct {
		Status   string `json:"status"`
		Reason   string `json:"reason"`
		Manifest struct {
			NativeArchiveURI string `json:"nativeArchiveUri"`
			HandoffURI       string `json:"handoffUri"`
		} `json:"manifest"`
	}
	if err := json.Unmarshal(out.Bytes(), &payload); err != nil {
		t.Fatalf("invalid json output %q: %v", out.String(), err)
	}
	if payload.Status != "saved" || payload.Reason != "budget-hard-stop" {
		t.Fatalf("unexpected snapshot output: %+v", payload)
	}
	if !strings.Contains(payload.Manifest.NativeArchiveURI, "tenant-1/workers/wrk-1/snapshots/7/state.tar.zst") {
		t.Fatalf("unexpected archive URI: %s", payload.Manifest.NativeArchiveURI)
	}
}

func TestScreenshotAndRecordScreenSubcommands(t *testing.T) {
	stubPNG := []byte{0x89, 0x50, 0x4e, 0x47}
	var b64Out bytes.Buffer
	if err := runScreenshot(context.Background(), []string{"--format", "base64"}, stubGuiController{png: stubPNG}, &b64Out); err != nil {
		t.Fatalf("runScreenshot base64 failed: %v", err)
	}
	decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64Out.String()))
	if err != nil || !bytes.Equal(decoded, stubPNG) {
		t.Fatalf("base64 screenshot mismatch: got %x err=%v", decoded, err)
	}

	var recOut bytes.Buffer
	if err := runRecordScreen(context.Background(), []string{"--seconds", "15", "--output", "s3://exorig-artifacts/rec.mp4"}, &recOut); err != nil {
		t.Fatalf("runRecordScreen failed: %v", err)
	}
	if strings.TrimSpace(recOut.String()) != "s3://exorig-artifacts/rec.mp4" {
		t.Fatalf("unexpected record-screen output: %q", recOut.String())
	}
}
