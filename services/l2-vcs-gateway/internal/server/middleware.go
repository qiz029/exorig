package server

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
)

type ctxKey string

const tenantCtxKey ctxKey = "exorig_tenant_id"

// Identity represents the authenticated caller context extracted from JWT or X-Tenant-Id.
type Identity struct {
	TenantID string
	Subject  string
	Role     string
}

// TokenVerifier verifies a Bearer JWT and extracts the tenant identity.
// Production deployments plug in CognitoJWKSVerifier bound to the Cognito User Pool.
type TokenVerifier interface {
	Verify(ctx context.Context, rawToken string) (Identity, error)
}

// HMACJWTVerifier verifies HS256 JWT tokens containing `tenant_id` or `custom:tenant_id` claims.
type HMACJWTVerifier struct {
	Secret []byte
	Now    func() time.Time
}

// Verify validates HS256 header/signature, expiration (`exp`), and extracts tenant_id.
func (v HMACJWTVerifier) Verify(_ context.Context, rawToken string) (Identity, error) {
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
	if err := json.Unmarshal(headerBytes, &header); err != nil || header.Alg != "HS256" {
		return Identity{}, errors.New("invalid jwt alg: expected HS256")
	}
	signingInput := parts[0] + "." + parts[1]
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return Identity{}, errors.New("invalid jwt signature encoding")
	}
	mac := hmac.New(sha256.New, v.Secret)
	mac.Write([]byte(signingInput))
	if !hmac.Equal(sig, mac.Sum(nil)) {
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

	nowFn := v.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	if expRaw, ok := claims["exp"]; ok {
		if expFloat, ok := expRaw.(float64); ok {
			if nowFn().Unix() >= int64(expFloat) {
				return Identity{}, errors.New("jwt expired")
			}
		}
	}

	tenantID, _ := claims["tenant_id"].(string)
	if tenantID == "" {
		tenantID, _ = claims["custom:tenant_id"].(string)
	}
	if tenantID == "" {
		return Identity{}, errors.New("jwt missing tenant_id claim")
	}
	sub, _ := claims["sub"].(string)
	return Identity{TenantID: tenantID, Subject: sub}, nil
}

// AuthConfig controls tenant authentication middleware behavior.
type AuthConfig struct {
	AllowTenantHeader bool          // Allow X-Tenant-Id header (useful for VPC-internal gateway / dev)
	TokenVerifier     TokenVerifier // Optional Bearer JWT verifier (Cognito OIDC / HMAC)
}

// TenantFromContext retrieves the authenticated tenant ID from context.
func TenantFromContext(ctx context.Context) string {
	v, _ := ctx.Value(tenantCtxKey).(string)
	return v
}

// TenantAuthMiddleware enforces tenant identification via Bearer JWT or X-Tenant-Id header.
func TenantAuthMiddleware(cfg AuthConfig, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
		if strings.HasPrefix(strings.ToLower(authHeader), "bearer ") {
			token := strings.TrimSpace(authHeader[7:])
			if cfg.TokenVerifier == nil {
				writeError(w, http.StatusUnauthorized, "jwt_verifier_unconfigured", "bearer authentication is not configured")
				return
			}
			id, err := cfg.TokenVerifier.Verify(r.Context(), token)
			if err != nil {
				writeError(w, http.StatusUnauthorized, "invalid_token", err.Error())
				return
			}
			ctx := context.WithValue(r.Context(), tenantCtxKey, id.TenantID)
			next.ServeHTTP(w, r.WithContext(ctx))
			return
		}

		if cfg.AllowTenantHeader {
			if tenantID := strings.TrimSpace(r.Header.Get("X-Tenant-Id")); tenantID != "" {
				ctx := context.WithValue(r.Context(), tenantCtxKey, tenantID)
				next.ServeHTTP(w, r.WithContext(ctx))
				return
			}
		}

		writeError(w, http.StatusUnauthorized, "missing_tenant_auth", "provide Authorization: Bearer <jwt> or X-Tenant-Id header")
	})
}

func resolveTenant(r *http.Request, bodyTenantID string) (string, error) {
	ctxTenant := TenantFromContext(r.Context())
	if ctxTenant == "" {
		return "", errors.New("missing authenticated tenant context")
	}
	if bodyTenantID != "" && bodyTenantID != ctxTenant {
		return "", errors.New("tenant_id mismatch with authenticated caller")
	}
	return ctxTenant, nil
}
