package workspace

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	// MaxArtifactUploadBytes is the maximum file size allowed for POST /artifacts/upload (200 MiB).
	MaxArtifactUploadBytes int64 = 200 << 20
	// DefaultListDirMaxFiles is the default maximum number of files returned by POST /artifacts/list-dir.
	DefaultListDirMaxFiles = 50
	// MaxListDirFiles is the hard upper bound on files returned by POST /artifacts/list-dir.
	MaxListDirFiles = 100
)

var (
	ErrInvalidArtifactRequest = errors.New("workspace: invalid artifact upload request")
	ErrArtifactPathEscape     = errors.New("workspace: artifact path outside allowed workspace or scratch directories")
	ErrArtifactNotFound       = errors.New("workspace: artifact file not found")
	ErrArtifactIsDirectory    = errors.New("workspace: artifact path is a directory")
	ErrArtifactTooLarge       = errors.New("workspace: artifact file exceeds maximum allowed size")
)

// ArtifactUploadRequest configures streaming a container file to a presigned HTTP PUT URL.
type ArtifactUploadRequest struct {
	Path        string `json:"path"`
	UploadURL   string `json:"upload_url"`
	ContentType string `json:"content_type,omitempty"`
}

// ArtifactUploadResult summarizes a completed artifact upload.
type ArtifactUploadResult struct {
	Status      string `json:"status"`
	Path        string `json:"path"`
	SizeBytes   int64  `json:"size_bytes"`
	ContentType string `json:"content_type"`
}

// ArtifactListDirRequest configures listing uploadable regular files under a container directory.
type ArtifactListDirRequest struct {
	Dir        string   `json:"dir"`
	Extensions []string `json:"extensions,omitempty"`
	MaxFiles   int      `json:"max_files,omitempty"`
}

// ArtifactFileEntry describes one regular file discovered inside a validated container directory.
type ArtifactFileEntry struct {
	Path        string `json:"path"`
	Filename    string `json:"filename"`
	SizeBytes   int64  `json:"size_bytes"`
	ContentType string `json:"content_type"`
}

// ArtifactListDirResult is returned by POST /artifacts/list-dir.
type ArtifactListDirResult struct {
	Dir   string              `json:"dir"`
	Files []ArtifactFileEntry `json:"files"`
}

// ArtifactUploader validates and streams files inside WorkspaceRoot or ScratchRoot to presigned PUT URLs.
type ArtifactUploader struct {
	WorkspaceRoot string
	ScratchRoot   string
	HTTPClient    *http.Client
	MaxBytes      int64
}

// NewArtifactUploader creates an ArtifactUploader restricted to workspaceRoot and scratchRoot.
func NewArtifactUploader(workspaceRoot, scratchRoot string, httpClient *http.Client) *ArtifactUploader {
	return &ArtifactUploader{
		WorkspaceRoot: workspaceRoot,
		ScratchRoot:   scratchRoot,
		HTTPClient:    httpClient,
		MaxBytes:      MaxArtifactUploadBytes,
	}
}

// Upload validates that req.Path resolves (including symlinks) strictly inside WorkspaceRoot
// or ScratchRoot, auto-detects Content-Type when omitted, and streams the file via HTTP PUT
// with an exact Content-Length while redacting any query parameters from error messages.
func (u *ArtifactUploader) Upload(ctx context.Context, req ArtifactUploadRequest) (ArtifactUploadResult, error) {
	rawPath := strings.TrimSpace(req.Path)
	if rawPath == "" || strings.ContainsRune(rawPath, 0) {
		return ArtifactUploadResult{}, fmt.Errorf("%w: path is required", ErrInvalidArtifactRequest)
	}
	rawURL := strings.TrimSpace(req.UploadURL)
	if err := validateArtifactUploadURL(rawURL); err != nil {
		return ArtifactUploadResult{}, fmt.Errorf("%w: %v", ErrInvalidArtifactRequest, err)
	}

	resolvedPath, info, err := u.resolveAndValidatePath(rawPath)
	if err != nil {
		return ArtifactUploadResult{}, err
	}

	maxBytes := u.MaxBytes
	if maxBytes <= 0 {
		maxBytes = MaxArtifactUploadBytes
	}
	if info.Size() > maxBytes {
		return ArtifactUploadResult{}, fmt.Errorf("%w (%d bytes > %d bytes limit)", ErrArtifactTooLarge, info.Size(), maxBytes)
	}

	f, err := os.Open(resolvedPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ArtifactUploadResult{}, ErrArtifactNotFound
		}
		return ArtifactUploadResult{}, fmt.Errorf("workspace: open artifact: %w", err)
	}
	defer f.Close()

	contentType := strings.TrimSpace(req.ContentType)
	if contentType == "" {
		contentType, err = detectArtifactContentType(resolvedPath, f)
		if err != nil {
			return ArtifactUploadResult{}, fmt.Errorf("workspace: detect content type: %w", err)
		}
	}

	client := u.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 5 * time.Minute}
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPut, rawURL, f)
	if err != nil {
		return ArtifactUploadResult{}, fmt.Errorf("workspace: build upload request for %s: %s", redactURLForError(rawURL), scrubURLString(err.Error(), rawURL))
	}
	httpReq.ContentLength = info.Size()
	httpReq.Header.Set("Content-Type", contentType)

	resp, err := client.Do(httpReq)
	if err != nil {
		return ArtifactUploadResult{}, fmt.Errorf("workspace: artifact upload failed (%s): %s", redactURLForError(rawURL), scrubURLString(err.Error(), rawURL))
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		detail := scrubURLString(strings.TrimSpace(string(body)), rawURL)
		if detail != "" {
			return ArtifactUploadResult{}, fmt.Errorf("workspace: artifact upload to %s returned HTTP %d: %s", redactURLForError(rawURL), resp.StatusCode, detail)
		}
		return ArtifactUploadResult{}, fmt.Errorf("workspace: artifact upload to %s returned HTTP %d", redactURLForError(rawURL), resp.StatusCode)
	}

	return ArtifactUploadResult{
		Status:      "uploaded",
		Path:        resolvedPath,
		SizeBytes:   info.Size(),
		ContentType: contentType,
	}, nil
}

type allowedRoot struct {
	abs  string
	real string
}

func (u *ArtifactUploader) allowedRoots() ([]allowedRoot, error) {
	var roots []allowedRoot
	for _, raw := range []string{u.WorkspaceRoot, u.ScratchRoot} {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		abs, err := filepath.Abs(raw)
		if err != nil {
			return nil, fmt.Errorf("workspace: resolve root %q: %w", raw, err)
		}
		abs = filepath.Clean(abs)
		realPath := abs
		if eval, err := filepath.EvalSymlinks(abs); err == nil {
			realPath = filepath.Clean(eval)
		}
		roots = append(roots, allowedRoot{abs: abs, real: realPath})
	}
	if len(roots) == 0 {
		return nil, fmt.Errorf("%w: no workspace or scratch root configured", ErrInvalidArtifactRequest)
	}
	return roots, nil
}

func pathWithinRoot(candidate, root string) bool {
	if candidate == "" || root == "" {
		return false
	}
	rel, err := filepath.Rel(root, candidate)
	if err != nil {
		return false
	}
	return rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

func (u *ArtifactUploader) resolveAndValidatePath(rawPath string) (string, os.FileInfo, error) {
	roots, err := u.allowedRoots()
	if err != nil {
		return "", nil, err
	}

	var candidate string
	if filepath.IsAbs(rawPath) {
		candidate = filepath.Clean(rawPath)
	} else {
		if strings.TrimSpace(u.WorkspaceRoot) == "" {
			return "", nil, fmt.Errorf("%w: workspace root not configured for relative path", ErrInvalidArtifactRequest)
		}
		wsAbs := roots[0].abs
		candidate = filepath.Clean(filepath.Join(wsAbs, filepath.FromSlash(rawPath)))
	}

	// Lexical boundary check first so escaping paths (even non-existent ones like ../../etc/passwd)
	// always fail with 400 ErrArtifactPathEscape instead of leaking 404.
	lexicalOK := false
	for _, root := range roots {
		if candidate == root.abs || candidate == root.real {
			return "", nil, ErrArtifactIsDirectory
		}
		if pathWithinRoot(candidate, root.abs) || pathWithinRoot(candidate, root.real) {
			lexicalOK = true
			break
		}
	}
	if !lexicalOK {
		return "", nil, ErrArtifactPathEscape
	}

	// Verify existence and resolve all symlinks canonically.
	if _, err := os.Lstat(candidate); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", nil, ErrArtifactNotFound
		}
		return "", nil, fmt.Errorf("workspace: stat artifact: %w", err)
	}

	realPath, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", nil, ErrArtifactNotFound
		}
		return "", nil, fmt.Errorf("workspace: resolve artifact symlinks: %w", err)
	}
	realPath = filepath.Clean(realPath)

	canonicalOK := false
	for _, root := range roots {
		if realPath == root.real || realPath == root.abs {
			return "", nil, ErrArtifactIsDirectory
		}
		if pathWithinRoot(realPath, root.real) || pathWithinRoot(realPath, root.abs) {
			canonicalOK = true
			break
		}
	}
	if !canonicalOK {
		return "", nil, ErrArtifactPathEscape
	}

	info, err := os.Stat(realPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", nil, ErrArtifactNotFound
		}
		return "", nil, fmt.Errorf("workspace: stat resolved artifact: %w", err)
	}
	if info.IsDir() {
		return "", nil, ErrArtifactIsDirectory
	}
	if !info.Mode().IsRegular() {
		return "", nil, fmt.Errorf("%w: artifact must be a regular file", ErrInvalidArtifactRequest)
	}

	return realPath, info, nil
}

// ListDir returns metadata for regular files inside dirPath (strictly contained within
// WorkspaceRoot or ScratchRoot after symlink resolution), skipping .git, node_modules,
// symlinks, and files exceeding MaxBytes (default 200 MiB).
func (u *ArtifactUploader) ListDir(dirPath string, allowedExts []string, maxFiles int) (*ArtifactListDirResult, error) {
	rawDir := strings.TrimSpace(dirPath)
	if rawDir == "" || strings.ContainsRune(rawDir, 0) {
		return nil, fmt.Errorf("%w: dir is required", ErrInvalidArtifactRequest)
	}

	realDir, err := u.resolveAndValidateDir(rawDir)
	if err != nil {
		return nil, err
	}

	if maxFiles <= 0 {
		maxFiles = DefaultListDirMaxFiles
	}
	if maxFiles > MaxListDirFiles {
		maxFiles = MaxListDirFiles
	}
	maxBytes := u.MaxBytes
	if maxBytes <= 0 {
		maxBytes = MaxArtifactUploadBytes
	}

	extSet := make(map[string]struct{}, len(allowedExts))
	for _, rawExt := range allowedExts {
		e := strings.ToLower(strings.TrimSpace(rawExt))
		if e == "" {
			continue
		}
		if !strings.HasPrefix(e, ".") {
			e = "." + e
		}
		extSet[e] = struct{}{}
	}

	files := make([]ArtifactFileEntry, 0)
	walkErr := filepath.WalkDir(realDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, os.ErrNotExist) || errors.Is(err, os.ErrPermission) {
				return nil
			}
			return err
		}
		if p == realDir {
			return nil
		}
		if d.IsDir() {
			name := d.Name()
			if name == ".git" || name == "node_modules" {
				return filepath.SkipDir
			}
			return nil
		}
		// Skip symlinks, sockets, FIFOs, and non-regular files to guarantee containment.
		if !d.Type().IsRegular() {
			return nil
		}
		if len(extSet) > 0 {
			if _, ok := extSet[strings.ToLower(filepath.Ext(d.Name()))]; !ok {
				return nil
			}
		}
		info, err := d.Info()
		if err != nil || !info.Mode().IsRegular() {
			return nil
		}
		if info.Size() > maxBytes {
			return nil
		}

		ct := contentTypeByExtension(p)
		if ct == "" {
			if f, openErr := os.Open(p); openErr == nil {
				ct, _ = detectArtifactContentType(p, f)
				_ = f.Close()
			}
			if ct == "" {
				ct = "application/octet-stream"
			}
		}

		files = append(files, ArtifactFileEntry{
			Path:        p,
			Filename:    d.Name(),
			SizeBytes:   info.Size(),
			ContentType: ct,
		})
		if len(files) >= maxFiles {
			return filepath.SkipAll
		}
		return nil
	})
	if walkErr != nil {
		return nil, fmt.Errorf("workspace: list artifact dir: %w", walkErr)
	}

	return &ArtifactListDirResult{
		Dir:   realDir,
		Files: files,
	}, nil
}

func (u *ArtifactUploader) resolveAndValidateDir(rawDir string) (string, error) {
	roots, err := u.allowedRoots()
	if err != nil {
		return "", err
	}

	var candidate string
	if filepath.IsAbs(rawDir) {
		candidate = filepath.Clean(rawDir)
	} else {
		if strings.TrimSpace(u.WorkspaceRoot) == "" {
			return "", fmt.Errorf("%w: workspace root not configured for relative dir", ErrInvalidArtifactRequest)
		}
		candidate = filepath.Clean(filepath.Join(roots[0].abs, filepath.FromSlash(rawDir)))
	}

	lexicalOK := false
	for _, root := range roots {
		if candidate == root.abs || candidate == root.real || pathWithinRoot(candidate, root.abs) || pathWithinRoot(candidate, root.real) {
			lexicalOK = true
			break
		}
	}
	if !lexicalOK {
		return "", ErrArtifactPathEscape
	}

	if _, err := os.Lstat(candidate); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", ErrArtifactNotFound
		}
		return "", fmt.Errorf("workspace: stat artifact dir: %w", err)
	}

	realDir, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", ErrArtifactNotFound
		}
		return "", fmt.Errorf("workspace: resolve artifact dir symlinks: %w", err)
	}
	realDir = filepath.Clean(realDir)

	canonicalOK := false
	for _, root := range roots {
		if realDir == root.real || realDir == root.abs || pathWithinRoot(realDir, root.real) || pathWithinRoot(realDir, root.abs) {
			canonicalOK = true
			break
		}
	}
	if !canonicalOK {
		return "", ErrArtifactPathEscape
	}

	info, err := os.Stat(realDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", ErrArtifactNotFound
		}
		return "", fmt.Errorf("workspace: stat resolved artifact dir: %w", err)
	}
	if !info.IsDir() {
		return "", fmt.Errorf("%w: path is not a directory", ErrInvalidArtifactRequest)
	}
	return realDir, nil
}

func contentTypeByExtension(filePath string) string {
	switch strings.ToLower(filepath.Ext(filePath)) {
	case ".glb":
		return "model/gltf-binary"
	case ".gltf":
		return "model/gltf+json"
	case ".mp4":
		return "video/mp4"
	case ".webm":
		return "video/webm"
	case ".mov":
		return "video/quicktime"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	case ".svg":
		return "image/svg+xml"
	case ".json":
		return "application/json"
	case ".txt", ".log":
		return "text/plain; charset=utf-8"
	case ".md":
		return "text/markdown; charset=utf-8"
	case ".csv":
		return "text/csv; charset=utf-8"
	default:
		return ""
	}
}

func detectArtifactContentType(filePath string, f *os.File) (string, error) {
	if ct := contentTypeByExtension(filePath); ct != "" {
		return ct, nil
	}

	var buf [512]byte
	n, err := f.Read(buf[:])
	if err != nil && !errors.Is(err, io.EOF) {
		return "", err
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	if n == 0 {
		return "application/octet-stream", nil
	}
	detected := http.DetectContentType(buf[:n])
	if detected == "" {
		return "application/octet-stream", nil
	}
	return detected, nil
}

func validateArtifactUploadURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return errors.New("upload_url must be a valid http(s) URL")
	}
	if !strings.EqualFold(u.Scheme, "http") && !strings.EqualFold(u.Scheme, "https") {
		return fmt.Errorf("unsupported upload_url scheme %q", u.Scheme)
	}
	return nil
}

// redactURLForError strips query parameters, fragments, and userinfo from a presigned URL
// so signatures and temporary credentials are never written to logs or error responses.
func redactURLForError(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return "[REDACTED_URL]"
	}
	u.RawQuery = ""
	u.Fragment = ""
	u.User = nil
	return u.String()
}

func scrubURLString(msg, rawURL string) string {
	if msg == "" || rawURL == "" {
		return msg
	}
	redacted := redactURLForError(rawURL)
	out := strings.ReplaceAll(msg, rawURL, redacted)
	if u, err := url.Parse(rawURL); err == nil {
		if u.RawQuery != "" {
			out = strings.ReplaceAll(out, "?"+u.RawQuery, "")
			out = strings.ReplaceAll(out, u.RawQuery, "[REDACTED_QUERY]")
		}
		if u.User != nil {
			out = strings.ReplaceAll(out, u.User.String(), "[REDACTED_USER]")
		}
	}
	return out
}
