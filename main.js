const { app, BrowserWindow, Menu, Tray, globalShortcut, ipcMain, nativeImage, powerMonitor, safeStorage, screen, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const stats = require('./stats');
const mail = require('./mail');
const steam = require('./steam');
const voice = require('./voice');
const media = require('./media');
const calendar = require('./calendar');
const watch = require('./watch');
const spotify = require('./spotify');
const deck = require('./deck');

const ROOT = __dirname;
const platform = require('./platform');
// WINGMON_DATA_DIR points the app at another data folder (used for demo screenshots).
const DATA = process.env.WINGMON_DATA_DIR || path.join(ROOT, 'data');
const CLAUDE_DIR = path.join(DATA, 'claude');
const PAGES = ['home', 'todo', 'schedule', 'claude', 'system', 'mail'];
const PAGE_NAMES = { home: 'Home', todo: 'To-do', schedule: 'Schedule', claude: 'Claude', system: 'System', mail: 'Mail' };
// Pages the settings window may open in the browser (help for app passwords).
const HELP_URLS = {
  gmail: 'https://myaccount.google.com/apppasswords',
  zoho: 'https://accounts.zoho.com/home#security/app_password',
};
const FILES = ['todos', 'events'];
const THEMES = readJson(path.join(ROOT, 'themes.json'), [{ id: 'ember', name: 'Ember' }]);

const DEFAULT_SETTINGS = {
  theme: 'ember',
  clock24h: false,
  showSeconds: true,
  weekStartsOn: 0,
  autoRotate: 0, // seconds between pages, 0 = off
  alwaysOnTop: false,
  showMedia: true, // "now playing" strip on the home page
  brightness: 100, // percent; applied as a dimming overlay
  mailInterval: 2, // minutes between inbox checks
  // A second, smaller clock under the main one, for another time zone. The watch face mirrors it.
  secondClock: {
    enabled: false,
    zone: 'Europe/London', // IANA time zone name
    label: 'London', // shown next to the time
    romance: false, // beating heart beside it
    color: '', // '#rrggbb' to give it its own color, '' = same color as the main clock
  },
  screensaver: {
    mode: 'claude', // 'off', 'random', or one of SAVER_MODES
    minutes: 10, // PC idle time (no keyboard or mouse anywhere) before it starts
  },
  voice: {
    enabled: true, // microphone listening on/off
    wake: 'hey', // an utterance must start with this to count as a command
    cancel: 'stop listening', // saying this abandons the command in progress
    subtitles: 'commands', // 'commands' = show live text after the wake word; 'always' = everything heard
    device: '', // microphone name as the listener reports it, '' = Windows default
    provider: 'ollama', // 'ollama' (local) or 'openrouter' (cloud)
    ollamaModel: 'qwen2.5:7b',
    openrouterModel: 'openrouter/auto',
    sounds: true, // chimes when the wake word is heard and when a command is accepted
    volume: 0.5,
  },
  hotkeys: {
    quickAdd: 'Ctrl+Alt+A',
    settings: 'Ctrl+Alt+D',
    next: 'Ctrl+Alt+Right',
    prev: 'Ctrl+Alt+Left',
    page1: 'Ctrl+Alt+1',
    page2: 'Ctrl+Alt+2',
    page3: 'Ctrl+Alt+3',
    page4: 'Ctrl+Alt+4',
    page5: 'Ctrl+Alt+5',
    page6: 'Ctrl+Alt+6',
    schedMode: 'Ctrl+Alt+M',
    theme: 'Ctrl+Alt+T',
    brighter: 'Ctrl+Alt+=',
    dimmer: 'Ctrl+Alt+-',
    blank: 'Ctrl+Alt+0',
    voiceTalk: 'Ctrl+Alt+H',
    voiceMute: 'Ctrl+Alt+V',
  },
};
const SAVER_MODES = ['claude', 'clock', 'stars', 'snake', 'life'];
const BRIGHTNESS_STEPS = [10, 25, 50, 75, 100];
const ROTATE_STEPS = [0, 10, 30, 60, 300];

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

const config = Object.assign({ display: {}, logicalWidth: 480 }, readJson(path.join(ROOT, 'config.json'), {}));

let settings = DEFAULT_SETTINGS;
let hotkeyStatus = {};
let dash = null;
let settingsWin = null;
let quickWin = null;
let tray = null;
let blank = false; // display blanked; not saved, so a restart always shows the dashboard
let stopStats = () => {};
let mailer = null;
let voicer = null;
let calSync = null;
let steamState = { active: [], ready: [] };
let stopSteam = () => {};
let mediaState = null;
let localMedia = null; // what Windows reports for this PC, before Spotify-elsewhere is merged in
let spotifyLink = null;
let mediaControl = { stop() {}, toggle() {}, skip() {}, focus() {} };
let watchLink = { stop() {}, status: () => ({ enabled: false }), check: async () => ({ enabled: false }), poke() {} };
let deckWin = null; // never shown: draws the Stream Deck button faces
let deckLink = null;
let currentPage = 'home'; // the page the display is showing, as it last told us
let saverForcedAt = 0; // screensaver started from a Stream Deck key (0 = not)

const alive = (w) => w && !w.isDestroyed();
const WATCH_NEWS = new Set(['settings:changed', 'data:changed', 'media:update']);
const broadcast = (channel, ...args) => {
  for (const w of [dash, settingsWin, quickWin, deckWin]) if (alive(w)) w.webContents.send(channel, ...args);
  // Anything worth telling the windows may be worth telling a waiting watch, at once.
  if (WATCH_NEWS.has(channel)) watchLink.poke();
};

// ---------- display detection ----------

function describe(d) {
  return {
    id: d.id,
    label: d.label,
    physical: {
      width: Math.round(d.size.width * d.scaleFactor),
      height: Math.round(d.size.height * d.scaleFactor),
    },
    scaleFactor: d.scaleFactor,
    bounds: d.bounds,
    primary: d.id === screen.getPrimaryDisplay().id,
  };
}

// Preference order: exact pixel size from config, then label, then the
// smallest non-primary display. Returns null when only one display exists.
function findTinyDisplay() {
  const all = screen.getAllDisplays();
  const want = config.display || {};
  const px = (d) => describe(d).physical;

  const bySize = all.filter((d) => px(d).width === want.width && px(d).height === want.height);
  if (bySize.length === 1) return bySize[0];
  if (bySize.length > 1) return bySize.find((d) => d.label === want.label) || bySize[0];

  const primaryId = screen.getPrimaryDisplay().id;
  const others = all.filter((d) => d.id !== primaryId);
  if (!others.length) return null;
  const area = (d) => px(d).width * px(d).height;
  return others.sort((a, b) => area(a) - area(b))[0];
}

// ---------- data ----------

function ymd(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function seedData() {
  fs.mkdirSync(CLAUDE_DIR, { recursive: true });
  const day = (offset) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return ymd(d);
  };
  const seeds = {
    todos: [
      { id: 't1', text: 'Try out the tiny display themes', done: false, children: [] },
      { id: 't2', text: 'Pick an email / calendar source', done: false, children: [] },
    ],
    events: [
      { id: 'e1', title: 'Stand-up', date: day(0), start: '09:30', end: '09:45', color: '#6ea8fe' },
      { id: 'e2', title: 'Tiny display hacking', date: day(0), start: '14:00', end: '16:00', color: '#e8a15b' },
      { id: 'e3', title: 'Dentist', date: day(1), start: '11:00', end: '12:00', color: '#e2748a' },
      { id: 'e4', title: 'Design review', date: day(2), start: '13:00', end: '14:00', color: '#7fd1a6' },
      { id: 'e5', title: 'Dinner with Sam', date: day(4), start: '19:00', end: '21:00', color: '#b79cf2' },
    ],
  };
  for (const name of FILES) {
    const file = path.join(DATA, `${name}.json`);
    if (!fs.existsSync(file)) writeJson(file, seeds[name]);
  }
}

function loadSettings() {
  const saved = readJson(path.join(DATA, 'settings.json'), {});
  settings = {
    ...DEFAULT_SETTINGS,
    ...saved,
    hotkeys: { ...DEFAULT_SETTINGS.hotkeys, ...(saved.hotkeys || {}) },
    voice: { ...DEFAULT_SETTINGS.voice, ...(saved.voice || {}) },
    screensaver: { ...DEFAULT_SETTINGS.screensaver, ...(saved.screensaver || {}) },
    secondClock: { ...DEFAULT_SETTINGS.secondClock, ...(saved.secondClock || {}) },
  };
  if (!THEMES.some((t) => t.id === settings.theme)) settings.theme = DEFAULT_SETTINGS.theme;
}

function updateSettings(patch) {
  const before = settings.voice;
  settings = {
    ...settings,
    ...patch,
    hotkeys: { ...settings.hotkeys, ...(patch.hotkeys || {}) },
    voice: { ...settings.voice, ...(patch.voice || {}) },
    screensaver: { ...settings.screensaver, ...(patch.screensaver || {}) },
    secondClock: { ...settings.secondClock, ...(patch.secondClock || {}) },
  };
  writeJson(path.join(DATA, 'settings.json'), settings);
  // Restart the listener only when something it depends on changed.
  const v = settings.voice;
  if (voicer && (before.enabled !== v.enabled || before.device !== v.device || before.wake !== v.wake)) voicer.restart();
  if (patch.hotkeys) registerHotkeys();
  if ('mailInterval' in patch && mailer) mailer.reschedule();
  if ('alwaysOnTop' in patch && alive(dash)) dash.setAlwaysOnTop(!!settings.alwaysOnTop);
  buildTrayMenu();
  broadcast('settings:changed', settingsPayload());
}

const settingsPayload = () => ({ settings, blank, hotkeyStatus, themes: THEMES, pages: PAGES.map((id) => ({ id, name: PAGE_NAMES[id] })) });

function setBlank(value) {
  if (blank === value) return;
  blank = value;
  buildTrayMenu();
  broadcast('settings:changed', settingsPayload());
}

// Step to the next (or previous) entry of a list, wrapping or clamping.
function stepIn(list, current, dir, wrap) {
  let i = list.indexOf(current);
  if (i < 0) i = list.findIndex((v) => v >= current);
  if (i < 0) i = list.length - 1;
  const next = i + dir;
  return wrap ? list[(next + list.length) % list.length] : list[Math.min(list.length - 1, Math.max(0, next))];
}

// Every quick action, shared by global hotkeys, the quick panel and the tray.
const ACTIONS = {
  settings: () => openSettings(),
  quickAdd: () => openQuickAdd(),
  next: () => navigate('next'),
  prev: () => navigate('prev'),
  page: (id) => navigate(id),
  schedMode: () => navigate('sched-toggle'),
  theme: (id) => {
    const ids = THEMES.map((t) => t.id);
    updateSettings({ theme: ids.includes(id) ? id : stepIn(ids, settings.theme, 1, true) });
  },
  brighter: () => {
    setBlank(false);
    updateSettings({ brightness: stepIn(BRIGHTNESS_STEPS, settings.brightness, 1, false) });
  },
  dimmer: () => updateSettings({ brightness: stepIn(BRIGHTNESS_STEPS, settings.brightness, -1, false) }),
  blank: () => setBlank(!blank),
  voiceTalk: () => voicer && voicer.arm(),
  voiceMute: () => updateSettings({ voice: { enabled: !settings.voice.enabled } }),
  rotate: () => updateSettings({ autoRotate: stepIn(ROTATE_STEPS, settings.autoRotate, 1, true) }),
  toggle: (key) => {
    if (['clock24h', 'showSeconds', 'alwaysOnTop'].includes(key)) updateSettings({ [key]: !settings[key] });
  },
};
PAGES.forEach((id, i) => (ACTIONS[`page${i + 1}`] = () => navigate(id)));

// ---------- Stream Deck ----------
// What each Stream Deck button does (deck.js lists the buttons; the faces are
// drawn in renderer/deck-faces.js). A press is a short push; a hold is about
// half a second, on the few buttons that have one.

const deckInfo = () => ({ page: currentPage, saver: !!saverForcedAt });
const pushDeckInfo = () => alive(deckWin) && deckWin.webContents.send('deck:info', deckInfo());
const deckFlash = (id, icon, text) => alive(deckWin) && deckWin.webContents.send('deck:flash', { id, icon, text });
const showPage = (id) => () => navigate(id === 'schedule' && currentPage === 'schedule' ? 'sched-toggle' : id);

const DECK_PRESS = {
  'prev-page': () => navigate('prev'),
  'next-page': () => navigate('next'),
  'media-toggle': () => mediaState && toggleMedia(mediaState.id),
  'media-prev': () => skipMedia(-1),
  'media-next': () => skipMedia(1),
  voice: () => {
    if (!settings.voice.enabled) return DECK_HOLD.voice(); // muted: a press turns it back on
    if (voicer.lit()) voicer.cancelNow(); // already listening: a second press lets go
    else voicer.arm();
  },
  quick: () => {
    openQuickAdd();
    bringToFront(quickWin);
  },
  theme: () => ACTIONS.theme(),
  dimmer: () => ACTIONS.dimmer(),
  brighter: () => ACTIONS.brighter(),
  blank: () => ACTIONS.blank(),
  saver: () => setSaverForced(!saverForcedAt),
  'next-todo': () => navigate('todo'),
  'next-event': () => {
    const now = new Date();
    const today = ymd(now);
    const hm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const next = (readJson(path.join(DATA, 'events.json'), []) || [])
      .filter((e) => e.date > today || (e.date === today && (e.end || e.start || '24:00') > hm))
      .sort((a, b) => (a.date + (a.start || '')).localeCompare(b.date + (b.start || '')))[0];
    navigate('schedule');
    if (next && alive(dash)) dash.webContents.send('sched:select', next.date);
  },
  settings: () => {
    openSettings();
    bringToFront(settingsWin);
  },
};
PAGES.forEach((id) => (DECK_PRESS[id] = showPage(id)));

const DECK_HOLD = {
  voice: () => {
    ACTIONS.voiceMute();
    deckFlash('voice', settings.voice.enabled ? 'mic' : 'micOff', settings.voice.enabled ? 'mic on' : 'muted');
  },
  mail: () => {
    mailer.refresh();
    deckFlash('mail', 'mail', 'checking');
  },
  // Tick off the next to-do: its next open step if it has steps, else the to-do itself.
  'next-todo': () => {
    const file = path.join(DATA, 'todos.json');
    const todos = readJson(file, []);
    const next = todos.find((t) => !t.done);
    if (!next) return;
    const step = (next.children || []).find((k) => !k.done);
    if (step) step.done = true;
    else next.done = true;
    writeJson(file, todos);
    deckFlash('next-todo', 'check', 'done');
  },
};

// A window opened from a Stream Deck key does not get the keyboard by itself:
// Windows only hands it to programs the user has just clicked or typed in.
function bringToFront(win) {
  const grab = () => {
    if (!alive(win)) return; // (not win.isFocused(): it says yes for a new window that Windows left behind)
    if (process.platform === 'darwin') return app.focus({ steal: true });
    if (process.platform !== 'win32') return win.focus();
    const handle = win.getNativeWindowHandle();
    mediaControl.focus(String(handle.length >= 8 ? handle.readBigUInt64LE(0) : handle.readUInt32LE(0)));
  };
  setTimeout(grab, 120); // once the window is on screen
  setTimeout(grab, 600); // and again in case it was still loading
  // A window that is only shown once its page is ready can appear later than both.
  if (alive(win) && !win.isVisible()) win.once('show', () => setTimeout(grab, 120));
}

function deckKey(table, id) {
  // Any key other than the screensaver's own wakes the display from it.
  // (The screensaver's own key decides for itself, from the state it was showing.)
  if (id !== 'saver') {
    if (saverForcedAt) setSaverForced(false);
    else saverTick();
  }
  if (Object.prototype.hasOwnProperty.call(table, id)) table[id]();
}

function setSaverForced(on) {
  saverForcedAt = on ? Date.now() : 0;
  pushDeckInfo();
  saverTick();
}

// Screensaver: on when the PC has sat idle long enough, or while a Stream Deck
// key has started it by hand. Touching the keyboard, the mouse or a Stream Deck
// key ends it (Stream Deck keys do not count as PC activity to Windows).
function saverTick() {
  const s = settings.screensaver;
  const idle = powerMonitor.getSystemIdleTime();
  if (saverForcedAt && idle * 1000 < Date.now() - saverForcedAt - 1500) {
    saverForcedAt = 0;
    pushDeckInfo();
  }
  const sinceKey = deckLink ? (Date.now() - deckLink.lastKeyAt()) / 1000 : Infinity;
  const quiet = Math.min(idle, sinceKey) >= Math.max(1, Number(s.minutes) || 10) * 60;
  const on = !blank && (!!saverForcedAt || (s.mode !== 'off' && quiet));
  if (alive(dash)) dash.webContents.send('saver:state', { on, mode: s.mode === 'off' ? 'claude' : s.mode });
}

function createDeckWindow() {
  deckWin = new BrowserWindow({
    width: 320,
    height: 240,
    show: false,
    skipTaskbar: true,
    webPreferences: { ...webPreferences, backgroundThrottling: false }, // it is always hidden, and must keep drawing
  });
  deckWin.loadFile(path.join(ROOT, 'renderer', 'deck.html'));
}

// The plugin's pictures, drawn by the hidden window and turned into PNG bytes.
async function drawDeckImages() {
  if (!alive(deckWin)) return {};
  const drawn = await deckWin.webContents.executeJavaScript('window.deckAssets()');
  return Object.fromEntries(Object.entries(drawn).map(([name, url]) => [name, Buffer.from(String(url).split(',')[1], 'base64')]));
}

const deckStatus = (withFaces) => {
  const { faces, ...rest } = deckLink.status();
  return withFaces ? { ...rest, faces } : rest;
};

// One file per Claude session, written by hooks/claude-status.js.
function readClaudeSessions() {
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(CLAUDE_DIR);
  } catch {
    return out;
  }
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  for (const name of names) {
    const file = path.join(CLAUDE_DIR, name);
    if (!name.endsWith('.json')) continue;
    const s = readJson(file, null);
    if (!s || !s.id) continue;
    if (new Date(s.updated || 0).getTime() < dayAgo) {
      fs.rmSync(file, { force: true });
      continue;
    }
    out.push(s);
  }
  return out.sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
}

function addTodo(text) {
  const clean = String(text || '').trim();
  if (!clean) return;
  const file = path.join(DATA, 'todos.json');
  const todos = readJson(file, []);
  todos.push({ id: Math.random().toString(36).slice(2, 9), text: clean, done: false, children: [] });
  writeJson(file, todos);
}

const ownWrites = new Map(); // name -> timestamp, to ignore our own saves in the watcher

function debounced(fn, ms) {
  const timers = new Map();
  return (key) => {
    clearTimeout(timers.get(key));
    timers.set(key, setTimeout(() => fn(key), ms));
  };
}

function registerIpc() {
  ipcMain.on('platform:text', (e) => (e.returnValue = platform));
  ipcMain.handle('data:load', (_e, name) => (FILES.includes(name) ? readJson(path.join(DATA, `${name}.json`), null) : null));
  ipcMain.handle('data:save', (e, name, value) => {
    if (!FILES.includes(name)) return false;
    ownWrites.set(name, Date.now());
    writeJson(path.join(DATA, `${name}.json`), value);
    if (name === 'events' && calSync) calSync.localChanged();
    // Tell the other windows straight away (the file watcher skips our own writes).
    for (const w of [dash, settingsWin]) if (alive(w) && w.webContents !== e.sender) w.webContents.send('data:changed', name);
    return true;
  });
  ipcMain.handle('claude:list', () => readClaudeSessions());
  ipcMain.handle('settings:get', () => settingsPayload());
  ipcMain.handle('settings:set', (_e, patch) => {
    updateSettings(patch || {});
    return settingsPayload();
  });
  ipcMain.on('nav:go', (_e, page) => navigate(page));
  ipcMain.on('nav:step', (_e, dir) => navigate(dir > 0 ? 'next' : 'prev'));
  ipcMain.on('nav:at', (e, page) => {
    if (!alive(dash) || e.sender !== dash.webContents || !PAGES.includes(page)) return;
    currentPage = page;
    pushDeckInfo();
  });
  ipcMain.handle('deck:info', () => deckInfo());
  ipcMain.on('deck:faces', (e, changed) => {
    if (!alive(deckWin) || e.sender !== deckWin.webContents) return; // only the face-drawing window may set faces
    deckLink.setFaces(changed);
    if (alive(settingsWin)) settingsWin.webContents.send('deck:faces', changed);
  });
  ipcMain.handle('deck:get', () => deckStatus(true));
  ipcMain.handle('deck:setup', async (_e, options) => {
    const result = await deckLink.setup(options || {});
    console.log(`Stream Deck setup: ${JSON.stringify(result)}`);
    return result;
  });
  // The settings window's preview: clicking a button there is a press on the deck.
  ipcMain.on('deck:press', (_e, id, hold) => deckKey(hold ? DECK_HOLD : DECK_PRESS, String(id)));
  ipcMain.on('saver:preview', (_e, mode) => {
    if (alive(dash)) dash.webContents.send('saver:state', { on: true, preview: true, mode: SAVER_MODES.includes(mode) ? mode : 'random' });
  });
  ipcMain.handle('voice:get', () => voicer.publicState());
  ipcMain.handle('voice:devices', () => voicer.devices());
  ipcMain.handle('voice:test', (_e, text) => voicer.runText(text));
  ipcMain.handle('voice:key', (_e, key) => voicer.setKey(key));
  ipcMain.on('voice:sound-test', (_e, name) => alive(dash) && dash.webContents.send('voice:sound', ['wake', 'accept', 'cancel'].includes(name) ? name : 'wake'));
  ipcMain.handle('steam:get', () => steamState);
  ipcMain.handle('media:get', () => mediaState);
  // Start with Windows: only ever changed by the switch in the settings window.
  const loginItem = () => ({ path: process.execPath, args: app.isPackaged ? [] : [`"${ROOT}"`] });
  // macOS cannot pass the project folder to a login item, so when run from source it uses a LaunchAgent.
  const agent = path.join(app.getPath('home'), 'Library', 'LaunchAgents', 'com.wingmon.app.plist');
  const viaAgent = process.platform === 'darwin' && !app.isPackaged;
  const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  ipcMain.handle('startup:get', () => (viaAgent ? fs.existsSync(agent) : app.getLoginItemSettings(loginItem()).openAtLogin));
  ipcMain.handle('startup:set', (_e, on) => {
    if (!viaAgent) {
      app.setLoginItemSettings({ ...loginItem(), openAtLogin: !!on });
      return app.getLoginItemSettings(loginItem()).openAtLogin;
    }
    if (on) {
      fs.mkdirSync(path.dirname(agent), { recursive: true });
      fs.writeFileSync(agent, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.wingmon.app</string>
  <key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(ROOT)}</string></array>
  <key>RunAtLoad</key><true/>
</dict></plist>
`);
    } else {
      fs.rmSync(agent, { force: true });
    }
    return fs.existsSync(agent);
  });
  ipcMain.on('media:toggle', (_e, id) => toggleMedia(id));
  ipcMain.handle('watch:get', () => ({ ...watchLink.status(), advice: portAdvice(watchLink.status()) }));
  ipcMain.handle('watch:away', (_e, on) => {
    setWatchAway(on);
    return { ...watchLink.status(), advice: portAdvice(watchLink.status()) };
  });
  ipcMain.handle('watch:check', async () => {
    const w = await watchLink.check();
    return { ...w, advice: portAdvice(w) };
  });
  ipcMain.handle('media:handoff', (_e, to) => spotifyLink.handoff(to === 'pc' ? 'pc' : 'phone'));
  ipcMain.handle('mail:get', () => mailer.publicState());
  ipcMain.handle('mail:save', (_e, input) => mailer.saveAccount(input || {}));
  ipcMain.handle('mail:test', (_e, input) => mailer.test(input || {}));
  ipcMain.on('mail:remove', (_e, id) => mailer.removeAccount(id));
  ipcMain.on('mail:refresh', () => mailer.refresh());
  ipcMain.handle('cal:get', () => calSync.publicState());
  ipcMain.handle('cal:connect', (_e, input) => calSync.connect(input || {}));
  ipcMain.on('cal:disconnect', () => calSync.disconnect());
  ipcMain.on('cal:set', (_e, patch) => calSync.configure(patch || {}));
  ipcMain.on('cal:sync', () => calSync.sync('manual'));
  ipcMain.on('help:open', (_e, key) => {
    if (Object.prototype.hasOwnProperty.call(HELP_URLS, key)) shell.openExternal(HELP_URLS[key]);
  });
  ipcMain.on('action', (_e, name, arg) => {
    if (Object.prototype.hasOwnProperty.call(ACTIONS, name)) ACTIONS[name](arg);
  });
  ipcMain.on('todo:add', (_e, text) => addTodo(text));
  ipcMain.on('quick:close', () => alive(quickWin) && quickWin.close());

  const dataChanged = debounced((name) => {
    if (Date.now() - (ownWrites.get(name) || 0) < 500) return;
    broadcast('data:changed', name);
  }, 150);
  fs.watch(DATA, (_event, filename) => {
    if (!filename || !filename.endsWith('.json')) return;
    const name = filename.slice(0, -5);
    if (FILES.includes(name)) dataChanged(name);
    // Voice commands write the file directly; send the change to the online calendar too.
    if (name === 'events' && calSync) calSync.localChanged();
  });

  const claudeChanged = debounced(() => {
    watchLink.poke();
    for (const w of [dash, deckWin]) if (alive(w)) w.webContents.send('claude:changed');
  }, 80);
  fs.watch(CLAUDE_DIR, () => claudeChanged('all'));
}

// ---------- now playing ----------

// The strip shows this PC's players, plus Spotify when it is playing on another
// device (the phone). Spotify entries say which way playback can be moved.
function composeMedia(local, remote, linked) {
  let list = [];
  if (local) {
    const { also, ...first } = local;
    list = [first, also].filter(Boolean).map((m) => (linked && m.app === 'Spotify' ? { ...m, handoff: 'phone' } : m));
  }
  // While Spotify plays elsewhere, this PC's Spotify window is not the one playing.
  if (remote) list = [remote, ...list.filter((m) => m.app !== 'Spotify')];
  const [first, second] = list;
  if (!first) return null;
  return second ? { ...first, also: second } : first;
}

function publishMedia() {
  mediaState = composeMedia(localMedia, spotifyLink && spotifyLink.remote(), !!spotifyLink && spotifyLink.connected());
  broadcast('media:update', mediaState);
}

function toggleMedia(id) {
  if (id === spotify.REMOTE_ID) spotifyLink.toggle();
  else mediaControl.toggle(id);
}

// Next (1) or previous (-1) track in the player the display shows first.
function skipMedia(dir) {
  if (!mediaState) return;
  if (mediaState.id === spotify.REMOTE_ID) spotifyLink.skip(dir);
  else mediaControl.skip(mediaState.id, dir);
}

function connectSpotify() {
  return spotifyLink.connect().then((result) => {
    console.log(`Spotify connect: ${JSON.stringify(result)}`);
    buildTrayMenu();
    publishMedia();
    return result;
  });
}

// ---------- watch ----------

function startWatchLink() {
  watchLink.stop();
  watchLink = watch.start({
    dataDir: DATA,
    root: ROOT,
    onChange: watchChanged,
    getTheme: () => settings.theme,
    getSecondClock: () => settings.secondClock,
    readTodos: () => readJson(path.join(DATA, 'todos.json'), []),
    readEvents: () => readJson(path.join(DATA, 'events.json'), []),
    readClaude: readClaudeSessions,
    getMedia: () => mediaState,
    toggleMedia,
    handoff: (to) => spotifyLink.handoff(to),
  });
  watchChanged();
}

function watchChanged() {
  buildTrayMenu();
  if (alive(settingsWin)) settingsWin.webContents.send('watch:changed', { ...watchLink.status(), advice: portAdvice(watchLink.status()) });
}

// Away from home: the watch reaches this PC through a port forwarded on the router.
function setWatchAway(on) {
  watch.configure(DATA, { away: !!on });
  startWatchLink();
}

// One line for the tray and the settings window about that forwarded port.
function portAdvice(w) {
  if (w.outsideSeenAt || w.reach === 'open') return `Port ${w.outsidePort} is open: the watch can reach WingMon away from home`;
  return `Forward port ${w.outsidePort} on your router to this device${w.lan ? ` (${w.lan})` : ''}`;
}

function watchMenu() {
  const w = watchLink.status ? watchLink.status() : { enabled: false };
  if (!w.enabled) return [{ label: 'No watch set up (run setup in WingMon Watch)', enabled: false }];
  return [
    { label: w.watchSeenAt ? `Watch connected · port ${w.port}` : `Waiting for a watch · port ${w.port}`, enabled: false },
    { label: 'Use away from home', type: 'checkbox', checked: w.away, click: (item) => setWatchAway(item.checked) },
    ...(w.away ? [{ label: portAdvice(w), enabled: false }, { label: 'Check the port again', click: () => watchLink.check() }] : []),
  ];
}

function navigate(target) {
  setBlank(false); // asking for a page wakes a blanked display
  if (alive(dash)) dash.webContents.send('nav:go', target);
}

// ---------- hotkeys and tray ----------

function registerHotkeys() {
  globalShortcut.unregisterAll();
  hotkeyStatus = {};
  for (const name of Object.keys(DEFAULT_SETTINGS.hotkeys)) {
    const action = () => ACTIONS[name]();
    const accel = settings.hotkeys[name];
    if (!accel) {
      hotkeyStatus[name] = 'off';
      continue;
    }
    try {
      hotkeyStatus[name] = globalShortcut.register(accel, action) ? 'ok' : 'taken';
    } catch {
      hotkeyStatus[name] = 'invalid';
    }
  }
  const failed = Object.entries(hotkeyStatus).filter(([, s]) => s === 'taken' || s === 'invalid');
  console.log(failed.length ? `Hotkeys not registered: ${failed.map(([n, s]) => `${n} (${settings.hotkeys[n]}, ${s})`).join(', ')}` : 'All hotkeys registered');
}

// Draw the tray icon in code so the project needs no image assets.
function trayIcon() {
  const size = 32;
  const buf = Buffer.alloc(size * size * 4);
  const put = (x, y, [r, g, b]) => {
    const i = (y * size + x) * 4;
    buf[i] = b;
    buf[i + 1] = g;
    buf[i + 2] = r;
    buf[i + 3] = 255;
  };
  const accent = [232, 161, 91];
  const dark = [14, 16, 19];
  const inRound = (x, y, x0, y0, x1, y1, r) => {
    if (x < x0 || x > x1 || y < y0 || y > y1) return false;
    const cx = x < x0 + r ? x0 + r : x > x1 - r ? x1 - r : x;
    const cy = y < y0 + r ? y0 + r : y > y1 - r ? y1 - r : y;
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!inRound(x, y, 1, 5, 30, 26, 5)) continue;
      const inner = inRound(x, y, 4, 8, 27, 23, 2);
      const bar = (y >= 11 && y <= 13 && x >= 7 && x <= 21) || (y >= 17 && y <= 19 && x >= 7 && x <= 15);
      put(x, y, inner && !bar ? dark : accent);
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

function buildTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Settings…', accelerator: settings.hotkeys.settings || undefined, click: () => openSettings() },
      { label: 'Setup guide…', click: () => openSettings('setup') },
      { label: 'Quick panel…', accelerator: settings.hotkeys.quickAdd || undefined, click: openQuickAdd },
      { type: 'separator' },
      { label: 'Show page', submenu: PAGES.map((id) => ({ label: PAGE_NAMES[id], click: () => navigate(id) })) },
      {
        label: 'Theme',
        submenu: THEMES.map((t) => ({
          label: t.name,
          type: 'radio',
          checked: settings.theme === t.id,
          click: () => updateSettings({ theme: t.id }),
        })),
      },
      {
        label: 'Brightness',
        submenu: [...BRIGHTNESS_STEPS].reverse().map((b) => ({
          label: `${b}%`,
          type: 'radio',
          checked: settings.brightness === b,
          click: () => updateSettings({ brightness: b }),
        })),
      },
      { label: 'Blank display', type: 'checkbox', checked: blank, click: () => setBlank(!blank) },
      { type: 'separator' },
      { label: 'Watch', submenu: watchMenu() },
      spotifyLink && spotifyLink.connected()
        ? { label: 'Disconnect Spotify', click: () => { spotifyLink.disconnect(); buildTrayMenu(); } }
        : { label: 'Connect Spotify…', click: connectSpotify },
      { type: 'separator' },
      { label: 'Quit WingMon', click: () => app.quit() },
    ])
  );
}

function createTray() {
  // The macOS menu bar wants a much smaller icon than the Windows tray.
  tray = new Tray(process.platform === 'darwin' ? trayIcon().resize({ width: 18, height: 18 }) : trayIcon());
  tray.setToolTip('WingMon');
  tray.on('click', openSettings);
  buildTrayMenu();
}

// ---------- windows ----------

const webPreferences = { preload: path.join(ROOT, 'preload.js'), contextIsolation: true, nodeIntegration: false };

function createDashboard() {
  const target = findTinyDisplay();
  const bounds = target ? target.bounds : { width: 960, height: 640 };

  dash = new BrowserWindow({
    ...bounds,
    frame: !target,
    resizable: !target,
    show: false,
    backgroundColor: '#0e1013',
    alwaysOnTop: !!settings.alwaysOnTop,
    title: 'WingMon',
    webPreferences,
  });
  dash.setMenuBarVisibility(false);

  const fit = () => {
    if (!alive(dash)) return;
    dash.webContents.setZoomFactor(dash.getContentBounds().width / config.logicalWidth);
  };
  dash.on('resize', fit);
  dash.on('closed', () => app.quit());
  dash.webContents.on('did-finish-load', () => {
    // Re-apply bounds: on mixed-DPI setups the first placement can land scaled.
    if (target) dash.setBounds(target.bounds);
    // macOS keeps windows below the menu bar; this covers the whole of the small display instead.
    if (target && process.platform === 'darwin') dash.setSimpleFullScreen(true);
    fit();
    dash.showInactive();
    if (process.env.TINY_SHOT_DIR) captureAll(process.env.TINY_SHOT_DIR);
  });

  const page = (process.argv.find((a) => a.startsWith('--page=')) || '').slice(7);
  dash.loadFile(path.join(ROOT, 'renderer', 'index.html'), { hash: PAGES.includes(page) ? page : 'home' });

  console.log(
    target
      ? `Showing on ${target.label || 'display'} ${JSON.stringify(describe(target).physical)} at ${target.bounds.x},${target.bounds.y}`
      : 'No secondary display found - running windowed on the primary display'
  );
}

// macOS 14+ ignores focus requests while another app is active, so pin the window on top briefly.
function raise(win) {
  if (!alive(win)) return;
  if (win.isMinimized()) win.restore();
  if (process.platform === 'darwin') {
    win.setAlwaysOnTop(true, 'floating');
    app.focus({ steal: true });
  }
  win.show();
  win.focus();
  if (process.platform === 'darwin') setTimeout(() => alive(win) && win.setAlwaysOnTop(false), 400);
}

// mode 'setup' opens the settings window as the step-by-step setup guide.
function openSettings(mode) {
  const page = [path.join(ROOT, 'renderer', 'settings.html'), mode === 'setup' ? { hash: 'setup' } : {}];
  if (alive(settingsWin)) {
    raise(settingsWin);
    if (mode === 'setup') settingsWin.loadFile(...page);
    return;
  }
  const area = screen.getPrimaryDisplay().workArea;
  const width = Math.min(820, area.width - 80);
  const height = Math.min(760, area.height - 80);
  settingsWin = new BrowserWindow({
    width,
    height,
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    title: 'WingMon Settings',
    icon: trayIcon(),
    backgroundColor: '#0e1013',
    autoHideMenuBar: true,
    show: false,
    webPreferences,
  });
  settingsWin.setMenuBarVisibility(false);
  settingsWin.once('ready-to-show', () => raise(settingsWin));
  settingsWin.loadFile(...page);
}

function openQuickAdd() {
  if (alive(quickWin)) {
    raise(quickWin);
    return;
  }
  const area = screen.getPrimaryDisplay().workArea;
  const width = 790;
  quickWin = new BrowserWindow({
    width,
    height: 262,
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + area.height * 0.22),
    frame: false,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    transparent: true,
    webPreferences,
  });
  // Typing goes into the panel, and losing focus closes it.
  quickWin.once('ready-to-show', () => process.platform === 'darwin' && app.focus({ steal: true }));
  quickWin.loadFile(path.join(ROOT, 'renderer', 'quickadd.html'));
  quickWin.on('blur', () => alive(quickWin) && quickWin.close());
}

// Screenshot mode for development: TINY_SHOT_DIR=<dir> captures every page,
// every theme, and the settings window.
async function captureAll(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const js = (code) => dash.webContents.executeJavaScript(code);
  const shot = async (win, name) => {
    try {
      fs.writeFileSync(path.join(dir, `${name}.png`), (await win.webContents.capturePage()).toPNG());
    } catch (err) {
      console.log(`shot ${name} failed: ${err.message}`); // e.g. the window was closed or covered mid-capture
    }
  };
  const captureSettings = async () => {
    openSettings();
    settingsWin.webContents.on('console-message', (_e, level, message) => level >= 2 && console.log(`settings console: ${message}`));
    await wait(1800);
    for (const [name, selector] of [['settings', 'h1'], ['settings-saver', '#saver-mode'], ['settings-calendar', '#cal-form'], ['settings-email', '#mail-form'], ['settings-voice', '#voice-provider'], ['settings-clock', '#clock2-zone']]) {
      if (!alive(settingsWin)) break;
      await settingsWin.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center' })`);
      await wait(300);
      await shot(settingsWin, name);
    }
    if (alive(settingsWin)) {
      // The calendar section as it looks once an online calendar is connected (made-up data, nothing saved).
      const d = (n) => ymd(new Date(Date.now() + n * 864e5));
      const sample = {
        connected: true, user: 'you@example.com', server: 'https://calendar.zoho.com', count: 4, lastSync: new Date().toISOString(), error: null, syncing: false,
        notes: ['Repeating, multi-day and read-only events can only be changed in the online calendar, so that change was undone.'],
        calendars: [{ url: 'a', name: 'Personal', color: '#6ea8fe', show: true }, { url: 'b', name: 'Team', color: '#7fd1a6', show: true }, { url: 'c', name: 'Holidays', color: '#e2748a', show: false, readOnly: true }],
        writeTo: 'a',
      };
      const sampleEvents = [
        { id: 's1', title: 'Therapist', date: d(2), start: '11:30', end: '12:30', color: '#6ea8fe' },
        { id: 's2', title: 'Team stand-up', date: d(3), start: '09:30', end: '09:45', color: '#7fd1a6', locked: true, repeats: true },
        { id: 's3', title: 'Conference', date: d(5), color: '#7fd1a6', locked: true },
        { id: 's4', title: 'Dinner with Sam', date: d(6), start: '19:00', end: '21:00', color: '#6ea8fe' },
      ];
      await settingsWin.webContents.executeJavaScript(`window.previewCalendar(${JSON.stringify(sample)}, ${JSON.stringify(sampleEvents)}); document.querySelector('#cal-hint').scrollIntoView({ block: 'start' })`);
      await wait(300);
      await shot(settingsWin, 'settings-calendar-on');
      await settingsWin.webContents.executeJavaScript(`document.querySelector('#cal-form').scrollIntoView({ block: 'center' })`);
    }
    // The setup guide: first step, the second clock, and the watch.
    if (alive(settingsWin)) {
      await settingsWin.loadFile(path.join(ROOT, 'renderer', 'settings.html'), { hash: 'setup' });
      await wait(1200);
      for (const [name, step] of [['setup-theme', 0], ['setup-clock', 3], ['setup-watch', 4]]) {
        if (!alive(settingsWin)) break;
        await settingsWin.webContents.executeJavaScript(`showSetup(${step})`);
        await wait(1000);
        await shot(settingsWin, name);
      }
    }
    if (alive(settingsWin)) settingsWin.close();
  };

  // Stream Deck mode: the settings section with the live button faces, in a few themes.
  if (process.env.TINY_SHOT_ONLY === 'deck') {
    await wait(3500);
    openSettings();
    settingsWin.webContents.on('console-message', (_e, level, message) => level >= 2 && console.log(`settings console: ${message}`));
    await wait(2000);
    const mine = settings.theme;
    for (const theme of [mine, 'synthwave', 'paper'].filter((t, i, all) => all.indexOf(t) === i)) {
      updateSettings({ theme });
      await wait(900);
      await settingsWin.webContents.executeJavaScript(`document.querySelector('#deck-hint').scrollIntoView({ block: 'start' })`);
      await wait(300);
      await shot(settingsWin, `deck-${theme}`);
    }
    updateSettings({ theme: mine });
    console.log(`deck status: ${JSON.stringify(deckStatus(false)).slice(0, 400)}`);
    settingsWin.close();
    console.log(`Screenshots written to ${dir}`);
    return;
  }

  // README mode: every theme and page with made-up media, mail and voice, so nothing personal shows.
  // Meant to be run with WINGMON_DATA_DIR pointing at a folder of sample data.
  if (process.env.TINY_SHOT_ONLY === 'readme') {
    await wait(4500);
    const t = Date.now();
    const song = { app: 'Spotify', title: 'Midnight City', artist: 'M83', playing: true, position: 83, duration: 243, updated: t };
    const video = { app: 'Firefox', title: 'Building a tiny dashboard display from scratch', artist: 'Some Channel', playing: true, position: 412, duration: 1315, updated: t };
    const inbox = {
      accounts: [{ id: 'a', index: 0, label: 'Work', unread: 2, error: null }, { id: 'b', index: 1, label: 'Home', unread: 1, error: null }],
      unread: 3,
      messages: [
        { uid: 1, account: 'a', accountIndex: 0, accountLabel: 'Work', from: 'Ana Li', subject: 'Invoice for November', date: new Date(t - 4 * 60000).toISOString() },
        { uid: 2, account: 'b', accountIndex: 1, accountLabel: 'Home', from: 'Sam Rivera', subject: 'Lunch on Thursday?', date: new Date(t - 50 * 60000).toISOString() },
        { uid: 3, account: 'a', accountIndex: 0, accountLabel: 'Work', from: 'Build Bot', subject: 'Nightly build passed with 2 warnings worth a look', date: new Date(t - 26 * 3600000).toISOString() },
      ],
    };
    await js(`window.previewMedia(${JSON.stringify(song)}); window.previewMail(${JSON.stringify(inbox)}); window.go('home')`);
    for (const theme of THEMES) {
      await js(`document.documentElement.dataset.theme = ${JSON.stringify(theme.id)}`);
      await wait(1100);
      await shot(dash, `home-${theme.id}`);
    }
    await js(`document.documentElement.dataset.theme = ${JSON.stringify(THEMES[0].id)}`);
    for (const p of PAGES) {
      await js(`window.go(${JSON.stringify(p)})`);
      await wait(600);
      await shot(dash, `page-${p}`);
    }
    await js(`window.go('schedule'); document.querySelector('[data-mode=month]').click()`);
    await wait(500);
    await shot(dash, 'page-schedule-month');
    await js(`document.querySelector('[data-mode=week]').click(); window.go('home'); window.previewMedia(${JSON.stringify({ ...song, also: video })}); window.previewSteam(${JSON.stringify({ active: [{ id: '1', name: 'Sample Game: Deluxe Edition', phase: 'Downloading', done: 41e9, total: 122e9, rate: 38e6 }], ready: [] })})`);
    await wait(1300);
    await shot(dash, 'home-busy');
    await js(`window.previewSteam(null); window.previewVoice(${JSON.stringify({ status: 'listening', awake: true, hearing: true, live: 'add dinner with Sam to my calendar on Friday at seven' })})`);
    await wait(800);
    await shot(dash, 'home-voice');
    await js(`window.tiny.voice().then(window.previewVoice)`);
    for (const [mode, ms] of [['claude', 1800], ['stars', 1500], ['snake', 2800]]) {
      await js(`window.previewSaver(${JSON.stringify(mode)})`);
      await wait(ms);
      await shot(dash, `saver-${mode}`);
    }
    await js(`document.dispatchEvent(new Event('pointerdown'))`);
    console.log(`Screenshots written to ${dir}`);
    return;
  }

  // Quick mode: only what changed recently, without cycling themes on the display.
  if (process.env.TINY_SHOT_ONLY === 'quick') {
    await wait(4500);
    await js(`window.go('home')`);
    await wait(400);
    await shot(dash, 'home');
    // Everything at once: two players and a Steam download (made-up data).
    const t = Date.now();
    const song = { app: 'Spotify', title: 'Midnight City', artist: 'M83', playing: true, position: 83, duration: 243, updated: t };
    const video = { app: 'Opera GX', title: 'Building a tiny dashboard display from scratch', artist: 'Some Channel', playing: true, position: 412, duration: 1315, updated: t };
    await js(`window.previewMedia(${JSON.stringify({ ...song, also: video })}); window.previewSteam(${JSON.stringify({ active: [{ id: '1', name: 'Baldur\'s Gate 3', phase: 'Downloading', done: 41e9, total: 122e9, rate: 38e6 }], ready: [] })})`);
    await wait(1300);
    await shot(dash, 'home-busy');
    await js(`window.previewSteam(null)`);
    await wait(300);
    await shot(dash, 'home-two-players');
    await js(`window.previewMedia(${JSON.stringify(song)})`);
    await wait(300);
    await shot(dash, 'home-one-player');
    await js(`window.previewMedia(null)`);
    for (const [mode, ms] of [['claude', 1600], ['snake', 2800], ['life', 2200], ['stars', 1200], ['clock', 1200]]) {
      await js(`window.previewSaver(${JSON.stringify(mode)})`);
      await wait(ms);
      await shot(dash, `saver-${mode}`);
    }
    await js(`document.dispatchEvent(new Event('pointerdown'))`); // ends the preview
    await captureSettings();
    console.log(`Screenshots written to ${dir}`);
    return;
  }

  await wait(3500); // let a few stat samples arrive
  for (const p of PAGES) {
    await js(`window.go(${JSON.stringify(p)})`);
    await wait(350);
    await shot(dash, p);
  }
  // Mail page and home badge with made-up sample messages (dev preview only).
  const now = Date.now();
  const sample = {
    accounts: [{ id: 'a', index: 0, label: 'Zoho', unread: 2, error: null }, { id: 'b', index: 1, label: 'Gmail', unread: 1, error: null }],
    unread: 3,
    messages: [
      { uid: 1, account: 'a', accountIndex: 0, accountLabel: 'Zoho', from: 'Ana Li', subject: 'Invoice for November', date: new Date(now - 4 * 60000).toISOString() },
      { uid: 2, account: 'b', accountIndex: 1, accountLabel: 'Gmail', from: 'Sam Rivera', subject: 'Lunch on Thursday?', date: new Date(now - 50 * 60000).toISOString() },
      { uid: 3, account: 'a', accountIndex: 0, accountLabel: 'Zoho', from: 'Build Bot', subject: 'Nightly build passed with 2 warnings worth a look', date: new Date(now - 26 * 3600000).toISOString() },
    ],
  };
  await js(`window.previewMail(${JSON.stringify(sample)}); window.go('mail')`);
  await wait(350);
  await shot(dash, 'mail-sample');
  const game = { id: '1', name: 'Sample Game: Deluxe Edition', phase: 'Downloading', done: 8.1e9, total: 13.2e9, rate: 11.5 * 2 ** 20 };
  await js(`window.go('home'); window.previewSteam(${JSON.stringify({ active: [game, { ...game, id: '2' }], ready: [] })})`);
  await wait(350);
  await shot(dash, 'home-mail-sample');
  await js(`window.previewSteam(${JSON.stringify({ active: [], ready: [{ id: '1', name: game.name, at: now }] })})`);
  await wait(350);
  await shot(dash, 'home-steam-ready');
  // Checks: the notice can be clicked away, the play/pause button flips a (made-up) player, the countdown label.
  await js(`document.querySelector('#home-steam').click()`);
  await wait(400);
  const fading = await js(`document.querySelector('#home-steam').classList.contains('leaving')`);
  await wait(900);
  console.log(`steam ready notice: fading after click ${fading}, gone ${await js(`document.querySelector('#home-steam').hidden`)}`);
  await js(`window.previewMedia(${JSON.stringify({ app: 'Spotify', title: 'Sample Song', artist: 'Sample Artist', playing: true, position: 30, duration: 200, updated: now })})`);
  await wait(300);
  await js(`document.querySelector('#home-media .mp').click()`);
  await wait(300);
  console.log(`play/pause button: strip paused after click ${await js(`document.querySelector('#home-media .media').classList.contains('paused')`)}`);
  await js(`document.querySelector('#home-media .mp').click()`);
  await wait(300);
  console.log(`play/pause button: playing again after second click ${await js(`!document.querySelector('#home-media .media').classList.contains('paused')`)}`);
  await js(`window.previewMedia(null)`);
  console.log(`countdown labels: ${await js(`(() => { const d = new Date(); const at = (m) => { const x = new Date(d.getTime() + m * 60000); return String(x.getHours()).padStart(2, '0') + ':' + String(x.getMinutes()).padStart(2, '0'); }; const day = ymd(d); return [nextWhen({ date: day, start: at(12), end: at(40) }), nextWhen({ date: day, start: at(45) }), nextWhen({ date: day, start: at(-5), end: at(30) }), nextWhen({ date: day, start: at(200) })].map((x) => x.text + (x.soon ? ' [highlighted]' : '')).join(' || '); })()`)}`);
  await js(`window.previewVoice(${JSON.stringify({ status: 'listening', heard: 'add, add to my, to my calendar that I have a, an appointment on the 22nd at 11.30 for my therapist', result: { ok: true, text: 'Added: Therapist appointment · Sun, Nov 22 · 11:30 AM', at: Date.now() } })})`);
  await wait(300);
  await shot(dash, 'voice-toast');
  await js(`window.previewVoice(${JSON.stringify({ status: 'listening', awake: true, hearing: true, live: 'add to my calendar that I have an appointment on the 22nd at 11.30 for my' })})`);
  await wait(700);
  await shot(dash, 'voice-listening');
  await js(`window.tiny.voice().then(window.previewVoice); window.previewSteam(null); window.previewMail(null)`);
  for (const mode of SAVER_MODES) {
    await js(`window.previewSaver(${JSON.stringify(mode)})`);
    await wait(mode === 'snake' || mode === 'life' ? 2600 : 1300);
    await shot(dash, `saver-${mode}`);
  }
  await js(`document.dispatchEvent(new Event('pointerdown'))`); // ends the preview
  console.log(`voice: ${JSON.stringify({ ...voicer.publicState(), log: undefined })}`);
  await js(`window.go('schedule'); document.querySelector('[data-mode=month]').click()`);
  await wait(350);
  await shot(dash, 'schedule-month');
  await js(`document.querySelector('[data-mode=week]').click(); window.go('home')`);
  for (const t of THEMES) {
    await js(`document.documentElement.dataset.theme = ${JSON.stringify(t.id)}`);
    await wait(450);
    await shot(dash, `theme-${t.id}`);
  }
  // Layout stability check: the stat bars must not move as the clock ticks.
  for (const theme of ['paper', settings.theme]) {
    await js(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
    const xs = [];
    for (let i = 0; i < 6; i++) {
      await wait(1000);
      xs.push(await js(`(() => { const r = document.querySelector('#home-stats').getBoundingClientRect(); return r.left.toFixed(2) + '/' + r.width.toFixed(2); })()`));
    }
    console.log(`stat bar position over 6s (${theme}): ${[...new Set(xs)].join(' | ')}`);
  }
  console.log(`hotkeys: ${JSON.stringify(hotkeyStatus)}`);
  openQuickAdd();
  await wait(1200);
  if (alive(quickWin)) {
    await shot(quickWin, 'quick-panel');
    quickWin.close();
  }
  await captureSettings();
  console.log(`Screenshots written to ${dir}`);
}

// Without labels macOS shows the package name, "wingmon".
function macAppMenu() {
  return {
    role: 'appMenu',
    submenu: [
      { role: 'about', label: 'About WingMon' },
      { type: 'separator' },
      { role: 'hide', label: 'Hide WingMon' },
      { role: 'hideOthers' },
      { role: 'unhide' },
      { type: 'separator' },
      { role: 'quit', label: 'Quit WingMon' },
    ],
  };
}

// The display plays its chimes without anyone clicking on it first.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', openSettings);

  app.whenReady().then(() => {
    if (process.argv.includes('--list-displays')) {
      const tiny = findTinyDisplay();
      console.log(JSON.stringify({ displays: screen.getAllDisplays().map(describe), chosen: tiny && tiny.id }, null, 2));
      app.quit();
      return;
    }
    // No app menu: its built-in shortcuts (reload, zoom) would fight ours.
    // (macOS needs its app and Edit menus, or Cmd+Q and copy / paste in the settings window stop working.)
    Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([macAppMenu(), { role: 'editMenu' }]) : null);
    const firstRun = !fs.existsSync(path.join(DATA, 'settings.json'));
    seedData();
    loadSettings();
    if (firstRun) writeJson(path.join(DATA, 'settings.json'), settings); // so the guide only opens by itself once
    mailer = mail.create({
      dataDir: DATA,
      safeStorage,
      onChange: () => broadcast('mail:changed'),
      getIntervalMinutes: () => settings.mailInterval,
    });
    mailer.start();
    calSync = calendar.create({
      dataDir: DATA,
      safeStorage,
      getMailLogin: (id) => mailer.login(id),
      mailAccounts: () => mailer.list(),
      readEvents: () => readJson(path.join(DATA, 'events.json'), []) || [],
      writeEvents: (list) => {
        ownWrites.set('events', Date.now());
        writeJson(path.join(DATA, 'events.json'), list);
        broadcast('data:changed', 'events');
      },
      onChange: () => broadcast('cal:changed'),
    });
    calSync.start();
    // Development: TINY_CAL_CONNECT=zoho connects with the saved Zoho mail sign-in at startup
    // (the same thing the Connect button in settings does) and logs how it went.
    if (process.env.TINY_CAL_CONNECT && !calSync.publicState().connected) {
      const account = mailer.list().find((a) => /zoho/i.test(`${a.provider} ${a.host}`));
      calSync
        .connect({ provider: process.env.TINY_CAL_CONNECT, mailAccount: account && account.id, calendar: process.env.TINY_CAL_ADDRESS || undefined })
        .then((r) => console.log(`calendar connect: ${JSON.stringify(r)}`));
    }
    voicer = voice.create({
      root: ROOT,
      dataDir: DATA,
      safeStorage,
      getSettings: () => settings,
      themes: THEMES,
      navigate,
      selectDate: (date) => alive(dash) && dash.webContents.send('sched:select', date),
      setTheme: (id) => updateSettings({ theme: id }),
      onState: () => broadcast('voice:state', voicer ? voicer.publicState() : null),
      onSound: (name) => alive(dash) && dash.webContents.send('voice:sound', name),
      // Input level, a few times a second: only the settings window shows it.
      onLevel: (level) => alive(settingsWin) && settingsWin.webContents.send('voice:level', level),
    });
    if (settings.voice.enabled) voicer.start();
    registerIpc();
    createDashboard();
    createTray();
    registerHotkeys();
    stopStats = stats.start((sample) => broadcast('sys:update', sample));
    steam
      .start((state) => {
        steamState = state;
        broadcast('steam:update', state);
      })
      .then((stop) => (stopSteam = stop));
    spotifyLink = spotify.create({
      dataDir: DATA,
      safeStorage,
      openExternal: (url) => shell.openExternal(url),
      onChange: publishMedia,
    });
    spotifyLink.start();
    buildTrayMenu();
    // Development: TINY_SPOTIFY_CONNECT=1 opens the Spotify sign-in at startup
    // (the same thing "Connect Spotify…" in the tray menu does).
    if (process.env.TINY_SPOTIFY_CONNECT && !spotifyLink.connected()) connectSpotify();
    mediaControl = media.start((now) => {
      localMedia = now;
      publishMedia();
    });
    startWatchLink();
    deckLink = deck.create({
      dataDir: DATA,
      onPress: (id) => deckKey(DECK_PRESS, id),
      onHold: (id) => deckKey(DECK_HOLD, id),
      onChange: () => alive(settingsWin) && settingsWin.webContents.send('deck:changed', deckStatus(false)),
      drawImages: drawDeckImages,
    });
    deckLink.start();
    createDeckWindow();
    // Development: TINY_DECK_SETUP=1 installs the Stream Deck plugin and page at startup
    // (the same thing the button in settings does); "plugin" leaves the pages alone.
    if (process.env.TINY_DECK_SETUP) {
      deckWin.webContents.once('did-finish-load', () =>
        setTimeout(() => deckLink.setup({ layout: process.env.TINY_DECK_SETUP !== 'plugin' }).then((r) => console.log(`Stream Deck setup: ${JSON.stringify(r)}`)), 1500)
      );
    }
    // First start on this PC: walk through the setup guide once.
    if (firstRun) openSettings('setup');

    // Screensaver: tell the display every few seconds whether it should be on.
    setInterval(saverTick, 5000);

    // Follow the display if it is unplugged / replugged or rearranged.
    const relocate = () => {
      const t = findTinyDisplay();
      if (t && alive(dash)) dash.setBounds(t.bounds);
    };
    screen.on('display-added', relocate);
    screen.on('display-metrics-changed', relocate);
  });

  app.on('window-all-closed', () => {}); // the tray keeps the app alive
  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    stopStats();
    stopSteam();
    mediaControl.stop();
    watchLink.stop();
    if (deckLink) deckLink.stop();
    if (spotifyLink) spotifyLink.stop();
    if (voicer) voicer.stop();
    if (mailer) mailer.stop();
    if (calSync) calSync.stop();
  });
}
