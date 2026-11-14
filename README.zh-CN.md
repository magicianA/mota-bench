# mota-bench

[English](README.md) | 中文

让 agent 玩 h5mota 上的官方[《50层魔塔》](https://h5mota.com/tower/?name=51)，看它能爬到第几层。评测跑在 [Inspect AI](https://inspect.aisi.org.uk/) 上，裁判是这座塔自带的 mota-js 引擎。

做法仿照 [baba-is-harbor](https://github.com/stared/baba-is-harbor)：真引擎当裁判，状态就是动作历史，agent 能用引擎但读不到引擎和关卡数据。设计上的取舍在 [DESIGN.md](DESIGN.md)，每条命令怎么跑在 [RUNNING.md](RUNNING.md)。

仓库里没有任何游戏内容。塔的脚本和素材版权属于原作者和复刻组，由脚本下载到本地的 `vendor/`，不进仓库。

## 现在的状态

能用的部分：

- 官方塔的引擎在 Node 里无界面运行，回放录像、导出状态。
- 交互命令 `tower`：走位、瞬移、用道具、楼层传送、回答选项，撤销和存读档不限次数。
- 裁判：新开一个引擎进程，从头回放录像，报告最高楼层、是否通关、通关生命值、每层首次到达时的属性。
- Inspect 任务 `mota50`：模型通过三个工具玩游戏，支持时间、token、费用上限，崩溃后可以从断点续跑。
- 容器赛道 `mota50_cli`：Claude Code、Codex CLI 这类命令行 agent 在容器里玩，游戏工具由 Inspect 桥接进去。Codex 可以直接用本机已登录的账号。
- 观战页：在浏览器里把原版游戏跑起来，按这一局的录像驱动，看到的就是游戏本来的画面。旁边是 agent 的实时输出，可以拖时间轴回放。

验证到什么程度：

- 塔的离线包里带着复刻组自己的存档，其中一个是打到第 41 层的真人游玩记录，1975 步。把它的录像从头回放，终态和存档逐项一致（属性、道具、标记、51 张地图）。
- 在真实浏览器里跑原版游戏，回放同一条录像，规范化状态的哈希和无头引擎完全相同。
- 找了一个没看过实现的模型只凭题面和命令行去玩，62 条命令打到第 6 层，没有遇到引擎错误。它指出的接口问题已经改掉。
- 容器赛道用 Codex CLI 真跑过一局，目标第 11 层：gpt-6.1-sol、推理强度 high，13 分 17 秒到达，82 条命令，录像 694 步，310 万 token，裁判判定录像有效。这是目前唯一一局真实模型的数据。
- 观战页里的原版游戏和裁判对过：这一局 82 条命令，逐条走和逐条读档两种方式，每一帧的楼层、属性、位置、录像长度都和服务端一致。

还没做到的：

- 走 API 的模型没有跑过，这台机器上没有 API key。`mota50` 的端到端测试用的是脚本化的假模型，容器赛道里 Claude Code 也只用假模型验证了管线。
- 一局全塔要多少时间和钱，仍然没有数据。到第 11 层的那一局不能直接外推，后面的楼层要算的东西多得多。
- Codex 是靠写小段脚本来调工具的，题面里不许写程序去搜的规则对它没有强制力，见 [RUNNING.md](RUNNING.md)。

## 快速开始

需要 Node 20 以上、[uv](https://docs.astral.sh/uv/)、Python 3.11 以上。

```bash
python3 scripts/fetch_tower.py
```

```bash
(cd engine && npm install)
```

```bash
uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -e ".[dev]"
```

跑测试，三套加起来不到一分钟：

```bash
node --test engine/test/engine.test.js
```

```bash
.venv/bin/python -m pytest tests -q
```

```bash
node --test viewer/test/viewer.test.js
```

自己上手玩一下。`bin/play` 是交互式的，命令和 agent 用的完全一样，输入 `help` 看列表：

```bash
bin/play
```

单条执行用 `bin/tower`：

```bash
bin/tower "g5,11 u g6,10 u"
```

让模型玩。下面是一个到第 11 层为止的试点，限时一小时：

```bash
.venv/bin/inspect eval mota_bench/mota50 --model anthropic/claude-sonnet-5-5 -T target_floor=11 -T time_limit=3600 -T token_limit=3000000
```

边跑边看，或者事后回放。起一个本地服务，浏览器打开 <http://localhost:8152>：

```bash
node viewer/server.js
```

公司网络下 uv 和 Inspect 的下载可能因为证书被拦而失败，处理办法在 [RUNNING.md](RUNNING.md) 的网络一节。

## agent 看到什么

题面在 [mota_bench/prompts.py](mota_bench/prompts.py)，是 agent 知道的全部规则。除此之外它只看得到游戏自己打印的内容：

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

显示的原则是和人类玩家对等。没去过的楼层看不到；怪物属性、损血、道具数值要拿到怪物手册之后才显示，游戏本身也是这样；游戏里画成普通墙或者干脆不画的东西，这里也照样画。

一条命令可以写多个动作。中途游戏提问或者有人说话，命令就停在那里，输出里会说是哪一格、第几个动作触发的，剩下的动作不执行。

一条命令执行之后只打印变化：

```
$ tower g5,5 rr
fought 绿色史来姆 at (7,5): hp -24, gold +1
you:  (2,11) -> (7,5)   hp 400 -> 376   gold 4 -> 5
map:  - M3 绿色史来姆 (7,5)
route: 27 actions
```

## 成绩怎么算

基准条件是纯净版（不开 Flash 原版的那几个 bug 玩法）、不开疯狂加血、目标普通结局。这两个开局选项由 harness 固定写在录像最前面。

一局结束后裁判报告这些数：

| 指标 | 含义 |
|---|---|
| `max_floor` | 到过的最高楼层，主指标 |
| `reached_target` | 是否达到这一局设定的目标层 |
| `won` | 是否通关 |
| `hp_at_win` | 通关时的生命值，没通关记 0 |
| `hp_ratio` | 通关生命值除以人类纪录 26164 |
| `valid` | 录像是否能被游戏完整接受 |

计分用的是整局里到达过的最远进度，而不是结束那一刻的状态。限额随时可能到点，那时 agent 也许正读档回去探路。

每层首次到达时的属性、用掉的时间和 token 记在评分的 metadata 里，用来比较两个到了同一层的模型谁的底子更好。

## 目录

| 路径 | 内容 |
|---|---|
| `engine/` | 无头引擎、会话层、文字渲染、命令前端、裁判，移植笔记在 [engine/README.md](engine/README.md) |
| `mota_bench/` | Inspect 任务、工具、评分器、题面，容器赛道的镜像在 `mota_bench/sandbox/` |
| `viewer/` | 观战页：本地服务、页面、驱动原版游戏的脚本 |
| `bin/tower`、`bin/play` | 命令行入口：单条执行和交互式，会话默认存在 `runs/manual` 和 `runs/me` |
| `scripts/` | 下载官方塔，预置 Inspect 断点续跑要用的 restic |
| `difftest/` | 和浏览器原版对拍的做法 |
| `runs/` | 每一局的录像、命令日志、裁判结果，不进仓库 |
| `vendor/` | 官方离线包，不进仓库 |
