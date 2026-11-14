'use strict';
/**
 * Drives the original game, running in an iframe, so that it shows a recorded session.
 *
 * Nothing in here draws. The page hands over the game's own save data and the actions that
 * were played; the game's own code loads, walks, fights and draws. The hooks only take out
 * the places where the game would stop to ask a human something, or talk to its home site.
 *
 * The engine in the iframe is a display. The authoritative state is the one the server
 * computed; after every step the page compares the two (see GameDriver.state).
 */
(function (root) {
  const REPLAY_TALK = /^(开始播放|停止播放|恢复播放|暂停播放|x[\d.]+倍)/;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  class GameDriver {
    constructor(win) {
      this.win = win;
      this.core = null;
      this.sig = {};          // what stopped the engine: finished | error | parked | over
      this.parkedFn = null;   // continuation of a question the game is showing
      this.playing = false;
      this.rush = false;
      this.nat = null;
    }

    /** Wait until the game has loaded its resources (it then shows its title buttons). */
    async boot(timeoutMs) {
      const w = this.win, until = Date.now() + (timeoutMs || 90000);
      for (;;) {
        const core = w.core;
        if (core && core.dom && core.control && core.material && core.dom.startButtonGroup &&
            (core.dom.startButtonGroup.style.display === 'block' || (core.status && core.status.played))) break;
        if (Date.now() > until) throw new Error('the game did not finish loading');
        await sleep(100);
      }
      this.core = w.core;
      this._hook();
    }

    _hook() {
      const self = this, w = this.win, core = this.core, control = core.control, ev = core.events;

      // The splash logo is for players.
      const splash = w.document.getElementById('startImageBackgroundDiv');
      if (splash) splash.style.display = 'none';

      // Nothing in the game may block the page with a native dialog.
      w.alert = function (m) { console.warn('[game] alert:', m); };
      w.confirm = function () { return false; };
      w.prompt = function () { return null; };

      core.musicStatus.bgmStatus = false;
      core.musicStatus.soundStatus = false;
      try { for (const k in core.material.bgms) core.material.bgms[k].pause(); } catch (e) { /* not loaded yet */ }

      // The replay system announces itself with tips, a progress line and playback icons in
      // the toolbar. Here every command is a short replay, so all of that would flicker.
      const tip = core.ui.drawTip;
      core.ui.drawTip = function (text) {
        if (REPLAY_TALK.test(String(text == null ? '' : text))) return;
        return tip.apply(core.ui, arguments);
      };
      control._replay_drawProgress = function () {};
      const icons = control._updateStatusBar_setToolboxIcon;
      if (icons) {
        control._updateStatusBar_setToolboxIcon = function () {
          const r = core.status.replay, was = r && r.replaying;
          if (r) r.replaying = false;
          try { return icons.apply(control, arguments); } finally { if (r) r.replaying = was; }
        };
      }

      control._replay_finished = function () {
        core.status.replay.replaying = true; // stopReplay() does nothing otherwise
        core.stopReplay(true);
        self.sig.finished = true;
      };
      control._replay_error = function (action) {
        core.status.replay.replaying = false;
        core.status.replay.failed = true;
        if (!self.sig.error) self.sig.error = 'the game refused: ' + String(action == null ? '' : action);
      };

      // The recording ends while the game is asking the player something. A real replay would
      // open a browser prompt at that point. Show the question the way a player sees it and
      // leave it on screen; keep the continuation so that the answer, when it comes with the
      // next command, is played from right here.
      const wants = function (prefixes) {
        if (!core.isReplaying()) return false;
        const next = core.status.replay.toReplay[0];
        return next === undefined || !prefixes.some(function (p) { return String(next).indexOf(p) === 0; });
      };
      const park = function (kind, again) {
        const r = core.status.replay;
        r.toReplay.length = 0;
        r.totalList = core.status.route.slice();
        r.replaying = false;
        self.parkedFn = again;
        self.sig.parked = kind;
        if (kind === 'choices' || kind === 'confirm') {
          try { again(); } catch (e) { console.warn('[viewer] could not draw the question', e); }
        }
      };

      const choices = ev._action_choices;
      ev._action_choices = function (data, x, y, prefix) {
        if (wants(['choices:'])) {
          const open = (data.choices || []).filter(function (c) {
            if (c._disabled) return false;
            if (c.condition == null || c.condition === '') return true;
            try { return core.calValue(c.condition, prefix); } catch (e) { return true; }
          });
          if (open.length > 0) return park('choices', function () { return choices.call(ev, data, x, y, prefix); });
        }
        return choices.call(ev, data, x, y, prefix);
      };
      const confirm = ev._action_confirm;
      ev._action_confirm = function (data, x, y, prefix) {
        if (wants(['choices:'])) return park('confirm', function () { return confirm.call(ev, data, x, y, prefix); });
        return confirm.call(ev, data, x, y, prefix);
      };
      const getInput = ev.__action_getInput;
      ev.__action_getInput = function (hint, isText, callback) {
        if (wants([isText ? 'input2:' : 'input:'])) {
          return park('input', function () { return getInput.call(ev, hint, isText, callback); });
        }
        return getInput.call(ev, hint, isText, callback);
      };
      const wait = ev._action_wait;
      ev._action_wait = function (data, x, y, prefix) {
        if (wants(['input:'])) return park('wait', function () { return wait.call(ev, data, x, y, prefix); });
        return wait.call(ev, data, x, y, prefix);
      };

      // The end of the game: no score upload, no return to the title screen.
      ev.gameOver = function () { self.sig.over = true; };
      const win = ev.win;
      ev.win = function (reason, norank, noexit) {
        if (!noexit) self.sig.over = true;
        return win.apply(ev, arguments);
      };
    }

    // ---------------------------------------------------------------- state

    /** What the game on screen says about itself, to compare with the server's frame. */
    state() {
      const s = this.core && this.core.status;
      if (!s || !s.played || !s.hero) return null;
      const h = s.hero;
      return {
        floor: s.floorId, hp: h.hp, atk: h.atk, def: h.def, gold: h.money,
        x: h.loc.x, y: h.loc.y, routeLen: s.route ? s.route.length : 0,
        parked: this.parkedFn ? this.sig.parked || true : null,
      };
    }

    _stopped() {
      const g = this.sig;
      return g.finished || g.error || g.parked || g.over;
    }

    async _settle(ms) {
      const core = this.core, until = Date.now() + (ms || 8000);
      const busy = () => Object.keys(core.animateFrame.asyncId || {}).length > 0 || core.isMoving();
      while (busy() && Date.now() < until) await sleep(16);
      return !busy();
    }

    async _idle() {
      while (this.playing) await sleep(10);
    }

    /** Finish whatever is being played as fast as the game allows. */
    hurry() {
      if (this.playing) this.rush = true;
    }

    // ---------------------------------------------------------------- moving the game

    /** Replace the whole game state with a save (the game's own format, as JSON text). */
    async load(text) {
      const w = this.win, core = this.core;
      await this._idle();
      this.sig = {};
      this.parkedFn = null;
      let data;
      try { data = w.JSON.parse(text); } catch (e) { return false; }
      const ok = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 15000);
        try {
          core.dom.startPanel.style.display = 'none';
          if (core.status && core.status.event) clearTimeout(core.status.event.interval);
          core.clearMap('all');
          core.loadData(data, () => { clearTimeout(timer); resolve(true); });
        } catch (e) {
          clearTimeout(timer);
          console.warn('[viewer] the game could not load a save', e);
          resolve(false);
        }
      });
      if (ok) await this._settle();
      return ok;
    }

    /**
     * Let the game play `actions` from where it is, with its own animations at `speed`
     * (the game's replay speeds: 1 is a player's pace, 24 skips animation altogether).
     */
    async play(actions, speed) {
      const w = this.win, core = this.core;
      if (!core.status || !core.status.played) return { ok: false, error: 'no game is loaded' };
      await this._idle();
      const list = w.JSON.parse(JSON.stringify(actions)); // arrays must belong to the game's own realm
      const again = this.parkedFn;
      this.parkedFn = null;
      return this._run(actions.length, () => {
        const r = core.status.replay;
        if (again) {
          if (core.status.event) clearTimeout(core.status.event.interval);
          r.replaying = true; r.pausing = false; r.failed = false;
          r.toReplay = list;
          r.totalList = core.status.route.concat(list);
          r.speed = speed || 24;
          again();
        } else {
          core.startReplay(list);
          r.pausing = false;
          r.speed = speed || 24;
          core.replay();
        }
      });
    }

    /** Start a new game with this seed and play a whole route, without animation. */
    async fresh(seed, route) {
      const w = this.win, core = this.core;
      await this._idle();
      this.parkedFn = null;
      const list = w.JSON.parse(JSON.stringify(route || []));
      return this._run(list.length, () => {
        core.clearMap('all');
        core.startGame('', seed, list);
        core.status.replay.pausing = false;
        core.status.replay.speed = 24;
        core.replay();
      });
    }

    async _run(count, start) {
      const core = this.core;
      this.playing = true;
      this.rush = false;
      this.sig = {};
      try {
        start();
        const budget = Date.now() + 15000 + count * 3000;
        while (!this._stopped()) {
          if (Date.now() > budget) { this.sig.error = 'the game did not finish playing in time'; break; }
          const r = core.status.replay;
          if (this.rush && r && r.replaying && r.speed !== 24) r.speed = 24;
          await sleep(12);
        }
        if (!this.sig.error && !this.sig.over) await this._settle();
      } catch (e) {
        this.sig.error = String(e && e.message || e);
        console.warn('[viewer] playing failed', e);
      } finally {
        this.playing = false;
        this.rush = false;
      }
      return { ok: !this.sig.error, parked: this.sig.parked || null, over: !!this.sig.over, error: this.sig.error || null };
    }

    // ---------------------------------------------------------------- size

    /**
     * The game lays itself out for the box it is given: side panels when the box is wider than
     * tall, panels above and below otherwise, and it snaps to a few fixed scales. Measure its
     * natural size both ways once, by asking it.
     */
    measure(frame) {
      const core = this.core;
      const probe = (w, h) => {
        frame.style.width = w + 'px';
        frame.style.height = h + 'px';
        core.resize();
        const s = core.domStyle.scale || 1, g = core.dom.gameGroup.style;
        return { w: parseFloat(g.width) / s, h: parseFloat(g.height) / s, steps: (core.domStyle.availableScale || []).slice() };
      };
      this.nat = { wide: probe(2600, 1500), tall: probe(1500, 2600) };
      return this.nat;
    }

    /** Tell the game its box has changed size. */
    resize() {
      try { this.core.resize(); } catch (e) { console.warn('[viewer] resize failed', e); }
    }
  }

  root.GameDriver = GameDriver;
})(window);
