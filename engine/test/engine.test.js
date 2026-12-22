'use strict';
/**
 * Regression tests for the headless engine and the session layer.
 *
 * Ground truth comes from the tower package itself: `_saves/` holds saves made by the
 * remake team in a real browser, and a mota-js save contains the full route that led to
 * it. Replaying that route from scratch must reproduce the recorded state. Nothing from
 * the package is copied into this repository; the tests read it from vendor/51.
 *
 *   node --test engine/test/
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Session } = require('../session');
const { Game, DEFAULT_PREFIX } = require('../game');
const { canonical, strip, sorted, diff } = require('../canon');
const { verify } = require('../verify');

const TOWER = path.resolve(__dirname, '..', '..', 'vendor', '51');
const HAVE_TOWER = fs.existsSync(path.join(TOWER, 'index.html'));
const opts = { skip: HAVE_TOWER ? false : 'official tower not downloaded (run scripts/fetch_tower.py)' };

function readSave(session, name) {
  const win = session.env.window;
  let save = win.JSON.parse(win.LZString.decompressFromBase64(fs.readFileSync(path.join(TOWER, '_saves', name), 'utf8')));
  if (save.data) save = save.data;
  return { save, seed: save.hero.flags.__seed__, route: Array.from(session.core.decodeRoute(save.route)) };
}

// Fields the July 2026 build adds at game start that the January saves do not have.
const NEWER_BUILD_ONLY = [/^state\.hero\.items\.constants\.I333/, /^state\.hero\.flags\.fly/, /^state\.hero\.flags\.显示详细信息/];

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

const OPENING = ['move:5:11', 'up', 'move:6:10', 'up', 'move:6:1', 'left', 'left', 'left', 'left', 'left', 'left', 'left',
  'move:1:10', 'down', 'move:5:11', 'up', 'up', 'up'];

test('boots without problems and asks the two opening questions', opts, async () => {
  const s = await Session.open(TOWER);
  assert.deepStrictEqual(s.env.problems, []);
  assert.strictEqual(s.core.firstData.name, '51');
  let r = s.newGame(1);
  assert.strictEqual(r.pending.kind, 'choices');
  assert.strictEqual(r.pending.options.length, 2);
  assert.match(r.pending.options[1].text, /纯净版/);
  r = s.feed(['choices:1']);
  assert.strictEqual(r.pending.kind, 'choices');
  r = s.feed(['choices:1']);
  assert.strictEqual(r.pending, null);
  const h = s.core.status.hero;
  assert.deepStrictEqual([s.core.status.floorId, h.loc.x, h.loc.y, h.hp, h.atk, h.def], ['MT1', 6, 11, 1000, 100, 100]);
  assert.strictEqual(s.core.getFlag('开启特性'), 0);
  assert.deepStrictEqual(s.route, ['choices:1', 'choices:1']);
});

test('the scripted ambush on floor 3 strips the hero and wakes him in the floor 2 cell', opts, async () => {
  const s = await Session.open(TOWER);
  s.newGame(1);
  s.feed(DEFAULT_PREFIX);
  const r = s.feed(OPENING);
  assert.ok(r.ok, JSON.stringify(r.failed));
  const h = s.core.status.hero;
  assert.deepStrictEqual([s.core.status.floorId, h.hp, h.atk, h.def, h.money], ['MT2', 400, 10, 10, 4]);
  assert.ok(r.events.some((e) => e.type === 'text' && /魔王/.test(e.text)));
});

test('a refused action leaves the session right before it, with earlier actions applied', opts, async () => {
  const s = await Session.open(TOWER);
  s.newGame(1);
  s.feed(DEFAULT_PREFIX);
  const r = s.feed(['up', 'move:6:8', 'left']); // (6,8) is behind a locked door
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.failed.index, 1);
  assert.strictEqual(r.applied, 1);
  assert.deepStrictEqual(s.route, ['choices:1', 'choices:1', 'up']);
  const ok = s.feed(['left']);
  assert.ok(ok.ok);
  assert.strictEqual(s.core.status.hero.items.tools.yellowKey, 1);
});

test('answers are required: a move while a choice is pending is rejected up front', opts, async () => {
  const s = await Session.open(TOWER);
  const r0 = s.newGame(1);
  assert.ok(r0.pending);
  const r = s.feed(['up']);
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /waiting for a choice/);
  assert.deepStrictEqual(s.route, []);
});

test('winning is captured at the moment the game reports it', opts, async () => {
  const s = await Session.open(TOWER);
  s.newGame(1);
  s.feed(DEFAULT_PREFIX);
  // Ask the engine to run its own "win" event, as the last floor's script does.
  s.sig = {};
  s.core.insertAction(s._in([{ type: 'win', reason: '测试结局' }]));
  s._pump('win event');
  assert.deepStrictEqual([s.over.won, s.over.ending, s.over.hp], [true, '测试结局', 1000]);
});

test('developer save, 84 actions to floor 4: replay reproduces the recorded hero', opts, async () => {
  const s = await Session.open(TOWER);
  const { save, seed, route } = readSave(s, '51_save3');
  s.newGame(seed, route);
  assert.ok(s.sig.finished, JSON.stringify(s.sig));
  const h = s.core.status.hero;
  assert.deepStrictEqual([s.core.status.floorId, h.hp, h.atk, h.def, h.money, h.loc.x, h.loc.y],
    [save.floorId, save.hero.hp, save.hero.atk, save.hero.def, save.hero.money, save.hero.loc.x, save.hero.loc.y]);
});

test('developer save, 1975 actions to floor 41: full state matches what the browser recorded', opts, async () => {
  const s = await Session.open(TOWER);
  const { save, seed, route } = readSave(s, '51_save518');
  s.newGame(seed, route);
  assert.ok(s.sig.finished, JSON.stringify(s.sig));
  assert.strictEqual(s.core.status.route.length, route.length);
  const h = s.core.status.hero;
  assert.deepStrictEqual([s.core.status.floorId, h.hp, h.atk, h.def, h.money], ['MT41', 87, 186, 133, 2156]);
  const mine = sorted(strip(s.core.saveData())), theirs = sorted(strip(save));
  const unexpected = diff(mine, theirs).filter((d) => !NEWER_BUILD_ONLY.some((re) => re.test(d)));
  assert.deepStrictEqual(unexpected, [], 'hero, items, flags or a floor map differ from the browser save');
});

test('feeding in pieces, undoing and reloading end in the same state as one continuous replay', opts, async () => {
  const ref = await Session.open(TOWER);
  const { seed, route: full } = readSave(ref, '51_save518');
  const N = 500;
  const body = full.slice(DEFAULT_PREFIX.length, N);
  ref.newGame(seed, full.slice(0, N));
  assert.ok(ref.sig.finished);
  const want = canonical(ref);

  const s = await Session.open(TOWER);
  s.newGame(seed);
  s.feed(DEFAULT_PREFIX);
  const rand = rng(7);
  let i = 0, saved = null;
  while (i < body.length) {
    const n = Math.min(body.length - i, 1 + Math.floor(rand() * 25));
    const r = s.feed(body.slice(i, i + n));
    assert.ok(r.ok && !r.inconsistent, 'chunk at ' + i + ': ' + JSON.stringify(r.failed || r.inconsistent));
    assert.strictEqual(r.pending, null, 'the recorded route answers every question itself');
    i += n;
    const dice = rand();
    if (dice < 0.2) {
      const k = 1 + Math.floor(rand() * Math.min(40, i));
      s.undo(k);
      i -= k;
    } else if (dice < 0.3) {
      saved = { route: s.route, at: i };
    } else if (dice < 0.4 && saved) {
      s.goto(saved.route);
      i = saved.at;
    }
  }
  assert.deepStrictEqual(s.route, full.slice(0, N));
  const got = canonical(s);
  if (got !== want) assert.fail('states differ:\n' + diff(JSON.parse(got), JSON.parse(want)).join('\n'));
});

test('looking at other floors after an undo changes nothing in the game', opts, async () => {
  const g = await Game.open({ tower: TOWER, stateDir: null });
  const { seed, route } = readSave(g.s, '51_save518');
  // Stop short of the end, so that the undo starts from a snapshot. A floor loaded from a
  // snapshot has no blocks yet, which is what the overlay tripped over.
  g.s.goto(route.slice(0, route.length - 5));
  assert.ok(g.s.feed(route.slice(route.length - 5)).ok);
  g.exec('undo 1');
  const core = g.s.core;
  const ratio = core.status.thisMap.ratio;
  const want = canonical(g.s);
  let valued = 0;
  for (let n = 1; n <= 40; n++) {
    const r = g.exec('show ' + n);
    if (/item values on this floor/.test(r.text)) valued++;
    // The game's item overlay borrows the current floor's ratio; a floor of another zone
    // used to leave its own there, and the hero's next gem or potion was worth less.
    assert.strictEqual(core.status.thisMap.ratio, ratio, 'show ' + n + ' left its item ratio on the current floor');
  }
  assert.ok(valued > 10, 'item values are shown for floors loaded from a snapshot, got ' + valued);
  assert.strictEqual(canonical(g.s), want);
});

test('a session resumes from disk in a new process and continues identically', opts, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mota-test-'));
  try {
    const a = await Game.open({ tower: TOWER, stateDir: dir, seed: 3 });
    a.exec('g5,11 u g6,10 u g6,1 lll');
    a.exec('save here');
    a.exec('llll');
    const before = canonical(a.s);
    const b = await Game.open({ tower: TOWER, stateDir: dir });
    assert.ok(b.resumed);
    assert.deepStrictEqual(b.s.route, a.s.route);
    assert.strictEqual(canonical(b.s), before);
    assert.match(b.exec('load here').text, /loaded "here"/);
    assert.strictEqual(b.core.status.floorId, 'MT1');
    const out = b.exec('llll');
    assert.match(out.text, /arrived on MT2/);
    assert.strictEqual(canonical(b.s), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an answer to a question the game never asked is refused, with the actions before it applied', opts, async () => {
  const g = await Game.open({ tower: TOWER, seed: 3 });
  const before = g.s.route.length;
  const out = g.exec('l pick:0');
  assert.strictEqual(out.ok, false);
  assert.match(out.text, /nothing was waiting for an answer/);
  assert.strictEqual(g.s.route.length, before + 1);      // the step was played, the answer was not
  assert.strictEqual(g.exec('r').ok, true);              // and the game carries on
});

test('a command the game plays without recording all of it is refused, undone and written down', opts, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mota-test-'));
  try {
    const g = await Game.open({ tower: TOWER, stateDir: dir, seed: 3 });
    g.exec('g5,11 u g6,10 u g6,1 lll');
    const before = canonical(g.s);
    const routeBefore = g.s.route.slice();
    // The game does play the actions, but one of them never reaches the route.
    const real = g.s._run.bind(g.s);
    let once = true;
    g.s._run = (actions) => {
      const r = real(actions);
      if (once && !r.failed) { once = false; r.inconsistent = { expected: routeBefore.length + actions.length, recorded: routeBefore.length + actions.length - 1 }; }
      return r;
    };
    const out = g.exec('lll');
    g.s._run = real;
    assert.strictEqual(out.ok, false);
    assert.match(out.text, /did not write all of that command into the recording/);
    assert.deepStrictEqual(g.s.route, routeBefore);
    assert.strictEqual(canonical(g.s), before);
    const faults = fs.readFileSync(path.join(dir, 'faults.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.strictEqual(faults.length, 1);
    assert.strictEqual(faults[0].line, 'lll');
    // and the game goes on from where it stood
    assert.strictEqual(g.exec('lll').ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the referee replays cold and reports floors, milestones and validity', opts, async () => {
  const probe = await Session.open(TOWER);
  const { seed, route } = readSave(probe, '51_save518');
  const good = await verify(TOWER, seed, route.slice(0, 700));
  assert.strictEqual(good.valid, true);
  assert.strictEqual(good.won, false);
  assert.ok(good.max_floor >= 11, 'reached ' + good.max_floor);
  assert.ok(good.milestones.MT11 && good.milestones.MT11.route_index > 0);
  const bad = route.slice(0, 40).concat(['move:0:0'], route.slice(40, 60));
  const res = await verify(TOWER, seed, bad);
  assert.strictEqual(res.valid, false);
  assert.strictEqual(res.error.index, 40);
  assert.strictEqual(res.replayed, 40);
});

test('the furthest point ever reached is what gets scored, not where the session stopped', opts, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mota-test-'));
  try {
    const g = await Game.open({ tower: TOWER, stateDir: dir, seed: 3 });
    g.exec('g5,11 u g6,10 u g6,1 lll llll');     // up to floor 2
    assert.strictEqual(g.info().max_floor, 2);
    g.exec('restart');                            // the run could be cut off right here
    assert.strictEqual(g.info().max_floor, 1);
    assert.strictEqual(g.info().best_floor, 2);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.strictEqual(state.route.length, 2);
    assert.strictEqual(state.best.route.length, 14);
    const res = await verify(TOWER, state.seed, state.best.route);
    assert.strictEqual(res.max_floor, 2);
    // a harness rewind (resume after a crash) discards what came after the mark, achievements too
    g.mark('__m1');
    g.exec('g5,11 u g6,10 u g6,1 lll llll');
    g.rewind('__m1');
    assert.strictEqual(g.info().best_floor, 2);
    assert.strictEqual(g.best.route.length, 14);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a route that skips a question the game asks is invalid', opts, async () => {
  const res = await verify(TOWER, 1, ['choices:1', 'up', 'left']); // second opening question unanswered
  assert.strictEqual(res.valid, false);
  assert.strictEqual(res.error.index, 1);
  assert.match(res.error.detail, /waiting for an answer/);
});

test('a question in the middle of a run of actions says which cell set it off', async () => {
  const g = await Game.open({ tower: TOWER });
  for (const c of ['l u r u u', 'u g6,1 llll', 'l', 'g1,10 d', 'rrruuuuuu', 'u', 'u', 'll ddd', 'd', 'dd rrr uuuuuuuu', 'l u u r r d d l u g10,5 r u']) g.exec(c);
  const r = g.exec('g6,5 r g11,5 u d d l');
  assert.strictEqual(r.ok, false);
  assert.match(r.text, /stopped to ask you something at \(11,4\) \(N\d+ [^)]+\), during "u" \(action 4 of 7\)/);
  assert.match(r.text, /remaining 3 actions were not applied/);
  assert.doesNotMatch(r.text, /did nothing/, 'the step that started the conversation is not reported as wasted');
  assert.match(r.text, /WAITING FOR YOUR CHOICE/);
});

test('a scene that carries the hero away ends the command there', opts, async () => {
  const start = ['l u r u u', 'u g6,1 llll', 'l', 'g1,10 d'];
  const g = await Game.open({ tower: TOWER });
  for (const c of start) g.exec(c);
  const before = g.s.route.length;
  const r = g.exec('rrruuuuuu');
  // Stepping on (5,9) of floor 3 starts the demon king's scene: stats are taken and the hero wakes in a cell on floor 2.
  assert.strictEqual(r.ok, false);
  assert.strictEqual(g.s.route.length, before + 5, 'the four steps planned for floor 3 are not walked in the cell');
  assert.match(r.text, /at \(5,9\): "魔王/);
  assert.match(r.text, /what happened at \(5,9\) during "rrruuuuuu" \(action 5 of 9\) moved you to MT2 \(3,8\); the remaining 4 actions were not applied/);
  assert.match(r.text, /you: {2}MT3 \(2,11\) -> MT2 \(3,8\) {3}hp 1000 -> 400 {3}atk 100 -> 10 {3}def 100 -> 10/);
  assert.doesNotMatch(r.text, /"小偷:/, 'the next scene has not been walked into');

  // Stairs carry the hero to another floor too, but nobody speaks: the command goes on.
  const g2 = await Game.open({ tower: TOWER });
  const r2 = g2.exec('l u r u u u g6,1 llll l');
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(g2.core.status.floorId, 'MT2');

  // A session recorded before this rule replays the way it was played.
  const old = await Game.open({ tower: TOWER, rules: 1 });
  for (const c of start) old.exec(c);
  old.exec('rrruuuuuu');
  assert.strictEqual(old.s.route.length, before + 9);
});

test('an action that makes somebody speak ends the command, and what it set off is attributed', opts, async () => {
  const g = await Game.open({ tower: TOWER });
  for (const c of ['l u r u u', 'u g6,1 llll', 'l', 'g1,10 d', 'rrruuuuuu', 'u', 'u']) g.exec(c);
  // The thief stands at the foot of the corridor and talks when the hero reaches him; nobody is carried anywhere.
  const before = g.s.route.length;
  const r = g.exec('ll ddd');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(g.s.route.length, before + 4);
  assert.match(r.text, /somebody spoke at \(1,9\).* during "ddd" \(action 4 of 5\), so the command stopped there for you to look; the remaining 1 action was not applied/);
  // Speakers are shown by the name the game shows, never by an internal id.
  assert.doesNotMatch(r.text, /"[a-zA-Z]+: /);
});
