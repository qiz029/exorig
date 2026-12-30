# Tenant asset library

The Assets tab, CLI and MCP server share a private catalog across all projects and workers in one tenant. A package is a set of relative paths and immutable file contents. Workers can keep source, runtime output, textures, preview media and quality reports together. Publishing a new version never changes an earlier one.

## Start with a package

Build a clean directory containing only the files you intend to share. Keep paths relative to the root the target engine expects. Include Unity `.meta` files, Unreal `.uasset` companions, Godot `.tscn` and `.tres` dependencies, shader includes, font licenses, external glTF buffers or custom runtime data as needed. The library preserves file bytes and paths. The worker is responsible for engine compatibility, dependencies, licenses and import validation.

```sh
exorig asset upload '{"source":"./pine","name":"松树 Pine","type":"foliage","collection":"Forest","engines":["Godot","Unity"],"tags":["pine","low-poly"],"roles":{"preview.png":"preview","pine.glb":"runtime","pine.blend":"source"},"properties":{"triangles":820,"units":"m"}}'
exorig asset search '{"query":"松树 pine","engine":"Godot","format":"glb","max_triangles":1500}'
```

The CLI accepts one JSON object and prints JSON. Replace the sample ID with the upload result. Use the base version when updating. Record the immutable reference in your project manifest.

```sh
exorig asset get '{"id":"ast_12345678-1234-1234-1234-123456789abc"}'
exorig asset update '{"id":"ast_12345678-1234-1234-1234-123456789abc","version":1,"status":"ready","qa":"pass"}'
exorig asset download '{"id":"exorig://assets/ast_12345678-1234-1234-1234-123456789abc@2","destination":"./imports/pine"}'
exorig asset publish-version '{"id":"ast_12345678-1234-1234-1234-123456789abc","version":2,"source":"./pine-v3"}'
```

Only record QA pass after validation. A replacement starts in draft with unknown QA unless explicitly supplied. Re-submit properties and provenance for the new files. A metadata update creates a version referencing the old bytes. Download requires a new destination directory. It verifies lengths and SHA-256 before moving the directory into place. Download counters reflect issued requests including partial downloads. Per-project counts come from authenticated worker requests.

## Worker production loop

In Assets → Collections, the owner sets a style guide, references and desired assets. In Limits, set a quota, daily worker publication cap, optional QA gate and estimated-cost reservation limit. The equivalent CLI commands are shown below.

```sh
exorig asset collections '{"name":"Forest","guide":"Stylized pine forest. Meter scale. Ground pivot.","goals":["Pine sapling","Fallen log","Pine cone"],"constraints":{"max_triangles":1500}}'
exorig asset policy '{"daily_versions":10,"daily_budget_cents":500,"require_claim":true,"require_qa":true}'
```

Give an existing Worker or Foreman this assignment.

> Check asset usage. Call exorig_asset_next for Forest with an honest estimate in cents. Check the returned candidates, guide and references. Reuse compatible work before generating anything. If a new asset is needed, prepare one clean package, run engine QA, upload with the collection name, claim subject and token, and record its pinned ID. Release abandoned claims. Repeat until no work is available, your worker deadline approaches or the budget is exhausted. Report issues on the board.

The user starts workers through the existing project workflow. Saving a collection never starts a machine or incurs a generation charge. Multiple workers can claim different goals. Active leases are skipped. A completed goal is recognized by matching the asset name or a successful publication linked to the goal. Failed QA and deprecated assets are excluded. A draft awaiting review prevents duplicate generation. The default lease is one hour, configurable from 60 to 86,400 seconds. Expired or released tasks can be claimed again.

Cost reservations use worker-supplied estimates and reset at UTC midnight. They survive release and expiry. A positive daily budget requires a claim with a positive estimate. The actual compute and external tool budgets still need their existing controls. Defaults are 100 GiB of logical storage, 500 worker versions per UTC day and no estimated-cost limit. Each file publication counts its entire manifest toward quota, even when identical blobs share an S3 key. Metadata-only edits consume no additional file quota. There is no permanent delete tool.

## MCP and REST

MCP uses the prefix `exorig_asset_` and the CLI accepts the same arguments. Worker credentials come from the existing board token flow. The API derives tenant and worker identity from authentication. A board token grants access to the tenant-wide library, including other projects' assets. Put only tenant-shareable data here.

| Tool suffix | Inputs and behavior |
| --- | --- |
| `search` | BM25 over English words, Han characters and adjacent pairs. Name and tags get higher weights. Includes style, collection, engine, format, description, properties and the first 4096 characters of paths. No embeddings. |
| `get`, `preview` | Supply `id` and optional `version`, or a pinned URI. Preview accepts a relative `path`. |
| `download` | Add `destination` and optionally one `path`. |
| `upload` | Supply `source`, `name`, free-form `type`, optional `roles` by path, `engines`, `tags`, `style`, `collection`, `description`, `license`, `properties`, `provenance`, `qa`, `status`, `subject` and `token`. |
| `publish_version`, `update` | Require `id` and current `version`. Only file replacement needs `source`. |
| `promote` | Supply `worker_id`, artifact `filename`, `name` and `type`. Uses existing artifact access checks, a temporary local copy and the same upload flow. |
| `collections`, `usage` | Read style guides and production limits. Owners can write collections by supplying a name. Policy editing is in the console or CLI. |
| `next`, `claim`, `release` | Request the next missing goal by `collection`, or claim a custom `subject`. Pass `estimated_cents` and optional `ttl_seconds`. Use the returned `subject` and `token` to publish or release. |

Search accepts `query`, `type`, `engine`, `format`, `collection`, `style`, `license`, `qa`, `status`, `tags` (all), `properties` (exact), `max_triangles`, `offset` and `limit` (1–100). Filters intersect. Use `status: ready` for production. Empty queries list recent versions first. The catalog queries tenant head records on a cold search and keeps bounded term-frequency caches. Another publication changes the catalog version and invalidates cached results.

Send JSON via `POST /api/v1/assets/<action>`. Server actions are `search`, `get`, `preview`, `download`, `prepare`, `publish`, `update`, `collections`, `usage`, `policy`, `next`, `claim` and `release`. For file transfers, submit metadata and `files: [{path, size, sha256, role}]` to prepare. Use lowercase hex digests. PUT each unique file to its returned URL with exactly the supplied checksum headers and content length. Send the original manifest and metadata to publish. Signed links expire in 15 minutes. Renew expired uploads by preparing again. Treat signed URLs and lease tokens as secrets.

## Operations and limits

Deploy the Hub CDK stack, refresh its generated environment and roll out the updated Orchestrator, Web and CLI/worker images together. Set both `EXORIG_ASSETS_BUCKET` and `EXORIG_ASSETS_TABLE` on an existing Hub. Only local development uses ephemeral memory and inline base64 file transfers. In AWS mode missing storage disables the feature. Partial configuration is rejected.

The Hub stack creates a private KMS bucket and a DynamoDB table keyed by tenant and record key, with point-in-time recovery. The dedicated bucket retains published files independently of the 90-day artifact policy. Only staging expires after one day. Permanent keys are tenant-scoped content hashes. Catalog transactions conditionally commit the head, version, usage and claim. An interruption between S3 copy and catalog commit may leave unreferenced blobs. Retry the same package to reuse its keys.

Use 1–1000 regular files per package, up to 5,000,000,000 bytes per file, 280 KB serialized manifest and 24 KB metadata. Portable paths exclude traversal, symlinks, Windows device names and case-folded collisions. Archive larger file sets before upload. The browser hashes individual files up to 256 MiB and builds ZIP downloads up to 256 MiB. For larger packages use the streaming CLI. Local memory mode is intended for packages up to 32 MiB. Image, audio, video and embedded GLB previews are available for supported formats. Other formats can include a preview image. Never execute unknown scripts or plugins during review.
