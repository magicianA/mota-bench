"""End-to-end checks of the Inspect task with a scripted model (no API calls)."""

import json
from pathlib import Path

import pytest
from inspect_ai import eval as inspect_eval
from inspect_ai.model import ModelOutput, get_model

from mota_bench.engine import DEFAULT_TOWER
from mota_bench.task import mota50

pytestmark = pytest.mark.skipif(
    not (DEFAULT_TOWER / "index.html").exists(),
    reason="official tower not downloaded (run scripts/fetch_tower.py)",
)

M = "mockllm/model"


def call(tool: str, **args) -> ModelOutput:
    return ModelOutput.for_tool_call(M, tool, args)


def run(tmp_path: Path, outputs: list[ModelOutput], **task_args):
    model = get_model(M, custom_outputs=outputs)
    logs = inspect_eval(
        mota50(runs_dir=str(tmp_path / "runs"), **task_args),
        model=model, log_dir=str(tmp_path / "logs"), display="none",
    )
    assert len(logs) == 1
    return logs[0]


def tool_texts(sample) -> list[str]:
    return [m.text for m in sample.messages if m.role == "tool"]


def test_scripted_run_is_scored_by_cold_replay(tmp_path):
    log = run(tmp_path, [
        call("tower", command="show"),
        call("tower", command="g5,11 u g6,10 u g6,1 lll"),
        call("write_notes", content="floor 1: stairs up at (1,1). Three slimes on the top row are free at 100 def."),
        call("tower", command="nonsense"),
        call("tower", command="llll"),
        call("read_notes"),
        call("finish", answer="reached floor 2"),
    ], target_floor=2, checkpoint_turns=0)
    assert log.status == "success", log.error
    sample = log.samples[0]
    texts = tool_texts(sample)
    assert texts[0].startswith("floor MT1")
    assert "fought" in texts[1] and "gold 0 -> 4" in texts[1]
    assert "I do not understand" in texts[3]
    assert "arrived on MT2" in texts[4] and "which was the goal" in texts[4]
    assert "stairs up at (1,1)" in texts[5]

    score = sample.scores["tower_scorer"]
    assert score.value["max_floor"] == 2
    assert score.value["reached_target"] == 1
    assert score.value["won"] == 0
    assert score.value["valid"] == 1
    referee = score.metadata["referee"]
    assert referee["route_len"] == 14 and referee["replayed"] == 14
    assert "MT2" in score.metadata["timeline"] and "seconds" in score.metadata["timeline"]["MT2"]

    session = Path(score.metadata["session_dir"])
    assert json.loads((session / "result.json").read_text())["max_floor"] == 2
    lines = (session / "commands.jsonl").read_text().strip().splitlines()
    assert len(lines) == 4  # show, the moves, the rejected command, the last moves


def test_a_message_limit_still_gets_scored(tmp_path):
    log = run(tmp_path, [call("tower", command="g5,11 u")] + [call("tower", command="status")] * 50,
              target_floor=11, checkpoint_turns=0, message_limit=8)
    assert log.status == "success", log.error
    sample = log.samples[0]
    assert sample.limit is not None and sample.limit.type == "message"
    score = sample.scores["tower_scorer"]
    assert score.value["max_floor"] == 1 and score.value["reached_target"] == 0
    assert score.metadata["referee"]["keys"]["yellow"] == 1


def flaky(outputs, crash_at: int):
    """A scripted model that fails once, in the middle, and then carries on."""
    state = {"i": 0, "crashed": False}

    def generate(input, tools, tool_choice, config):
        if state["i"] == crash_at and not state["crashed"]:
            state["crashed"] = True
            raise RuntimeError("simulated crash of the model connection")
        out = outputs[min(state["i"], len(outputs) - 1)]
        state["i"] += 1
        return out

    return generate, state


def test_resume_after_a_crash_rewinds_the_game_to_the_checkpoint(tmp_path):
    generate, state = flaky([
        call("tower", command="g5,11 u"),      # turn 1: route 2 -> 4
        call("tower", command="g6,10 u"),      # turn 2: route 4 -> 6, checkpoint here
        call("tower", command="g6,1 lll"),     # turn 3: route 6 -> 10, never checkpointed
        call("tower", command="status"),       # after the crash and the resume
        call("finish", answer="done"),
    ], crash_at=3)
    model = get_model(M, custom_outputs=generate)
    logs = inspect_eval(
        mota50(runs_dir=str(tmp_path / "runs"), target_floor=11, checkpoint_turns=2),
        model=model, log_dir=str(tmp_path / "logs"), display="none", retry_on_error=1,
    )
    log = logs[0]
    assert state["crashed"]
    assert log.status == "success", log.error
    sample = log.samples[0]
    texts = tool_texts(sample)
    # The three slimes of turn 3 were fought after the checkpoint; the resumed game has not fought them.
    assert "route 6 actions" in texts[-1], texts[-1]
    assert "gold 0" in texts[-1]
    score = sample.scores["tower_scorer"]
    assert score.metadata["referee"]["route_len"] == 6
    assert score.metadata["referee"]["gold"] == 0


def test_the_cli_agent_task_builds():
    """No Docker here, so this only checks that the task assembles against inspect_swe."""
    pytest.importorskip("inspect_swe")
    from mota_bench.task import SANDBOX_COMPOSE, mota50_cli

    for agent in ("claude_code", "codex_cli", "gemini_cli", "opencode"):
        t = mota50_cli(agent=agent, target_floor=11, time_limit=3600)
        assert t.sandbox is not None and t.sandbox.type == "docker"
        assert t.sandbox.config == str(SANDBOX_COMPOSE) and SANDBOX_COMPOSE.exists()
    with pytest.raises(ValueError):
        mota50_cli(agent="nope")


def test_the_codex_account_variant_builds_with_its_own_container():
    pytest.importorskip("inspect_swe")
    from mota_bench.task import SANDBOX_COMPOSE_CODEX, mota50_cli

    t = mota50_cli(agent="codex_cli", codex_account=True, agent_model="gpt-6.1-sol", codex_effort="high")
    assert t.sandbox.config == str(SANDBOX_COMPOSE_CODEX) and SANDBOX_COMPOSE_CODEX.exists()
    assert len(t.setup) == 2  # start the game, then install the login
    with pytest.raises(ValueError):
        mota50_cli(agent="claude_code", codex_account=True)
