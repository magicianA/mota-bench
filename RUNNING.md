# 运行手册

所有命令都在仓库根目录执行。

## 安装

```bash
python3 scripts/fetch_tower.py
```

下载官方离线包（27 MB）到 `vendor/51.zip` 并解压到 `vendor/51/`。脚本里钉了这一版的 SHA-256。站方会原地更新这座塔，校验和对不上时脚本会停下来，说明上游变了，需要重新跑一遍测试确认引擎仍然对得上，再加 `--allow-other-build`。

```bash
(cd engine && npm install)
```

```bash
uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -e ".[dev]"
```

Inspect 的版本在 `pyproject.toml` 里钉死了（0.3.289）。它几天发一版，补丁版本之间也会有不兼容改动，升级前先跑测试。

### 网络

写这套东西的机器在公司网络里，对部分域名做了 TLS 拦截，遇到过两处：

uv 不认系统证书，装包时报 `invalid peer certificate: UnknownIssuer`。加环境变量让它用系统证书库：

```bash
UV_NATIVE_TLS=1 uv pip install --python .venv/bin/python -e ".[dev]"
```

Inspect 的断点续跑要用一个叫 restic 的快照工具，第一次用时会自己从 GitHub 下载。Python 不认拦截证书，下载失败，报 `Failed to download .../restic_...bz2`。系统自带的 curl 没问题，所以有个脚本用 curl 取同一个文件，按 inspect-ai 包里自带的校验和验证后放进它的缓存目录：

```bash
.venv/bin/python scripts/fetch_restic.py
```

PyPI 和模型 API 的域名没有被拦，不需要处理。

## 测试

```bash
node --test engine/test/engine.test.js
```

12 项，约 20 秒。核心的两项是把官方离线包里的开发者存档当作标准答案：存档里带着到存档点为止的完整录像，从头回放后必须得到存档里记录的状态。

```bash
.venv/bin/python -m pytest tests -q
```

5 项，约 20 秒。用 Inspect 自带的假模型按脚本出牌，检查工具、限额、评分，以及中途崩溃后从断点续跑时游戏状态是否倒回断点那一刻。

```bash
node --test viewer/test/viewer.test.js
```

1 项，2 秒。观战页显示某一刻的办法是给原版游戏读一个存档，再补上存档之后的几步。这个测试起一个观战服务，把它给出的每一帧的存档和后续动作放进另一个引擎里重放，看结果是不是那一帧。

## 手动玩

```bash
bin/tower show
```

会话存在 `runs/manual/`，换一个目录就是另一局：

```bash
TOWER_STATE=runs/another bin/tower show
```

一次执行多条命令用分号隔开：

```bash
bin/tower "g5,11 u" ";" "save a" ";" "show"
```

命令的写法见 `bin/tower help`。`bin/tower` 每次调用都要启动一遍引擎，一条命令半秒左右。Inspect 用的是常驻进程 `engine/towerd.js`，每条命令几毫秒。

## 跑评测

到第 11 层为止的试点：

```bash
.venv/bin/inspect eval mota_bench/mota50 --model anthropic/claude-sonnet-5-5 -T target_floor=11 -T time_limit=3600 -T token_limit=3000000
```

全塔：

```bash
.venv/bin/inspect eval mota_bench/mota50 --model anthropic/claude-sonnet-5-5 -T time_limit=43200 -T token_limit=50000000
```

任务参数（`-T 名字=值`）：

| 参数 | 默认 | 含义 |
|---|---|---|
| `target_floor` | 50 | 50 表示通关；小于 50 是试点，到达该层即算达成目标 |
| `time_limit` | 无 | 整局的墙上时间，秒 |
| `token_limit` | 无 | 整局的 token 总数 |
| `cost_limit` | 无 | 整局的花费，美元。需要给 Inspect 提供价格表，见它的文档 |
| `message_limit` | 无 | 消息条数上限 |
| `compaction` | auto | 上下文快满时怎么压缩：auto、summary、trim、edit、native、none |
| `checkpoint_turns` | 20 | 每多少轮存一次断点，0 关闭 |
| `seed` | 20260101 | 游戏随机数种子，这座塔基本用不到 |
| `runs_dir` | runs | 会话目录放在哪 |

限额会写进题面，agent 知道自己有多少预算。任何一个限额到点，这一局结束并照常计分。

全塔的预算我没有依据，上面命令里的数字是随手写的。建议先跑 `target_floor=11` 的试点，看 Inspect 日志里到第 11 层用了多少时间和 token，再按层数外推。

### 自定义的 OpenAI 兼容接口

Inspect 的写法是 `openai-api/<名字>/<模型>`，再设两个环境变量 `<名字>_BASE_URL` 和 `<名字>_API_KEY`（名字大写）：

```bash
ARK_BASE_URL=https://example.invalid/v1 ARK_API_KEY=... .venv/bin/inspect eval mota_bench/mota50 --model openai-api/ark/your-model -T target_floor=11
```

这条我没有实际跑过，写法来自 Inspect 的文档。

### 断点续跑

一局跑到一半进程挂了，用日志文件续跑：

```bash
.venv/bin/inspect eval-retry logs/<那一局的日志>.eval
```

Inspect 把 agent 的对话恢复到最近一个断点，本项目的 `on_resume` 把游戏倒回同一个时刻。断点之后、崩溃之前打出来的进度会丢掉，包括记录下来的最远进度，否则 agent 记忆里没有的东西会算进成绩。

也可以让 Inspect 在同一次运行里自动重试：加 `--retry-on-error 1`。

### 看结果

```bash
.venv/bin/inspect view
```

每一局在 `runs/<时间>_tower50_e<轮次>_<随机串>/` 下留这些文件：

| 文件 | 内容 |
|---|---|
| `state.json` | 种子、当前录像、最远进度的录像、存档点 |
| `commands.jsonl` | 每条命令一行：时间、命令、执行后的楼层和属性 |
| `result.json` | 裁判的完整输出 |
| `meta.json` | 模型、种子、目标层 |

### 单独跑裁判

```bash
node engine/verify.js --route runs/playtest/state.json
```

给的是会话的 `state.json` 时，裁判回放最远进度那条录像。加 `--current` 回放会话停下时的录像。

## 命令行 agent

`mota50_cli` 让 Claude Code、Codex CLI、Gemini CLI、opencode 在容器里玩。游戏留在 Inspect 进程里，工具由 Inspect 桥接进容器，引擎和塔的数据不在 agent 的文件系统上。

### 装 Docker

macOS 上用的是 Colima 加开源的 docker 命令行，没有用 Docker Desktop（它对大公司要付费授权，安装时要点同意协议、输管理员密码）：

```bash
brew install colima docker docker-compose docker-buildx
```

Homebrew 装完会提示把插件目录登记到 `~/.docker/config.json`，照做之后 `docker compose` 和 `docker buildx` 才认得到：

```json
{ "cliPluginsExtraDirs": ["/opt/homebrew/lib/docker/cli-plugins"] }
```

```bash
colima start --cpu 4 --memory 8 --disk 40
```

机器重启后要再执行一次 `colima start`。不想用了就 `colima stop`。

再装命令行 agent 的集成库：

```bash
uv pip install --python .venv/bin/python -e ".[cli]"
```

### 管线自检

不需要任何账号。脚本化的假模型驱动容器里真的 Claude Code，让它调用一次桥接进去的游戏工具：

```bash
.venv/bin/python tests/docker_smoke.py claude_code
```

看到 `status: success`、`model calls: 2`，并且工具返回了第一层的地图，就说明容器、agent 二进制、模型桥、工具桥都是通的。这一项在 2026-11-12 跑通过，容器是完全断网的（`network_mode: none`）。

### 用 API 模型跑

```bash
.venv/bin/inspect eval mota_bench/mota50_cli --model anthropic/claude-sonnet-5-5 -T agent=claude_code -T target_floor=11 -T time_limit=3600
```

这条命令本身我没有跑过，缺的是 API key，管线部分已由上面的自检覆盖。

Claude Code 默认被关掉了 Bash、Write、Edit、WebSearch、WebFetch，只留游戏工具。其他几个 agent 的 shell 关不掉，题面里明确要求不要用。`-T allow_shell=true` 放开。

agent 自己认为做完了就会停。没到目标之前 harness 会让它继续，最多 `max_sessions` 次（默认 30）。

Codex 的二进制默认从 GitHub 发布页下载，在拦截 GitHub 下载的网络里会失败。这时用预装了 Codex 的镜像，并加 `-T agent_version=sandbox`，见下一节的镜像。

### 用本机的 Codex 账号跑

Codex 可以不用 API key，直接用这台机器上 Codex 已有的登录（ChatGPT 账号，`~/.codex/auth.json`）：

```bash
docker build -t mota-bench-codex:0.166.0-alpha.6 -f mota_bench/sandbox/Dockerfile.codex mota_bench/sandbox
```

```bash
.venv/bin/inspect eval mota_bench/mota50_cli --model none/none -T agent=codex_cli -T codex_account=true -T agent_model=gpt-6.1-sol -T codex_effort=high -T target_floor=11 -T time_limit=3600
```

这个模式和别的不一样的地方：

- 模型请求从容器直连 Codex 的后端，不经过 Inspect。所以 `--model` 写 `none/none`，实际用哪个模型由 `agent_model` 决定。Inspect 的 token 和费用上限对它不起作用，只有时间上限管用。
- 容器需要联网，用的是 `compose.codex.yaml`，没有 `network_mode: none`。agent 的 shell 因此够得着外网。题面禁止它用 shell 和网络，跑完可以查。
- 镜像里的 Codex 版本要和本机的一致（`Dockerfile.codex` 里的 `CODEX_VERSION`），否则登录文件和模型目录可能不认。本机的版本看 `codex --version`，桌面应用自带的那份在 `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`。

登录文件怎么处理：开局时用 `docker cp` 把 `~/.codex/auth.json` 拷进容器，内容不进 Inspect 的日志，也不经过本项目的 Python 进程。结束时从容器里删掉。如果 Codex 在容器里刷新了令牌，本机那份就失效了，所以结束时会比对：变了就把新的拷回来，旧的留作 `auth.json.before-mota-bench`，并在会话目录里写一个 `codex_login_refreshed.txt`。Codex 大约每 8 天刷新一次令牌，短时间的运行一般碰不上。

这一局额外留下的文件：

| 文件 | 内容 |
|---|---|
| `codex_sessions/` | Codex 自己的会话记录：每一轮模型输出、工具调用、token 计数 |
| `codex_usage.json` | 从会话记录里汇总的 token 用量，以及它调了几次 shell |

2026-11-12 按上面这条命令跑过一次：13 分 17 秒到达第 11 层，82 条命令，录像 694 步，310 万 token（其中 96% 是缓存命中的输入），shell 调用 0 次，本机的登录文件没有被改动。

Codex 调工具的方式和预想的不一样。它开着 code mode，模型不直接调 `tower`，而是每次写一小段 JavaScript，在脚本里调 `tools.mcp__tower__tower({command: ...})`。这一局 76 段脚本里有 6 段出现了循环或者一次调了多条命令，其余都是一段脚本一条命令。题面里不许写程序去搜的那条规则管不到这里。要严格执行，得让 Codex 不走脚本这条路，怎么关我还没查。

### 接着跑一局中断的

一局因为超时、断网或者报错停下以后，可以接着原来的对局目录跑：

```bash
caffeinate -is .venv/bin/inspect eval mota_bench/mota50_cli --model none/none -T agent=codex_cli -T codex_account=true -T agent_model=gpt-6.1-sol -T codex_effort=high -T target_floor=50 -T time_limit=21600 -T continue_from=runs/<对局目录>
```

`continue_from` 支持 Codex 和 Claude Code 两种账号模式，Claude Code 把上面命令里的 `agent`、账号开关和模型换成 `-T agent=claude_code -T claude_account=true -T agent_model=claude-opus-5-5`。游戏用原目录里的录像和存档，从停下的地方继续，最远进度照旧算数。`codex_sessions/`（Claude Code 是 `claude_sessions/`）会被拷回新容器，智能体用 `resume` 接着同一段对话，它收到的第一句话是对局被中断过、进度都在、时间重新计。笔记存在对局目录的 `notes.txt` 里，续跑时一并带回。原来的 `result.json` 改名为 `result.before-<时间>.json`，`meta.json` 里多一项 `continued_utc`。

时间上限从这次启动重新算。Inspect 计时用的时钟在 macOS 休眠时不走，机器睡多久，这一局就多拖多久。`caffeinate -is` 只在接着电源时拦得住休眠，用电池或者合上盖子照样会睡。

### 给卡住的智能体提示

默认关闭。打开后智能体多一个 `ask_hint` 工具，卡住时可以用一两句话说明想做什么、被什么挡住，由另一个模型给一条提示。智能体没到目标就停手时，系统催它继续的那句话后面也会自动带一条提示。

提示方读的是一份攻略、智能体当前的画面、它的笔记和最近 30 条命令。它被要求只指出缺了什么，例如没找到的道具、做事的顺序、该退回哪个存档，不给具体按键。

攻略从一局录像生成，放在 `vendor/guide/` 下，不进仓库：

```bash
node engine/guide.js --route runs/<对局目录>/state.json --out vendor/guide/51.md
```

开关和选项都是任务参数：

```bash
.venv/bin/inspect eval mota_bench/mota50_cli --model none/none -T agent=claude_code -T claude_account=true -T agent_model=claude-opus-5-5 -T hints=true -T hint_limit=10
```

`hint_model` 决定谁来提示。`claude_account:<模型>` 用 Claude 账号的令牌文件，在账号镜像的一次性容器里跑一次 Claude Code，令牌文件只读挂载进去。其他写法按 Inspect 的模型名处理，需要对应的 API key。不写时，有令牌文件就用 `claude_account:claude-opus-5-5`。`hint_guide` 换攻略，可以是一个文件或一个目录，`hint_limit` 限制一局最多几条，0 是不限。

每条提示连同问题记在对局目录的 `hints.jsonl` 里，`result.json` 的 `hints_used` 和评分元数据里都有条数，带提示的成绩和不带的不要放在一起比。

提示方读 `vendor/guide/` 下所有 `51*.md`。现在有两份：`51.md` 出自一局到了 50 层但没通关的录像，文件开头写明了这一点；`51-web.md` 是从网上几篇手机版和 Flash 版攻略整理的笔记，楼层布局、道具和谜题对得上，数值不一定适用于这个复刻版，文件里和给提示方的说明里都写了。h5mota 的榜单和论坛都没有可下载的通关录像，有了之后重新生成 `51.md` 即可。

## 观战

```bash
node viewer/server.js
```

然后打开 <http://localhost:8152>。页面只连本机，服务只读 `runs/` 和容器里的会话记录，不会碰正在跑的那一局。换端口加 `--port`，`runs/` 不在默认位置加 `--runs`。

页面中间是原版游戏的画面。它在页面里把 `vendor/51` 的原版游戏整个跑起来，按这一局的录像去驱动：每来一条命令，游戏就把这条命令对应的几步真的走一遍，走位、开门、战斗、祭坛的选项框都是游戏自己画的。拖时间轴或者跳到任意一条命令时，用的是游戏自己的存档格式直接读档，所以是瞬间到位的。

旁边的实况把两样东西按时间合在一起：`tower` 的每条命令和它的输出，以及 Codex 的会话记录（它说的话、它写的调用脚本、每一轮的起止）。Codex 的思考内容是加密的，只能看到次数。对局进行中时会话记录从容器里读，结束后读拷出来的 `codex_sessions/`。别的 agent 和不走容器的 `mota50` 目前只有命令这一半，模型说了什么要去 `inspect view` 里看。

底下是楼层、生命、攻击、防御随命令的变化，一条按楼层分段的时间轴，和回放控制。agent 撤销或读档的位置在曲线和时间轴上有一条紫色竖线，被放弃的命令在时间轴上盖着斜纹。这样曲线上的回升是吃了血瓶还是退了回去，能分得出来。哪些命令算被放弃，是按播放头所在的世界线算的：一条命令所在的线通不到当前这条命令，它就是被放弃的。所以斜纹会随着回放位置变化，播放头之后的部分不盖。右侧实况里被放弃的命令也跟着变淡。

曲线和楼层条有两种画法，在它们下面切换。“全部命令”把所有命令按先后排开，读档在曲线上是一次回落，能看出 agent 在哪里反复试。“当前世界线”只画播放头所在的这条线，从开局一路到这条线的尽头，被放弃的探路全部不画，曲线读起来就是这条路线上属性的真实走势；这时紫色竖线标的是这条线上发生过分叉的位置。两种画法下点曲线或楼层条都会跳到对应的命令。键盘左右键是上一条下一条，空格播放暂停，L 回到最新。

右侧面板左上角可以从“实况”切到“世界线”。这里把一局画成一棵分叉的树：横向是录像步数，也就是游戏里走到了哪，每一行是一条世界线，按出现的先后从上往下排。只往录像后面加东西的命令沿着当前这条线往右走。一次读档、撤销或重新开始会回到之前的某个状态，从那里向下分出一条新线，原来那条线就停在那里。绿色菱形是存档，旁边是存档名，读档分出的线正好从对应的菱形下面出发。

播放时，琥珀色的是从开局到当前这条命令走过的那条线，灰色的是被放弃的线，虚点的是还没播到的。当前位置是一个发光的圆点，把它带到这条线上的那次跳转是一条紫色虚线箭头。鼠标移到任意一条线上会显示那条命令和这条线的来历，点一下跳到那条命令。右上角的加减号调横向缩放，圆圈按钮回到当前位置。顶上一排数字是每一层第一次到达时的录像步数。切到世界线后，面板会要更大的地方，在竖屏上它排到游戏下方占满宽度。

画面下方的“文字”可以切到模型执行 `show` 时看到的那段文字，用来对照它实际拿到的信息。

页面里的游戏只是显示器，成绩以裁判为准。每显示一帧，页面都会拿游戏里的楼层、属性、位置、录像长度和服务端算出来的对一遍，对不上就重新读档，还对不上会在画面下方标“画面没跟上”。

## 和浏览器原版对拍

见 [difftest/README.md](difftest/README.md)。升级塔的版本或者改动 `engine/headless.js` 之后应该重做一次。
