'use strict';
/**
 * Boots the tower's own mota-js engine without a browser.
 *
 * jsdom supplies the DOM. Everything that would make the run non-deterministic or
 * touch the outside world is replaced here: timers and the clock (virtual time),
 * image loading (dimensions read from the file header), audio, canvas drawing,
 * XMLHttpRequest (local files only) and localforage (in memory).
 *
 * Rule inherited from the baba-is-harbor postmortem: stubs must be loud. Anything
 * the engine asks for that is not explicitly provided throws or is recorded in
 * `env.problems`, and callers treat a non-empty `problems` as a failed run.
 */
const fs = require('fs');
const path = require('path');
const { JSDOM, ResourceLoader, VirtualConsole } = require('jsdom');

const ORIGIN = 'http://mota.local';
const EPOCH = Date.UTC(2026, 0, 1); // fixed wall clock for the game
const EXPECTED_MISS = 'expected miss: batch endpoint';

// ---------------------------------------------------------------- virtual clock

class VClock {
  constructor() {
    this.now = 0;
    this.seq = 0;
    this.timers = new Map();
    this.fired = 0;
  }
  _add(kind, fn, delay, args, interval) {
    const id = ++this.seq;
    if (typeof fn !== 'function') return id; // setTimeout(null) is used as an id generator
    delay = Number(delay);
    if (!(delay > 0)) delay = 0;
    this.timers.set(id, { id, kind, fn, args, at: this.now + delay, interval });
    return id;
  }
  setTimeout(fn, delay, ...args) { return this._add('timeout', fn, delay, args, 0); }
  setInterval(fn, delay, ...args) {
    delay = Number(delay);
    if (!(delay >= 1)) delay = 1;
    return this._add('interval', fn, delay, args, delay);
  }
  requestAnimationFrame(fn) { return this._add('raf', fn, 16, [], 0); }
  clear(id) { this.timers.delete(id); }
  pending(kind) {
    let n = 0;
    for (const t of this.timers.values()) if (!kind || t.kind === kind) n++;
    return n;
  }
  /** Run the earliest timer. Returns false when nothing is scheduled. */
  step() {
    let best = null;
    for (const t of this.timers.values()) {
      if (best === null || t.at < best.at || (t.at === best.at && t.id < best.id)) best = t;
    }
    if (best === null) return false;
    if (best.at > this.now) this.now = best.at;
    if (best.interval) best.at = this.now + best.interval;
    else this.timers.delete(best.id);
    this.fired++;
    if (best.kind === 'raf') best.fn(this.now);
    else best.fn(...best.args);
    return true;
  }
}

// ---------------------------------------------------------------- image headers

function imageSize(buf) {
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 10 && buf.toString('latin1', 0, 3) === 'GIF') {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) { off++; continue; }
      const marker = buf[off + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: buf.readUInt16BE(off + 7), height: buf.readUInt16BE(off + 5) };
      }
      off += 2 + buf.readUInt16BE(off + 2);
    }
  }
  throw new Error('cannot read image dimensions');
}

// ---------------------------------------------------------------- resources

class LocalLoader extends ResourceLoader {
  constructor(root, env) {
    super();
    this.root = root;
    this.env = env;
  }
  fetch(url) {
    const file = resolveLocal(this.root, url);
    if (file === null) {
      this.env.problems.push('blocked external resource: ' + url);
      return Promise.reject(new Error('blocked external resource: ' + url));
    }
    if (file.endsWith(path.join('libs', 'thirdparty', 'localforage.min.js'))) {
      return Promise.resolve(Buffer.from('/* replaced by an in-memory store */'));
    }
    if (path.basename(file).startsWith('__all_') || file.startsWith(path.join(this.root, '_server') + path.sep)) {
      // Batch endpoints and _server/ (the map editor's file API) exist only on the tower's
      // own dev server. A static host answers 404 and the engine carries on without them.
      return Promise.reject(new Error(EXPECTED_MISS));
    }
    return fs.promises.readFile(file);
  }
}

/** Map a page URL to a file under the tower directory; null if it points elsewhere. */
function resolveLocal(root, url) {
  let u;
  try { u = new URL(url, ORIGIN + '/'); } catch (e) { return null; }
  if (u.origin !== ORIGIN) return null;
  const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
  const file = path.resolve(root, rel);
  if (file !== root && !file.startsWith(root + path.sep)) return null;
  return file;
}

// ---------------------------------------------------------------- canvas

const CTX_NOOP = new Set([
  'fillRect', 'clearRect', 'strokeRect', 'drawImage', 'beginPath', 'closePath', 'moveTo', 'lineTo',
  'arc', 'arcTo', 'rect', 'roundRect', 'ellipse', 'fill', 'stroke', 'clip', 'save', 'restore',
  'translate', 'rotate', 'scale', 'setTransform', 'transform', 'resetTransform', 'fillText',
  'strokeText', 'quadraticCurveTo', 'bezierCurveTo', 'setLineDash', 'putImageData',
]);
const CTX_DEFAULTS = {
  fillStyle: '#000000', strokeStyle: '#000000', font: '10px sans-serif', globalAlpha: 1, lineWidth: 1,
  textAlign: 'start', textBaseline: 'alphabetic', filter: 'none', imageSmoothingEnabled: true,
  globalCompositeOperation: 'source-over', shadowBlur: 0, shadowColor: 'rgba(0,0,0,0)',
  shadowOffsetX: 0, shadowOffsetY: 0, lineCap: 'butt', lineJoin: 'miter', miterLimit: 10,
  lineDashOffset: 0, direction: 'ltr', mozImageSmoothingEnabled: true,
  webkitImageSmoothingEnabled: true, msImageSmoothingEnabled: true, imageSmoothingQuality: 'low',
  letterSpacing: '0px', wordSpacing: '0px', fontKerning: 'auto',
};

function textWidth(text, font) {
  const m = /(\d+(?:\.\d+)?)px/.exec(font || '');
  const size = m ? parseFloat(m[1]) : 10;
  let w = 0;
  for (const ch of String(text)) w += ch.charCodeAt(0) > 0x2e80 ? size : size * 0.55;
  return w;
}

function makeContext(canvas, env) {
  const state = Object.assign({ canvas }, CTX_DEFAULTS);
  return new Proxy(state, {
    get(t, k) {
      if (k in t) return t[k];
      if (typeof k === 'symbol') return undefined;
      // The engine keeps its own bookkeeping on contexts (_px, _py, ...). No real canvas
      // API starts with an underscore, so these read as undefined just like in a browser.
      if (k.charCodeAt(0) === 95) return undefined;
      if (CTX_NOOP.has(k)) return () => {};
      if (k === 'measureText') return (s) => ({ width: textWidth(s, t.font) });
      if (k === 'createPattern') return () => ({});
      if (k === 'createLinearGradient' || k === 'createRadialGradient' || k === 'createConicGradient') {
        return () => ({ addColorStop() {} });
      }
      if (k === 'getLineDash') return () => [];
      if (k === 'getTransform') return () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
      if (k === 'getImageData' || k === 'isPointInPath' || k === 'isPointInStroke') {
        return () => { throw new Error('canvas.' + k + ' called: pixel-reading logic cannot run headless'); };
      }
      const msg = 'canvas context: unknown property "' + k + '"';
      env.problems.push(msg);
      throw new Error(msg);
    },
    set(t, k, v) { t[k] = v; return true; },
  });
}

// ---------------------------------------------------------------- boot

/**
 * @param {string} towerDir absolute path of the unpacked tower (contains index.html)
 * @param {{replayChecking?: boolean, bootTimeoutMs?: number}} opts
 */
async function boot(towerDir, opts = {}) {
  const root = path.resolve(towerDir);
  const env = {
    root,
    clock: new VClock(),
    problems: [],      // anything here means the run cannot be trusted
    consoleErrors: [], // console.error / console.warn from the game, kept for inspection
    blockedPosts: [],  // network calls the game attempted
    window: null, core: null, main: null,
  };
  const clock = env.clock;

  let html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const bootCall = "main.init('play');main.listen();";
  if (!html.includes(bootCall)) throw new Error('index.html: boot call not found');
  // `main.replayChecking` is the switch the site's backend verifier sets. The tower's plugins
  // then return undefined from several drawing functions and rely on stubs that only the
  // official verifier has. Leave it off by default: the plugins run exactly as in a browser
  // and only the canvas calls at the very end do nothing.
  const flag = opts.replayChecking ? 'main.replayChecking = true;' : '';
  html = html.replace(bootCall, flag + "main.init('play', function () { window.__motaBooted = true; });main.listen();");

  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => {
    const text = String(e && (e.detail && (e.detail.stack || e.detail.message) || e.stack || e.message) || e);
    if (text.includes(EXPECTED_MISS) || /__all_[a-z]+__|_server\//.test(text)) return;
    env.problems.push('jsdom: ' + (e && (e.detail && e.detail.stack || e.stack || e.message) || e));
  });
  vc.on('error', (...a) => { env.consoleErrors.push(['error', a.map(fmt).join(' ')]); });
  vc.on('warn', (...a) => { env.consoleErrors.push(['warn', a.map(fmt).join(' ')]); });
  if (opts.echoConsole) {
    vc.on('log', (...a) => process.stderr.write('[game] ' + a.map(fmt).join(' ') + '\n'));
    vc.on('info', (...a) => process.stderr.write('[game] ' + a.map(fmt).join(' ') + '\n'));
  }

  const dom = new JSDOM(html, {
    url: ORIGIN + '/index.html',
    runScripts: 'dangerously',
    resources: new LocalLoader(root, env),
    virtualConsole: vc,
    pretendToBeVisual: false,
    beforeParse(window) { install(window, env); },
  });
  const window = dom.window;
  env.window = window;
  env.dom = dom;

  const deadline = Date.now() + (opts.bootTimeoutMs || 60000);
  while (!window.__motaBooted) {
    if (env.problems.length) throw new Error('boot failed:\n' + env.problems.join('\n'));
    if (Date.now() > deadline) throw new Error('boot timed out; pending timers: ' + clock.pending());
    // Resource loading is real async I/O; game timers are virtual. Alternate between them.
    let n = 0;
    while (n++ < 2000 && clock.pending('timeout') > 0 && runDueTimeout(clock)) { /* drain */ }
    await new Promise((r) => setImmediate(r));
  }
  env.core = window.core;
  env.main = window.main;
  // The engine reports caught exceptions through main.log(), which only prints. In several
  // places it then unregisters the handler that threw, so the game keeps running in a
  // subtly broken state. Record every such report; sessions treat them as fatal.
  window.main.log = function (e) {
    if (!e) return;
    env.consoleErrors.push(['error', 'main.log: ' + fmt(e)]);
  };
  return env;
}

/** During boot only: run timeouts (not rAF/intervals) so loaders can make progress. */
function runDueTimeout(clock) {
  let best = null;
  for (const t of clock.timers.values()) {
    if (t.kind !== 'timeout') continue;
    if (best === null || t.at < best.at || (t.at === best.at && t.id < best.id)) best = t;
  }
  if (best === null) return false;
  if (best.at > clock.now) clock.now = best.at;
  clock.timers.delete(best.id);
  clock.fired++;
  best.fn(...best.args);
  return true;
}

function fmt(x) {
  if (x instanceof Error) return x.stack || x.message;
  if (typeof x === 'string') return x;
  try { return JSON.stringify(x); } catch (e) { return String(x); }
}

function install(window, env) {
  const clock = env.clock;
  const root = env.root;

  // --- time
  window.setTimeout = (fn, d, ...a) => clock.setTimeout(fn, d, ...a);
  window.setInterval = (fn, d, ...a) => clock.setInterval(fn, d, ...a);
  window.clearTimeout = (id) => clock.clear(id);
  window.clearInterval = (id) => clock.clear(id);
  window.requestAnimationFrame = (fn) => clock.requestAnimationFrame(fn);
  window.cancelAnimationFrame = (id) => clock.clear(id);
  window.__vnow = () => EPOCH + clock.now;
  window.eval(`(function () {
    var RealDate = Date, vnow = window.__vnow;
    function VDate() {
      if (!(this instanceof VDate)) return new RealDate(vnow()).toString();
      var a = arguments;
      var d = a.length === 0 ? new RealDate(vnow())
        : a.length === 1 ? new RealDate(a[0])
        : new RealDate(a[0], a[1], a[2] === undefined ? 1 : a[2], a[3] || 0, a[4] || 0, a[5] || 0, a[6] || 0);
      Object.setPrototypeOf(d, VDate.prototype);
      return d;
    }
    VDate.prototype = Object.create(RealDate.prototype);
    VDate.prototype.constructor = VDate;
    VDate.now = function () { return vnow(); };
    VDate.parse = RealDate.parse;
    VDate.UTC = RealDate.UTC;
    window.Date = VDate;
    if (window.performance) window.performance.now = function () { return vnow() - ${EPOCH}; };
    // The seed of a new game comes from Math.random; callers pass an explicit seed,
    // so any other use would make a run irreproducible. Keep it deterministic.
    var s = 0x2545F491;
    Math.random = function () {
      s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
      return ((s >>> 0) % 1000000) / 1000000;
    };
  })();`);

  // --- layout numbers a real browser would report
  const sized = (el, w, h) => {
    Object.defineProperty(el, 'clientWidth', { get: () => w, configurable: true });
    Object.defineProperty(el, 'clientHeight', { get: () => h, configurable: true });
  };
  window.innerWidth = 1280; window.innerHeight = 800; window.devicePixelRatio = 1;
  window.document.addEventListener('DOMContentLoaded', () => {});
  const fixBody = () => { if (window.document.body) sized(window.document.body, 1280, 800); };
  window.__fixBody = fixBody;
  window.document.addEventListener('readystatechange', fixBody);
  Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', { get() { return 0; }, configurable: true });
  Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', { get() { return 0; }, configurable: true });
  window.scrollTo = () => {};
  window.focus = () => {};
  window.open = (url) => { env.problems.push('window.open(' + url + ')'); return null; };
  window.alert = (msg) => { env.problems.push('alert: ' + msg); };
  window.confirm = (msg) => { env.problems.push('confirm: ' + msg); return false; };
  window.prompt = (msg) => { env.problems.push('prompt: ' + msg); return null; };

  // --- canvas
  window.HTMLCanvasElement.prototype.getContext = function () {
    if (!this.__ctx) this.__ctx = makeContext(this, env);
    return this.__ctx;
  };
  // No pixels exist here. A data URL made from a canvas only has to carry the canvas size,
  // because the engine turns such URLs back into images and reads their dimensions.
  window.HTMLCanvasElement.prototype.toDataURL = function () {
    return 'data:image/png;size=' + (this.width || 0) + 'x' + (this.height || 0) + ';base64,';
  };
  window.HTMLCanvasElement.prototype.toBlob = (cb) => { if (cb) clock.setTimeout(() => cb(null), 0); };

  // --- audio: sounds decode to empty buffers and finish immediately
  class FakeAudioContext {
    constructor() { this.destination = {}; this.currentTime = 0; this.state = 'running'; this.sampleRate = 44100; }
    createGain() { return { gain: { value: 1, setValueAtTime() {} }, connect() {}, disconnect() {} }; }
    createBufferSource() {
      const src = {
        buffer: null, loop: false, onended: null,
        playbackRate: { value: 1, setValueAtTime() {} }, detune: { value: 0, setValueAtTime() {} },
        connect() {}, disconnect() {},
        start() { clock.setTimeout(() => { if (typeof src.onended === 'function') src.onended(); }, 1); },
        stop() { clock.setTimeout(() => { if (typeof src.onended === 'function') src.onended(); }, 0); },
      };
      return src;
    }
    decodeAudioData(data, ok) {
      clock.setTimeout(() => ok({ duration: 0, length: 0, sampleRate: 44100, numberOfChannels: 1 }), 0);
    }
    resume() { return Promise.resolve(); }
    suspend() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
  }
  window.AudioContext = FakeAudioContext;
  const media = window.HTMLMediaElement.prototype;
  media.play = function () { return Promise.resolve(); };
  media.pause = function () {};
  media.load = function () {};
  media.canPlayType = function () { return ''; };

  // --- images: real <img> elements whose size comes from the file header
  const makeImage = function () {
    const img = window.document.createElement('img');
    let src = '';
    const dims = { width: 0, height: 0 };
    for (const k of ['width', 'naturalWidth']) {
      Object.defineProperty(img, k, { get: () => dims.width, set: (v) => { dims.width = Number(v) || 0; }, configurable: true });
    }
    for (const k of ['height', 'naturalHeight']) {
      Object.defineProperty(img, k, { get: () => dims.height, set: (v) => { dims.height = Number(v) || 0; }, configurable: true });
    }
    Object.defineProperty(img, 'complete', { get: () => dims.width > 0, configurable: true });
    Object.defineProperty(img, 'src', {
      configurable: true,
      get: () => src,
      set: (v) => {
        src = String(v);
        clock.setTimeout(() => {
          let ok = false;
          try {
            const sized = /^data:image\/png;size=(\d+)x(\d+);/.exec(src);
            if (sized) {
              dims.width = Number(sized[1]); dims.height = Number(sized[2]);
              ok = true;
            } else if (src.startsWith('data:')) {
              const b = Buffer.from(src.slice(src.indexOf(',') + 1), 'base64');
              Object.assign(dims, imageSize(b));
              ok = true;
            } else {
              const file = resolveLocal(root, src);
              if (file !== null && fs.existsSync(file)) {
                Object.assign(dims, imageSize(fs.readFileSync(file)));
                ok = true;
              }
            }
          } catch (e) { ok = false; }
          if (ok) { if (typeof img.onload === 'function') img.onload({ target: img }); }
          else {
            env.consoleErrors.push(['image', 'failed to load ' + src.slice(0, 120)]);
            if (typeof img.onerror === 'function') img.onerror({ target: img });
          }
        }, 0);
      },
    });
    return img;
  };
  const FakeImage = function Image() { return makeImage(); };
  FakeImage.prototype = window.HTMLImageElement.prototype;
  window.Image = FakeImage;

  // --- XMLHttpRequest: local GETs only
  class FakeXHR {
    constructor() { this.status = 0; this.response = null; this.responseText = ''; this.responseType = ''; this.readyState = 0; }
    open(method, url) { this._method = String(method).toUpperCase(); this._url = String(url); this.readyState = 1; }
    overrideMimeType(m) { this._mime = m; }
    setRequestHeader() {}
    abort() { this._aborted = true; }
    send(body) {
      const done = (fn) => clock.setTimeout(() => { if (!this._aborted) fn(); }, 0);
      if (this._method !== 'GET') {
        env.blockedPosts.push(this._method + ' ' + this._url);
        return done(() => { this.status = 0; if (this.onerror) this.onerror({}); });
      }
      const file = resolveLocal(root, this._url);
      if (file === null) {
        env.blockedPosts.push('GET ' + this._url);
        return done(() => { this.status = 0; if (this.onerror) this.onerror({}); });
      }
      done(() => {
        let buf;
        try { buf = fs.readFileSync(file); }
        catch (e) { this.status = 404; this.readyState = 4; if (this.onload) this.onload({}); return; }
        this.status = 200; this.readyState = 4;
        if (this.responseType === 'arraybuffer') {
          this.response = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        } else if (this.responseType === 'blob') {
          this.response = new window.Blob([buf]);
        } else if (this._mime && /x-user-defined/.test(this._mime)) {
          // The engine asks for a byte-preserving text decode and then JSON.parse()s it;
          // .animate files are ASCII JSON, so latin1 is exact.
          this.response = this.responseText = buf.toString('latin1');
        } else {
          this.response = this.responseText = buf.toString('utf8');
        }
        if (this.onload) this.onload({});
      });
    }
  }
  window.XMLHttpRequest = FakeXHR;

  // --- localforage: in memory, callback style (the only style the engine uses)
  const forage = new Map();
  const later = (cb, err, val) => { if (typeof cb === 'function') clock.setTimeout(() => cb(err, val), 0); };
  window.localforage = {
    setItem(k, v, cb) { forage.set(k, v); later(cb, null, v); },
    getItem(k, cb) { later(cb, null, forage.has(k) ? forage.get(k) : null); },
    removeItem(k, cb) { forage.delete(k); later(cb, null); },
    clear(cb) { forage.clear(); later(cb, null); },
    keys(cb) { later(cb, null, Array.from(forage.keys())); },
    length(cb) { later(cb, null, forage.size); },
    iterate(iter, cb) {
      clock.setTimeout(() => {
        let i = 1;
        for (const [k, v] of forage) iter(v, k, i++);
        if (typeof cb === 'function') cb(null);
      }, 0);
    },
  };
  env.forage = forage;
}

module.exports = { boot, VClock, imageSize, ORIGIN, EPOCH };
