package contracts

import (
	"fmt"
	"time"
)

type MachineProvider string

const (
	MachineProviderAWSEC2    MachineProvider = "aws-ec2"
	MachineProviderModal     MachineProvider = "modal"
	MachineProviderBareMetal MachineProvider = "bare-metal"
	MachineProviderMock      MachineProvider = "mock"
)

type MachineProviderKind string

const (
	MachineProviderKindAuto   MachineProviderKind = "auto"
	MachineProviderKindAWSEC2 MachineProviderKind = "aws-ec2"
	MachineProviderKindModal  MachineProviderKind = "modal"
)

type ActualMachineProvider string

const (
	ActualMachineProviderAWSEC2 ActualMachineProvider = "aws-ec2"
	ActualMachineProviderModal  ActualMachineProvider = "modal"
	ActualMachineProviderMock   ActualMachineProvider = "mock"
)

type MachineOS string

const (
	MachineOSWindows MachineOS = "windows"
	MachineOSLinux   MachineOS = "linux"
)

type ComputeProfile string

const (
	ComputeProfileCPUSmall ComputeProfile = "cpu-small"
	ComputeProfileCPULarge ComputeProfile = "cpu-large"
	ComputeProfileGPUL4    ComputeProfile = "gpu-l4"
	ComputeProfileGPUA10G  ComputeProfile = "gpu-a10g"
)

type DisplayMode string

const (
	DisplayModeHeadless   DisplayMode = "headless"
	DisplayModeVirtualGUI DisplayMode = "virtual-gui"
)

type PricingModel string

const (
	PricingModelSpot     PricingModel = "spot"
	PricingModelOnDemand PricingModel = "on-demand"
)

type MachineState string

const (
	MachineStateProvisioning MachineState = "provisioning"
	MachineStateRunning      MachineState = "running"
	MachineStateStopping     MachineState = "stopping"
	MachineStateStopped      MachineState = "stopped"
	MachineStateSnapshotting MachineState = "snapshotting"
	MachineStateTerminating  MachineState = "terminating"
	MachineStateTerminated   MachineState = "terminated"
	MachineStateFailed       MachineState = "failed"
)

type ExecSession string

const (
	ExecSessionShell ExecSession = "shell"
	ExecSessionGUI   ExecSession = "gui"
)

type DisplayStreamProtocol string

const (
	DisplayStreamProtocolNICEDCV DisplayStreamProtocol = "nice-dcv"
)

type MachineSpec struct {
	OS             MachineOS         `json:"os"`
	Compute        ComputeProfile    `json:"compute"`
	Display        DisplayMode       `json:"display"`
	ScratchNVMe    bool              `json:"scratch_nvme"`
	Pricing        PricingModel      `json:"pricing"`
	ImageID        string            `json:"image_id"`
	TTLIdleMinutes int               `json:"ttl_idle_minutes"`
	TTLMaxMinutes  int                 `json:"ttl_max_minutes"`
	Provider       MachineProviderKind `json:"provider,omitempty"`
	Labels         map[string]string   `json:"labels,omitempty"`
}

func (s MachineSpec) Validate() error {
	switch s.OS {
	case MachineOSWindows, MachineOSLinux:
	default:
		return fmt.Errorf("invalid os %q", s.OS)
	}
	switch s.Compute {
	case ComputeProfileCPUSmall, ComputeProfileCPULarge, ComputeProfileGPUL4, ComputeProfileGPUA10G:
	default:
		return fmt.Errorf("invalid compute %q", s.Compute)
	}
	switch s.Display {
	case DisplayModeHeadless, DisplayModeVirtualGUI:
	default:
		return fmt.Errorf("invalid display %q", s.Display)
	}
	switch s.Pricing {
	case PricingModelSpot, PricingModelOnDemand:
	default:
		return fmt.Errorf("invalid pricing %q", s.Pricing)
	}
	if err := validateNonEmpty("image_id", s.ImageID); err != nil {
		return err
	}
	if s.TTLIdleMinutes < 1 {
		return fmt.Errorf("ttl_idle_minutes must be >= 1")
	}
	if s.TTLMaxMinutes < 1 {
		return fmt.Errorf("ttl_max_minutes must be >= 1")
	}
	if s.Provider != "" {
		if err := validateMachineProviderKind(s.Provider); err != nil {
			return err
		}
	}
	return nil
}

func validateMachineProviderKind(p MachineProviderKind) error {
	switch p {
	case MachineProviderKindAuto, MachineProviderKindAWSEC2, MachineProviderKindModal:
		return nil
	default:
		return fmt.Errorf("invalid provider kind %q", p)
	}
}

func validateActualMachineProvider(p ActualMachineProvider) error {
	switch p {
	case ActualMachineProviderAWSEC2, ActualMachineProviderModal, ActualMachineProviderMock:
		return nil
	default:
		return fmt.Errorf("invalid actual_provider %q", p)
	}
}

func validateMachineProvider(p MachineProvider) error {
	switch p {
	case MachineProviderAWSEC2, MachineProviderModal, MachineProviderBareMetal, MachineProviderMock:
		return nil
	default:
		return fmt.Errorf("invalid provider %q", p)
	}
}

type MachineRecord struct {
	SchemaVersion      string          `json:"schema_version"`
	MachineID          string          `json:"machine_id"`
	TenantID           string          `json:"tenant_id"`
	Provider           MachineProvider       `json:"provider"`
	ActualProvider     ActualMachineProvider `json:"actual_provider,omitempty"`
	RoutingReason      string                `json:"routing_reason,omitempty"`
	ProviderInstanceID string                `json:"provider_instance_id"`
	Spec               MachineSpec     `json:"spec"`
	State              MachineState    `json:"state"`
	PrivateIP          string          `json:"private_ip,omitempty"`
	HourlyRateUSD      float64         `json:"hourly_rate_usd,omitempty"`
	WorkerID           string          `json:"worker_id,omitempty"`
	CreatedAt          time.Time       `json:"created_at"`
	LastActiveAt       time.Time       `json:"last_active_at"`
	ExpiresAt          time.Time       `json:"expires_at"`
	TerminatedAt       *time.Time      `json:"terminated_at,omitempty"`
}

func (m MachineRecord) Validate() error {
	if err := validateSchemaVersion(m.SchemaVersion); err != nil {
		return err
	}
	if err := validateIdentifier("machine_id", m.MachineID); err != nil {
		return err
	}
	if err := validateTenantID(m.TenantID); err != nil {
		return err
	}
	if err := validateMachineProvider(m.Provider); err != nil {
		return err
	}
	if m.ActualProvider != "" {
		if err := validateActualMachineProvider(m.ActualProvider); err != nil {
			return err
		}
	}
	if len(m.RoutingReason) > 256 {
		return fmt.Errorf("routing_reason exceeds max length 256")
	}
	if err := validateNonEmpty("provider_instance_id", m.ProviderInstanceID); err != nil {
		return err
	}
	if err := m.Spec.Validate(); err != nil {
		return fmt.Errorf("spec: %w", err)
	}
	switch m.State {
	case MachineStateProvisioning, MachineStateRunning, MachineStateStopping,
		MachineStateStopped, MachineStateSnapshotting, MachineStateTerminating,
		MachineStateTerminated, MachineStateFailed:
	default:
		return fmt.Errorf("invalid state %q", m.State)
	}
	if err := validateTimestamp("created_at", m.CreatedAt); err != nil {
		return err
	}
	if err := validateTimestamp("last_active_at", m.LastActiveAt); err != nil {
		return err
	}
	return validateTimestamp("expires_at", m.ExpiresAt)
}

type ExecRequest struct {
	MachineID      string            `json:"machine_id"`
	Command        string            `json:"command"`
	Args           []string          `json:"args,omitempty"`
	Session        ExecSession       `json:"session"`
	Cwd            string            `json:"cwd,omitempty"`
	Env            map[string]string `json:"env,omitempty"`
	TimeoutSeconds int               `json:"timeout_seconds,omitempty"`
}

func (r ExecRequest) Validate() error {
	if err := validateIdentifier("machine_id", r.MachineID); err != nil {
		return err
	}
	if err := validateNonEmpty("command", r.Command); err != nil {
		return err
	}
	switch r.Session {
	case ExecSessionShell, ExecSessionGUI:
	default:
		return fmt.Errorf("invalid session %q", r.Session)
	}
	if r.TimeoutSeconds < 0 || r.TimeoutSeconds > 3600 {
		return fmt.Errorf("timeout_seconds must be between 0 and 3600")
	}
	return nil
}

type ExecResult struct {
	MachineID   string    `json:"machine_id"`
	ExitCode    int       `json:"exit_code"`
	Stdout      string    `json:"stdout"`
	Stderr      string    `json:"stderr"`
	DurationMS  int64     `json:"duration_ms"`
	TimedOut    bool      `json:"timed_out"`
	CompletedAt time.Time `json:"completed_at"`
}

func (r ExecResult) Validate() error {
	if err := validateIdentifier("machine_id", r.MachineID); err != nil {
		return err
	}
	if r.DurationMS < 0 {
		return fmt.Errorf("duration_ms must be >= 0")
	}
	return validateTimestamp("completed_at", r.CompletedAt)
}

type DisplayStreamTicket struct {
	SchemaVersion  string                `json:"schema_version"`
	TicketID       string                `json:"ticket_id"`
	MachineID      string                `json:"machine_id"`
	TenantID       string                `json:"tenant_id"`
	Protocol       DisplayStreamProtocol `json:"protocol"`
	StreamURL      string                `json:"stream_url"`
	AuthToken      string                `json:"auth_token"`
	TTLMinutes     int                   `json:"ttl_minutes"`
	MaxBitrateKbps int                   `json:"max_bitrate_kbps,omitempty"`
	IssuedAt       time.Time             `json:"issued_at"`
	ExpiresAt      time.Time             `json:"expires_at"`
}

func (t DisplayStreamTicket) Validate() error {
	if err := validateSchemaVersion(t.SchemaVersion); err != nil {
		return err
	}
	if err := validateIdentifier("ticket_id", t.TicketID); err != nil {
		return err
	}
	if err := validateIdentifier("machine_id", t.MachineID); err != nil {
		return err
	}
	if err := validateTenantID(t.TenantID); err != nil {
		return err
	}
	if t.Protocol != DisplayStreamProtocolNICEDCV {
		return fmt.Errorf("invalid protocol %q", t.Protocol)
	}
	if err := validateNonEmpty("stream_url", t.StreamURL); err != nil {
		return err
	}
	if err := validateNonEmpty("auth_token", t.AuthToken); err != nil {
		return err
	}
	if t.TTLMinutes < 1 || t.TTLMinutes > 240 {
		return fmt.Errorf("ttl_minutes must be between 1 and 240")
	}
	if err := validateTimestamp("issued_at", t.IssuedAt); err != nil {
		return err
	}
	return validateTimestamp("expires_at", t.ExpiresAt)
}
