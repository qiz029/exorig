#!/usr/bin/env python3
"""ExoRig L4 Playtest & Perf Sentinel for example-game.

Runs configurable regression suites (backend, headless logic, custom commands),
ingests optional playtest telemetry JSON, compares against an optional baseline
perf-report.json to compute deltas, evaluates budgets from perf-budget.json,
writes a Wave-24-compatible perf-report.json, optionally uploads artifacts via
`exorig artifact upload-dir`, and exits non-zero on any `fail` gate.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
import time
from typing import Any

REPORT_SCHEMA_VERSION = "1.0"
DEFAULT_BUDGET_PATH = Path(__file__).resolve().parents[1] / "perf-budget.json"

TELEMETRY_TO_BUDGET = {
    "fps": ("min_fps", "avg_fps"),
    "avg_fps": ("min_fps", "avg_fps"),
    "frame_ms_p99": ("max_frame_ms_p99", "frame_ms_p99"),
    "memory_mb": ("max_memory_mb", "memory_mb"),
    "draw_calls": ("max_draw_calls", "draw_calls"),
    "triangles": ("max_triangles", "triangles"),
}


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def rollup_status(statuses: list[str]) -> str:
    if any(s == "fail" for s in statuses):
        return "fail"
    if any(s == "warn" for s in statuses):
        return "warn"
    return "pass"


def load_budget_config(path: Path) -> dict[str, Any]:
    doc = json.loads(path.read_text(encoding="utf-8"))
    if "budgets" not in doc or not isinstance(doc["budgets"], dict):
        raise ValueError(f"Invalid perf-budget.json at {path}: missing 'budgets' object")
    return doc


def format_delta(current: float, previous: float | None) -> str | None:
    if previous is None:
        return None
    diff = current - previous
    if abs(diff) < 1e-9:
        return "0"
    if float(current).is_integer() and float(previous).is_integer():
        return f"{int(round(diff)):+d}"
    return f"{diff:+.2f}"


def evaluate_metric_against_budget(
    *,
    name: str,
    value: float,
    budget_spec: dict[str, Any],
    baseline_value: float | None = None,
) -> dict[str, Any]:
    direction = str(budget_spec.get("direction", "lte")).lower()
    limit = float(budget_spec["limit"])
    warn_threshold = budget_spec.get("warn_threshold")
    unit = str(budget_spec.get("unit", ""))

    if direction == "gte":
        budget_str = f">= {limit:g} {unit}".strip()
        if value < limit:
            status = "fail"
        elif warn_threshold is not None and value < float(warn_threshold):
            status = "warn"
        else:
            status = "pass"
    elif direction == "lte":
        budget_str = f"<= {limit:g} {unit}".strip()
        if value > limit:
            status = "fail"
        elif warn_threshold is not None and value > float(warn_threshold):
            status = "warn"
        else:
            status = "pass"
    else:
        raise ValueError(f"Unsupported budget direction {direction!r} for metric {name}")

    metric_value: int | float = int(value) if float(value).is_integer() and unit in ("calls", "tris") else round(value, 3)
    entry: dict[str, Any] = {
        "name": name,
        "value": metric_value,
        "unit": unit,
        "budget": budget_str,
        "status": status,
    }
    delta = format_delta(float(value), baseline_value)
    if delta is not None:
        entry["delta"] = delta
    return entry


def load_baseline_metrics(baseline_path: Path | None) -> dict[str, float]:
    if not baseline_path:
        return {}
    doc = json.loads(baseline_path.read_text(encoding="utf-8"))
    result: dict[str, float] = {}
    for item in doc.get("metrics", []):
        if isinstance(item, dict) and "name" in item and isinstance(item.get("value"), (int, float)):
            result[str(item["name"])] = float(item["value"])
    return result


def run_regression_suite(name: str, command: str, cwd: Path, timeout_sec: int = 600) -> dict[str, Any]:
    start = time.monotonic()
    try:
        proc = subprocess.run(
            command,
            shell=True,
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=timeout_sec,
        )
        duration = round(time.monotonic() - start, 3)
        return {
            "name": name,
            "command": command,
            "exit_code": proc.returncode,
            "passed": proc.returncode == 0,
            "duration_sec": duration,
            "stdout_tail": proc.stdout[-1200:],
            "stderr_tail": proc.stderr[-1200:],
        }
    except subprocess.TimeoutExpired:
        duration = round(time.monotonic() - start, 3)
        return {
            "name": name,
            "command": command,
            "exit_code": 124,
            "passed": False,
            "duration_sec": duration,
            "stdout_tail": "",
            "stderr_tail": f"Timed out after {timeout_sec}s",
        }


def build_perf_report(
    *,
    budget_config: dict[str, Any],
    telemetry: dict[str, Any] | None = None,
    suite_results: list[dict[str, Any]] | None = None,
    baseline_metrics: dict[str, float] | None = None,
    title: str = "Playtest & Perf Sentinel Report",
) -> dict[str, Any]:
    budgets = budget_config["budgets"]
    baseline = baseline_metrics or {}
    metrics: list[dict[str, Any]] = []
    seen_metrics: set[str] = set()

    if telemetry:
        for raw_key, (budget_key, metric_name) in TELEMETRY_TO_BUDGET.items():
            if raw_key in telemetry and telemetry[raw_key] is not None and metric_name not in seen_metrics:
                if budget_key in budgets:
                    seen_metrics.add(metric_name)
                    metrics.append(
                        evaluate_metric_against_budget(
                            name=metric_name,
                            value=float(telemetry[raw_key]),
                            budget_spec=budgets[budget_key],
                            baseline_value=baseline.get(metric_name),
                        )
                    )

    suite_list = suite_results or []
    for suite in suite_list:
        suite_name = suite["name"]
        metric_name = f"{suite_name}_test_sec"
        budget_key = suite.get("budget_key") or f"max_{suite_name}_test_sec"
        duration = float(suite["duration_sec"])
        passed = bool(suite["passed"])

        if budget_key in budgets:
            metric = evaluate_metric_against_budget(
                name=metric_name,
                value=duration,
                budget_spec=budgets[budget_key],
                baseline_value=baseline.get(metric_name),
            )
            if not passed:
                metric["status"] = "fail"
        else:
            metric = {
                "name": metric_name,
                "value": round(duration, 3),
                "unit": "s",
                "budget": "exit == 0",
                "status": "pass" if passed else "fail",
            }
            delta = format_delta(duration, baseline.get(metric_name))
            if delta is not None:
                metric["delta"] = delta
        metrics.append(metric)

    status = rollup_status([m["status"] for m in metrics]) if metrics else "pass"
    failed_names = [m["name"] for m in metrics if m["status"] == "fail"]
    warn_names = [m["name"] for m in metrics if m["status"] == "warn"]
    if failed_names:
        summary = f"Perf sentinel FAILED ({len(failed_names)} failed gate(s): {', '.join(failed_names)})."
    elif warn_names:
        summary = f"Perf sentinel PASSED with warnings ({len(warn_names)} warning(s): {', '.join(warn_names)})."
    else:
        summary = f"Perf sentinel PASSED ({len(metrics)} metric(s) within budget)."

    return {
        "schema_version": REPORT_SCHEMA_VERSION,
        "status": status,
        "title": title,
        "summary": summary,
        "generated_at": utc_now_iso(),
        "metrics": metrics,
        "suites": [
            {
                "name": s["name"],
                "command": s["command"],
                "exit_code": s["exit_code"],
                "passed": s["passed"],
                "duration_sec": s["duration_sec"],
            }
            for s in suite_list
        ],
    }


def build_upload_command(out_dir: Path, worker_id: str, exorig_bin: str = "exorig") -> list[str]:
    return [exorig_bin, "artifact", "upload-dir", str(out_dir), "--worker", worker_id]


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="perf-sentinel.py",
        description="ExoRig L4 Playtest & Perf Sentinel with configurable budgets, baseline deltas, and KPI report output.",
    )
    parser.add_argument("--budget", default=str(DEFAULT_BUDGET_PATH), help="Path to perf-budget.json.")
    parser.add_argument("--workspace", default=".", help="Workspace root directory for suite commands.")
    parser.add_argument("--out-dir", default="build/perf-sentinel", help="Output directory for perf-report.json.")
    parser.add_argument("--telemetry", default="", help="Optional playtest telemetry JSON path.")
    parser.add_argument("--baseline", default="", help="Optional previous perf-report.json for delta comparison.")
    parser.add_argument("--run-backend", action="store_true", help="Run default backend regression suite.")
    parser.add_argument("--run-logic", action="store_true", help="Run default headless Godot logic suite.")
    parser.add_argument(
        "--suite-cmd",
        action="append",
        default=[],
        help="Custom regression suite in 'name=command' form (repeatable).",
    )
    parser.add_argument("--timeout", type=int, default=600, help="Per-suite timeout in seconds.")
    parser.add_argument("--title", default="Playtest & Perf Sentinel Report", help="Report title.")
    parser.add_argument("--upload", action="store_true", help="Upload out-dir via exorig artifact upload-dir.")
    parser.add_argument("--worker", default="", help="Worker ID for --upload.")
    parser.add_argument("--exorig-bin", default="exorig", help="Path to exorig CLI binary.")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    budget_cfg = load_budget_config(Path(args.budget).resolve())
    workspace = Path(args.workspace).resolve()
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    telemetry = (
        json.loads(Path(args.telemetry).resolve().read_text(encoding="utf-8"))
        if args.telemetry
        else None
    )
    baseline_metrics = load_baseline_metrics(Path(args.baseline).resolve() if args.baseline else None)

    suite_specs: list[tuple[str, str, str | None]] = []
    defaults = budget_cfg.get("default_suites", {})
    if args.run_backend and "backend" in defaults:
        suite_specs.append(("backend", defaults["backend"]["command"], defaults["backend"].get("budget_key")))
    if args.run_logic and "logic" in defaults:
        suite_specs.append(("logic", defaults["logic"]["command"], defaults["logic"].get("budget_key")))
    for raw in args.suite_cmd:
        if "=" not in raw:
            raise ValueError(f"--suite-cmd must be 'name=command', got: {raw!r}")
        sname, scmd = raw.split("=", 1)
        suite_specs.append((sname.strip(), scmd.strip(), None))

    suite_results: list[dict[str, Any]] = []
    for sname, scmd, bkey in suite_specs:
        res = run_regression_suite(sname, scmd, cwd=workspace, timeout_sec=args.timeout)
        if bkey:
            res["budget_key"] = bkey
        suite_results.append(res)

    report = build_perf_report(
        budget_config=budget_cfg,
        telemetry=telemetry,
        suite_results=suite_results,
        baseline_metrics=baseline_metrics,
        title=args.title,
    )

    report_path = out_dir / "perf-report.json"
    report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {report_path} (status={report['status']})")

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
