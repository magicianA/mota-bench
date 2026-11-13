#!/usr/bin/env node
'use strict';
/**
 * Print the canonical state reached by a route, for comparison with the original game
 * running in a real browser (see difftest/README.md).
 *
 *   node engine/statehash.js --route runs/x/state.json [--upto N] [--dump]
 */
const fs = require('fs');
const path = require('path');
const { Session } = require('./session');
const { canonical } = require('./canon');
const crypto = require('crypto');

async function main() {
  const a = process.argv.slice(2);
  const o = { tower: path.resolve(__dirname, '..', 'vendor', '51') };
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--tower') o.tower = a[++i];
    else if (a[i] === '--route') o.route = a[++i];
    else if (a[i] === '--upto') o.upto = Number(a[++i]);
    else if (a[i] === '--dump') o.dump = true;
  }
  const data = JSON.parse(fs.readFileSync(o.route, 'utf8'));
  const route = o.upto ? data.route.slice(0, o.upto) : data.route;
  const s = await Session.open(path.resolve(o.tower));
  s.newGame(data.seed, route);
  const h = s.core.status.hero;
  const canon = canonical(s);
  const out = {
    stop: s.sig, recorded: s.core.status.route.length, floor: s.core.status.floorId,
    hp: h.hp, atk: h.atk, def: h.def, money: h.money, loc: { direction: h.loc.direction, x: h.loc.x, y: h.loc.y },
    canonLen: canon.length, hash: crypto.createHash('sha256').update(canon).digest('hex'),
  };
  if (o.dump) out.canon = canon;
  console.log(JSON.stringify(out, null, o.dump ? 0 : 2));
  process.exit(0);
}

main().catch((e) => { console.error(e.stack || e); process.exit(3); });
