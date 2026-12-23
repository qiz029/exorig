package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"github.com/exorig/cli/internal/config"
)

// OIDCProviderMetadata holds standard OpenID Connect discovery fields.
type OIDCProviderMetadata struct {
	Issuer                      string `json:"issuer"`
	AuthorizationEndpoint       string `json:"authorization_endpoint"`
	TokenEndpoint               string `json:"token_endpoint"`
	DeviceAuthorizationEndpoint string `json:"device_authorization_endpoint,omitempty"`
}

// TokenResponse represents the OAuth2 / WorkOS authenticate token response.
type TokenResponse struct {
	AccessToken    string `json:"access_token"`
	IDToken        string `json:"id_token,omitempty"`
	RefreshToken   string `json:"refresh_token,omitempty"`
	TokenType      string `json:"token_type"`
	ExpiresIn      int64  `json:"expires_in"`
	OrganizationID string `json:"organization_id,omitempty"`
	User           *struct {
		ID        string `json:"id"`
		Email     string `json:"email"`
		FirstName string `json:"first_name"`
		LastName  string `json:"last_name"`
	} `json:"user,omitempty"`
	Error     string `json:"error,omitempty"`
	Code      string `json:"code,omitempty"`
	ErrorDesc string `json:"error_description,omitempty"`
	Message   string `json:"message,omitempty"`
}

func (t TokenResponse) errorCode() string {
	if t.Error != "" {
		return t.Error
	}
	return t.Code
}

func (t TokenResponse) errorDetail() string {
	if t.ErrorDesc != "" {
		return t.ErrorDesc
	}
	return t.Message
}

// DeviceAuthResponse represents RFC 8628 device authorization response.
type DeviceAuthResponse struct {
	DeviceCode              string `json:"device_code"`
	UserCode                string `json:"user_code"`
	VerificationURI         string `json:"verification_uri"`
	VerificationURIComplete string `json:"verification_uri_complete,omitempty"`
	ExpiresIn               int64  `json:"expires_in"`
	Interval                int64  `json:"interval"`
}

// LoginOptions configures the unified OIDC login flow (Cognito or WorkOS AuthKit).
type LoginOptions struct {
	AuthProvider     string
	Authority        string
	ClientID         string
	APIBaseURL       string
	WebConsoleURL    string
	WorkOSAPIBaseURL string
	Scopes           string
	UseDeviceFlow    bool
	NoBrowser        bool
	CallbackAddr     string
	HTTPClient       *http.Client
	OpenBrowser      func(targetURL string) error
	Out              io.Writer
	PollInterval     time.Duration
	CallbackReady    func(authURL string, callbackURL string)
}

// GenerateCodeVerifier produces a cryptographically random RFC 7636 PKCE verifier.
func GenerateCodeVerifier() (string, error) {
	buf := make([]byte, 48)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate PKCE verifier: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// ComputeS256Challenge computes BASE64URL(SHA256(verifier)).
func ComputeS256Challenge(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// GenerateState returns a random OAuth2 state string.
func GenerateState() (string, error) {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate oauth state: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// DecodeJWTClaims extracts unverified payload claims from a JWT for local session metadata display.
// Token signature validation is always enforced server-side by the Control Plane JWKS verifier.
func DecodeJWTClaims(token string) map[string]any {
	parts := strings.Split(token, ".")
	if len(parts) < 2 {
		return map[string]any{}
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return map[string]any{}
	}
	var claims map[string]any
	if err := json.Unmarshal(raw, &claims); err != nil {
		return map[string]any{}
	}
	return claims
}

// DiscoverMetadata fetches OIDC provider endpoints from /.well-known/openid-configuration,
// falling back to standard /oauth2/authorize & /oauth2/token paths when targeting a Cognito custom domain
// or AuthKit domain whose discovery endpoint returns 404.
func DiscoverMetadata(ctx context.Context, client *http.Client, authority string) (*OIDCProviderMetadata, error) {
	if authority == "" {
		return nil, errors.New("OIDC authority URL is required (set --authority or EXORIG_OIDC_AUTHORITY)")
	}
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}
	base := strings.TrimRight(authority, "/")
	endpoint := base + "/.well-known/openid-configuration"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, fmt.Errorf("build discovery request: %w", err)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch OIDC discovery %s: %w", endpoint, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return &OIDCProviderMetadata{
			Issuer:                base,
			AuthorizationEndpoint: base + "/oauth2/authorize",
			TokenEndpoint:         base + "/oauth2/token",
		}, nil
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return nil, fmt.Errorf("OIDC discovery returned %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var meta OIDCProviderMetadata
	if err := json.NewDecoder(resp.Body).Decode(&meta); err != nil {
		return nil, fmt.Errorf("decode OIDC discovery: %w", err)
	}
	if meta.TokenEndpoint == "" {
		return nil, errors.New("OIDC discovery missing token_endpoint")
	}
	return &meta, nil
}

// Login executes OAuth2 PKCE with localhost callback, falling back to Device Authorization Flow
// when requested or when a local callback port cannot be bound (e.g., headless SSH sessions).
// When AuthProvider is "workos" (or auto-detected from *.authkit.app / workos.com),
// Device Flow uses native WorkOS RFC 8628 endpoints (/user_management/authorize/device & /user_management/authenticate).
func Login(ctx context.Context, opts LoginOptions) (*config.Session, error) {
	if opts.ClientID == "" {
		return nil, errors.New("OIDC client_id is required (set --client-id or EXORIG_OIDC_CLIENT_ID)")
	}
	if opts.Scopes == "" {
		opts.Scopes = "openid profile email"
	}
	if opts.HTTPClient == nil {
		opts.HTTPClient = &http.Client{Timeout: 20 * time.Second}
	}
	if opts.OpenBrowser == nil {
		opts.OpenBrowser = OpenBrowserURL
	}
	if opts.Out == nil {
		opts.Out = io.Discard
	}
	opts.AuthProvider = config.ResolveAuthProvider(opts.AuthProvider, opts.Authority)
	if opts.WorkOSAPIBaseURL == "" {
		opts.WorkOSAPIBaseURL = config.DefaultWorkOSAPIBaseURL
	}

	if opts.UseDeviceFlow && opts.AuthProvider == config.AuthProviderWorkOS {
		// WorkOS User Management (`client_...`) uses https://api.workos.com/user_management/authorize/device
		// & /user_management/authenticate (verified live HTTP 200); if a custom non-WorkOS OIDC discovery
		// server is used in tests or Connect OAuth apps, DiscoverMetadata + loginDeviceFlow handles it.
		return loginWorkOSDeviceFlow(ctx, opts)
	}

	var meta *OIDCProviderMetadata
	var err error
	if opts.AuthProvider == config.AuthProviderWorkOS && strings.Contains(strings.ToLower(opts.Authority), "authkit.app") {
		// WorkOS AuthKit User Management PKCE uses api.workos.com/user_management/{authorize,authenticate}
		// (whereas *.authkit.app/oauth2/* is reserved for WorkOS Connect third-party OAuth apps).
		apiBase := strings.TrimRight(opts.WorkOSAPIBaseURL, "/")
		meta = &OIDCProviderMetadata{
			Issuer:                strings.TrimRight(opts.Authority, "/"),
			AuthorizationEndpoint: apiBase + "/user_management/authorize",
			TokenEndpoint:         apiBase + "/user_management/authenticate",
		}
	} else {
		meta, err = DiscoverMetadata(ctx, opts.HTTPClient, opts.Authority)
		if err != nil {
			return nil, err
		}
	}

	if opts.UseDeviceFlow {
		return loginDeviceFlow(ctx, meta, opts)
	}

	sess, err := loginPKCELocalhost(ctx, meta, opts)
	if err != nil && errors.Is(err, errLocalhostBindFailed) {
		fmt.Fprintf(opts.Out, "Localhost callback unavailable (%v); falling back to OAuth2 Device Flow...\n", err)
		if opts.AuthProvider == config.AuthProviderWorkOS {
			return loginWorkOSDeviceFlow(ctx, opts)
		}
		return loginDeviceFlow(ctx, meta, opts)
	}
	return sess, err
}

var errLocalhostBindFailed = errors.New("localhost callback bind failed")

func loginPKCELocalhost(ctx context.Context, meta *OIDCProviderMetadata, opts LoginOptions) (*config.Session, error) {
	if meta.AuthorizationEndpoint == "" {
		return nil, errors.New("OIDC discovery missing authorization_endpoint")
	}
	bindAddr := opts.CallbackAddr
	if bindAddr == "" {
		bindAddr = "127.0.0.1:0"
	}

	ln, err := net.Listen("tcp", bindAddr)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", errLocalhostBindFailed, err)
	}
	defer ln.Close()

	tcpAddr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		return nil, fmt.Errorf("%w: non-TCP listener", errLocalhostBindFailed)
	}
	redirectURI := fmt.Sprintf("http://127.0.0.1:%d/callback", tcpAddr.Port)

	verifier, err := GenerateCodeVerifier()
	if err != nil {
		return nil, err
	}
	challenge := ComputeS256Challenge(verifier)
	state, err := GenerateState()
	if err != nil {
		return nil, err
	}

	type callbackResult struct {
		code string
		err  error
	}
	resCh := make(chan callbackResult, 1)

	mux := http.NewServeMux()
	mux.HandleFunc("/callback", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if errParam := q.Get("error"); errParam != "" {
			http.Error(w, "Authorization denied: "+errParam, http.StatusBadRequest)
			select {
			case resCh <- callbackResult{err: fmt.Errorf("OIDC authorization error: %s (%s)", errParam, q.Get("error_description"))}:
			default:
			}
			return
		}
		if q.Get("state") != state {
			http.Error(w, "Invalid state parameter", http.StatusBadRequest)
			select {
			case resCh <- callbackResult{err: errors.New("OIDC state mismatch")}:
			default:
			}
			return
		}
		code := q.Get("code")
		if code == "" {
			http.Error(w, "Missing authorization code", http.StatusBadRequest)
			select {
			case resCh <- callbackResult{err: errors.New("OIDC callback missing code")}:
			default:
			}
			return
		}

		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><body style="font-family:sans-serif;background:#090b10;color:#e2e8f0;padding:2rem"><h2>ExoRig CLI Authenticated</h2><p>You may close this tab and return to your terminal.</p></body></html>`)
		select {
		case resCh <- callbackResult{code: code}:
		default:
		}
	})

	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		_ = srv.Serve(ln)
	}()
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()

	authBase := meta.AuthorizationEndpoint
	if opts.WebConsoleURL != "" {
		// Optionally route through ExoRig Web Console /cli-auth approval page if requested.
		authBase = strings.TrimRight(opts.WebConsoleURL, "/") + "/cli-auth"
	}

	params := url.Values{
		"response_type":         {"code"},
		"client_id":             {opts.ClientID},
		"redirect_uri":          {redirectURI},
		"state":                 {state},
		"code_challenge":        {challenge},
		"code_challenge_method": {"S256"},
	}
	if opts.AuthProvider == config.AuthProviderWorkOS && strings.Contains(meta.AuthorizationEndpoint, "/user_management/authorize") {
		params.Set("provider", "authkit")
	} else {
		params.Set("scope", opts.Scopes)
	}
	authURL := authBase + "?" + params.Encode()

	fmt.Fprintf(opts.Out, "Opening browser for ExoRig %s login...\nIf it does not open automatically, visit:\n  %s\n", opts.AuthProvider, authURL)
	if opts.CallbackReady != nil {
		opts.CallbackReady(authURL, redirectURI)
	}
	if !opts.NoBrowser {
		if err := opts.OpenBrowser(authURL); err != nil {
			fmt.Fprintf(opts.Out, "Note: could not launch browser automatically (%v). Open the URL above manually.\n", err)
		}
	}

	select {
	case <-ctx.Done():
		return nil, fmt.Errorf("login cancelled or timed out: %w", ctx.Err())
	case cb := <-resCh:
		if cb.err != nil {
			return nil, cb.err
		}
		tok, err := exchangeAuthCode(ctx, opts.HTTPClient, meta.TokenEndpoint, opts.ClientID, cb.code, redirectURI, verifier)
		if err != nil {
			return nil, err
		}
		return buildSessionFromToken(tok, opts, "pkce-localhost"), nil
	}
}

func exchangeAuthCode(
	ctx context.Context,
	client *http.Client,
	tokenEndpoint, clientID, code, redirectURI, verifier string,
) (*TokenResponse, error) {
	form := url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {clientID},
		"code":          {code},
		"redirect_uri":  {redirectURI},
		"code_verifier": {verifier},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, fmt.Errorf("build token request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("exchange authorization code: %w", err)
	}
	defer resp.Body.Close()

	var tok TokenResponse
	if err := json.NewDecoder(resp.Body).Decode(&tok); err != nil {
		return nil, fmt.Errorf("decode token response: %w", err)
	}
	if resp.StatusCode != http.StatusOK || tok.errorCode() != "" {
		return nil, fmt.Errorf("token exchange failed (%d): %s %s", resp.StatusCode, tok.errorCode(), tok.errorDetail())
	}
	if tok.AccessToken == "" {
		return nil, errors.New("token endpoint returned empty access_token")
	}
	return &tok, nil
}

// loginWorkOSDeviceFlow implements WorkOS AuthKit native RFC 8628 Device Authorization Grant:
//   POST <WorkOSAPIBaseURL>/user_management/authorize/device
//   POST <WorkOSAPIBaseURL>/user_management/authenticate (grant_type=urn:ietf:params:oauth:grant-type:device_code)
func loginWorkOSDeviceFlow(ctx context.Context, opts LoginOptions) (*config.Session, error) {
	apiBase := strings.TrimRight(opts.WorkOSAPIBaseURL, "/")
	deviceEndpoint := apiBase + "/user_management/authorize/device"
	authEndpoint := apiBase + "/user_management/authenticate"

	form := url.Values{
		"client_id": {opts.ClientID},
	}
	if opts.Scopes != "" {
		form.Set("scope", opts.Scopes)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, deviceEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, fmt.Errorf("build WorkOS device authorization request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := opts.HTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("request WorkOS device authorization: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return nil, fmt.Errorf("WorkOS device authorization failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var dev DeviceAuthResponse
	if err := json.NewDecoder(resp.Body).Decode(&dev); err != nil {
		return nil, fmt.Errorf("decode WorkOS device authorization response: %w", err)
	}
	if dev.DeviceCode == "" || dev.UserCode == "" {
		return nil, errors.New("WorkOS device authorization response missing device_code or user_code")
	}

	verifyURL := dev.VerificationURIComplete
	if verifyURL == "" {
		verifyURL = dev.VerificationURI
	}

	fmt.Fprintf(opts.Out, "Approve ExoRig CLI via WorkOS AuthKit:\n  URL:  %s\n  Code: %s\nWaiting for browser confirmation...\n", verifyURL, dev.UserCode)
	if !opts.NoBrowser && verifyURL != "" {
		_ = opts.OpenBrowser(verifyURL)
	}

	interval := time.Duration(dev.Interval) * time.Second
	if interval <= 0 {
		interval = 5 * time.Second
	}
	if opts.PollInterval > 0 {
		interval = opts.PollInterval
	}

	deadline := time.Now().Add(time.Duration(dev.ExpiresIn) * time.Second)
	if dev.ExpiresIn <= 0 {
		deadline = time.Now().Add(5 * time.Minute)
	}

	for {
		if time.Now().After(deadline) {
			return nil, errors.New("WorkOS device authorization code expired; please run `exorig login` again")
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(interval):
		}

		pollForm := url.Values{
			"grant_type":  {"urn:ietf:params:oauth:grant-type:device_code"},
			"client_id":   {opts.ClientID},
			"device_code": {dev.DeviceCode},
		}
		pollReq, err := http.NewRequestWithContext(ctx, http.MethodPost, authEndpoint, strings.NewReader(pollForm.Encode()))
		if err != nil {
			return nil, err
		}
		pollReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		pollReq.Header.Set("Accept", "application/json")

		pollResp, err := opts.HTTPClient.Do(pollReq)
		if err != nil {
			return nil, fmt.Errorf("poll WorkOS device authentication: %w", err)
		}
		var tok TokenResponse
		decodeErr := json.NewDecoder(pollResp.Body).Decode(&tok)
		_ = pollResp.Body.Close()
		if decodeErr != nil {
			return nil, fmt.Errorf("decode WorkOS authenticate response: %w", decodeErr)
		}

		if pollResp.StatusCode == http.StatusOK && tok.AccessToken != "" {
			return buildSessionFromToken(&tok, opts, "workos-device-flow"), nil
		}

		switch tok.errorCode() {
		case "authorization_pending":
			continue
		case "slow_down":
			if opts.PollInterval > 0 {
				interval += opts.PollInterval
			} else {
				interval += 5 * time.Second
			}
			continue
		case "access_denied":
			return nil, errors.New("WorkOS login request was denied in browser")
		case "expired_token":
			return nil, errors.New("WorkOS device authorization token expired; please run `exorig login` again")
		default:
			return nil, fmt.Errorf("WorkOS device authentication failed (%d): %s %s", pollResp.StatusCode, tok.errorCode(), tok.errorDetail())
		}
	}
}

func loginDeviceFlow(ctx context.Context, meta *OIDCProviderMetadata, opts LoginOptions) (*config.Session, error) {
	deviceEndpoint := meta.DeviceAuthorizationEndpoint
	if deviceEndpoint == "" {
		if opts.APIBaseURL != "" {
			deviceEndpoint = strings.TrimRight(opts.APIBaseURL, "/") + "/v1/auth/device/authorize"
		} else {
			return nil, errors.New("OIDC provider does not advertise device_authorization_endpoint and no API base URL is configured")
		}
	}

	form := url.Values{
		"client_id": {opts.ClientID},
		"scope":     {opts.Scopes},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, deviceEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, fmt.Errorf("build device authorization request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	resp, err := opts.HTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("request device authorization: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return nil, fmt.Errorf("device authorization failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var dev DeviceAuthResponse
	if err := json.NewDecoder(resp.Body).Decode(&dev); err != nil {
		return nil, fmt.Errorf("decode device authorization response: %w", err)
	}

	verifyURL := dev.VerificationURIComplete
	if verifyURL == "" {
		verifyURL = dev.VerificationURI
		if opts.WebConsoleURL != "" && dev.UserCode != "" {
			verifyURL = fmt.Sprintf("%s/cli-auth?user_code=%s", strings.TrimRight(opts.WebConsoleURL, "/"), url.QueryEscape(dev.UserCode))
		}
	}

	fmt.Fprintf(opts.Out, "Approve CLI access in your browser:\n  URL:  %s\n  Code: %s\nWaiting for confirmation...\n", verifyURL, dev.UserCode)
	if !opts.NoBrowser && verifyURL != "" {
		_ = opts.OpenBrowser(verifyURL)
	}

	interval := time.Duration(dev.Interval) * time.Second
	if interval <= 0 {
		interval = 5 * time.Second
	}
	if opts.PollInterval > 0 {
		interval = opts.PollInterval
	}

	deadline := time.Now().Add(time.Duration(dev.ExpiresIn) * time.Second)
	if dev.ExpiresIn <= 0 {
		deadline = time.Now().Add(5 * time.Minute)
	}

	for {
		if time.Now().After(deadline) {
			return nil, errors.New("device authorization code expired; please run `exorig login` again")
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(interval):
		}

		pollForm := url.Values{
			"grant_type":  {"urn:ietf:params:oauth:grant-type:device_code"},
			"client_id":   {opts.ClientID},
			"device_code": {dev.DeviceCode},
		}
		pollReq, err := http.NewRequestWithContext(ctx, http.MethodPost, meta.TokenEndpoint, strings.NewReader(pollForm.Encode()))
		if err != nil {
			return nil, err
		}
		pollReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")

		pollResp, err := opts.HTTPClient.Do(pollReq)
		if err != nil {
			return nil, fmt.Errorf("poll device token: %w", err)
		}
		var tok TokenResponse
		decodeErr := json.NewDecoder(pollResp.Body).Decode(&tok)
		_ = pollResp.Body.Close()
		if decodeErr != nil {
			return nil, fmt.Errorf("decode device token response: %w", decodeErr)
		}

		if pollResp.StatusCode == http.StatusOK && tok.AccessToken != "" {
			return buildSessionFromToken(&tok, opts, "device-flow"), nil
		}

		switch tok.errorCode() {
		case "authorization_pending":
			continue
		case "slow_down":
			if opts.PollInterval > 0 {
				interval += opts.PollInterval
			} else {
				interval += 2 * time.Second
			}
			continue
		case "access_denied":
			return nil, errors.New("login request was denied in browser")
		case "expired_token":
			return nil, errors.New("device code expired")
		default:
			return nil, fmt.Errorf("device token polling failed (%d): %s %s", pollResp.StatusCode, tok.errorCode(), tok.errorDetail())
		}
	}
}

func buildSessionFromToken(tok *TokenResponse, opts LoginOptions, flow string) *config.Session {
	accessClaims := DecodeJWTClaims(tok.AccessToken)
	idClaims := map[string]any{}
	if tok.IDToken != "" {
		idClaims = DecodeJWTClaims(tok.IDToken)
	}
	merged := map[string]any{}
	for k, v := range accessClaims {
		merged[k] = v
	}
	for k, v := range idClaims {
		merged[k] = v
	}

	orgID := firstStringClaim(merged, "org_id")
	if orgID == "" {
		orgID = tok.OrganizationID
	}

	tenantID := firstStringClaim(merged, "custom:tenant_id", "tenant_id")
	if tenantID == "" {
		tenantID = orgID
	}
	if tenantID == "" && opts.AuthProvider != config.AuthProviderWorkOS {
		tenantID = "tenant-default"
	}

	sub := firstStringClaim(merged, "sub")
	email := firstStringClaim(merged, "email")
	name := firstStringClaim(merged, "name", "cognito:username")
	if tok.User != nil {
		if sub == "" {
			sub = tok.User.ID
		}
		if email == "" {
			email = tok.User.Email
		}
		if name == "" {
			name = strings.TrimSpace(tok.User.FirstName + " " + tok.User.LastName)
		}
	}

	var expiresAt time.Time
	if expVal, ok := merged["exp"].(float64); ok && expVal > 0 {
		expiresAt = time.Unix(int64(expVal), 0).UTC()
	} else {
		expiresIn := tok.ExpiresIn
		if expiresIn <= 0 {
			expiresIn = 3600
		}
		expiresAt = time.Now().UTC().Add(time.Duration(expiresIn) * time.Second)
	}

	tokenType := tok.TokenType
	if tokenType == "" {
		tokenType = "Bearer"
	}

	return &config.Session{
		AccessToken:  tok.AccessToken,
		IDToken:      tok.IDToken,
		RefreshToken: tok.RefreshToken,
		TokenType:    tokenType,
		ExpiresAt:    expiresAt,
		TenantID:     tenantID,
		OrgID:        orgID,
		Subject:      sub,
		Email:        email,
		Name:         name,
		Authority:    opts.Authority,
		ClientID:     opts.ClientID,
		APIBaseURL:   opts.APIBaseURL,
		AuthProvider: opts.AuthProvider,
		AuthFlow:     flow,
	}
}

func firstStringClaim(claims map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := claims[k]; ok {
			if s, ok := v.(string); ok && s != "" {
				return s
			}
		}
	}
	return ""
}

// OpenBrowserURL launches the OS default browser for a URL.
func OpenBrowserURL(targetURL string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", targetURL)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", targetURL)
	default:
		cmd = exec.Command("xdg-open", targetURL)
	}
	return cmd.Start()
}
