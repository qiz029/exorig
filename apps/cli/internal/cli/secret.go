package cli

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
)

// ReadSecret reads a secret line from in without echoing when in is a terminal.
// It never echoes the secret value in any prompt or error message.
func ReadSecret(in io.Reader, errOut io.Writer, prompt string) (string, error) {
	if in == nil {
		in = os.Stdin
	}
	if errOut == nil {
		errOut = io.Discard
	}

	isTTY := false
	if f, ok := in.(*os.File); ok {
		if info, err := f.Stat(); err == nil && (info.Mode()&os.ModeCharDevice) != 0 {
			isTTY = true
		}
	}

	if isTTY {
		fmt.Fprint(errOut, prompt)
		if runtime.GOOS != "windows" {
			setTTYEcho(false)
			defer func() {
				setTTYEcho(true)
				fmt.Fprintln(errOut)
			}()
		}
	}

	reader := bufio.NewReader(in)
	line, err := reader.ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return "", fmt.Errorf("read secret from stdin: %w", err)
	}
	secret := strings.TrimSpace(line)
	if secret == "" {
		return "", errors.New("API key must not be empty")
	}
	return secret, nil
}

func setTTYEcho(enabled bool) {
	arg := "-echo"
	if enabled {
		arg = "echo"
	}
	cmd := exec.Command("stty", arg)
	cmd.Stdin = os.Stdin
	_ = cmd.Run()
}
