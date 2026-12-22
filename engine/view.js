'use strict';
/**
 * Turns engine state into what a player sees, as data and as text.
 *
 * Parity rule: show what the official game shows on screen, no more. Monster stats,
 * damage numbers and item values appear only once the hero owns the monster manual
 * (the game itself draws nothing without it). Tiles that the game renders as plain
 * floor or plain wall are rendered that way here, even when they are something else.
 */
const { cleanText } = require('./session');

const WALL_IDS = new Set([
  'yellowWall', 'whiteWall', 'blueWall', 'yellowWall2', 'blueWall2', 'blockWall', 'grayWall',
  'unbreakableWall', // the game draws it as an ordinary wall
]);
// The tower's plugin draws these as nothing at all in play mode.
const INVISIBLE_IDS = new Set(['airwall', 'whiteWall2', 'flower', 'fire', 'none']);
const FIXED = {
  yellowDoor: ['yD', 'yellow door'], blueDoor: ['bD', 'blue door'], redDoor: ['rD', 'red door'],
  greenDoor: ['gD', 'green door'], steelDoor: ['iD', 'iron door'], specialDoor: ['XD', 'sealed door (no key opens it)'],
  yellowKey: ['yK', 'yellow key'], blueKey: ['bK', 'blue key'], redKey: ['rK', 'red key'],
  greenKey: ['gK', 'green key'], steelKey: ['iK', 'iron key'],
  redPotion: ['rP', 'red potion'], bluePotion: ['bP', 'blue potion'], yellowPotion: ['yP', 'yellow potion'],
  greenPotion: ['gP', 'green potion'],
  redGem: ['rG', 'red gem'], blueGem: ['bG', 'blue gem'], greenGem: ['gG', 'green gem'], yellowGem: ['yG', 'yellow gem'],
  upFloor: ['UP', 'stairs up'], downFloor: ['DN', 'stairs down'],
  lava: ['~~', 'lava'], star: ['**', 'starry void'], water: ['~w', 'water'], blueWater: ['~w', 'water'],
  'blueShop-left': ['S[', 'altar, left part'], 'blueShop-right': [']S', 'altar, right part'],
  'pinkShop-left': ['S[', 'altar, left part'], 'pinkShop-right': [']S', 'altar, right part'],
  lavaNet: ['xx', 'lava net'], poisonNet: ['xx', 'poison net'], weakNet: ['xx', 'weak net'], curseNet: ['xx', 'curse net'],
  portal: ['OO', 'portal'], starPortal: ['OO', 'portal'], upPortal: ['OO', 'portal'], downPortal: ['OO', 'portal'],
  leftPortal: ['OO', 'portal'], rightPortal: ['OO', 'portal'],
  arrowUp: ['^^', 'one-way arrow up'], arrowDown: ['vv', 'one-way arrow down'],
  arrowLeft: ['<<', 'one-way arrow left'], arrowRight: ['>>', 'one-way arrow right'],
  ice: ['ic', 'ice'], box: ['bx', 'box'], boxed: ['bx', 'box on target'], switch: ['sw', 'switch'],
};
const STAT_BY_COLOR = {
  '#FF7A7A': 'atk', '#00E6F1': 'def', '#6EFF83': 'mdef', '#A4FF00': 'hp', '#F9FF00': 'hpmax', '#c66': 'mana',
};
const SEQ = '123456789abcdefghijklmnopqrstuvwxyz';
const HIDDEN_ITEMS = new Set(['I300', 'I333']);

/**
 * Gives every monster type, character and special item on a floor a two-character code
 * that never changes for the rest of the session, so an agent's notes stay valid after
 * monsters die. `registry` is plain data and is persisted with the session.
 */
class Namer {
  constructor(core, registry) {
    this.core = core;
    this.registry = registry || {};
  }
  _slot(floorId, kind) {
    const f = (this.registry[floorId] = this.registry[floorId] || {});
    return (f[kind] = f[kind] || {});
  }
  _code(floorId, kind, key, prefix) {
    const slot = this._slot(floorId, kind);
    if (!slot[key]) slot[key] = prefix + SEQ[Object.keys(slot).length % SEQ.length];
    return slot[key];
  }
  /** @returns {{code: string, label: string, kind: string}|null} null when the tile is not drawn */
  name(floorId, block) {
    const core = this.core;
    const id = block.event.id, cls = block.event.cls || '';
    if (INVISIBLE_IDS.has(id)) return null;
    if (WALL_IDS.has(id)) return { code: '##', label: 'wall', kind: 'wall' };
    if (id === 'fakeWall' || id === 'fakeWall2') {
      if (core.getFlag('额外功能开关', false)) return { code: '#?', label: 'wall drawn in a different colour', kind: 'oddwall' };
      return { code: '##', label: 'wall', kind: 'wall' };
    }
    if (cls.indexOf('enemy') === 0) {
      const def = core.material.enemys[id] || {};
      return { code: this._code(floorId, 'enemy', id, 'M'), label: def.name || id, kind: 'enemy' };
    }
    if (FIXED[id]) return { code: FIXED[id][0], label: FIXED[id][1], kind: cls === 'items' ? 'item' : 'fixed' };
    if (cls === 'items') {
      const def = core.material.items[id] || {};
      return { code: this._code(floorId, 'item', id, 'I'), label: (def.name || id) + ' [' + id + ']', kind: 'item' };
    }
    if (cls === 'npcs' || cls === 'npc48') {
      const key = id + '@' + block.x + ',' + block.y;
      return { code: this._code(floorId, 'npc', key, 'N'), label: block.event.name || id, kind: 'npc' };
    }
    return {
      code: this._code(floorId, 'odd', id, '?'),
      label: 'unrecognised tile ' + id + (block.event.noPass ? ' (blocks movement)' : ''), kind: 'odd',
    };
  }
}

function hasBook(core) { return !!core.hasItem('book'); }

function heroInfo(core) {
  const h = core.status.hero;
  const items = [];
  const keys = {};
  for (const cls of ['tools', 'constants', 'equips']) {
    const bag = (h.items && h.items[cls]) || {};
    for (const id of Object.keys(bag)) {
      if (!bag[id]) continue;
      if (/Key$/.test(id) && cls === 'tools' && id !== 'bigKey') { keys[id] = bag[id]; continue; }
      if (HIDDEN_ITEMS.has(id)) continue; // menu shortcuts of the original UI, not game items
      const def = core.material.items[id] || {};
      let text = '';
      try { text = cleanText(core.replaceText(def.text || '')); } catch (e) { text = ''; }
      items.push({ id, name: def.name || id, cls, count: bag[id], text });
    }
  }
  const status = [];
  for (const f of ['poison', 'weak', 'curse']) if (core.hasFlag(f)) status.push(f);
  return {
    x: h.loc.x, y: h.loc.y, direction: h.loc.direction,
    hp: h.hp, atk: h.atk, def: h.def, mdef: h.mdef, money: h.money, exp: h.exp, lv: h.lv,
    keys: { yellow: keys.yellowKey || 0, blue: keys.blueKey || 0, red: keys.redKey || 0,
      green: keys.greenKey || 0, iron: keys.steelKey || 0 },
    items, status,
  };
}

function visitedFloors(core) {
  const v = core.getFlag('__visited__', {}) || {};
  return core.floorIds.filter((id) => v[id]);
}

function visibleBlocks(core, floorId) {
  const floor = core.status.maps[floorId];
  core.extractBlocks(floorId);
  return floor.blocks.filter((b) => b && !b.disable && b.event &&
    b.x >= 0 && b.y >= 0 && b.x < floor.width && b.y < floor.height)
    .slice().sort((a, b) => (a.y - b.y) || (a.x - b.x));
}

/**
 * Item values exactly as the game's own overlay computes them (needs the manual).
 *
 * The overlay points the current floor's item ratio at the floor being looked at, swaps
 * in a copy of the hero and applies every item to it. When it finishes it puts the ratio
 * back and leaves a fresh copy of the hero in place, which is what the game itself does
 * on every status update, so that is left alone. When it stops half way it puts nothing
 * back, and the hero then picks up items on his own floor at another floor's ratio.
 */
function itemValues(core, floorId) {
  const out = {};
  if (!core.plugin || typeof core.plugin.getItemDetail !== 'function') return out;
  // After a load the other floors have no blocks until somebody asks for them, and the
  // overlay does not ask: that is where it used to stop half way.
  core.extractBlocks(floorId);
  const dmg = core.status.damage;
  const saved = dmg.data;
  const here = core.status.thisMap;
  const ratio = here ? here.ratio : undefined;
  const hero = core.status.hero;
  dmg.data = [];
  try {
    core.plugin.getItemDetail(floorId);
    for (const d of dmg.data) {
      const x = Math.floor(d.px / 32), y = Math.floor(d.py / 32);
      const stat = STAT_BY_COLOR[d.color] || 'other';
      (out[x + ',' + y] = out[x + ',' + y] || []).push(stat + ' ' + (/^[+-]/.test(String(d.text)) ? '' : '+') + d.text);
    }
  } catch (e) {
    // Display only, but undo what the overlay had got to.
    if (here) here.ratio = ratio;
    core.status.hero = hero;
  } finally {
    dmg.data = saved;
  }
  return out;
}

/** The monster manual for a floor, keyed by monster id; null without the manual. */
function manualFor(core, floorId) {
  if (!hasBook(core)) return null;
  const out = {};
  let list = [];
  try { list = core.enemys.getCurrentEnemys(floorId); } catch (e) { list = []; }
  const hp = core.status.hero.hp;
  for (const e of list) {
    if (out[e.id]) { out[e.id].varies = true; continue; }
    out[e.id] = {
      name: e.name, hp: e.hp, atk: e.atk, def: e.def, money: e.money, exp: e.exp,
      special: (e.specialText || []).map((t) => cleanText(t)),
      damage: e.damage == null ? null : e.damage,
      canFight: e.damage != null && e.damage < hp,
      critical: e.critical, criticalDamage: e.criticalDamage, defDamage: e.defDamage,
    };
  }
  return out;
}

function exportView(session, floorId, namer) {
  const core = session.core;
  namer = namer || new Namer(core, {});
  const current = core.status.floorId;
  floorId = floorId || current;
  if (core.floorIds.indexOf(floorId) < 0) return { error: 'no such floor: ' + floorId };
  if (floorId !== current && !core.hasVisitedFloor(floorId)) {
    return { error: 'you have not been to ' + floorId + ' yet, so you cannot see it' };
  }
  const floor = core.status.maps[floorId];
  const W = floor.width, H = floor.height;
  const book = hasBook(core);
  const hero = heroInfo(core);
  const grid = [];
  for (let y = 0; y < H; y++) { const row = []; for (let x = 0; x < W; x++) row.push('..'); grid.push(row); }
  const legend = new Map();
  const values = book ? itemValues(core, floorId) : {};
  const enemyLocs = {}, enemyCodes = {}, npcs = [], items = [];

  for (const b of visibleBlocks(core, floorId)) {
    const n = namer.name(floorId, b);
    if (n === null) continue;
    grid[b.y][b.x] = n.code;
    if (n.kind === 'enemy') {
      enemyCodes[b.event.id] = n.code;
      (enemyLocs[b.event.id] = enemyLocs[b.event.id] || []).push([b.x, b.y]);
    } else if (n.kind === 'npc') {
      npcs.push({ code: n.code, id: b.event.id, name: n.label, x: b.x, y: b.y });
    } else if (n.kind !== 'wall') {
      if (!legend.has(n.code)) legend.set(n.code, n.label);
      if (n.kind === 'item') {
        const v = values[b.x + ',' + b.y];
        items.push({ id: b.event.id, x: b.x, y: b.y, code: n.code, value: v ? v.join(', ') : null });
      }
    }
  }
  if (floorId === current && hero.y >= 0 && hero.y < H && hero.x >= 0 && hero.x < W) grid[hero.y][hero.x] = '@@';

  const manual = manualFor(core, floorId);
  const enemies = Object.keys(enemyCodes).map((id) => {
    const def = core.material.enemys[id] || {};
    const entry = { code: enemyCodes[id], id, name: def.name || id, locs: enemyLocs[id] };
    if (manual && manual[id]) Object.assign(entry, manual[id]);
    return entry;
  }).sort((a, b) => (a.code < b.code ? -1 : 1));

  // extra damage on cells (zones, pincers), as the game overlays it
  const hazards = [];
  if (book && floorId === current && core.status.checkBlock && core.status.checkBlock.damage) {
    const dm = core.status.checkBlock.damage;
    for (const k of Object.keys(dm)) {
      if (!dm[k]) continue;
      const xy = k.split(',');
      hazards.push({ x: Number(xy[0]), y: Number(xy[1]), damage: dm[k] });
    }
  }

  return {
    floorId, title: floor.title || floorId, current: floorId === current, width: W, height: H,
    hero, hasManual: book, grid, legend: Array.from(legend, ([code, text]) => ({ code, text })),
    enemies, npcs, items, hazards,
    visited: visitedFloors(core), routeLen: core.status.route.length,
    pending: session.pending, over: session.over,
  };
}

function fmtLocs(locs) { return locs.map((p) => '(' + p[0] + ',' + p[1] + ')').join(' '); }

function renderHero(v) {
  const h = v.hero;
  const lines = [];
  lines.push('you: ' + (v.current ? '' : 'on another floor, ') + 'at (' + h.x + ',' + h.y + ') facing ' + h.direction +
    '   hp ' + h.hp + '  atk ' + h.atk + '  def ' + h.def + (h.mdef ? '  mdef ' + h.mdef : '') + '  gold ' + h.money +
    (h.status.length ? '   status: ' + h.status.join(', ') : ''));
  let keys = 'keys: yellow ' + h.keys.yellow + '  blue ' + h.keys.blue + '  red ' + h.keys.red;
  if (h.keys.green) keys += '  green ' + h.keys.green;
  if (h.keys.iron) keys += '  iron ' + h.keys.iron;
  lines.push(keys);
  if (h.items.length) {
    lines.push('items: ' + h.items.map((i) => i.name + ' [' + i.id + ']' + (i.count > 1 ? ' x' + i.count : '')).join(', '));
  }
  return lines;
}

function renderPending(p) {
  if (!p) return [];
  const lines = [];
  if (p.kind === 'choices' || p.kind === 'confirm') {
    lines.push('WAITING FOR YOUR CHOICE' + (p.text ? ': ' + p.text : ''));
    for (const o of p.options) lines.push('  [' + o.index + '] ' + o.text + (o.enabled ? '' : '   (not available)'));
    lines.push('answer with pick:<number>');
  } else if (p.kind === 'number') {
    lines.push('WAITING FOR A NUMBER' + (p.text ? ': ' + p.text : ''));
    lines.push('answer with num:<number>');
  } else if (p.kind === 'text') {
    lines.push('WAITING FOR TEXT' + (p.text ? ': ' + p.text : ''));
  } else {
    lines.push('WAITING: ' + p.text + '   (answer with key:<keycode>)');
  }
  return lines;
}

function enemyLine(e, withLocs) {
  let line = '  ' + e.code + ' ' + e.name;
  if (e.hp === undefined) return line + (withLocs ? '   at ' + fmtLocs(e.locs) : '');
  line += '  hp ' + e.hp + '  atk ' + e.atk + '  def ' + e.def + '  gold ' + e.money;
  if (e.special && e.special.length) line += '  [' + e.special.join(', ') + ']';
  if (e.damage == null) line += '   cannot fight: your attack does not get through';
  else if (!e.canFight) line += '   lose ' + e.damage + ' hp, more than you have: cannot fight';
  else line += '   lose ' + e.damage + ' hp';
  if (e.critical && e.criticalDamage) line += '   (atk +' + e.critical + ' would save ' + e.criticalDamage + ')';
  if (e.defDamage && e.defDamage !== '???') line += '   (def +1 would save ' + e.defDamage + ')';
  if (e.varies) line += '   (varies by position)';
  if (withLocs) line += '   at ' + fmtLocs(e.locs);
  return line;
}

function renderView(v) {
  if (v.error) return v.error;
  const out = [];
  out.push('floor ' + v.floorId + '  ' + v.title + (v.current ? '' : '   (viewing a floor you are not on)'));
  out.push(...renderHero(v));
  let head = '    ';
  for (let x = 0; x < v.width; x++) head += String(x).padStart(2, ' ') + ' ';
  out.push(head.replace(/\s+$/, ''));
  for (let y = 0; y < v.height; y++) out.push(String(y).padStart(2, ' ') + '  ' + v.grid[y].join(' '));
  const base = ['## wall', '.. floor'];
  if (v.current) base.push('@@ you');
  out.push('legend: ' + base.concat(v.legend.map((l) => l.code + ' ' + l.text)).join('   '));
  if (v.items.some((i) => i.value)) {
    const seen = new Set(), parts = [];
    for (const i of v.items) {
      if (!i.value) continue;
      const key = i.code + '|' + i.value;
      if (seen.has(key)) continue;
      seen.add(key);
      parts.push(i.code + ' gives ' + i.value);
    }
    out.push('item values on this floor: ' + parts.join('   '));
  }
  if (v.enemies.length) {
    out.push(v.hasManual ? 'monsters on this floor (cost if you fight now):'
      : 'monsters on this floor (no monster manual yet, so their stats are not shown):');
    for (const e of v.enemies) out.push(enemyLine(e, true));
  }
  if (v.npcs.length) {
    out.push('characters: ' + v.npcs.map((n) => n.code + ' ' + n.name + ' (' + n.x + ',' + n.y + ')').join('   '));
  }
  if (v.hazards.length) {
    out.push('cells that hurt when you step on them: ' + v.hazards.map((h) => '(' + h.x + ',' + h.y + ') -' + h.damage).join(' '));
  }
  out.push('floors visited: ' + v.visited.join(' ') + '   route: ' + v.routeLen + ' actions');
  if (v.over) out.push(v.over.won ? '*** YOU WON ***  ending: ' + (v.over.ending || '') : '*** GAME OVER ***');
  out.push(...renderPending(v.pending));
  return out.join('\n');
}

/** Light state used for the before/after comparison of a command. */
function exportBrief(session, namer) {
  const core = session.core;
  const floorId = core.status.floorId;
  const blocks = {};
  for (const b of visibleBlocks(core, floorId)) {
    const n = namer.name(floorId, b);
    if (n === null) continue;
    blocks[b.x + ',' + b.y] = { id: b.event.id, code: n.code, label: n.label, kind: n.kind };
  }
  return { floorId, hero: heroInfo(core), blocks, manual: manualFor(core, floorId) };
}

module.exports = {
  Namer, exportView, renderView, renderPending, renderHero, exportBrief, heroInfo, visitedFloors,
  manualFor, enemyLine, fmtLocs,
};
