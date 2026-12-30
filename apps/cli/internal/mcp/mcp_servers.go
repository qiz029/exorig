package mcp

import (
	"context"
	"fmt"
)

func remoteMcpServerToolDefinitions() []toolDefinition {
	return []toolDefinition{
		{
			Name:        "exorig_mcp_server_list",
			Description: "List registered external remote MCP servers and their zero-leak Hub proxy URLs, transport, enabled state, rate/daily limits, and usage (works with both Owner session and EXORIG_BOARD_TOKEN inside cloud workers).",
			InputSchema: map[string]any{
				"type":       "object",
				"properties": map[string]any{},
			},
		},
	}
}

func (s *Server) dispatchRemoteMcpServerTool(ctx context.Context, name string, _ map[string]any) (any, error) {
	switch name {
	case "exorig_mcp_server_list":
		client, err := s.loadBoardClient(ctx)
		if err != nil {
			return nil, err
		}
		servers, err := client.ListRemoteMcpServers(ctx)
		if err != nil {
			return nil, err
		}
		return map[string]any{"servers": servers}, nil
	default:
		return nil, fmt.Errorf("unknown remote mcp server tool %q", name)
	}
}
