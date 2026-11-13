# 和浏览器原版对拍

目的是确认无头引擎和真实浏览器里的原版游戏对同一条录像给出同一个状态。比较的是规范化状态：游戏自己的存档数据，去掉和时间、机器有关的字段，键排序后取 SHA-256。

## 做法

用任意静态服务器把 `vendor/51` 起起来：

```bash
python3 -m http.server 8151 --bind 127.0.0.1 --directory vendor/51
```

浏览器打开 `http://localhost:8151/`，等标题画面出现，在控制台里粘贴 [browser_replay.js](browser_replay.js) 的内容，然后回放一条录像。离线包里带录像的存档可以直接用：

```js
await motaBenchReplaySave('/_saves/51_save518')
```

自己的录像这样放，种子和动作列表取自会话的 `state.json`：

```js
await motaBenchReplay(20260101, ["choices:1", "choices:1", "move:5:11", "up"])
```

无头引擎这一侧：

```bash
node engine/statehash.js --route runs/manual/state.json
```

两边输出里的 `hash` 应该相同。每次回放之前刷新页面回到标题画面。

## 做过的两次

2026-11-12，塔的版本是校验和 `15d4ace6…` 的那个包。

| 录像 | 步数 | 终点 | 哈希 | 结果 |
|---|---|---|---|---|
| 手动试玩，开局剧情到拿怪物手册 | 31 | 第 3 层 | `e5298ad8…41aa71` | 一致 |
| 开发者存档 `51_save518` | 1975 | 第 41 层 | `7542d255…823602` | 一致 |

浏览器里 1975 步用了 22 秒，无头引擎 8 秒。

## 没自动化

这一步是手工做的，用的是开发环境里的内置浏览器。要放进 CI 需要 Playwright 之类的工具驱动一个 Chromium，脚本里的两个函数可以原样用。要计分的录像不多，每条都手工复核一次也做得过来。
