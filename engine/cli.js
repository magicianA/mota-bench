#!/usr/bin/env node
'use strict';
/**
 * One-shot command line: boots the engine, resumes the session stored in --state,
 * runs the command(s), saves, exits. Slower per call than the server (towerd.js)
 * but needs nothing running in the background.
 *
 *   node engine/cli.js --tower vendor/51 --state runs/dev show
 *   node engine/cli.js --tower vendor/51 --state runs/dev "uu g3,4 r" ";" show
 */
const path = require('path');
const { Game } = require('./game');

function parseArgs(argv) {
  const opts = { tower: process.env.TOWER_DIR || path.resolve(__dirname, '..', 'vendor', '51'), state: process.env.TOWER_STATE || null, seed: null };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tower') opts.tower = argv[++i];
    else if (a === '--state') opts.state = argv[++i];
    else if (a === '--seed') opts.seed = Number(argv[++i]);
    else rest.push(a);
  }
  return { opts, rest };
}

async function main() {
  const { opts, rest } = parseArgs(process.argv.slice(2));
  if (!opts.state) { console.error('a session directory is required: --state DIR (or TOWER_STATE)'); process.exit(2); }
  const game = await Game.open({ tower: path.resolve(opts.tower), stateDir: path.resolve(opts.state), seed: opts.seed == null ? undefined : opts.seed });
  const lines = rest.join(' ').split(';').map((s) => s.trim()).filter(Boolean);
  if (!lines.length) lines.push('show');
  let ok = true;
  for (const line of lines) {
    if (lines.length > 1) console.log('> ' + line);
    const r = game.exec(line);
    console.log(r.text);
    ok = ok && r.ok;
  }
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error('engine fault: ' + (e && e.stack || e)); process.exit(3); });
