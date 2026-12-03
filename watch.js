// Watch link: a small HTTP endpoint the Wear OS watch face app talks to.
// It adds no features of its own; it only hands out what the dashboard already
// knows (theme, to-dos, next event, now playing, Claude status) and passes
// play/pause and hand-off requests back to the app.
//
// One route, POST /watch, carrying an encrypted JSON request and answering with
// an encrypted JSON reply (see "encryption" below). Requests:
//   { op: "snapshot", since, wait }  everything the watch shows. With `since` (the
//                                    revision the watch has) the reply is just
//                                    "unchanged" if nothing differs; with `wait`
//                                    (seconds) it is held until something does.
//   { op: "media.toggle", player }   play/pause the player with that id
//   { op: "media.handoff", to }      move Spotify to "phone" or "pc"
//
// Nothing readable goes over the network, and only someone holding the token
// can make a request or read a reply. The token is made on first start and kept
// in data/watch.json (data/ is not in version control).
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const DEFAULTS = {
  // Off until a watch is set up: the watch project's setup turns it on (in data/watch.json).
  enabled: false,
  host: '0.0.0.0',
  port: 8765,
  // Reaching the PC from outside the home network. Needs the router to forward
  // a port to this PC; off unless that has been set up.
  away: false,
  awayHost: '', // a fixed host name (dynamic DNS) to use instead of looking up the home's public address
  awayPort: 0, // the router's outside port, when it differs from `port`
};
const PUBLIC_IP_SERVICE = 'https://api.ipify.org'; // answers with the caller's public address as plain text
const PUBLIC_IP_EVERY_MS = 10 * 60000;
const MAX_WAIT_S = 25; // longest a snapshot request may be held open
const MAX_AGE_MS = 5 * 60000; // requests older than this (by the watch's clock) are refused
const LISTEN_RETRY_MS = 2000; // how often to try again when the port is not free yet
const QUIET_MS = 3 * 60000; // a watch that has not called for this long is noted in the log when it returns
const MAX_STRIKES = 20; // junk requests from one address before it is ignored...
const STRIKE_WINDOW_MS = 10 * 60000; // ...for this long

const pad = (n) => String(n).padStart(2, '0');

function summarizeTodos(todos) {
  const list = Array.isArray(todos) ? todos : [];
  const next = list.find((t) => !t.done);
  const step = next && (next.children || []).find((c) => !c.done);
  return {
    total: list.length,
    done: list.filter((t) => t.done).length,
    next: next ? { id: next.id, text: next.text, step: step ? step.text : '' } : null,
  };
}

// Same rule as the dashboard's home page: the first event that has not ended yet.
function nextEvent(events, now = new Date()) {
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const hm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const e = (Array.isArray(events) ? events : [])
    .filter((x) => x.date > today || (x.date === today && (x.end || x.start || '24:00') > hm))
    .sort((a, b) => (a.date + (a.start || '')).localeCompare(b.date + (b.start || '')))[0];
  return e ? { title: e.title, date: e.date, start: e.start || '', end: e.end || '' } : null;
}

// The session most worth a glance: one waiting on the user, else one working, else the latest.
function summarizeClaude(sessions) {
  const list = Array.isArray(sessions) ? sessions : [];
  const s = list.find((x) => x.state === 'waiting') || list.find((x) => x.state === 'working') || list[0];
  return s ? { state: s.state, detail: s.detail || '', project: s.project || '', sessions: list.length } : null;
}

// The dashboard's media state is one player with an optional second as `also`.
function players(media) {
  if (!media) return [];
  const { also, ...first } = media;
  return [first, also].filter(Boolean).map((m) => ({ id: m.id, app: m.app, title: m.title, artist: m.artist, playing: m.playing, handoff: m.handoff || '', open: openLink(m) }));
}

// A link that brings Spotify up on a phone at this song (a search: Windows only
// tells us the title and artist). The watch falls back to it when the phone's
// Spotify is asleep and cannot be handed playback directly. '' when not Spotify.
function openLink(m) {
  if (m.app !== 'Spotify' || !m.title) return '';
  return `https://open.spotify.com/search/${encodeURIComponent(`${m.artist} ${m.title}`.trim())}`;
}

// ---------- themes ----------
// The watch draws itself in the display's current theme, so it gets the same
// colors the display uses, read straight from renderer/themes.css.

// Any CSS color the themes use -> "#AARRGGBB".
function argb(value) {
  const v = String(value || '').trim();
  const hex = (n) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0');
  let m = /^#([0-9a-f]{3})$/i.exec(v);
  if (m) return `#ff${m[1].split('').map((c) => c + c).join('')}`.toLowerCase();
  m = /^#([0-9a-f]{6})$/i.exec(v);
  if (m) return `#ff${m[1]}`.toLowerCase();
  m = /^rgba?\(([^)]+)\)$/i.exec(v);
  if (m) {
    const [r, g, b, a = 1] = m[1].split(',').map(Number);
    return `#${hex(a * 255)}${hex(r)}${hex(g)}${hex(b)}`;
  }
  return '#00000000'; // transparent / none
}

function fontKind(font) {
  if (/mono|consolas/i.test(font)) return 'mono';
  if (/georgia|times/i.test(font)) return 'serif';
  return 'sans';
}

// Every theme in themes.json order, with the variables the watch needs.
function themes(root) {
  const css = fs.readFileSync(path.join(root, 'renderer', 'themes.css'), 'utf8');
  const blocks = {};
  for (const [, id, body] of css.matchAll(/\[data-theme(?:="([\w-]+)")?\]\s*\{([^}]*)\}/g)) {
    const vars = {};
    for (const [, name, value] of body.matchAll(/--([\w-]+):\s*([^;]+);/g)) vars[name] = value.trim();
    blocks[id || ''] = vars;
  }
  const order = JSON.parse(fs.readFileSync(path.join(root, 'themes.json'), 'utf8'));
  return order.map(({ id, name }, index) => {
    // The page root carries Ember's values, the bare [data-theme] rule resets the optional ones.
    const v = { ...blocks.ember, ...blocks[''], ...blocks[id] };
    return {
      id,
      name,
      index,
      bg: argb(v.bg),
      card: argb(v.card),
      border: argb(v['card-border']),
      line: argb(v.line),
      text: argb(v.text),
      muted: argb(v.muted),
      accent: argb(v.accent),
      onAccent: argb(v['on-accent']),
      ok: argb(v.ok),
      warn: argb(v.warn),
      err: argb(v.err),
      info: argb(v.info),
      radius: parseFloat(v.radius) || 0,
      font: fontKind(v.font),
      clockWeight: Number(v['clock-weight']) || 400,
    };
  });
}

function currentTheme(sources) {
  try {
    const all = themes(sources.root);
    return all.find((t) => t.id === sources.getTheme()) || all[0] || null;
  } catch {
    return null;
  }
}

// The display's second-clock setting, so the watch shows the same zone the same way.
function secondClock(sources) {
  const c = (sources.getSecondClock && sources.getSecondClock()) || {};
  return {
    enabled: !!c.enabled,
    zone: c.zone || 'UTC',
    label: c.label || '',
    romance: !!c.romance,
    color: /^#[0-9a-f]{6}$/i.test(c.color || '') ? argb(c.color) : '', // '' = same as the main clock
  };
}

function snapshot(sources) {
  return {
    theme: currentTheme(sources),
    secondClock: secondClock(sources),
    todos: summarizeTodos(sources.readTodos()),
    event: nextEvent(sources.readEvents()),
    media: players(sources.getMedia()),
    claude: summarizeClaude(sources.readClaude()),
  };
}

// A short fingerprint of a snapshot: the watch sends back the one it has, so it
// can be told "nothing changed" or be held until something does.
const revision = (snap) => crypto.createHash('sha1').update(JSON.stringify(snap)).digest('base64url').slice(0, 12);

function loadConfig(dataDir) {
  const file = path.join(dataDir, 'watch.json');
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* first start */
  }
  const cfg = { ...DEFAULTS, ...saved };
  if (!cfg.token) cfg.token = crypto.randomBytes(24).toString('base64url');
  if (JSON.stringify(cfg) !== JSON.stringify(saved)) fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  return cfg;
}

// Changes the saved settings (data/watch.json). The link has to be started again to pick them up.
function configure(dataDir, patch) {
  const cfg = { ...loadConfig(dataDir), ...patch };
  fs.writeFileSync(path.join(dataDir, 'watch.json'), JSON.stringify(cfg, null, 2));
  return cfg;
}

// This PC's address on the home network: what the router has to forward the port to.
function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) return a.address;
  }
  return '';
}

// True for an address on this PC or the home network (as opposed to one out on the internet).
const isPrivate = (address) => /^(::1|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|f[cd]|fe80)/i.test(String(address).replace(/^::ffff:/, ''));

// ---------- encryption ----------
// Each message is AES-256-GCM: 12 random bytes, then the ciphertext with its
// 16-byte tag. The key comes from the shared token and is never sent. "req" /
// "res" is bound into each message so a reply can never be replayed as a request.

const keyFor = (token, label = 'wingmon-v1') => Buffer.from(crypto.hkdfSync('sha256', token, Buffer.alloc(0), label, 32));
// Watch apps installed before the project was renamed make their key with the old
// label. They hold the same token, so they are just as trusted: accept both, and
// answer each watch with the key it used. (Refusing the old one cut a watch off
// completely the day the PC side was renamed.)
const OLDER_LABELS = ['todowatch-v1'];

function seal(key, direction, value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(direction));
  return Buffer.concat([iv, cipher.update(JSON.stringify(value), 'utf8'), cipher.final(), cipher.getAuthTag()]);
}

// Throws when the message was not made with this key (or was altered on the way).
function open(key, direction, message) {
  if (message.length < 28) throw new Error('too short');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, message.subarray(0, 12));
  decipher.setAAD(Buffer.from(direction));
  decipher.setAuthTag(message.subarray(message.length - 16));
  return JSON.parse(Buffer.concat([decipher.update(message.subarray(12, message.length - 16)), decipher.final()]).toString('utf8'));
}

function readBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) reject(new Error('too large'));
      else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// sources: { root, getTheme, getSecondClock, readTodos, readEvents, readClaude, getMedia, toggleMedia, handoff }
// onChange is called whenever status() would say something new.
function start({ dataDir, onChange = () => {}, ...sources }) {
  const cfg = loadConfig(dataDir);
  // What the tray menu and the settings window show about the link.
  const state = {
    enabled: !!cfg.enabled,
    port: cfg.port,
    outsidePort: cfg.awayPort || cfg.port,
    lan: lanAddress(),
    away: !!cfg.away,
    // 'open': answered through the home's outside address. 'closed': it did not.
    // 'unknown': not checked yet, or the outside address could not be found.
    reach: 'unknown',
    watchSeenAt: 0, // last request from a paired watch
    outsideSeenAt: 0, // last one that came in from outside the home network
  };
  const status = () => ({ ...state });
  if (!cfg.enabled) return { stop() {}, status, check: async () => status(), poke() {} };
  const key = keyFor(cfg.token);
  const keys = [key, ...OLDER_LABELS.map((label) => keyFor(cfg.token, label))];
  const seen = new Map(); // request id -> when it arrived, so a captured request cannot be sent again

  // ---------- away from home ----------
  // The watch learns the home's outside address while it is at home, and falls
  // back to it when the home network is out of reach. The address is only ever
  // handed out inside an encrypted reply.
  let awayUrl = '';
  let awayTimer = null;
  async function findAwayUrl() {
    const port = cfg.awayPort || cfg.port;
    if (cfg.awayHost) {
      awayUrl = `http://${cfg.awayHost}:${port}`;
      return;
    }
    try {
      const ip = (await (await fetch(PUBLIC_IP_SERVICE, { signal: AbortSignal.timeout(8000) })).text()).trim();
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) awayUrl = `http://${ip}:${port}`;
    } catch {
      /* offline: keep the last address we found */
    }
  }
  // Is the forwarded port really open? Ask ourselves through the outside address.
  // Most routers loop that back in; one that does not makes an open port look
  // closed here, which a watch connecting from outside then corrects.
  async function check() {
    await findAwayUrl();
    let reach = 'unknown';
    if (awayUrl) {
      try {
        const id = crypto.randomUUID();
        const res = await fetch(`${awayUrl}/watch`, { method: 'POST', body: seal(key, 'req', { id, at: Date.now(), op: 'ping' }), signal: AbortSignal.timeout(6000) });
        reach = res.status === 200 && open(key, 'res', Buffer.from(await res.arrayBuffer())).id === id ? 'open' : 'closed';
      } catch {
        reach = 'closed';
      }
    }
    if (reach !== state.reach) {
      state.reach = reach;
      onChange();
    }
    return status();
  }
  if (cfg.away) {
    setTimeout(check, 1500); // once the server below is listening
    awayTimer = setInterval(check, PUBLIC_IP_EVERY_MS);
  }

  // ---------- strangers ----------
  // With a port open to the internet, anyone can knock. Nothing is processed
  // without the key, but an address that keeps sending junk is ignored for a while.
  const strikes = new Map(); // address -> { count, since }
  const blocked = (address) => {
    const s = strikes.get(address);
    if (s && Date.now() - s.since > STRIKE_WINDOW_MS) strikes.delete(address);
    return (strikes.get(address) || {}).count >= MAX_STRIKES;
  };
  const strike = (address) => {
    const s = strikes.get(address) || { count: 0, since: Date.now() };
    s.count += 1;
    strikes.set(address, s);
    if (strikes.size > 5000) strikes.clear(); // never let this table grow without limit
  };

  // The snapshot, or just "unchanged" when the watch already has it. With wait,
  // holds the answer until something changes (or the time is up).
  // A held request looks again the moment the app says something changed (poke),
  // and a few times a second regardless, for changes nobody announces (files on disk).
  const waiters = new Set();
  const poke = () => {
    for (const wake of waiters) wake();
    waiters.clear();
  };
  async function read({ since, wait: seconds }) {
    const until = Date.now() + Math.min(Math.max(Number(seconds) || 0, 0), MAX_WAIT_S) * 1000;
    for (;;) {
      const snap = snapshot(sources);
      const rev = revision(snap);
      if (rev !== since) return { rev, snapshot: snap, away: awayUrl };
      if (Date.now() >= until) return { rev, unchanged: true, away: awayUrl };
      let wake;
      await Promise.race([wait(350), new Promise((resolve) => waiters.add((wake = resolve)))]);
      waiters.delete(wake);
    }
  }

  async function handle(request) {
    if (request.op === 'ping') return { ok: true };
    if (request.op === 'snapshot') return read(request);
    if (request.op === 'media.toggle' && players(sources.getMedia()).some((p) => p.id === request.player)) {
      sources.toggleMedia(request.player);
      return { ok: true };
    }
    if (request.op === 'media.handoff' && ['phone', 'pc'].includes(request.to)) return sources.handoff(request.to);
    return { ok: false, message: 'Unknown request' };
  }

  // A paired watch being turned away is worth one line in the log (not one per
  // request): silence here is what made a cut-off watch so hard to notice.
  let refusedAt = 0;
  const refused = (from, why) => {
    if (!isPrivate(from) || Date.now() - refusedAt < QUIET_MS) return;
    refusedAt = Date.now();
    console.log(`Watch link: turned away a request from ${from.replace(/^::ffff:/, '')} on the home network (${why})`);
  };

  const server = http.createServer(async (req, res) => {
    const reply = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', Connection: 'close' });
      res.end(body);
    };
    const from = req.socket.remoteAddress || '';
    try {
      if (blocked(from)) return req.destroy();
      if (req.method !== 'POST' || req.url !== '/watch') {
        strike(from);
        return reply(404);
      }
      let request;
      let used = null; // the key this watch speaks
      const body = await readBody(req);
      for (const candidate of keys) {
        try {
          request = open(candidate, 'req', body);
          used = candidate;
          break;
        } catch {
          /* not this key */
        }
      }
      if (!used) {
        strike(from);
        refused(from, 'not encrypted with our key');
        return reply(401); // say nothing more
      }
      // Fresh and never seen before, or it is a replay.
      const now = Date.now();
      for (const [id, at] of seen) if (now - at > MAX_AGE_MS) seen.delete(id);
      if (typeof request.id !== 'string' || Math.abs(now - request.at) > MAX_AGE_MS || seen.has(request.id)) {
        if (!seen.has(request.id)) refused(from, `its clock is ${Math.round(Math.abs(now - request.at) / 60000)} min off this PC's`);
        return reply(401);
      }
      seen.set(request.id, now);
      if (request.op !== 'ping') {
        // Tell the tray when a watch first shows up, and when one first gets through from outside.
        const news = !state.watchSeenAt || (!isPrivate(from) && !state.outsideSeenAt);
        // In the log, so a watch that has gone quiet (or come back) can be told from one that never called.
        if (now - state.watchSeenAt > QUIET_MS) console.log(`Watch link: a watch is calling${state.watchSeenAt ? ` again after ${Math.round((now - state.watchSeenAt) / 60000)} min of silence` : ''} (${isPrivate(from) ? 'home network' : 'from outside'})`);
        state.watchSeenAt = now;
        if (!isPrivate(from)) state.outsideSeenAt = now;
        if (news) onChange();
      }
      // The reply names the request it answers, so an old reply cannot be passed off as new.
      return reply(200, seal(used, 'res', { id: request.id, ...(await handle(request)) }));
    } catch {
      return reply(400);
    }
  });
  // A request is one small message: give slow or stalled senders no room to pile up.
  server.headersTimeout = 5000;
  server.requestTimeout = 8000;
  server.keepAliveTimeout = 5000;
  server.maxConnections = 64;
  // The port can still be held for a few seconds by a copy of the app that has
  // just been closed (a restart), or by another program. Keep trying: giving up
  // here would leave the watch cut off until the next restart.
  let stopped = false;
  let retry = null;
  let complained = false;
  const listen = () => server.listen(cfg.port, cfg.host);
  server.on('listening', () => {
    complained = false;
    console.log(`Watch link listening on ${cfg.host}:${cfg.port}${cfg.away ? ' (away access on)' : ''}`);
  });
  server.on('error', (err) => {
    if (stopped || server.listening) return;
    if (!complained) console.log(`Watch link cannot listen yet (${err.message}); trying again every ${LISTEN_RETRY_MS / 1000} s`);
    complained = true;
    clearTimeout(retry);
    retry = setTimeout(listen, LISTEN_RETRY_MS);
  });
  listen();
  return {
    stop: () => {
      stopped = true;
      clearTimeout(retry);
      clearInterval(awayTimer);
      poke();
      server.close();
    },
    status,
    check,
    poke,
  };
}

module.exports = { start, configure, snapshot, revision, summarizeTodos, nextEvent, summarizeClaude, players, themes, keyFor, seal, open };
