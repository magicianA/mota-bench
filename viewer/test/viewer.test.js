'use strict';
/**
 * The viewer server's contract with the page, checked without a browser.
 *
 * The page shows a moment of a session by loading the game's own save into the original
 * game and playing the few actions that came after it. That only shows the right picture if
 * "save + tail" really is the frame's state, so this replays it in a second engine and compares.
 *
 *   node --test viewer/test/viewer.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { Game } = require('../../engine/game');
const { Session } = require('../../engine/session');

const ROOT = path.resolve(__dirname, '..', '..');
const TOWER = path.join(ROOT, 'vendor', '51');

// The opening of the Codex pilot: walking, a floor change, a command the game refuses,
// a scene that carries the hero off in the middle of a command, an altar that asks a question, the answer, and a look.
const COMMANDS = [
  'show', 'l u r u u', 'u g6,1 llll', 'l', 'g1,10 d', 'g5,4 u u u l d d r r u u d l', 'rrruuuuuu', 'u', 'u', 'll ddd', 'd',
  'dd rrr uuuuuuuu', 'l u u r r d d l u g10,5 r u', 'g6,5 r g11,5 u', 'pick:0', 'show', 'undo 3',
  // back to an earlier point, a save there, a step on, back again, and then the load of a save
  // that lies further along the very line the hero is standing on
  'save here', 'undo 2', 'load here',
];

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function get(port, url) {
  const res = await fetch('http://127.0.0.1:' + port + url);
  return { status: res.status, type: res.headers.get('content-type') || '', text: await res.text() };
}

test('every frame is the game\'s own save plus the actions played since', { timeout: 120000 }, async (t) => {
  if (!fs.existsSync(path.join(TOWER, 'main.js'))) return t.skip('vendor/51 is missing: run scripts/fetch_tower.py');

  const runs = fs.mkdtempSync(path.join(os.tmpdir(), 'mota-viewer-'));
  const game = await Game.open({ tower: TOWER, stateDir: path.join(runs, 's1') });
  const replies = COMMANDS.map((line) => game.exec(line));
  const seed = game.seed;

  const port = await freePort();
  const server = spawn(process.execPath, [path.join(ROOT, 'viewer', 'server.js'), '--port', String(port), '--runs', runs, '--tower', TOWER],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { server.kill(); fs.rmSync(runs, { recursive: true, force: true }); });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (d) => { if (String(d).includes('viewer on')) resolve(); });
    server.on('exit', (code) => reject(new Error('the viewer server exited with ' + code)));
  });

  const sessions = JSON.parse((await get(port, '/api/sessions')).text);
  assert.deepStrictEqual(sessions.map((s) => s.id), ['s1']);
  assert.strictEqual(sessions[0].commands, COMMANDS.length);

  const frames = [];
  let status = null;
  for (let i = 0; i < 100 && frames.length < COMMANDS.length; i++) {
    const r = JSON.parse((await get(port, '/api/session/s1/poll?f=' + frames.length + '&e=0')).text);
    frames.push(...r.frames);
    status = r.status;
  }
  assert.strictEqual(frames.length, COMMANDS.length);
  assert.strictEqual(status.seed, seed);

  // The replay in the server reproduces what the session logged, command by command.
  frames.forEach((f, i) => {
    assert.strictEqual(f.line, COMMANDS[i]);
    assert.strictEqual(f.ok, !!replies[i].ok, 'frame ' + i + ' ok');
    assert.strictEqual(f.desync, false, 'frame ' + i + ' agrees with the log');
    assert.match(f.base, /^\d+\.[0-9a-z]+$/, 'frame ' + i + ' has a save');
    assert.ok(Array.isArray(f.tail));
    assert.ok(f.view.screen.includes('floor MT'), 'frame ' + i + ' carries the text the model would see');
  });

  const refused = frames[5], carried = frames[6], spoke = frames[9], asking = frames[13], answered = frames[14], undone = frames[16];
  assert.strictEqual(refused.ok, false);
  assert.deepStrictEqual(refused.d, [], 'a refused command adds nothing to the recording');
  assert.strictEqual(carried.ok, false, 'the scene on floor 3 ends the command');
  assert.strictEqual(carried.d.length, 5, 'only the actions up to the scene are in the recording');
  assert.strictEqual(carried.floor, 'MT2');
  assert.strictEqual(spoke.ok, false, 'a character who speaks ends the command too');
  assert.strictEqual(spoke.d.length, 4);
  assert.ok(asking.waiting, 'the altar asks a question');
  assert.ok(asking.tail.length > 0, 'a waiting game cannot be saved: the frame is an earlier save plus a tail');
  assert.deepStrictEqual(answered.d, ['choices:0']);
  assert.deepStrictEqual(answered.tail, []);
  assert.strictEqual(undone.d, null, 'undo does not extend the recording, the page has to jump');
  // The page draws an undo or a load as a branch off the frame it went back to.
  const saved = frames[17], back = frames[18], loaded = frames[19];
  frames.forEach((f) => { if (f !== undone && f !== back && f !== loaded) assert.strictEqual(f.from, null, 'frame ' + f.i + ' continues its line'); });
  assert.ok(loaded.routeLen > back.routeLen, 'the load goes forward along the same recording');
  assert.strictEqual(loaded.d, null, 'a load plays nothing, however far forward it lands');
  assert.strictEqual(loaded.from, saved.i, 'and it lands on the frame that made the save');
  assert.ok(undone.from >= 0 && undone.from < undone.i, 'the undo names the frame it went back to');
  assert.ok(frames[undone.from].routeLen <= undone.routeLen);
  assert.ok(frames[undone.from + 1].routeLen > undone.routeLen, 'and no later frame is a closer start');

  // Load each save into a second engine and play the tail: that must be the frame.
  const s = await Session.open(TOWER);
  s.seed = seed;
  const seen = new Set();
  for (const f of frames) {
    const res = await get(port, '/api/session/s1/save?k=' + encodeURIComponent(f.base));
    assert.strictEqual(res.status, 200);
    if (!seen.has(f.base)) {
      seen.add(f.base);
      const save = JSON.parse(res.text);
      assert.ok(save.hero && save.maps && save.route, 'the save is in the game\'s own format');
    }
    s._load(res.text);
    if (f.tail.length) {
      const r = s._run(f.tail);
      assert.ok(!r.failed, 'frame ' + f.i + ': the tail replays');
    }
    const st = s.core.status, h = st.hero;
    assert.deepStrictEqual(
      { floor: st.floorId, hp: h.hp, atk: h.atk, def: h.def, gold: h.money, x: h.loc.x, y: h.loc.y, routeLen: st.route.length, waiting: !!s.pending },
      { floor: f.floor, hp: f.hp, atk: f.atk, def: f.def, gold: f.gold, x: f.hero.x, y: f.hero.y, routeLen: f.routeLen, waiting: !!f.waiting },
      'frame ' + f.i + ' (' + f.line + ')');
  }

  // The page runs the original game from here, and nothing outside the tower is reachable.
  const main = await get(port, '/tower/main.js');
  assert.strictEqual(main.status, 200);
  assert.match(main.type, /javascript/);
  assert.strictEqual((await get(port, '/tower/index.html')).status, 200);
  assert.strictEqual((await get(port, '/driver.js')).status, 200);
  for (const escape of ['/tower/..%2f..%2fpyproject.toml', '/tower/%2e%2e/%2e%2e/pyproject.toml', '/tower/../../pyproject.toml']) {
    const r = await get(port, escape);
    assert.notStrictEqual(r.status, 200, escape + ' must not leave the tower');
    assert.ok(!r.text.includes('inspect-ai'), escape + ' must not leak a file');
  }
  assert.strictEqual((await get(port, '/api/session/s1/save?k=nope')).status, 404);
});
