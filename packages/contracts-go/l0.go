package contracts

import (
	"fmt"
	"time"
)

type IsolationMode string

const (
	IsolationModeSingleAccountBridge IsolationMode = "single-account-bridge"
	IsolationModeAWSOrganizations    IsolationMode = "aws-organizations"
	IsolationModeBYOC                IsolationMode = "byoc"
)

type HardStopAction string

const (
	HardStopActionSnapshotAndStop HardStopAction = "snapshot_and_stop"
	HardStopActionTerminateAll    HardStopAction = "terminate_all"
)

type BudgetPolicy struct {
	TenantID              string  `json:"tenant_id"`
	BudgetUSDMonthly      float64 `json:"budget_usd_monthly"`
	WarningThresholdPct   float64 `json:"warning_threshold_pct"`
	HardStopThresholdPct  float64 `json:"hard_stop_threshold_pct"`
	MaxConcurrentMachines int     `json:"max_concurrent_machines"`
	EnforceHardStop       bool    `json:"enforce_hard_stop"`
}

func (b BudgetPolicy) Validate() error {
	if err := validateTenantID(b.TenantID); err != nil {
		return err
	}
	if b.BudgetUSDMonthly <= 0 {
		return fmt.Errorf("budget_usd_monthly must be > 0")
	}
	if b.WarningThresholdPct < 1 || b.WarningThresholdPct > 100 {
		return fmt.Errorf("warning_threshold_pct must be between 1 and 100")
	}
	if b.HardStopThresholdPct < 1 || b.HardStopThresholdPct > 100 {
		return fmt.Errorf("hard_stop_threshold_pct must be between 1 and 100")
	}
	if b.MaxConcurrentMachines < 1 {
		return fmt.Errorf("max_concurrent_machines must be >= 1")
	}
	return nil
}

type TenantContext struct {
	SchemaVersion   string            `json:"schema_version"`
	TenantID        string            `json:"tenant_id"`
	DisplayName     string            `json:"display_name,omitempty"`
	IsolationMode   IsolationMode     `json:"isolation_mode"`
	AWSAccountID    string            `json:"aws_account_id"`
	AWSRegion       string            `json:"aws_region"`
	VPCID           string            `json:"vpc_id"`
	SecurityGroupID string            `json:"security_group_id"`
	IAMRoleARN      string            `json:"iam_role_arn"`
	S3Prefix        string            `json:"s3_prefix"`
	SecretsPrefix   string            `json:"secrets_prefix"`
	BudgetPolicy    BudgetPolicy      `json:"budget_policy"`
	Tags            map[string]string `json:"tags,omitempty"`
	CreatedAt       time.Time         `json:"created_at"`
}

func (t TenantContext) Validate() error {
	if err := validateSchemaVersion(t.SchemaVersion); err != nil {
		return err
	}
	if err := validateTenantID(t.TenantID); err != nil {
		return err
	}
	switch t.IsolationMode {
	case IsolationModeSingleAccountBridge, IsolationModeAWSOrganizations, IsolationModeBYOC:
	default:
		return fmt.Errorf("invalid isolation_mode %q", t.IsolationMode)
	}
	if !awsAccountIDRegexp.MatchString(t.AWSAccountID) {
		return fmt.Errorf("invalid aws_account_id %q", t.AWSAccountID)
	}
	for field, val := range map[string]string{
		"aws_region":        t.AWSRegion,
		"vpc_id":            t.VPCID,
		"security_group_id": t.SecurityGroupID,
		"iam_role_arn":      t.IAMRoleARN,
		"secrets_prefix":    t.SecretsPrefix,
	} {
		if err := validateNonEmpty(field, val); err != nil {
			return err
		}
	}
	if err := validateS3URI("s3_prefix", t.S3Prefix); err != nil {
		return err
	}
	if err := t.BudgetPolicy.Validate(); err != nil {
		return fmt.Errorf("budget_policy: %w", err)
	}
	if err := validateTimestamp("created_at", t.CreatedAt); err != nil {
		return err
	}
	return nil
}

type RealtimeUsage struct {
	SchemaVersion         string    `json:"schema_version"`
	TenantID              string    `json:"tenant_id"`
	BillingPeriod         string    `json:"billing_period"`
	SpentUSD              float64   `json:"spent_usd"`
	BudgetUSDMonthly      float64   `json:"budget_usd_monthly"`
	UtilizationPct        float64   `json:"utilization_pct"`
	RunningMachines       int       `json:"running_machines"`
	MaxConcurrentMachines int       `json:"max_concurrent_machines"`
	QuotaRemainingUSD     float64   `json:"quota_remaining_usd"`
	WarningTriggered      bool      `json:"warning_triggered,omitempty"`
	HardStopTriggered     bool      `json:"hard_stop_triggered,omitempty"`
	ComputedAt            time.Time `json:"computed_at"`
}

func (u RealtimeUsage) Validate() error {
	if err := validateSchemaVersion(u.SchemaVersion); err != nil {
		return err
	}
	if err := validateTenantID(u.TenantID); err != nil {
		return err
	}
	if !billingPeriodRegexp.MatchString(u.BillingPeriod) {
		return fmt.Errorf("invalid billing_period %q", u.BillingPeriod)
	}
	if u.SpentUSD < 0 || u.BudgetUSDMonthly <= 0 || u.UtilizationPct < 0 || u.QuotaRemainingUSD < 0 {
		return fmt.Errorf("invalid numeric usage metrics")
	}
	if u.RunningMachines < 0 || u.MaxConcurrentMachines < 1 {
		return fmt.Errorf("invalid machine concurrency counts")
	}
	return validateTimestamp("computed_at", u.ComputedAt)
}

type BudgetHardStopEvent struct {
	SchemaVersion      string         `json:"schema_version"`
	EventID            string         `json:"event_id"`
	EventType          string         `json:"event_type"`
	TenantID           string         `json:"tenant_id"`
	SpentUSD           float64        `json:"spent_usd"`
	BudgetUSDMonthly   float64        `json:"budget_usd_monthly"`
	UtilizationPct     float64        `json:"utilization_pct"`
	Action             HardStopAction `json:"action"`
	AffectedMachineIDs []string       `json:"affected_machine_ids"`
	Reason             string         `json:"reason"`
	TriggeredAt        time.Time      `json:"triggered_at"`
}

func (e BudgetHardStopEvent) Validate() error {
	if err := validateSchemaVersion(e.SchemaVersion); err != nil {
		return err
	}
	if err := validateIdentifier("event_id", e.EventID); err != nil {
		return err
	}
	if e.EventType != "budget.hard_stop" {
		return fmt.Errorf("invalid event_type %q", e.EventType)
	}
	if err := validateTenantID(e.TenantID); err != nil {
		return err
	}
	if e.SpentUSD < 0 || e.BudgetUSDMonthly <= 0 || e.UtilizationPct < 0 {
		return fmt.Errorf("invalid budget figures")
	}
	switch e.Action {
	case HardStopActionSnapshotAndStop, HardStopActionTerminateAll:
	default:
		return fmt.Errorf("invalid action %q", e.Action)
	}
	if err := validateNonEmpty("reason", e.Reason); err != nil {
		return err
	}
	return validateTimestamp("triggered_at", e.TriggeredAt)
}

type BootstrapWorkspaceRequest struct {
	WorkspaceName         string  `json:"workspace_name"`
	BudgetUSDMonthly      float64 `json:"budget_usd_monthly"`
	MaxConcurrentMachines int     `json:"max_concurrent_machines"`
}

func (r BootstrapWorkspaceRequest) Validate() error {
	if err := validateNonEmpty("workspace_name", r.WorkspaceName); err != nil {
		return err
	}
	if len(r.WorkspaceName) > 128 {
		return fmt.Errorf("workspace_name exceeds max length 128")
	}
	if r.BudgetUSDMonthly <= 0 {
		return fmt.Errorf("budget_usd_monthly must be > 0")
	}
	if r.MaxConcurrentMachines < 1 {
		return fmt.Errorf("max_concurrent_machines must be >= 1")
	}
	return nil
}
