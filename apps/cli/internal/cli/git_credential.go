package cli

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"strings"

	"github.com/exorig/cli/internal/api"
)

// runGitCredential implements the standard Git credential helper protocol:
//   - `exorig git-credential store` -> silent no-op (zero tokens persisted to disk)
//   - `exorig git-credential erase` -> silent no-op
//   - `exorig git-credential get`   -> exchanges EXORIG_BOARD_TOKEN for an ephemeral read-only
//     fetch credential via POST /api/v1/workers/$EXORIG_WORKER_ID/git-credential and writes
//     `username=...\npassword=...\n` strictly to stdout (never logged or stored).
func runGitCredential(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) == 0 {
		return errors.New("usage: exorig git-credential <get|store|erase>")
	}
	op := strings.ToLower(strings.TrimSpace(args[0]))
	switch op {
	case "store", "erase":
		// Drain stdin cleanly if provided, write nothing to disk.
		_, _ = io.Copy(io.Discard, deps.In)
		return nil
	case "get":
		return runGitCredentialGet(ctx, deps)
	default:
		return fmt.Errorf("unknown git-credential action %q (expected get, store, or erase)", op)
	}
}

func parseGitCredentialInput(r io.Reader) map[string]string {
	attrs := map[string]string{}
	if r == nil {
		return attrs
	}
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		line := strings.TrimRight(sc.Text(), "\r\n")
		if line == "" {
			break
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		k = strings.ToLower(strings.TrimSpace(k))
		v = strings.TrimSpace(v)
		if k != "" && v != "" {
			attrs[k] = v
		}
	}
	return attrs
}

func runGitCredentialGet(ctx context.Context, deps Dependencies) error {
	attrs := parseGitCredentialInput(deps.In)
	workerID := strings.TrimSpace(deps.Getenv("EXORIG_WORKER_ID"))
	if workerID == "" {
		return errors.New("EXORIG_WORKER_ID is required for exorig git-credential get")
	}

	host := attrs["host"]
	repoURL := attrs["url"]
	if repoURL == "" && host != "" {
		proto := attrs["protocol"]
		if proto == "" {
			proto = "https"
		}
		if p := strings.TrimLeft(attrs["path"], "/"); p != "" {
			repoURL = fmt.Sprintf("%s://%s/%s", proto, host, p)
		} else {
			repoURL = fmt.Sprintf("%s://%s", proto, host)
		}
	}

	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	cred, err := client.RequestWorkerGitCredential(ctx, workerID, api.GitCredentialRequest{
		RepoURL:   repoURL,
		Host:      host,
		Operation: "fetch",
	})
	if err != nil {
		return err
	}
	token := strings.TrimSpace(cred.Token)
	if token == "" {
		return errors.New("git-credential response did not contain a token")
	}
	username := strings.TrimSpace(cred.Username)
	if username == "" {
		username = "x-access-token"
	}
	fmt.Fprintf(deps.Out, "username=%s\npassword=%s\n", username, token)
	return nil
}
