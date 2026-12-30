package api

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type assetFile struct {
	Headers map[string]string `json:"headers,omitempty"`
	Path    string            `json:"path"`
	SHA     string            `json:"sha256"`
	Size    int64             `json:"size"`
	Role    string            `json:"role,omitempty"`
	Upload  string            `json:"upload_url,omitempty"`
	URL     string            `json:"url,omitempty"`
	Inline  bool              `json:"inline,omitempty"`
}
type assetTransfer struct {
	ID      string      `json:"id"`
	Version int         `json:"version"`
	Files   []assetFile `json:"files"`
}

const assetAPI = "/api/v1/assets/"

// Asset runs the same operation for CLI and MCP. Local paths never leave the worker.
func (c *Client) Asset(ctx context.Context, action string, input map[string]any) (any, error) {
	b := maps.Clone(input)
	if b == nil {
		b = map[string]any{}
	}
	src, _ := b["source"].(string)
	dest, _ := b["destination"].(string)
	delete(b, "source")
	delete(b, "destination")
	switch action {
	case "promote":
		worker, _ := b["worker_id"].(string)
		filename, _ := b["filename"].(string)
		if worker == "" || filename == "" || !filepath.IsLocal(filename) || filepath.Base(filename) != filename {
			return nil, errors.New("worker_id and artifact filename required")
		}
		res, err := c.ListWorkerArtifacts(ctx, worker)
		if err != nil {
			return nil, err
		}
		dir, err := os.MkdirTemp("", "exorig-promote-*")
		if err != nil {
			return nil, err
		}
		defer os.RemoveAll(dir)
		src = ""
		for _, item := range res.Artifacts {
			if item.Filename == filename {
				src = filepath.Join(dir, filename)
				if err = fetchAsset(ctx, assetFile{URL: item.PreviewURL, Size: item.SizeBytes}, src); err != nil {
					return nil, err
				}
				b["provenance"] = map[string]any{"artifact_key": item.Key, "worker_id": worker}
				break
			}
		}
		if src == "" {
			return nil, errors.New("artifact not found")
		}
		fallthrough
	case "upload", "publish_version":
		if action == "publish_version" && (b["id"] == nil || b["version"] == nil) {
			return nil, errors.New("id and current version required")
		}
		if err := c.prepareAsset(ctx, b, src); err != nil {
			return nil, err
		}
		action = "publish"
	case "download":
		if dest == "" {
			return nil, errors.New("new destination directory required")
		}
		dest = filepath.Clean(dest)
		if _, err := os.Lstat(dest); err == nil {
			return nil, errors.New("destination already exists")
		} else if !os.IsNotExist(err) {
			return nil, err
		}
		var r assetTransfer
		if err := c.doJSON(ctx, "POST", assetAPI+action, b, &r); err != nil {
			return nil, err
		}
		if len(r.Files) == 0 {
			return nil, errors.New("empty asset manifest")
		}
		parent := filepath.Dir(dest)
		if err := os.MkdirAll(parent, 0755); err != nil {
			return nil, err
		}
		// Keep incomplete or corrupt packages outside the requested path.
		temp, err := os.MkdirTemp(parent, ".exorig-asset-*")
		if err != nil {
			return nil, err
		}
		defer os.RemoveAll(temp)
		err = transferFiles(ctx, r.Files, func(ctx context.Context, f assetFile) error {
			local, err := filepath.Localize(f.Path)
			if err != nil || !filepath.IsLocal(local) || strings.ContainsAny(f.Path, "\\:") || len(f.SHA) != 64 || f.Size < 0 || f.Size > 5_000_000_000 {
				return errors.New("invalid file manifest")
			}
			target := filepath.Join(temp, local)
			if err = os.MkdirAll(filepath.Dir(target), 0755); err != nil {
				return err
			}
			return fetchAsset(ctx, f, target)
		})
		if err != nil {
			return nil, err
		}
		if err = os.Rename(temp, dest); err != nil {
			return nil, err
		}
		return map[string]any{"id": r.ID, "version": r.Version, "destination": dest, "file_count": len(r.Files)}, nil
	case "search", "get", "preview", "update", "collections", "next", "claim", "release", "usage", "policy":
	default:
		return nil, errors.New("unknown asset action")
	}
	var result any
	err := c.doJSON(ctx, http.MethodPost, assetAPI+action, b, &result)
	return result, err
}

func (c *Client) prepareAsset(ctx context.Context, b map[string]any, src string) error {
	if src == "" {
		return errors.New("source file or directory required")
	}
	files := []assetFile{}
	paths := map[string]string{}
	roles, _ := b["roles"].(map[string]any)
	delete(b, "roles")
	err := filepath.WalkDir(src, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("unsupported file or symlink: %s", path)
		}
		if info.Size() > 5_000_000_000 {
			return fmt.Errorf("file exceeds 5 GB: %s", path)
		}
		if len(files) >= 1000 {
			return errors.New("over 1000 files, archive the package first")
		}
		name, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		if name == "." {
			name = filepath.Base(src)
		}
		name = filepath.ToSlash(name)
		in, err := os.Open(path)
		if err != nil {
			return err
		}
		defer in.Close()
		h := sha256.New()
		size, err := io.Copy(h, in)
		if err != nil {
			return err
		}
		digest := hex.EncodeToString(h.Sum(nil))
		role, _ := roles[name].(string)
		files = append(files, assetFile{Path: name, SHA: digest, Size: size, Role: role})
		paths[digest] = path
		return nil
	})
	if err != nil {
		return err
	}
	b["files"] = files
	var r assetTransfer
	if err = c.doJSON(ctx, "POST", assetAPI+"prepare", b, &r); err != nil {
		return err
	}
	inline := map[string]string{}
	var remote []assetFile
	var total int64
	for _, f := range r.Files {
		path, ok := paths[f.SHA]
		if !ok {
			return errors.New("unexpected upload digest")
		}
		if f.Inline {
			total += f.Size
			if total > 32<<20 {
				return errors.New("local memory mode supports packages up to 32 MiB")
			}
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			inline[f.SHA] = base64.StdEncoding.EncodeToString(data)
		} else {
			remote = append(remote, f)
		}
	}
	if len(inline) > 0 {
		b["inline"] = inline
	}
	return transferFiles(ctx, remote, func(ctx context.Context, f assetFile) error { return putAsset(ctx, f, paths[f.SHA]) })
}

func transferFiles(ctx context.Context, files []assetFile, fn func(context.Context, assetFile) error) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	results := make(chan error, len(files))
	queue := make(chan assetFile, len(files))
	for _, file := range files {
		queue <- file
	}
	close(queue)
	for range min(6, len(files)) {
		go func() {
			for f := range queue {
				if ctx.Err() != nil {
					results <- ctx.Err()
					continue
				}
				results <- fn(ctx, f)
			}
		}()
	}
	var first error
	for range files {
		if err := <-results; err != nil && first == nil {
			first = err
			cancel()
		}
	}
	return first
}

var assetHTTP = &http.Client{Timeout: 2 * time.Hour}

func putAsset(ctx context.Context, f assetFile, path string) error {
	in, err := os.Open(path)
	if err != nil {
		return err
	}
	defer in.Close()
	req, err := http.NewRequestWithContext(ctx, "PUT", f.Upload, in)
	if err != nil {
		return err
	}
	for k, v := range f.Headers {
		if k != "x-amz-checksum-sha256" && k != "x-amz-sdk-checksum-algorithm" {
			return errors.New("unexpected storage header")
		}
		req.Header.Set(k, v)
	}
	req.ContentLength = f.Size
	if f.Size == 0 {
		req.Body = http.NoBody
	}
	resp, err := assetHTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("upload %s: %s", f.Path, resp.Status)
	}
	return nil
}
func fetchAsset(ctx context.Context, f assetFile, target string) error {
	var reader io.Reader
	if strings.HasPrefix(f.URL, "data:") {
		_, data, _ := strings.Cut(f.URL, ",")
		reader = base64.NewDecoder(base64.StdEncoding, strings.NewReader(data))
	} else {
		req, err := http.NewRequestWithContext(ctx, "GET", f.URL, nil)
		if err != nil {
			return err
		}
		resp, err := assetHTTP.Do(req)
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 {
			return fmt.Errorf("download %s: %s", f.Path, resp.Status)
		}
		reader = resp.Body
	}
	out, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0644)
	if err != nil {
		return err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(out, h), io.LimitReader(reader, f.Size+1))
	closeErr := out.Close()
	if err == nil {
		err = closeErr
	}
	if err == nil && (n != f.Size || (f.SHA != "" && hex.EncodeToString(h.Sum(nil)) != f.SHA)) {
		err = fmt.Errorf("integrity check failed: %s", f.Path)
	}
	if err != nil {
		os.Remove(target)
	}
	return err
}
