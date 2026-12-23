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

	port := envOrDefault("PORT", "8082")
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
	if secret := os.Getenv("JWT_HMAC_SECRET"); secret != "" {
		authCfg.TokenVerifier = server.HMACJWTVerifier{Secret: []byte(secret)}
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
