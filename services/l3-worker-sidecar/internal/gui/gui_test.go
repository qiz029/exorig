package gui

import (
	"context"
	"runtime"
	"strings"
	"testing"
)

func TestControllerCapabilitiesAndExec(t *testing.T) {
	ctrl := NewController()
	caps := ctrl.Capabilities()
	if caps.Platform == "" {
		t.Fatal("expected non-empty platform name")
	}
	if !caps.SupportsSessionLaunch {
		t.Fatal("expected SupportsSessionLaunch to be true")
	}

	// Verify command validation
	if _, err := ctrl.ExecInteractive(context.Background(), ExecRequest{}); err == nil {
		t.Fatal("expected error for empty command")
	}

	// On Unix hosts, run a quick echo command via ExecInteractive
	if runtime.GOOS != "windows" {
		res, err := ctrl.ExecInteractive(context.Background(), ExecRequest{
			Command: "/bin/sh",
			Args:    []string{"-c", "echo exorig-gui-ok"},
		})
		if err != nil {
			t.Fatalf("ExecInteractive failed: %v", err)
		}
		if res.ExitCode != 0 || !strings.Contains(res.Stdout, "exorig-gui-ok") {
			t.Fatalf("unexpected ExecResult: %+v", res)
		}
	}
}
