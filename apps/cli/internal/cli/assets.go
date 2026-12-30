package cli

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
)

func runAsset(ctx context.Context, args []string, deps Dependencies) error {
	if len(args) < 1 || len(args) > 2 {
		return errors.New("usage: exorig asset <search|get|download|preview|upload|publish-version|update|promote|collections|usage|policy|next|claim|release> [JSON object]")
	}
	input := map[string]any{}
	if len(args) == 2 {
		if err := json.Unmarshal([]byte(args[1]), &input); err != nil || input == nil {
			return errors.New("provide one JSON object as asset arguments")
		}
	}
	client, _, err := loadWorkerClient(ctx, deps)
	if err != nil {
		return err
	}
	result, err := client.Asset(ctx, strings.ReplaceAll(args[0], "-", "_"), input)
	if err != nil {
		return err
	}
	return writeJSON(deps.Out, result)
}
