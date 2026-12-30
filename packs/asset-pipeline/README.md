# `asset-pipeline` — ExoRig L4 AI Asset Pipeline Pack

Layer 4 asset normalization, automated QA, and optional 2D-to-3D generation pipeline running on `env-godot-blender-linux` (Modal CUDA GPU) or `env-godot-blender-win`.

## Features

1. **Direct 3D Mesh or Pluggable 2D Reference Image Input**
   - Pass `--input <mesh>` (`.glb`, `.gltf`, `.fbx`, `.obj`, `.blend`) directly, **or**
   - Pass `--image <ref.png>` with `--generator http` (calls `$EXORIG_ASSET_GENERATOR_URL` with `Authorization: Bearer $EXORIG_ASSET_API_KEY`) or `--generator command --generator-cmd "..."` (custom external generator CLI).
   - **Zero hardcoded secrets**: API keys are read strictly from environment variable `EXORIG_ASSET_API_KEY`.
2. **Headless Blender 5.2.1 Normalization & QA Pass**
   - Triangle count audit + optional `--max-tris <N>` `DECIMATE` collapse reduction.
   - Meter-scale (`--target-height <m>`) and ground-pivot normalization (centers X/Y at `0` and places minimum Z at `0.0 m`, applying transforms).
   - UV channel coverage check, material slot count audit, and missing/unpacked image texture detection.
   - Exports clean `normalized.glb` for direct inspection in ExoRig Web's interactive 3D `.glb` viewer.
   - Renders a 6-angle CUDA GPU turntable (`front`, `back`, `left`, `right`, `three_quarter`, `wireframe`, falling back cleanly to CPU) + 3×2 Pillow contact sheet (`turntable-sheet.png`).
3. **Structured `asset-report.json` + Direct Artifact Upload**
   - Emits `asset-report.json` matching the Wave 24 Web `ReportArtifactCard` contract (`schema_version: "1.0"`, `status: "pass"|"warn"|"fail"`, `metrics` with `budget` and `status`).
   - Pass `--upload --worker <worker-id>` to publish `normalized.glb`, `turntable-sheet.png`, angle PNGs, and `asset-report.json` via `exorig artifact upload-dir`.

## Usage

```bash
# Normalize + QA an existing 3D mesh and upload to worker artifacts
python3 packs/asset-pipeline/scripts/asset-pipeline.py \
  --input art/hero.fbx \
  --out-dir build/asset-qa/hero \
  --max-tris 35000 \
  --target-height 1.85 \
  --upload --worker wk-12345

# Generate from a 2D concept image via pluggable HTTP adapter (reads EXORIG_ASSET_API_KEY from env)
export EXORIG_ASSET_API_KEY="..."
export EXORIG_ASSET_GENERATOR_URL="https://generator.example.com/v1/image-to-3d"
python3 packs/asset-pipeline/scripts/asset-pipeline.py \
  --image art/concept-knight.png \
  --generator http \
  --out-dir build/asset-qa/knight \
  --max-tris 50000
```

## Publish a library package

Use a fresh output directory. The pipeline publishes every output file and records mesh metrics, preview and report roles. Passing QA publishes ready. Warnings and failures remain drafts. Include the claim flags when producing a collection goal.

```sh
python3 packs/asset-pipeline/scripts/asset-pipeline.py --input pine.blend \
  --out-dir build/pine --max-tris 1500 --library-name Pine \
  --library-collection Forest --claim-subject "$SUBJECT" --claim-token "$TOKEN"
```

See the [tenant library guide](../../ASSET_LIBRARY.md) for worker production, quotas and other engine formats.
