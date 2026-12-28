#!/usr/bin/env bash
set -euo pipefail

# ExoRig Generic Linux Worker Entrypoint
# Idempotently ensures the local `exorig mcp` stdio server is pre-registered for
# Claude Code ($HOME/.claude.json) and Codex ($HOME/.codex/config.toml) without
# clobbering existing user preferences, other MCP servers, restored snapshots,
# or injected credential files (such as $HOME/.codex/auth.json).

ensure_claude_mcp() {
  local home_dir="$1"
  local claude_file="${home_dir}/.claude.json"

  if [[ ! -d "${home_dir}" ]] || [[ ! -w "${home_dir}" ]]; then
    echo "[exorig-worker-entrypoint] warning: home dir ${home_dir} not writable; skipping .claude.json MCP setup" >&2
    return 0
  fi

  if [[ ! -s "${claude_file}" ]]; then
    local tmp_file
    tmp_file="$(mktemp "${home_dir}/.claude.json.tmp.XXXXXX")"
    cat > "${tmp_file}" <<'EOF'
{
  "mcpServers": {
    "exorig": {
      "type": "stdio",
      "command": "exorig",
      "args": ["mcp"]
    }
  }
}
EOF
    chmod 0644 "${tmp_file}"
    mv "${tmp_file}" "${claude_file}"
    return 0
  fi

  if ! command -v jq >/dev/null 2>&1; then
    echo "[exorig-worker-entrypoint] warning: jq not found; leaving existing ${claude_file} unchanged" >&2
    return 0
  fi

  # Validate existing JSON is an object before touching it; never clobber malformed user files.
  if ! jq -e 'type == "object"' "${claude_file}" >/dev/null 2>&1; then
    echo "[exorig-worker-entrypoint] warning: ${claude_file} is not a JSON object; leaving unchanged" >&2
    return 0
  fi

  # Respect existing exorig MCP entry if already configured.
  if jq -e '(.mcpServers | type == "object") and (.mcpServers.exorig != null)' "${claude_file}" >/dev/null 2>&1; then
    return 0
  fi

  local tmp_file
  tmp_file="$(mktemp "${home_dir}/.claude.json.tmp.XXXXXX")"
  if jq '
    .mcpServers = (
      (if (.mcpServers | type) == "object" then .mcpServers else {} end)
      + { "exorig": { "type": "stdio", "command": "exorig", "args": ["mcp"] } }
    )
  ' "${claude_file}" > "${tmp_file}"; then
    chmod 0644 "${tmp_file}"
    mv "${tmp_file}" "${claude_file}"
  else
    rm -f "${tmp_file}"
    echo "[exorig-worker-entrypoint] warning: failed to merge exorig MCP into ${claude_file}; leaving unchanged" >&2
  fi
}

ensure_codex_mcp() {
  local home_dir="$1"
  local codex_dir="${home_dir}/.codex"
  local codex_file="${codex_dir}/config.toml"

  if ! mkdir -p "${codex_dir}" 2>/dev/null || [[ ! -w "${codex_dir}" ]]; then
    echo "[exorig-worker-entrypoint] warning: codex dir ${codex_dir} not writable; skipping config.toml MCP setup" >&2
    return 0
  fi

  if [[ ! -s "${codex_file}" ]]; then
    local tmp_file
    tmp_file="$(mktemp "${codex_dir}/config.toml.tmp.XXXXXX")"
    cat > "${tmp_file}" <<'EOF'
[mcp_servers.exorig]
command = "exorig"
args = ["mcp"]
EOF
    chmod 0644 "${tmp_file}"
    mv "${tmp_file}" "${codex_file}"
    return 0
  fi

  # Respect existing [mcp_servers.exorig] block if already present.
  if grep -Eq '^[[:space:]]*\[mcp_servers\.exorig\][[:space:]]*$' "${codex_file}"; then
    return 0
  fi

  local tmp_file
  tmp_file="$(mktemp "${codex_dir}/config.toml.tmp.XXXXXX")"
  cat "${codex_file}" > "${tmp_file}"
  # Ensure separating newline before appending the new table section.
  printf '\n[mcp_servers.exorig]\ncommand = "exorig"\nargs = ["mcp"]\n' >> "${tmp_file}"
  chmod 0644 "${tmp_file}"
  mv "${tmp_file}" "${codex_file}"
}

ensure_exorig_mcp_config() {
  local home_dir="${HOME:-/home/exorig}"
  ensure_claude_mcp "${home_dir}" || true
  ensure_codex_mcp "${home_dir}" || true
}

ensure_exorig_mcp_config

if [[ "${1:-}" == "--init-only" ]]; then
  exit 0
fi

if [[ "$#" -eq 0 ]]; then
  exec exorig-sidecar serve --port "${EXORIG_SIDECAR_PORT:-9443}" --workspace "${EXORIG_WORKSPACE_DIR:-/workspace}" --scratch "${EXORIG_SCRATCH_DIR:-/scratch}"
fi

exec "$@"
