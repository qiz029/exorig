package version

import (
	"os"
	"runtime"
	"strings"
)

// Build-time metadata populated via -ldflags "-X github.com/exorig/cli/internal/version.Version=..."
var (
	Version               = "0.1.21"
	Commit                = "none"
	BuiltAt               = "unknown"
	DefaultReleaseBaseURL = "https://app.exorig.dev"
)

// Info describes the compiled CLI binary and its embedded onboarding skill checksum.
type Info struct {
	Version     string `json:"version"`
	Commit      string `json:"commit"`
	BuiltAt     string `json:"built_at"`
	OS          string `json:"os"`
	Arch        string `json:"arch"`
	Platform    string `json:"platform"`
	SkillSHA256 string `json:"skill_sha256"`
}

// Current returns structured build metadata for the running CLI.
func Current(skillSHA256 string) Info {
	return Info{
		Version:     Version,
		Commit:      Commit,
		BuiltAt:     BuiltAt,
		OS:          runtime.GOOS,
		Arch:        runtime.GOARCH,
		Platform:    Platform(),
		SkillSHA256: skillSHA256,
	}
}

// Platform returns GOOS/GOARCH (e.g. "darwin/arm64", "linux/amd64", "windows/amd64").
func Platform() string {
	return runtime.GOOS + "/" + runtime.GOARCH
}

// ReleaseBaseURL resolves the base URL for release manifests and installers,
// respecting EXORIG_RELEASE_BASE_URL if set.
func ReleaseBaseURL(getenv func(string) string) string {
	if getenv == nil {
		getenv = os.Getenv
	}
	if override := strings.TrimSpace(getenv("EXORIG_RELEASE_BASE_URL")); override != "" {
		return strings.TrimRight(override, "/")
	}
	return strings.TrimRight(DefaultReleaseBaseURL, "/")
}
