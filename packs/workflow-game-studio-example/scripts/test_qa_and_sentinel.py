"""Unit tests for packs/workflow-game-studio-example/scripts/visual-qa.py & perf-sentinel.py (Wave 25)."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import py_compile
import tempfile
import unittest

SCRIPTS_DIR = Path(__file__).resolve().parent
WORKFLOW_DIR = SCRIPTS_DIR.parent
VISUAL_QA_PATH = SCRIPTS_DIR / "visual-qa.py"
PERF_SENTINEL_PATH = SCRIPTS_DIR / "perf-sentinel.py"
PERF_BUDGET_PATH = WORKFLOW_DIR / "perf-budget.json"


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class VisualQaTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.vqa = load_module("visual_qa", VISUAL_QA_PATH)

    def test_py_compile_scripts(self) -> None:
        py_compile.compile(str(VISUAL_QA_PATH), doraise=True)
        py_compile.compile(str(PERF_SENTINEL_PATH), doraise=True)

    def test_cli_arg_parsing_turntable_and_capture(self) -> None:
        parser = self.vqa.build_parser()
        t_args = parser.parse_args([
            "turntable",
            "hero.glb",
            "--out-dir",
            "/tmp/turn",
            "--samples",
            "32",
            "--device",
            "cuda",
            "--upload",
            "--worker",
            "wk-1",
        ])
        self.assertEqual(t_args.subcommand, "turntable")
        self.assertEqual(t_args.input, "hero.glb")
        self.assertEqual(t_args.samples, 32)
        self.assertEqual(t_args.device, "cuda")
        self.assertTrue(t_args.upload)
        self.assertEqual(t_args.worker, "wk-1")

        c_args = parser.parse_args([
            "capture",
            "--mode",
            "showcase",
            "--name",
            "demo",
            "--height",
            "1080",
            "--fps",
            "60",
            "--keyframes",
            "3",
            "--upload",
            "--worker",
            "wk-2",
        ])
        self.assertEqual(c_args.subcommand, "capture")
        self.assertEqual(c_args.mode, "showcase")
        self.assertEqual(c_args.height, 1080)
        self.assertEqual(c_args.keyframes, 3)

    def test_ffmpeg_web_faststart_flags(self) -> None:
        cmd = self.vqa.build_ffmpeg_web_mp4_command(
            Path("/tmp/in.avi"),
            Path("/tmp/out.mp4"),
            height=720,
        )
        self.assertIn("libx264", cmd)
        self.assertIn("yuv420p", cmd)
        self.assertIn("-movflags", cmd)
        idx = cmd.index("-movflags")
        self.assertEqual(cmd[idx + 1], "+faststart")
        self.assertIn("aac", cmd)

    def test_turntable_contact_sheet_and_report_schema(self) -> None:
        from PIL import Image

        with tempfile.TemporaryDirectory() as tmp:
            td = Path(tmp)
            angles = {}
            for i, angle in enumerate(self.vqa.TURNTABLE_ANGLES):
                p = td / f"{angle}.png"
                Image.new("RGB", (80, 80), color=(20 * i, 100, 180)).save(p)
                angles[angle] = p
            sheet = self.vqa.build_contact_sheet(angles, td / "contact-sheet.png", tile_size=(80, 80))
            self.assertTrue(sheet.is_file())
            with Image.open(sheet) as im:
                self.assertEqual(im.format, "PNG")
                self.assertGreater(im.width, 240)
                self.assertGreater(im.height, 160)

            stats = {
                "input_path": "/workspace/art/hero.glb",
                "render_device": "CUDA:NVIDIA A10",
                "render_seconds": 3.42,
                "triangles": 24500,
                "glb_path": str(td / "preview.glb"),
                "glb_bytes": 128000,
                "angles": {k: str(v) for k, v in angles.items()},
            }
            report = self.vqa.evaluate_turntable_report(stats, sheet)
            self.assertEqual(report["schema_version"], "1.0")
            self.assertEqual(report["status"], "pass")
            self.assertTrue(report["generated_at"].endswith("Z"))
            names = {m["name"] for m in report["metrics"]}
            self.assertTrue({"angles_rendered", "triangles", "render_time", "glb_preview_size"} <= names)

    def test_capture_report_schema_and_upload_cmd(self) -> None:
        probe = {
            "width": 1280,
            "height": 720,
            "codec": "h264",
            "pix_fmt": "yuv420p",
            "fps": 60.0,
            "duration_s": 12.5,
            "has_audio": True,
            "size_mb": 8.4,
        }
        report = self.vqa.evaluate_capture_report(
            probe,
            [Path("/tmp/frame-01.png"), Path("/tmp/frame-02.png")],
            name="showcase",
            mode="showcase",
            target_fps=60,
            mp4_path=Path("/tmp/showcase.mp4"),
        )
        self.assertEqual(report["schema_version"], "1.0")
        self.assertEqual(report["status"], "pass")
        self.assertEqual(
            self.vqa.build_upload_command(Path("/tmp/cap"), "wk-9"),
            ["exorig", "artifact", "upload-dir", "/tmp/cap", "--worker", "wk-9"],
        )


class PerfSentinelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.perf = load_module("perf_sentinel", PERF_SENTINEL_PATH)

    def test_budget_file_loads_cleanly(self) -> None:
        cfg = self.perf.load_budget_config(PERF_BUDGET_PATH)
        for key in (
            "min_fps",
            "max_frame_ms_p99",
            "max_memory_mb",
            "max_draw_calls",
            "max_triangles",
            "max_backend_test_sec",
        ):
            self.assertIn(key, cfg["budgets"])

    def test_baseline_delta_math_and_gate_evaluation(self) -> None:
        cfg = self.perf.load_budget_config(PERF_BUDGET_PATH)
        baseline = {
            "avg_fps": 60.0,
            "frame_ms_p99": 14.0,
            "memory_mb": 600.0,
            "draw_calls": 900.0,
            "triangles": 300000.0,
            "backend_test_sec": 20.0,
        }
        telemetry = {
            "fps": 66.4,
            "frame_ms_p99": 13.2,
            "memory_mb": 640.5,
            "draw_calls": 950,
            "triangles": 310000,
        }
        suites = [
            {
                "name": "backend",
                "command": "bash scripts/test_backend.sh",
                "budget_key": "max_backend_test_sec",
                "exit_code": 0,
                "passed": True,
                "duration_sec": 18.5,
            }
        ]
        report = self.perf.build_perf_report(
            budget_config=cfg,
            telemetry=telemetry,
            suite_results=suites,
            baseline_metrics=baseline,
        )
        self.assertEqual(report["schema_version"], "1.0")
        self.assertEqual(report["status"], "pass")
        metrics = {m["name"]: m for m in report["metrics"]}
        self.assertEqual(metrics["avg_fps"]["delta"], "+6.40")
        self.assertEqual(metrics["frame_ms_p99"]["delta"], "-0.80")
        self.assertEqual(metrics["draw_calls"]["delta"], "+50")
        self.assertEqual(metrics["backend_test_sec"]["delta"], "-1.50")

        # Fail gate when FPS drops below min_fps or suite exits non-zero
        bad_telemetry = dict(telemetry, fps=48.0)
        fail_report = self.perf.build_perf_report(
            budget_config=cfg,
            telemetry=bad_telemetry,
            suite_results=suites,
            baseline_metrics=baseline,
        )
        self.assertEqual(fail_report["status"], "fail")
        fail_metrics = {m["name"]: m for m in fail_report["metrics"]}
        self.assertEqual(fail_metrics["avg_fps"]["status"], "fail")
        self.assertEqual(fail_metrics["avg_fps"]["delta"], "-12")

        # Failing suite exit code forces overall status == fail even if duration is fast
        failed_suite = [dict(suites[0], exit_code=1, passed=False, duration_sec=2.0)]
        suite_fail_report = self.perf.build_perf_report(
            budget_config=cfg,
            telemetry=telemetry,
            suite_results=failed_suite,
            baseline_metrics=baseline,
        )
        self.assertEqual(suite_fail_report["status"], "fail")
        sm = {m["name"]: m for m in suite_fail_report["metrics"]}
        self.assertEqual(sm["backend_test_sec"]["status"], "fail")

    def test_cli_end_to_end_exit_codes_and_baseline_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            td = Path(tmp)
            telemetry_pass = td / "telemetry-pass.json"
            telemetry_pass.write_text(
                json.dumps({"fps": 68.0, "frame_ms_p99": 12.5, "memory_mb": 512.0, "draw_calls": 800, "triangles": 250000}),
                encoding="utf-8",
            )
            out1 = td / "run1"
            rc1 = self.perf.main([
                "--budget",
                str(PERF_BUDGET_PATH),
                "--out-dir",
                str(out1),
                "--telemetry",
                str(telemetry_pass),
                "--suite-cmd",
                "smoke=python3 -c 'print(123)'",
            ])
            self.assertEqual(rc1, 0)
            rep1 = json.loads((out1 / "perf-report.json").read_text(encoding="utf-8"))
            self.assertEqual(rep1["status"], "pass")

            # Run 2 with failing FPS + baseline diff -> must exit 1
            telemetry_fail = td / "telemetry-fail.json"
            telemetry_fail.write_text(
                json.dumps({"fps": 52.0, "frame_ms_p99": 19.8, "memory_mb": 520.0}),
                encoding="utf-8",
            )
            out2 = td / "run2"
            rc2 = self.perf.main([
                "--budget",
                str(PERF_BUDGET_PATH),
                "--out-dir",
                str(out2),
                "--telemetry",
                str(telemetry_fail),
                "--baseline",
                str(out1 / "perf-report.json"),
            ])
            self.assertEqual(rc2, 1)
            rep2 = json.loads((out2 / "perf-report.json").read_text(encoding="utf-8"))
            self.assertEqual(rep2["status"], "fail")
            m2 = {m["name"]: m for m in rep2["metrics"]}
            self.assertEqual(m2["avg_fps"]["delta"], "-16")
            self.assertEqual(m2["frame_ms_p99"]["delta"], "+7.30")


if __name__ == "__main__":
    unittest.main()
