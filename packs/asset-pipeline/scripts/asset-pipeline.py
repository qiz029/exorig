#!/usr/bin/env python3
"""ExoRig L4 AI Asset Pipeline Pack.

Accepts a 3D mesh (.glb/.gltf/.fbx/.obj/.blend) OR a 2D reference image + pluggable
3D generator hook (API key strictly from env var EXORIG_ASSET_API_KEY), runs a headless
Blender 5.2.1 normalization & QA pass (triangle audit + optional decimation, meter-scale
& ground-pivot normalization, UV & missing-texture audit, GLB export, 6-angle CUDA
turntable + 3x2 contact sheet), emits Wave-24-compatible asset-report.json, and
optionally uploads artifacts via `exorig artifact upload-dir`.
"""
from __future__ import annotations

import argparse
import base64
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tempfile
import textwrap
from typing import Any
import urllib.request

REPORT_SCHEMA_VERSION = "1.0"
API_KEY_ENV_VAR = "EXORIG_ASSET_API_KEY"
GENERATOR_URL_ENV_VAR = "EXORIG_ASSET_GENERATOR_URL"
SUPPORTED_MESH_EXTS = {".glb", ".gltf", ".fbx", ".obj", ".blend"}
SUPPORTED_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp"}
TURNTABLE_ANGLES = ("front", "back", "left", "right", "three_quarter", "wireframe")


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def rollup_status(statuses: list[str]) -> str:
    if any(s == "fail" for s in statuses):
        return "fail"
    if any(s == "warn" for s in statuses):
        return "warn"
    return "pass"


def require_asset_api_key(env: dict[str, str] | None = None) -> str:
    source = env if env is not None else os.environ
    key = source.get(API_KEY_ENV_VAR, "").strip()
    if not key:
        raise RuntimeError(
            f"Missing required environment variable {API_KEY_ENV_VAR} for external 3D asset generator."
        )
    return key


def invoke_3d_generator_hook(
    image_path: Path,
    out_mesh_path: Path,
    *,
    generator: str,
    generator_url: str = "",
    generator_cmd: str = "",
    env: dict[str, str] | None = None,
) -> Path:
    """Invoke a pluggable 2D-to-3D generator hook using EXORIG_ASSET_API_KEY from env."""
    if not image_path.is_file():
        raise FileNotFoundError(f"Reference image not found: {image_path}")
    if image_path.suffix.lower() not in SUPPORTED_IMAGE_EXTS:
        raise ValueError(f"Unsupported reference image extension: {image_path.suffix}")

    env_map = dict(os.environ if env is None else env)
    api_key = require_asset_api_key(env_map)
    out_mesh_path.parent.mkdir(parents=True, exist_ok=True)

    if generator == "http":
        endpoint = (generator_url or env_map.get(GENERATOR_URL_ENV_VAR, "")).strip()
        if not endpoint:
            raise RuntimeError(
                f"HTTP generator requires --generator-url or {GENERATOR_URL_ENV_VAR}."
            )
        payload = json.dumps(
            {
                "filename": image_path.name,
                "image_base64": base64.b64encode(image_path.read_bytes()).decode("ascii"),
                "format": "glb",
            }
        ).encode("utf-8")
        req = urllib.request.Request(
            endpoint,
            data=payload,
            method="POST",
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "Accept": "model/gltf-binary, application/octet-stream, application/json",
            },
        )
        with urllib.request.urlopen(req, timeout=300) as resp:
            body = resp.read()
            ctype = resp.headers.get("Content-Type", "")
            if "application/json" in ctype:
                doc = json.loads(body.decode("utf-8"))
                if "glb_base64" in doc:
                    out_mesh_path.write_bytes(base64.b64decode(doc["glb_base64"]))
                elif "mesh_url" in doc:
                    with urllib.request.urlopen(doc["mesh_url"], timeout=300) as mesh_resp:
                        out_mesh_path.write_bytes(mesh_resp.read())
                else:
                    raise RuntimeError("Generator JSON response missing 'glb_base64' or 'mesh_url'.")
            else:
                out_mesh_path.write_bytes(body)
        return out_mesh_path

    if generator == "command":
        if not generator_cmd.strip():
            raise RuntimeError("Command generator requires --generator-cmd.")
        rendered = generator_cmd.replace("{image}", str(image_path)).replace("{output}", str(out_mesh_path))
        cmd = shlex.split(rendered)
        proc = subprocess.run(cmd, env=env_map, capture_output=True, text=True)
        if proc.returncode != 0:
            redacted = (proc.stderr or proc.stdout).replace(api_key, "[REDACTED]")
            raise RuntimeError(f"Generator command failed (exit={proc.returncode}): {redacted[-1000:]}")
        if not out_mesh_path.is_file():
            raise FileNotFoundError(f"Generator command did not produce output mesh: {out_mesh_path}")
        return out_mesh_path

    raise ValueError(f"Unsupported generator adapter {generator!r}; expected 'http' or 'command'.")


def build_contact_sheet(
    angle_images: dict[str, Path],
    output_path: Path,
    *,
    tile_size: tuple[int, int] = (512, 512),
) -> Path:
    from PIL import Image, ImageDraw

    cols, rows = 3, 2
    tile_w, tile_h = tile_size
    header_h = 28
    pad = 8
    sheet = Image.new(
        "RGB",
        (cols * tile_w + (cols + 1) * pad, rows * (tile_h + header_h) + (rows + 1) * pad),
        color=(22, 24, 29),
    )
    draw = ImageDraw.Draw(sheet)

    for idx, angle in enumerate(TURNTABLE_ANGLES):
        col, row = idx % cols, idx // cols
        x0 = pad + col * (tile_w + pad)
        y0 = pad + row * (tile_h + header_h + pad)
        draw.rectangle([x0, y0, x0 + tile_w, y0 + header_h], fill=(34, 38, 46))
        draw.text((x0 + 10, y0 + 7), angle.replace("_", " ").upper(), fill=(235, 240, 248))
        p = angle_images.get(angle)
        if p and p.is_file():
            with Image.open(p) as raw:
                tile = raw.convert("RGB")
                tile.thumbnail((tile_w, tile_h))
                sheet.paste(tile, (x0 + (tile_w - tile.width) // 2, y0 + header_h + (tile_h - tile.height) // 2))

    output_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(output_path, format="PNG", optimize=True)
    return output_path


def render_blender_pipeline_script() -> str:
    """Return headless Blender 5.2.1 script for normalization, decimation, QA audit, GLB & turntable."""
    return textwrap.dedent(
        """
        import bpy
        import json
        from pathlib import Path
        import sys
        import time
        from mathutils import Vector

        argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
        cfg = json.loads(argv[0])
        input_path = Path(cfg["input_path"]).resolve()
        out_dir = Path(cfg["out_dir"]).resolve()
        max_tris = int(cfg.get("max_tris", 0) or 0)
        target_height = float(cfg.get("target_height", 0.0) or 0.0)
        resolution = int(cfg.get("resolution", 768))
        samples = int(cfg.get("samples", 16))
        requested_device = str(cfg.get("device", "auto")).lower()
        skip_turntable = bool(cfg.get("skip_turntable", False))

        out_dir.mkdir(parents=True, exist_ok=True)

        ext = input_path.suffix.lower()
        if ext == ".blend":
            bpy.ops.wm.open_mainfile(filepath=str(input_path))
        else:
            bpy.ops.wm.read_factory_settings(use_empty=True)
            if ext in (".glb", ".gltf"):
                bpy.ops.import_scene.gltf(filepath=str(input_path))
            elif ext == ".fbx":
                bpy.ops.import_scene.fbx(filepath=str(input_path))
            elif ext == ".obj":
                bpy.ops.wm.obj_import(filepath=str(input_path))
            else:
                raise RuntimeError(f"Unsupported mesh format: {ext}")

        meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]
        if not meshes:
            raise RuntimeError(f"No mesh objects found in {input_path}")

        def measure_scene(mesh_objs):
            depsgraph = bpy.context.evaluated_depsgraph_get()
            tris = 0
            uv_meshes = 0
            min_v = Vector((1e9, 1e9, 1e9))
            max_v = Vector((-1e9, -1e9, -1e9))
            for obj in mesh_objs:
                eval_obj = obj.evaluated_get(depsgraph)
                m = eval_obj.to_mesh()
                m.calc_loop_triangles()
                tris += len(m.loop_triangles)
                if len(m.uv_layers) > 0:
                    uv_meshes += 1
                eval_obj.to_mesh_clear()
                for corner in obj.bound_box:
                    pt = obj.matrix_world @ Vector(corner)
                    for i in range(3):
                        min_v[i] = min(min_v[i], pt[i])
                        max_v[i] = max(max_v[i], pt[i])
            return tris, uv_meshes, min_v, max_v

        raw_tris, uv_meshes_raw, min_v, max_v = measure_scene(meshes)
        extent = max_v - min_v

        # Meter-scale & ground-pivot normalization (center X/Y = 0, min Z = 0)
        scale_factor = 1.0
        if target_height > 0.0 and extent.z > 1e-6:
            scale_factor = target_height / extent.z

        pivot_offset = Vector(((min_v.x + max_v.x) * 0.5, (min_v.y + max_v.y) * 0.5, min_v.z))
        for obj in meshes:
            obj.location = (obj.location - pivot_offset) * scale_factor
            obj.scale = obj.scale * scale_factor

        bpy.ops.object.select_all(action="DESELECT")
        for obj in meshes:
            obj.select_set(True)
        bpy.context.view_layer.objects.active = meshes[0]
        bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

        # Optional decimation to hit max_tris budget
        decimated = False
        if max_tris > 0 and raw_tris > max_tris:
            ratio = max(0.05, min(0.99, float(max_tris) / float(raw_tris)))
            for obj in meshes:
                bpy.context.view_layer.objects.active = obj
                mod = obj.modifiers.new(name="ExoRigDecimate", type="DECIMATE")
                mod.decimate_type = "COLLAPSE"
                mod.ratio = ratio
                bpy.ops.object.modifier_apply(modifier=mod.name)
            decimated = True

        final_tris, uv_meshes_final, min_after, max_after = measure_scene(meshes)
        dims_after = max_after - min_after

        # Material & missing-texture audit
        materials = set()
        missing_textures = []
        for obj in meshes:
            for slot in obj.material_slots:
                mat = slot.material
                if not mat:
                    continue
                materials.add(mat.name)
                if mat.use_nodes and mat.node_tree:
                    for node in mat.node_tree.nodes:
                        if node.type == "TEX_IMAGE":
                            img = node.image
                            if img is None:
                                missing_textures.append(f"{mat.name}:{node.name}:no_image")
                            elif img.packed_file is None:
                                resolved = bpy.path.abspath(img.filepath)
                                if not resolved or not Path(resolved).is_file():
                                    missing_textures.append(f"{mat.name}:{img.name}")

        # Export normalized .glb
        glb_path = out_dir / "normalized.glb"
        bpy.ops.object.select_all(action="DESELECT")
        for obj in meshes:
            obj.select_set(True)
        bpy.ops.export_scene.gltf(
            filepath=str(glb_path),
            export_format="GLB",
            use_selection=True,
        )

        # Render 6-angle CUDA/CPU studio turntable
        rendered_angles = {}
        active_device = "SKIPPED"
        render_seconds = 0.0
        if not skip_turntable:
            scene = bpy.context.scene
            scene.render.engine = "CYCLES"
            scene.cycles.samples = samples
            scene.cycles.use_denoising = False
            scene.render.resolution_x = resolution
            scene.render.resolution_y = resolution
            scene.render.image_settings.file_format = "PNG"

            active_device = "CPU"
            if requested_device in ("auto", "cuda"):
                try:
                    prefs = bpy.context.preferences.addons["cycles"].preferences
                    prefs.compute_device_type = "CUDA"
                    prefs.get_devices()
                    cuda_devs = [d for d in prefs.devices if d.type == "CUDA"]
                    if cuda_devs:
                        for d in prefs.devices:
                            d.use = d.type == "CUDA"
                        scene.cycles.device = "GPU"
                        active_device = f"CUDA:{cuda_devs[0].name}"
                    else:
                        scene.cycles.device = "CPU"
                except Exception:
                    scene.cycles.device = "CPU"
            else:
                scene.cycles.device = "CPU"

            center = (min_after + max_after) * 0.5
            radius = max(dims_after.length * 0.5, 0.25)

            if not scene.world:
                scene.world = bpy.data.worlds.new("ExoRigAssetWorld")
            scene.world.use_nodes = True
            bg = scene.world.node_tree.nodes.get("Background")
            if bg:
                bg.inputs[0].default_value = (0.09, 0.10, 0.12, 1.0)
                bg.inputs[1].default_value = 0.7

            for lname, energy, loc in (
                ("Key", 240.0 * max(1.0, radius), (1.0, -1.1, 1.2)),
                ("Fill", 110.0 * max(1.0, radius), (-1.2, -0.8, 0.6)),
                ("Rim", 150.0 * max(1.0, radius), (0.2, 1.3, 1.1)),
            ):
                ld = bpy.data.lights.new(name=lname, type="AREA")
                ld.energy = energy
                ld.size = radius * 1.4
                lo = bpy.data.objects.new(name=lname, object_data=ld)
                scene.collection.objects.link(lo)
                lo.location = center + Vector(loc) * radius * 2.4
                lo.rotation_euler = (center - lo.location).to_track_quat("-Z", "Y").to_euler()

            cam_d = bpy.data.cameras.new("AssetCam")
            cam_d.lens = 50.0
            cam_o = bpy.data.objects.new("AssetCam", cam_d)
            scene.collection.objects.link(cam_o)
            scene.camera = cam_o

            dist = radius * 2.85
            elev = radius * 0.45
            t0 = time.monotonic()
            for angle_name, offset in (
                ("front", (0.0, -dist, elev)),
                ("back", (0.0, dist, elev)),
                ("left", (-dist, 0.0, elev)),
                ("right", (dist, 0.0, elev)),
                ("three_quarter", (dist * 0.72, -dist * 0.72, elev * 1.35)),
                ("wireframe", (dist * 0.72, -dist * 0.72, elev * 1.35)),
            ):
                cam_o.location = center + Vector(offset)
                cam_o.rotation_euler = (center - cam_o.location).to_track_quat("-Z", "Y").to_euler()
                wire_mods = []
                if angle_name == "wireframe":
                    for obj in meshes:
                        mod = obj.modifiers.new(name="ExoRigWire", type="WIREFRAME")
                        mod.thickness = max(0.002, radius * 0.004)
                        mod.use_replace = False
                        wire_mods.append((obj, mod))
                out_png = out_dir / f"{angle_name}.png"
                scene.render.filepath = str(out_png)
                bpy.ops.render.render(write_still=True)
                rendered_angles[angle_name] = str(out_png)
                for obj, mod in wire_mods:
                    obj.modifiers.remove(mod)
            render_seconds = round(time.monotonic() - t0, 3)

        audit = {
            "input_path": str(input_path),
            "mesh_count": len(meshes),
            "raw_triangles": raw_tris,
            "triangles": final_tris,
            "decimated": decimated,
            "uv_mesh_count": uv_meshes_final,
            "uv_coverage_pct": round((uv_meshes_final / len(meshes)) * 100.0, 1),
            "material_count": len(materials),
            "missing_textures": missing_textures,
            "height_m": round(float(dims_after.z), 4),
            "ground_pivot_z_m": round(abs(float(min_after.z)), 5),
            "glb_path": str(glb_path),
            "glb_bytes": glb_path.stat().st_size if glb_path.is_file() else 0,
            "render_device": active_device,
            "render_seconds": render_seconds,
            "angles": rendered_angles,
        }
        (out_dir / "blender-audit.json").write_text(json.dumps(audit, indent=2) + "\n", encoding="utf-8")
        print("ASSET_PIPELINE_OK", json.dumps(audit))
        """
    ).strip() + "\n"


def evaluate_asset_report(
    audit: dict[str, Any],
    *,
    max_tris: int = 50000,
    warn_tris: int | None = None,
    max_materials: int = 8,
    require_uv: bool = True,
    ground_pivot_tolerance_m: float = 0.01,
    contact_sheet_path: Path | None = None,
) -> dict[str, Any]:
    tris = int(audit.get("triangles", 0))
    raw_tris = int(audit.get("raw_triangles", tris))
    uv_pct = float(audit.get("uv_coverage_pct", 0.0))
    mat_count = int(audit.get("material_count", 0))
    missing_tex = list(audit.get("missing_textures", []))
    ground_z = abs(float(audit.get("ground_pivot_z_m", 0.0)))
    glb_kb = round(int(audit.get("glb_bytes", 0)) / 1024.0, 2)
    effective_warn_tris = warn_tris if warn_tris is not None else int(max_tris * 0.85)

    tri_status = "fail" if tris > max_tris else ("warn" if tris > effective_warn_tris else "pass")
    uv_status = "pass" if (not require_uv or uv_pct >= 100.0) else "fail"
    tex_status = "pass" if len(missing_tex) == 0 else "fail"
    mat_status = "pass" if mat_count <= max_materials else "warn"
    pivot_status = "pass" if ground_z <= ground_pivot_tolerance_m else "fail"
    glb_status = "pass" if glb_kb > 0 else "fail"

    tri_metric: dict[str, Any] = {
        "name": "triangles",
        "value": tris,
        "unit": "tris",
        "budget": f"<= {max_tris} tris",
        "status": tri_status,
    }
    if raw_tris != tris:
        tri_metric["delta"] = f"{tris - raw_tris:+d}"

    metrics = [
        tri_metric,
        {
            "name": "uv_coverage",
            "value": uv_pct,
            "unit": "%",
            "budget": "== 100 %" if require_uv else "optional",
            "status": uv_status,
        },
        {
            "name": "missing_textures",
            "value": len(missing_tex),
            "unit": "files",
            "budget": "== 0 files",
            "status": tex_status,
        },
        {
            "name": "materials",
            "value": mat_count,
            "unit": "slots",
            "budget": f"<= {max_materials} slots",
            "status": mat_status,
        },
        {
            "name": "ground_pivot_offset",
            "value": round(ground_z, 5),
            "unit": "m",
            "budget": f"<= {ground_pivot_tolerance_m} m",
            "status": pivot_status,
        },
        {
            "name": "glb_size",
            "value": glb_kb,
            "unit": "KB",
            "budget": "> 0 KB",
            "status": glb_status,
        },
    ]

    status = rollup_status([m["status"] for m in metrics])
    asset_name = Path(str(audit.get("input_path", "asset"))).name
    summary = (
        f"Asset {asset_name}: {tris} tris (raw {raw_tris}), UV {uv_pct:.0f}%, "
        f"{len(missing_tex)} missing textures, {mat_count} materials, GLB {glb_kb} KB."
    )
    return {
        "schema_version": REPORT_SCHEMA_VERSION,
        "status": status,
        "title": f"Asset Pipeline QA — {asset_name}",
        "summary": summary,
        "generated_at": utc_now_iso(),
        "metrics": metrics,
        "asset": {
            "source": audit.get("input_path"),
            "normalized_glb": audit.get("glb_path"),
            "turntable_sheet": str(contact_sheet_path) if contact_sheet_path else None,
            "height_m": audit.get("height_m"),
            "decimated": bool(audit.get("decimated", False)),
            "render_device": audit.get("render_device"),
            "missing_textures": missing_tex,
        },
    }


def build_upload_command(out_dir: Path, worker_id: str, exorig_bin: str = "exorig") -> list[str]:
    return [exorig_bin, "artifact", "upload-dir", str(out_dir), "--worker", worker_id]


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="asset-pipeline.py",
        description="ExoRig L4 AI Asset Pipeline (optional 2D->3D generator hook + Blender normalization/QA + asset-report.json).",
    )
    src = parser.add_mutually_exclusive_group(required=True)
    src.add_argument("--input", help="Input 3D mesh (.glb, .gltf, .fbx, .obj, .blend).")
    src.add_argument("--image", help="Input 2D reference image (.png, .jpg, .webp) for external 3D generator hook.")

    parser.add_argument("--generator", choices=("http", "command"), default="http", help="3D generator adapter when using --image.")
    parser.add_argument("--generator-url", default="", help="Override EXORIG_ASSET_GENERATOR_URL for --generator http.")
    parser.add_argument("--generator-cmd", default="", help="External generator command template ({image}, {output}).")
    parser.add_argument("--out-dir", default="build/asset-pipeline", help="Output artifact directory.")
    parser.add_argument("--max-tris", type=int, default=50000, help="Triangle budget (also enables decimation if exceeded).")
    parser.add_argument("--max-materials", type=int, default=8, help="Material count warning budget.")
    parser.add_argument("--target-height", type=float, default=0.0, help="Optional normalized target height in meters.")
    parser.add_argument("--no-require-uv", action="store_true", help="Do not fail QA when meshes lack UV channels.")
    parser.add_argument("--resolution", type=int, default=768, help="Turntable render resolution.")
    parser.add_argument("--samples", type=int, default=16, help="Cycles samples per turntable angle.")
    parser.add_argument("--device", choices=("auto", "cuda", "cpu"), default="auto", help="Cycles render device.")
    parser.add_argument("--skip-turntable", action="store_true", help="Skip 6-angle turntable rendering.")
    parser.add_argument("--blender-bin", default="", help="Override Blender executable path.")
    parser.add_argument("--library-name", help="Publish the output directory to the tenant library.")
    parser.add_argument("--library-collection", default="")
    parser.add_argument("--claim-subject", default="")
    parser.add_argument("--claim-token", default="")
    parser.add_argument("--upload", action="store_true", help="Upload out-dir via exorig artifact upload-dir.")
    parser.add_argument("--worker", default="", help="Worker ID for --upload.")
    parser.add_argument("--exorig-bin", default="exorig", help="Path to exorig CLI binary.")
    parser.add_argument("--dry-run", action="store_true", help="Print resolved pipeline config without invoking Blender.")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    if args.image:
        image_path = Path(args.image).resolve()
        generated_mesh = out_dir / f"{image_path.stem}.generated.glb"
        if args.dry_run:
            # Verify env var presence even on dry-run without printing the secret
            require_asset_api_key()
            mesh_path = generated_mesh
        else:
            mesh_path = invoke_3d_generator_hook(
                image_path,
                generated_mesh,
                generator=args.generator,
                generator_url=args.generator_url,
                generator_cmd=args.generator_cmd,
            )
    else:
        mesh_path = Path(args.input).resolve()
        if not mesh_path.is_file():
            raise FileNotFoundError(f"Input mesh not found: {mesh_path}")
        if mesh_path.suffix.lower() not in SUPPORTED_MESH_EXTS:
            raise ValueError(f"Unsupported mesh extension: {mesh_path.suffix}")

    blender_bin = args.blender_bin or os.environ.get("BLENDER_BIN") or shutil.which("blender") or "blender"
    cfg = {
        "input_path": str(mesh_path),
        "out_dir": str(out_dir),
        "max_tris": args.max_tris,
        "target_height": args.target_height,
        "resolution": args.resolution,
        "samples": args.samples,
        "device": args.device,
        "skip_turntable": args.skip_turntable,
    }

    if args.dry_run:
        print(json.dumps({"dry_run": True, "blender_bin": blender_bin, "config": cfg}, indent=2))
        return 0

    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False, encoding="utf-8") as tmp:
        tmp.write(render_blender_pipeline_script())
        script_path = Path(tmp.name)

    try:
        proc = subprocess.run(
            [blender_bin, "--background", "--factory-startup", "--python", str(script_path), "--", json.dumps(cfg)],
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            raise RuntimeError(
                f"Blender asset pipeline failed (exit={proc.returncode}):\n{proc.stderr[-1500:]}"
            )
    finally:
        script_path.unlink(missing_ok=True)

    audit = json.loads((out_dir / "blender-audit.json").read_text(encoding="utf-8"))
    contact_sheet: Path | None = None
    if audit.get("angles"):
        angle_paths = {k: Path(v) for k, v in audit["angles"].items()}
        contact_sheet = build_contact_sheet(angle_paths, out_dir / "turntable-sheet.png")

    report = evaluate_asset_report(
        audit,
        max_tris=args.max_tris,
        max_materials=args.max_materials,
        require_uv=not args.no_require_uv,
        contact_sheet_path=contact_sheet,
    )
    report_path = out_dir / "asset-report.json"
    report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {report_path} (status={report['status']})")

    if args.library_name:
        package = {
            "name": args.library_name, "type": "model_3d", "source": str(out_dir),
            "collection": args.library_collection, "qa": report["status"],
            "status": "ready" if report["status"] == "pass" else "draft",
            "properties": {k: audit[k] for k in ("triangles", "height_m", "material_count", "uv_coverage_pct") if k in audit},
            "roles": {"normalized.glb": "runtime", "turntable-sheet.png": "preview", "asset-report.json": "report"},
            "provenance": {"generator": "exorig-asset-pipeline"},
            "subject": args.claim_subject, "token": args.claim_token,
        }
        subprocess.run([args.exorig_bin, "asset", "upload", json.dumps(package)], check=True)

    if args.upload:
        if not args.worker:
            raise ValueError("--upload requires --worker <worker-id>")
        cmd = build_upload_command(out_dir, args.worker, exorig_bin=args.exorig_bin)
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0:
            raise RuntimeError(
                f"Artifact upload failed (exit={proc.returncode}): {(proc.stderr or proc.stdout).strip()}"
            )

    return 0 if report["status"] != "fail" else 1


if __name__ == "__main__":
    raise SystemExit(main())
