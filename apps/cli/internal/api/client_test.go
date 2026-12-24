package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestClientAuthHeadersAndEndpoints(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok-123" {
			http.Error(w, "missing bearer", http.StatusUnauthorized)
			return
		}
		if r.Header.Get("X-Tenant-Id") != "tenant-alpha" {
			http.Error(w, "missing tenant", http.StatusForbidden)
			return
		}
		if r.Header.Get("X-ExoRig-CLI-Version") == "" {
			http.Error(w, "missing cli version header", http.StatusBadRequest)
			return
		}

		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/workers":
			_ = json.NewEncoder(w).Encode([]Worker{
				{WorkerID: "wrk-1", Name: "render-01", Agent: "claude-code", State: "running"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/workers/wrk-1/dcv":
			_ = json.NewEncoder(w).Encode(DCVStreamTicket{
				WorkerID:  "wrk-1",
				MachineID: "i-abc123",
				DCVURL:    "https://dcv.exorig.local/session/wrk-1",
				ExpiresAt: "30m",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/checkpoints/cp-1/export":
			var req ExportCheckpointRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(ExportCheckpointResult{
				CheckpointID:    "cp-1",
				Branch:          "exorig/cp-1",
				PRURL:           "https://github.com/org/repo/pull/42",
				LargeFilePolicy: req.LargeFilePolicy,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := NewClient(srv.URL, "tok-123", "tenant-alpha")
	c.HTTPClient = srv.Client()

	workers, err := c.ListWorkers(context.Background())
	if err != nil {
		t.Fatalf("ListWorkers failed: %v", err)
	}
	if len(workers) != 1 || workers[0].WorkerID != "wrk-1" {
		t.Fatalf("unexpected workers: %+v", workers)
	}

	ticket, err := c.GetDCVTicket(context.Background(), "wrk-1", 30)
	if err != nil {
		t.Fatalf("GetDCVTicket failed: %v", err)
	}
	if ticket.DCVURL != "https://dcv.exorig.local/session/wrk-1" {
		t.Fatalf("unexpected DCV URL: %s", ticket.DCVURL)
	}

	exp, err := c.ExportCheckpoint(context.Background(), "cp-1", ExportCheckpointRequest{
		LargeFilePolicy: "manifest-pointer",
	})
	if err != nil {
		t.Fatalf("ExportCheckpoint failed: %v", err)
	}
	if exp.Branch != "exorig/cp-1" || exp.LargeFilePolicy != "manifest-pointer" {
		t.Fatalf("unexpected export result: %+v", exp)
	}
}

func TestWrappedL3EnvelopesAlignment(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tenant":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tenant": map[string]any{
					"tenant_id":               "tenant-live",
					"budget_usd_monthly":      200.0,
					"spent_usd_current_month": 64.25,
					"max_concurrent_machines": 4,
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/tenant/invites":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["ttl_hours"] != float64(48) || body["expires_in_hours"] != float64(48) {
				http.Error(w, "expected ttl_hours and expires_in_hours", http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"invite": map[string]any{
					"code":                    "EXOR-WRAPPED-1234",
					"budget_usd_monthly":      150.0,
					"max_concurrent_machines": 4,
					"expires_at":              "2026-12-25T00:00:00Z",
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/invites/redeem":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tenant": map[string]any{
					"tenant_id": "tenant-joined",
				},
				"role":                   "operator",
				"token_refresh_required": true,
			})
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/tenant/byok/anthropic":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"provider": map[string]any{
					"provider":   "anthropic",
					"configured": true,
					"last4":      "4321",
					"updated_at": "2026-12-23T14:00:00Z",
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := NewClient(srv.URL, "tok-123", "tenant-live")
	c.HTTPClient = srv.Client()

	tenant, err := c.GetTenant(context.Background())
	if err != nil {
		t.Fatalf("GetTenant wrapped failed: %v", err)
	}
	if tenant.TenantID != "tenant-live" || tenant.SpentUSD != 64.25 {
		t.Fatalf("unexpected tenant profile: %+v", tenant)
	}

	inv, err := c.CreateTenantInvite(context.Background(), CreateInviteRequest{
		BudgetUSDMonthly:      150,
		MaxConcurrentMachines: 4,
		ExpiresInHours:        48,
	})
	if err != nil {
		t.Fatalf("CreateTenantInvite wrapped failed: %v", err)
	}
	if inv.EffectiveCode() != "EXOR-WRAPPED-1234" {
		t.Fatalf("unexpected invite code: %+v", inv)
	}

	redeemed, err := c.RedeemInvite(context.Background(), RedeemInviteRequest{Code: "EXOR-WRAPPED-1234"})
	if err != nil {
		t.Fatalf("RedeemInvite wrapped failed: %v", err)
	}
	if redeemed.TenantID != "tenant-joined" || !redeemed.TokenRefreshRequired {
		t.Fatalf("unexpected redeem result: %+v", redeemed)
	}

	byok, err := c.SetBYOK(context.Background(), "anthropic", "sk-ant-test-4321")
	if err != nil {
		t.Fatalf("SetBYOK wrapped failed: %v", err)
	}
	if byok.Provider != "anthropic" || !byok.Configured || byok.Last4 != "4321" {
		t.Fatalf("unexpected BYOK wrapped result: %+v", byok)
	}
}

func TestWorkerSpawnImageAndPromptEndpoints(t *testing.T) {
	var capturedImageID string
	var capturedVCPU int
	var capturedMemoryGB int
	var capturedPrompt string
	var capturedPushBranch string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			var body struct {
				AgentProfile string `json:"agentProfile"`
				Objective    string `json:"objective"`
				MachineSpec  struct {
					ImageID  string `json:"imageId"`
					Compute  string `json:"compute"`
					VCPU     int    `json:"vcpu"`
					MemoryGB int    `json:"memoryGb"`
				} `json:"machineSpec"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			capturedImageID = body.MachineSpec.ImageID
			capturedVCPU = body.MachineSpec.VCPU
			capturedMemoryGB = body.MachineSpec.MemoryGB
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":       "wrk-custom-img",
					"agentProfile":   body.AgentProfile,
					"actualProvider": "modal",
					"state":          "running",
					"machineSpec": map[string]any{
						"os":       "linux",
						"compute":  body.MachineSpec.Compute,
						"display":  "headless",
						"imageId":  body.MachineSpec.ImageID,
						"vcpu":     body.MachineSpec.VCPU,
						"memoryGb": body.MachineSpec.MemoryGB,
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-custom-img/prompt":
			var body PromptWorkerRequest
			_ = json.NewDecoder(r.Body).Decode(&body)
			capturedPrompt = body.Prompt
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"stopReason": "end_turn",
					"output":     "All checks passed.",
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-custom-img/push":
			var body PushWorkerRequest
			_ = json.NewDecoder(r.Body).Decode(&body)
			capturedPushBranch = body.Branch
			_ = json.NewEncoder(w).Encode(PushWorkerResult{
				Status:       "pushed",
				Branch:       body.Branch,
				CommitSHA:    "abc1234",
				FilesChanged: 3,
				PRURL:        "https://github.com/org/repo/pull/88",
				PRNumber:     88,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := NewClient(srv.URL, "tok-123", "tenant-live")
	c.HTTPClient = srv.Client()

	imageTag := "908244052941.dkr.ecr.us-east-2.amazonaws.com/exorig/custom-env:latest"
	worker, err := c.SpawnWorker(context.Background(), SpawnWorkerRequest{
		Agent:     "claude-code",
		Provider:  "modal",
		OS:        "linux",
		Compute:   "cpu-small",
		Display:   "headless",
		Pricing:   "spot",
		ImageID:   imageTag,
		VCPU:      8,
		MemoryGB:  16,
		Objective: "Inspect repository",
	})
	if err != nil {
		t.Fatalf("SpawnWorker failed: %v", err)
	}
	if capturedImageID != imageTag || capturedVCPU != 8 || capturedMemoryGB != 16 {
		t.Fatalf("expected imageId=%q vcpu=8 memoryGb=16, got %q %d %d", imageTag, capturedImageID, capturedVCPU, capturedMemoryGB)
	}
	if worker.WorkerID != "wrk-custom-img" || worker.Spec.ImageID != imageTag || worker.Spec.VCPU != 8 || worker.Spec.MemoryGB != 16 {
		t.Fatalf("unexpected decoded worker: %+v", worker)
	}

	res, err := c.PromptWorker(context.Background(), "wrk-custom-img", "Run unit tests")
	if err != nil {
		t.Fatalf("PromptWorker failed: %v", err)
	}
	if capturedPrompt != "Run unit tests" {
		t.Fatalf("expected prompt 'Run unit tests', got %q", capturedPrompt)
	}
	if res.StopReason != "end_turn" || res.Output != "All checks passed." {
		t.Fatalf("unexpected prompt result: %+v", res)
	}

	tr := true
	pushRes, err := c.PushWorker(context.Background(), "wrk-custom-img", PushWorkerRequest{
		Branch:        "exorig/feature-fast-cpu",
		CommitMessage: "Optimize build pipeline",
		CreatePR:      &tr,
		BaseBranch:    "main",
	})
	if err != nil {
		t.Fatalf("PushWorker failed: %v", err)
	}
	if capturedPushBranch != "exorig/feature-fast-cpu" || pushRes.PRURL != "https://github.com/org/repo/pull/88" || pushRes.CommitSHA != "abc1234" {
		t.Fatalf("unexpected push result: %+v", pushRes)
	}
}

func TestFractionalTotalBilledSecondsAndApiV1Status(t *testing.T) {
	var hitApiV1Status bool
	var hitApiV1Workers bool
	var hitApiV1Checkpoints bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/status":
			hitApiV1Status = true
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tenant_id": "tenant-live",
				"budget": map[string]any{
					"tenant_id":               "tenant-live",
					"billing_period":          "2026-12",
					"budget_usd_monthly":      500.0,
					"spent_usd":               12.34,
					"running_machines":        1,
					"max_concurrent_machines": 4,
				},
				"workers": []map[string]any{
					{
						"workerId":             "wrk-float-1",
						"agentProfile":         "claude-code",
						"state":                "running",
						"totalBilledSeconds":   1784.999,
						"total_billed_seconds": 1784.999,
						"estimatedCostUsd":     0.089,
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers":
			hitApiV1Workers = true
			_ = json.NewEncoder(w).Encode(map[string]any{
				"workers": []map[string]any{
					{
						"worker_id":            "wrk-float-1",
						"name":                 "wrk-float-1",
						"agent":                "claude-code",
						"state":                "running",
						"total_billed_seconds": 1784.999,
						"estimated_cost_usd":   0.089,
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-float-1":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":             "wrk-float-1",
					"agentProfile":         "claude-code",
					"state":                "running",
					"totalBilledSeconds":   1784.999,
					"total_billed_seconds": 1784.999,
					"estimatedCostUsd":     0.089,
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/checkpoints":
			hitApiV1Checkpoints = true
			_ = json.NewEncoder(w).Encode(map[string]any{
				"checkpoints": []Checkpoint{
					{CheckpointID: "cp-v1", Intent: "Verified api/v1 checkpoints"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := NewClient(srv.URL, "tok-live", "tenant-live")
	c.HTTPClient = srv.Client()

	st, err := c.GetStatus(context.Background())
	if err != nil {
		t.Fatalf("GetStatus failed: %v", err)
	}
	if !hitApiV1Status || st.TenantID != "tenant-live" || len(st.Workers) != 1 || st.Workers[0].TotalBilledSeconds != 1784.999 {
		t.Fatalf("unexpected GetStatus result (hit=%v): %+v", hitApiV1Status, st)
	}

	workers, err := c.ListWorkers(context.Background())
	if err != nil {
		t.Fatalf("ListWorkers failed on fractional total_billed_seconds: %v", err)
	}
	if !hitApiV1Workers || len(workers) != 1 || workers[0].TotalBilledSeconds != 1784.999 {
		t.Fatalf("unexpected ListWorkers result: %+v", workers)
	}

	worker, err := c.GetWorker(context.Background(), "wrk-float-1")
	if err != nil {
		t.Fatalf("GetWorker failed on fractional total_billed_seconds: %v", err)
	}
	if worker.TotalBilledSeconds != 1784.999 || worker.EstimatedCostUSD != 0.089 {
		t.Fatalf("unexpected GetWorker telemetry: %+v", worker)
	}

	cps, err := c.ListCheckpoints(context.Background())
	if err != nil || !hitApiV1Checkpoints || len(cps) != 1 || cps[0].CheckpointID != "cp-v1" {
		t.Fatalf("ListCheckpoints /api/v1 failed: err=%v hit=%v cps=%+v", err, hitApiV1Checkpoints, cps)
	}
}
