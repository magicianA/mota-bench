#!/usr/bin/env node
'use strict';
/**
 * The referee. Boots a fresh engine, replays a route from the very beginning and
 * reports what it achieved. Nothing from the interactive session is trusted: not its
 * snapshots, not its idea of the current state. Only the route and the seed.
 *
 *   node engine/verify.js --tower vendor/51 --route runs/x/state.json [--out result.json] [--current]
 *
 * The route file is any JSON with {seed, route:[...]}. Given a session's state.json it
 * scores the furthest point the session reached; --current scores where it stopped instead.
 */
const fs = require('fs');
const path = require('path');
const { Session } = require('./session');
const { stateHash } = require('./canon');
const view = require('./view');

// Best verified human score for the benchmark condition (pure edition, normal ending,
// ranked by hp), read from the tower's page on 2026-11-12. Several players tie on it.
const HUMAN_RECORD = { condition: 'pure edition, normal ending', hp: 26164, asOf: '2026-11-12' };
const MILESTONES = ['MT11', 'MT21', 'MT31', 'MT41'];

function floorNumber(floorId) {
  const m = /^MT(\d+)$/.exec(floorId || '');
  return m ? Number(m[1]) : null;
}

async function replay(towerDir, seed, route) {
  const s = await Session.open(towerDir);
  s.newGame(seed, route);
  return s;
}

/**
 * @returns {Promise<object>} metrics; `valid` is false when the route contains an action
 * the game refuses, in which case the metrics describe the state just before it.
 */
async function verify(towerDir, seed, route) {
  const t0 = Date.now();
  let s = await replay(towerDir, seed, route);
  let error = null;
  if (s.sig.error) {
    const index = Math.max(0, route.length - s.sig.error.left - 1);
    error = { index, action: route[index], detail: s.sig.error.action, death: s.sig.error.death || null };
    s = await replay(towerDir, seed, route.slice(0, index));
    if (s.sig.error) throw new Error('the prefix before the failing action does not replay either');
  }
  const core = s.core;
  const h = core.status.hero;
  const visited = view.visitedFloors(core);
  const arrivals = {};
  for (const e of s.events) {
    if (e.type !== 'floor' || arrivals[e.floorId]) continue;
    arrivals[e.floorId] = { route_index: e.routeLen, hp: e.stats.hp, atk: e.stats.atk, def: e.stats.def, gold: e.stats.money };
  }
  const milestones = {};
  for (const f of MILESTONES) milestones[f] = arrivals[f] || null;
  if (error === null && s.pending && s.unplayed && s.unplayed.length) {
    // The game asked a question and the route's next action was not an answer.
    const index = s.core.status.route.length;
    error = { index, action: route[index], detail: 'the game was waiting for an answer here', death: null };
  }
  if (error === null && !s.over && core.status.route.length < route.length) {
    // The game went through the recording without objecting but did not take every action
    // of it: somewhere an answer was given to a question the game never asked. A session
    // can record that when it stood on a state the route does not lead to.
    const index = core.status.route.length;
    error = { index, action: route[index], detail: 'the recording has more actions than the game took', death: null };
  }
  const won = !!(s.over && s.over.won);
  const ending = won ? s.over.ending : null;
  const hp = won ? s.over.hp : h.hp;
  const out = {
    valid: error === null,
    error,
    won,
    ending,
    true_ending: won ? /TE/.test(ending || '') : false,
    max_floor: Math.max(0, ...visited.map(floorNumber).filter((n) => n !== null)),
    floor: core.status.floorId,
    hp, atk: h.atk, def: h.def, gold: h.money,
    keys: view.heroInfo(core).keys,
    hp_ratio_to_human_record: won ? Math.round((hp / HUMAN_RECORD.hp) * 10000) / 10000 : null,
    human_record: HUMAN_RECORD,
    route_len: route.length,
    replayed: core.status.route.length,
    waiting_for_input: !!s.pending,
    visited,
    milestones,
    arrivals,
    state_hash: s.pending || s.over ? null : stateHash(s),
    replay_ms: Date.now() - t0,
  };
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = { tower: path.resolve(__dirname, '..', 'vendor', '51') };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--tower') opt.tower = args[++i];
    else if (args[i] === '--route') opt.route = args[++i];
    else if (args[i] === '--out') opt.out = args[++i];
    else if (args[i] === '--current') opt.current = true;
  }
  if (!opt.route) { console.error('usage: verify.js --route FILE [--tower DIR] [--out FILE]'); process.exit(2); }
  const data = JSON.parse(fs.readFileSync(opt.route, 'utf8'));
  if (!Array.isArray(data.route) || typeof data.seed !== 'number') throw new Error('route file needs {seed, route}');
  // A session file also records the furthest point the session ever reached. That is what
  // gets scored: a run may be cut off while the player is scouting from an older save.
  const useBest = !opt.current && data.best && Array.isArray(data.best.route);
  const result = await verify(path.resolve(opt.tower), data.seed, useBest ? data.best.route : data.route);
  result.scored = useBest ? 'furthest point reached during the session' : 'the route as given';
  result.current_route_len = data.route.length;
  const text = JSON.stringify(result, null, 2);
  if (opt.out) fs.writeFileSync(opt.out, text + '\n');
  console.log(text);
  process.exit(0);
}

if (require.main === module) {
  main().catch((e) => { console.error('verifier fault: ' + (e && e.stack || e)); process.exit(3); });
}

module.exports = { verify, HUMAN_RECORD, MILESTONES, floorNumber };
