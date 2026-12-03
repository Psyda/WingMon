// Stream Deck link. WingMon shows up in Elgato's Stream Deck software as a
// plugin with one action per button below. The plugin itself (written out by
// installPlugin) is only a relay: WingMon draws every button face and decides
// what a press does, so the buttons follow the theme and show live information.
//
//   Stream Deck software  <-- its own plugin socket -->  plugin page (app.js)
//   plugin page  -- GET  /events  (server-sent events: button faces) -->  here
//   plugin page  -- POST /key     (a button went down / up)          -->  here
//   plugin page  -- POST /shown   (which buttons are on the deck)    -->  here
//
// The server listens on this PC only (127.0.0.1) and every request must carry
// the token from data/deck.json, which the plugin is given when it is installed.
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const PLUGIN_ID = 'io.wingmon.deck';
const PLUGIN_VERSION = '1.0.0.0';
const DEFAULT_PORT = 8767;
const HOLD_MS = 550;
const PAGE_NAME = 'WingMon';

// Every button WingMon offers. `hold` marks the ones where holding the key
// down does something different from a press (the tip says what).
const CATALOG = [
  { id: 'home', name: 'Home', tip: 'Shows the time. Press to show the Home page.' },
  { id: 'todo', name: 'To-do', tip: 'Shows how many to-dos are open. Press to show the To-do page.' },
  { id: 'schedule', name: 'Schedule', tip: 'Shows today and the next event. Press to show the Schedule page; press again to switch week / month.' },
  { id: 'claude', name: 'Claude', tip: 'Shows what Claude is doing. Press to show the Claude page.' },
  { id: 'system', name: 'System', tip: 'Shows processor and graphics load. Press to show the System page.' },
  { id: 'mail', name: 'Mail', tip: 'Shows unread mail. Press to show the Mail page; hold to check for new mail now.', hold: true },
  { id: 'prev-page', name: 'Previous page', tip: 'Show the previous page on the display.' },
  { id: 'next-page', name: 'Next page', tip: 'Show the next page on the display.' },
  { id: 'media-prev', name: 'Previous track', tip: 'Go back a track in the player shown on the display.' },
  { id: 'media-toggle', name: 'Play / pause', tip: 'Shows what is playing. Press to play or pause it.' },
  { id: 'media-next', name: 'Next track', tip: 'Skip to the next track.' },
  { id: 'voice', name: 'Voice', tip: 'Press to give a voice command without the wake word. Hold to mute or unmute the microphone.', hold: true },
  { id: 'quick', name: 'Quick add', tip: 'Open the quick panel to type a to-do.' },
  { id: 'theme', name: 'Theme', tip: 'Shows the current theme. Press for the next one.' },
  { id: 'dimmer', name: 'Dimmer', tip: 'Dim the display one step.' },
  { id: 'brighter', name: 'Brighter', tip: 'Brighten the display one step.' },
  { id: 'blank', name: 'Blank display', tip: 'Turn the display black, or wake it again.' },
  { id: 'saver', name: 'Screensaver', tip: 'Start the screensaver now. Press again to stop it.' },
  { id: 'next-todo', name: 'Next to-do', tip: 'Shows the next thing to do. Press to show the To-do page; hold to tick it off.', hold: true },
  { id: 'next-event', name: 'Next event', tip: 'Shows the next event and how long until it starts. Press to show that day.' },
  { id: 'settings', name: 'Settings', tip: 'Open the WingMon settings window.' },
];
const IDS = new Set(CATALOG.map((c) => c.id));

// The page of buttons WingMon sets up, by key grid (columns x rows).
const LAYOUTS = {
  '5x3': [
    ['home', 'todo', 'schedule', 'claude', 'mail'],
    ['media-prev', 'media-toggle', 'media-next', 'voice', 'quick'],
    ['system', 'theme', 'dimmer', 'brighter', 'blank'],
  ],
  '3x2': [
    ['home', 'todo', 'schedule'],
    ['media-toggle', 'voice', 'theme'],
  ],
  '8x4': [
    ['home', 'todo', 'schedule', 'claude', 'system', 'mail', 'prev-page', 'next-page'],
    ['media-prev', 'media-toggle', 'media-next', 'voice', 'quick', 'next-todo', 'next-event', 'settings'],
    ['theme', 'dimmer', 'brighter', 'blank', 'saver'],
  ],
};
// Elgato's model codes, as written in a profile's "Device" entry, by key grid.
const MODEL_GRID = [
  [/^20GAA99|^20GBA99/, '5x3'], // Stream Deck, Stream Deck MK.2
  [/^20GAI99/, '3x2'], // Stream Deck Mini
  [/^20GAT99/, '8x4'], // Stream Deck XL
];

function elgatoDir() {
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Elgato', 'StreamDeck');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'com.elgato.StreamDeck');
  return '';
}
const pluginDir = () => path.join(elgatoDir(), 'Plugins', `${PLUGIN_ID}.sdPlugin`);

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}
function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function loadConfig(dataDir) {
  const file = path.join(dataDir, 'deck.json');
  const cfg = { port: DEFAULT_PORT, token: '', ...readJson(file, {}) };
  if (!cfg.token) {
    cfg.token = crypto.randomBytes(24).toString('base64url');
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  }
  return cfg;
}

// ---------- the plugin's own files ----------

function manifest() {
  return {
    UUID: PLUGIN_ID,
    Name: 'WingMon',
    Author: 'WingMon',
    Description: 'Buttons for the WingMon display: pages, to-dos, schedule, music, voice, themes and brightness. The buttons are drawn by WingMon, so they follow its theme and show live information.',
    Version: PLUGIN_VERSION,
    SDKVersion: 2,
    CodePath: 'app.html',
    Icon: 'imgs/plugin',
    Category: 'WingMon',
    CategoryIcon: 'imgs/category',
    OS: [
      { Platform: 'windows', MinimumVersion: '10' },
      { Platform: 'mac', MinimumVersion: '12' },
    ],
    Software: { MinimumVersion: '6.5' },
    Actions: CATALOG.map((c) => ({
      UUID: `${PLUGIN_ID}.${c.id}`,
      Name: c.name,
      Tooltip: c.tip,
      Icon: `imgs/actions/${c.id}`,
      Controllers: ['Keypad'],
      States: [{ Image: `imgs/keys/${c.id}`, ShowTitle: false }],
      UserTitleEnabled: false,
      DisableAutomaticStates: true,
      SupportedInMultiActions: true,
    })),
  };
}

const APP_HTML = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>${PLUGIN_ID}</title></head>
<body>
<script src="link.js"></script>
<script src="app.js"></script>
</body>
</html>
`;

// Runs inside the Stream Deck software. Keeps no logic of its own: it passes
// button faces one way and key presses the other.
const APP_JS = `'use strict';
var PREFIX = '${PLUGIN_ID}.';
var LINK = window.WINGMON_LINK || {};
var BASE = 'http://127.0.0.1:' + LINK.port;
var deck = null;          // socket to the Stream Deck software
var shown = {};           // key context -> button id
var faces = {};           // button id -> image (data URL) from WingMon
var online = false;
var offlineTimer = null;

function sendDeck(message) {
  if (deck && deck.readyState === 1) deck.send(JSON.stringify(message));
}
function paint(context) {
  var image = online ? faces[shown[context]] : undefined;
  // No image hands the key back to the plugin's built-in picture.
  sendDeck({ event: 'setImage', context: context, payload: image ? { image: image, target: 0 } : { target: 0 } });
}
function paintAll() {
  Object.keys(shown).forEach(paint);
}
function post(route, body) {
  return fetch(BASE + route + '?k=' + encodeURIComponent(LINK.token), { method: 'POST', body: JSON.stringify(body) });
}
function reportShown() {
  if (online) post('/shown', { ids: Object.keys(shown).map(function (c) { return shown[c]; }) }).catch(function () {});
}

function connectWingMon() {
  var source = new EventSource(BASE + '/events?k=' + encodeURIComponent(LINK.token));
  source.addEventListener('faces', function (e) {
    var changed = JSON.parse(e.data);
    Object.keys(changed).forEach(function (id) { faces[id] = changed[id]; });
    Object.keys(shown).forEach(function (c) { if (shown[c] in changed) paint(c); });
  });
  source.onopen = function () {
    clearTimeout(offlineTimer);
    online = true;
    reportShown();
  };
  source.onerror = function () {
    // The browser retries by itself. If WingMon stays away, show the plain pictures.
    clearTimeout(offlineTimer);
    offlineTimer = setTimeout(function () {
      if (source.readyState === 1) return;
      online = false;
      faces = {};
      paintAll();
    }, 6000);
  };
}

// The Stream Deck software calls this once the page has loaded.
function connectElgatoStreamDeckSocket(port, uuid, registerEvent) {
  deck = new WebSocket('ws://127.0.0.1:' + port);
  deck.onopen = function () {
    deck.send(JSON.stringify({ event: registerEvent, uuid: uuid }));
    connectWingMon();
  };
  deck.onmessage = function (message) {
    var e = JSON.parse(message.data);
    var id = String(e.action || '').indexOf(PREFIX) === 0 ? e.action.slice(PREFIX.length) : '';
    if (!id) return;
    if (e.event === 'willAppear') {
      shown[e.context] = id;
      paint(e.context);
      reportShown();
    } else if (e.event === 'willDisappear') {
      delete shown[e.context];
      reportShown();
    } else if (e.event === 'keyDown' || e.event === 'keyUp') {
      if (!online) {
        if (e.event === 'keyDown') sendDeck({ event: 'showAlert', context: e.context });
        return;
      }
      post('/key', { id: id, event: e.event === 'keyDown' ? 'down' : 'up' }).catch(function () {
        sendDeck({ event: 'showAlert', context: e.context });
      });
    }
  };
}
`;

// `images` maps a file path inside the plugin folder to PNG bytes (drawn by the display side).
function installPlugin(cfg, images) {
  const dir = pluginDir();
  if (!elgatoDir() || !fs.existsSync(elgatoDir())) return { ok: false, message: 'The Stream Deck software is not installed.' };
  writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest(), null, 2));
  writeFile(path.join(dir, 'app.html'), APP_HTML);
  writeFile(path.join(dir, 'app.js'), APP_JS);
  writeFile(path.join(dir, 'link.js'), `window.WINGMON_LINK = ${JSON.stringify({ port: cfg.port, token: cfg.token })};\n`);
  for (const [name, bytes] of Object.entries(images || {})) writeFile(path.join(dir, name), bytes);
  return { ok: true, dir };
}

function pluginInstalled(cfg) {
  const link = path.join(pluginDir(), 'link.js');
  const m = readJson(path.join(pluginDir(), 'manifest.json'), null);
  if (!m || !fs.existsSync(link)) return false;
  // Out of date (new buttons, or a different port / token) counts as not installed.
  return m.Version === PLUGIN_VERSION && m.Actions.length === CATALOG.length && fs.readFileSync(link, 'utf8').includes(cfg.token) && fs.readFileSync(link, 'utf8').includes(`"port":${cfg.port}`);
}

// ---------- the page of buttons ----------

const uuid = () => crypto.randomUUID();

// Adds a "WingMon" page (or refreshes the one made before) at the front of each
// profile of a Stream Deck whose key grid we have a layout for. Only safe while
// the Stream Deck software is not running: it writes its profiles back on exit.
function installLayout() {
  const root = path.join(elgatoDir(), 'ProfilesV3');
  if (!fs.existsSync(root)) return { ok: false, message: 'This version of the Stream Deck software keeps its profiles in a way WingMon does not know. Drag the buttons from the WingMon group instead.' };
  const done = [];
  for (const name of fs.readdirSync(root)) {
    if (!name.endsWith('.sdProfile')) continue;
    const dir = path.join(root, name);
    const top = readJson(path.join(dir, 'manifest.json'), null);
    if (!top || !top.Pages || !Array.isArray(top.Pages.Pages) || !top.Device) continue;
    const grid = (MODEL_GRID.find(([pattern]) => pattern.test(String(top.Device.Model || ''))) || [])[1];
    if (!grid) continue;

    // Reuse our page if it is already there, so running this twice changes nothing.
    let pageId = top.Pages.Pages.find((id) => (readJson(path.join(dir, 'Profiles', id.toUpperCase(), 'manifest.json'), {}) || {}).Name === PAGE_NAME);
    if (!pageId) pageId = uuid();
    const actions = {};
    LAYOUTS[grid].forEach((row, y) =>
      row.forEach((id, x) => {
        const entry = CATALOG.find((c) => c.id === id);
        actions[`${x},${y}`] = {
          ActionID: uuid(),
          LinkedTitle: true,
          Name: entry.name,
          Resources: null,
          Settings: {},
          State: 0,
          States: [{}],
          UUID: `${PLUGIN_ID}.${id}`,
        };
      })
    );
    const pageDir = path.join(dir, 'Profiles', pageId.toUpperCase());
    fs.mkdirSync(path.join(pageDir, 'Images'), { recursive: true });
    fs.writeFileSync(path.join(pageDir, 'manifest.json'), JSON.stringify({ Controllers: [{ Actions: actions, Type: 'Keypad' }], Icon: '', Name: PAGE_NAME }));

    const backup = path.join(dir, 'manifest.before-wingmon.json');
    if (!fs.existsSync(backup)) fs.copyFileSync(path.join(dir, 'manifest.json'), backup);
    top.Pages.Pages = [pageId, ...top.Pages.Pages.filter((id) => id !== pageId)];
    top.Pages.Current = pageId;
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(top));
    done.push({ profile: top.Name, grid, buttons: Object.keys(actions).length });
  }
  if (!done.length) return { ok: false, message: 'No Stream Deck profile with a key layout WingMon knows was found. Drag the buttons from the WingMon group instead.' };
  return { ok: true, profiles: done };
}

// ---------- the Stream Deck software itself ----------

const run = (file, args) => new Promise((resolve) => execFile(file, args, { windowsHide: true, timeout: 15000 }, (err, stdout) => resolve(err ? '' : String(stdout))));

async function appPath() {
  if (process.platform === 'darwin') return fs.existsSync('/Applications/Elgato Stream Deck.app') ? '/Applications/Elgato Stream Deck.app' : '';
  if (process.platform !== 'win32') return '';
  const running = (await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "(Get-Process StreamDeck -ErrorAction SilentlyContinue | Select-Object -First 1).Path"])).trim();
  if (running) return running;
  const usual = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Elgato', 'StreamDeck', 'StreamDeck.exe');
  return fs.existsSync(usual) ? usual : '';
}

async function appRunning() {
  if (process.platform === 'win32') return /StreamDeck\.exe/i.test(await run('tasklist.exe', ['/FI', 'IMAGENAME eq StreamDeck.exe', '/NH']));
  if (process.platform === 'darwin') return (await run('pgrep', ['-x', 'Stream Deck'])).trim() !== '';
  return false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function stopApp(exe) {
  if (!(await appRunning())) return true;
  if (process.platform === 'win32') {
    // Ask it to quit (closing its window only sends it to the tray); insist if it ignores that.
    spawn(exe, ['--quit'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    for (let i = 0; i < 12 && (await appRunning()); i++) await sleep(500);
    if (await appRunning()) await run('taskkill.exe', ['/F', '/IM', 'StreamDeck.exe']);
  } else {
    await run('osascript', ['-e', 'tell application "Elgato Stream Deck" to quit']);
  }
  for (let i = 0; i < 20 && (await appRunning()); i++) await sleep(500);
  return !(await appRunning());
}

function startApp(exe) {
  if (process.platform === 'darwin') spawn('open', [exe], { detached: true, stdio: 'ignore' }).unref();
  else spawn(exe, ['--runinbk'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

// ---------- the link ----------

function create({ dataDir, onPress = () => {}, onHold = () => {}, onChange = () => {}, drawImages = async () => ({}) }) {
  const cfg = loadConfig(dataDir);
  const faces = new Map(); // id -> data URL
  const clients = new Set();
  const holds = new Map(); // id -> { timer, fired }
  let shown = [];
  let server = null;
  let error = '';
  let lastKeyAt = 0;
  let busy = '';

  const allowed = (url) => {
    const given = Buffer.from(String(url.searchParams.get('k') || ''));
    const want = Buffer.from(cfg.token);
    return given.length === want.length && crypto.timingSafeEqual(given, want);
  };
  const send = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  function readBody(req, limit = 65536) {
    return new Promise((resolve) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > limit) req.destroy();
      });
      req.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch {
          resolve(null);
        }
      });
      req.on('error', () => resolve(null));
    });
  }

  function key(id, event) {
    if (!IDS.has(id)) return;
    lastKeyAt = Date.now();
    const entry = CATALOG.find((c) => c.id === id);
    if (event === 'down') {
      if (!entry.hold) return onPress(id); // nothing to wait for: act as the key goes down
      clearTimeout((holds.get(id) || {}).timer);
      const state = { fired: false, timer: null };
      state.timer = setTimeout(() => {
        state.fired = true;
        onHold(id);
      }, HOLD_MS);
      holds.set(id, state);
    } else if (entry.hold) {
      const state = holds.get(id);
      holds.delete(id);
      if (!state) return;
      clearTimeout(state.timer);
      if (!state.fired) onPress(id);
    }
  }

  function start() {
    if (server) return;
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      // The plugin page is a local file, so the browser inside Stream Deck wants this header.
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (!allowed(url)) {
        res.writeHead(403).end();
        return;
      }
      if (req.method === 'GET' && url.pathname === '/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write('retry: 3000\n\n');
        send(res, 'faces', Object.fromEntries(faces));
        clients.add(res);
        onChange();
        req.on('close', () => {
          clients.delete(res);
          if (!clients.size) shown = [];
          onChange();
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/key') {
        const body = await readBody(req);
        if (body) key(String(body.id), body.event === 'down' ? 'down' : 'up');
        res.writeHead(204).end();
        return;
      }
      if (req.method === 'POST' && url.pathname === '/shown') {
        const body = await readBody(req);
        const before = shown.length;
        shown = body && Array.isArray(body.ids) ? body.ids.filter((id) => IDS.has(id)) : [];
        if (shown.length !== before) console.log(`Stream Deck: ${shown.length} WingMon button${shown.length === 1 ? '' : 's'} on the deck`);
        res.writeHead(204).end();
        onChange();
        return;
      }
      res.writeHead(404).end();
    });
    server.on('error', (err) => {
      error = err.code === 'EADDRINUSE' ? `Port ${cfg.port} is in use by another program.` : err.message;
      console.log(`Stream Deck link: ${error}`);
      onChange();
    });
    server.listen(cfg.port, '127.0.0.1', () => console.log(`Stream Deck link listening on 127.0.0.1:${cfg.port}`));
    // A comment line now and then keeps the connection from being dropped as idle.
    setInterval(() => clients.forEach((res) => res.write(': still here\n\n')), 20000).unref();
  }

  // Faces drawn by the display side; only the ones that changed are passed on.
  function setFaces(changed) {
    const out = {};
    for (const [id, image] of Object.entries(changed || {})) {
      if (!IDS.has(id) || typeof image !== 'string' || faces.get(id) === image) continue;
      faces.set(id, image);
      out[id] = image;
    }
    if (!Object.keys(out).length) return;
    clients.forEach((res) => send(res, 'faces', out));
    onChange();
  }

  const status = () => ({
    supported: !!elgatoDir(),
    software: !!elgatoDir() && fs.existsSync(elgatoDir()),
    installed: pluginInstalled(cfg),
    connected: clients.size > 0,
    shown,
    error,
    busy,
    catalog: CATALOG,
    layout: LAYOUTS['5x3'],
    faces: Object.fromEntries(faces),
  });

  // Everything in one go: write the plugin, add the page of buttons, and restart
  // the Stream Deck software so it picks both up. `layout: false` leaves the
  // user's pages alone and only (re)installs the plugin.
  async function setup({ layout = true } = {}) {
    if (busy) return { ok: false, message: 'Already working on it.' };
    busy = 'Setting up…';
    onChange();
    try {
      const exe = await appPath();
      if (!exe) return { ok: false, message: 'The Stream Deck software is not installed. Get it from elgato.com/downloads, then try again.' };
      const images = await drawImages();
      if (!(await stopApp(exe))) return { ok: false, message: 'Could not close the Stream Deck software. Quit it from its tray icon and try again.' };
      const plugin = installPlugin(cfg, images);
      if (!plugin.ok) return plugin;
      const pages = layout ? installLayout() : { ok: true, skipped: true };
      startApp(exe);
      // Wait for the plugin to call in, so the answer says whether it really works.
      for (let i = 0; i < 40 && !clients.size; i++) await sleep(500);
      for (let i = 0; i < 6 && clients.size && !shown.length; i++) await sleep(500);
      return { ok: clients.size > 0, plugin: plugin.dir, pages, connected: clients.size > 0, shown: shown.length, message: clients.size ? '' : 'The Stream Deck software restarted, but the WingMon plugin has not connected yet.' };
    } catch (err) {
      return { ok: false, message: err.message };
    } finally {
      busy = '';
      onChange();
    }
  }

  return {
    start,
    stop: () => server && server.close(),
    setFaces,
    status,
    setup,
    key, // also used by the settings window's preview
    lastKeyAt: () => lastKeyAt,
    connected: () => clients.size > 0,
  };
}

module.exports = { create, CATALOG, LAYOUTS, PLUGIN_ID, manifest, installLayout, installPlugin, pluginDir, elgatoDir };
