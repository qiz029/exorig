# `l2-vcs-gateway` — ExoRig L2 Shared State & AI-Native VCS Gateway

Domain-agnostic L2 service providing binary-friendly shared workspace primitives, TTL-bounded exclusive lease locks, semantic checkpoints, and a safe bidirectional external Git bridge.

## Architecture & Packages

- `probe/`: Phase 0 verification assets for `ghcr.io/epicgames/lore/loreserver` (`docker-compose.lore.yml`, `probe_lore.sh`, `config/`, `PROBE_REPORT.md`).
- `internal/driver/`: Pluggable `VcsDriver` contract (`InitRepo`, `CreateBranch`, `SyncWorkspace`, `CommitRevision`, `Lock`, `Unlock`, `LockStatus`, `ExportTree`, `ImportTree`) with:
  - `LoreDriver` (`lore` CLI wrapper supporting sparse hydration, revisions, and advisory `lore lock` mirroring).
  - `MemoryDriver` (full thread-safe in-memory/tempdir implementation for deterministic tests).
- `internal/lease/`: AI-native exclusive lease lock manager bound to `(tenant_id, repo_id, branch, path, worker_id, task_id, ttl_seconds, expires_at)`:
  - Hard pre-commit lock guard (`CheckCommitAllowed`) even when the underlying VCS lock is advisory.
  - On-read + background reaper automatic TTL expiration (anti-zombie lock).
  - Structured JSON `LeaseConflict` payload (`holder_worker_id`, `holder_task_id`, `expires_at`, `path`).
  - Backed by pluggable `Store` (`MemoryStore` and AWS SDK v2 `DynamoDBStore` targeting `exorig-leases` with PK `lease_key` and native TTL `expires_at`).
- `internal/checkpoint/`: `SemanticCheckpoint` manager binding `revision`, `task_id`, `agent_id`, `intent`, `summary`, `test_status`, and `preview_urls`.
- `internal/gitbridge/`: External Git <-> Internal VCS bridge:
  - Single-repo `Import(git_url, ref)` and `ExportCheckpoint(checkpoint_id, target_git_url, large_file_policy)` (`inline`, `git-lfs`, `manifest-pointer`), always pushing non-force to dedicated branch `exorig/cp-<id>` (never mutating `main`) with PR metadata.
  - Multi-repo `ImportProjectRepos` and `ExportProjectCheckpoint` (`multirepo.go`), mounting 1..N external Git repos into validated non-overlapping subtrees and splitting only modified subtrees into cross-linked non-force `exorig/cp-<id>` PRs while skipping untouched repos.
- `internal/server/` & `cmd/l2-vcs-gateway/`: HTTP REST + MCP JSON-RPC 2.0 (`/mcp`) server with tenant auth middleware (OIDC RS256 JWKS verifier supporting both Amazon Cognito and WorkOS AuthKit in `jwks.go` + HS256 verifier + `X-Tenant-Id` header mode), `/healthz`, lease APIs, checkpoint APIs, single/multi-repo bridge APIs (`/v1/bridge/*`, `/v1/projects/{project_id}/bridge/*`), and internal cache/artifact endpoint metadata.
- `Dockerfile`: Multi-stage production container (Go 1.26 builder -> minimal Alpine runtime with `git` + CA certs, non-root user, port `8081`, `/healthz` healthcheck).

## Verification

```bash
go test -v -race ./...
go build ./...
```
