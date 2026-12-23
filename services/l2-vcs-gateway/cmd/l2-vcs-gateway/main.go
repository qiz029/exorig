package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/exorig/l2-vcs-gateway/internal/checkpoint"
	"github.com/exorig/l2-vcs-gateway/internal/driver"
	"github.com/exorig/l2-vcs-gateway/internal/gitbridge"
	"github.com/exorig/l2-vcs-gateway/internal/lease"
	"github.com/exorig/l2-vcs-gateway/internal/server"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	port := envOrDefault("PORT", "8081")
	driverMode := strings.ToLower(envOrDefault("L2_DRIVER", "memory"))
	leaseStoreMode := strings.ToLower(envOrDefault("L2_LEASE_STORE", "memory"))
	artifactBaseURL := envOrDefault("ARTIFACT_BASE_URL", "s3://exorig-artifacts")
	cacheEndpoint := envOrDefault("CACHE_ENDPOINT", "http://cache.l2.exorig.internal:8080")

	var vcs driver.VcsDriver
	switch driverMode {
	case "lore":
		vcs = driver.NewLoreDriver(driver.LoreConfig{
			BinaryPath:    envOrDefault("LORE_BIN", "lore"),
			ServerURL:     envOrDefault("LORE_SERVER_URL", "lores://127.0.0.1:41337"),
			HTTPURL:       envOrDefault("LORE_HTTP_URL", "http://127.0.0.1:41339"),
			WorkspaceRoot: envOrDefault("LORE_WORKSPACE_ROOT", ""),
			AuthToken:     os.Getenv("LORE_AUTH_TOKEN"),
		})
	case "memory":
		vcs = driver.NewMemoryDriver()
	default:
		log.Fatalf("unsupported L2_DRIVER %q (use memory or lore)", driverMode)
	}

	var leaseStore lease.Store
	switch leaseStoreMode {
	case "dynamodb":
		awsCfg, err := awsconfig.LoadDefaultConfig(ctx, awsconfig.WithRegion(envOrDefault("AWS_REGION", "us-east-2")))
		if err != nil {
			log.Fatalf("load aws config: %v", err)
		}
		ddb := dynamodb.NewFromConfig(awsCfg)
		leaseStore = lease.NewDynamoDBStore(ddb, envOrDefault("DYNAMODB_LEASES_TABLE", "exorig-leases"))
	case "memory":
		leaseStore = lease.NewMemoryStore()
	default:
		log.Fatalf("unsupported L2_LEASE_STORE %q (use memory or dynamodb)", leaseStoreMode)
	}

	var leaseOpts []lease.ManagerOption
	if rawPrefixes := strings.TrimSpace(os.Getenv("PROTECTED_PREFIXES")); rawPrefixes != "" {
		var prefixes []string
		for _, p := range strings.Split(rawPrefixes, ",") {
			if trimmed := strings.TrimSpace(p); trimmed != "" {
				prefixes = append(prefixes, trimmed)
			}
		}
		leaseOpts = append(leaseOpts, lease.WithProtectedPrefixes(prefixes...))
	}

	leaseMgr := lease.NewManager(leaseStore, vcs, leaseOpts...)
	leaseMgr.StartReaper(ctx, 15*time.Second)
	defer leaseMgr.StopReaper()

	cpMgr := checkpoint.NewManager(checkpoint.NewMemoryStore())
	bridge := gitbridge.NewBridge(vcs, cpMgr, artifactBaseURL)

	authCfg := server.AuthConfig{
		AllowTenantHeader: strings.ToLower(envOrDefault("ALLOW_TENANT_HEADER", "true")) == "true",
	}

	var rs256Verifier server.TokenVerifier
	issuerURL := strings.TrimSpace(firstEnv("OIDC_ISSUER_URL", "COGNITO_ISSUER_URL", "EXORIG_OIDC_ISSUER_URL"))
	if issuerURL != "" {
		var allowedClients []string
		if rawClients := strings.TrimSpace(firstEnv("OIDC_ALLOWED_CLIENT_IDS", "COGNITO_CLIENT_IDS", "EXORIG_OIDC_CLIENT_IDS")); rawClients != "" {
			for _, c := range strings.Split(rawClients, ",") {
				if trimmed := strings.TrimSpace(c); trimmed != "" {
					allowedClients = append(allowedClients, trimmed)
				}
			}
		}
		requireCognitoTokenUse := strings.ToLower(strings.TrimSpace(os.Getenv("OIDC_REQUIRE_COGNITO_TOKEN_USE"))) == "true"
		v, err := server.NewCognitoJWKSVerifier(server.CognitoJWKSConfig{
			Issuer:                 issuerURL,
			JWKSURL:                strings.TrimSpace(firstEnv("OIDC_JWKS_URL", "COGNITO_JWKS_URL", "EXORIG_OIDC_JWKS_URL")),
			AllowedClientIDs:       allowedClients,
			RequireCognitoTokenUse: requireCognitoTokenUse,
		})
		if err != nil {
			log.Fatalf("init oidc jwks verifier: %v", err)
		}
		rs256Verifier = v
	}

	var hs256Verifier server.TokenVerifier
	if secret := os.Getenv("JWT_HMAC_SECRET"); secret != "" {
		hs256Verifier = server.HMACJWTVerifier{Secret: []byte(secret)}
	}

	switch {
	case rs256Verifier != nil && hs256Verifier != nil:
		authCfg.TokenVerifier = server.MultiTokenVerifier{RS256: rs256Verifier, HS256: hs256Verifier}
	case rs256Verifier != nil:
		authCfg.TokenVerifier = rs256Verifier
	case hs256Verifier != nil:
		authCfg.TokenVerifier = hs256Verifier
	}

	srv := server.New(server.Config{
		Driver:          vcs,
		Leases:          leaseMgr,
		Checkpoints:     cpMgr,
		Bridge:          bridge,
		Auth:            authCfg,
		DriverName:      driverMode,
		CacheEndpoint:   cacheEndpoint,
		ArtifactBaseURL: artifactBaseURL,
	})

	httpServer := &http.Server{
		Addr:              ":" + port,
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("l2-vcs-gateway listening on :%s (driver=%s lease_store=%s)", port, driverMode, leaseStoreMode)
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("http server failed: %v", err)
		}
	}()

	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = httpServer.Shutdown(shutdownCtx)
}

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func firstEnv(keys ...string) string {
	for _, k := range keys {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			return v
		}
	}
	return ""
}
