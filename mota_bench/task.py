"""The 50-floor tower as an Inspect task.

    inspect eval mota_bench/mota50 --model <provider/model> -T time_limit=7200

The model plays through three tools that run in this process. It has no shell and no file
access, so the engine and the tower's data are out of its reach without any sandbox.
When the run ends (the model finishes, or a limit is hit) the scorer replays the recorded
route from scratch in a fresh engine and reports what that replay achieved.
"""

from __future__ import annotations

import json
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

from inspect_ai import Task, task
from inspect_ai.agent import AgentPrompt, AgentSubmit, react
from inspect_ai.dataset import Sample
from inspect_ai.model import (
    CompactionAuto,
    CompactionEdit,
    CompactionNative,
    CompactionStrategy,
    CompactionSummary,
    CompactionTrim,
)
from inspect_ai.scorer import Score, Scorer, Target, mean, scorer
from inspect_ai.solver import Generate, Solver, TaskState, solver
from inspect_ai.tool import Tool, tool
from inspect_ai.util import CheckpointConfig, ResumeReport, TurnInterval, sample_limits, store

# Absolute imports: Inspect can also load this file directly by path.
from mota_bench.engine import REPO, TowerServer, verify_route
from mota_bench.prompts import CONTINUE, render_instructions

FINISH = "finish"
NOTES_LIMIT = 20000
DEFAULT_SEED = 20260101

# Live game servers of this process, by session directory.
_SERVERS: dict[str, TowerServer] = {}

K_DIR = "mota_session_dir"
K_SEED = "mota_seed"
K_STARTED = "mota_started"
K_TARGET = "mota_target_floor"
K_NOTES = "mota_notes"
K_MARK = "mota_mark"
K_MARK_N = "mota_mark_n"
K_PROGRESS = "mota_progress"
K_ARRIVALS = "mota_arrivals"


async def _server() -> TowerServer:
    """The game server of the current sample, started (or restarted) on demand.

    Restarting resumes from the session directory, whose route file is rewritten after
    every command, so a crashed or resumed evaluation picks up the same game.
    """
    key = store().get(K_DIR)
    if not key:
        raise RuntimeError("the game was not set up for this sample")
    srv = _SERVERS.get(key)
    if srv is None or not srv.running:
        srv = TowerServer(Path(key), seed=store().get(K_SEED))
        await srv.start()
        _SERVERS[key] = srv
    return srv


def _tokens_used() -> float | None:
    try:
        return float(sample_limits().token.usage)
    except Exception:
        return None


def _track(info: dict[str, Any]) -> None:
    """Record progress and when each floor was first reached (time and tokens so far)."""
    st = store()
    st.set(K_PROGRESS, {k: info.get(k) for k in ("floor", "max_floor", "route_len", "hp", "atk", "def", "gold", "commands")})
    arrivals: dict[str, Any] = dict(st.get(K_ARRIVALS) or {})
    top = info.get("max_floor") or 0
    if str(top) not in arrivals:
        arrivals[str(top)] = {
            "seconds": round(time.time() - (st.get(K_STARTED) or time.time()), 1),
            "tokens": _tokens_used(),
            "commands": info.get("commands"),
            "route_len": info.get("route_len"),
        }
        st.set(K_ARRIVALS, arrivals)


@tool
def tower() -> Tool:
    async def execute(command: str) -> str:
        """Play the game: look at the tower, act, undo, save and load.

        Args:
            command: One command line, for example "show", "uurr g3,4 l", "pick:1",
                "undo 2", "save before-boss", "load before-boss", "show 3".
        """
        srv = await _server()
        _ok, text, info = await srv.exec(command)
        _track(info)
        target = store().get(K_TARGET) or 50
        over = info.get("over")
        if over and over.get("won"):
            text += "\n\nYou have cleared the tower. You can finish now."
        elif target < 50 and (info.get("max_floor") or 0) >= target:
            text += f"\n\nYou have reached floor {target}, which was the goal. You may finish now."
        return text

    return execute


@tool
def read_notes() -> Tool:
    async def execute() -> str:
        """Read your notes. They survive when your conversation history is shortened."""
        return store().get(K_NOTES) or "(your notes are empty)"

    return execute


@tool
def write_notes() -> Tool:
    async def execute(content: str) -> str:
        """Replace your notes with new content. Keep everything you will need later in them.

        Args:
            content: The complete new text of your notes (it replaces the old text).
        """
        if len(content) > NOTES_LIMIT:
            return f"not saved: notes are limited to {NOTES_LIMIT} characters and this is {len(content)}. Shorten them."
        store().set(K_NOTES, content)
        return f"notes saved ({len(content)} characters)"

    return execute


@solver
def start_game(seed: int, target_floor: int, runs_dir: str) -> Solver:
    async def solve(state: TaskState, generate: Generate) -> TaskState:
        base = Path(runs_dir)
        if not base.is_absolute():
            base = REPO / base
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
        session = base / f"{stamp}_{state.sample_id}_e{state.epoch}_{uuid.uuid4().hex[:8]}"
        st = store()
        st.set(K_DIR, str(session))
        st.set(K_SEED, seed)
        st.set(K_STARTED, time.time())
        st.set(K_TARGET, target_floor)
        srv = await _server()
        _track(await srv.info())
        (session / "meta.json").write_text(json.dumps({
            "sample_id": state.sample_id, "epoch": state.epoch, "model": str(state.model),
            "seed": seed, "target_floor": target_floor, "started_utc": stamp,
        }, indent=2))
        return state

    return solve


async def _on_checkpoint(state: TaskState) -> None:
    """Bookmark the game at the moment the agent is checkpointed."""
    key = state.store.get(K_DIR)
    if not key:
        return
    srv = await _server()
    n = int(state.store.get(K_MARK_N) or 0) + 1
    name = f"__ckpt_{n}"
    await srv.mark(name, keep=4)
    state.store.set(K_MARK_N, n)
    state.store.set(K_MARK, name)


async def _on_resume(state: TaskState, attempt: Literal["initial", "resume", "resume_for_scoring"]) -> ResumeReport | None:
    """Put the game back where it was when the restored checkpoint was taken.

    The agent's messages are restored to the checkpoint, but the game on disk may have
    moved on (commands played after the checkpoint and before the crash). Rewinding to
    the bookmark makes the two agree again, so the model cannot tell it was resumed.
    """
    if attempt != "resume" or not state.store.get(K_DIR):
        return None
    srv = await _server()
    mark = state.store.get(K_MARK)
    if mark:
        res = await srv.rewind(mark)
        if not res.get("ok"):
            return ResumeReport(transparent=False, message=(
                "The run was interrupted and resumed. The game could not be put back exactly where "
                "you left it; call tower('show') and read your notes before continuing."))
    else:
        await srv.exec("restart")
    return ResumeReport(transparent=True)


async def _cleanup(state: TaskState) -> None:
    key = state.store.get(K_DIR)
    srv = _SERVERS.pop(key, None) if key else None
    if srv is not None:
        await srv.close()


@scorer(metrics={
    "max_floor": [mean()], "reached_target": [mean()], "won": [mean()],
    "hp_at_win": [mean()], "hp_ratio": [mean()], "valid": [mean()],
})
def tower_scorer() -> Scorer:
    async def score(state: TaskState, target: Target) -> Score:
        key = state.store.get(K_DIR)
        zero = {"max_floor": 0, "reached_target": 0, "won": 0, "hp_at_win": 0, "hp_ratio": 0.0, "valid": 0}
        if not key or not (Path(key) / "state.json").exists():
            return Score(value=zero, explanation="the game never started")
        srv = _SERVERS.pop(key, None)
        if srv is not None:
            await srv.close()  # the session's last route is on disk; nothing else is trusted
        result = await verify_route(Path(key) / "state.json")
        (Path(key) / "result.json").write_text(json.dumps(result, indent=2, ensure_ascii=False))
        goal = int(state.store.get(K_TARGET) or 50)
        won = bool(result["won"])
        reached = won if goal >= 50 else result["max_floor"] >= goal
        value = {
            "max_floor": result["max_floor"],
            "reached_target": int(reached),
            "won": int(won),
            "hp_at_win": result["hp"] if won else 0,
            "hp_ratio": result["hp_ratio_to_human_record"] or 0.0,
            "valid": int(bool(result["valid"])),
        }
        # When each floor was first reached: stats from the referee, time and tokens from the run.
        clock = state.store.get(K_ARRIVALS) or {}
        timeline = {}
        for floor_id, a in result["arrivals"].items():
            n = floor_id[2:]
            timeline[floor_id] = dict(a, **{k: v for k, v in (clock.get(n) or {}).items() if k in ("seconds", "tokens", "commands")})
        if won:
            headline = f"cleared the tower with {result['hp']} hp ({result['ending']})"
        else:
            headline = f"reached floor {result['max_floor']}"
        return Score(
            value=value,
            answer=headline,
            explanation=headline + f"; route of {result['route_len']} actions, replayed by the referee in {result['replay_ms']} ms"
            + ("" if result["valid"] else f"; the route contains an action the game refuses at index {result['error']['index']}"),
            metadata={"session_dir": key, "referee": result, "timeline": timeline},
        )

    return score


def _budget_lines(time_limit: int | None, token_limit: int | None, cost_limit: float | None, message_limit: int | None) -> list[str]:
    lines = []
    if time_limit:
        lines.append(f"Wall-clock time: {time_limit // 60} minutes.")
    if token_limit:
        lines.append(f"Tokens: {token_limit:,}.")
    if cost_limit:
        lines.append(f"Spend: ${cost_limit:g}.")
    if message_limit:
        lines.append(f"Messages: {message_limit}.")
    return lines


def _compaction(kind: str) -> CompactionStrategy | None:
    table = {
        "auto": CompactionAuto, "summary": CompactionSummary, "trim": CompactionTrim,
        "edit": CompactionEdit, "native": CompactionNative,
    }
    if kind == "none":
        return None
    if kind not in table:
        raise ValueError(f"compaction must be one of {sorted(table)} or 'none'")
    return table[kind]()


@task
def mota50(
    target_floor: int = 50,
    time_limit: int | None = None,
    token_limit: int | None = None,
    cost_limit: float | None = None,
    message_limit: int | None = None,
    compaction: str = "auto",
    checkpoint_turns: int = 20,
    seed: int = DEFAULT_SEED,
    runs_dir: str = "runs",
) -> Task:
    """The official 50-floor tower, pure edition, played from the very beginning.

    Args:
        target_floor: 50 means clear the tower. A lower number makes a pilot: the goal is
            to reach that floor (11 = get past the first ten floors).
        time_limit: Wall-clock seconds for the whole run.
        token_limit: Total tokens for the whole run.
        cost_limit: Dollars for the whole run (needs a model cost table, see Inspect's docs).
        message_limit: Maximum number of messages.
        compaction: How the conversation is shortened when it nears the context window:
            auto, summary, trim, edit, native or none.
        checkpoint_turns: Checkpoint the run every this many turns so that a crash can be
            resumed with `inspect eval-retry`. 0 turns checkpointing off.
        seed: Seed of the game's random generator. The official tower barely uses it.
        runs_dir: Where session directories (route, command log, referee result) are kept.
    """
    instructions = render_instructions(target_floor, FINISH, _budget_lines(time_limit, token_limit, cost_limit, message_limit))

    agent = react(
        name="tower_player",
        prompt=AgentPrompt(instructions=instructions, assistant_prompt=None, handoff_prompt=None, submit_prompt=None),
        tools=[tower(), read_notes(), write_notes()],
        submit=AgentSubmit(
            name=FINISH,
            description="End the run. Call this only when you have cleared the tower or cannot get any further.",
        ),
        on_continue=CONTINUE.format(finish=FINISH),
        compaction=_compaction(compaction),
    )

    return Task(
        dataset=[Sample(id="tower50", input="Begin. Start by calling tower with the command \"show\".")],
        setup=start_game(seed, target_floor, runs_dir),
        solver=agent,
        cleanup=_cleanup,
        scorer=tower_scorer(),
        checkpoint=CheckpointConfig(trigger=TurnInterval(every=checkpoint_turns)) if checkpoint_turns > 0 else None,
        on_checkpoint=_on_checkpoint if checkpoint_turns > 0 else None,
        on_resume=_on_resume if checkpoint_turns > 0 else None,
        time_limit=time_limit,
        token_limit=token_limit,
        cost_limit=cost_limit,
        message_limit=message_limit,
        score_on_error=True,
        metadata={"tower": "h5mota 51 (50层魔塔 Ver 3.0)", "condition": "pure edition, normal ending", "target_floor": target_floor},
        version=1,
    )


CLI_AGENTS = ("claude_code", "codex_cli", "gemini_cli", "opencode")
SANDBOX_COMPOSE = Path(__file__).resolve().parent / "sandbox" / "compose.yaml"
# Built-in tools of Claude Code that would let it compute outside the model or reach the web.
CLAUDE_CODE_NO_SHELL = ["Bash", "Write", "Edit", "NotebookEdit", "WebSearch", "WebFetch"]


@task
def mota50_cli(
    agent: str = "claude_code",
    target_floor: int = 50,
    time_limit: int | None = None,
    token_limit: int | None = None,
    cost_limit: float | None = None,
    allow_shell: bool = False,
    seed: int = DEFAULT_SEED,
    runs_dir: str = "runs",
) -> Task:
    """The same game played by a command-line coding agent inside a container.

    NOT YET RUN END TO END: it needs Docker, which the machine this was written on does
    not have. The task object builds and its pieces are the ones `mota50` uses; treat the
    first real run as a test.

    The agent runs in an empty, network-less container. The game stays in this process and
    reaches the agent as MCP tools that Inspect bridges into the container, so the engine
    and the tower's data are never on the agent's filesystem.

    Args:
        agent: One of claude_code, codex_cli, gemini_cli, opencode (from inspect_swe).
        target_floor: 50 means clear the tower; lower numbers make a pilot.
        time_limit: Wall-clock seconds for the whole run.
        token_limit: Total tokens for the whole run.
        cost_limit: Dollars for the whole run.
        allow_shell: Leave the agent its shell and file tools. Off by default so that the
            arithmetic and the planning are the model's own. Only Claude Code can have them
            switched off; the other agents always keep theirs.
        seed: Seed of the game's random generator.
        runs_dir: Where session directories are kept.
    """
    try:
        import inspect_swe
        from inspect_ai.agent import BridgedToolsSpec
    except ImportError as ex:  # pragma: no cover
        raise RuntimeError("mota50_cli needs the inspect_swe package: pip install inspect_swe") from ex
    if agent not in CLI_AGENTS:
        raise ValueError(f"agent must be one of {CLI_AGENTS}")

    instructions = render_instructions(target_floor, None, _budget_lines(time_limit, token_limit, cost_limit, None))
    instructions += (
        "\nThe `tower`, `read_notes` and `write_notes` tools come from the MCP server named `tower`."
    )
    # Codex calls MCP tools from code it writes for some models; that needs the looser bridge mode.
    tools = BridgedToolsSpec(
        name="tower", tools=[tower(), read_notes(), write_notes()], require_proposal=agent != "codex_cli"
    )
    if agent == "claude_code":
        solver = inspect_swe.claude_code(
            system_prompt=instructions, bridged_tools=[tools],
            disallowed_tools=None if allow_shell else CLAUDE_CODE_NO_SHELL,
        )
    elif agent == "codex_cli":
        solver = inspect_swe.codex_cli(
            system_prompt=instructions, bridged_tools=[tools], web_search="disabled", network_access=False
        )
    elif agent == "gemini_cli":
        solver = inspect_swe.gemini_cli(system_prompt=instructions, bridged_tools=[tools])
    else:
        solver = inspect_swe.opencode(system_prompt=instructions, bridged_tools=[tools])

    return Task(
        dataset=[Sample(id="tower50", input="Begin. Start by calling the tower tool with the command \"show\".")],
        setup=start_game(seed, target_floor, runs_dir),
        solver=solver,
        cleanup=_cleanup,
        scorer=tower_scorer(),
        sandbox=("docker", str(SANDBOX_COMPOSE)),
        time_limit=time_limit,
        token_limit=token_limit,
        cost_limit=cost_limit,
        score_on_error=True,
        metadata={
            "tower": "h5mota 51 (50层魔塔 Ver 3.0)", "condition": "pure edition, normal ending",
            "target_floor": target_floor, "agent": agent, "allow_shell": allow_shell,
        },
        version=1,
    )
