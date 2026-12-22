#!/usr/bin/env node
'use strict';
/**
 * Turn a recorded route into a walkthrough: what the player did on each floor visit, in
 * order, with the hero's numbers along the way. The walkthrough is what the hint giver
 * reads (see mota_bench/hints.py); it is derived from game content, so it goes under
 * vendor/ and is never committed.
 *
 *   node engine/guide.js --route runs/x/state.json [--out vendor/guide/51.md] [--current]
 *
 * The route file is any JSON with {seed, route}. Given a session's state.json it uses the
 * furthest point the session reached, like the referee; --current uses where it stopped.
 */
const fs = require('fs');
const path = require('path');
const { Session } = require('./session');
const view = require('./view');

const DOORS = { yellowDoor: 'yellow door', blueDoor: 'blue door', redDoor: 'red door', greenDoor: 'green door',
  specialDoor: 'special door', steelDoor: 'steel door' };
const KEYS = new Set(['yellowKey', 'blueKey', 'redKey', 'greenKey', 'steelKey']);

function fmtDelta(d) {
  const parts = [];
  for (const k of ['hp', 'atk', 'def', 'money']) {
    if (d && d[k]) parts.push((k === 'money' ? 'gold' : k) + ' ' + (d[k] > 0 ? '+' : '') + d[k]);
  }
  return parts.length ? ' ' + parts.join(' ') : '';
}

function stats(core) {
  const h = core.status.hero;
  return 'hp ' + h.hp + ' atk ' + h.atk + ' def ' + h.def + ' gold ' + h.money;
}

function clean(text, max) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/** Fold runs of the same thing: "fought 骷髅人 x3 at (1,2) (1,3) (1,4): hp -30". */
function fold(items) {
  const out = [];
  for (const it of items) {
    const last = out[out.length - 1];
    if (last && last.key === it.key && it.key) {
      last.at.push(it.at);
      for (const k of Object.keys(it.delta || {})) last.delta[k] = (last.delta[k] || 0) + it.delta[k];
    } else {
      out.push({ key: it.key, head: it.head, at: it.at ? [it.at] : [], delta: Object.assign({}, it.delta), text: it.text });
    }
  }
  return out.map((o) => {
    if (!o.key) return o.text;
    const n = o.at.length;
    return o.head + (n > 1 ? ' x' + n : '') + (n ? ' at ' + o.at.join(' ') : '') + fmtDelta(o.delta);
  });
}

async function build(towerDir, seed, route) {
  const s = await Session.open(towerDir);
  s.newGame(seed, []);
  const core = s.core;
  const visits = [];
  let cur = null;
  const firstSeen = {};
  const gear = [];
  const open = (floorId, index) => {
    cur = { floor: floorId, from: index, enter: stats(core), items: [] };
    visits.push(cur);
    if (!(floorId in firstSeen)) firstSeen[floorId] = { index, stats: stats(core) };
  };
  open(core.status.floorId, 0);
  let failed = null;
  for (let i = 0; i < route.length; i++) {
    const action = String(route[i]);
    const pending = s.pending;
    const m = /^choices:(\d+)$/.exec(action);
    if (m && pending && pending.options) {
      const o = pending.options.find((x) => String(x.index) === m[1]);
      cur.items.push({ text: 'chose "' + clean(o ? o.text : m[1], 40) + '"' + (pending.text ? ' (asked: ' + clean(pending.text, 60) + ')' : '') });
    }
    const before = core.status.hero.hp;
    const r = s.feed([action]);
    if (!r.ok) { failed = { index: i, action }; break; }
    for (const e of r.events || []) {
      if (e.type === 'floor') {
        cur.to = i; cur.leave = stats(core);
        open(e.floorId, i + 1);
      } else if (e.type === 'battle') {
        cur.items.push({ key: 'b:' + e.id, head: 'fought ' + e.name, at: '(' + e.x + ',' + e.y + ')', delta: e.delta });
      } else if (e.type === 'item') {
        const at = e.x == null ? null : '(' + e.x + ',' + e.y + ')';
        cur.items.push({ key: 'i:' + e.id, head: 'got ' + e.name, at, delta: e.delta });
        const cls = (core.material.items[e.id] || {}).cls;
        if (!KEYS.has(e.id) && (cls === 'equips' || cls === 'tools' || cls === 'constants')) {
          gear.push(e.name + ' on ' + cur.floor + (at ? ' ' + at : '') + ' (action ' + (i + 1) + ')');
        }
      } else if (e.type === 'door') {
        cur.items.push({ key: 'd:' + e.id, head: 'opened ' + (DOORS[e.id] || e.id), at: '(' + e.x + ',' + e.y + ')', delta: {} });
      } else if (e.type === 'use') {
        cur.items.push({ text: 'used ' + e.name });
      } else if (e.type === 'text') {
        cur.items.push({ text: 'said: "' + clean(e.text, 110) + '"' });
      } else if (e.type === 'tip' && !/^(你得到|获得|你的.{2,4}增加)/.test(e.text)) {
        cur.items.push({ text: 'game: ' + clean(e.text, 80) });
      }
    }
    // A change nobody announced (a trap, a shop, a blessing) still belongs in the story.
    const after = core.status.hero.hp;
    if (m && after !== before) cur.items.push({ text: 'after that choice: ' + stats(core) });
    if (s.over) break;
  }
  cur.to = core.status.route.length; cur.leave = stats(core);
  return { s, visits, firstSeen, gear, failed };
}

function render(meta, built) {
  const { s, visits, firstSeen, gear, failed } = built;
  const core = s.core;
  const out = [];
  const won = !!(s.over && s.over.won);
  out.push('# Walkthrough of the 50-floor tower, taken from a recorded game');
  out.push('');
  out.push('Source: ' + meta.source + ' (' + meta.actions + ' actions).');
  out.push(won
    ? 'This game cleared the tower with ' + s.over.hp + ' hp left (' + s.over.ending + ').'
    : 'This game did NOT clear the tower. It ends on ' + core.status.floorId + ' with ' + stats(core) +
      '. Treat it as one player\'s route up to that point, not as a proven solution.');
  if (failed) out.push('The recording stops being playable at action ' + (failed.index + 1) + ' (' + failed.action + ').');
  out.push('Coordinates are (x,y) from the top-left corner of the floor, as in the game\'s own display.');
  out.push('');
  out.push('## First arrival on each floor');
  out.push('');
  const floors = Object.keys(firstSeen).sort((a, b) => firstSeen[a].index - firstSeen[b].index);
  for (const f of floors) out.push('- ' + f + ': action ' + firstSeen[f].index + ', ' + firstSeen[f].stats);
  out.push('');
  out.push('## Equipment and tools, in the order they were picked up');
  out.push('');
  for (const g of gear) out.push('- ' + g);
  out.push('');
  out.push('## Floor by floor, in the order played');
  out.push('');
  let n = 0;
  for (const v of visits) {
    const lines = fold(v.items);
    if (!lines.length && v.to - v.from <= 1) continue; // passing through
    n++;
    out.push('### ' + n + '. ' + v.floor + '  (actions ' + v.from + '-' + v.to + ')  in: ' + v.enter);
    for (const l of lines) out.push('- ' + l);
    out.push('- out: ' + v.leave);
    out.push('');
  }
  return out.join('\n') + '\n';
}

async function main() {
  const args = process.argv.slice(2);
  const opt = { tower: path.resolve(__dirname, '..', 'vendor', '51'), out: null };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--tower') opt.tower = args[++i];
    else if (args[i] === '--route') opt.route = args[++i];
    else if (args[i] === '--out') opt.out = args[++i];
    else if (args[i] === '--current') opt.current = true;
  }
  if (!opt.route) { console.error('usage: guide.js --route FILE [--out FILE] [--tower DIR] [--current]'); process.exit(2); }
  const data = JSON.parse(fs.readFileSync(opt.route, 'utf8'));
  if (!Array.isArray(data.route) || typeof data.seed !== 'number') throw new Error('route file needs {seed, route}');
  const useBest = !opt.current && data.best && Array.isArray(data.best.route);
  const route = useBest ? data.best.route : data.route;
  const built = await build(path.resolve(opt.tower), data.seed, route);
  const text = render({ source: path.basename(path.dirname(path.resolve(opt.route))) + '/' + path.basename(opt.route), actions: route.length }, built);
  if (opt.out) {
    fs.mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true });
    fs.writeFileSync(opt.out, text);
    console.error('wrote ' + opt.out + ' (' + text.length + ' characters, cleared: ' + !!(built.s.over && built.s.over.won) + ')');
  } else process.stdout.write(text);
}

if (require.main === module) {
  main().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
}

module.exports = { build, render };
