#!/usr/bin/env python3
"""Summarise a scanner's SARIF in the job summary and apply the fail_on gate.

Usage: scan-report.py --tool aig|skillspector|plugin-inspector --sarif FILE --fail-on LEVEL
                      [--exit-code N] [--mode TEXT]

Gate (fail_on):
  suspicious  A.I.G verdict suspicious or malicious; SkillSpector active HIGH or CRITICAL finding.
  malicious   A.I.G verdict malicious; SkillSpector active CRITICAL finding.
  none        report only.
plugin-inspector is report-only. A missing or unreadable SARIF, or a scanner exit code >= 2,
fails unless fail_on is none.

Scanner text is untrusted (it quotes the scanned package and, for LLM scanners, model output):
it goes only to the step summary file, never to stdout, so it can't issue workflow commands.
"""

from __future__ import annotations

import argparse
import json
import os
import sys

TITLES = {
    "aig": "A.I.G skill-scan (Tencent AI-Infra-Guard)",
    "skillspector": "NVIDIA SkillSpector",
    "plugin-inspector": "OpenClaw plugin-inspector",
}
RANK = {"NONE": 0, "INFO": 1, "LOW": 1, "NOTE": 1, "MEDIUM": 2, "WARNING": 2, "HIGH": 3, "ERROR": 3, "CRITICAL": 4}
MAX_LISTED = 40


def clean(text: object, limit: int = 160) -> str:
    s = " ".join(str(text or "").split())
    s = s.replace("|", "\\|").replace("`", "'").replace("<", "&lt;").replace(">", "&gt;")
    return s if len(s) <= limit else s[: limit - 1] + "…"


def severity(result: dict) -> str:
    props = result.get("properties") or {}
    sev = str(props.get("severity") or "").strip().upper()
    if sev in RANK:
        return sev
    return {"error": "HIGH", "warning": "MEDIUM", "note": "LOW"}.get(str(result.get("level") or "warning"), "MEDIUM")


def location(result: dict) -> str:
    for loc in result.get("locations") or []:
        phys = loc.get("physicalLocation") or {}
        uri = (phys.get("artifactLocation") or {}).get("uri") or ""
        line = (phys.get("region") or {}).get("startLine")
        if uri:
            return f"{uri}:{line}" if line else str(uri)
    return "(no location)"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--tool", required=True, choices=sorted(TITLES))
    ap.add_argument("--sarif", required=True)
    ap.add_argument("--fail-on", default="suspicious", choices=["suspicious", "malicious", "none"])
    ap.add_argument("--exit-code", type=int, default=0)
    ap.add_argument("--mode", default="")
    args = ap.parse_args()

    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    output_path = os.environ.get("GITHUB_OUTPUT")
    lines = [f"### {TITLES[args.tool]}" + (f" ({args.mode})" if args.mode else ""), ""]

    def finish(verdict: str, failed: bool, count: int) -> int:
        if summary_path:
            with open(summary_path, "a", encoding="utf-8") as fh:
                fh.write("\n".join(lines) + "\n\n")
        if output_path:
            with open(output_path, "a", encoding="utf-8") as fh:
                fh.write(f"verdict={verdict}\nfindings={count}\n")
        print(f"{args.tool}: verdict={verdict} findings={count} gate={'FAIL' if failed else 'pass'} (fail_on={args.fail_on})")
        return 1 if failed else 0

    try:
        with open(args.sarif, encoding="utf-8") as fh:
            sarif = json.load(fh)
        run = (sarif.get("runs") or [{}])[0]
    except (OSError, ValueError) as exc:
        lines.append(f"**Error:** no readable SARIF ({type(exc).__name__}); scanner exit code {args.exit_code}.")
        return finish("error", args.fail_on != "none" and args.tool != "plugin-inspector", 0)

    results = run.get("results") or []
    active = [r for r in results if not r.get("suppressions")]
    suppressed = len(results) - len(active)
    active.sort(key=lambda r: -RANK.get(severity(r), 0))
    top = max((RANK.get(severity(r), 0) for r in active), default=0)
    top_name = next((k for k in ("CRITICAL", "HIGH", "MEDIUM", "LOW") if RANK[k] == top), "NONE")

    failed = False
    if args.tool == "aig":
        verdict = str((run.get("properties") or {}).get("verdict") or ("suspicious" if active else "normal"))
        if args.fail_on == "suspicious":
            failed = verdict in ("suspicious", "malicious")
        elif args.fail_on == "malicious":
            failed = verdict == "malicious"
        score = (run.get("properties") or {}).get("securityScore")
        lines.append(f"**Verdict:** `{clean(verdict)}` · score {clean(score)} · {len(active)} finding(s)")
    elif args.tool == "skillspector":
        verdict = top_name
        if args.fail_on == "suspicious":
            failed = top >= RANK["HIGH"]
        elif args.fail_on == "malicious":
            failed = top >= RANK["CRITICAL"]
        lines.append(
            f"**Max severity:** `{verdict}` · {len(active)} active finding(s) · {suppressed} suppressed by baseline"
        )
    else:
        verdict = top_name
        lines.append(f"**Max level:** `{verdict}` · {len(active)} finding(s) · report only")

    if args.exit_code >= 2:
        lines.append(f"**Error:** scanner exit code {args.exit_code}; results may be incomplete.")
        failed = failed or (args.fail_on != "none" and args.tool != "plugin-inspector")

    for inv in run.get("invocations") or []:
        if inv.get("executionSuccessful") is False:
            lines.append("**Note:** the scanner reports incomplete analysis (see the SARIF notifications).")
            break

    if active:
        lines.append("")
        for r in active[:MAX_LISTED]:
            msg = (r.get("message") or {}).get("text") or r.get("ruleId")
            lines.append(f"- **{severity(r)}** `{clean(r.get('ruleId'), 40)}` {clean(msg)} — `{clean(location(r), 120)}`")
        if len(active) > MAX_LISTED:
            lines.append(f"- … {len(active) - MAX_LISTED} more in the SARIF artifact")
    if failed:
        lines.append("")
        lines.append(f"❌ **Gate failed** (fail_on=`{args.fail_on}`).")
    return finish(verdict, failed, len(active))


if __name__ == "__main__":
    sys.exit(main())
