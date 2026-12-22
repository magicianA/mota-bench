'use strict';
/**
 * The player-facing front end: parses commands, runs them through a Session, and
 * describes the outcome as text. This is the whole interface an agent gets, whether
 * it arrives as a shell command, a tool call or an MCP call.
 *
 *   show [floor]     full view of the current floor, or of a floor already visited
 *   <actions...>     u d l r (may be run together: uurrd), g<x>,<y> teleport,
 *                    use:<item>, fly:<floor>, pick:<n>, num:<n>, face:<u|d|l|r>
 *   undo [n]         take back the last n actions
 *   save <name> / load <name> / saves
 *   restart          back to the start of the game
 *   status           one-line summary
 */
const fs = require('fs');
const path = require('path');
const { Session, EngineError } = require('./session');
const view = require('./view');

// The two choices the official tower asks at the very start, fixed for the benchmark:
// no Flash-era glitches (the "pure" edition) and no easy mode.
const DEFAULT_PREFIX = ['choices:1', 'choices:1'];
const DEFAULT_SEED = 20260101;
const STATE_VERSION = 1;
// How commands are carried out. A session keeps the rules it started with, so that its
// command log replays to the same states later.
//   1  every action of a command is played, whatever earlier ones set off
//   2  an action that makes somebody speak ends the command there
const RULES = 2;
const DIRS = { u: 'up', d: 'down', l: 'left', r: 'right' };
const STEP = { up: [0, -1, 'u'], down: [0, 1, 'd'], left: [-1, 0, 'l'], right: [1, 0, 'r'] };
// Items that only open a menu in the original game. Their function is covered here by
// `show`, by fly:<floor> and by the harness's own settings, which the benchmark fixes.
const MENU_ITEMS = {
  I300: 'it opens the original game\'s help menu, which this interface does not have',
  I333: 'it opens a settings menu of the original game; the settings are fixed here',
  book: 'the monster manual is already built into "show"',
  fly: 'to fly, use fly:<floor number>',
  wand: 'it replays past conversations; keep your own notes instead',
};
const HIDDEN_ITEMS = new Set(['I300', 'I333']);
const DOOR_NAMES = {
  yellowDoor: 'yellow door', blueDoor: 'blue door', redDoor: 'red door', greenDoor: 'green door',
  steelDoor: 'iron door', specialDoor: 'sealed door',
};

class Game {
  constructor(session, opts) {
    this.s = session;
    this.core = session.core;
    this.stateDir = opts.stateDir || null;
    this.seed = opts.seed == null ? DEFAULT_SEED : opts.seed;
    this.prefix = opts.prefix || DEFAULT_PREFIX;
    this.rules = opts.rules == null ? RULES : opts.rules;
    this.namer = new view.Namer(session.core, {});
    this.saves = {};          // name -> {route, snap}
    this.best = null;         // the furthest point the session has ever reached (see _updateBest)
    this.commands = 0;
    this.startedAt = Date.now();
  }

  /**
   * @param {{tower: string, stateDir?: string, seed?: number, prefix?: string[]}} opts
   * If stateDir holds a session, it is resumed; the route on disk is the source of truth.
   */
  static async open(opts) {
    const session = await Session.open(opts.tower, { echoConsole: !!opts.echoConsole });
    const game = new Game(session, opts);
    game._start();
    return game;
  }

  // ------------------------------------------------------------------ persistence

  _file(name) { return path.join(this.stateDir, name); }

  _start() {
    let st = null;
    if (this.stateDir) {
      fs.mkdirSync(this.stateDir, { recursive: true });
      if (fs.existsSync(this._file('state.json'))) st = JSON.parse(fs.readFileSync(this._file('state.json'), 'utf8'));
    }
    if (st) {
      if (st.version !== STATE_VERSION) throw new Error('state.json has an unknown version');
      this.seed = st.seed; this.prefix = st.prefix; this.rules = st.rules || 1;
      this.namer.registry = st.registry || {};
      this.commands = st.commands || 0;
      this.best = st.best || null;
      this.s.seed = this.seed;
      for (const name of Object.keys(st.saves || {})) {
        const snap = this._readSnap('save-' + encodeURIComponent(name) + '.json');
        this.saves[name] = { route: st.saves[name].route, snap };
        if (st.saves[name].best !== undefined) this.saves[name].best = st.saves[name].best;
        this.s.adopt(snap);
      }
      this.s.adopt(this._readSnap('latest.json'));
      this.s._rebuild(st.route);
      this.resumed = true;
      this._updateBest();
    } else {
      this.s.newGame(this.seed);
      const r = this.s.feed(this.prefix);
      if (!r.ok || this.s.pending) throw new EngineError('the fixed opening choices were not accepted: ' + JSON.stringify(r));
      this._updateBest();
      this._persist();
    }
  }

  _readSnap(name) {
    if (!this.stateDir) return null;
    try { return JSON.parse(fs.readFileSync(this._file(name), 'utf8')); } catch (e) { return null; }
  }

  _writeAtomic(name, text) {
    const tmp = this._file(name + '.tmp');
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, this._file(name));
  }

  _persist() {
    if (!this.stateDir) return;
    const saves = {};
    for (const name of Object.keys(this.saves)) {
      saves[name] = { route: this.saves[name].route };
      if (this.saves[name].best !== undefined) saves[name].best = this.saves[name].best;
    }
    this._writeAtomic('state.json', JSON.stringify({
      version: STATE_VERSION, rules: this.rules, seed: this.seed, prefix: this.prefix, route: this.s.route,
      registry: this.namer.registry, saves, commands: this.commands, best: this.best,
    }));
    const snap = this.s.snapshot();
    if (snap) this._writeAtomic('latest.json', JSON.stringify(snap));
  }

  /** A command the game played without recording all of it. Rare, and worth keeping. */
  _logFault(line, detail) {
    if (!this.stateDir) return;
    const h = this.core.status.hero;
    try {
      fs.appendFileSync(this._file('faults.jsonl'), JSON.stringify({
        n: this.commands + 1, t: Date.now(), line, detail,
        floor: this.core.status.floorId, routeLen: this.s.route.length,
        hp: h.hp, atk: h.atk, def: h.def, money: h.money,
      }) + '\n');
    } catch (e) { /* a lost note must not end the game */ }
  }

  _logCommand(line, result) {
    this.commands++;
    if (!this.stateDir) return;
    const h = this.core.status.hero;
    fs.appendFileSync(this._file('commands.jsonl'), JSON.stringify({
      n: this.commands, t: Date.now(), line, ok: result.ok, routeLen: this.s.route.length,
      floor: this.core.status.floorId, hp: h.hp, atk: h.atk, def: h.def, money: h.money,
      pending: this.s.pending ? this.s.pending.kind : null, over: this.s.over,
    }) + '\n');
  }

  /**
   * A run can end at any moment: a limit is hit while the player has loaded an old save
   * to scout, or right after a restart. What counts is the furthest point ever reached,
   * so remember that route. A win beats any non-win and a win with more hp beats a win
   * with less; otherwise the highest floor wins, and at equal height the latest route.
   */
  _updateBest() {
    if (this.s.pending) return; // not a point the referee can replay to and stop cleanly
    const now = this.info();
    const won = !!(now.over && now.over.won);
    const b = this.best;
    let better;
    if (!b) better = true;
    else if (won) better = !b.won || now.hp > b.hp;
    else better = !b.won && now.max_floor >= b.max_floor;
    if (better) this.best = { route: this.s.route, max_floor: now.max_floor, won, hp: now.hp };
  }

  // ------------------------------------------------------------------ commands

  /** Run one command line. Never throws for player mistakes; engine faults do throw. */
  exec(line) {
    line = String(line || '').trim();
    const words = line.split(/\s+/).filter(Boolean);
    const cmd = (words[0] || 'show').toLowerCase();
    let out;
    if (cmd === 'show' || cmd === 'look') out = this._show(words[1]);
    else if (cmd === 'undo') out = this._undo(words[1]);
    else if (cmd === 'save') out = this._save(words[1]);
    else if (cmd === 'load') out = this._load(words[1]);
    else if (cmd === 'saves') out = this._saves();
    else if (cmd === 'restart' || cmd === 'reset') out = this._restart();
    else if (cmd === 'status') out = { ok: true, text: this._statusLine() };
    else if (cmd === 'help') out = { ok: true, text: HELP };
    else out = this._act(words);
    this._logCommand(line, out);
    if (out.changed) { this._updateBest(); this._persist(); }
    return { ok: out.ok, text: out.text };
  }

  _floorArg(arg) {
    if (!arg) return null;
    if (/^\d+$/.test(arg)) return 'MT' + Number(arg);
    if (/^mt\d+$/i.test(arg)) return 'MT' + Number(arg.slice(2));
    return arg;
  }

  /** What `show` would print, without it counting as a command of the player's. */
  peek() {
    const out = this._show();
    this._persist();
    return out.text;
  }

  _show(arg) {
    const v = view.exportView(this.s, this._floorArg(arg), this.namer);
    return { ok: !v.error, text: view.renderView(v), changed: true };
  }

  _statusLine() {
    const h = view.heroInfo(this.core);
    return 'floor ' + this.core.status.floorId + '  (' + h.x + ',' + h.y + ')  hp ' + h.hp + '  atk ' + h.atk + '  def ' + h.def +
      '  gold ' + h.money + '  keys y' + h.keys.yellow + ' b' + h.keys.blue + ' r' + h.keys.red +
      '  route ' + this.s.route.length + ' actions' + (this.s.pending ? '  [waiting for input]' : '') +
      (this.s.over ? (this.s.over.won ? '  [WON]' : '  [GAME OVER]') : '');
  }

  _undo(arg) {
    let n = arg === undefined ? 1 : Number(arg);
    if (!Number.isInteger(n) || n < 1) return { ok: false, text: 'usage: undo [n], with n a positive number' };
    const floor = this.s.route.length - this.prefix.length;
    if (floor <= 0) return { ok: false, text: 'nothing to undo: you are at the start of the game' };
    n = Math.min(n, floor);
    const before = view.exportBrief(this.s, this.namer);
    this.s.undo(n);
    return { ok: true, changed: true, text: this._after(before, 'undid ' + n + ' action' + (n === 1 ? '' : 's')) };
  }

  _save(name) {
    if (!name || !/^[\w.-]{1,40}$/.test(name) || name.startsWith('__')) {
      return { ok: false, text: 'usage: save <name>   (letters, digits, _ . - only; not starting with two underscores)' };
    }
    return this._saveAs(name);
  }

  _saveAs(name) {
    const snap = this.s.snapshot();
    this.saves[name] = { route: this.s.route, snap };
    if (this.stateDir && snap) this._writeAtomic('save-' + encodeURIComponent(name) + '.json', JSON.stringify(snap));
    return { ok: true, changed: true, text: 'saved "' + name + '" at ' + this._statusLine() };
  }

  _saves() {
    const names = Object.keys(this.saves).filter((n) => !n.startsWith('__'));
    if (!names.length) return { ok: true, text: 'no saves yet' };
    return { ok: true, text: names.map((n) => n + ': route of ' + this.saves[n].route.length + ' actions').join('\n') };
  }

  _load(name) {
    const visible = Object.keys(this.saves).filter((n) => !n.startsWith('__'));
    const sv = name && !name.startsWith('__') && this.saves[name];
    if (!sv) return { ok: false, text: 'no save named "' + name + '". ' + (visible.length ? 'saves: ' + visible.join(', ') : 'there are no saves.') };
    const before = view.exportBrief(this.s, this.namer);
    this.s.adopt(sv.snap);
    this.s.goto(sv.route);
    return { ok: true, changed: true, text: this._after(before, 'loaded "' + name + '"') };
  }

  _restart() {
    const before = view.exportBrief(this.s, this.namer);
    this.s.goto(this.prefix);
    return { ok: true, changed: true, text: this._after(before, 'back at the start of the game') };
  }

  /** After a jump in time, a diff is meaningless: show where we are. */
  _after(before, headline) {
    return headline + '\n' + view.renderView(view.exportView(this.s, null, this.namer));
  }

  // ------------------------------------------------------------------ actions

  /** @returns {{actions: string[], src: number[], error?: string}} native actions and the word each came from */
  _parse(words) {
    const actions = [], src = [];
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      let m;
      if (/^[udlr]+$/.test(w)) {
        for (const ch of w) { actions.push(DIRS[ch]); src.push(i); }
      } else if ((m = /^g(\d+),(\d+)$/.exec(w))) {
        actions.push('move:' + Number(m[1]) + ':' + Number(m[2])); src.push(i);
      } else if ((m = /^use:([\w]+)$/.exec(w))) {
        if (MENU_ITEMS[m[1]]) return { actions: [], src: [], error: 'use:' + m[1] + ' does nothing here: ' + MENU_ITEMS[m[1]] + '. Nothing was applied.' };
        actions.push('item:' + m[1]); src.push(i);
      } else if ((m = /^fly:(?:mt)?(\d+)$/i.exec(w))) {
        actions.push('fly:MT' + Number(m[1])); src.push(i);
      } else if ((m = /^pick:(\d+)$/.exec(w))) {
        actions.push('choices:' + Number(m[1])); src.push(i);
      } else if ((m = /^num:(-?\d+)$/.exec(w))) {
        actions.push('input:' + Number(m[1])); src.push(i);
      } else if ((m = /^key:(\d+)$/.exec(w))) {
        actions.push('input:' + Number(m[1])); src.push(i);
      } else if ((m = /^face:([udlr])$/.exec(w))) {
        actions.push('turn:' + DIRS[m[1]]); src.push(i);
      } else {
        return { actions: [], src: [], error: 'I do not understand "' + w + '". ' + SYNTAX };
      }
    }
    return { actions, src };
  }

  _act(words) {
    if (this.s.over) return { ok: false, text: 'the game is over. Use undo, load or restart to continue from an earlier point.' };
    const p = this._parse(words);
    if (p.error) return { ok: false, text: p.error };
    if (!p.actions.length) return { ok: false, text: SYNTAX };
    const before = view.exportBrief(this.s, this.namer);
    // What the floor looked like on arrival, for commands that change floor and then go on:
    // without it nothing could say what appeared or vanished after the hero got there.
    this._arrival = null;
    this.s.onArrive = () => { this._arrival = view.exportBrief(this.s, this.namer); };
    let r;
    try { r = this.s.feed(p.actions, { stopWhenMoved: this.rules >= 2 }); } finally { this.s.onArrive = null; }
    if (r.error) {
      const lines = [r.error];
      lines.push(...view.renderPending(this.s.pending));
      return { ok: false, text: lines.join('\n') };
    }
    if (r.inconsistent) {
      // The game played the command but left an action out of the recording. The session has
      // been put back where it was, so the game and its recording still agree; the command is
      // refused and written down, because a case of this is worth looking at afterwards.
      this._logFault(words.join(' '), r.inconsistent);
      return { ok: false, text: 'the game did not write all of that command into the recording (' +
        JSON.stringify(r.inconsistent) + '), so none of it was applied and nothing changed. ' +
        'Try the same actions in smaller pieces, or take another way round.' };
    }
    const lines = this._narrate(r.events);
    // keep: narration needs the final position to tell whether the last step moved
    let ok = true;
    if (r.failed) {
      ok = false;
      const word = words[p.src[r.failed.index]];
      lines.push(this._refusal(r.failed, word));
      const skipped = p.actions.length - r.failed.index - 1;
      lines.push('"' + word + '"' + (skipped ? ' and the ' + skipped + ' action' + (skipped === 1 ? '' : 's') + ' after it were' : ' was') + ' not applied.');
    } else if (r.moved) {
      ok = false;
      const done = p.actions.length - r.unplayed.length;
      const word = words[p.src[Math.max(0, done - 1)]];
      const at = this._trigger(r.events), h = this.core.status.hero.loc;
      const rest = 'the remaining ' + r.unplayed.length + ' action' + (r.unplayed.length === 1 ? ' was' : 's were') + ' not applied.';
      const when = ' during "' + word + '" (action ' + done + ' of ' + p.actions.length + ')';
      if (r.moved === 'carried') {
        lines.push('what happened' + (at ? ' at ' + at : '') + when + ' moved you to ' + this.core.status.floorId + ' (' + h.x + ',' + h.y + '); ' + rest);
      } else {
        lines.push('somebody spoke' + (at ? ' at ' + at : '') + when + ', so the command stopped there for you to look; ' + rest);
      }
    } else if (this.s.pending) {
      // Say where it happened: in a run of several actions the question is otherwise
      // impossible to place, and the cell is what the player has to plan around.
      const done = p.actions.length - (r.unplayed ? r.unplayed.length : 0);
      const word = words[p.src[Math.max(0, done - 1)]];
      const at = this._trigger(r.events);
      if (at) lines.push('the game stopped to ask you something at ' + at + ', during "' + word + '" (action ' + done + ' of ' + p.actions.length + ').');
      if (r.unplayed && r.unplayed.length) {
        ok = false;
        lines.push('the game needs an answer before it can continue; the remaining ' + r.unplayed.length +
          ' action' + (r.unplayed.length === 1 ? ' was' : 's were') + ' not applied.');
      }
    }
    lines.push(...this._diff(before));
    return { ok, changed: true, text: lines.join('\n') };
  }

  /** The cell an action was aimed at: the one a step walks into, the one a teleport lands on. */
  _target(e) {
    const step = STEP[e.action];
    if (step) return { floor: e.floor, x: e.x + step[0], y: e.y + step[1] };
    const m = /^move:(\d+):(\d+)$/.exec(e.action);
    return m ? { floor: e.floor, x: Number(m[1]), y: Number(m[2]) } : null;
  }

  /** "(x,y)" plus what stands there, for the cell an action was aimed at. */
  _cellText(t) {
    const core = this.core, floor = core.status.maps[t.floor];
    let what = '';
    if (floor && t.floor === core.status.floorId) {
      core.extractBlocks(t.floor);
      const block = floor.blocks.find((b) => b && !b.disable && b.event && b.x === t.x && b.y === t.y);
      const n = block ? this.namer.name(t.floor, block) : null;
      if (n && n.kind !== 'wall' && n.kind !== 'oddwall') what = ' (' + n.code + ' ' + n.label + ')';
    }
    return '(' + t.x + ',' + t.y + ')' + what;
  }

  /** Where the last action of a feed was aimed, or null when it had no cell (an item, an answer). */
  _trigger(events) {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type !== 'action') continue;
      const t = this._target(events[i]);
      return t ? this._cellText(t) : null;
    }
    return null;
  }

  _refusal(failed, word) {
    const said = (failed.said || []).filter(Boolean);
    const tail = said.length ? ' The game says: ' + said.join(' / ') : '';
    if (failed.death) return '"' + word + '" would kill you (' + failed.death + ').' + tail;
    const a = failed.action;
    if (a.indexOf('move:') === 0) {
      return 'cannot teleport with "' + word + '": that cell cannot be reached over empty floor from where you stand. ' +
        'Doors, monsters, items, characters, harmful cells and cells where something happens when you step on them ' +
        'all block teleporting; walk step by step instead.' + tail;
    }
    if (a.indexOf('item:') === 0) return 'cannot use that item here and now.' + tail;
    if (a.indexOf('fly:') === 0) return 'cannot fly there from here.' + tail;
    if (/^(choices:|input:|input2:)/.test(a)) {
      // The common case: an answer written ahead of a question that never came.
      if (failed.detail === 'nothing is waiting for a choice or an input right now') {
        return 'nothing was waiting for an answer when "' + word + '" came round, so the game ignored it. ' +
          'Let the actions before it run first and look at what the game asks.' + tail;
      }
      return 'that choice is not available.' + tail;
    }
    return '"' + word + '" was refused by the game.' + tail;
  }

  _narrate(events) {
    const out = [];
    const core = this.core;
    const push = (line) => {
      // collapse runs of the same line ("bumped the wall" three times)
      const last = out[out.length - 1];
      const m = last && /^(.*) \(x(\d+)\)$/.exec(last);
      if (last === line) out[out.length - 1] = line + ' (x2)';
      else if (m && m[1] === line) out[out.length - 1] = line + ' (x' + (Number(m[2]) + 1) + ')';
      else out.push(line);
    };
    const here = () => ({ x: core.status.hero.loc.x, y: core.status.hero.loc.y, floor: core.status.floorId });
    let cell = null; // where the action being narrated was aimed; said once, with the first thing it set off
    let aim = null;  // the same cell, kept for the whole action
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      if (e.type === 'action') {
        const t = this._target(e);
        cell = t ? '(' + t.x + ',' + t.y + ')' : null;
        aim = t;
        const step = STEP[e.action];
        if (!step) continue;
        // A step that changed nothing: no event before the next action, and the hero is still there.
        let j = i + 1, quiet = true;
        while (j < events.length && events[j].type !== 'action') { quiet = false; j++; }
        const next = j < events.length ? events[j] : here();
        // A step that set off a question did do something, even though the hero has not moved.
        const asked = j >= events.length && !!this.s.pending;
        if (!asked && quiet && next.x === e.x && next.y === e.y && next.floor === e.floor) {
          const tx = e.x + step[0], ty = e.y + step[1];
          push('step ' + step[2] + ' from (' + e.x + ',' + e.y + ') did nothing: ' + this._obstacle(e.floor, tx, ty));
        }
      } else if (e.type === 'battle') {
        push('fought ' + e.name + ' at (' + e.x + ',' + e.y + ')' + fmtDelta(e.delta));
      } else if (e.type === 'item') {
        const where = e.x == null ? '' : ' at (' + e.x + ',' + e.y + ')';
        push('got ' + e.name + (e.num > 1 ? ' x' + e.num : '') + where + fmtDelta(e.delta));
      } else if (e.type === 'door') {
        const door = DOOR_NAMES[e.id];
        // A door the hero walked into was opened by the hero. Any other door opened as part
        // of something that is happening, and reading it as the player's doing misleads.
        const mine = aim && aim.x === e.x && aim.y === e.y;
        if (!door) push('the wall at (' + e.x + ',' + e.y + ') opened');
        else if (mine) push('opened the ' + door + ' at (' + e.x + ',' + e.y + ')');
        else push('the ' + door + ' at (' + e.x + ',' + e.y + ') opened by itself');
      } else if (e.type === 'floor') {
        push('arrived on ' + e.floorId + ' at (' + e.x + ',' + e.y + ')');
      } else if (e.type === 'use') {
        push('used ' + e.name);
      } else if (e.type === 'text') {
        // Text comes from an event on the map. Without the cell a line of dialogue in the middle
        // of a long walk cannot be tied to the thing that said it.
        push((cell ? 'at ' + cell + ': ' : '') + '"' + e.text.replace(/\n/g, ' / ') + '"');
        cell = null;
      } else if (e.type === 'tip') {
        // "got X" tips duplicate the item line above
        if (!/^(你得到|获得)/.test(e.text)) push('game: ' + e.text);
      }
    }
    return out;
  }

  /** What a player would see in the cell that refused a step. */
  _obstacle(floorId, x, y) {
    const core = this.core;
    const floor = core.status.maps[floorId];
    if (!floor || x < 0 || y < 0 || x >= floor.width || y >= floor.height) return 'that is the edge of the map';
    core.extractBlocks(floorId);
    const block = floor.blocks.find((b) => b && !b.disable && b.event && b.x === x && b.y === y);
    const n = block ? this.namer.name(floorId, block) : null;
    if (!n) return '(' + x + ',' + y + ') cannot be entered, though nothing is visible there';
    if (n.kind === 'wall' || n.kind === 'oddwall') return '(' + x + ',' + y + ') is a wall';
    return '(' + x + ',' + y + ') has ' + n.code + ' ' + n.label + ' and you could not pass';
  }

  _mapChanges(was, now) {
    const cells = new Set(Object.keys(was).concat(Object.keys(now)));
    const changes = [];
    for (const c of Array.from(cells).sort(byCell)) {
      const x = was[c], y = now[c];
      if (x && y && x.id === y.id) continue;
      if (x) changes.push('- ' + x.code + ' ' + x.label + ' (' + c + ')');
      if (y) changes.push('+ ' + y.code + ' ' + y.label + ' (' + c + ')');
    }
    return changes;
  }

  _diff(before) {
    const after = view.exportBrief(this.s, this.namer);
    const out = [];
    const a = before.hero, b = after.hero;
    const moved = before.floorId !== after.floorId;
    const parts = [];
    if (moved) parts.push(before.floorId + ' (' + a.x + ',' + a.y + ') -> ' + after.floorId + ' (' + b.x + ',' + b.y + ')');
    else if (a.x !== b.x || a.y !== b.y) parts.push('(' + a.x + ',' + a.y + ') -> (' + b.x + ',' + b.y + ')');
    for (const k of ['hp', 'atk', 'def', 'mdef']) if (a[k] !== b[k]) parts.push(k + ' ' + a[k] + ' -> ' + b[k]);
    if (a.money !== b.money) parts.push('gold ' + a.money + ' -> ' + b.money);
    for (const k of Object.keys(b.keys)) if (a.keys[k] !== b.keys[k]) parts.push(k + ' keys ' + a.keys[k] + ' -> ' + b.keys[k]);
    const bag = (h) => { const m = {}; for (const i of h.items) m[i.id] = i; return m; };
    const ia = bag(a), ib = bag(b);
    for (const id of Object.keys(ib)) {
      if (!ia[id]) parts.push('+' + ib[id].name + ' [' + id + ']' + (ib[id].text ? ' (' + ib[id].text + ')' : ''));
      else if (ia[id].count !== ib[id].count) parts.push(ib[id].name + ' x' + ia[id].count + ' -> x' + ib[id].count);
    }
    for (const id of Object.keys(ia)) if (!ib[id]) parts.push('-' + ia[id].name + ' [' + id + ']');
    const sa = a.status.join(','), sb = b.status.join(',');
    if (sa !== sb) parts.push('status ' + (sa || 'none') + ' -> ' + (sb || 'none'));
    if (parts.length) out.push('you:  ' + parts.join('   '));
    if (moved) {
      // A new floor is all "change" as far as the map goes: print it in full. What changed
      // about the hero is said above, a scene can take things away on the way.
      out.push(view.renderView(view.exportView(this.s, null, this.namer)));
      const arrival = this._arrival && this._arrival.floorId === after.floorId ? this._arrival : null;
      const since = arrival ? this._mapChanges(arrival.blocks, after.blocks) : [];
      if (since.length) {
        out.push('changed on this floor since you arrived (already in the map above):');
        since.forEach((line) => out.push('      ' + line));
      }
      return out;
    }

    this._mapChanges(before.blocks, after.blocks).forEach((line, i) => out.push((i === 0 ? 'map:  ' : '      ') + line));

    if (after.manual) {
      const costs = [];
      const prev = before.manual || {};
      for (const id of Object.keys(after.manual)) {
        const n = after.manual[id], o = prev[id];
        if (!o) continue;
        if (o.damage !== n.damage || o.canFight !== n.canFight) {
          const f = (m) => (m.damage == null ? 'cannot hurt it' : 'lose ' + m.damage + (m.canFight ? '' : ' (too much)'));
          costs.push('  ' + n.name + ': ' + f(o) + ' -> ' + f(n));
        }
      }
      if (!before.manual) out.push('you now have the monster manual: "show" lists monster stats and what each fight would cost.');
      else if (costs.length) out.push('fight costs changed:', ...costs);
    }
    if (!out.length) out.push('(nothing changed)');
    if (this.s.over) out.push(this.s.over.won ? '*** YOU WON ***  ending: ' + (this.s.over.ending || '') + '   final hp ' + b.hp : '*** GAME OVER ***');
    out.push(...view.renderPending(this.s.pending));
    out.push('route: ' + this.s.route.length + ' actions');
    return out;
  }

  // ------------------------------------------------------------------ for harnesses

  /**
   * Harness-side bookmarks, invisible to the player. A harness that checkpoints its agent
   * marks the game at the same moment and rewinds to that mark when it resumes, so the
   * game and the agent's memory of it line up again.
   */
  mark(name, keep) {
    if (!/^__[\w.-]{1,40}$/.test(name)) throw new Error('mark names start with two underscores');
    this._saveAs(name);
    this.saves[name].best = this.best;
    const marks = Object.keys(this.saves).filter((n) => n.startsWith('__'));
    while (keep && marks.length > keep) {
      const old = marks.shift();
      delete this.saves[old];
      if (this.stateDir) fs.rmSync(this._file('save-' + encodeURIComponent(old) + '.json'), { force: true });
    }
    this._persist();
    return { ok: true, routeLen: this.s.route.length };
  }

  rewind(name) {
    const sv = this.saves[name];
    if (!sv) return { ok: false, error: 'no such mark: ' + name };
    this.s.adopt(sv.snap);
    this.s.goto(sv.route);
    // What was played after the mark is being discarded by the harness, achievements included.
    if (sv.best !== undefined) this.best = sv.best;
    this._persist();
    return { ok: true, routeLen: this.s.route.length };
  }

  /** Compact machine-readable state, attached to every command reply. */
  info() {
    const h = this.core.status.hero;
    const nums = view.visitedFloors(this.core).map((f) => Number(f.slice(2))).filter((n) => !Number.isNaN(n));
    return {
      floor: this.core.status.floorId, max_floor: nums.length ? Math.max(...nums) : 0,
      route_len: this.s.route.length, hp: h.hp, atk: h.atk, def: h.def, gold: h.money,
      waiting: !!this.s.pending, over: this.s.over ? { won: !!this.s.over.won, ending: this.s.over.ending || null } : null,
      commands: this.commands, best_floor: this.best ? this.best.max_floor : 0,
    };
  }

  /** Everything a verifier or a harness needs to record about the session so far. */
  summary() {
    const h = view.heroInfo(this.core);
    return {
      seed: this.seed, route: this.s.route, floorId: this.core.status.floorId,
      visited: view.visitedFloors(this.core), hero: h, pending: this.s.pending, over: this.s.over,
      commands: this.commands,
    };
  }
}

function byCell(p, q) {
  const a = p.split(',').map(Number), b = q.split(',').map(Number);
  return (a[1] - b[1]) || (a[0] - b[0]);
}

function fmtDelta(d) {
  const names = { hp: 'hp', atk: 'atk', def: 'def', mdef: 'mdef', money: 'gold', exp: 'exp', lv: 'level', mana: 'mana', hpmax: 'max hp' };
  const parts = [];
  for (const k of Object.keys(d || {})) {
    if (!d[k] || !names[k]) continue;
    parts.push(names[k] + ' ' + (d[k] > 0 ? '+' : '') + d[k]);
  }
  return parts.length ? ': ' + parts.join(', ') : '';
}

const SYNTAX = 'Actions: u d l r to step (uurrd runs five steps), g<x>,<y> to teleport over empty floor, ' +
  'use:<item id>, fly:<floor>, pick:<n> to answer a choice, num:<n> to answer with a number, face:<u|d|l|r> to turn.';
const HELP = [
  'show [floor]      the current floor in full, or a floor you have already visited',
  '<actions...>      ' + SYNTAX,
  'undo [n]          take back the last n actions (default 1)',
  'save <name>       remember this point;  load <name> returns to it;  saves lists them',
  'restart           back to the start of the game',
  'status            one-line summary',
].join('\n');

module.exports = { Game, DEFAULT_PREFIX, DEFAULT_SEED, HELP, SYNTAX };
