package mcp

import "strings"

func assetToolDefinitions() []toolDefinition {
	var tools []toolDefinition
	add := func(name, description, required, fields string) {
		props := map[string]any{}
		for _, k := range strings.Fields(required + " " + fields) {
			p := map[string]any{"type": "string"}
			switch k {
			case "id":
				p["description"] = "Asset ID. Get, preview and download also accept exorig://assets/<id>@<version>."
			case "version", "max_triangles", "limit", "offset", "estimated_cents", "ttl_seconds":
				p["type"] = "integer"
			case "tags", "engines", "references", "goals":
				p["type"] = "array"
				p["items"] = map[string]string{"type": "string"}
			case "properties", "provenance", "roles", "constraints":
				p["type"] = "object"
				p["additionalProperties"] = true
			case "status":
				p["enum"] = []string{"draft", "ready", "deprecated"}
			case "qa":
				p["enum"] = []string{"unknown", "pass", "warn", "fail"}
			}
			props[k] = p
		}
		schema := map[string]any{"type": "object", "properties": props}
		if required != "" {
			schema["required"] = strings.Fields(required)
		}
		tools = append(tools, toolDefinition{Name: "exorig_asset_" + name, Description: description, InputSchema: schema})
	}
	const meta = "description tags engines collection style license properties provenance qa status subject token"
	add("search", "Search tenant assets by BM25 keywords and AND filters before generating. Free-form types and engines. Properties match exactly. Limit 1–100.", "", "query tags type engine format collection style license properties qa status max_triangles limit offset")
	add("get", "Read the manifest, provenance and SHA-256 digests for a pinned or latest version.", "id", "version")
	add("preview", "Get a temporary preview link. Optional path selects one file.", "id", "version path")
	add("download", "Verify and restore the package under a NEW local destination directory. Pin version for reproducibility. Never execute untrusted files.", "id destination", "version path")
	add("upload", "Publish one local file or a directory as a new asset. Only include intended files. Map relative paths to roles such as preview, source or runtime. Default draft.", "source name type", meta+" roles")
	add("publish_version", "Publish a replacement file package with the current version as base. Defaults to draft with unknown QA.", "id version source", "name type roles "+meta)
	add("promote", "Copy a named worker artifact into the tenant library.", "worker_id filename name type", meta)
	add("update", "Create a new version with edited metadata and unchanged files. Supply current version.", "id version", "name type "+meta)
	add("collections", "Read style guides, production goals and reference IDs. Owner can save a collection by supplying name and guide.", "", "name guide references constraints goals")
	add("usage", "Read storage, daily production limits and UTC budget reservations before starting work.", "", "")
	add("next", "Claim the next missing collection goal and reserve cost. Search for similar assets before generating. Upload with collection, claim.subject and claim.token. Repeat until claim=null or budget exhausted.", "collection", "estimated_cents ttl_seconds")
	add("claim", "Claim one generation subject, e.g. collection/tree/pine. Reserve estimated cents. Supply subject and returned token on upload.", "subject", "estimated_cents ttl_seconds")
	add("release", "Release an abandoned claim. Reserved costs stay charged for the UTC day.", "subject token", "")
	return tools
}
