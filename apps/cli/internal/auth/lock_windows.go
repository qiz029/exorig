//go:build windows

package auth

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

var (
	processLockMu sync.Mutex
	processLocks  = map[string]*sync.Mutex{}
)

func getProcessMutex(lockPath string) *sync.Mutex {
	processLockMu.Lock()
	defer processLockMu.Unlock()
	m, ok := processLocks[lockPath]
	if !ok {
		m = &sync.Mutex{}
		processLocks[lockPath] = m
	}
	return m
}

func acquireSessionLock(lockPath string) (func(), error) {
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o700); err != nil {
		return nil, fmt.Errorf("create session lock dir: %w", err)
	}

	pm := getProcessMutex(lockPath)
	pm.Lock()

	deadline := time.Now().Add(15 * time.Second)
	for {
		f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
		if err == nil {
			return func() {
				_ = f.Close()
				_ = os.Remove(lockPath)
				pm.Unlock()
			}, nil
		}
		if !errors.Is(err, os.ErrExist) {
			pm.Unlock()
			return nil, fmt.Errorf("open session lock file: %w", err)
		}
		// Clean up stale lockfile older than 30s left by a crashed process.
		if info, statErr := os.Stat(lockPath); statErr == nil && time.Since(info.ModTime()) > 30*time.Second {
			_ = os.Remove(lockPath)
			continue
		}
		if time.Now().After(deadline) {
			pm.Unlock()
			return nil, errors.New("timed out waiting for session refresh lock")
		}
		time.Sleep(25 * time.Millisecond)
	}
}
