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
	// UpdateCheckTTL is the 24-hour cache & notification throttle interval.
	UpdateCheckTTL = 24 * time.Hour
	// UpdateCheckTimeout bounds the non-intrusive background check so CLI latency stays low.
	UpdateCheckTimeout = 1200 * time.Millisecond
)

type updateCache struct {
	CheckedAt      time.Time `json:"checked_at"`
	LatestVersion  string    `json:"latest_version"`
	LastNotifiedAt time.Time `json:"last_notified_at,omitempty"`
}

// NoticeOptions configures the non-intrusive 24h throttled TTY-only update notice.
type NoticeOptions struct {
	Command        string
	CurrentVersion string
	ReleaseBaseURL string
	CachePath      string
	ErrOut         io.Writer // Strictly stderr — NEVER stdout!
	JSONOutput     bool
	IsTTY          func(io.Writer) bool
	HTTPClient     *http.Client
	Now            func() time.Time
	Getenv         func(string) string
}

// DefaultIsTTY reports whether w is an interactive character-device terminal.
func DefaultIsTTY(w io.Writer) bool {
	f, ok := w.(*os.File)
	if !ok || f == nil {
		return false
	}
	fi, err := f.Stat()
	if err != nil {
		return false
	}
	return (fi.Mode() & os.ModeCharDevice) != 0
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

// MaybePrintUpdateNotice prints AT MOST ONE update hint line to opts.ErrOut (stderr ONLY)
// ONLY when:
//  1. opts.JSONOutput is false,
//  2. opts.ErrOut is an interactive TTY (non-TTY / piped / agent calls stay 100% silent), and
//  3. at least 24h have elapsed since last_notified_at persisted in cache.
//
// It never writes to stdout and silently ignores all network/cache errors.
func MaybePrintUpdateNotice(ctx context.Context, opts NoticeOptions) {
	if opts.ErrOut == nil || opts.JSONOutput {
		return
	}
	if ShouldSkipUpdateCheck(opts.Command, opts.Getenv) {
		return
	}
	isTTY := opts.IsTTY
	if isTTY == nil {
		isTTY = DefaultIsTTY
	}
	if !isTTY(opts.ErrOut) {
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
	var cached updateCache
	var hasCache bool
	if cachePath != "" {
		cached, hasCache = readUpdateCache(cachePath)
		// Throttle notifications strictly to at most once every 24h.
		if hasCache && !cached.LastNotifiedAt.IsZero() && now.Sub(cached.LastNotifiedAt) < UpdateCheckTTL {
			return
		}
		if hasCache && now.Sub(cached.CheckedAt) < UpdateCheckTTL {
			if IsNewer(cached.LatestVersion, opts.CurrentVersion) {
				cached.LastNotifiedAt = now
				_ = writeUpdateCache(cachePath, cached)
				printHintIfNewer(opts.ErrOut, opts.CurrentVersion, cached.LatestVersion)
			}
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

	nextCache := updateCache{
		CheckedAt:      now,
		LatestVersion:  manifest.Version,
		LastNotifiedAt: cached.LastNotifiedAt,
	}
	shouldPrint := IsNewer(manifest.Version, opts.CurrentVersion) &&
		(nextCache.LastNotifiedAt.IsZero() || now.Sub(nextCache.LastNotifiedAt) >= UpdateCheckTTL)
	if shouldPrint {
		nextCache.LastNotifiedAt = now
	}
	if cachePath != "" {
		_ = writeUpdateCache(cachePath, nextCache)
	}
	if shouldPrint {
		printHintIfNewer(opts.ErrOut, opts.CurrentVersion, manifest.Version)
	}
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
