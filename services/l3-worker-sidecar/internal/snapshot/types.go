package snapshot

import "time"

// HandoffDocument is the agent-agnostic Track 2 state document written alongside
// the native state archive so any agent profile can resume work across machines.
type HandoffDocument struct {
	SchemaVersion  string   `json:"schemaVersion"`
	WorkerID       string   `json:"workerId"`
	TenantID       string   `json:"tenantId"`
	SourceAgent    string   `json:"sourceAgent"`
	Objective      string   `json:"objective"`
	VCSRevision    string   `json:"vcsRevision"`
	ActiveLeases   []string `json:"activeLeases"`
	CompletedSteps []string `json:"completedSteps"`
	PendingActions []string `json:"pendingActions"`
	ArtifactURLs   []string `json:"artifactUrls"`
	UpdatedAt      string   `json:"updatedAt"`
}

// SnapshotManifest indexes both Track 1 (native tar.zst archive) and Track 2
// (standardized handoff.json) at s3://{bucket}/{tenant_id}/workers/{worker_id}/snapshots/{seq}/.
type SnapshotManifest struct {
	Seq              int             `json:"seq"`
	WorkerID         string          `json:"workerId"`
	TenantID         string          `json:"tenantId"`
	AgentProfile     string          `json:"agentProfile"`
	ACPSessionID     string          `json:"acpSessionId"`
	NativeArchiveURI string          `json:"nativeArchiveUri"`
	HandoffURI       string          `json:"handoffUri"`
	ArchiveSizeBytes int64           `json:"archiveSizeBytes"`
	Handoff          HandoffDocument `json:"handoff"`
	CreatedAt        string          `json:"createdAt"`
}

// SaveRequest specifies inputs for creating a dual-track state snapshot.
type SaveRequest struct {
	TenantID     string
	WorkerID     string
	Seq          int
	AgentProfile string
	ACPSessionID string
	StateDir     string
	Handoff      HandoffDocument
}

// RestoreRequest specifies inputs for restoring a dual-track state snapshot.
type RestoreRequest struct {
	TenantID string
	WorkerID string
	// Seq selects a specific snapshot sequence. When <= 0, the latest snapshot is loaded.
	Seq            int
	TargetStateDir string
	// RestoreNativeArchive controls whether Track 1 tar.zst is unpacked into TargetStateDir.
	// Set to false during cross-agent handoff where only handoff.json is needed.
	RestoreNativeArchive bool
}

// RestoreResult holds the restored manifest and metadata.
type RestoreResult struct {
	Manifest        SnapshotManifest
	ExtractedFiles  int
	RestoredAt      time.Time
}
