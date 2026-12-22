'use strict';
/**
 * A game session on top of the headless engine.
 *
 * The state of a session is its route: the list of engine-native replay actions
 * played so far. Every action goes through the engine's own replay code path, the
 * same one the official site uses to verify submitted scores. Snapshots (the game's
 * own save format) exist only to make undo cheap; they never replace the route.
 */
const crypto = require('crypto');
const { boot } = require('./headless');

/**
 * Identifies this build of the engine: the sources that decide what a route leads to.
 * Snapshots carry it (see Session.adopt).
 */
const ENGINE_BUILD = (() => {
  const h = crypto.createHash('sha1');
  for (const f of ['session.js', 'headless.js', 'view.js', 'game.js', 'canon.js']) {
    try { h.update(require('fs').readFileSync(require('path').join(__dirname, f))); } catch (e) { h.update('missing:' + f); }
  }
  return h.digest('hex').slice(0, 12);
})();

// Actions that answer something the game asked.
const ANSWER = /^(choices:|input:|input2:)/;

/** Hash chain over a route: chain[i] identifies the first i actions. */
function chainOf(route) {
  const out = new Array(route.length + 1);
  let h = 'start';
  out[0] = h;
  for (let i = 0; i < route.length; i++) {
    h = crypto.createHash('sha1').update(h + '\n' + route[i]).digest('hex');
    out[i + 1] = h;
  }
  return out;
}

class EngineError extends Error {}

const STEPS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };

/** The cell a walking action is aimed at, or null for actions that have none. */
function targetOf(action, x, y) {
  if (STEPS[action]) return { x: x + STEPS[action][0], y: y + STEPS[action][1] };
  const m = /^move:(\d+):(\d+)$/.exec(action);
  return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
}

const STALL_MS = 120000; // virtual ms without progress before a run is declared stuck

class Session {
  constructor(env) {
    this.env = env;
    this.core = env.core;
    this.sig = {};          // what stopped the engine: finished | error | gameOver | pending
    this.resumeFn = null;   // continuation of an event that is waiting for input
    this.pending = null;    // description of that input
    this.events = [];       // semantic log of the current feed (battles, doors, items, text...)
    this.snaps = [];        // [{len, data}] snapshots at feed boundaries, ascending len
    this.seed = null;
    this.over = null;       // {won, ending} once the game has ended
    this._hook();
  }

  /**
   * Copy plain data into the page's own JS realm. Arrays and objects created in Node fail
   * the engine's `instanceof Array` checks, and the engine then mutates them in place
   * instead of cloning. Everything handed to the engine goes through here.
   */
  _in(value) {
    return this.env.window.JSON.parse(JSON.stringify(value));
  }

  static async open(towerDir, opts = {}) {
    const env = await boot(towerDir, opts);
    return new Session(env);
  }

  // ------------------------------------------------------------------ hooks

  _hook() {
    const self = this, core = this.core;
    const control = core.control, ev = core.events;
    // A speaker is often written as a monster's id; the game shows that monster's name.
    const clean = (text) => cleanText(text, (id) => (core.material.enemys[id] && core.material.enemys[id].name) || id);

    // The damage overlay (numbers drawn on monsters and items) is recomputed for the whole
    // floor on every status update and took about three quarters of replay time. Its only
    // output, core.status.damage, is read by nothing but the drawing code, so skip it.
    // The developer-save tests pin that this does not change the game state. The same
    // numbers are still available to the player through view.js, computed on demand.
    control.updateDamage = function () {};

    control._replay_finished = function () {
      const total = core.status.replay.totalList;
      if (core.status.route.length !== total.length || core.subarray(core.status.route, total) == null) {
        self.sig.inconsistent = true;
      }
      core.status.replay.replaying = true; // stopReplay() is a no-op otherwise
      core.stopReplay(true);
      self.sig.finished = true;
    };

    control._replay_error = function (action, callback) {
      core.status.replay.replaying = false;
      core.status.replay.failed = true;
      if (!self.sig.error) {
        const left = core.status.replay.toReplay.length;
        self.sig.error = { action: action == null ? null : String(action), left, death: self._losing };
      }
    };

    const origLose = ev.lose;
    ev.lose = function (reason) {
      self._losing = String(reason == null ? '' : reason) || 'died';
      return origLose.apply(ev, arguments);
    };

    ev.gameOver = function (ending) {
      if (!self.over) self.over = { won: ending != null, ending: ending == null ? null : String(ending) };
      self.sig.gameOver = true;
    };

    // Winning stops the replay and then shows a text box that waits for a click before it
    // reports the score. Nobody clicks here, so take the result at the moment of the win.
    // The tower's own win() does not change the score (its formula is commented out), and
    // the score the site ranks by is the hero's hp at this point.
    const origWin = ev.win;
    ev.win = function (reason, norank, noexit) {
      if (noexit) return origWin.apply(ev, arguments);
      let ending = '';
      try { ending = String(core.replaceText(reason || '') || ''); } catch (e) { ending = String(reason || ''); }
      const h = core.status.hero;
      self.over = { won: true, ending, hp: h.hp, atk: h.atk, def: h.def, money: h.money, routeLen: core.status.route.length };
      core.status.gameOver = true;
      self.sig.gameOver = true;
    };

    // --- events that wait for the player
    const wants = (prefixes) => {
      if (!core.isReplaying()) return false;
      const next = core.status.replay.toReplay[0];
      return next === undefined || !prefixes.some((p) => next.indexOf(p) === 0);
    };

    const origChoices = ev._action_choices;
    ev._action_choices = function (data, x, y, prefix) {
      if (wants(['choices:'])) {
        const choices = (data.choices || []).filter((c) => {
          if (c._disabled) return false;
          if (c.condition == null || c.condition === '') return true;
          try { return core.calValue(c.condition, prefix); } catch (e) { return true; }
        });
        if (choices.length > 0) {
          return self._pause({
            kind: 'choices',
            text: clean(core.replaceText(data.text || '', prefix)),
            options: choices.map((c, i) => {
              const o = typeof c === 'string' ? { text: c } : c;
              let enabled = true;
              if (o.need != null && o.need !== '') { try { enabled = !!core.calValue(o.need); } catch (e) { enabled = true; } }
              return { index: i, text: clean(core.replaceText(o.text || '', prefix)), enabled };
            }),
          }, () => origChoices.call(ev, data, x, y, prefix));
        }
      }
      return origChoices.call(ev, data, x, y, prefix);
    };

    const origConfirm = ev._action_confirm;
    ev._action_confirm = function (data, x, y, prefix) {
      if (wants(['choices:'])) {
        return self._pause({
          kind: 'confirm',
          text: clean(core.replaceText(data.text || '', prefix)),
          options: [{ index: 0, text: 'yes', enabled: true }, { index: 1, text: 'no', enabled: true }],
        }, () => origConfirm.call(ev, data, x, y, prefix));
      }
      return origConfirm.call(ev, data, x, y, prefix);
    };

    const origGetInput = ev.__action_getInput;
    ev.__action_getInput = function (hint, isText, callback) {
      if (wants([isText ? 'input2:' : 'input:'])) {
        return self._pause({ kind: isText ? 'text' : 'number', text: clean(core.replaceText(hint || '')) },
          () => origGetInput.call(ev, hint, isText, callback));
      }
      return origGetInput.call(ev, hint, isText, callback);
    };

    const origWait = ev._action_wait;
    ev._action_wait = function (data, x, y, prefix) {
      if (wants(['input:'])) {
        return self._pause({ kind: 'wait', text: 'the game is waiting for a key press or a click' },
          () => origWait.call(ev, data, x, y, prefix));
      }
      return origWait.call(ev, data, x, y, prefix);
    };

    // --- what happened, in the game's own terms
    const origDo = control._doReplayAction;
    control._doReplayAction = function (action) {
      const loc = core.status.hero.loc;
      // A player who types several actions plans them for the situation they can see. If the
      // last one made somebody speak, something happened that the plan did not know about:
      // an ambush, a scene that carries the hero off, a character with news. Hand the rest
      // of the plan back instead of playing it into the new situation.
      const last = self._last;
      if (self._stopWhenMoved && last) {
        const spoke = self.events.slice(last.n).some((e) => e.type === 'text');
        const t = last.target;
        const stayed = core.status.floorId === last.floor &&
          ((loc.x === last.x && loc.y === last.y) || (!!t && loc.x === t.x && loc.y === t.y));
        if (spoke) {
          self.unplayed = [String(action)].concat(Array.from(core.status.replay.toReplay.splice(0), String));
          core.status.replay.totalList = core.status.route.slice();
          self.sig.moved = stayed ? 'spoke' : 'carried';
          self._last = null;
          control._replay_finished();
          return true;
        }
      }
      self._last = { n: self.events.length, x: loc.x, y: loc.y, floor: core.status.floorId, target: targetOf(String(action), loc.x, loc.y) };
      self.events.push({ type: 'action', action: String(action), x: loc.x, y: loc.y, floor: core.status.floorId });
      return origDo.apply(control, arguments);
    };

    const origText = ev._action_text;
    ev._action_text = function (data, x, y, prefix) {
      try {
        const t = clean(core.replaceText(typeof data === 'string' ? data : data.text || '', prefix));
        if (t) self.events.push({ type: 'text', text: t });
      } catch (e) { /* display only */ }
      return origText.apply(ev, arguments);
    };

    const origTip = core.ui.drawTip;
    core.ui.drawTip = function (text) {
      try {
        const t = clean(core.replaceText(text || ''));
        if (t && !/^(开始播放|停止播放|恢复播放|暂停播放|x\d)/.test(t)) self.events.push({ type: 'tip', text: t });
      } catch (e) { /* display only */ }
      return origTip.apply(core.ui, arguments);
    };

    const hero = () => core.status.hero;
    const statKeys = ['hp', 'atk', 'def', 'mdef', 'money', 'exp', 'lv', 'mana', 'hpmax'];
    const stats = () => { const h = hero(), o = {}; for (const k of statKeys) o[k] = h[k]; return o; };
    const delta = (a, b) => { const d = {}; for (const k of statKeys) if (a[k] !== b[k]) d[k] = (b[k] || 0) - (a[k] || 0); return d; };

    const origAfterBattle = ev.afterBattle;
    ev.afterBattle = function (enemyId, x, y) {
      const before = stats();
      const r = origAfterBattle.apply(ev, arguments);
      const enemy = core.material.enemys[enemyId] || {};
      self.events.push({ type: 'battle', id: enemyId, name: enemy.name || enemyId, x, y, delta: delta(before, stats()) });
      return r;
    };

    const origGetItem = ev.getItem;
    ev.getItem = function (id, num, x, y) {
      const before = stats();
      const r = origGetItem.apply(ev, arguments);
      const item = core.material.items[id] || {};
      self.events.push({ type: 'item', id, name: item.name || id, num: num || 1, x, y, delta: delta(before, stats()) });
      return r;
    };

    const origAfterOpenDoor = ev.afterOpenDoor;
    ev.afterOpenDoor = function (doorId, x, y) {
      self.events.push({ type: 'door', id: doorId, x, y });
      return origAfterOpenDoor.apply(ev, arguments);
    };

    const origAfterChangeFloor = ev.afterChangeFloor;
    ev.afterChangeFloor = function (floorId) {
      const loc = hero().loc;
      self.events.push({ type: 'floor', floorId, x: loc.x, y: loc.y, routeLen: core.status.route.length, stats: stats() });
      const r = origAfterChangeFloor.apply(ev, arguments);
      if (self.onArrive) self.onArrive(floorId);
      return r;
    };

    const origUseItem = core.items.useItem;
    core.items.useItem = function (itemId) {
      const item = core.material.items[itemId] || {};
      self.events.push({ type: 'use', id: itemId, name: item.name || itemId });
      return origUseItem.apply(core.items, arguments);
    };
  }

  _pause(desc, resume) {
    const replay = this.core.status.replay;
    this.unplayed = replay.toReplay.splice(0); // actions after the point where input is needed
    replay.totalList = this.core.status.route.slice();
    this.pending = desc;
    this.resumeFn = resume;
    this.sig.pending = true;
  }

  // ------------------------------------------------------------------ time

  _checkProblems() {
    const env = this.env;
    if (env.problems.length) {
      const msg = env.problems.join('\n');
      env.problems.length = 0;
      throw new EngineError('headless environment problem:\n' + msg);
    }
    for (let i = this._errSeen || 0; i < env.consoleErrors.length; i++) {
      const [level, text] = env.consoleErrors[i];
      if (level === 'error') {
        this._errSeen = env.consoleErrors.length;
        // The engine swallows exceptions in replay handlers and animation frames: it logs
        // console.error and unregisters the handler. Nobody reads the console here.
        throw new EngineError('the game logged an error:\n' + text);
      }
    }
    this._errSeen = env.consoleErrors.length;
  }

  _progress() {
    const s = this.core.status;
    return (s.route ? s.route.length : 0) + ':' + (s.replay && s.replay.toReplay ? s.replay.toReplay.length : 0) + ':' +
      (s.event && s.event.data && s.event.data.list ? s.event.data.list.length : 0) + ':' + (s.floorId || '');
  }

  _stopped() {
    const g = this.sig;
    return g.finished || g.error || g.gameOver || g.pending;
  }

  _pump(what) {
    const clock = this.env.clock;
    let last = this._progress(), lastAt = clock.now;
    while (!this._stopped()) {
      if (!clock.step()) throw new EngineError('nothing scheduled while waiting for ' + what);
      this._checkProblems();
      const p = this._progress();
      if (p !== last) { last = p; lastAt = clock.now; }
      else if (clock.now - lastAt > STALL_MS) {
        throw new EngineError('engine stuck while waiting for ' + what + ': ' + JSON.stringify(this._debug()));
      }
    }
    if (!this.sig.error && !this.sig.gameOver) this._settle();
  }

  /** Let asynchronous animations finish so that a snapshot taken now is complete. */
  _settle() {
    const core = this.core, clock = this.env.clock;
    const busy = () => Object.keys(core.animateFrame.asyncId || {}).length > 0 || core.isMoving();
    const until = clock.now + 10000;
    while (busy() && clock.now < until) {
      if (!clock.step()) break;
      this._checkProblems();
    }
    if (busy()) throw new EngineError('animations did not finish: ' + JSON.stringify(this._debug()));
  }

  _debug() {
    const s = this.core.status;
    return {
      floor: s.floorId, eventId: s.event && s.event.id, lock: s.lockControl, moving: this.core.isMoving(),
      replaying: s.replay && s.replay.replaying, pausing: s.replay && s.replay.pausing,
      animate: s.replay && s.replay.animate, toReplay: s.replay && s.replay.toReplay && s.replay.toReplay.slice(0, 5),
      async: Object.keys(this.core.animateFrame.asyncId || {}).length, route: s.route && s.route.length,
    };
  }

  // ------------------------------------------------------------------ playing

  /** The route so far, as a plain array owned by Node (not by the page's JS realm). */
  get route() { return Array.from(this.core.status.route, String); }

  /** Start a new game. Ends at the first point where the game wants input, or idle. */
  newGame(seed, route) {
    this.seed = seed;
    this.snaps = [];
    this._startRaw(seed, route || []);
    return this._result([]);
  }

  _startRaw(seed, route) {
    const core = this.core;
    this.over = null; this.pending = null; this.resumeFn = null;
    this.sig = {}; this.events = []; this._losing = null;
    core.startGame('', seed, this._in(route));
    core.status.replay.pausing = false;
    core.status.replay.speed = 24;
    core.replay();
    this._pump('game start');
  }

  /**
   * Play actions. If one of them fails, the session ends up right before it:
   * earlier actions stay applied, the failing one and everything after it are dropped.
   */
  feed(actions, opts) {
    this._stopWhenMoved = !!(opts && opts.stopWhenMoved);
    try { return this._feed(actions); } finally { this._stopWhenMoved = false; }
  }

  _feed(actions) {
    if (this.over) return { ok: false, error: 'the game is over', applied: 0 };
    if (!actions.length) return this._result([]);
    const check = this._precheck(actions[0]);
    if (check) return { ok: false, error: check, applied: 0, pending: this.pending };

    const before = this._capture();
    let res = this._run(actions);
    // An answer the game never asked for is swallowed: it is played but not written into the
    // route. Only the first action of a command is checked up front, because what the ones
    // after it meet is not known until they are played, so catch it here and name it.
    if (!res.failed && res.inconsistent) {
      const miss = res.inconsistent.expected - res.inconsistent.recorded;
      const answers = [];
      for (let i = 1; i < actions.length; i++) if (ANSWER.test(String(actions[i]))) answers.push(i);
      if (answers.length && answers.length === miss) {
        res.failed = { index: answers[0], action: String(actions[answers[0]]),
          detail: 'nothing is waiting for a choice or an input right now', death: null, said: [] };
        delete res.inconsistent;
      }
    }
    if (res.failed) {
      const good = res.failed.index;
      this._restore(before);
      if (good > 0) {
        const retry = this._run(actions.slice(0, good));
        if (retry.failed) throw new EngineError('replay of a previously valid prefix failed: ' + JSON.stringify(retry.failed));
        retry.failed = res.failed;
        res = retry;
      } else {
        res = { failed: res.failed, events: [] };
      }
    } else if (res.inconsistent) {
      // The game played the actions but did not write all of them into the route, so the
      // recording would no longer describe where the hero stands. The route is the only
      // account that counts, so put the session back and let the caller refuse the command.
      this._restore(before);
      res = { inconsistent: res.inconsistent, events: [] };
    }
    return this._result(actions, res);
  }

  _precheck(first) {
    const p = this.pending;
    if (!p) {
      if (/^(choices:|input:|input2:)/.test(first)) return 'nothing is waiting for a choice or an input right now';
      return null;
    }
    if (p.kind === 'choices' || p.kind === 'confirm') {
      const m = /^choices:(\d+)$/.exec(first);
      if (!m) return 'the game is waiting for a choice; pick one of the options first';
      const i = Number(m[1]);
      const opt = p.options[i];
      if (!opt) return 'there is no option ' + i;
      if (!opt.enabled) return 'option ' + i + ' cannot be selected right now (its requirement is not met)';
      return null;
    }
    if (p.kind === 'number' && !/^input:-?\d+$/.test(first)) return 'the game is waiting for a number';
    if (p.kind === 'text' && !/^input2:/.test(first)) return 'the game is waiting for text';
    if (p.kind === 'wait' && !/^input:\d+$/.test(first)) return 'the game is waiting for a key press';
    return null;
  }

  _run(actions) {
    const core = this.core, replay = core.status.replay;
    const startLen = core.status.route.length;
    this.sig = {}; this.events = []; this._losing = null; this.unplayed = []; this._last = null;
    if (this.resumeFn) {
      const fn = this.resumeFn;
      this.resumeFn = null; this.pending = null;
      replay.toReplay = this._in(actions);
      replay.totalList = core.status.route.concat(this._in(actions));
      fn();
    } else {
      core.startReplay(this._in(actions));
      replay.pausing = false;
      replay.speed = 24;
      core.replay();
    }
    this._pump('actions ' + actions.slice(0, 4).join(','));
    const out = { events: this.events, unplayed: this.unplayed || [], moved: this.sig.moved || null };
    if (this.sig.error) {
      // toReplay held `left` actions when the error fired; the failing one was already shifted.
      const index = Math.max(0, Math.min(actions.length - 1, actions.length - this.sig.error.left - 1));
      // What the game said while refusing: everything logged after the last action started.
      let from = 0;
      for (let i = this.events.length - 1; i >= 0; i--) {
        if (this.events[i].type === 'action') { from = i + 1; break; }
      }
      out.failed = {
        index,
        action: actions[index],
        detail: this.sig.error.action,
        death: this.sig.error.death || null,
        said: this.events.slice(from).filter((e) => e.type === 'tip' || e.type === 'text').map((e) => e.text),
      };
    } else if (!this.sig.gameOver) {
      const played = actions.length - out.unplayed.length;
      const expect = startLen + played;
      if (this.sig.inconsistent || core.status.route.length !== expect) {
        out.inconsistent = { expected: expect, recorded: core.status.route.length };
      }
    }
    return out;
  }

  _result(actions, res) {
    res = res || { events: this.events };
    const out = {
      ok: !res.failed && !res.inconsistent,
      applied: res.failed ? res.failed.index : actions.length - ((res.unplayed || []).length),
      events: res.events || [],
      pending: this.pending,
      over: this.over,
      routeLen: this.core.status.route.length,
    };
    if (res.failed) out.failed = res.failed;
    if (res.unplayed && res.unplayed.length) out.unplayed = res.unplayed;
    if (res.moved) out.moved = res.moved;
    if (res.inconsistent) out.inconsistent = res.inconsistent;
    if (!this.over && !this.pending) this._remember();
    return out;
  }

  // ------------------------------------------------------------------ snapshots

  _capture() {
    return {
      data: this.pending ? null : JSON.stringify(this.core.saveData()),
      route: this.route, pending: this.pending, resumeFn: this.resumeFn, over: this.over,
    };
  }

  _restore(cap) {
    if (cap.data !== null) return this._load(cap.data);
    // The capture was taken while an event was waiting for input, where the game itself
    // cannot save. Rebuild that point from the last snapshot before it.
    this._rebuild(cap.route);
  }

  _load(json) {
    const core = this.core;
    // A snapshot can only be loaded into a running game: straight after boot the engine
    // has no status object yet. Start a throwaway game first; loading replaces all of it.
    if (!core.isPlaying()) this._startRaw(this.seed || 1, []);
    this.sig = {}; this.pending = null; this.resumeFn = null; this.over = null; this._losing = null;
    core.status.replay.replaying = false; core.status.replay.failed = false;
    core.status.replay.toReplay = []; core.status.replay.totalList = [];
    let done = false;
    core.loadData(this.env.window.JSON.parse(json), () => { done = true; });
    const clock = this.env.clock, until = clock.now + 60000;
    while (!done && clock.now < until) {
      if (!clock.step()) break;
      this._checkProblems();
    }
    if (!done) throw new EngineError('loading a snapshot did not complete: ' + JSON.stringify(this._debug()));
    this._settle();
  }

  /** Snapshot of the current state, or null while an event is waiting for input. */
  snapshot() {
    if (this.pending || this.over) return null;
    const route = this.route;
    return { len: route.length, hash: chainOf(route)[route.length], build: ENGINE_BUILD, data: JSON.stringify(this.core.saveData()) };
  }

  /** Offer a snapshot from elsewhere (a named save, a file) as a rebuild starting point. */
  adopt(snap) {
    // A snapshot is a shortcut to a state that the route alone determines. One written by
    // another build of the engine may hold a state this build would not arrive at, so it is
    // not taken on trust: the route is replayed instead.
    if (snap && snap.build !== ENGINE_BUILD) return;
    if (!snap || this.snaps.some((s) => s.len === snap.len && s.hash === snap.hash)) return;
    this.snaps.push(snap);
    this.snaps.sort((a, b) => a.len - b.len);
  }

  _remember() {
    const snap = this.snapshot();
    if (!snap) return;
    // Snapshots that are not prefixes of the current route belong to abandoned branches.
    const chain = chainOf(this.core.status.route);
    this.snaps = this.snaps.filter((s) => s.len < snap.len && chain[s.len] === s.hash);
    this.snaps.push(snap);
    if (this.snaps.length > 300) this.snaps.splice(1, 1); // keep the first, thin out the old
  }

  /** Bring the session to exactly `route`, starting from the closest snapshot that is a prefix of it. */
  _rebuild(route) {
    const chain = chainOf(route);
    let base = null;
    for (const s of this.snaps) {
      if (s.len <= route.length && chain[s.len] === s.hash && (base === null || s.len > base.len)) base = s;
    }
    if (base === null) {
      this.newGame(this.seed, route);
      if (this.sig.error) throw new EngineError('rebuilding the session failed: ' + JSON.stringify(this.sig.error));
    } else {
      this._load(base.data);
      const rest = route.slice(base.len);
      if (rest.length) {
        const r = this._run(rest);
        if (r.failed) throw new EngineError('rebuilding the session failed at ' + JSON.stringify(r.failed));
      }
    }
    const have = this.core.status.route;
    if (have.length !== route.length) {
      throw new EngineError('rebuilt route has ' + have.length + ' actions, expected ' + route.length);
    }
    if (!this.pending && !this.over) this._remember();
  }

  /** Go back to the route as it was `n` actions ago. */
  undo(n) {
    const route = this.route;
    const target = route.slice(0, Math.max(0, route.length - n));
    const dropped = route.slice(target.length);
    this._rebuild(target);
    this.events = [];
    return { ok: true, undone: dropped.length, pending: this.pending, over: this.over, routeLen: this.core.status.route.length };
  }

  /** Replace the whole route (used by load and by resume-after-crash). */
  goto(route) {
    this._rebuild(route);
    this.events = [];
    return { ok: true, pending: this.pending, over: this.over, routeLen: this.core.status.route.length };
  }
}

/** Strip the engine's inline formatting codes from display text. */
function cleanText(s, speakerName) {
  if (s == null) return '';
  s = String(s);
  let speaker = null;
  s = s.replace(/(\t|\\t)\[([^\]]*)\]/g, (m, a, body) => {
    const parts = body.split(',');
    if (parts[0] && parts[0] !== 'hero' && speaker === null) speaker = speakerName ? speakerName(parts[0]) : parts[0];
    else if (parts[0] === 'hero' && speaker === null) speaker = 'hero';
    return '';
  });
  s = s.replace(/(\x08|\\b)\[[^\]]*\]/g, '')
    .replace(/(\r|\\r)(\[[^\]]*\])?/g, '')
    .replace(/\\[cfgi]\[[^\]]*\]/g, '')
    .replace(/\\z\[[^\]]*\]/g, '')
    .replace(/\\[de]/g, '')
    .replace(/\\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
  return speaker ? speaker + ': ' + s : s;
}

module.exports = { ENGINE_BUILD, Session, EngineError, cleanText, chainOf };
