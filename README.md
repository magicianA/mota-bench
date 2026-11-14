# mota-bench

English | [中文](README.zh-CN.md)

An agent plays the official [50-floor Magic Tower](https://h5mota.com/tower/?name=51) from h5mota, and the benchmark measures how high it climbs. Evaluation runs on [Inspect AI](https://inspect.aisi.org.uk/). The referee is the tower's own mota-js engine.

The approach follows [baba-is-harbor](https://github.com/stared/baba-is-harbor): the real engine is the referee, the state of a game is its action history, and the agent can use the engine without being able to read it or the level data.

This repository contains no game content. The tower's scripts and assets belong to their authors and the remake team. A script downloads them into `vendor/`, which is not committed.

The longer documents are in Chinese: design decisions in [DESIGN.md](DESIGN.md), every command in [RUNNING.md](RUNNING.md), and notes on porting the engine in [engine/README.md](engine/README.md).

## Status

What works:

- The official tower's engine runs headless in Node, replays recordings and exports state.
- The `tower` command: walking, teleporting, items, flying between floors, answering choices, with unlimited undo, save and load.
- The referee: a fresh engine process replays a recording from the start and reports the highest floor, whether the game was won, the hp at the win, and the stats on first arrival at each floor.
- The Inspect task `mota50`: the model plays through three tools, with time, token and cost limits, and can resume from a checkpoint after a crash.
- The container track `mota50_cli`: command-line agents such as Claude Code and Codex CLI play inside a container, with the game tool bridged in by Inspect. Codex can use the Codex login already on the host.
- The viewer: a local web page that runs the original game in the browser and drives it with a session's recording, so what you see is the game's own screen. The agent's output is shown next to it, live, and a timeline lets you replay.

How far it has been checked:

- The tower's offline package ships with the remake team's own saves. One is a human game up to floor 41, 1975 actions long. Replaying its recording from the start gives a final state identical to the save: stats, items, flags and all 51 maps.
- The same recording replayed in a real browser, in the original game, gives the same hash of the normalised state as the headless engine.
- A model that had not seen the implementation played from the task prompt and the command line alone: 62 commands to floor 6, with no engine error. The interface problems it pointed out are fixed.
- One real run on the container track, Codex CLI with a target of floor 11: gpt-6.1-sol at high reasoning effort reached it in 13 minutes 17 seconds, with 82 commands, a recording of 694 actions and 3.1 million tokens. The referee accepted the recording.
- The original game inside the viewer was checked against the referee on that run: for all 82 commands, both when walking command by command and when jumping to each one, floor, stats, position and recording length matched the server.

Not done:

- No run with a model behind an API. The machine this was written on has no API key. The end-to-end tests of `mota50` use a scripted mock model, and Claude Code on the container track has only been verified with a mock model too.
- There is no data on what a full run of the tower costs in time and money. The run to floor 11 does not extrapolate: later floors need far more calculation.
- Codex calls its tools by writing short scripts, so the rule in the task prompt against writing programs to search has no force over it. See [RUNNING.md](RUNNING.md).

## Quick start

You need Node 20 or later, [uv](https://docs.astral.sh/uv/) and Python 3.11 or later.

```bash
python3 scripts/fetch_tower.py
```

```bash
(cd engine && npm install)
```

```bash
uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -e ".[dev]"
```

Run the tests. The three suites together take under a minute:

```bash
node --test engine/test/engine.test.js
```

```bash
.venv/bin/python -m pytest tests -q
```

```bash
node --test viewer/test/viewer.test.js
```

Play it yourself. `bin/play` is an interactive prompt with exactly the commands an agent has; type `help` for the list:

```bash
bin/play
```

`bin/tower` runs one command line and exits:

```bash
bin/tower "g5,11 u g6,10 u"
```

Let a model play. This is a pilot up to floor 11 with a one-hour limit:

```bash
.venv/bin/inspect eval mota_bench/mota50 --model anthropic/claude-sonnet-5-5 -T target_floor=11 -T time_limit=3600 -T token_limit=3000000
```

Watch a game while it runs, or replay it afterwards. Start the local server and open <http://localhost:8152>:

```bash
node viewer/server.js
```

On a corporate network, downloads by uv and Inspect can fail because of an intercepted certificate. The network section of [RUNNING.md](RUNNING.md) has the workarounds.

## What the agent sees

The task prompt is in [mota_bench/prompts.py](mota_bench/prompts.py) and holds every rule the agent is told. Beyond that it sees only what the game prints:

```
floor MT3  魔塔 第03层
you: at (11,5) facing up   hp 376  atk 10  def 10  gold 5
keys: yellow 0  blue 0  red 0
items: 魔杖 [fly], 游戏手册 [book]
     0  1  2  3  4  5  6  7  8  9 10 11 12
 0  ## ## ## ## ## ## ## ## ## ## ## ## ##
 1  ## yK bG ## yK bP yK ## .. ## .. rP ##
 2  ## .. rP ## bP yK bP ## .. yD M1 .. ##
 ...
item values on this floor: bG gives def +1   bP gives hp +200   rP gives hp +50   rG gives atk +1
monsters on this floor (cost if you fight now):
  M1 小蝙蝠  hp 35  atk 38  def 3  gold 3   lose 112 hp   (atk +2 would save 28)   (def +1 would save 4)   at (10,2) (3,5)
  M2 初级法师  hp 60  atk 32  def 8  gold 5   lose 638 hp, more than you have: cannot fight   ...
```

The display gives the agent what a human player gets. Floors it has not visited are hidden. Monster stats, fight costs and item values appear only once it holds the monster manual, as in the game. Things the game draws as an ordinary wall, or does not draw at all, are shown the same way here.

A command can hold several actions. If the game asks a question or somebody speaks part of the way through, the command stops there. The output names the cell and the action that set it off, and the remaining actions are not applied.

After a command only the changes are printed:

```
$ tower g5,5 rr
fought 绿色史来姆 at (7,5): hp -24, gold +1
you:  (2,11) -> (7,5)   hp 400 -> 376   gold 4 -> 5
map:  - M3 绿色史来姆 (7,5)
route: 27 actions
```

## Scoring

The benchmark condition is the pure edition (none of the bug tricks of the original Flash game), without the easy mode, aiming for the normal ending. The harness fixes these two opening choices at the head of every recording.

When a game ends the referee reports:

| Metric | Meaning |
|---|---|
| `max_floor` | Highest floor reached, the main metric |
| `reached_target` | Whether the target floor set for this run was reached |
| `won` | Whether the game was won |
| `hp_at_win` | Hp at the win, 0 if not won |
| `hp_ratio` | Hp at the win divided by the human record of 26164 |
| `valid` | Whether the game accepts the whole recording |

The score is taken at the furthest point reached during the session, and not at the moment it stopped. A limit can run out at any time, possibly while the agent has loaded an earlier save to explore.

Undo, save and load are free and unlimited, as they are for a human player. They leave no trace in the recording.

The stats on first arrival at each floor, and the time and tokens used by then, are kept in the score's metadata. They help compare two models that reached the same floor.

## Layout

| Path | Contents |
|---|---|
| `engine/` | Headless engine, session layer, text rendering, command front end, referee |
| `mota_bench/` | Inspect tasks, tools, scorer and task prompt; container images in `mota_bench/sandbox/` |
| `viewer/` | The viewer: local server, page, and the script that drives the original game |
| `bin/tower`, `bin/play` | Command-line entry points: one-shot and interactive. Sessions default to `runs/manual` and `runs/me` |
| `scripts/` | Download the official tower; pre-seed the restic binary that Inspect checkpoints need |
| `difftest/` | How to compare against the original game in a browser |
| `runs/` | Recording, command log and referee result of each game, not committed |
| `vendor/` | The official offline package, not committed |
