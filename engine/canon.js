'use strict';
/**
 * A canonical, comparable form of the game state: the game's own save data with the
 * fields that depend on wall-clock time or on the machine removed and keys sorted.
 * Two sessions are in the same state exactly when their canonical strings are equal.
 */
const crypto = require('crypto');

function strip(save) {
  const c = JSON.parse(JSON.stringify(save));
  delete c.time; delete c.guid; delete c.route; delete c.version; delete c.__toReplay__;
  if (c.hero) delete c.hero.statistics;
  return c;
}

function sorted(v) {
  if (Array.isArray(v)) return v.map(sorted);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = sorted(v[k]);
    return o;
  }
  return v;
}

function canonical(session) {
  return JSON.stringify(sorted(strip(session.core.saveData())));
}

function stateHash(session) {
  return crypto.createHash('sha256').update(canonical(session)).digest('hex');
}

/** Human-readable differences between two canonical objects (for test failures). */
function diff(a, b, pre, out, limit) {
  out = out || []; limit = limit || 30; pre = pre || 'state';
  if (out.length >= limit) return out;
  const ta = a === null ? 'null' : Array.isArray(a) ? 'array' : typeof a;
  const tb = b === null ? 'null' : Array.isArray(b) ? 'array' : typeof b;
  if (ta !== tb) { out.push(pre + ': ' + JSON.stringify(a).slice(0, 60) + ' != ' + JSON.stringify(b).slice(0, 60)); return out; }
  if (ta === 'object' || ta === 'array') {
    const keys = new Set(Object.keys(a).concat(Object.keys(b)));
    for (const k of keys) {
      if (!(k in a)) out.push(pre + '.' + k + ': only in second: ' + JSON.stringify(b[k]).slice(0, 60));
      else if (!(k in b)) out.push(pre + '.' + k + ': only in first: ' + JSON.stringify(a[k]).slice(0, 60));
      else diff(a[k], b[k], pre + '.' + k, out, limit);
      if (out.length >= limit) break;
    }
  } else if (a !== b) out.push(pre + ': ' + JSON.stringify(a) + ' != ' + JSON.stringify(b));
  return out;
}

module.exports = { canonical, stateHash, strip, sorted, diff };
