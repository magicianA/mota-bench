#!/usr/bin/env node
'use strict';
/**
 * Long-lived game server. One process holds one session; a harness talks to it with
 * one JSON object per line on stdin and reads one JSON object per line from stdout.
 *
 *   -> {"id": 1, "cmd": "exec", "line": "show"}
 *   <- {"id": 1, "ok": true, "text": "floor MT1 ...", "info": {"floor": "MT1", "max_floor": 1, ...}}
 *   -> {"id": 2, "cmd": "summary"}
 *   <- {"id": 2, "ok": true, "summary": {"seed": ..., "route": [...], ...}}
 *   -> {"id": 3, "cmd": "mark", "name": "__ckpt_7", "keep": 3}     harness bookmark, hidden from the player
 *   -> {"id": 4, "cmd": "rewind", "name": "__ckpt_7"}              go back to it
 *   -> {"id": 5, "cmd": "quit"}
 *
 * The first line it prints is {"ready": true, ...}. If the engine itself fails (as
 * opposed to the player making an illegal move) it prints {"fault": "..."} and exits
 * with status 3; the session directory on disk still holds the last good route.
 *
 *   node engine/towerd.js --tower vendor/51 --state runs/abc [--seed N]
 */
const path = require('path');
const readline = require('readline');
const { Game } = require('./game');

function parseArgs(argv) {
  const o = { tower: path.resolve(__dirname, '..', 'vendor', '51'), state: null, seed: undefined };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--tower') o.tower = argv[++i];
    else if (argv[i] === '--state') o.state = argv[++i];
    else if (argv[i] === '--seed') o.seed = Number(argv[++i]);
  }
  return o;
}

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const game = await Game.open({ tower: path.resolve(o.tower), stateDir: o.state ? path.resolve(o.state) : null, seed: o.seed });
  send({ ready: true, resumed: !!game.resumed, status: game._statusLine(), seed: game.seed });

  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  for await (const raw of rl) {
    if (!raw.trim()) continue;
    let req;
    try { req = JSON.parse(raw); } catch (e) { send({ ok: false, error: 'bad request: not JSON' }); continue; }
    const id = req.id === undefined ? null : req.id;
    if (req.cmd === 'quit') { send({ id, ok: true }); break; }
    if (req.cmd === 'summary') { send({ id, ok: true, summary: game.summary() }); continue; }
    if (req.cmd === 'exec') {
      const r = game.exec(req.line);
      send({ id, ok: r.ok, text: r.text, info: game.info() });
      continue;
    }
    if (req.cmd === 'peek') { send({ id, ok: true, text: game.peek() }); continue; }
    if (req.cmd === 'info') { send({ id, ok: true, info: game.info() }); continue; }
    if (req.cmd === 'mark') { send(Object.assign({ id }, game.mark(req.name, req.keep || 0))); continue; }
    if (req.cmd === 'rewind') { send(Object.assign({ id }, game.rewind(req.name), { info: game.info() })); continue; }
    send({ id, ok: false, error: 'unknown cmd: ' + req.cmd });
  }
  process.exit(0);
}

main().catch((e) => {
  send({ fault: String(e && e.stack || e) });
  process.exit(3);
});
