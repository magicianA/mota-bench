"""Manual smoke test of the container track. Needs a running Docker engine.

    .venv/bin/python tests/docker_smoke.py claude_code

A scripted model drives the real command-line agent inside the container: it asks for one
call of the bridged `tower` tool and then stops. This checks the sandbox, the agent
binary, the model bridge and the tool bridge without any model credentials.
"""

import sys
import tempfile
from pathlib import Path

from inspect_ai import eval as inspect_eval
from inspect_ai.model import ModelOutput, get_model

from mota_bench.task import mota50_cli

M = "mockllm/model"
# The agents refuse model ids they do not know, and "model" (the mock's name) is one.
AGENT_MODEL = {"claude_code": "claude-sonnet-5-5", "codex_cli": "gpt-6.1-sol"}


def main(agent: str) -> int:
    tool_name = {"claude_code": "mcp__tower__tower"}.get(agent, "tower")
    state = {"i": 0}

    def generate(input, tools, tool_choice, config):
        names = [t.name for t in tools]
        state["i"] += 1
        if state["i"] == 1:
            print(f"[mock] first request: {len(input)} messages, {len(names)} tools; tower-ish tools: {[n for n in names if 'tower' in n or 'notes' in n]}")
            target = next((n for n in names if n.endswith("tower") and "tower" in n), tool_name)
            return ModelOutput.for_tool_call(M, target, {"command": "show"})
        if state["i"] == 2:
            last = input[-1]
            print(f"[mock] second request: last message role={last.role}, starts: {str(last.text)[:80]!r}")
        return ModelOutput.from_content(M, "I looked at the first floor. Stopping here.")

    tmp = Path(tempfile.mkdtemp(prefix="mota-docker-smoke-"))
    logs = inspect_eval(
        mota50_cli(agent=agent, target_floor=2, time_limit=600, runs_dir=str(tmp / "runs"),
                   agent_model=AGENT_MODEL.get(agent)),
        model=get_model(M, custom_outputs=generate), log_dir=str(tmp / "logs"), display="plain",
    )
    log = logs[0]
    print("status:", log.status, "| error:", (str(log.error)[:1500] if log.error else None))
    if not log.samples:
        return 1
    s = log.samples[0]
    print("sample error:", str(s.error)[:2500] if s.error else None)
    print("model calls:", state["i"])
    for m in s.messages[-6:]:
        print("  ", m.role, "|", (m.text or "")[:160].replace("\n", " / "))
    print("score:", s.scores["tower_scorer"].value if s.scores else None)
    print("logs in", tmp)
    return 0 if log.status == "success" and state["i"] >= 2 else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else "claude_code"))
