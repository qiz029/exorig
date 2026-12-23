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
	"strings"
	"sync"
	"time"
)

// CognitoJWKSConfig configures RS256 OIDC/JWKS JWT verification compatible with Amazon Cognito.
type CognitoJWKSConfig struct {
	Issuer           string        // e.g. "https://cognito-idp.us-east-2.amazonaws.com/us-east-2_TT1MBJ3Bs"
	JWKSURL          string        // Optional; defaults to "<Issuer>/.well-known/jwks.json"
	AllowedClientIDs []string      // Optional allowlist of Cognito App Client IDs (checked against aud / client_id)
	CacheTTL         time.Duration // JWKS cache duration (default 15m)
	RefreshCooldown  time.Duration // Minimum wait between forced refreshes on unknown kid (default 30s)
	HTTPClient       *http.Client  // Optional HTTP client (default 5s timeout)
	Now              func() time.Time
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

// CognitoJWKSVerifier verifies Cognito RS256 JWTs against a remote JWKS endpoint
// with in-memory key caching and automatic key-rotation refresh.
type CognitoJWKSVerifier struct {
	issuer          string
	jwksURL         string
	allowedClients  map[string]struct{}
	cacheTTL        time.Duration
	refreshCooldown time.Duration
	httpClient      *http.Client
	now             func() time.Time

	mu              sync.RWMutex
	keys            map[string]*rsa.PublicKey
	fetchedAt       time.Time
	lastForceReload time.Time
}

// NewCognitoJWKSVerifier constructs a CognitoJWKSVerifier.
func NewCognitoJWKSVerifier(cfg CognitoJWKSConfig) (*CognitoJWKSVerifier, error) {
	issuer := strings.TrimRight(strings.TrimSpace(cfg.Issuer), "/")
	if issuer == "" {
		return nil, errors.New("cognito jwks verifier requires non-empty issuer")
	}
	jwksURL := strings.TrimSpace(cfg.JWKSURL)
	if jwksURL == "" {
		jwksURL = issuer + "/.well-known/jwks.json"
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

	return &CognitoJWKSVerifier{
		issuer:          issuer,
		jwksURL:         jwksURL,
		allowedClients:  allowed,
		cacheTTL:        cacheTTL,
		refreshCooldown: cooldown,
		httpClient:      client,
		now:             nowFn,
		keys:            make(map[string]*rsa.PublicKey),
	}, nil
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

	// Validate issuer.
	iss, _ := claims["iss"].(string)
	if strings.TrimRight(iss, "/") != v.issuer {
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

	// Validate Cognito token_use if present.
	tokenUse, _ := claims["token_use"].(string)
	if tokenUse != "" && tokenUse != "id" && tokenUse != "access" {
		return Identity{}, fmt.Errorf("unsupported cognito token_use %q", tokenUse)
	}

	// Validate allowed client IDs if configured.
	if len(v.allowedClients) > 0 {
		if !v.matchesAllowedClient(claims, tokenUse) {
			return Identity{}, errors.New("jwt audience/client_id not allowed")
		}
	}

	tenantID, _ := claims["custom:tenant_id"].(string)
	if tenantID == "" {
		tenantID, _ = claims["tenant_id"].(string)
	}
	if strings.TrimSpace(tenantID) == "" {
		return Identity{}, errors.New("jwt missing custom:tenant_id claim")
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
		cid, _ := claims["client_id"].(string)
		_, ok := v.allowedClients[cid]
		return ok
	}
	// ID token (or generic OIDC token): inspect aud (string or array), plus fallback to client_id when tokenUse is empty.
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
	if tokenUse == "" {
		if cid, _ := claims["client_id"].(string); cid != "" {
			_, ok := v.allowedClients[cid]
			return ok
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
