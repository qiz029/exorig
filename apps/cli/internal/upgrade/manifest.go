package upgrade

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
)

// Artifact describes a single platform release binary in a CLI release manifest.
type Artifact struct {
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

// Manifest matches the release manifest schema hosted at /releases/latest.json
// and /releases/v<version>/manifest.json.
type Manifest struct {
	Version             string              `json:"version"`
	ReleasedAt          string              `json:"released_at"`
	MinSupportedVersion string              `json:"min_supported_version"`
	SkillSHA256         string              `json:"skill_sha256"`
	Notes               string              `json:"notes"`
	Artifacts           map[string]Artifact `json:"artifacts"`
}

// Semver represents a parsed semantic version (major.minor.patch[-prerelease]).
type Semver struct {
	Major      int
	Minor      int
	Patch      int
	Prerelease string
}

// ParseSemver parses "1.2.3", "v1.2.3", or "v1.2.3-rc.1".
func ParseSemver(raw string) (Semver, bool) {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "v")
	if s == "" || strings.EqualFold(s, "dev") {
		return Semver{}, false
	}
	// Strip build metadata (+...)
	if idx := strings.IndexByte(s, '+'); idx >= 0 {
		s = s[:idx]
	}
	var pre string
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		pre = s[idx+1:]
		s = s[:idx]
	}
	parts := strings.Split(s, ".")
	if len(parts) != 3 {
		return Semver{}, false
	}
	maj, err1 := strconv.Atoi(parts[0])
	min, err2 := strconv.Atoi(parts[1])
	pat, err3 := strconv.Atoi(parts[2])
	if err1 != nil || err2 != nil || err3 != nil || maj < 0 || min < 0 || pat < 0 {
		return Semver{}, false
	}
	return Semver{Major: maj, Minor: min, Patch: pat, Prerelease: pre}, true
}

// CompareSemver compares two version strings.
// Returns +1 if a > b, -1 if a < b, 0 if equal.
// "dev" is treated as older than any valid semantic release version so dev builds
// can cleanly upgrade to official releases.
func CompareSemver(a, b string) int {
	sa, okA := ParseSemver(a)
	sb, okB := ParseSemver(b)
	switch {
	case !okA && !okB:
		return strings.Compare(strings.TrimPrefix(strings.TrimSpace(a), "v"), strings.TrimPrefix(strings.TrimSpace(b), "v"))
	case !okA && okB:
		return -1
	case okA && !okB:
		return 1
	}

	if sa.Major != sb.Major {
		if sa.Major > sb.Major {
			return 1
		}
		return -1
	}
	if sa.Minor != sb.Minor {
		if sa.Minor > sb.Minor {
			return 1
		}
		return -1
	}
	if sa.Patch != sb.Patch {
		if sa.Patch > sb.Patch {
			return 1
		}
		return -1
	}
	// Release > prerelease when major.minor.patch match.
	switch {
	case sa.Prerelease == "" && sb.Prerelease == "":
		return 0
	case sa.Prerelease == "" && sb.Prerelease != "":
		return 1
	case sa.Prerelease != "" && sb.Prerelease == "":
		return -1
	default:
		return strings.Compare(sa.Prerelease, sb.Prerelease)
	}
}

// IsNewer reports whether candidate is strictly newer than current.
func IsNewer(candidate, current string) bool {
	return CompareSemver(candidate, current) > 0
}

// ManifestURL builds the release manifest URL for latest or a specific version.
func ManifestURL(releaseBaseURL, targetVersion string) string {
	base := strings.TrimRight(strings.TrimSpace(releaseBaseURL), "/")
	v := strings.TrimPrefix(strings.TrimSpace(targetVersion), "v")
	if v == "" {
		return base + "/releases/latest.json"
	}
	return fmt.Sprintf("%s/releases/v%s/manifest.json", base, v)
}

// FetchManifest downloads and parses a CLI release manifest.
func FetchManifest(ctx context.Context, client *http.Client, releaseBaseURL, targetVersion string) (*Manifest, error) {
	if client == nil {
		client = http.DefaultClient
	}
	u := ManifestURL(releaseBaseURL, targetVersion)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, fmt.Errorf("build manifest request: %w", err)
	}
	req.Header.Set("Accept", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch release manifest %s: %w", u, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("fetch release manifest %s: HTTP %d (%s)", u, resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var m Manifest
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&m); err != nil {
		return nil, fmt.Errorf("decode release manifest %s: %w", u, err)
	}
	if strings.TrimSpace(m.Version) == "" {
		return nil, errors.New("release manifest missing version")
	}
	return &m, nil
}
