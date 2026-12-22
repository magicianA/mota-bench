"""The 50-floor tower as an Inspect task.

    inspect eval mota_bench/mota50 --model <provider/model> -T time_limit=7200

The model plays through three tools that run in this process. It has no shell and no file
access, so the engine and the tower's data are out of its reach without any sandbox.
When the run ends (the model finishes, or a limit is hit) the scorer replays the recorded
route from scratch in a fresh engine and reports what that replay achieved.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import shutil
import tempfile
import time
import uuid
from collections.abc import Mapping
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

from inspect_ai import Task, task
from inspect_ai.agent import AgentPrompt, AgentSubmit, react
from inspect_ai.dataset import Sample
from inspect_ai.model import (
    ChatMessageAssistant,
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
from mota_bench import hints as hintlib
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
NOTES_FILE = "notes.txt"
REASONS_FILE = "reasons.jsonl"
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


async def _play(command: str, why: str | None = None) -> str:
    srv = await _server()
    if why is not None:
        # Written before the command runs, under the number the command is about to get, so
        # that whoever follows the command log never sees a command without its reason.
        key = store().get(K_DIR)
        if key:
            n = int((await srv.info()).get("commands") or 0) + 1
            with (Path(key) / REASONS_FILE).open("a") as fh:
                fh.write(json.dumps({"n": n, "t": int(time.time() * 1000), "line": command, "why": why}, ensure_ascii=False) + "\n")
    _ok, text, info = await srv.exec(command)
    _track(info)
    target = store().get(K_TARGET) or 50
    over = info.get("over")
    if over and over.get("won"):
        text += "\n\nYou have cleared the tower. You can finish now."
    elif target < 50 and (info.get("max_floor") or 0) >= target:
        text += f"\n\nYou have reached floor {target}, which was the goal. You may finish now."
    return text


@tool
def tower() -> Tool:
    async def execute(command: str) -> str:
        """Play the game: look at the tower, act, undo, save and load.

        Args:
            command: One command line, for example "show", "uurr g3,4 l", "pick:1",
                "undo 2", "save before-boss", "load before-boss", "show 3".
        """
        return await _play(command)

    return execute


@tool(name="tower")
def tower_explained() -> Tool:
    async def execute(command: str, why: str) -> str:
        """Play the game: look at the tower, act, undo, save and load.

        Args:
            command: One command line, for example "show", "uurr g3,4 l", "pick:1",
                "undo 2", "save before-boss", "load before-boss", "show 3".
            why: Why this command, now: what you expect it to achieve and what you chose it
                over. One to three sentences. Required for every command, lookups included.
        """
        if not str(why or "").strip():
            return "not run: say in `why` why you are giving this command"
        return await _play(command, str(why).strip())

    return execute


async def _give_hint(model: str, guide: str, limit: int, question: str, asked_by: str) -> str:
    """Ask the hint giver about the game as it stands and record the answer."""
    key = store().get(K_DIR)
    if not key:
        return "no hint: the game has not started"
    session = Path(key)
    used = hintlib.count(session)
    if limit and used >= limit:
        return f"no hint: all {limit} hints of this run have been used"
    srv = await _server()
    info = await srv.info()
    screen = await srv.peek()
    progress = (
        f"highest floor reached: {info.get('max_floor')}; now on {info.get('floor')}; "
        f"commands so far: {info.get('commands')}; hints so far: {used}"
    )
    prompt = hintlib.build_prompt(guide, screen, store().get(K_NOTES) or "", hintlib.recent_commands(session), progress, question)
    try:
        answer = await hintlib.ask(model, prompt)
    except Exception as ex:  # a hint is a convenience: never let it end the game
        return f"no hint available right now ({str(ex)[:200]})"
    n = hintlib.record(session, {
        "asked_by": asked_by, "command": info.get("commands"), "floor": info.get("floor"),
        "max_floor": info.get("max_floor"), "question": question, "hint": answer, "model": model,
    })
    left = f" ({limit - n} left)" if limit else ""
    return f"Hint {n}{left}: {answer}"


def ask_hint(model: str, guide: str, limit: int) -> Tool:
    @tool(name="ask_hint")
    def make() -> Tool:
        async def execute(question: str) -> str:
            """Ask an experienced player for a hint. Use it when you are stuck.

            Args:
                question: What you are stuck on, in a sentence or two: what you want to do
                    and what stops you.
            """
            return await _give_hint(model, guide, limit, question, "player")

        return execute

    return make()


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
        # Also on disk, so that a continued game still has them.
        key = store().get(K_DIR)
        if key:
            (Path(key) / NOTES_FILE).write_text(content)
        return f"notes saved ({len(content)} characters)"

    return execute


@solver
def start_game(seed: int, target_floor: int, runs_dir: str, continue_from: str | None = None) -> Solver:
    async def solve(state: TaskState, generate: Generate) -> TaskState:
        base = Path(runs_dir)
        if not base.is_absolute():
            base = REPO / base
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
        if continue_from:
            return await _continue_game(state, _session_path(continue_from, base), stamp, target_floor)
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


def _session_path(name: str, base: Path) -> Path:
    path = Path(name).expanduser()
    if not path.is_absolute():
        path = (REPO / path) if (REPO / path).exists() else (base / path)
    return path


async def _continue_game(state: TaskState, session: Path, stamp: str, target_floor: int) -> TaskState:
    """Pick up an earlier session where it stopped.

    The game server resumes from the session directory by itself: the recording, the saves
    and the furthest point reached are all there. The earlier result is set aside, because
    the session is in progress again.
    """
    saved = session / "state.json"
    if not saved.exists():
        raise RuntimeError(f"cannot continue {session}: it has no state.json")
    old = json.loads(saved.read_text())
    st = store()
    st.set(K_DIR, str(session))
    st.set(K_SEED, old.get("seed"))
    st.set(K_STARTED, time.time())
    st.set(K_TARGET, target_floor)
    notes = session / NOTES_FILE
    if notes.exists():
        st.set(K_NOTES, notes.read_text())
    result = session / "result.json"
    if result.exists():
        result.replace(session / f"result.before-{stamp}.json")
    meta_file = session / "meta.json"
    meta = json.loads(meta_file.read_text()) if meta_file.exists() else {}
    meta["target_floor"] = target_floor
    meta["continued_utc"] = list(meta.get("continued_utc") or []) + [stamp]
    meta_file.write_text(json.dumps(meta, indent=2))
    srv = await _server()
    _track(await srv.info())
    return state


@solver
def continue_codex_session(continue_from: str, runs_dir: str) -> Solver:
    """Give Codex in the new container its own record of the earlier session, and make it resume.

    Codex keeps a conversation as a file. With that file back in place, `codex exec resume`
    carries on the same conversation, with whatever Codex remembered and summarised. The
    Codex integration resumes when the conversation already has an assistant turn, so one
    is recorded here to stand for everything that came before.
    """

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        from inspect_ai.util import sandbox

        base = Path(runs_dir)
        session = _session_path(continue_from, base if base.is_absolute() else REPO / base)
        saved = session / "codex_sessions"
        if not saved.is_dir() or not any(saved.rglob("rollout-*.jsonl")):
            raise RuntimeError(f"cannot continue {session}: it has no Codex session record (codex_sessions/)")
        container = (await sandbox().connection()).container
        if not container:
            raise RuntimeError("the sandbox did not report a container name; continuing needs the docker sandbox")
        target = f"{CODEX_HOME}/sessions"
        steps = [
            ("exec", container, "mkdir", "-p", target),
            ("cp", "-q", f"{saved}/.", f"{container}:{target}"),
            ("exec", "-u", "root", container, "chown", "-R", "player:player", CODEX_HOME),
        ]
        for step in steps:
            code, out = await _docker(*step)
            if code != 0:
                raise RuntimeError(f"could not restore the Codex session in the container ({step[0]}): {out.strip()[:300]}")
        last = state.messages.pop() if state.messages else None
        state.messages.append(ChatMessageAssistant(content="(The earlier part of this session is in Codex's own record.)"))
        if last is not None:
            state.messages.append(last)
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
        result["hints_used"] = hintlib.count(Path(key))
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
            metadata={"session_dir": key, "referee": result, "timeline": timeline, "hints": hintlib.count(Path(key))},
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
SANDBOX_DIR = Path(__file__).resolve().parent / "sandbox"
SANDBOX_COMPOSE = SANDBOX_DIR / "compose.yaml"
SANDBOX_COMPOSE_CODEX = SANDBOX_DIR / "compose.codex.yaml"
SANDBOX_COMPOSE_CLAUDE = SANDBOX_DIR / "compose.claude.yaml"
# Built-in tools of Claude Code that would let it compute outside the model or reach the web.
CLAUDE_CODE_NO_SHELL = ["Bash", "Write", "Edit", "NotebookEdit", "WebSearch", "WebFetch"]
# With an account token in the container, the tools that read files go too.
CLAUDE_CODE_NO_FILES = ["Read", "Glob", "Grep", "Task", "Agent"]
CODEX_HOME = "/home/player/.codex"
CLAUDE_HOME = "/home/player/.claude"
CLAUDE_TOKEN_IN_SANDBOX = "/home/player/.claude-oauth-token"
# A long-lived token made with `claude setup-token`, kept apart from the everyday login.
HOST_CLAUDE_TOKEN = Path.home() / ".claude" / "mota-bench-token"
HOST_CODEX_AUTH = Path.home() / ".codex" / "auth.json"

EXPLAIN_RULE = (
    "\n## Say why\n"
    "Every call of `tower` takes a second argument, `why`. Put there, in one to three sentences,\n"
    "why you are giving this command now: what you expect it to achieve, and what you weighed\n"
    "it against when there was a choice (another route, another order, keeping a key or a\n"
    "potion for later). For a lookup, say what you want to find out. People follow the game by\n"
    "reading these, so write what actually decided it, not a description of the command.\n"
)
HINTS_RULE = (
    "\n## Hints\n"
    "A fourth tool, `ask_hint`, puts a question to an experienced player who knows this tower.\n"
    "Use it when you are stuck: when you have tried what you can think of and made no progress,\n"
    "or before you conclude that the game cannot be won from where you are. Say what you are\n"
    "trying to do and what stops you. A hint tells you what you are missing, not which keys to\n"
    "press. Every hint is recorded with your result.\n"
)
NO_SHELL_RULE = (
    "\n## Tools you may use\n"
    "Play only through the `tower`, `read_notes` and `write_notes` tools. Do not run shell\n"
    "commands, write files or scripts, or use the network. The reasoning and the arithmetic\n"
    "must be your own.\n"
)
CONTINUED = (
    "The run was interrupted and has been started again. The game is exactly where you left it, "
    "and your saves and notes are intact. The time budget counts from now. Call the tower tool "
    "with \"show\" to see where you are, then keep playing."
)
KEEP_GOING = (
    "You have not reached the goal yet and the run is not over. Keep playing with the tower "
    "tool. Read your notes first if you have lost track."
)

# Containers that were given this machine's Codex login, by session directory.
_CODEX_LOGINS: dict[str, dict[str, str]] = {}
CLAUDE_RESUME_IN_SANDBOX = "/home/player/.claude-resume-session"
_CLAUDE_LOGINS: dict[str, str] = {}


async def _docker(*args: str) -> tuple[int, str]:
    """Run the docker CLI directly, outside Inspect's transcript, so that nothing about the
    login file can end up in an evaluation log."""
    proc = await asyncio.create_subprocess_exec(
        "docker", *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT
    )
    out, _ = await proc.communicate()
    return proc.returncode or 0, out.decode("utf-8", "replace")


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


@solver
def use_local_codex_login() -> Solver:
    """Give the Codex CLI in the container the login this machine's Codex already has.

    The file `~/.codex/auth.json` is copied into the container with `docker cp`. Its
    contents are never read into this process, the transcript or a log.
    """

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        from inspect_ai.util import sandbox

        if not HOST_CODEX_AUTH.exists():
            raise RuntimeError(f"no Codex login found at {HOST_CODEX_AUTH}; sign in to Codex on this machine first")
        container = (await sandbox().connection()).container
        if not container:
            raise RuntimeError("the sandbox did not report a container name; codex_account needs the docker sandbox")
        target = f"{CODEX_HOME}/auth.json"
        steps = [
            ("exec", container, "mkdir", "-p", CODEX_HOME),
            ("cp", "-q", str(HOST_CODEX_AUTH), f"{container}:{target}"),
            ("exec", "-u", "root", container, "chown", "player:player", target),
            ("exec", "-u", "root", container, "chmod", "600", target),
        ]
        for step in steps:
            code, out = await _docker(*step)
            if code != 0:
                raise RuntimeError(f"could not install the Codex login in the container ({step[0]}): {out.strip()[:300]}")
        _CODEX_LOGINS[store().get(K_DIR)] = {"container": container, "sha": _sha256(HOST_CODEX_AUTH)}
        return state

    return solve


@solver
def use_local_claude_token() -> Solver:
    """Give Claude Code in the container the token in `~/.claude/mota-bench-token`.

    The file is copied with `docker cp`. Its contents are never read into this process,
    the transcript or a log.
    """

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        from inspect_ai.util import sandbox

        if not HOST_CLAUDE_TOKEN.exists():
            raise RuntimeError(
                f"no token at {HOST_CLAUDE_TOKEN}; make one with `claude setup-token` and save it there"
            )
        container = (await sandbox().connection()).container
        if not container:
            raise RuntimeError("the sandbox did not report a container name; claude_account needs the docker sandbox")
        steps = [
            ("cp", "-q", str(HOST_CLAUDE_TOKEN), f"{container}:{CLAUDE_TOKEN_IN_SANDBOX}"),
            ("exec", "-u", "root", container, "chown", "player:player", CLAUDE_TOKEN_IN_SANDBOX),
            ("exec", "-u", "root", container, "chmod", "600", CLAUDE_TOKEN_IN_SANDBOX),
        ]
        for step in steps:
            code, out = await _docker(*step)
            if code != 0:
                raise RuntimeError(f"could not install the Claude token in the container ({step[0]}): {out.strip()[:300]}")
        _CLAUDE_LOGINS[store().get(K_DIR)] = container
        return state

    return solve


@solver
def continue_claude_session(continue_from: str, runs_dir: str) -> Solver:
    """Give Claude Code in the new container its record of the earlier session, and make it resume.

    Claude Code keeps a conversation as a file named after its session id. inspect_swe
    always starts a session under an id of its own, so the id to resume is left in a file
    that the `claude` wrapper of the account image reads (see sandbox/claude-account.sh).
    """

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        from inspect_ai.util import sandbox

        base = Path(runs_dir)
        session = _session_path(continue_from, base if base.is_absolute() else REPO / base)
        saved = session / "claude_sessions"
        # Sub-agents are switched off, so every file here is a main conversation.
        records = sorted(saved.glob("*/*.jsonl"), key=lambda p: p.stat().st_mtime) if saved.is_dir() else []
        if not records:
            raise RuntimeError(f"cannot continue {session}: it has no Claude Code session record (claude_sessions/)")
        container = (await sandbox().connection()).container
        if not container:
            raise RuntimeError("the sandbox did not report a container name; continuing needs the docker sandbox")
        target = f"{CLAUDE_HOME}/projects"
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp) / "resume"
            marker.write_text(records[-1].stem + "\n")
            steps = [
                ("exec", container, "mkdir", "-p", target),
                ("cp", "-q", f"{saved}/.", f"{container}:{target}"),
                ("cp", "-q", str(marker), f"{container}:{CLAUDE_RESUME_IN_SANDBOX}"),
                ("exec", "-u", "root", container, "chown", "-R", "player:player", CLAUDE_HOME, CLAUDE_RESUME_IN_SANDBOX),
            ]
            for step in steps:
                code, out = await _docker(*step)
                if code != 0:
                    raise RuntimeError(f"could not restore the Claude Code session in the container ({step[0]}): {out.strip()[:300]}")
        return state

    return solve


async def _cleanup_claude(state: TaskState) -> None:
    key = state.store.get(K_DIR)
    container = _CLAUDE_LOGINS.pop(key, None) if key else None
    if container is not None:
        await _docker("exec", container, "rm", "-f", CLAUDE_TOKEN_IN_SANDBOX)
        # Claude Code's own record of the session: every model turn and tool call.
        dest = Path(key) / "claude_sessions"
        dest.mkdir(exist_ok=True)
        await _docker("cp", "-q", f"{container}:{CLAUDE_HOME}/projects/.", str(dest))
    await _cleanup(state)


async def _cleanup_codex(state: TaskState) -> None:
    key = state.store.get(K_DIR)
    info = _CODEX_LOGINS.pop(key, None) if key else None
    if info is not None:
        container, target = info["container"], f"{CODEX_HOME}/auth.json"
        session = Path(key)
        # Codex's own record of the session: every model turn, tool call and token count.
        dest = session / "codex_sessions"
        dest.mkdir(exist_ok=True)
        code, _ = await _docker("cp", "-q", f"{container}:{CODEX_HOME}/sessions/.", str(dest))
        if code == 0:
            (session / "codex_usage.json").write_text(json.dumps(_codex_usage(dest), indent=2))
        # If Codex refreshed its tokens in the container, the copy on this machine is now
        # stale and the desktop app would be signed out. Bring the refreshed file back.
        code, out = await _docker("exec", container, "sha256sum", target)
        now = out.split()[0] if code == 0 and out.split() else None
        if now and now != info["sha"] and HOST_CODEX_AUTH.exists() and _sha256(HOST_CODEX_AUTH) == info["sha"]:
            backup = HOST_CODEX_AUTH.with_name("auth.json.before-mota-bench")
            shutil.copy2(HOST_CODEX_AUTH, backup)
            backup.chmod(0o600)
            await _docker("cp", "-q", f"{container}:{target}", str(HOST_CODEX_AUTH))
            HOST_CODEX_AUTH.chmod(0o600)
            (session / "codex_login_refreshed.txt").write_text(
                "Codex refreshed its login inside the container. The refreshed file was copied back to "
                f"{HOST_CODEX_AUTH}; the previous one is at {backup}.\n"
            )
        await _docker("exec", container, "rm", "-f", target)
    await _cleanup(state)


def _codex_usage(sessions_dir: Path) -> dict[str, Any]:
    """Total token usage per Codex session file, read from its last token_count event."""
    out: dict[str, Any] = {"sessions": [], "total_tokens": 0}
    for f in sorted(sessions_dir.rglob("*.jsonl")):
        last = None
        shell_calls = 0
        try:
            for line in f.read_text(errors="replace").splitlines():
                if '"token_count"' in line:
                    try:
                        info = (json.loads(line).get("payload") or {}).get("info") or {}
                        last = info.get("total_token_usage") or last
                    except json.JSONDecodeError:
                        pass
                if '"function_call"' in line and ('"shell' in line or '"exec_command"' in line or '"local_shell' in line):
                    shell_calls += 1
        except OSError:
            continue
        out["sessions"].append({"file": f.name, "usage": last, "shell_calls": shell_calls})
        if last and isinstance(last.get("total_tokens"), int):
            out["total_tokens"] += last["total_tokens"]
    return out


def _reached_goal(value: Any) -> float:
    return 1.0 if isinstance(value, Mapping) and value.get("reached_target") else 0.0


@task
def mota50_cli(
    agent: str = "claude_code",
    target_floor: int = 50,
    time_limit: int | None = None,
    token_limit: int | None = None,
    cost_limit: float | None = None,
    allow_shell: bool = False,
    agent_model: str | None = None,
    agent_version: str = "auto",
    max_sessions: int = 30,
    codex_account: bool = False,
    codex_effort: str | None = None,
    claude_account: bool = False,
    seed: int = DEFAULT_SEED,
    runs_dir: str = "runs",
    continue_from: str | None = None,
    continue_message: str | None = None,
    explain: bool = False,
    hints: bool = False,
    hint_model: str | None = None,
    hint_guide: str | None = None,
    hint_limit: int = 0,
) -> Task:
    """The same game played by a command-line coding agent inside a container.

    The game stays in this process and reaches the agent as MCP tools that Inspect bridges
    into the container, so the engine and the tower's data are never on the agent's
    filesystem.

    Args:
        agent: One of claude_code, codex_cli, gemini_cli, opencode (from inspect_swe).
        target_floor: 50 means clear the tower; lower numbers make a pilot.
        time_limit: Wall-clock seconds for the whole run.
        token_limit: Total tokens for the whole run (only counts model calls that go
            through Inspect, so it does nothing with codex_account).
        cost_limit: Dollars for the whole run (same caveat).
        allow_shell: Leave the agent its shell and file tools. Off by default so that the
            arithmetic and the planning are the model's own. Claude Code has them switched
            off; the other agents cannot, so they are told not to use them instead.
        agent_model: The model id the agent itself is told it runs. Needed when the served
            model has a name the agent does not know (a mock), and with codex_account,
            where it is the model Codex asks its backend for.
        agent_version: Version of the agent binary: auto, sandbox (use the one already in
            the container image), latest, or a version number.
        max_sessions: A command-line agent stops when it thinks it is done. Until the goal
            is reached it is told to carry on, at most this many times.
        codex_account: Codex only. Sign in with the Codex login of this machine
            (~/.codex/auth.json, a ChatGPT account) instead of an API model. Model calls
            then go from the container straight to Codex's backend and bypass Inspect, so
            run with `--model none/none`; the container gets network access for this.
        codex_effort: Codex only. Reasoning effort, e.g. low, medium, high.
        claude_account: Claude Code only. Sign in with the long-lived token in
            ~/.claude/mota-bench-token (made with `claude setup-token`) instead of an API
            model. As with codex_account, model calls bypass Inspect: run with
            `--model none/none` and name the model in agent_model.
        seed: Seed of the game's random generator.
        runs_dir: Where session directories are kept.
        continue_from: A session directory of an earlier run that stopped (a path, or a name
            under runs_dir). The game goes on from where it was, and with codex_account so
            does the agent's own conversation. Limits count from now.
        explain: Make the player say why with every command: the `tower` tool then takes a
            second, required argument `why`. The reasons are kept in reasons.jsonl in the
            session directory and shown next to the commands in the viewer.
        hints: Give the player an `ask_hint` tool, and send a hint along when the player stops
            without having reached the goal. Hints come from another model that reads a
            walkthrough (see mota_bench/hints.py). They are counted in the result.
        hint_model: Who gives the hints: `claude_account:<model>` (Claude Code signed in with
            the token file of claude_account), or a model name for Inspect. Default: the
            former with claude-opus-5-5 when the token file exists.
        hint_guide: The walkthrough: a file, or a directory whose 51*.md files are all read.
            Default vendor/guide/ (engine/guide.js makes 51.md from a recorded game).
        hint_limit: The most hints a run may get. 0 is no limit.
        continue_message: Text added to the message a continued game starts with, or the path
            of a file that holds it.
    """
    if continue_message:
        # `-T` reads its value as YAML and splits on commas, so a sentence is safer in a file.
        as_file = Path(str(continue_message)).expanduser()
        continue_message = as_file.read_text().strip() if as_file.is_file() else str(continue_message)
    if continue_from and not (codex_account or claude_account):
        raise ValueError("continue_from needs codex_account=true or claude_account=true: only their conversations can be carried over")
    try:
        import inspect_swe
        from inspect_ai.agent import AgentAttempts, BridgedToolsSpec
    except ImportError as ex:  # pragma: no cover
        raise RuntimeError("mota50_cli needs the inspect_swe package: pip install -e '.[cli]'") from ex
    if agent not in CLI_AGENTS:
        raise ValueError(f"agent must be one of {CLI_AGENTS}")
    if codex_account and agent != "codex_cli":
        raise ValueError("codex_account only applies to agent=codex_cli")
    if claude_account and agent != "claude_code":
        raise ValueError("claude_account only applies to agent=claude_code")
    account = codex_account or claude_account

    instructions = render_instructions(target_floor, None, _budget_lines(time_limit, token_limit, cost_limit, None))
    instructions += "\nThe `tower`, `read_notes` and `write_notes` tools come from the MCP server named `tower`.\n"
    if not allow_shell:
        instructions += NO_SHELL_RULE
    keep_going: Any = KEEP_GOING
    play_tools = [tower_explained() if explain else tower(), read_notes(), write_notes()]
    if explain:
        instructions += EXPLAIN_RULE
    if hints:
        hint_model = hint_model or hintlib.default_model()
        if not hint_model:
            raise ValueError("hints=true needs hint_model (no Claude token file was found to default to)")
        guide = hintlib.load_guide(hint_guide)
        play_tools.append(ask_hint(hint_model, guide, hint_limit))
        instructions += HINTS_RULE

        async def keep_going(state: Any, scores: Any) -> str:
            said = getattr(getattr(state, "output", None), "completion", "") or ""
            question = "I stopped playing without having reached the goal." + (f" What I said: {said[:1500]}" if said else "")
            return KEEP_GOING + "\n\n" + await _give_hint(hint_model, guide, hint_limit, question, "harness")

    attempts = AgentAttempts(attempts=max(1, max_sessions), incorrect_message=keep_going, score_value=_reached_goal)
    # Codex calls MCP tools from code it writes for some models, and with an account login
    # its model calls do not pass through Inspect at all. Both need the looser bridge mode,
    # in which a tool call does not have to match a model turn Inspect has seen.
    tools = BridgedToolsSpec(
        name="tower", tools=play_tools, require_proposal=agent != "codex_cli" and not account
    )
    setup: list[Solver] = [start_game(seed, target_floor, runs_dir, continue_from)]
    cleanup = _cleanup
    compose = SANDBOX_COMPOSE
    if agent == "claude_code":
        disallowed = None if allow_shell else list(CLAUDE_CODE_NO_SHELL)
        if claude_account:
            if allow_shell:
                raise ValueError("claude_account cannot be combined with allow_shell: the token is a file in the container")
            disallowed = CLAUDE_CODE_NO_SHELL + CLAUDE_CODE_NO_FILES
            setup.append(use_local_claude_token())
            if continue_from:
                setup.append(continue_claude_session(continue_from, runs_dir))
            cleanup = _cleanup_claude
            compose = SANDBOX_COMPOSE_CLAUDE
        solver = inspect_swe.claude_code(
            system_prompt=instructions, bridged_tools=[tools], attempts=attempts,
            version="sandbox" if claude_account else agent_version,
            disallowed_tools=disallowed, model_config=agent_model,
        )
    elif agent == "codex_cli":
        overrides: dict[str, str] = {}
        if codex_effort:
            overrides["model_reasoning_effort"] = codex_effort
        if codex_account:
            # inspect_swe points Codex at Inspect's model bridge. Selecting Codex's built-in
            # provider instead makes it use its own login and its own backend.
            overrides["model_provider"] = "openai"
            setup.append(use_local_codex_login())
            if continue_from:
                setup.append(continue_codex_session(continue_from, runs_dir))
            cleanup = _cleanup_codex
            compose = SANDBOX_COMPOSE_CODEX
        solver = inspect_swe.codex_cli(
            system_prompt=instructions, bridged_tools=[tools], attempts=attempts,
            web_search="disabled", network_access=False, model_config=agent_model,
            version="sandbox" if codex_account else agent_version,
            home_dir=CODEX_HOME if codex_account else None,
            config_overrides=overrides or None,
        )
    elif agent == "gemini_cli":
        solver = inspect_swe.gemini_cli(system_prompt=instructions, bridged_tools=[tools], attempts=attempts, version=agent_version)
    else:
        solver = inspect_swe.opencode(system_prompt=instructions, bridged_tools=[tools], attempts=attempts, version=agent_version)

    return Task(
        dataset=[Sample(id="tower50", input=(CONTINUED + (" " + continue_message if continue_message else "")) if continue_from else "Begin. Start by calling the tower tool with the command \"show\".")],
        setup=setup,
        solver=solver,
        cleanup=cleanup,
        scorer=tower_scorer(),
        sandbox=("docker", str(compose)),
        time_limit=time_limit,
        token_limit=token_limit,
        cost_limit=cost_limit,
        score_on_error=True,
        metadata={
            "tower": "h5mota 51 (50层魔塔 Ver 3.0)", "condition": "pure edition, normal ending",
            "target_floor": target_floor, "agent": agent, "allow_shell": allow_shell,
            "codex_account": codex_account, "claude_account": claude_account,
            "explain": explain, "hints": hints, "hint_model": hint_model if hints else None,
        },
        version=1,
    )
