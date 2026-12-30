#!/usr/bin/env python3
"""ExoRig L4 Visual QA Loop for example-game (Godot 4.8 + Blender 5.2.1).

Subcommands:
  turntable  Headless Blender CUDA/CPU 6-angle studio turntable, 3x2 Pillow contact sheet,
             normalized .glb preview, and structured visual-qa-report.json.
  capture    Headless/Xvfb Godot 4.8 visual capture, web-ready H.264/yuv420p +faststart .mp4,
             keyframe PNG extraction, and structured capture-report.json.

Both subcommands support `--upload --worker <id>` via `exorig artifact upload-dir`.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import textwrap
from typing import Any

REPORT_SCHEMA_VERSION = "1.0"
TURNTABLE_ANGLES = ("front", "back", "left", "right", "three_quarter", "wireframe")
SUPPORTED_MESH_EXTS = {".blend", ".glb", ".gltf", ".fbx", ".obj"}


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def rollup_status(statuses: list[str]) -> str:
    if any(s == "fail" for s in statuses):
        return "fail"
    if any(s == "warn" for s in statuses):
        return "warn"
    return "pass"


def build_report(
    *,
    title: str,
    summary: str,
    metrics: list[dict[str, Any]],
    status: str | None = None,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    resolved_status = status or rollup_status([m.get("status", "pass") for m in metrics])
    payload: dict[str, Any] = {
        "schema_version": REPORT_SCHEMA_VERSION,
        "status": resolved_status,
        "title": title,
        "summary": summary,
        "generated_at": utc_now_iso(),
        "metrics": metrics,
    }
    if extra:
        payload.update(extra)
    return payload


def build_upload_command(out_dir: Path, worker_id: str, exorig_bin: str = "exorig") -> list[str]:
    return [exorig_bin, "artifact", "upload-dir", str(out_dir), "--worker", worker_id]


def upload_artifacts_dir(out_dir: Path, worker_id: str, exorig_bin: str = "exorig") -> dict[str, Any]:
    cmd = build_upload_command(out_dir, worker_id, exorig_bin=exorig_bin)
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(
            f"Artifact upload failed (exit={proc.returncode}): {(proc.stderr or proc.stdout).strip()}"
        )
    return {"command": cmd, "stdout": proc.stdout.strip()}


def build_ffmpeg_web_mp4_command(
    input_path: Path,
    output_mp4: Path,
    *,
    ffmpeg_bin: str = "ffmpeg",
    height: int | None = None,
    crf: int = 18,
    preset: str = "fast",
    include_audio: bool = True,
) -> list[str]:
    """Build a browser-safe H.264/yuv420p MP4 encode command with -movflags +faststart."""
    cmd = [
        ffmpeg_bin,
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        str(input_path),
    ]
    if height is not None:
        width = (height * 16 // 9) // 2 * 2
        even_height = (height // 2) * 2
        vf = f"scale={width}:{even_height}:flags=lanczos,format=yuv420p"
        cmd.extend(["-vf", vf])
    cmd.extend([
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        str(crf),
        "-preset",
        preset,
        "-colorspace",
        "bt709",
        "-color_trc",
        "bt709",
        "-color_primaries",
        "bt709",
    ])
    if include_audio:
        cmd.extend(["-c:a", "aac", "-b:a", "192k"])
    else:
        cmd.append("-an")
    cmd.extend(["-movflags", "+faststart", str(output_mp4)])
    return cmd


def build_contact_sheet(
    angle_images: dict[str, Path],
    output_path: Path,
    *,
    tile_size: tuple[int, int] = (512, 512),
    columns: int = 3,
    rows: int = 2,
) -> Path:
    """Composite rendered angle PNGs into a labeled 3x2 studio contact sheet via Pillow."""
    from PIL import Image, ImageDraw  # Imported lazily so CLI help works without PIL

    tile_w, tile_h = tile_size
    header_h = 28
    pad = 8
    sheet_w = columns * tile_w + (columns + 1) * pad
    sheet_h = rows * (tile_h + header_h) + (rows + 1) * pad

    sheet = Image.new("RGB", (sheet_w, sheet_h), color=(22, 24, 29))
    draw = ImageDraw.Draw(sheet)

    ordered = list(TURNTABLE_ANGLES)
    for idx, angle in enumerate(ordered[: columns * rows]):
        col = idx % columns
        row = idx // columns
        x0 = pad + col * (tile_w + pad)
        y0 = pad + row * (tile_h + header_h + pad)
        draw.rectangle([x0, y0, x0 + tile_w, y0 + header_h], fill=(34, 38, 46))
        draw.text((x0 + 10, y0 + 7), angle.replace("_", " ").upper(), fill=(235, 240, 248))

        img_path = angle_images.get(angle)
        if img_path and img_path.is_file():
            with Image.open(img_path) as raw:
                tile = raw.convert("RGB")
                tile.thumbnail((tile_w, tile_h))
                paste_x = x0 + (tile_w - tile.width) // 2
                paste_y = y0 + header_h + (tile_h - tile.height) // 2
                sheet.paste(tile, (paste_x, paste_y))
        else:
            draw.rectangle(
                [x0, y0 + header_h, x0 + tile_w, y0 + header_h + tile_h],
                fill=(46, 30, 32),
            )
            draw.text((x0 + 16, y0 + header_h + 16), f"MISSING: {angle}", fill=(255, 160, 160))

    output_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(output_path, format="PNG", optimize=True)
    return output_path


def render_blender_turntable_script() -> str:
    """Return an inline Blender 5.2.1 Python script rendering 6 angles + normalized GLB."""
    return textwrap.dedent(
        """
        import bpy
        import json
        import math
        import os
        from pathlib import Path
        import sys
        import time
        from mathutils import Vector

        argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
        cfg = json.loads(argv[0])
        input_path = Path(cfg["input_path"]).resolve()
        out_dir = Path(cfg["out_dir"]).resolve()
        resolution = int(cfg.get("resolution", 768))
        samples = int(cfg.get("samples", 16))
        requested_device = str(cfg.get("device", "auto")).lower()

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

        depsgraph = bpy.context.evaluated_depsgraph_get()
        total_tris = 0
        materials = set()
        min_v = Vector((1e9, 1e9, 1e9))
        max_v = Vector((-1e9, -1e9, -1e9))

        for obj in meshes:
            eval_obj = obj.evaluated_get(depsgraph)
            mesh_data = eval_obj.to_mesh()
            mesh_data.calc_loop_triangles()
            total_tris += len(mesh_data.loop_triangles)
            eval_obj.to_mesh_clear()
            for slot in obj.material_slots:
                if slot.material:
                    materials.add(slot.material.name)
            for corner in obj.bound_box:
                world_pt = obj.matrix_world @ Vector(corner)
                for i in range(3):
                    min_v[i] = min(min_v[i], world_pt[i])
                    max_v[i] = max(max_v[i], world_pt[i])

        center = (min_v + max_v) * 0.5
        extent = max_v - min_v
        radius = max(extent.length * 0.5, 0.25)

        # Export normalized preview .glb before adding studio lighting/camera
        glb_path = out_dir / "preview.glb"
        bpy.ops.object.select_all(action="DESELECT")
        for obj in meshes:
            obj.select_set(True)
        bpy.ops.export_scene.gltf(
            filepath=str(glb_path),
            export_format="GLB",
            use_selection=True,
        )

        # Configure Cycles with CUDA GPU + clean CPU fallback
        scene = bpy.context.scene
        scene.render.engine = "CYCLES"
        scene.cycles.samples = samples
        scene.cycles.use_denoising = False
        scene.render.resolution_x = resolution
        scene.render.resolution_y = resolution
        scene.render.resolution_percentage = 100
        scene.render.image_settings.file_format = "PNG"

        active_device = "CPU"
        if requested_device in ("auto", "cuda"):
            try:
                prefs = bpy.context.preferences.addons["cycles"].preferences
                prefs.compute_device_type = "CUDA"
                prefs.get_devices()
                cuda_devices = [d for d in prefs.devices if d.type == "CUDA"]
                if cuda_devices:
                    for dev in prefs.devices:
                        dev.use = dev.type == "CUDA"
                    scene.cycles.device = "GPU"
                    active_device = f"CUDA:{cuda_devices[0].name}"
                else:
                    scene.cycles.device = "CPU"
            except Exception:
                scene.cycles.device = "CPU"
        else:
            scene.cycles.device = "CPU"

        # Neutral studio world + 3-point lighting
        if not scene.world:
            scene.world = bpy.data.worlds.new("ExoRigStudioWorld")
        scene.world.use_nodes = True
        bg = scene.world.node_tree.nodes.get("Background")
        if bg:
            bg.inputs[0].default_value = (0.09, 0.10, 0.12, 1.0)
            bg.inputs[1].default_value = 0.7

        def add_light(name, energy, loc):
            ldata = bpy.data.lights.new(name=name, type="AREA")
            ldata.energy = energy
            ldata.size = radius * 1.5
            lobj = bpy.data.objects.new(name=name, object_data=ldata)
            scene.collection.objects.link(lobj)
            lobj.location = center + Vector(loc) * radius * 2.4
            direction = center - lobj.location
            lobj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
            return lobj

        add_light("KeyLight", 250.0 * max(1.0, radius), (1.0, -1.1, 1.2))
        add_light("FillLight", 110.0 * max(1.0, radius), (-1.2, -0.8, 0.6))
        add_light("RimLight", 160.0 * max(1.0, radius), (0.2, 1.3, 1.1))

        cam_data = bpy.data.cameras.new("TurntableCamera")
        cam_data.lens = 50.0
        cam_obj = bpy.data.objects.new("TurntableCamera", cam_data)
        scene.collection.objects.link(cam_obj)
        scene.camera = cam_obj

        dist = radius * 2.85
        elev = radius * 0.45
        angle_specs = [
            ("front", (0.0, -dist, elev)),
            ("back", (0.0, dist, elev)),
            ("left", (-dist, 0.0, elev)),
            ("right", (dist, 0.0, elev)),
            ("three_quarter", (dist * 0.72, -dist * 0.72, elev * 1.35)),
            ("wireframe", (dist * 0.72, -dist * 0.72, elev * 1.35)),
        ]

        start_ts = time.monotonic()
        rendered_angles = {}
        wire_mat = bpy.data.materials.new("ExoRigWireOverlay")
        wire_mat.use_nodes = True
        bsdf = wire_mat.node_tree.nodes.get("Principled BSDF")
        if bsdf:
            bsdf.inputs["Base Color"].default_value = (0.12, 0.85, 0.95, 1.0)

        for angle_name, offset in angle_specs:
            cam_obj.location = center + Vector(offset)
            direction = center - cam_obj.location
            cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()

            temp_wire_mods = []
            if angle_name == "wireframe":
                for obj in meshes:
                    mod = obj.modifiers.new(name="ExoRigWire", type="WIREFRAME")
                    mod.thickness = max(0.002, radius * 0.004)
                    mod.use_replace = False
                    temp_wire_mods.append((obj, mod))

            out_png = out_dir / f"{angle_name}.png"
            scene.render.filepath = str(out_png)
            bpy.ops.render.render(write_still=True)
            rendered_angles[angle_name] = str(out_png)

            for obj, mod in temp_wire_mods:
                obj.modifiers.remove(mod)

        elapsed = round(time.monotonic() - start_ts, 3)
        stats = {
            "input_path": str(input_path),
            "render_device": active_device,
            "render_seconds": elapsed,
            "triangles": total_tris,
            "mesh_count": len(meshes),
            "material_count": len(materials),
            "resolution": resolution,
            "samples": samples,
            "glb_path": str(glb_path),
            "glb_bytes": glb_path.stat().st_size if glb_path.is_file() else 0,
            "angles": rendered_angles,
        }
        (out_dir / "blender-stats.json").write_text(json.dumps(stats, indent=2) + "\n", encoding="utf-8")
        print("TURNTABLE_OK", json.dumps(stats))
        """
    ).strip() + "\n"


def evaluate_turntable_report(
    stats: dict[str, Any],
    contact_sheet_path: Path | None,
    *,
    max_tris_warn: int = 100000,
) -> dict[str, Any]:
    angles = stats.get("angles", {})
    angles_count = len([a for a in TURNTABLE_ANGLES if a in angles])
    tris = int(stats.get("triangles", 0))
    render_sec = round(float(stats.get("render_seconds", 0.0)), 3)
    glb_kb = round(int(stats.get("glb_bytes", 0)) / 1024.0, 2)
    device = str(stats.get("render_device", "CPU"))

    metrics = [
        {
            "name": "angles_rendered",
            "value": angles_count,
            "unit": "views",
            "budget": "== 6 views",
            "status": "pass" if angles_count == 6 else "fail",
        },
        {
            "name": "triangles",
            "value": tris,
            "unit": "tris",
            "budget": f"<= {max_tris_warn} tris",
            "status": "pass" if tris <= max_tris_warn else "warn",
        },
        {
            "name": "render_time",
            "value": render_sec,
            "unit": "s",
            "budget": "<= 120 s",
            "status": "pass" if render_sec <= 120.0 else "warn",
        },
        {
            "name": "glb_preview_size",
            "value": glb_kb,
            "unit": "KB",
            "budget": "> 0 KB",
            "status": "pass" if glb_kb > 0 else "fail",
        },
    ]

    status = rollup_status([m["status"] for m in metrics])
    summary = (
        f"Rendered {angles_count}/6 studio turntable views on {device} in {render_sec}s "
        f"({tris} tris, preview.glb {glb_kb} KB)."
    )
    return build_report(
        title=f"Visual QA Turntable — {Path(stats.get('input_path', 'asset')).name}",
        summary=summary,
        metrics=metrics,
        status=status,
        extra={
            "render_device": device,
            "contact_sheet": str(contact_sheet_path) if contact_sheet_path else None,
            "glb_preview": stats.get("glb_path"),
            "angles": angles,
        },
    )


def run_turntable(args: argparse.Namespace) -> int:
    input_path = Path(args.input).resolve()
    if not input_path.is_file():
        raise FileNotFoundError(f"Input mesh not found: {input_path}")
    if input_path.suffix.lower() not in SUPPORTED_MESH_EXTS:
        raise ValueError(
            f"Unsupported mesh extension {input_path.suffix!r}; expected one of {sorted(SUPPORTED_MESH_EXTS)}"
        )

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    blender_bin = args.blender_bin or os.environ.get("BLENDER_BIN") or shutil.which("blender") or "blender"

    cfg = {
        "input_path": str(input_path),
        "out_dir": str(out_dir),
        "resolution": args.resolution,
        "samples": args.samples,
        "device": args.device,
    }

    if args.dry_run:
        print(json.dumps({"dry_run": True, "blender_bin": blender_bin, "config": cfg}, indent=2))
        return 0

    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False, encoding="utf-8") as tmp:
        tmp.write(render_blender_turntable_script())
        script_path = Path(tmp.name)

    try:
        cmd = [
            blender_bin,
            "--background",
            "--factory-startup",
            "--python",
            str(script_path),
            "--",
            json.dumps(cfg),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0:
            raise RuntimeError(
                f"Blender turntable failed (exit={proc.returncode}):\n{proc.stderr[-1500:]}"
            )
    finally:
        script_path.unlink(missing_ok=True)

    stats = json.loads((out_dir / "blender-stats.json").read_text(encoding="utf-8"))
    angle_paths = {k: Path(v) for k, v in stats.get("angles", {}).items()}
    contact_sheet = build_contact_sheet(angle_paths, out_dir / "contact-sheet.png")
    report = evaluate_turntable_report(stats, contact_sheet, max_tris_warn=args.max_tris_warn)

    report_path = out_dir / "visual-qa-report.json"
    report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {report_path} (status={report['status']})")

    if args.upload:
        if not args.worker:
            raise ValueError("--upload requires --worker <worker-id>")
        upload_artifacts_dir(out_dir, args.worker, exorig_bin=args.exorig_bin)

    return 0 if report["status"] != "fail" else 1


def probe_mp4(mp4_path: Path, ffprobe_bin: str = "ffprobe") -> dict[str, Any]:
    raw = subprocess.check_output(
        [ffprobe_bin, "-v", "error", "-show_streams", "-show_format", "-of", "json", str(mp4_path)],
        text=True,
    )
    doc = json.loads(raw)
    video = next((s for s in doc.get("streams", []) if s.get("codec_type") == "video"), None)
    audio = next((s for s in doc.get("streams", []) if s.get("codec_type") == "audio"), None)
    if not video:
        raise RuntimeError(f"No video stream detected in {mp4_path}")
    rate_parts = str(video.get("avg_frame_rate", "0/1")).split("/")
    fps = (
        float(rate_parts[0]) / float(rate_parts[1])
        if len(rate_parts) == 2 and float(rate_parts[1]) != 0
        else float(rate_parts[0])
    )
    return {
        "width": int(video.get("width", 0)),
        "height": int(video.get("height", 0)),
        "codec": str(video.get("codec_name", "")),
        "pix_fmt": str(video.get("pix_fmt", "")),
        "fps": round(fps, 2),
        "duration_s": round(float(doc.get("format", {}).get("duration", 0.0)), 3),
        "has_audio": audio is not None,
        "size_mb": round(mp4_path.stat().st_size / (1024 * 1024), 3),
    }


def extract_keyframes(
    mp4_path: Path,
    out_dir: Path,
    *,
    duration_s: float,
    count: int = 4,
    ffmpeg_bin: str = "ffmpeg",
) -> list[Path]:
    keyframes: list[Path] = []
    safe_count = max(1, count)
    for idx in range(safe_count):
        frac = (idx + 0.5) / safe_count
        ts = round(max(0.0, duration_s * frac), 3)
        frame_path = out_dir / f"frame-{idx + 1:02d}.png"
        subprocess.run(
            [
                ffmpeg_bin,
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-ss",
                str(ts),
                "-i",
                str(mp4_path),
                "-frames:v",
                "1",
                str(frame_path),
            ],
            check=True,
        )
        if frame_path.is_file():
            keyframes.append(frame_path)
    return keyframes


def evaluate_capture_report(
    probe: dict[str, Any],
    keyframes: list[Path],
    *,
    name: str,
    mode: str,
    target_fps: int,
    mp4_path: Path,
) -> dict[str, Any]:
    fps = float(probe.get("fps", 0.0))
    duration_s = float(probe.get("duration_s", 0.0))
    size_mb = float(probe.get("size_mb", 0.0))
    codec = str(probe.get("codec", ""))
    pix_fmt = str(probe.get("pix_fmt", ""))
    web_compat = codec == "h264" and pix_fmt == "yuv420p"

    metrics = [
        {
            "name": "video_fps",
            "value": fps,
            "unit": "fps",
            "budget": f">= {target_fps * 0.95:.1f} fps",
            "status": "pass" if fps >= target_fps * 0.95 else "warn",
        },
        {
            "name": "duration",
            "value": duration_s,
            "unit": "s",
            "budget": "> 0 s",
            "status": "pass" if duration_s > 0 else "fail",
        },
        {
            "name": "video_size",
            "value": size_mb,
            "unit": "MB",
            "budget": "<= 150 MB",
            "status": "pass" if 0 < size_mb <= 150.0 else ("warn" if size_mb > 150.0 else "fail"),
        },
        {
            "name": "keyframes_extracted",
            "value": len(keyframes),
            "unit": "png",
            "budget": ">= 1 png",
            "status": "pass" if len(keyframes) >= 1 else "fail",
        },
        {
            "name": "web_h264_faststart",
            "value": 1 if web_compat else 0,
            "unit": "bool",
            "budget": "== 1 (h264/yuv420p)",
            "status": "pass" if web_compat else "fail",
        },
    ]

    status = rollup_status([m["status"] for m in metrics])
    summary = (
        f"Captured {mode}/{name} ({probe.get('width')}x{probe.get('height')}@{fps}fps, "
        f"{duration_s}s, {codec}/{pix_fmt}, {len(keyframes)} keyframes, {size_mb} MB)."
    )
    return build_report(
        title=f"Visual QA Capture — {mode}/{name}",
        summary=summary,
        metrics=metrics,
        status=status,
        extra={
            "mode": mode,
            "video": str(mp4_path),
            "keyframes": [str(p) for p in keyframes],
            "probe": probe,
        },
    )


def run_capture(args: argparse.Namespace) -> int:
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    workspace = Path(args.workspace).resolve()
    ffmpeg_bin = args.ffmpeg_bin or os.environ.get("FFMPEG_BIN") or shutil.which("ffmpeg") or "ffmpeg"
    ffprobe_bin = args.ffprobe_bin or os.environ.get("FFPROBE_BIN") or shutil.which("ffprobe") or "ffprobe"

    xvfb_prefix: list[str] = []
    if args.use_xvfb:
        if shutil.which("studio-xvfb"):
            xvfb_prefix = ["studio-xvfb"]
        elif shutil.which("xvfb-run"):
            xvfb_prefix = ["xvfb-run", "-a", "-s", "-screen 0 1280x720x24"]

    raw_video: Path | None = None
    final_mp4 = out_dir / f"{args.name}.mp4"

    if args.godot_cmd:
        raw_video = out_dir / f"{args.name}.raw.avi"
        rendered_cmd = args.godot_cmd.replace("{raw_video}", str(raw_video)).replace("{out_dir}", str(out_dir))
        capture_cmd = [*xvfb_prefix, *shlex.split(rendered_cmd)]
    else:
        capture_script = workspace / "scripts" / "capture_run.py"
        capture_cmd = [
            *xvfb_prefix,
            sys.executable,
            str(capture_script),
            "--name",
            args.name,
            "--mode",
            args.mode,
            "--height",
            str(args.height),
            "--fps",
            str(args.fps),
        ]
        if args.seconds > 0:
            capture_cmd.extend(["--seconds", str(args.seconds)])
        raw_video = workspace / "build" / "movies" / f"{args.name}.mp4"

    ffmpeg_cmd = build_ffmpeg_web_mp4_command(
        raw_video,
        final_mp4,
        ffmpeg_bin=ffmpeg_bin,
        height=args.height,
        include_audio=not args.no_audio,
    )

    if args.dry_run:
        print(
            json.dumps(
                {
                    "dry_run": True,
                    "capture_cmd": capture_cmd,
                    "ffmpeg_cmd": ffmpeg_cmd,
                    "output_mp4": str(final_mp4),
                },
                indent=2,
            )
        )
        return 0

    proc = subprocess.run(capture_cmd, cwd=workspace, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(
            f"Godot capture command failed (exit={proc.returncode}):\n{(proc.stderr or proc.stdout)[-1500:]}"
        )
    if not raw_video.is_file():
        raise FileNotFoundError(f"Expected capture output not found: {raw_video}")

    subprocess.run(ffmpeg_cmd, check=True)
    if raw_video.suffix == ".avi" and raw_video.parent == out_dir:
        raw_video.unlink(missing_ok=True)

    probe = probe_mp4(final_mp4, ffprobe_bin=ffprobe_bin)
    keyframes = extract_keyframes(
        final_mp4,
        out_dir,
        duration_s=probe["duration_s"],
        count=args.keyframes,
        ffmpeg_bin=ffmpeg_bin,
    )
    report = evaluate_capture_report(
        probe,
        keyframes,
        name=args.name,
        mode=args.mode,
        target_fps=args.fps,
        mp4_path=final_mp4,
    )

    report_path = out_dir / "capture-report.json"
    report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {report_path} (status={report['status']})")

    if args.upload:
        if not args.worker:
            raise ValueError("--upload requires --worker <worker-id>")
        upload_artifacts_dir(out_dir, args.worker, exorig_bin=args.exorig_bin)

    return 0 if report["status"] != "fail" else 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="visual-qa.py",
        description="ExoRig L4 Visual QA Loop (Blender CUDA turntable & Godot Xvfb/MP4 capture).",
    )
    sub = parser.add_subparsers(dest="subcommand", required=True)

    # turntable
    p_turn = sub.add_parser("turntable", help="Render 6-angle Blender turntable + 3x2 sheet + GLB preview.")
    p_turn.add_argument("input", help="Path to .blend, .glb, .gltf, .fbx, or .obj file.")
    p_turn.add_argument("--out-dir", default="build/visual-qa/turntable", help="Output artifact directory.")
    p_turn.add_argument("--resolution", type=int, default=768, help="Per-angle square render resolution.")
    p_turn.add_argument("--samples", type=int, default=16, help="Cycles samples per view.")
    p_turn.add_argument("--device", choices=("auto", "cuda", "cpu"), default="auto", help="Cycles compute device.")
    p_turn.add_argument("--max-tris-warn", type=int, default=100000, help="Triangle warning threshold.")
    p_turn.add_argument("--blender-bin", default="", help="Override Blender executable path.")
    p_turn.add_argument("--upload", action="store_true", help="Upload out-dir via exorig artifact upload-dir.")
    p_turn.add_argument("--worker", default="", help="Worker ID for --upload.")
    p_turn.add_argument("--exorig-bin", default="exorig", help="Path to exorig CLI binary.")
    p_turn.add_argument("--dry-run", action="store_true", help="Print resolved config without running Blender.")
    p_turn.set_defaults(handler=run_turntable)

    # capture
    p_cap = sub.add_parser("capture", help="Run Godot capture + web H.264/faststart MP4 + keyframes.")
    p_cap.add_argument("--workspace", default=".", help="Path to example-game workspace root.")
    p_cap.add_argument("--out-dir", default="build/visual-qa/capture", help="Output artifact directory.")
    p_cap.add_argument(
        "--mode",
        choices=("tour", "pull", "lesson", "all_lessons", "showcase", "plans"),
        default="showcase",
        help="example-game capture_run.py mode.",
    )
    p_cap.add_argument("--name", default="visual-qa", help="Base artifact filename.")
    p_cap.add_argument("--height", type=int, choices=(720, 900, 1080, 1440), default=720, help="Video height.")
    p_cap.add_argument("--fps", type=int, choices=(30, 60), default=60, help="Target capture FPS.")
    p_cap.add_argument("--seconds", type=float, default=0.0, help="Optional capture duration cap.")
    p_cap.add_argument("--keyframes", type=int, default=4, help="Number of keyframe PNGs to extract.")
    p_cap.add_argument("--godot-cmd", default="", help="Custom Godot command (supports {raw_video} and {out_dir}).")
    p_cap.add_argument("--use-xvfb", action="store_true", default=sys.platform.startswith("linux"), help="Wrap capture with studio-xvfb/xvfb-run.")
    p_cap.add_argument("--no-xvfb", dest="use_xvfb", action="store_false", help="Disable Xvfb wrapper.")
    p_cap.add_argument("--no-audio", action="store_true", help="Omit audio track when encoding MP4.")
    p_cap.add_argument("--ffmpeg-bin", default="", help="Override ffmpeg binary path.")
    p_cap.add_argument("--ffprobe-bin", default="", help="Override ffprobe binary path.")
    p_cap.add_argument("--upload", action="store_true", help="Upload out-dir via exorig artifact upload-dir.")
    p_cap.add_argument("--worker", default="", help="Worker ID for --upload.")
    p_cap.add_argument("--exorig-bin", default="exorig", help="Path to exorig CLI binary.")
    p_cap.add_argument("--dry-run", action="store_true", help="Print resolved capture & ffmpeg commands without executing.")
    p_cap.set_defaults(handler=run_capture)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.handler(args))


if __name__ == "__main__":
    raise SystemExit(main())
