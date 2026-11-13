/*
 * Paste into the browser console of the ORIGINAL game (served from vendor/51 by any static
 * server), while it shows its title screen. It replays a route with the game's own replay
 * system and prints the canonical state hash, to be compared with
 *
 *     node engine/statehash.js --route <file>
 *
 * The canonical form is the same as engine/canon.js: the game's own save data without the
 * fields that depend on wall-clock time, keys sorted.
 *
 *     await motaBenchReplay(SEED, ROUTE_ARRAY)
 *     await motaBenchReplaySave('/_saves/51_save518')     // a save file that carries its route
 */
(function () {
  const strip = (save) => {
    const c = JSON.parse(JSON.stringify(save));
    delete c.time; delete c.guid; delete c.route; delete c.version; delete c.__toReplay__;
    if (c.hero) delete c.hero.statistics;
    return c;
  };
  const sorted = (v) => Array.isArray(v) ? v.map(sorted)
    : (v && typeof v === 'object') ? Object.keys(v).sort().reduce((o, k) => (o[k] = sorted(v[k]), o), {}) : v;
  const sha = async (s) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))))
    .map((b) => b.toString(16).padStart(2, '0')).join('');

  window.motaBenchReplay = async function (seed, route, timeoutMs) {
    const started = Date.now();
    core.startGame('', seed, route.slice());
    core.status.replay.pausing = false;
    core.status.replay.speed = 24;
    core.replay();
    const deadline = started + (timeoutMs || 900000);
    while (Date.now() < deadline) {
      const r = core.status.replay;
      if (r.failed) break;
      if (!r.replaying && r.toReplay.length === 0 && core.status.event && core.status.event.id === 'confirmBox') break;
      await new Promise((res) => setTimeout(res, 100));
    }
    const r = core.status.replay, h = core.status.hero;
    const canon = JSON.stringify(sorted(strip(core.saveData())));
    return {
      done: !r.replaying && !r.failed, failed: !!r.failed, left: r.toReplay.length, recorded: core.status.route.length,
      floor: core.status.floorId, hp: h.hp, atk: h.atk, def: h.def, money: h.money,
      loc: { direction: h.loc.direction, x: h.loc.x, y: h.loc.y },
      canonLen: canon.length, hash: await sha(canon), ms: Date.now() - started,
    };
  };

  window.motaBenchReplaySave = async function (url, timeoutMs) {
    const raw = await (await fetch(url)).text();
    let save = JSON.parse(LZString.decompressFromBase64(raw));
    if (save.data) save = save.data;
    return window.motaBenchReplay(save.hero.flags.__seed__, core.decodeRoute(save.route), timeoutMs);
  };
})();
