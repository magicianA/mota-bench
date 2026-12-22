#!/usr/bin/env node
'use strict';
/**
 * Live viewer for game sessions: a small local web server.
 *
 *   node viewer/server.js [--port 8152] [--runs runs] [--tower vendor/51]
 *
 * It never touches a running session. For the game it reads the session's command log
 * and replays every command in an engine of its own, which reproduces each intermediate
 * state exactly (the game is deterministic and the log is complete). For the agent it
 * reads Codex's own session files: from the container while the run is live, from the
 * session directory once the run has ended and they have been copied out.
 *
 * The picture is not drawn here. The page loads the original game (served from the tower
 * directory under /tower/) and this server hands it, for every command, the game's own
 * save data and the actions played since, so the original engine shows that exact moment.
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');
const { execFile } = require('child_process');
const { Game } = require('../engine/game');
const { chainOf } = require('../engine/session');
const view = require('../engine/view');

const ROOT = path.resolve(__dirname, '..');
const opt = { port: 8152, runs: path.join(ROOT, 'runs'), tower: path.join(ROOT, 'vendor', '51') };
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--port') opt.port = Number(process.argv[++i]);
  else if (process.argv[i] === '--runs') opt.runs = path.resolve(process.argv[++i]);
  else if (process.argv[i] === '--tower') opt.tower = path.resolve(process.argv[++i]);
}

const CODEX_SESSIONS = '/home/player/.codex/sessions';
const CLAUDE_SESSIONS = '/home/player/.claude/projects';
const MAX_TEXT = 12000;
const REPLAY_BATCH = 80;      // commands replayed per update, so a long catch-up stays responsive
const LIVE_WINDOW_MS = 120000;

function run(cmd, args, maxBuffer) {
  return new Promise((resolve) => {
    execFile(cmd, args, { maxBuffer: maxBuffer || 64 * 1024 * 1024, encoding: 'buffer' }, (err, stdout) => {
      resolve({ ok: !err, out: stdout || Buffer.alloc(0) });
    });
  });
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function clip(text) {
  text = String(text == null ? '' : text);
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + '\n… (' + (text.length - MAX_TEXT) + ' more characters)' : text;
}

function joinContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (typeof c === 'string' ? c : c && (c.text || c.output || ''))).filter(Boolean).join('\n');
}

class Tracker {
  constructor(id) {
    this.id = id;
    this.dir = path.join(opt.runs, id);
    this.frames = [];
    this.saves = new Map();  // key -> deflated game save, one per idle state the session passed through
    this.states = [];        // per frame: length of its recording and the hash that identifies it
    this.events = [];
    this.rollout = {};       // file name -> {offset, partial}
    this.usage = null;
    this.rate = null;
    this.agent = {};
    this.container = null;
    this.containerCheckedAt = 0;
    this.busy = false;
    this.total = 0;
    this.error = null;
  }

  async update() {
    if (this.busy) return;
    this.busy = true;
    try {
      await this._frames();
      await this._rollout();
      this.error = null;
    } catch (e) {
      this.error = String(e && e.stack || e).slice(0, 2000);
    } finally {
      this.busy = false;
    }
  }

  // ---------------------------------------------------------------- game

  async _frames() {
    const file = path.join(this.dir, 'commands.jsonl');
    if (!fs.existsSync(file)) return;
    const raw = fs.readFileSync(file, 'utf8');
    const lines = raw.slice(0, raw.lastIndexOf('\n') + 1).split('\n').filter(Boolean);
    this.total = lines.length;
    if (this.frames.length >= lines.length) return;
    if (!this.game) {
      const st = readJson(path.join(this.dir, 'state.json')) || {};
      // replay under the rules the session was played with (sessions from before rules were recorded: 1)
      this.game = await Game.open({ tower: opt.tower, seed: st.seed, prefix: st.prefix, rules: st.rules || 1 });
    }
    const upto = Math.min(lines.length, this.frames.length + REPLAY_BATCH);
    for (let i = this.frames.length; i < upto; i++) {
      let row;
      try { row = JSON.parse(lines[i]); } catch (e) { break; }
      const before = this.game.s.route;
      const r = this.game.exec(row.line);
      this.frames.push(this._frame(i, row, r, before));
    }
  }

  /**
   * The game's own save for the newest idle point on the way to `route`. Normally that is
   * the current state. While an event waits for input, or once the game has ended, the game
   * cannot be saved; such a frame is its last idle point plus the actions played since.
   */
  _base(route) {
    const s = this.game.s;
    let snap = s.snaps[s.snaps.length - 1];
    if (!snap || s.pending || s.over || snap.len !== route.length) {
      const chain = chainOf(route);
      snap = null;
      for (const c of s.snaps) {
        if (c.len <= route.length && chain[c.len] === c.hash && (snap === null || c.len > snap.len)) snap = c;
      }
    }
    if (!snap) return null;
    const key = snap.len + '.' + snap.hash;
    if (!this.saves.has(key)) this.saves.set(key, zlib.deflateRawSync(Buffer.from(snap.data, 'utf8')));
    return { key, len: snap.len };
  }

  /** The reason the player gave with this command, when the run asked for reasons. */
  _why(row) {
    const file = path.join(this.dir, 'reasons.jsonl');
    let size = -1;
    try { size = fs.statSync(file).size; } catch (e) { return null; }
    if (size !== this._whySize) {
      this._whySize = size;
      this._whys = new Map();
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { const w = JSON.parse(line); this._whys.set(w.n + '|' + w.line, w.why); } catch (e) { /* a line still being written */ }
      }
    }
    return this._whys.get(row.n + '|' + row.line) || null;
  }

  _frame(i, row, r, before) {
    const g = this.game, core = g.core;
    const info = g.info();
    // Codes the session has already handed out are kept; anything new gets a display-only code.
    const namer = new view.Namer(core, JSON.parse(JSON.stringify(g.namer.registry)));
    const v = view.exportView(g.s, null, namer);
    const cmd = String(row.line || '').trim().split(/\s+/)[0].toLowerCase();
    const kind = ['show', 'look', 'status', 'help', 'saves'].includes(cmd) ? 'look'
      : ['undo', 'load', 'restart', 'reset'].includes(cmd) ? 'rewind' : cmd === 'save' ? 'save' : 'act';
    const route = g.s.route;
    const base = this._base(route);
    // What this command added to the recording, when it only added: the page then lets the
    // original game play exactly these actions instead of jumping to the result.
    // A load or an undo never plays anything, even when it lands further along the same
    // recording (loading a later save from an earlier point of the same line): it is a jump.
    const grew = kind !== 'rewind' && route.length >= before.length && before.every((a, k) => a === route[k]);
    // Where a command that went back in time went back to: the frame whose recording is the
    // longest start of the new one. A load lands exactly on the frame that made the save; an
    // undo can land in the middle of a command, and then this is the frame before it.
    const chain = chainOf(route);
    let from = null;
    if (!grew) {
      from = -1;
      for (let j = 0; j < this.states.length; j++) {
        const st = this.states[j];
        if (st.len <= route.length && chain[st.len] === st.hash && (from < 0 || st.len >= this.states[from].len)) from = j;
      }
    }
    this.states.push({ len: route.length, hash: chain[route.length] });
    let screen = view.renderView(v);
    if (g.s.pending) screen += '\n\n' + view.renderPending(g.s.pending).join('\n');
    return {
      i, n: row.n, t: row.t, line: row.line, why: this._why(row), kind, ok: !!r.ok, text: clip(r.text),
      floor: info.floor, maxFloor: info.max_floor, routeLen: info.route_len,
      hp: info.hp, atk: info.atk, def: info.def, gold: info.gold,
      waiting: info.waiting, over: info.over,
      desync: row.floor !== info.floor || row.hp !== info.hp || row.routeLen !== info.route_len,
      base: base ? base.key : null,
      tail: base ? route.slice(base.len) : route,
      d: grew ? route.slice(before.length) : null,
      from,
      hero: { x: v.hero.x, y: v.hero.y, dir: v.hero.direction, keys: v.hero.keys, status: v.hero.status,
        items: v.hero.items.map((it) => ({ id: it.id, name: it.name, count: it.count })) },
      view: {
        title: v.title, hasManual: v.hasManual, screen: clip(screen),
        enemies: v.enemies.map((e) => ({
          code: e.code, name: e.name, locs: e.locs, hp: e.hp, atk: e.atk, def: e.def, gold: e.money,
          special: e.special, damage: e.damage, canFight: e.canFight,
        })),
      },
    };
  }

  // ---------------------------------------------------------------- agent

  async _findContainer() {
    const now = Date.now();
    if (now - this.containerCheckedAt < 8000) return this.container;
    this.containerCheckedAt = now;
    const res = await run('docker', ['ps', '--format', '{{.Names}}\t{{.CreatedAt}}'], 1 << 20);
    this.container = null;
    if (!res.ok) return null;
    const meta = readJson(path.join(this.dir, 'meta.json')) || {};
    // a session that was continued later runs in a newer container
    const stamps = (meta.continued_utc || []).concat([]);
    const m = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)/.exec(stamps[stamps.length - 1] || meta.started_utc || this.id);
    const started = m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
    let best = null;
    for (const line of res.out.toString('utf8').split('\n')) {
      const [name, created] = line.split('\t');
      if (!name || !/mota50/i.test(name)) continue;
      const at = Date.parse((created || '').replace(/ ([+-]\d{4}) .*$/, ' $1').replace(' ', 'T').replace(' ', ''));
      // The session directory is created a few seconds after its container.
      const gap = started && at ? Math.abs(started - at) : 0;
      if (best === null || gap < best.gap) best = { name, gap };
    }
    if (best && best.gap < 180000) this.container = best.name;
    return this.container;
  }

  async _rollout() {
    const locals = ['codex_sessions', 'claude_sessions'].map((d) => path.join(this.dir, d)).filter((d) => fs.existsSync(d));
    if (locals.length) {
      this.source = 'files';
      for (const f of locals.flatMap((d) => walk(d)).filter((p) => p.endsWith('.jsonl')).sort()) {
        const st = this.rollout[path.basename(f)] || (this.rollout[path.basename(f)] = { offset: 0, partial: '' });
        const size = fs.statSync(f).size;
        if (size <= st.offset) continue;
        const fd = fs.openSync(f, 'r');
        const buf = Buffer.alloc(size - st.offset);
        fs.readSync(fd, buf, 0, buf.length, st.offset);
        fs.closeSync(fd);
        this._ingest(st, buf);
      }
      // A continued session has both: the copy from last time, and a container where the
      // same record is growing again. Offsets are per file name, so reading goes on from there.
      if (!(await this._findContainer())) return;
    }
    const c = await this._findContainer();
    if (!c) { this.source = null; return; }
    this.source = 'container';
    const ls = await run('docker', ['exec', c, 'sh', '-c', `find ${CODEX_SESSIONS} -name 'rollout-*.jsonl' 2>/dev/null | sort; find ${CLAUDE_SESSIONS} -name '*.jsonl' 2>/dev/null | sort`], 1 << 20);
    if (!ls.ok) return;
    for (const f of ls.out.toString('utf8').split('\n').filter(Boolean)) {
      const st = this.rollout[path.basename(f)] || (this.rollout[path.basename(f)] = { offset: 0, partial: '' });
      const res = await run('docker', ['exec', c, 'tail', '-c', '+' + (st.offset + 1), f]);
      if (res.ok && res.out.length) this._ingest(st, res.out);
    }
  }

  _ingest(st, buf) {
    st.offset += buf.length;
    const text = st.partial + buf.toString('utf8');
    const cut = text.lastIndexOf('\n');
    st.partial = text.slice(cut + 1);
    for (const line of text.slice(0, cut + 1).split('\n')) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch (e) { continue; }
      this._event(row);
    }
  }

  _push(ev) { ev.i = this.events.length; this.events.push(ev); }

  _event(row) {
    const t = Date.parse(row.timestamp) || Date.now();
    if (row.message && (row.type === 'assistant' || row.type === 'user')) return this._claudeEvent(row, t);
    const p = row.payload || {};
    if (row.type === 'session_meta') { this.agent.cli = p.cli_version; this.agent.provider = p.model_provider; return; }
    if (row.type === 'turn_context') { this.agent.model = p.model; this.agent.effort = p.effort; return; }
    if (row.type === 'response_item') {
      if (p.type === 'message') {
        const text = joinContent(p.content);
        if (p.role === 'assistant' && text) this._push({ kind: 'say', t, text: clip(text) });
        else if (p.role === 'user' && text) this._push({ kind: 'user', t, text: clip(text) });
      } else if (p.type === 'custom_tool_call' || p.type === 'function_call' || p.type === 'local_shell_call') {
        const code = p.input != null ? p.input : p.arguments != null ? p.arguments : JSON.stringify(p.action || {});
        this._push({ kind: 'code', t, call: p.call_id, name: p.name || p.type, code: clip(code) });
      } else if (p.type === 'custom_tool_call_output' || p.type === 'function_call_output') {
        this._push({ kind: 'out', t, call: p.call_id, text: clip(joinContent(p.output)) });
      } else if (p.type === 'reasoning') {
        const text = joinContent((p.summary || []).map((s) => s.text || s));
        this._push({ kind: 'think', t, text: clip(text) });
      }
      return;
    }
    if (row.type === 'event_msg') {
      if (p.type === 'token_count') {
        if (p.info) this.usage = { total: p.info.total_token_usage, last: p.info.last_token_usage, window: p.info.model_context_window, t };
        if (p.rate_limits) this.rate = p.rate_limits;
      } else if (p.type === 'task_started') {
        this._push({ kind: 'task', t, phase: 'start' });
      } else if (p.type === 'task_complete') {
        this._push({ kind: 'task', t, phase: 'end', text: clip(p.last_agent_message || ''), ms: p.duration_ms });
      } else if (p.type === 'turn_aborted' || p.type === 'error' || p.type === 'stream_error') {
        this._push({ kind: 'task', t, phase: 'error', text: clip(p.message || p.reason || p.type) });
      }
    }
  }

  // Claude Code's transcript: one row per content block of a model turn, and one per tool result.
  _claudeEvent(row, t) {
    const m = row.message;
    if (row.version) this.agent.cli = row.version;
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content || []);
    if (row.type === 'assistant') {
      if (m.model) this.agent.model = m.model;
      this.agent.provider = 'anthropic';
      // every block of one turn repeats the turn's usage: count it once
      if (m.usage && m.id !== this._claudeTurn) {
        this._claudeTurn = m.id;
        const u = m.usage;
        const cached = u.cache_read_input_tokens || 0;
        const input = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + cached;
        const last = { input_tokens: input, cached_input_tokens: cached, output_tokens: u.output_tokens || 0 };
        last.total_tokens = last.input_tokens + last.output_tokens;
        const total = (this.usage && this.usage.total) || { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 };
        for (const k of Object.keys(last)) total[k] += last[k];
        this.usage = { total, last, t };
      }
      for (const b of blocks) {
        if (b.type === 'text' && b.text) this._push({ kind: 'say', t, text: clip(b.text) });
        else if (b.type === 'thinking' && b.thinking) this._push({ kind: 'think', t, text: clip(b.thinking) });
        else if (b.type === 'tool_use') this._push({ kind: 'code', t, call: b.id, name: b.name, code: clip(JSON.stringify(b.input)) });
      }
      return;
    }
    for (const b of blocks) {
      if (b.type === 'tool_result') this._push({ kind: 'out', t, call: b.tool_use_id, text: clip(joinContent(b.content)) });
      else if (b.type === 'text' && b.text && !row.isMeta) this._push({ kind: 'user', t, text: clip(b.text) });
    }
  }

  // ---------------------------------------------------------------- summary

  status() {
    const file = path.join(this.dir, 'commands.jsonl');
    const mtime = fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0;
    const result = readJson(path.join(this.dir, 'result.json'));
    const meta = readJson(path.join(this.dir, 'meta.json')) || {};
    const live = !!this.container || (Date.now() - mtime < LIVE_WINDOW_MS && !fs.existsSync(path.join(this.dir, 'codex_sessions')) && !fs.existsSync(path.join(this.dir, 'claude_sessions')));
    return {
      live, source: this.source || null, total: this.total, replayed: this.frames.length,
      catchingUp: this.frames.length < this.total, error: this.error,
      seed: this.game ? this.game.seed : null,
      meta: { model: meta.model, target: meta.target_floor, seed: meta.seed, started: meta.started_utc },
      agent: this.agent, usage: this.usage, rate: this.rate,
      result: result ? {
        max_floor: result.max_floor, won: result.won, hp: result.hp, atk: result.atk, def: result.def,
        gold: result.gold, valid: result.valid, route_len: result.route_len, scored: result.scored,
      } : null,
    };
  }
}

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p)); else out.push(p);
  }
  return out;
}

function listSessions() {
  if (!fs.existsSync(opt.runs)) return [];
  const out = [];
  for (const e of fs.readdirSync(opt.runs, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const dir = path.join(opt.runs, e.name);
    const log = path.join(dir, 'commands.jsonl');
    if (!fs.existsSync(log)) continue;
    const st = fs.statSync(log);
    const meta = readJson(path.join(dir, 'meta.json')) || {};
    const raw = fs.readFileSync(log, 'utf8').trimEnd();
    const lines = raw ? raw.split('\n') : [];
    let last = {};
    try { last = JSON.parse(lines[lines.length - 1] || '{}'); } catch (e) { last = {}; }
    out.push({
      id: e.name, mtime: st.mtimeMs, commands: lines.length, floor: last.floor || null,
      model: meta.model || null, target: meta.target_floor || null,
      live: Date.now() - st.mtimeMs < LIVE_WINDOW_MS && !fs.existsSync(path.join(dir, 'result.json')),
      finished: fs.existsSync(path.join(dir, 'result.json')),
    });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

const trackers = new Map();
function tracker(id) {
  if (!/^[\w.-]+$/.test(id) || !fs.existsSync(path.join(opt.runs, id))) return null;
  if (!trackers.has(id)) {
    // An engine per tracked session is not free; keep the three most recently opened.
    while (trackers.size >= 3) trackers.delete(trackers.keys().next().value);
    trackers.set(id, new Tracker(id));
  }
  return trackers.get(id);
}

function send(res, code, body, type, cache) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, { 'content-type': type || 'application/json; charset=utf-8', 'cache-control': cache || 'no-store' });
  res.end(data);
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2',
};

/** The original game, exactly as shipped, for the page to run. Local only, like everything here. */
function serveTower(res, rel) {
  let name;
  try { name = decodeURIComponent(rel); } catch (e) { return send(res, 400, { error: 'bad path' }); }
  let file = path.join(opt.tower, path.posix.normalize('/' + name));
  if (file !== opt.tower && !file.startsWith(opt.tower + path.sep)) return send(res, 403, { error: 'outside the tower' });
  let st = null;
  try { st = fs.statSync(file); } catch (e) { st = null; }
  if (st && st.isDirectory()) {
    file = path.join(file, 'index.html');
    try { st = fs.statSync(file); } catch (e) { st = null; }
  }
  if (!st || !st.isFile()) return send(res, 404, { error: 'not in the tower: ' + name });
  res.writeHead(200, {
    'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'content-length': st.size, 'cache-control': 'private, max-age=3600',
  });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'index.html')), 'text/html; charset=utf-8');
    }
    if (url.pathname === '/driver.js') {
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'driver.js')), 'text/javascript; charset=utf-8');
    }
    if (url.pathname.startsWith('/tower/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'read only' });
      return serveTower(res, url.pathname.slice('/tower/'.length));
    }
    if (url.pathname === '/api/sessions') return send(res, 200, listSessions());
    const sv = /^\/api\/session\/([^/]+)\/save$/.exec(url.pathname);
    if (sv) {
      const tr = tracker(decodeURIComponent(sv[1]));
      const blob = tr && tr.saves.get(url.searchParams.get('k') || '');
      // A tracker that was dropped and reopened has to replay before it has its saves again.
      if (!blob) return send(res, 404, { error: 'no such save (yet)' });
      return send(res, 200, zlib.inflateRawSync(blob), 'application/json; charset=utf-8', 'private, max-age=3600');
    }
    const m = /^\/api\/session\/([^/]+)\/poll$/.exec(url.pathname);
    if (m) {
      const tr = tracker(decodeURIComponent(m[1]));
      if (!tr) return send(res, 404, { error: 'no such session' });
      await tr.update();
      const f = Math.max(0, Number(url.searchParams.get('f')) || 0);
      const e = Math.max(0, Number(url.searchParams.get('e')) || 0);
      return send(res, 200, {
        id: tr.id, status: tr.status(), frames: tr.frames.slice(f, f + 400), events: tr.events.slice(e, e + 1500),
        frameCount: tr.frames.length, eventCount: tr.events.length,
      });
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: String(e && e.stack || e) });
  }
});

server.listen(opt.port, '127.0.0.1', () => {
  console.log('mota-bench viewer on http://localhost:' + opt.port + '  (runs: ' + opt.runs + ')');
});
