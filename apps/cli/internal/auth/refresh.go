package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/exorig/cli/internal/config"
)

// RefreshOptions configures silent OAuth2 / WorkOS refresh token rotation.
type RefreshOptions struct {
	HTTPClient       *http.Client
	WorkOSAPIBaseURL string
	Now              func() time.Time
}

// RefreshSession exchanges the session's refresh_token for fresh access/id/refresh tokens
// while preserving tenant, authority, client_id, API URL, auth provider, and flow metadata.
func RefreshSession(ctx context.Context, sess *config.Session, opts RefreshOptions) (*config.Session, error) {
	if sess == nil {
		return nil, errors.New("session is nil")
	}
	if strings.TrimSpace(sess.RefreshToken) == "" {
		return nil, errors.New("no refresh_token stored in session")
	}
	if strings.TrimSpace(sess.ClientID) == "" {
		return nil, errors.New("session is missing oidc_client_id")
	}

	httpClient := opts.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 20 * time.Second}
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	provider := strings.ToLower(strings.TrimSpace(sess.AuthProvider))
	if provider == "" {
		provider = config.ResolveAuthProvider("", sess.Authority)
	}

	var (
		req *http.Request
		err error
	)
	if provider == config.AuthProviderWorkOS {
		baseURL := strings.TrimRight(strings.TrimSpace(opts.WorkOSAPIBaseURL), "/")
		if baseURL == "" {
			baseURL = strings.TrimRight(strings.TrimSpace(os.Getenv("EXORIG_WORKOS_API_URL")), "/")
		}
		if baseURL == "" {
			baseURL = config.DefaultWorkOSAPIBaseURL
		}
		payload, merr := json.Marshal(map[string]string{
			"grant_type":    "refresh_token",
			"client_id":     sess.ClientID,
			"refresh_token": sess.RefreshToken,
		})
		if merr != nil {
			return nil, fmt.Errorf("encode WorkOS refresh request: %w", merr)
		}
		req, err = http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/user_management/authenticate", bytes.NewReader(payload))
		if err != nil {
			return nil, fmt.Errorf("build WorkOS refresh request: %w", err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
	} else {
		meta, derr := DiscoverMetadata(ctx, httpClient, sess.Authority)
		if derr != nil {
			return nil, fmt.Errorf("discover OIDC metadata for refresh: %w", derr)
		}
		form := url.Values{
			"grant_type":    {"refresh_token"},
			"client_id":     {sess.ClientID},
			"refresh_token": {sess.RefreshToken},
		}
		req, err = http.NewRequestWithContext(ctx, http.MethodPost, meta.TokenEndpoint, strings.NewReader(form.Encode()))
		if err != nil {
			return nil, fmt.Errorf("build OIDC refresh request: %w", err)
		}
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Header.Set("Accept", "application/json")
	}

	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("refresh token request failed: %w", err)
	}
	defer resp.Body.Close()

	bodyBytes, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, fmt.Errorf("read refresh response: %w", err)
	}

	var tok TokenResponse
	_ = json.Unmarshal(bodyBytes, &tok)

	if resp.StatusCode != http.StatusOK || tok.AccessToken == "" {
		detail := strings.TrimSpace(tok.errorCode() + " " + tok.errorDetail())
		if detail == "" {
			detail = strings.TrimSpace(string(bodyBytes))
		}
		return nil, fmt.Errorf("refresh endpoint returned %d: %s", resp.StatusCode, detail)
	}

	merged := mergeRefreshedSession(sess, &tok, provider, nowFn())
	return merged, nil
}

func mergeRefreshedSession(prev *config.Session, tok *TokenResponse, provider string, now time.Time) *config.Session {
	accessClaims := DecodeJWTClaims(tok.AccessToken)
	idClaims := map[string]any{}
	if tok.IDToken != "" {
		idClaims = DecodeJWTClaims(tok.IDToken)
	}
	claims := map[string]any{}
	for k, v := range accessClaims {
		claims[k] = v
	}
	for k, v := range idClaims {
		claims[k] = v
	}

	next := *prev
	next.AccessToken = tok.AccessToken
	if tok.IDToken != "" {
		next.IDToken = tok.IDToken
	}
	if tok.RefreshToken != "" {
		next.RefreshToken = tok.RefreshToken
	}
	if tok.TokenType != "" {
		next.TokenType = tok.TokenType
	} else if next.TokenType == "" {
		next.TokenType = "Bearer"
	}
	next.AuthProvider = provider

	if sub := firstStringClaim(claims, "sub"); sub != "" {
		next.Subject = sub
	}
	if email := firstStringClaim(claims, "email"); email != "" {
		next.Email = email
	}
	if name := firstStringClaim(claims, "name", "cognito:username"); name != "" {
		next.Name = name
	}
	if orgID := firstStringClaim(claims, "org_id"); orgID != "" {
		next.OrgID = orgID
	} else if tok.OrganizationID != "" {
		next.OrgID = tok.OrganizationID
	}
	if tok.User != nil {
		if tok.User.ID != "" {
			next.Subject = tok.User.ID
		}
		if tok.User.Email != "" {
			next.Email = tok.User.Email
		}
		if full := strings.TrimSpace(tok.User.FirstName + " " + tok.User.LastName); full != "" {
			next.Name = full
		}
	}

	if expVal, ok := claims["exp"].(float64); ok && expVal > 0 {
		next.ExpiresAt = time.Unix(int64(expVal), 0).UTC()
	} else {
		expiresIn := tok.ExpiresIn
		if expiresIn <= 0 {
			expiresIn = 3600
		}
		next.ExpiresAt = now.UTC().Add(time.Duration(expiresIn) * time.Second)
	}
	return &next
}

// EnsureValidSession loads the persisted CLI session and, if expired (within the 60s skew window),
// acquires a cross-process file lock, re-reads the session (to avoid double-consuming rotating single-use
// refresh tokens across concurrent CLI/MCP processes), refreshes via WorkOS/OIDC, and saves atomically.
func EnsureValidSession(
	ctx context.Context,
	sessionPath string,
	httpClient *http.Client,
	now time.Time,
	workosBaseURL string,
) (*config.Session, error) {
	resolvedPath := sessionPath
	if resolvedPath == "" {
		var err error
		resolvedPath, err = config.DefaultSessionPath()
		if err != nil {
			return nil, err
		}
	}
	if now.IsZero() {
		now = time.Now()
	}

	sess, err := config.LoadSession(resolvedPath)
	if err != nil {
		return nil, err
	}
	if !sess.IsExpired(now) {
		return sess, nil
	}

	unlock, err := acquireSessionLock(resolvedPath + ".lock")
	if err != nil {
		return nil, fmt.Errorf("session expired and lock acquisition failed (%w); run 'exorig login'", err)
	}
	defer unlock()

	// Double-check after acquiring lock: a sibling CLI or MCP process may have already rotated tokens!
	sess, err = config.LoadSession(resolvedPath)
	if err != nil {
		return nil, err
	}
	if !sess.IsExpired(now) {
		return sess, nil
	}

	if strings.TrimSpace(sess.RefreshToken) == "" {
		return nil, errors.New("session expired and no refresh_token is stored; run 'exorig login'")
	}

	refreshed, err := RefreshSession(ctx, sess, RefreshOptions{
		HTTPClient:       httpClient,
		WorkOSAPIBaseURL: workosBaseURL,
		Now:              func() time.Time { return now },
	})
	if err != nil {
		return nil, fmt.Errorf("session expired and refresh failed (%w); run 'exorig login'", err)
	}

	if err := config.SaveSession(resolvedPath, refreshed); err != nil {
		return nil, fmt.Errorf("session refreshed but failed to persist to %s: %w", resolvedPath, err)
	}
	return refreshed, nil
}

// ForceRefreshSession unconditionally refreshes the stored session under the cross-process lock
// and persists the rotated tokens atomically (used by `exorig login --refresh`).
func ForceRefreshSession(
	ctx context.Context,
	sessionPath string,
	httpClient *http.Client,
	now time.Time,
	workosBaseURL string,
) (*config.Session, error) {
	resolvedPath := sessionPath
	if resolvedPath == "" {
		var err error
		resolvedPath, err = config.DefaultSessionPath()
		if err != nil {
			return nil, err
		}
	}
	if now.IsZero() {
		now = time.Now()
	}

	unlock, err := acquireSessionLock(resolvedPath + ".lock")
	if err != nil {
		return nil, fmt.Errorf("acquire session lock for refresh: %w", err)
	}
	defer unlock()

	sess, err := config.LoadSession(resolvedPath)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(sess.RefreshToken) == "" {
		return nil, errors.New("no refresh_token stored in session; run 'exorig login'")
	}

	refreshed, err := RefreshSession(ctx, sess, RefreshOptions{
		HTTPClient:       httpClient,
		WorkOSAPIBaseURL: workosBaseURL,
		Now:              func() time.Time { return now },
	})
	if err != nil {
		return nil, fmt.Errorf("refresh failed (%w); run 'exorig login'", err)
	}
	if err := config.SaveSession(resolvedPath, refreshed); err != nil {
		return nil, fmt.Errorf("session refreshed but failed to persist to %s: %w", resolvedPath, err)
	}
	return refreshed, nil
}
