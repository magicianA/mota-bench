#!/usr/bin/env node
'use strict';
/**
 * Interactive play for a human: the engine stays loaded and every line you type is one
 * `tower` command, the same ones an agent has. The session is saved after each command,
 * so quitting and starting again continues where you were.
 *
 *   bin/play [session-dir]        default runs/me
 */
const path = require('path');
const readline = require('readline');
const { Game } = require('./game');

async function main() {
  const root = path.resolve(__dirname, '..');
  const state = path.resolve(process.argv[2] || process.env.TOWER_STATE || path.join(root, 'runs', 'me'));
  const tower = path.resolve(process.env.TOWER_DIR || path.join(root, 'vendor', '51'));
  const game = await Game.open({ tower, stateDir: state });

  console.log('session: ' + path.relative(process.cwd(), state) + (game.resumed ? '  (continued)' : '  (new game)'));
  console.log('type a command and press Enter. "help" lists them, an empty line shows the floor again, "q" quits.\n');
  console.log(game.exec('show').text);

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '\ntower> ' });
  rl.prompt();
  rl.on('line', (raw) => {
    const line = raw.trim();
    if (/^(q|quit|exit)$/i.test(line)) return rl.close();
    try {
      console.log(game.exec(line || 'show').text);
    } catch (e) {
      console.error('engine fault: ' + (e && e.stack || e));
    }
    rl.prompt();
  });
  rl.on('close', () => { console.log('\nsaved in ' + path.relative(process.cwd(), state)); process.exit(0); });
}

main().catch((e) => { console.error('engine fault: ' + (e && e.stack || e)); process.exit(3); });
