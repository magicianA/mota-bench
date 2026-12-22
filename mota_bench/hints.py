"""Hints from another model, for a player who is stuck.

Off by default. When a task turns it on, the player gets an `ask_hint` tool, and a player
who stops without having reached the goal is sent a hint along with the request to go on.
The hint giver is a model that reads a walkthrough (see engine/guide.js), the player's
current screen, notes and last commands, and answers with a nudge, not with moves.

Every hint is written to `hints.jsonl` in the session directory and counted in the
score's metadata, so a result always says how much help went into it.

Who gives the hint is `hint_model`:

  claude_account:<model>   Claude Code in a throwaway container of the account image, signed
                           in with the token file of the claude_account mode. The file is
                           mounted read-only; this module never reads it.
  anything else            a model name for Inspect's get_model(), e.g. anthropic/claude-opus-5-5
"""
from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from typing import Any

from mota_bench.engine import REPO

DEFAULT_GUIDE = REPO / "vendor" / "guide" / "51.md"
CLAUDE_IMAGE = "mota-bench-claude:2.1.327"
CLAUDE_DOCKERFILE_DIR = Path(__file__).parent / "sandbox"
HOST_CLAUDE_TOKEN = Path.home() / ".claude" / "mota-bench-token"
HINT_TIMEOUT = 600
HINTS_FILE = "hints.jsonl"

SYSTEM = """\
You coach somebody who is playing a 50-floor Magic Tower puzzle game through a text
interface. The player asks you for help when stuck. You have a walkthrough made from a
recorded game of another player, possibly with notes from walkthroughs published on the
web for other editions of the game, the player's current screen, their notes and their most
recent commands.

Give a hint, not a solution:
- Say what the player is missing or getting wrong: an item or a character they have not
  found, an order of doing things, a resource they are spending too early, a save they
  should go back to.
- Name floors and things. Do not write out sequences of moves or commands.
- If the position cannot be rescued from where the player stands, say so plainly and say
  how far back they have to go.
- The walkthrough is one route, not the only one, and it may not have cleared the tower.
  Numbers from the web notes are from other editions and may be off here.
  The player's game has usually gone differently. Check a claim against the player's own
  screen and numbers before you make it, and say when you are not sure.
- At most 150 words, plain text, in English. Keep the game's own names for monsters and
  items as they are written.
"""


def load_guide(path: str | Path | None) -> str:
    """The walkthrough the hint giver reads: a file, or every 51*.md of a directory.

    The default is vendor/guide/: the walkthrough made from a recorded game (51.md) and,
    when present, notes taken from walkthroughs published on the web (51-web.md).
    """
    p = Path(path).expanduser() if path else DEFAULT_GUIDE.parent
    if not p.is_absolute():
        p = REPO / p
    files = sorted(p.glob("51*.md")) if p.is_dir() else ([p] if p.is_file() else [])
    if not files:
        raise RuntimeError(
            f"hints are on but there is no walkthrough at {p}. Make one from a recorded game: "
            "node engine/guide.js --route runs/<session>/state.json --out vendor/guide/51.md"
        )
    return "\n\n".join(f"<!-- {f.name} -->\n" + f.read_text().strip() for f in files)


def default_model() -> str | None:
    return "claude_account:claude-opus-5-5" if HOST_CLAUDE_TOKEN.is_file() else None


def build_prompt(guide: str, screen: str, notes: str, recent: list[dict[str, Any]], progress: str, question: str) -> str:
    lines = []
    for r in recent:
        lines.append(
            f"{r.get('n')}. {r.get('line')}  ->  {'ok' if r.get('ok') else 'REFUSED'}, "
            f"{r.get('floor')} hp {r.get('hp')} atk {r.get('atk')} def {r.get('def')} gold {r.get('money')}"
        )
    return "\n\n".join([
        "<walkthrough>\n" + guide.strip() + "\n</walkthrough>",
        "<player_progress>\n" + progress + "\n</player_progress>",
        "<player_screen>\n" + screen.strip() + "\n</player_screen>",
        "<player_notes>\n" + (notes.strip() or "(empty)") + "\n</player_notes>",
        "<player_last_commands>\n" + ("\n".join(lines) or "(none)") + "\n</player_last_commands>",
        "<player_question>\n" + (question.strip() or "I am stuck. What am I missing?") + "\n</player_question>",
    ])


async def _run(*args: str, stdin: str | None = None, timeout: float = HINT_TIMEOUT) -> tuple[int, str, str]:
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdin=asyncio.subprocess.PIPE if stdin is not None else None,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(stdin.encode() if stdin is not None else None), timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return 124, "", f"timed out after {timeout:.0f}s"
    return proc.returncode or 0, out.decode("utf-8", "replace"), err.decode("utf-8", "replace")


async def _ask_claude_account(model: str, prompt: str) -> str:
    if not HOST_CLAUDE_TOKEN.is_file():
        raise RuntimeError(f"hint_model=claude_account needs the token file {HOST_CLAUDE_TOKEN} (see RUNNING.md)")
    code, _, _ = await _run("docker", "image", "inspect", CLAUDE_IMAGE, timeout=60)
    if code != 0:
        code, _, err = await _run(
            "docker", "build", "-q", "-t", CLAUDE_IMAGE, "-f", str(CLAUDE_DOCKERFILE_DIR / "Dockerfile.claude"),
            str(CLAUDE_DOCKERFILE_DIR), timeout=1200,
        )
        if code != 0:
            raise RuntimeError("could not build the image for the hint giver: " + err.strip()[-300:])
    code, out, err = await _run(
        "docker", "run", "--rm", "-i",
        "-v", f"{HOST_CLAUDE_TOKEN}:/home/player/.claude-oauth-token:ro",
        CLAUDE_IMAGE,
        "claude", "-p", "--model", model, "--tools", "", "--no-session-persistence",
        "--system-prompt", SYSTEM, "--output-format", "text",
        stdin=prompt,
    )
    if code != 0 or not out.strip():
        raise RuntimeError(f"the hint giver failed ({code}): " + (err.strip() or out.strip())[-300:])
    return out.strip()


async def _ask_inspect_model(model: str, prompt: str) -> str:
    from inspect_ai.model import ChatMessageSystem, ChatMessageUser, get_model

    out = await get_model(model).generate([ChatMessageSystem(content=SYSTEM), ChatMessageUser(content=prompt)])
    return out.completion.strip()


async def ask(model: str, prompt: str) -> str:
    if model.startswith("claude_account:"):
        return await _ask_claude_account(model.split(":", 1)[1], prompt)
    return await _ask_inspect_model(model, prompt)


def recent_commands(session: Path, n: int = 30) -> list[dict[str, Any]]:
    f = session / "commands.jsonl"
    if not f.exists():
        return []
    rows = [json.loads(line) for line in f.read_text().splitlines()[-n:] if line.strip()]
    return rows


def record(session: Path, entry: dict[str, Any]) -> int:
    """Append a hint to the session's record and return how many there are now."""
    f = session / HINTS_FILE
    with f.open("a") as fh:
        fh.write(json.dumps(dict(entry, t=int(time.time() * 1000)), ensure_ascii=False) + "\n")
    return sum(1 for line in f.read_text().splitlines() if line.strip())


def count(session: Path) -> int:
    f = session / HINTS_FILE
    return sum(1 for line in f.read_text().splitlines() if line.strip()) if f.exists() else 0
