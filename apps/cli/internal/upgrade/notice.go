package upgrade

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	// UpdateCheckTTL is the 24-hour cache interval between remote update manifest checks.
	UpdateCheckTTL = 24 * time.Hour
	// UpdateCheckTimeout bounds the non-intrusive background check so CLI latency stays low.
	UpdateCheckTimeout = 1200 * time.Millisecond
)

type updateCache struct {
	CheckedAt     time.Time `json:"checked_at"`
	LatestVersion string    `json:"latest_version"`
}

// NoticeOptions configures the non-intrusive 24h cached update notice.
type NoticeOptions struct {
	Command        string
	CurrentVersion string
	ReleaseBaseURL string
	CachePath      string
	ErrOut         io.Writer // Strictly stderr — NEVER stdout!
	HTTPClient     *http.Client
	Now            func() time.Time
	Getenv         func(string) string
}

// ShouldSkipUpdateCheck returns true for commands or env flags where update checks must never run.
func ShouldSkipUpdateCheck(command string, getenv func(string) string) bool {
	if getenv == nil {
		getenv = os.Getenv
	}
	disabled := strings.ToLower(strings.TrimSpace(getenv("EXORIG_NO_UPDATE_CHECK")))
	if disabled == "1" || disabled == "true" || disabled == "yes" {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(command)) {
	case "", "mcp", "version", "--version", "upgrade", "help", "-h", "--help":
		return true
	default:
		return false
	}
}

// MaybePrintUpdateNotice checks the 24h local cache (or performs a <=1.2s manifest check)
// and prints AT MOST ONE dim hint line to opts.ErrOut (stderr ONLY) when a newer release exists.
// It never writes to stdout and silently ignores all network/cache errors.
func MaybePrintUpdateNotice(ctx context.Context, opts NoticeOptions) {
	if opts.ErrOut == nil {
		return
	}
	if ShouldSkipUpdateCheck(opts.Command, opts.Getenv) {
		return
	}
	if strings.TrimSpace(opts.CurrentVersion) == "" {
		return
	}
	// Skip dev builds unless EXORIG_RELEASE_BASE_URL is explicitly configured (e.g. in tests/staging).
	getenv := opts.Getenv
	if getenv == nil {
		getenv = os.Getenv
	}
	if strings.EqualFold(strings.TrimSpace(opts.CurrentVersion), "dev") && strings.TrimSpace(getenv("EXORIG_RELEASE_BASE_URL")) == "" {
		return
	}

	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn().UTC()

	cachePath := opts.CachePath
	if cachePath != "" {
		if cached, ok := readUpdateCache(cachePath); ok && now.Sub(cached.CheckedAt) < UpdateCheckTTL {
			printHintIfNewer(opts.ErrOut, opts.CurrentVersion, cached.LatestVersion)
			return
		}
	}

	checkCtx, cancel := context.WithTimeout(ctx, UpdateCheckTimeout)
	defer cancel()

	client := opts.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: UpdateCheckTimeout}
	}
	manifest, err := FetchManifest(checkCtx, client, opts.ReleaseBaseURL, "")
	if err != nil || manifest == nil || strings.TrimSpace(manifest.Version) == "" {
		return
	}

	if cachePath != "" {
		_ = writeUpdateCache(cachePath, updateCache{
			CheckedAt:     now,
			LatestVersion: manifest.Version,
		})
	}
	printHintIfNewer(opts.ErrOut, opts.CurrentVersion, manifest.Version)
}

func printHintIfNewer(errOut io.Writer, currentVersion, latestVersion string) {
	if !IsNewer(latestVersion, currentVersion) {
		return
	}
	cur := strings.TrimPrefix(strings.TrimSpace(currentVersion), "v")
	lat := strings.TrimPrefix(strings.TrimSpace(latestVersion), "v")
	fmt.Fprintf(errOut, "Update available: exorig v%s -> v%s (run 'exorig upgrade')\n", cur, lat)
}

func readUpdateCache(path string) (updateCache, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return updateCache{}, false
	}
	var c updateCache
	if err := json.Unmarshal(data, &c); err != nil || c.CheckedAt.IsZero() || c.LatestVersion == "" {
		return updateCache{}, false
	}
	return c, true
}

func writeUpdateCache(path string, c updateCache) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
