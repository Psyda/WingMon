const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') Object.assign(el.style, v);
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function svg(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...kids);
  return el;
}
const icon = (d) => svg('svg', { viewBox: '0 0 24 24' }, svg('path', { d }));

const ICONS = {
  cpu: 'M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4',
  gpu: 'M2 7h20v10H2zM8 12a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0M17 10v4M6 17v3M10 17v3',
  ram: 'M2 8h20v8H2zM6 8v4M10 8v4M14 8v4M18 8v4M5 16v3M19 16v3',
  vram: 'M12 3l9 5-9 5-9-5zM3 13l9 5 9-5M3 17l9 4 9-4',
};

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseYmd = (s) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const uid = () => Math.random().toString(36).slice(2, 9);

const PAGES = ['home', 'todo', 'schedule', 'claude', 'system', 'mail'];

const state = {
  mail: { accounts: [], messages: [], unread: 0 },
  page: 'home',
  todos: [],
  events: [],
  claude: [], // sessions, most recently active first
  claudeSel: null, // session id pinned by the user, or null to follow the latest
  settings: { theme: 'ember', clock24h: false, showSeconds: true, weekStartsOn: 0, autoRotate: 0 },
  schedMode: 'week',
  selected: ymd(new Date()),
  expanded: new Set(),
  addTarget: null, // id of the task that new entries become subtasks of
};

const timeOpts = () => ({ hour: 'numeric', minute: '2-digit', hour12: !state.settings.clock24h });

function fmtTime(hm) {
  if (!hm) return '';
  const [hh, mm] = hm.split(':').map(Number);
  return new Date(2000, 0, 1, hh, mm).toLocaleTimeString([], timeOpts());
}

// ---------- navigation ----------

let lastInteraction = Date.now();

function go(page) {
  if (page === 'next' || page === 'prev') {
    const i = PAGES.indexOf(state.page) + (page === 'next' ? 1 : -1);
    page = PAGES[(i + PAGES.length) % PAGES.length];
  }
  if (page === 'sched-toggle') {
    // Jump to the schedule; if already there, flip between week and month.
    if (state.page === 'schedule') state.schedMode = state.schedMode === 'week' ? 'month' : 'week';
    page = 'schedule';
  }
  if (!PAGES.includes(page)) return;
  state.page = page;
  window.tiny.at(page); // the Stream Deck buttons light up the page being shown
  $$('.page').forEach((p) => p.classList.toggle('active', p.id === page));
  $$('#rail button').forEach((b) => b.classList.toggle('active', b.dataset.page === page));
  render();
}
window.go = go;

$$('#rail button').forEach((b) => b.addEventListener('click', () => go(b.dataset.page)));
$$('[data-go]').forEach((el) => el.addEventListener('click', () => go(el.dataset.go)));
document.addEventListener('pointerdown', () => (lastInteraction = Date.now()));
document.addEventListener('keydown', (e) => {
  lastInteraction = Date.now();
  if (e.target.tagName === 'INPUT') return;
  const n = Number(e.key);
  if (n >= 1 && n <= PAGES.length) go(PAGES[n - 1]);
});

function applySettings(payload) {
  state.settings = { ...state.settings, ...payload.settings };
  document.documentElement.dataset.theme = state.settings.theme;
  // Brightness is a black overlay; "blank" turns the screen fully black.
  const dim = payload.blank ? 1 : 1 - Math.min(100, Math.max(10, state.settings.brightness || 100)) / 100;
  document.documentElement.style.setProperty('--dim', String(dim));
  if (state.booted) render();
}

// ---------- home ----------

function upcomingEvents() {
  const now = new Date();
  const today = ymd(now);
  const hm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  return state.events
    .filter((e) => e.date > today || (e.date === today && (e.end || e.start || '24:00') > hm))
    .sort((a, b) => (a.date + (a.start || '')).localeCompare(b.date + (b.start || '')));
}

// When the next event is: "in 25 min" once it is close, "Now" while it is on.
function nextWhen(e) {
  const plain = { text: `${dayLabel(e.date)} ${fmtTime(e.start)}`, soon: false };
  const now = new Date();
  if (!e.start || e.date !== ymd(now)) return plain;
  const [hh, mm] = e.start.split(':').map(Number);
  const mins = Math.ceil((new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm) - now) / 60000);
  if (mins <= 0) return { text: `Now${e.end ? ` · until ${fmtTime(e.end)}` : ''}`, soon: true };
  if (mins <= 60) return { text: `in ${mins} min · ${fmtTime(e.start)}`, soon: mins <= 15 };
  return plain;
}

function dayLabel(dateStr, short) {
  const today = ymd(new Date());
  if (dateStr === today) return 'Today';
  if (dateStr === ymd(addDays(new Date(), 1))) return short ? 'Tmrw' : 'Tomorrow';
  // A bare weekday only means something within the coming week; further out, show the date.
  const soon = dateStr < ymd(addDays(new Date(), 7));
  return parseYmd(dateStr).toLocaleDateString([], !short ? { weekday: 'short', month: 'short', day: 'numeric' } : soon ? { weekday: 'short' } : { month: 'short', day: 'numeric' });
}

// Digits have different widths in most fonts, so a ticking clock would nudge
// everything beside it every second. Each digit gets a fixed-width cell sized
// to the widest digit of the current theme's font.
function measureDigits() {
  for (const id of ['clock-time', 'clock-sec']) {
    const el = $(`#${id}`);
    const probe = h('span', { style: { position: 'absolute', visibility: 'hidden' } });
    el.append(probe);
    let widest = 0;
    for (let d = 0; d <= 9; d++) {
      probe.textContent = String(d);
      widest = Math.max(widest, probe.getBoundingClientRect().width);
    }
    probe.remove();
    el.style.setProperty('--digit', `${Math.ceil(widest * 10) / 10}px`);
    el.dataset.text = ''; // force a redraw with the new cell width
  }
}

function setDigits(el, text) {
  if (el.dataset.text === text) return;
  el.dataset.text = text;
  el.replaceChildren(...[...text].map((ch) => (/\d/.test(ch) ? h('span', { class: 'digit' }, ch) : ch)));
}

let digitsTheme = null;

// The second clock: another time zone's time under the main clock.
function renderSecondClock(now) {
  const c = state.settings.secondClock || {};
  const el = $('#home-clock2');
  let time = '';
  if (c.enabled) {
    try {
      time = now.toLocaleTimeString([], { ...timeOpts(), timeZone: c.zone });
    } catch {
      /* unknown time zone name: show nothing rather than the wrong time */
    }
  }
  const was = el.hidden;
  el.hidden = !time;
  if (was !== el.hidden && state.page === 'home') renderHomeLists(); // the clock card just changed height
  if (!time) return;
  $('#home-clock2-time').textContent = time;
  $('#home-clock2-label').textContent = c.label || '';
  el.classList.toggle('romance', !!c.romance);
  if (c.color) el.style.setProperty('--c2', c.color);
  else el.style.removeProperty('--c2');
}

function renderClock() {
  const now = new Date();
  const theme = document.documentElement.dataset.theme;
  if (digitsTheme !== theme) {
    measureDigits(); // fonts differ per theme; only measurable while the page is visible
    digitsTheme = theme;
  }
  setDigits($('#clock-time'), now.toLocaleTimeString([], timeOpts()).replace(/\s?[AP]M$/i, ''));
  setDigits($('#clock-sec'), state.settings.showSeconds ? pad(now.getSeconds()) : '');
  renderSecondClock(now);
  $('#clock-dow').textContent = now.toLocaleDateString([], { weekday: 'long' });
  $('#clock-date').textContent = now.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

const SEGMENTS = 14;
const meters = {}; // key -> { segs: [], val }

function buildHomeStats() {
  const root = $('#home-stats');
  for (const key of ['cpu', 'gpu', 'ram', 'vram']) {
    const segs = Array.from({ length: SEGMENTS }, () => h('i'));
    const val = h('span', { class: 'val' }, '--');
    const temp = h('span', { class: 'temp' });
    meters[key] = { segs, val, temp };
    root.append(h('div', { class: 'stat', title: key.toUpperCase() }, icon(ICONS[key]), h('div', { class: 'segs' }, segs), val, temp));
  }
  root.append(h('div', { class: 'stat net', id: 'home-net' }));
}

function setMeter(key, frac) {
  const m = meters[key];
  if (!m) return;
  if (frac == null) {
    m.val.textContent = '--';
    m.segs.forEach((s) => (s.className = ''));
    return;
  }
  const lit = Math.max(frac > 0.01 ? 1 : 0, Math.round(frac * SEGMENTS));
  m.segs.forEach((s, i) => {
    const pos = (i + 1) / SEGMENTS;
    s.className = i < lit ? `on${pos > 0.9 ? ' max' : pos > 0.75 ? ' hot' : ''}` : '';
  });
  m.val.textContent = `${Math.round(frac * 100)}%`;
}

function rate(bytes) {
  if (bytes == null) return '--';
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(bytes >= 10485760 ? 0 : 1)}M`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}K`;
  return `${Math.round(bytes)}B`;
}

// Temperature bands differ per part: a Ryzen CPU runs hotter by design than a GPU.
const TEMP_BANDS = { cpu: [70, 85], gpu: [70, 83] };

// Fills `el` with a temperature such as "54°C", colored cool / warm / hot.
// `reading` is a number or { value, approx }; approx values get a "~" prefix.
function showTemp(el, kind, reading) {
  const value = reading == null ? null : typeof reading === 'number' ? reading : reading.value;
  if (value == null || Number.isNaN(value)) {
    el.textContent = '';
    el.className = 'temp';
    return;
  }
  const [warm, hot] = TEMP_BANDS[kind];
  el.textContent = `${reading.approx ? '~' : ''}${Math.round(value)}°C`;
  el.className = `temp ${value >= hot ? 'hot' : value >= warm ? 'warm' : 'cool'}`;
}

function renderHomeStats() {
  if (!sys) return;
  showTemp(meters.cpu.temp, 'cpu', sys.cpuTemp);
  showTemp(meters.gpu.temp, 'gpu', sys.gpu ? sys.gpu.temp : null);
  setMeter('cpu', sys.cpu);
  setMeter('ram', sys.memUsed / sys.memTotal);
  setMeter('gpu', sys.gpu ? sys.gpu.load : null);
  setMeter('vram', sys.gpu ? sys.gpu.memUsed / sys.gpu.memTotal : null);
  $('#home-net').replaceChildren(
    h('span', {}, '↓ ', h('b', {}, rate(sys.net && sys.net.down))),
    h('span', {}, '↑ ', h('b', {}, rate(sys.net && sys.net.up)))
  );
}

// ---------- Claude mascot ----------
// A small pixel critter drawn here in SVG (our own sketch, not official art).
// CSS animates it according to what the session is doing.

function buildMascot() {
  const r = (x, y, w, h, cls) => svg('rect', { x, y, width: w, height: h, ...(cls ? { class: cls } : {}) });
  return svg('svg', { class: 'mascot', viewBox: '-1 -3 16 14', 'shape-rendering': 'crispEdges' },
    svg('g', { class: 'm-all' },
      svg('g', { class: 'm-legs-a' }, r(3, 9, 1, 2), r(8, 9, 1, 2)),
      svg('g', { class: 'm-legs-b' }, r(5, 9, 1, 2), r(10, 9, 1, 2)),
      r(0, 5, 2, 2, 'm-arm-l'),
      r(12, 5, 2, 2, 'm-arm-r'),
      r(2, 2, 10, 7, 'm-body'),
      svg('g', { class: 'm-eyes' }, r(4, 4, 1, 2), r(9, 4, 1, 2))),
    svg('g', { class: 'm-dots' }, r(4, -2, 1, 1), r(6.5, -2, 1, 1), r(9, -2, 1, 1)),
    svg('g', { class: 'm-alert' }, r(6.5, -3, 1, 2), r(6.5, -0.4, 1, 1)));
}

// Which animation fits the current tool: typing, reading, thinking or running.
function activityOf(detail) {
  if (/^Editing/i.test(detail)) return 'edit';
  if (/^(Reading|Searching|Web search|Loading)/i.test(detail)) return 'read';
  if (/^(Thinking|Updating the plan|Wrapping up|Asking)/i.test(detail)) return 'think';
  return 'run';
}

function setMascot(holder, session) {
  if (!holder.firstChild) holder.append(buildMascot());
  const stateName = session ? session.state || 'idle' : 'offline';
  const cls = `mascot s-${stateName}${stateName === 'working' ? ` a-${activityOf(session.detail || '')}` : ''}`;
  // Only touch the class when it changes, so running animations are not restarted.
  if (holder.firstChild.getAttribute('class') !== cls) holder.firstChild.setAttribute('class', cls);
}

// ---------- voice ----------

// ---------- screensaver ----------
// The main process reports every few seconds whether the PC has been idle
// long enough; this side decides when to actually draw.
let saverHold = 0; // do not start before this time (recent voice activity, or a preview running)
let saverPreview = 0;

function onSaver({ on, mode, preview }) {
  const now = Date.now();
  if (preview) {
    saverPreview = now + 20000;
    window.Saver.start(mode);
    setTimeout(() => {
      if (Date.now() >= saverPreview) window.Saver.stop();
    }, 20100);
    return;
  }
  if (now < saverPreview) return; // let a preview run its course
  if (!on) {
    if (window.Saver.active) window.Saver.stop();
  } else if (!window.Saver.active && now >= saverHold) {
    window.Saver.start(mode);
  }
}
window.previewSaver = (mode) => onSaver({ on: true, preview: true, mode });
document.addEventListener('pointerdown', () => {
  saverPreview = 0;
  saverHold = Date.now() + 25000;
  if (window.Saver.active) window.Saver.stop();
}, true);

const RESULT_MS = 9000; // how long a finished command stays on screen
let voiceTimer = null;
let lastFlash = 0;

// Two short synthesized chimes, so there are no sound files to ship:
// "wake" (two soft rising notes) when the wake word is heard, and
// "accept" (three quick ascending pips) when a command has been taken.
let audio = null;
function chime(name) {
  const v = state.settings.voice || {};
  if (v.sounds === false) return;
  audio = audio || new AudioContext();
  if (audio.state === 'suspended') audio.resume();
  const level = Math.min(1, Math.max(0, v.volume == null ? 0.5 : v.volume)) * 0.4;
  const notes = name === 'accept'
    ? [[1046.5, 0, 0.07], [1318.5, 0.08, 0.07], [1568, 0.16, 0.16]]
    : name === 'cancel'
      ? [[587.33, 0, 0.11], [392, 0.1, 0.22]] // two falling notes
      : [[659.25, 0, 0.12], [987.77, 0.1, 0.22]];
  const t0 = audio.currentTime + 0.02;
  for (const [freq, at, len] of notes) {
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0, t0 + at);
    gain.gain.linearRampToValueAtTime(level, t0 + at + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0008, t0 + at + len);
    osc.connect(gain).connect(audio.destination);
    osc.start(t0 + at);
    osc.stop(t0 + at + len + 0.03);
  }
}
window.chime = chime;

// A subtitle line has room for about 52 characters: keep the newest words.
const subtitle = (text) => (text.length > 52 ? `…${text.slice(-51)}` : text);

function renderVoice(v) {
  const ind = $('#rail-voice');
  const toast = $('#voice-toast');
  if (!v) return;
  const lit = v.armed || v.awake; // wake word heard, or push-to-talk pressed
  if (lit || v.status === 'thinking' || (v.result && Date.now() - v.result.at < RESULT_MS)) {
    // Voice activity brings the dashboard back from the screensaver for a while.
    saverHold = Date.now() + 25000;
    if (window.Saver.active) window.Saver.stop();
  }
  const mode = v.status === 'listening' ? (lit ? 'armed' : v.hearing ? 'hearing' : 'listening') : v.status;
  ind.className = mode;
  ind.title = v.status === 'error' ? `Voice: ${v.error}` : `Voice: ${mode}`;

  clearTimeout(voiceTimer);
  const fresh = v.result && Date.now() - v.result.at < RESULT_MS;

  // Screen glow: breathing while listening, calmer while working, one flash for the outcome.
  const glow = $('#voice-glow');
  if (v.status === 'thinking') glow.className = 'on thinking';
  else if (lit) glow.className = 'on';
  else if (fresh && v.result.at !== lastFlash) {
    lastFlash = v.result.at;
    glow.className = v.result.ok ? 'ok' : 'no';
  } else if (!fresh || glow.classList.contains('on')) glow.className = '';
  if (v.status === 'thinking') {
    toast.className = 'busy';
    $('#vt-main').textContent = 'Working on it…';
    $('#vt-sub').textContent = v.heard ? `“${v.heard}”` : '';
    toast.hidden = false;
  } else if (lit) {
    // Live subtitles: what it has understood so far, updated as you speak.
    toast.className = 'busy live';
    $('#vt-main').textContent = v.live ? subtitle(v.live) : 'Listening… go ahead';
    $('#vt-sub').textContent = v.live ? 'Listening…' : '';
    toast.hidden = false;
  } else if (v.live) {
    // "Always" subtitle mode: speech that is not a command, shown quietly.
    toast.className = 'no live';
    $('#vt-main').textContent = subtitle(v.live);
    $('#vt-sub').textContent = '';
    toast.hidden = false;
  } else if (fresh) {
    toast.className = v.result.ok ? 'ok' : 'no';
    $('#vt-main').textContent = v.result.text;
    $('#vt-sub').textContent = v.heard ? `“${v.heard}”` : '';
    toast.hidden = false;
    voiceTimer = setTimeout(() => (toast.hidden = true), RESULT_MS - (Date.now() - v.result.at));
  } else {
    toast.hidden = true;
  }
}
window.previewVoice = renderVoice;

// ---------- Steam downloads ----------

let steamState = { active: [], ready: [] };

function size(bytes) {
  if (bytes >= 2 ** 30) return `${(bytes / 2 ** 30).toFixed(1)} GB`;
  return `${Math.round(bytes / 2 ** 20)} MB`;
}

function eta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))}s left`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}m left`;
  return `${(seconds / 3600).toFixed(1)}h left`;
}

const ARROW = 'M12 4v11M7 11l5 5 5-5M5 20h14';
const CHECK = 'M5 13l4 4 10-11';

const READY_SHOWN_MS = 20 * 60000; // "ready to play" stays this long, then fades away
const dismissedReady = new Set(); // notices clicked away
let steamFade = null;
const readyKey = (r) => `${r.id}:${r.at}`;
const visibleReady = () => steamState.ready.filter((r) => !dismissedReady.has(readyKey(r)) && Date.now() - r.at < READY_SHOWN_MS);

function renderSteam() {
  const el = $('#home-steam');
  const { active } = steamState;
  const ready = visibleReady();
  const dl = active[0];
  if (dl) {
    const frac = dl.total ? dl.done / dl.total : 0;
    const more = active.length - 1;
    const info = dl.phase === 'Downloading'
      ? [dl.total ? `${Math.round(frac * 100)}%` : '', dl.rate ? `${(dl.rate / 2 ** 20).toFixed(1)} MB/s` : '', dl.rate && dl.total ? eta((dl.total - dl.done) / dl.rate) : '']
      : [`${dl.phase}…`];
    el.className = 'card steam';
    el.replaceChildren(
      icon(ARROW),
      h('span', { class: 'name ellipsis' }, dl.name),
      h('div', { class: 'bar' }, h('div', { style: { width: `${dl.phase === 'Downloading' ? frac * 100 : 100}%` } })),
      h('span', { class: 'info' }, info.filter(Boolean).join(' · ') + (more > 0 ? `  +${more}` : '')));
    if (dl.total) el.title = `${size(dl.done)} of ${size(dl.total)}`;
  } else if (ready.length) {
    el.className = 'card steam ready';
    el.replaceChildren(
      icon(CHECK),
      h('span', { class: 'name ellipsis' }, ready.map((r) => r.name).join(', ')),
      h('span', { class: 'info' }, ready.length > 1 ? 'ready to play' : 'is ready to play'));
  }
  const setHidden = (hidden) => {
    const was = el.hidden;
    el.hidden = hidden;
    if (was !== hidden && state.page === 'home') renderHomeLists(); // the cards above just changed height
  };
  if (dl || ready.length) {
    clearTimeout(steamFade);
    steamFade = null;
    el.title = dl ? el.title : 'Click to dismiss';
    setHidden(false);
  } else if (!el.hidden && el.classList.contains('ready')) {
    // A "ready" notice that timed out or was clicked away: fade, then make room.
    if (!steamFade) {
      el.classList.add('leaving');
      steamFade = setTimeout(() => {
        steamFade = null;
        el.classList.remove('leaving');
        setHidden(true);
      }, 950);
    }
  } else {
    setHidden(true);
  }
}
$('#home-steam').addEventListener('click', () => {
  const shown = visibleReady();
  if (steamState.active.length || !shown.length) return; // a download in progress is not dismissable
  for (const r of shown) dismissedReady.add(readyKey(r));
  renderSteam();
});

// ---------- now playing ----------

let mediaNow = null;
let mediaPreview = false; // true while a screenshot sample is held on the strip
let mediaList = []; // the players currently on the strip, left to right
const mediaSeenPlaying = new Set(); // player ids seen playing since the app started
const mediaPausedAt = new Map(); // player id -> when it was paused
const PLAY = 'M7 5l12 7-12 7z';
const PAUSE = 'M8 5v14M16 5v14';
const mmss = (s) => {
  const t = Math.max(0, Math.floor(s));
  const hours = Math.floor(t / 3600);
  return `${hours ? `${hours}:${pad(Math.floor((t % 3600) / 60))}` : Math.floor(t / 60)}:${pad(t % 60)}`;
};

const mediaKey = (s) => s.id || s.app;
// "Open on PC?" / "Open on phone?": which player is being asked about, and until when.
let mediaAsk = null; // { key, until, note } - note replaces the question once answered
const WHERE = { pc: platform.here, phone: 'phone' };
function setMedia(now) {
  for (const s of now ? [now, now.also].filter(Boolean) : []) {
    const key = mediaKey(s);
    if (s.playing) {
      mediaSeenPlaying.add(key);
      mediaPausedAt.delete(key);
    } else if (!mediaPausedAt.has(key)) {
      // Something that was already sitting paused when the app started is not worth showing.
      mediaPausedAt.set(key, mediaSeenPlaying.has(key) ? Date.now() : 0);
    }
  }
  mediaNow = now;
  renderMedia();
}
// Something left paused drops off the display after a minute.
const mediaShown = (s) => s.playing || mediaPreview || Date.now() - (mediaPausedAt.get(mediaKey(s)) || 0) < 60000;

// Called every second on the home page: players only report their position
// every few seconds, so the bar is advanced locally in between.
function renderMedia() {
  const row = $('#home-media');
  const m = mediaNow;
  // Two apps at once share the row, half each.
  const list = m && state.settings.showMedia !== false ? [m, m.also].filter((s) => s && mediaShown(s)) : [];
  mediaList = list;
  const show = list.length > 0;
  const was = row.hidden;
  row.hidden = !show;
  if (was !== row.hidden && state.page === 'home') renderHomeLists(); // the cards above just changed height
  if (!show) return;
  const dual = list.length > 1;
  row.classList.toggle('dual', dual);
  row.querySelectorAll('.media').forEach((el, i) => {
    const s = list[i];
    el.hidden = !s;
    if (!s) return;
    const pos = Math.min(s.duration || Infinity, s.position + (s.playing ? (Date.now() - s.updated) / 1000 : 0));
    el.className = `card steam media${s.playing ? '' : ' paused'}${s.handoff ? ' can-move' : ''}`;
    el.title = s.app;
    el.querySelector('path').setAttribute('d', s.playing ? PAUSE : PLAY); // the button shows what a click will do
    el.querySelector('.name').textContent = s.title;
    el.querySelector('.artist').textContent = s.artist;
    el.querySelector('.mbar > div').style.width = s.duration ? `${(pos / s.duration) * 100}%` : '0%';
    el.querySelector('.mbar').hidden = !s.duration;
    // Small print above the line: time played and time left, or the app when the player reports no length.
    // A player on another device says where it is.
    const times = s.duration ? `${mmss(pos)} · -${mmss(s.duration - pos)}` : s.app;
    el.querySelector('.mtime').textContent = s.device ? `on ${s.device} · ${times}` : times;
    const ask = mediaAsk && mediaAsk.key === mediaKey(s) && Date.now() < mediaAsk.until ? mediaAsk : null;
    const move = el.querySelector('.mmove');
    move.hidden = !ask;
    if (ask) {
      move.querySelector('.q').textContent = ask.note || `Open on ${WHERE[s.handoff] || 'phone'}?`;
      move.querySelectorAll('button').forEach((b) => (b.hidden = !!ask.note));
    }
  });
}
// The icon on each half is a play/pause button for that player.
$$('#home-media .mp').forEach((btn, i) => btn.addEventListener('click', (e) => {
  e.stopPropagation();
  const s = mediaList[i];
  if (!s) return;
  if (s.id) window.tiny.toggleMedia(s.id);
  // Show the change at once; the player's own report follows within a second.
  const pos = Math.min(s.duration || Infinity, s.position + (s.playing ? (Date.now() - s.updated) / 1000 : 0));
  Object.assign(s, { playing: !s.playing, position: pos, updated: Date.now() });
  setMedia(mediaNow);
}));

// Clicking the title of something Spotify is playing offers to move it: to this
// PC when it is on the phone, to the phone when it is here.
$$('#home-media .media').forEach((card, i) => {
  card.querySelector('.name').addEventListener('click', () => {
    const s = mediaList[i];
    if (!s || !s.handoff) return;
    mediaAsk = { key: mediaKey(s), until: Date.now() + 8000 };
    renderMedia();
  });
  card.querySelector('.no').addEventListener('click', () => {
    mediaAsk = null;
    renderMedia();
  });
  card.querySelector('.yes').addEventListener('click', async () => {
    const s = mediaList[i];
    if (!s || !s.handoff) return;
    mediaAsk = { key: mediaKey(s), until: Date.now() + 20000, note: 'Moving…' };
    renderMedia();
    const result = await window.tiny.handoffMedia(s.handoff);
    mediaAsk = { key: mediaKey(s), until: Date.now() + 3000, note: result.message };
    renderMedia();
  });
});

// Development aid for screenshots: a sample holds until previewMedia(null) hands back to the real players.
window.previewMedia = (sample) => {
  mediaPreview = !!sample;
  if (sample) setMedia(sample);
  else window.tiny.media().then(setMedia);
};

// Development aid for screenshots.
window.previewSteam = (sample) => {
  steamState = sample || { active: [], ready: [] };
  renderSteam();
};

const activeClaude = () => state.claude.find((s) => s.id === state.claudeSel) || state.claude[0] || null;

// The "Next up" and "To-do" cards. They give up height when the now-playing
// and Steam rows appear, so the lists are trimmed to the lines that fit.
function renderHomeLists() {
  const next = upcomingEvents().slice(0, 4);
  $('#home-next').replaceChildren(
    ...(next.length
      ? [
          h('div', { class: `next-first${nextWhen(next[0]).soon ? ' soon' : ''}` },
            h('div', { class: 'big ellipsis' }, next[0].title),
            h('div', { class: 'muted' }, nextWhen(next[0]).text)),
          ...next.slice(1).map((e) => h('div', { class: 'home-line' },
            h('span', { class: 'sw', style: { background: e.color || 'var(--info)' } }),
            h('span', { class: 'when' }, `${dayLabel(e.date, true)} ${fmtTime(e.start)}`),
            h('span', { class: 'ellipsis' }, e.title))),
        ]
      : [h('div', { class: 'muted' }, 'Nothing scheduled')])
  );

  const open = state.todos.filter((t) => !t.done);
  $('#home-todo-count').textContent = open.length ? `· ${open.length} open` : '';
  $('#home-todos').replaceChildren(
    ...(open.length
      ? open.slice(0, 6).map((t) => h('div', { class: 'home-line' }, h('span', { class: 'dot' }), h('span', { class: 'ellipsis' }, t.text)))
      : [h('div', { class: 'muted' }, 'All done')])
  );

  for (const list of [$('#home-next'), $('#home-todos')]) {
    const card = list.parentElement;
    while (list.children.length > 1 && card.scrollHeight > card.clientHeight + 1) list.lastElementChild.remove();
  }
}

function renderHome() {
  renderClock();
  renderHomeStats();
  renderSteam();
  renderMedia();
  renderHomeLists();

  const c = activeClaude();
  const others = state.claude.length - 1;
  setMascot($('#home-claude-mascot'), c);
  $('#home-claude-task').textContent = c ? c.task || 'Ready' : 'No active sessions';
  $('#home-claude-detail').textContent = c ? `${c.state === 'working' ? c.detail || '' : c.state}${others > 0 ? `  +${others}` : ''}` : '';
  renderMailBadges();
}

// ---------- mail ----------

// Unread counts on the nav rail and the home page; shown on every page.
function renderMailBadges() {
  const { accounts, unread } = state.mail;
  const problem = accounts.some((a) => a.error);
  const rail = $('#rail-mail');
  rail.hidden = !unread;
  rail.textContent = unread > 99 ? '99+' : String(unread);
  const chip = $('#home-mail');
  chip.hidden = !accounts.length;
  chip.className = `card tap mailchip${unread ? ' unread' : ''}${problem ? ' problem' : ''}`;
  $('#home-mail-count').textContent = problem && !unread ? '!' : String(unread);
}

function mailWhen(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  if (ymd(d) === ymd(now)) return d.toLocaleTimeString([], timeOpts());
  if (ymd(d) === ymd(addDays(now, -1))) return 'Yesterday';
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function renderMail() {
  const { accounts, messages, unread } = state.mail;
  renderMailBadges();
  $('#mail-count').textContent = accounts.length ? `${unread} unread` : '';
  const newest = accounts.map((a) => a.updated).filter(Boolean).sort().pop();
  $('#mail-updated').textContent = newest ? `checked ${ago(newest)}` : '';

  $('#mail-accounts').replaceChildren(
    ...(accounts.length > 1 || accounts.some((a) => a.error)
      ? accounts.map((a) => h('span', { class: a.error ? 'problem' : '' },
          h('i', { class: `acct c${a.index % 4}` }),
          a.error ? `${a.label}: ${a.error}` : `${a.label} ${a.unread}`))
      : [])
  );

  let body;
  if (!accounts.length) {
    body = [h('div', { class: 'mail-empty' }, 'No email accounts yet. Open ', h('b', {}, 'Settings'), ` on your main screen (${platform.trayIcon}${state.settings.hotkeys && state.settings.hotkeys.settings ? ` or ${platform.keys(state.settings.hotkeys.settings)}` : ''}) and add Zoho or Gmail under Email.`)];
  } else if (!messages.length) {
    body = [h('div', { class: 'mail-empty' }, accounts.every((a) => a.error) ? 'Could not check mail.' : accounts.some((a) => !a.updated) ? 'Checking mail…' : 'Inbox zero. Nothing unread.')];
  } else {
    body = messages.map((m) => h('div', { class: 'msg' },
      h('i', { class: `acct c${m.accountIndex % 4}` }),
      h('div', { class: 'body' },
        h('div', { class: 'top' }, h('span', { class: 'from ellipsis' }, m.from), h('span', { class: 'when' }, mailWhen(m.date))),
        h('div', { class: 'subject ellipsis' }, m.subject))));
  }
  $('#mail-list').replaceChildren(...body);
}

$('#mail-refresh').addEventListener('click', () => window.tiny.refreshMail());

async function loadMail() {
  if (state.mailPreview) return;
  state.mail = await window.tiny.mail();
}

// Development aid for screenshots: show sample mail without a real account.
window.previewMail = (sample) => {
  state.mailPreview = !!sample;
  if (sample) {
    state.mail = sample;
    renderMailBadges();
  } else {
    loadMail().then(() => {
      renderMailBadges();
      render();
    });
  }
};

// ---------- todo ----------

const saveTodos = () => window.tiny.save('todos', state.todos);

function todoRow(item, parent) {
  const kids = item.children || [];
  const open = state.expanded.has(item.id);
  const toggleDone = () => {
    item.done = !item.done;
    if (parent && parent.children.every((c) => c.done)) parent.done = true;
    saveTodos();
    render();
  };
  const remove = (e) => {
    e.stopPropagation();
    const list = parent ? parent.children : state.todos;
    list.splice(list.indexOf(item), 1);
    if (state.addTarget === item.id) state.addTarget = null;
    saveTodos();
    render();
  };
  return h('div', { class: `todo${item.done ? ' done' : ''}${parent ? ' child' : ''}` },
    !parent && h('span', {
      class: 'chev',
      onclick: () => {
        open ? state.expanded.delete(item.id) : state.expanded.add(item.id);
        render();
      },
    }, kids.length ? (open ? '▾' : '▸') : ''),
    h('span', { class: 'box', onclick: toggleDone }, item.done ? '✓' : ''),
    h('span', { class: 'text ellipsis', onclick: toggleDone }, item.text),
    kids.length ? h('span', { class: 'count' }, `${kids.filter((c) => c.done).length}/${kids.length}`) : null,
    !parent && h('button', {
      class: 'act', title: 'Add subtask',
      onclick: () => {
        state.addTarget = state.addTarget === item.id ? null : item.id;
        state.expanded.add(item.id);
        render();
        $('#todo-input').focus();
      },
    }, '+'),
    h('button', { class: 'act', title: 'Delete', onclick: remove }, '×')
  );
}

function renderTodos() {
  const rows = [];
  for (const t of state.todos) {
    rows.push(todoRow(t, null));
    if (state.expanded.has(t.id)) for (const c of t.children || []) rows.push(todoRow(c, t));
  }
  $('#todo-list').replaceChildren(...(rows.length ? rows : [h('div', { class: 'empty' }, 'Nothing to do. Add a task below.')]));

  const open = state.todos.filter((t) => !t.done).length;
  $('#todo-count').textContent = `${open} open`;

  const target = state.todos.find((t) => t.id === state.addTarget);
  const chip = $('#todo-target');
  chip.hidden = !target;
  chip.textContent = target ? `↳ ${target.text}` : '';
  $('#todo-input').placeholder = target ? 'Add a subtask...' : 'Add a task...';
}

$('#todo-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#todo-input');
  const text = input.value.trim();
  if (!text) return;
  const target = state.todos.find((t) => t.id === state.addTarget);
  if (target) {
    (target.children ||= []).push({ id: uid(), text, done: false });
    target.done = false;
  } else {
    state.todos.push({ id: uid(), text, done: false, children: [] });
  }
  input.value = '';
  saveTodos();
  render();
});

$('#todo-target').addEventListener('click', () => {
  state.addTarget = null;
  render();
});

$('#todo-clear').addEventListener('click', () => {
  state.todos = state.todos.filter((t) => !t.done);
  for (const t of state.todos) if (t.children) t.children = t.children.filter((c) => !c.done);
  saveTodos();
  render();
});

// ---------- schedule ----------

function eventsOn(dateStr) {
  return state.events.filter((e) => e.date === dateStr).sort((a, b) => (a.start || '').localeCompare(b.start || ''));
}

function startOfWeek(d) {
  const diff = (d.getDay() - (state.settings.weekStartsOn || 0) + 7) % 7;
  return addDays(d, -diff);
}

function dayCell(d, { showName, otherMonth }) {
  const key = ymd(d);
  const evs = eventsOn(key);
  const cls = ['day'];
  if (key === ymd(new Date())) cls.push('today');
  if (key === state.selected) cls.push('selected');
  if (otherMonth) cls.push('other');
  return h('div', {
    class: cls.join(' '),
    onclick: () => {
      state.selected = key;
      render();
    },
  },
    showName && h('span', { class: 'name' }, d.toLocaleDateString([], { weekday: 'short' })),
    h('span', { class: 'num' }, d.getDate()),
    h('span', { class: 'dots' }, evs.slice(0, 3).map((e) => h('i', { style: { background: e.color || 'var(--info)' } })))
  );
}

// Week view has room under the selected day: list what comes after it.
// Clicking a line jumps to that day.
function comingUp(shownAbove) {
  if (state.schedMode !== 'week') return [];
  const from = state.selected > ymd(new Date()) ? state.selected : ymd(new Date());
  const later = state.events
    .filter((e) => e.date > from)
    .sort((a, b) => (a.date + (a.start || '')).localeCompare(b.date + (b.start || '')))
    .slice(0, Math.max(2, 5 - shownAbove));
  if (!later.length) return [];
  return [
    h('div', { class: 'label coming' }, 'Coming up'),
    ...later.map((e) => h('div', {
      class: 'event later',
      onclick: () => {
        state.selected = e.date;
        render();
      },
    },
      h('span', { class: 'stripe', style: { background: e.color || 'var(--info)' } }),
      h('span', { class: 'when' }, `${dayLabel(e.date, true)}${e.start ? ` ${fmtTime(e.start)}` : ''}`),
      h('span', { class: 'title ellipsis' }, e.title))),
  ];
}

function renderSchedule() {
  const sel = parseYmd(state.selected);
  const grid = $('#sched-grid');
  const cells = [];
  grid.className = state.schedMode;

  if (state.schedMode === 'week') {
    const start = startOfWeek(sel);
    const end = addDays(start, 6);
    const f = (d) => d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    $('#sched-title').textContent = `${f(start)} – ${f(end)}`;
    for (let i = 0; i < 7; i++) cells.push(dayCell(addDays(start, i), { showName: true }));
  } else {
    $('#sched-title').textContent = sel.toLocaleDateString([], { month: 'long', year: 'numeric' });
    const first = new Date(sel.getFullYear(), sel.getMonth(), 1);
    const start = startOfWeek(first);
    const last = new Date(sel.getFullYear(), sel.getMonth() + 1, 0);
    const weeks = Math.ceil((Math.round((last - start) / 864e5) + 1) / 7);
    for (let i = 0; i < 7; i++) {
      cells.push(h('div', { class: 'dow' }, addDays(start, i).toLocaleDateString([], { weekday: 'narrow' })));
    }
    for (let i = 0; i < weeks * 7; i++) {
      const d = addDays(start, i);
      cells.push(dayCell(d, { otherMonth: d.getMonth() !== sel.getMonth() }));
    }
  }
  grid.replaceChildren(...cells);

  $$('.seg button').forEach((b) => b.classList.toggle('active', b.dataset.mode === state.schedMode));

  const evs = eventsOn(state.selected);
  $('#sched-agenda').replaceChildren(
    ...(evs.length
      ? evs.map((e) => h('div', { class: 'event' },
          h('span', { class: 'stripe', style: { background: e.color || 'var(--info)' } }),
          h('span', { class: 'when' }, e.start ? `${fmtTime(e.start)}${e.end ? ` – ${fmtTime(e.end)}` : ''}` : 'All day'),
          h('span', { class: 'title ellipsis' }, e.title),
          // Repeating, multi-day and read-only events can only be changed in the online calendar.
          e.locked && e.repeats && h('span', { class: 'repeat', title: 'Repeats' }, '↻'),
          !e.locked && h('button', {
            class: 'act', title: 'Delete event',
            onclick: () => {
              state.events = state.events.filter((x) => x.id !== e.id);
              window.tiny.save('events', state.events);
              render();
            },
          }, '×')))
      : [h('div', { class: 'empty' }, `${dayLabel(state.selected)}: nothing scheduled`)]),
    ...comingUp(evs.length)
  );
}

function shiftSchedule(dir) {
  const sel = parseYmd(state.selected);
  if (state.schedMode === 'week') {
    state.selected = ymd(addDays(sel, 7 * dir));
  } else {
    const target = new Date(sel.getFullYear(), sel.getMonth() + dir, 1);
    const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
    target.setDate(Math.min(sel.getDate(), lastDay));
    state.selected = ymd(target);
  }
  render();
}

$('#sched-prev').addEventListener('click', () => shiftSchedule(-1));
$('#sched-next').addEventListener('click', () => shiftSchedule(1));
$('#sched-today').addEventListener('click', () => {
  state.selected = ymd(new Date());
  render();
});
$$('.seg button').forEach((b) => b.addEventListener('click', () => {
  state.schedMode = b.dataset.mode;
  render();
}));

// ---------- claude ----------

function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function renderClaude() {
  const c = activeClaude();
  const badge = $('#claude-state');
  badge.className = `badge ${c ? c.state : ''}`;
  badge.textContent = c ? c.state : 'offline';
  $('#claude-project').textContent = c ? c.project || '' : '';
  $('#claude-updated').textContent = c ? ago(c.updated) : '';

  $('#claude-sessions').replaceChildren(
    ...(state.claude.length > 1
      ? state.claude.slice(0, 4).map((s) => h('span', {
          class: `chip${c && s.id === c.id ? ' active' : ''}`,
          onclick: () => {
            state.claudeSel = s.id;
            render();
          },
        }, h('span', { class: `dot ${s.state}` }), s.project || 'session'))
      : [])
  );

  setMascot($('#claude-mascot'), c);
  if (!c) {
    $('#claude-task').textContent = 'No active Claude sessions';
    $('#claude-detail').textContent = 'Status appears here when a Claude Code session starts working.';
    $('#claude-bar').style.width = '0%';
    $('#claude-steps').replaceChildren();
    return;
  }

  const steps = c.steps || [];
  $('#claude-task').textContent = c.task || 'Ready';
  $('#claude-detail').textContent = c.detail || '';
  const done = steps.filter((s) => s.status === 'completed').length;
  $('#claude-bar').style.width = steps.length ? `${(done / steps.length) * 100}%` : c.state === 'done' ? '100%' : '0%';
  const mark = { completed: '✓', in_progress: '▸', pending: '·' };
  const rows = steps.map((s) => h('div', { class: `step ${s.status}` },
    h('span', { class: 'mark' }, mark[s.status] || '·'),
    h('span', { class: 'ellipsis' }, s.content)));
  $('#claude-steps').replaceChildren(...rows);
  const current = rows[steps.findIndex((s) => s.status === 'in_progress')];
  if (current) current.scrollIntoView({ block: 'center' });
}

// ---------- system ----------

let sys = null;
const HISTORY = 60;
const history = { cpu: [], gpu: [], ram: [], vram: [] };
const tiles = {};

function buildSystem() {
  const defs = [
    ['cpu', 'CPU'],
    ['gpu', 'GPU'],
    ['ram', 'Memory'],
    ['vram', 'VRAM'],
  ];
  for (const [key, label] of defs) {
    const value = h('div', { class: 'value' }, '--');
    const sub = h('span', { class: 'sub' });
    const area = svg('polygon', { class: 'area' });
    const line = svg('polyline', { class: 'line' });
    const spark = svg('svg', { class: 'spark', viewBox: '0 0 100 40', preserveAspectRatio: 'none' }, area, line);
    const temp = h('span', { class: 'temp' });
    tiles[key] = { value, sub, area, line, temp };
    $('#sys-tiles').append(
      h('div', { class: 'card tile' },
        h('div', { class: 'head' }, icon(ICONS[key]), h('span', { class: 'label' }, label), sub),
        h('div', { class: 'vrow' }, value, temp),
        spark)
    );
  }
}

function setTile(key, text, unit, sub) {
  const t = tiles[key];
  t.value.replaceChildren(text, h('small', {}, unit));
  t.sub.textContent = sub || '';
  const data = history[key];
  const pts = data.map((v, i) => `${((i + HISTORY - data.length) / (HISTORY - 1)) * 100},${(38 - v * 36).toFixed(1)}`);
  t.line.setAttribute('points', pts.join(' '));
  t.area.setAttribute('points', pts.length ? `${pts[0].split(',')[0]},40 ${pts.join(' ')} 100,40` : '');
}

function renderSystem() {
  if (!sys) return;
  const gb = (b) => (b / 2 ** 30).toFixed(1);
  const pct = (f) => String(Math.round(f * 100));
  $('#sys-host').textContent = sys.host;
  setTile('cpu', pct(sys.cpu), '%', `${sys.cores} threads`);
  showTemp(tiles.cpu.temp, 'cpu', sys.cpuTemp);
  showTemp(tiles.gpu.temp, 'gpu', sys.gpu ? sys.gpu.temp : null);
  setTile('ram', gb(sys.memUsed), `/ ${gb(sys.memTotal)} GB`, `${pct(sys.memUsed / sys.memTotal)}%`);
  if (sys.gpu) {
    setTile('gpu', pct(sys.gpu.load), '%', sys.gpu.name.replace(/^NVIDIA GeForce /, ''));
    setTile('vram', (sys.gpu.memUsed / 1024).toFixed(1), `/ ${(sys.gpu.memTotal / 1024).toFixed(0)} GB`, `${pct(sys.gpu.memUsed / sys.gpu.memTotal)}%`);
  } else {
    setTile('gpu', '--', '', 'not detected');
    setTile('vram', '--', '', '');
  }

  const d = Math.floor(sys.uptime / 86400);
  const hh = Math.floor((sys.uptime % 86400) / 3600);
  const mm = Math.floor((sys.uptime % 3600) / 60);
  const fact = (v, k) => h('div', { class: 'fact' }, h('div', { class: 'v' }, v), h('div', { class: 'k' }, k));
  $('#sys-facts').replaceChildren(
    fact(sys.gpu && !Number.isNaN(sys.gpu.fan) ? `${Math.round(sys.gpu.fan)}%` : '--', 'GPU fan'),
    fact(sys.gpu && !Number.isNaN(sys.gpu.power) ? `${Math.round(sys.gpu.power)} W` : '--', 'GPU power'),
    fact(`↓${rate(sys.net && sys.net.down)} ↑${rate(sys.net && sys.net.up)}`, 'Network /s'),
    fact(`${d ? `${d}d ` : ''}${hh}h ${mm}m`, 'Uptime')
  );
}

function onSys(sample) {
  sys = sample;
  const push = (key, v) => {
    history[key].push(Math.min(1, Math.max(0, v)));
    if (history[key].length > HISTORY) history[key].shift();
  };
  push('cpu', sample.cpu);
  push('ram', sample.memUsed / sample.memTotal);
  if (sample.gpu) {
    push('gpu', sample.gpu.load);
    push('vram', sample.gpu.memUsed / sample.gpu.memTotal);
  }
  if (state.page === 'system') renderSystem();
  if (state.page === 'home') renderHomeStats();
}

// ---------- boot ----------

const renderers = { home: renderHome, todo: renderTodos, schedule: renderSchedule, claude: renderClaude, system: renderSystem, mail: renderMail };
function render() {
  renderers[state.page]();
}

async function load(name) {
  const value = await window.tiny.load(name);
  if (value == null) return;
  if (name === 'todos') state.todos = value;
  if (name === 'events') state.events = value;
}

async function loadClaude() {
  state.claude = await window.tiny.claude();
  if (state.claudeSel && !state.claude.some((s) => s.id === state.claudeSel)) state.claudeSel = null;
}

(async () => {
  buildHomeStats();
  buildSystem();

  await Promise.all([load('todos'), load('events'), loadClaude(), loadMail()]);
  applySettings(await window.tiny.getSettings());
  renderMailBadges();
  renderVoice(await window.tiny.voice());
  window.tiny.onVoice(renderVoice);
  window.tiny.onVoiceSound(chime);
  window.tiny.onSaver(onSaver);
  window.tiny.onSchedSelect((date) => {
    state.selected = date;
    if (state.page === 'schedule') render();
  });
  mediaNow = await window.tiny.media();
  window.tiny.onMedia((now) => !mediaPreview && setMedia(now));
  // A small warning on the Schedule page while the online calendar cannot be reached.
  const calendarStatus = async () => {
    const c = await window.tiny.calendar();
    const bad = !!(c && c.connected && c.error);
    $('#sched-sync').hidden = !bad;
    $('#sched-sync').title = bad ? c.error : '';
  };
  window.tiny.onCalendar(calendarStatus);
  calendarStatus();
  steamState = await window.tiny.steam();
  window.tiny.onSteam((s) => {
    steamState = s;
    if (state.page === 'home') renderSteam();
  });
  window.tiny.onMail(async () => {
    await loadMail();
    renderMailBadges();
    if (state.page === 'mail') render();
  });

  window.tiny.onChanged(async (name) => {
    await load(name);
    render();
  });
  window.tiny.onClaude(async () => {
    await loadClaude();
    if (state.page === 'home' || state.page === 'claude') render();
  });
  window.tiny.onSettings(applySettings);
  window.tiny.onNav((page) => {
    lastInteraction = Date.now();
    go(page);
  });
  window.tiny.onSys(onSys);

  state.booted = true;
  go(PAGES.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'home');

  let lastMinute = -1;
  setInterval(() => {
    const now = new Date();
    if (state.page === 'home') {
      renderClock();
      renderMedia();
    }
    // A "ready to play" notice that has had its 20 minutes fades out.
    if (state.page === 'home' && !$('#home-steam').hidden && !steamState.active.length && !visibleReady().length) renderSteam();
    if (now.getMinutes() !== lastMinute) {
      lastMinute = now.getMinutes();
      if (state.page !== 'todo') render(); // keep "next up" and "ago" labels fresh
    }
    if (state.page === 'claude') $('#claude-updated').textContent = activeClaude() ? ago(activeClaude().updated) : '';

    // Auto-rotate pages, pausing while someone is interacting or typing.
    const every = state.settings.autoRotate;
    if (every > 0 && document.activeElement.tagName !== 'INPUT' && Date.now() - lastInteraction >= every * 1000) {
      lastInteraction = Date.now();
      go('next');
    }
  }, 1000);
})();
