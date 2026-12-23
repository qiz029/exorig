package server

import (
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// CognitoJWKSConfig configures RS256 OIDC/JWKS JWT verification for Amazon Cognito
// and standard OIDC / WorkOS AuthKit issuers.
type CognitoJWKSConfig struct {
	Issuer                 string        // e.g. "https://cognito-idp.us-east-2.amazonaws.com/us-east-2_TT1MBJ3Bs" or "https://demo.authkit.app"
	JWKSURL                string        // Optional; defaults to "<Issuer>/oauth2/jwks" for *.authkit.app or "<Issuer>/.well-known/jwks.json" otherwise
	AllowedClientIDs       []string      // Optional allowlist of OIDC App Client IDs (checked against aud / client_id / azp)
	RequireCognitoTokenUse bool          // If true (or auto-detected for cognito-idp. issuers), require token_use in {"id","access"}
	CacheTTL               time.Duration // JWKS cache duration (default 15m)
	RefreshCooldown        time.Duration // Minimum wait between forced refreshes on unknown kid (default 30s)
	HTTPClient             *http.Client  // Optional HTTP client (default 5s timeout)
	Now                    func() time.Time
}

type jwksDocument struct {
	Keys []jwkKey `json:"keys"`
}

type jwkKey struct {
	Kty string `json:"kty"`
	Kid string `json:"kid"`
	Use string `json:"use"`
	Alg string `json:"alg"`
	N   string `json:"n"`
	E   string `json:"e"`
}

const workosUserManagementIssuerPrefix = "https://api.workos.com/user_management/"

// CognitoJWKSVerifier verifies RS256 OIDC JWTs (Amazon Cognito and standard OIDC / WorkOS AuthKit)
// against a remote JWKS endpoint with in-memory key caching and automatic key-rotation refresh.
type CognitoJWKSVerifier struct {
	issuer                 string
	allowedIssuers         map[string]struct{}
	jwksURL                string
	allowedClients         map[string]struct{}
	requireCognitoTokenUse bool
	cacheTTL               time.Duration
	refreshCooldown        time.Duration
	httpClient             *http.Client
	now                    func() time.Time

	mu              sync.RWMutex
	keys            map[string]*rsa.PublicKey
	fetchedAt       time.Time
	lastForceReload time.Time
}

// DefaultJWKSURL derives the default JWKS endpoint URL from an OIDC issuer:
//   - `https://api.workos.com/sso/jwks/<client_id>` for WorkOS User Management issuers
//   - `<issuer>/oauth2/jwks` for `*.authkit.app` (WorkOS AuthKit)
//   - `<issuer>/.well-known/jwks.json` for Cognito and other standard OIDC issuers.
func DefaultJWKSURL(issuer string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(issuer), "/")
	if cid := extractWorkOSUserManagementClientID(trimmed); cid != "" {
		return "https://api.workos.com/sso/jwks/" + cid
	}
	if isAuthKitIssuer(trimmed) {
		return trimmed + "/oauth2/jwks"
	}
	return trimmed + "/.well-known/jwks.json"
}

func extractWorkOSUserManagementClientID(issuer string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(issuer), "/")
	if !strings.HasPrefix(trimmed, workosUserManagementIssuerPrefix) {
		return ""
	}
	cid := strings.TrimPrefix(trimmed, workosUserManagementIssuerPrefix)
	if cid == "" || strings.Contains(cid, "/") {
		return ""
	}
	return cid
}

func isAuthKitIssuer(issuer string) bool {
	u, err := url.Parse(issuer)
	if err != nil {
		return false
	}
	host := strings.ToLower(u.Hostname())
	return host == "authkit.app" || strings.HasSuffix(host, ".authkit.app")
}

func isCognitoIssuer(issuer string) bool {
	return strings.Contains(strings.ToLower(issuer), "cognito-idp.")
}

// NewCognitoJWKSVerifier constructs an OIDC/JWKS RS256 verifier.
func NewCognitoJWKSVerifier(cfg CognitoJWKSConfig) (*CognitoJWKSVerifier, error) {
	allowedIssuers := make(map[string]struct{})
	var primaryIssuer string
	for _, raw := range strings.Split(cfg.Issuer, ",") {
		trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
		if trimmed == "" {
			continue
		}
		if primaryIssuer == "" {
			primaryIssuer = trimmed
		}
		allowedIssuers[trimmed] = struct{}{}
	}
	if primaryIssuer == "" {
		return nil, errors.New("oidc jwks verifier requires non-empty issuer")
	}

	jwksURL := strings.TrimSpace(cfg.JWKSURL)
	if jwksURL == "" {
		jwksURL = DefaultJWKSURL(primaryIssuer)
	}
	cacheTTL := cfg.CacheTTL
	if cacheTTL <= 0 {
		cacheTTL = 15 * time.Minute
	}
	cooldown := cfg.RefreshCooldown
	if cooldown <= 0 {
		cooldown = 30 * time.Second
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 5 * time.Second}
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	allowed := make(map[string]struct{}, len(cfg.AllowedClientIDs))
	for _, cid := range cfg.AllowedClientIDs {
		if trimmed := strings.TrimSpace(cid); trimmed != "" {
			allowed[trimmed] = struct{}{}
		}
	}

	requireCognito := cfg.RequireCognitoTokenUse || isCognitoIssuer(primaryIssuer)
	if !requireCognito {
		// WorkOS User Management JWTs encode `iss` as `https://api.workos.com/user_management/<client_id>`.
		for cid := range allowed {
			allowedIssuers[workosUserManagementIssuerPrefix+cid] = struct{}{}
		}
	}

	return &CognitoJWKSVerifier{
		issuer:                 primaryIssuer,
		allowedIssuers:         allowedIssuers,
		jwksURL:                jwksURL,
		allowedClients:         allowed,
		requireCognitoTokenUse: requireCognito,
		cacheTTL:               cacheTTL,
		refreshCooldown:        cooldown,
		httpClient:             client,
		now:                    nowFn,
		keys:                   make(map[string]*rsa.PublicKey),
	}, nil
}

// JWKSURL returns the resolved JWKS endpoint URL used by this verifier.
func (v *CognitoJWKSVerifier) JWKSURL() string {
	return v.jwksURL
}

// Verify validates RS256 signature, issuer, expiration, token_use, client audience,
// and extracts tenant identity (`custom:tenant_id` or `tenant_id`).
func (v *CognitoJWKSVerifier) Verify(ctx context.Context, rawToken string) (Identity, error) {
	parts := strings.Split(rawToken, ".")
	if len(parts) != 3 {
		return Identity{}, errors.New("malformed jwt")
	}

	headerBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return Identity{}, errors.New("invalid jwt header encoding")
	}
	var header struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
		Typ string `json:"typ"`
	}
	if err := json.Unmarshal(headerBytes, &header); err != nil {
		return Identity{}, errors.New("invalid jwt header json")
	}
	// Strictly require RS256 to prevent algorithm-confusion attacks.
	if header.Alg != "RS256" {
		return Identity{}, fmt.Errorf("unsupported jwt alg %q: expected RS256", header.Alg)
	}
	if strings.TrimSpace(header.Kid) == "" {
		return Identity{}, errors.New("jwt header missing kid")
	}

	pubKey, err := v.getKey(ctx, header.Kid)
	if err != nil {
		return Identity{}, err
	}

	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return Identity{}, errors.New("invalid jwt signature encoding")
	}
	signingInput := parts[0] + "." + parts[1]
	digest := sha256.Sum256([]byte(signingInput))
	if err := rsa.VerifyPKCS1v15(pubKey, crypto.SHA256, digest[:], sig); err != nil {
		return Identity{}, errors.New("invalid jwt signature")
	}

	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return Identity{}, errors.New("invalid jwt payload encoding")
	}
	var claims map[string]any
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return Identity{}, errors.New("invalid jwt payload json")
	}

	// Validate issuer against allowed issuers (configured issuers + WorkOS User Management issuers).
	iss, _ := claims["iss"].(string)
	if _, ok := v.allowedIssuers[strings.TrimRight(iss, "/")]; !ok {
		return Identity{}, fmt.Errorf("jwt issuer mismatch: got %q", iss)
	}

	// Validate exp (required) and optional nbf.
	nowUnix := v.now().Unix()
	expFloat, ok := claims["exp"].(float64)
	if !ok {
		return Identity{}, errors.New("jwt missing exp claim")
	}
	if nowUnix >= int64(expFloat) {
		return Identity{}, errors.New("jwt expired")
	}
	if nbfRaw, exists := claims["nbf"]; exists {
		nbfFloat, ok := nbfRaw.(float64)
		if !ok || nowUnix < int64(nbfFloat) {
			return Identity{}, errors.New("jwt not yet valid")
		}
	}

	// Validate Cognito token_use: required only for Cognito issuers or when RequireCognitoTokenUse=true.
	// Standard OIDC / WorkOS AuthKit tokens omit token_use and are accepted cleanly.
	tokenUse, _ := claims["token_use"].(string)
	if v.requireCognitoTokenUse {
		if tokenUse != "id" && tokenUse != "access" {
			return Identity{}, fmt.Errorf("missing or unsupported cognito token_use %q", tokenUse)
		}
	} else if tokenUse != "" && tokenUse != "id" && tokenUse != "access" {
		return Identity{}, fmt.Errorf("unsupported token_use %q", tokenUse)
	}

	// Validate allowed client IDs if configured (aud, client_id, or azp).
	if len(v.allowedClients) > 0 {
		if !v.matchesAllowedClient(claims, tokenUse) {
			return Identity{}, errors.New("jwt audience/client_id/azp not allowed")
		}
	}

	// Extract tenant identifier in precedence order: custom:tenant_id -> tenant_id -> org_id (WorkOS).
	tenantID, _ := claims["custom:tenant_id"].(string)
	if strings.TrimSpace(tenantID) == "" {
		tenantID, _ = claims["tenant_id"].(string)
	}
	if strings.TrimSpace(tenantID) == "" {
		tenantID, _ = claims["org_id"].(string)
	}
	if strings.TrimSpace(tenantID) == "" {
		return Identity{}, errors.New("jwt missing tenant claim (custom:tenant_id, tenant_id, or org_id)")
	}

	sub, _ := claims["sub"].(string)
	role, _ := claims["custom:role"].(string)
	if role == "" {
		role, _ = claims["role"].(string)
	}

	return Identity{
		TenantID: tenantID,
		Subject:  sub,
		Role:     role,
	}, nil
}

func (v *CognitoJWKSVerifier) matchesAllowedClient(claims map[string]any, tokenUse string) bool {
	if tokenUse == "access" {
		if cid, _ := claims["client_id"].(string); cid != "" {
			if _, ok := v.allowedClients[cid]; ok {
				return true
			}
		}
		if azp, _ := claims["azp"].(string); azp != "" {
			if _, ok := v.allowedClients[azp]; ok {
				return true
			}
		}
		return false
	}
	// ID token or standard OIDC / WorkOS AuthKit token: inspect aud (string or array), client_id, and azp.
	switch aud := claims["aud"].(type) {
	case string:
		if _, ok := v.allowedClients[aud]; ok {
			return true
		}
	case []any:
		for _, item := range aud {
			if s, ok := item.(string); ok {
				if _, allowed := v.allowedClients[s]; allowed {
					return true
				}
			}
		}
	}
	if cid, _ := claims["client_id"].(string); cid != "" {
		if _, ok := v.allowedClients[cid]; ok {
			return true
		}
	}
	if azp, _ := claims["azp"].(string); azp != "" {
		if _, ok := v.allowedClients[azp]; ok {
			return true
		}
	}
	// WorkOS User Management access tokens omit `aud`/`azp` and encode client_id in `iss`.
	if iss, _ := claims["iss"].(string); iss != "" {
		if cid := extractWorkOSUserManagementClientID(iss); cid != "" {
			if _, ok := v.allowedClients[cid]; ok {
				return true
			}
		}
	}
	return false
}

func (v *CognitoJWKSVerifier) getKey(ctx context.Context, kid string) (*rsa.PublicKey, error) {
	now := v.now()

	v.mu.RLock()
	fresh := !v.fetchedAt.IsZero() && now.Sub(v.fetchedAt) < v.cacheTTL
	key := v.keys[kid]
	v.mu.RUnlock()

	if fresh && key != nil {
		return key, nil
	}

	if err := v.refreshJWKS(ctx, !fresh); err != nil {
		// If we still had a cached key for this kid during a transient outage, allow fallback only when within TTL.
		if fresh && key != nil {
			return key, nil
		}
		return nil, err
	}

	v.mu.RLock()
	key = v.keys[kid]
	v.mu.RUnlock()
	if key == nil {
		return nil, fmt.Errorf("jwt signing key %q not found in jwks", kid)
	}
	return key, nil
}

func (v *CognitoJWKSVerifier) refreshJWKS(ctx context.Context, cacheExpired bool) error {
	v.mu.Lock()
	now := v.now()
	if !cacheExpired && !v.lastForceReload.IsZero() && now.Sub(v.lastForceReload) < v.refreshCooldown {
		v.mu.Unlock()
		return nil
	}
	v.mu.Unlock()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, v.jwksURL, nil)
	if err != nil {
		return fmt.Errorf("build jwks request: %w", err)
	}
	resp, err := v.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("fetch jwks %q: %w", v.jwksURL, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("fetch jwks %q: unexpected status %d", v.jwksURL, resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return fmt.Errorf("read jwks response: %w", err)
	}
	var doc jwksDocument
	if err := json.Unmarshal(body, &doc); err != nil {
		return fmt.Errorf("decode jwks json: %w", err)
	}

	parsed := make(map[string]*rsa.PublicKey, len(doc.Keys))
	for _, k := range doc.Keys {
		if k.Kty != "RSA" || k.Kid == "" {
			continue
		}
		if k.Use != "" && k.Use != "sig" {
			continue
		}
		pub, err := parseRSAPublicKey(k.N, k.E)
		if err != nil {
			continue
		}
		parsed[k.Kid] = pub
	}
	if len(parsed) == 0 {
		return errors.New("jwks contained no usable RSA signing keys")
	}

	v.mu.Lock()
	v.keys = parsed
	v.fetchedAt = v.now()
	if !cacheExpired {
		v.lastForceReload = v.fetchedAt
	}
	v.mu.Unlock()
	return nil
}

func parseRSAPublicKey(nB64, eB64 string) (*rsa.PublicKey, error) {
	nBytes, err := base64.RawURLEncoding.DecodeString(nB64)
	if err != nil || len(nBytes) == 0 {
		return nil, errors.New("invalid jwk modulus n")
	}
	eBytes, err := base64.RawURLEncoding.DecodeString(eB64)
	if err != nil || len(eBytes) == 0 {
		return nil, errors.New("invalid jwk exponent e")
	}
	var eInt int
	for _, b := range eBytes {
		eInt = (eInt << 8) | int(b)
	}
	if eInt < 3 {
		return nil, errors.New("invalid rsa exponent")
	}
	n := new(big.Int).SetBytes(nBytes)
	return &rsa.PublicKey{N: n, E: eInt}, nil
}

// MultiTokenVerifier dispatches JWT verification by header `alg` without allowing
// algorithm confusion (RS256 -> CognitoJWKSVerifier, HS256 -> HMACJWTVerifier).
type MultiTokenVerifier struct {
	RS256 TokenVerifier
	HS256 TokenVerifier
}

func (m MultiTokenVerifier) Verify(ctx context.Context, rawToken string) (Identity, error) {
	parts := strings.Split(rawToken, ".")
	if len(parts) != 3 {
		return Identity{}, errors.New("malformed jwt")
	}
	headerBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return Identity{}, errors.New("invalid jwt header encoding")
	}
	var header struct {
		Alg string `json:"alg"`
	}
	if err := json.Unmarshal(headerBytes, &header); err != nil {
		return Identity{}, errors.New("invalid jwt header json")
	}
	switch header.Alg {
	case "RS256":
		if m.RS256 == nil {
			return Identity{}, errors.New("RS256 verifier not configured")
		}
		return m.RS256.Verify(ctx, rawToken)
	case "HS256":
		if m.HS256 == nil {
			return Identity{}, errors.New("HS256 verifier not configured")
		}
		return m.HS256.Verify(ctx, rawToken)
	default:
		return Identity{}, fmt.Errorf("unsupported jwt alg %q", header.Alg)
	}
}
