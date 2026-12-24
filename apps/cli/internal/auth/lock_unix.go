//go:build !windows

package auth

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"syscall"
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

	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		pm.Unlock()
		return nil, fmt.Errorf("open session lock file: %w", err)
	}

	for {
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX)
		if err == nil {
			break
		}
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		_ = f.Close()
		pm.Unlock()
		return nil, fmt.Errorf("acquire session file lock: %w", err)
	}

	return func() {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		_ = f.Close()
		pm.Unlock()
	}, nil
}
