package main

import "testing"

func TestResolveCheckpointStoreMode(t *testing.T) {
	cases := []struct {
		name             string
		explicit         string
		leaseStoreMode   string
		checkpointsTable string
		want             string
	}{
		{"offline default", "", "memory", "", "memory"},
		{"explicit memory overrides ddb", "memory", "dynamodb", "exorig-checkpoints", "memory"},
		{"explicit dynamodb", "dynamodb", "memory", "", "dynamodb"},
		{"auto dynamodb when hub has lease ddb and table", "", "dynamodb", "exorig-checkpoints", "dynamodb"},
		{"unset table stays memory", "", "dynamodb", "", "memory"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := resolveCheckpointStoreMode(tc.explicit, tc.leaseStoreMode, tc.checkpointsTable)
			if got != tc.want {
				t.Fatalf("resolveCheckpointStoreMode(%q, %q, %q) = %q, want %q",
					tc.explicit, tc.leaseStoreMode, tc.checkpointsTable, got, tc.want)
			}
		})
	}
}
