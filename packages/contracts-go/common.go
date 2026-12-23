// Package contracts defines versioned, domain-agnostic L0-L3 cross-language contracts for ExoRig.
package contracts

import (
	"fmt"
	"regexp"
	"strings"
	"time"
)

const SchemaVersion = "1.0"

var (
	tenantIDRegexp      = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{1,63}$`)
	identifierRegexp    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$`)
	s3URIRegexp         = regexp.MustCompile(`^s3://[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](/.*)?$`)
	awsAccountIDRegexp  = regexp.MustCompile(`^[0-9]{12}$`)
	billingPeriodRegexp = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}$`)
	exportBranchRegexp  = regexp.MustCompile(`^exorig/cp-[A-Za-z0-9._-]+$`)
	sha256HexRegexp     = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

// ErrorPayload represents a structured domain-agnostic API error.
type ErrorPayload struct {
	Code    string         `json:"code"`
	Message string         `json:"message"`
	Details map[string]any `json:"details,omitempty"`
}

func validateSchemaVersion(v string) error {
	if v != SchemaVersion {
		return fmt.Errorf("invalid schema_version %q: expected %q", v, SchemaVersion)
	}
	return nil
}

func validateTenantID(id string) error {
	if !tenantIDRegexp.MatchString(id) {
		return fmt.Errorf("invalid tenant_id %q", id)
	}
	return nil
}

func validateIdentifier(field, id string) error {
	if !identifierRegexp.MatchString(id) {
		return fmt.Errorf("invalid %s %q", field, id)
	}
	return nil
}

func validateS3URI(field, uri string) error {
	if !s3URIRegexp.MatchString(uri) {
		return fmt.Errorf("invalid %s %q: must be s3:// URI", field, uri)
	}
	return nil
}

func validateTimestamp(field string, t time.Time) error {
	if t.IsZero() {
		return fmt.Errorf("%s is required", field)
	}
	return nil
}

func validateNonEmpty(field, val string) error {
	if strings.TrimSpace(val) == "" {
		return fmt.Errorf("%s is required", field)
	}
	return nil
}
