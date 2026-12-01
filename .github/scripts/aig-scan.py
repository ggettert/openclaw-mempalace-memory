#!/usr/bin/env python3
"""Run Tencent A.I.G skill-scan on a directory and keep its project verdict.

`aig-skill-scan` (Apache-2.0, Tencent Zhuque Lab, https://github.com/Tencent/AI-Infra-Guard)
writes SARIF 2.1.0 but drops the normal|suspicious|malicious verdict it computes; that verdict
only lives on `Agent.last_verdict`. This wrapper mirrors the non-AIG path of `skill_scan.main`
for the pinned version and adds:

- `runs[0].properties.verdict`: the scanner's project verdict;
- relative artifact URIs (the model may report absolute paths or ".");
- a hard failure (exit 2) when the model returned empty responses, which the scanner
  would otherwise turn into a clean "normal" verdict.

Reads LLM_API_KEY, LLM_BASE_URL and LLM_MODEL from the environment. Never prints them.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys

EXPECTED_VERSION = "0.2.2"
EMPTY_REPLY = "Failed to connect to the LLM"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    from skill_scan import __version__
    from skill_scan.agent.agent import Agent
    from skill_scan.utils import config
    from skill_scan.utils.llm import LLM
    from skill_scan.utils.sarif_formatter import to_sarif

    import skill_scan.tools  # noqa: F401  (registers the agent's tools)

    if __version__ != EXPECTED_VERSION:
        print(f"aig-scan.py targets aig-skill-scan {EXPECTED_VERSION}, found {__version__}", file=sys.stderr)
        return 2

    api_key = os.environ.get("LLM_API_KEY", "").strip()
    base_url = os.environ.get("LLM_BASE_URL", "").strip()
    model = os.environ.get("LLM_MODEL", "").strip()
    if not (api_key and base_url and model):
        print("LLM_API_KEY, LLM_BASE_URL and LLM_MODEL are required", file=sys.stderr)
        return 2

    class GuardedLLM(LLM):
        empty_replies = 0

        def chat(self, *a, **kw):
            out = super().chat(*a, **kw)
            text = out[0] if isinstance(out, tuple) else out
            if isinstance(text, str) and text.startswith(EMPTY_REPLY):
                GuardedLLM.empty_replies += 1
            return out

    llm = GuardedLLM(
        model=model,
        api_key=api_key,
        base_url=base_url,
        context_window=config.DEFAULT_MODEL_CONTEXT_WINDOW,
    )
    agent = Agent(llm=llm, debug=False, language="en", aig_mode=False)
    repo = os.path.realpath(args.repo)

    async def scan() -> dict:
        try:
            return await agent.scan(repo, "All responses should be in English.", "en")
        finally:
            await agent.dispatcher.close()

    result = asyncio.run(scan())
    if GuardedLLM.empty_replies:
        print(f"model returned {GuardedLLM.empty_replies} empty replies; scan is incomplete", file=sys.stderr)
        return 2

    sarif = to_sarif(result, tool_version=__version__, language="en")
    run = sarif["runs"][0]
    verdict = agent.last_verdict or ("suspicious" if run["results"] else "normal")
    run.setdefault("properties", {})["verdict"] = verdict

    for res in run["results"]:
        for loc in res.get("locations", []):
            art = loc.get("physicalLocation", {}).get("artifactLocation", {})
            uri = str(art.get("uri") or "")
            if os.path.isabs(uri):
                uri = os.path.relpath(os.path.realpath(uri), repo)
            while uri.startswith("./"):
                uri = uri[2:]
            if not uri or uri == "." or uri.startswith(".."):
                uri = "plugin/openclaw.plugin.json"
            art["uri"] = uri

    with open(args.output, "w", encoding="utf-8") as fh:
        json.dump(sarif, fh, ensure_ascii=False, indent=2)
    print(f"verdict={verdict} findings={len(run['results'])}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
