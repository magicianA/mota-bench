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

4 项，约 20 秒。用 Inspect 自带的假模型按脚本出牌，检查工具、限额、评分，以及中途崩溃后从断点续跑时游戏状态是否倒回断点那一刻。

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

## 命令行 agent（没跑过）

`mota50_cli` 让 Claude Code、Codex CLI、Gemini CLI、opencode 在一个断网的空容器里玩，游戏工具由 Inspect 桥接进容器。它需要 Docker 和 inspect_swe：

```bash
uv pip install --python .venv/bin/python -e ".[cli]"
```

```bash
.venv/bin/inspect eval mota_bench/mota50_cli --model anthropic/claude-sonnet-5-5 -T agent=claude_code -T target_floor=11 -T time_limit=3600
```

写这段代码的机器上没有 Docker，所以它只验证到任务对象能构建。几处我没把握的地方：

- 容器配置里写了 `network_mode: none`。Inspect 的文档没有明说它的模型代理在完全断网的容器里是否照常工作。如果起不来，先把这一行去掉试。
- Claude Code 默认被关掉了 Bash、Write、Edit、WebSearch、WebFetch，只留游戏工具，算术和规划都得靠模型自己。`-T allow_shell=true` 可以放开。其他几个 agent 的 shell 关不掉。
- 这条赛道没有接断点续跑。

## 和浏览器原版对拍

见 [difftest/README.md](difftest/README.md)。升级塔的版本或者改动 `engine/headless.js` 之后应该重做一次。
