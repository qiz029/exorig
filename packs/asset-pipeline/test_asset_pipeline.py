"""Unit tests for packs/asset-pipeline (Wave 25)."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import py_compile
import tempfile
import unittest
from unittest.mock import patch

PACK_DIR = Path(__file__).resolve().parent
SCRIPT_PATH = PACK_DIR / "scripts" / "asset-pipeline.py"


def load_module():
    spec = importlib.util.spec_from_file_location("asset_pipeline", SCRIPT_PATH)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class AssetPipelineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.mod = load_module()

    def test_py_compile_and_pack_json(self) -> None:
        py_compile.compile(str(SCRIPT_PATH), doraise=True)
        pack = json.loads((PACK_DIR / "pack.json").read_text(encoding="utf-8"))
        self.assertEqual(pack["id"], "asset-pipeline")
        self.assertEqual(pack["layer"], "L4")
        self.assertEqual(pack["generator_hooks"]["api_key_env"], "EXORIG_ASSET_API_KEY")
        self.assertEqual(pack["entrypoint"]["report_file"], "asset-report.json")
        self.assertEqual(pack["entrypoint"]["report_schema_version"], "1.0")

    def test_cli_argument_parsing(self) -> None:
        parser = self.mod.build_parser()
        args = parser.parse_args([
            "--input",
            "hero.fbx",
            "--out-dir",
            "/tmp/out",
            "--max-tris",
            "30000",
            "--target-height",
            "1.8",
            "--upload",
            "--worker",
            "wk-abc",
        ])
        self.assertEqual(args.input, "hero.fbx")
        self.assertIsNone(args.image)
        self.assertEqual(args.max_tris, 30000)
        self.assertAlmostEqual(args.target_height, 1.8)
        self.assertTrue(args.upload)
        self.assertEqual(args.worker, "wk-abc")

        img_args = parser.parse_args(["--image", "concept.png", "--generator", "http"])
        self.assertEqual(img_args.image, "concept.png")
        self.assertEqual(img_args.generator, "http")

    def test_api_key_read_strictly_from_env(self) -> None:
        with self.assertRaises(RuntimeError):
            self.mod.require_asset_api_key({})
        key = self.mod.require_asset_api_key({"EXORIG_ASSET_API_KEY": "test-ephemeral-token"})
        self.assertEqual(key, "test-ephemeral-token")

    def test_asset_report_schema_and_gate_evaluation(self) -> None:
        pass_audit = {
            "input_path": "/workspace/art/hero.fbx",
            "raw_triangles": 60000,
            "triangles": 35000,
            "decimated": True,
            "uv_coverage_pct": 100.0,
            "material_count": 3,
            "missing_textures": [],
            "height_m": 1.85,
            "ground_pivot_z_m": 0.0002,
            "glb_path": "/tmp/normalized.glb",
            "glb_bytes": 512000,
            "render_device": "CUDA:NVIDIA A10",
        }
        report = self.mod.evaluate_asset_report(pass_audit, max_tris=50000, max_materials=8)
        self.assertEqual(report["schema_version"], "1.0")
        self.assertEqual(report["status"], "pass")
        self.assertIn("title", report)
        self.assertIn("summary", report)
        self.assertTrue(report["generated_at"].endswith("Z"))
        metrics_by_name = {m["name"]: m for m in report["metrics"]}
        self.assertEqual(metrics_by_name["triangles"]["value"], 35000)
        self.assertEqual(metrics_by_name["triangles"]["delta"], "-25000")
        self.assertEqual(metrics_by_name["triangles"]["status"], "pass")
        self.assertEqual(metrics_by_name["missing_textures"]["status"], "pass")

        # Warn gate when triangles approach limit
        warn_audit = dict(pass_audit, triangles=46000)
        warn_report = self.mod.evaluate_asset_report(warn_audit, max_tris=50000)
        self.assertEqual(warn_report["status"], "warn")

        # Fail gate when missing textures or missing UVs or over max_tris
        fail_audit = dict(
            pass_audit,
            triangles=75000,
            uv_coverage_pct=50.0,
            missing_textures=["ArmorMat:albedo.png"],
        )
        fail_report = self.mod.evaluate_asset_report(fail_audit, max_tris=50000)
        self.assertEqual(fail_report["status"], "fail")
        fail_metrics = {m["name"]: m for m in fail_report["metrics"]}
        self.assertEqual(fail_metrics["triangles"]["status"], "fail")
        self.assertEqual(fail_metrics["uv_coverage"]["status"], "fail")
        self.assertEqual(fail_metrics["missing_textures"]["status"], "fail")

    def test_library_publish_uses_qa_and_preserves_package(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            source = folder / "input.glb"
            source.write_bytes(b"mesh")
            output = folder / "pkg"
            output.mkdir()
            audit = {"triangles": 120, "glb_bytes": 123, "uv_coverage_pct": 100}
            (output / "blender-audit.json").write_text(json.dumps(audit))
            with patch.object(self.mod.subprocess, "run") as run:
                run.return_value.returncode = 0
                status = self.mod.main([
                    "--input", str(source), "--out-dir", str(output),
                    "--library-name", "House", "--library-collection", "Village",
                    "--claim-subject", "house", "--claim-token", "token",
                ])
            self.assertEqual(status, 0)
            command = run.call_args.args[0]
            self.assertEqual(command[:3], ["exorig", "asset", "upload"])
            package = json.loads(command[3])
            self.assertEqual(package["source"], str(output.resolve()))
            self.assertEqual(package["status"], "ready")
            self.assertEqual(package["properties"]["triangles"], 120)
            self.assertEqual(package["collection"], "Village")
            self.assertEqual(package["token"], "token")

    def test_upload_command_and_contact_sheet(self) -> None:
        cmd = self.mod.build_upload_command(Path("/tmp/asset-out"), "wk-42")
        self.assertEqual(cmd, ["exorig", "artifact", "upload-dir", "/tmp/asset-out", "--worker", "wk-42"])

        from PIL import Image

        with tempfile.TemporaryDirectory() as tmp:
            td = Path(tmp)
            angles = {}
            for idx, name in enumerate(self.mod.TURNTABLE_ANGLES):
                p = td / f"{name}.png"
                Image.new("RGB", (64, 64), color=(30 * idx, 80, 140)).save(p)
                angles[name] = p
            sheet = self.mod.build_contact_sheet(angles, td / "turntable-sheet.png", tile_size=(64, 64))
            self.assertTrue(sheet.is_file())
            with Image.open(sheet) as out_img:
                self.assertGreater(out_img.width, 192)
                self.assertGreater(out_img.height, 128)


if __name__ == "__main__":
    unittest.main()
