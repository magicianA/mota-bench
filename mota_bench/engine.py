"""Python side of the game server: start it, talk to it, run the referee.

The game itself runs in Node (engine/towerd.js). This module only moves JSON lines
back and forth; it never interprets game state.
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parent.parent
ENGINE_DIR = REPO / "engine"
DEFAULT_TOWER = REPO / "vendor" / "51"
# One response can carry a full floor view; raise asyncio's 64 KiB line limit.
_LINE_LIMIT = 32 * 1024 * 1024


class EngineFault(RuntimeError):
    """The engine itself failed. This is never the player's fault."""


def node_binary() -> str:
    node = os.environ.get("MOTA_NODE") or shutil.which("node")
    if not node:
        raise EngineFault("node was not found on PATH (set MOTA_NODE to its location)")
    return node


def check_install(tower: Path = DEFAULT_TOWER) -> None:
    if not (tower / "index.html").exists():
        raise EngineFault(
            f"the official tower is not unpacked at {tower}. Run: python3 scripts/fetch_tower.py"
        )
    if not (ENGINE_DIR / "node_modules" / "jsdom").exists():
        raise EngineFault(f"engine dependencies are missing. Run: (cd {ENGINE_DIR} && npm install)")


class TowerServer:
    """One game session in one Node process."""

    def __init__(self, state_dir: Path, seed: int | None = None, tower: Path = DEFAULT_TOWER):
        self.state_dir = Path(state_dir)
        self.seed = seed
        self.tower = Path(tower)
        self._proc: asyncio.subprocess.Process | None = None
        self._lock = asyncio.Lock()
        self._next_id = 0
        self.ready: dict[str, Any] = {}

    async def start(self) -> dict[str, Any]:
        check_install(self.tower)
        self.state_dir.mkdir(parents=True, exist_ok=True)
        args = [node_binary(), str(ENGINE_DIR / "towerd.js"), "--tower", str(self.tower), "--state", str(self.state_dir)]
        if self.seed is not None:
            args += ["--seed", str(self.seed)]
        self._proc = await asyncio.create_subprocess_exec(
            *args,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=_LINE_LIMIT,
        )
        self.ready = await self._read()
        if not self.ready.get("ready"):
            raise EngineFault(f"game server did not start: {self.ready}")
        return self.ready

    @property
    def running(self) -> bool:
        return self._proc is not None and self._proc.returncode is None

    async def _read(self) -> dict[str, Any]:
        assert self._proc is not None and self._proc.stdout is not None
        line = await self._proc.stdout.readline()
        if not line:
            err = b""
            if self._proc.stderr is not None:
                try:
                    err = await asyncio.wait_for(self._proc.stderr.read(), timeout=2)
                except asyncio.TimeoutError:
                    err = b""
            raise EngineFault("game server exited: " + err.decode("utf-8", "replace")[-2000:])
        msg = json.loads(line)
        if "fault" in msg:
            raise EngineFault(msg["fault"])
        return msg

    async def request(self, payload: dict[str, Any]) -> dict[str, Any]:
        if not self.running:
            raise EngineFault("game server is not running")
        async with self._lock:
            assert self._proc is not None and self._proc.stdin is not None
            self._next_id += 1
            payload = dict(payload, id=self._next_id)
            self._proc.stdin.write((json.dumps(payload, ensure_ascii=False) + "\n").encode())
            await self._proc.stdin.drain()
            msg = await self._read()
            if msg.get("id") != self._next_id:
                raise EngineFault(f"game server answered out of order: {msg}")
            return msg

    async def exec(self, line: str) -> tuple[bool, str, dict[str, Any]]:
        msg = await self.request({"cmd": "exec", "line": line})
        return bool(msg.get("ok")), str(msg.get("text", "")), msg.get("info") or {}

    async def peek(self) -> str:
        """The current screen, without it counting as a command of the player's."""
        return str((await self.request({"cmd": "peek"})).get("text", ""))

    async def info(self) -> dict[str, Any]:
        return (await self.request({"cmd": "info"})).get("info") or {}

    async def summary(self) -> dict[str, Any]:
        return (await self.request({"cmd": "summary"}))["summary"]

    async def mark(self, name: str, keep: int = 3) -> dict[str, Any]:
        return await self.request({"cmd": "mark", "name": name, "keep": keep})

    async def rewind(self, name: str) -> dict[str, Any]:
        return await self.request({"cmd": "rewind", "name": name})

    async def close(self) -> None:
        if self._proc is None:
            return
        if self._proc.returncode is None:
            try:
                await asyncio.wait_for(self.request({"cmd": "quit"}), timeout=5)
            except Exception:
                pass
            try:
                await asyncio.wait_for(self._proc.wait(), timeout=5)
            except asyncio.TimeoutError:
                self._proc.kill()
                await self._proc.wait()
        self._proc = None


async def verify_route(route_file: Path, tower: Path = DEFAULT_TOWER, timeout: float = 1800) -> dict[str, Any]:
    """Run the referee in a fresh process: cold replay of {seed, route} from the start."""
    check_install(tower)
    proc = await asyncio.create_subprocess_exec(
        node_binary(), str(ENGINE_DIR / "verify.js"), "--tower", str(tower), "--route", str(route_file),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        raise EngineFault(f"the referee did not finish within {timeout:.0f}s")
    if proc.returncode != 0:
        raise EngineFault("the referee failed: " + err.decode("utf-8", "replace")[-2000:])
    return json.loads(out)
