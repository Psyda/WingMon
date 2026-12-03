// Stream Deck button faces. Runs in a window that is never shown: it follows the
// same live data as the dashboard, draws each button on a canvas in the current
// theme's colors, and passes the pictures that changed to the main process,
// which relays them to the Stream Deck.
//
// Everything is drawn on a 144 x 144 grid (a Stream Deck key at double density).

const S = 144;
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Line icons on a 24 x 24 grid (the page icons are the dashboard's own).
const ICONS = {
  home: 'M4 11l8-7 8 7v8a1 1 0 0 1-1 1h-4v-6h-6v6H5a1 1 0 0 1-1-1z',
  todo: 'M4 6l2 2 3-4M4 13l2 2 3-4M4 20l2 2 3-4M13 6h8M13 13h8M13 20h8',
  schedule: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
  claude: 'M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4',
  system: 'M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4',
  mail: 'M3 6h18v12H3zM3 7l9 7 9-7',
  left: 'M15 5l-7 7 7 7',
  right: 'M9 5l7 7-7 7',
  mic: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3M8 21h8',
  micOff: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3M8 21h8M3 3l18 18',
  plus: 'M12 5v14M5 12h14',
  sun: 'M12 8a4 4 0 1 0 0 8a4 4 0 0 0 0-8zM12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8',
  sunSmall: 'M12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6zM12 4.5V6M12 18v1.5M4.5 12H6M18 12h1.5M6.7 6.7l1 1M16.3 16.3l1 1M6.7 17.3l1-1M16.3 7.7l1-1',
  moon: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z',
  stars: 'M10 4l1.6 4.4L16 10l-4.4 1.6L10 16l-1.6-4.4L4 10l4.4-1.6zM18 14l.9 2.1L21 17l-2.1.9L18 20l-.9-2.1L15 17l2.1-.9z',
  check: 'M5 12.5l4.5 4.5L19 7',
  box: 'M5 5h14v14H5z',
  gear: 'M12 8.5a3.5 3.5 0 1 0 0 7a3.5 3.5 0 0 0 0-7zM12 2.5l1.3 2.6 2.8-.9.4 2.9 2.9.4-.9 2.8 2.6 1.3-2.6 1.3.9 2.8-2.9.4-.4 2.9-2.8-.9L12 21.5l-1.3-2.6-2.8.9-.4-2.9-2.9-.4.9-2.8L2.9 12l2.6-1.3-.9-2.8 2.9-.4.4-2.9 2.8.9z',
};
// Solid shapes (filled, not stroked).
const SOLID = {
  play: 'M7 4l13 8-13 8z',
  pause: 'M6 4h4.5v16H6zM13.5 4H18v16h-4.5z',
  prev: 'M5 5h3v14H5zM20 5v14l-10-7z',
  next: 'M16 5h3v14h-3zM4 5v14l10-7z',
};
// The icon that stands for each button where no live picture is available
// (the Stream Deck software's own list, and the key while WingMon is not running).
const BUTTON_ICON = {
  home: 'home', todo: 'todo', schedule: 'schedule', claude: 'claude', system: 'system', mail: 'mail',
  'prev-page': 'left', 'next-page': 'right', 'media-prev': 'prev', 'media-toggle': 'play', 'media-next': 'next',
  voice: 'mic', quick: 'plus', theme: 'sun', dimmer: 'sunSmall', brighter: 'sun', blank: 'moon', saver: 'stars',
  'next-todo': 'check', 'next-event': 'schedule', settings: 'gear',
};
const BUTTON_LABEL = {
  home: 'Home', todo: 'To-do', schedule: 'Schedule', claude: 'Claude', system: 'System', mail: 'Mail',
  'prev-page': 'Previous', 'next-page': 'Next', 'media-prev': 'Back', 'media-toggle': 'Play', 'media-next': 'Skip',
  voice: 'Voice', quick: 'Add', theme: 'Theme', dimmer: 'Dimmer', brighter: 'Brighter', blank: 'Blank', saver: 'Saver',
  'next-todo': 'Next to-do', 'next-event': 'Next event', settings: 'Settings',
};
const IDS = Object.keys(BUTTON_ICON);

// ---------- live data ----------

const live = {
  settings: {},
  blank: false,
  themes: [],
  page: 'home',
  saver: false,
  todos: [],
  events: [],
  claude: [],
  mail: null,
  media: null,
  voice: null,
  sys: null,
  flash: {}, // id -> { icon, until }
};

// ---------- drawing helpers ----------

let theme = {};
function readTheme(name) {
  document.documentElement.dataset.theme = name;
  const css = getComputedStyle(document.documentElement);
  const v = (key) => css.getPropertyValue(key).trim();
  return {
    bg: v('--bg'), card: v('--card'), line: v('--line'), text: v('--text'), muted: v('--muted'), accent: v('--accent'),
    onAccent: v('--on-accent'), ok: v('--ok'), warn: v('--warn'), err: v('--err'), info: v('--info'),
    font: v('--font') || 'Segoe UI, sans-serif', clockFont: v('--clock-font') || v('--font') || 'Segoe UI, sans-serif',
    clockWeight: v('--clock-weight') || '600',
  };
}

function rounded(c, x, y, w, h, r) {
  c.beginPath();
  c.roundRect(x, y, w, h, r);
}

// The button's background. `ring` draws a colored frame (the page being shown,
// something that wants attention); `fill` floods the whole key with a color.
function tile(c, { ring, fill, dim } = {}) {
  c.fillStyle = theme.bg;
  c.fillRect(0, 0, S, S);
  rounded(c, 3, 3, S - 6, S - 6, 22);
  c.fillStyle = fill || theme.card;
  c.fill();
  if (ring && !fill) {
    c.save();
    c.globalAlpha = 0.16;
    c.fillStyle = ring;
    c.fill();
    c.restore();
    rounded(c, 6, 6, S - 12, S - 12, 19);
    c.lineWidth = 6;
    c.strokeStyle = ring;
    c.stroke();
  } else if (!fill) {
    c.lineWidth = 2;
    c.strokeStyle = theme.line;
    c.stroke();
  }
  if (dim) {
    c.fillStyle = 'rgba(0,0,0,.45)';
    c.fillRect(0, 0, S, S);
  }
}

// An icon with its center at (cx, cy), `size` pixels across.
function icon(c, name, cx, cy, size, color, width = 2) {
  const solid = SOLID[name];
  const k = size / 24;
  c.save();
  c.translate(cx - size / 2, cy - size / 2);
  c.scale(k, k);
  const p = new Path2D(solid || ICONS[name] || ICONS.box);
  if (solid) {
    c.fillStyle = color;
    c.fill(p);
  } else {
    c.lineWidth = width;
    c.lineCap = 'round';
    c.lineJoin = 'round';
    c.strokeStyle = color;
    c.stroke(p);
  }
  c.restore();
}

function font(c, size, weight = 500, family = theme.font) {
  c.font = `${weight} ${size}px ${family}`;
}

// One line of text, shrunk (down to `min`) and then cut with "…" to fit `width`.
function line(c, str, x, y, { size = 22, min = 16, weight = 500, color = theme.text, align = 'center', width = S - 24, family } = {}) {
  let text = String(str == null ? '' : str);
  let s = size;
  font(c, s, weight, family);
  while (s > min && c.measureText(text).width > width) {
    s -= 1;
    font(c, s, weight, family);
  }
  if (c.measureText(text).width > width) {
    while (text.length > 1 && c.measureText(`${text}…`).width > width) text = text.slice(0, -1);
    text = `${text.trimEnd()}…`;
  }
  c.fillStyle = color;
  c.textAlign = align;
  c.textBaseline = 'alphabetic';
  c.fillText(text, x, y);
}

// Word-wrapped text, at most `max` lines, the last one cut with "…".
function wrapped(c, str, x, y, { size = 22, weight = 500, color = theme.text, width = S - 28, max = 3, gap = 26, align = 'left' } = {}) {
  font(c, size, weight);
  const words = String(str || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  for (const word of words) {
    const trial = current ? `${current} ${word}` : word;
    if (c.measureText(trial).width <= width || !current) current = trial;
    else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  const shown = lines.slice(0, max);
  if (lines.length > max) shown[max - 1] = `${shown[max - 1]} …`;
  shown.forEach((text, i) => line(c, text, x, y + i * gap, { size, min: size, weight, color, align, width }));
  return shown.length;
}

function bar(c, x, y, w, h, fraction, color) {
  rounded(c, x, y, w, h, h / 2);
  c.fillStyle = theme.line;
  c.fill();
  const f = Math.min(1, Math.max(0, fraction || 0));
  if (f <= 0) return;
  rounded(c, x, y, Math.max(h, w * f), h, h / 2);
  c.fillStyle = color;
  c.fill();
}

// The usual face: a big icon with a word under it.
function simple(c, name, label, { color = theme.accent, labelColor = theme.muted, ring, fill, size = 62 } = {}) {
  tile(c, { ring, fill });
  icon(c, name, S / 2, 54, size, color);
  line(c, label, S / 2, 124, { size: 24, min: 18, color: labelColor });
}

// ---------- what the data says ----------

function fmtTime(hm) {
  if (!hm) return '';
  const [h, m] = hm.split(':').map(Number);
  if (live.settings.clock24h) return `${pad(h)}:${pad(m)}`;
  return `${h % 12 || 12}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`;
}

function openTodos() {
  return (live.todos || []).filter((t) => !t.done);
}

// The first event that has not ended yet (the same rule as the home page).
function nextEvent(now = new Date()) {
  const today = ymd(now);
  const hm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  return (live.events || [])
    .filter((e) => e.date > today || (e.date === today && (e.end || e.start || '24:00') > hm))
    .sort((a, b) => (a.date + (a.start || '')).localeCompare(b.date + (b.start || '')))[0];
}

function eventWhen(e, now = new Date()) {
  const today = ymd(now);
  if (e.date === today) {
    if (!e.start) return 'Today';
    const [h, m] = e.start.split(':').map(Number);
    const mins = Math.ceil((new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m) - now) / 60000);
    if (mins <= 0) return 'Now';
    if (mins <= 60) return `in ${mins} min`;
    return fmtTime(e.start);
  }
  const d = new Date(`${e.date}T00:00`);
  const days = Math.round((d - new Date(`${today}T00:00`)) / 86400000);
  const day = days === 1 ? 'Tomorrow' : days < 7 ? WEEKDAYS[d.getDay()] : `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  return e.start && days !== 1 ? `${day} ${fmtTime(e.start).replace(' ', '')}` : day;
}

// The Claude session most worth a glance: one waiting on you, else one working, else the latest.
function claudeNow() {
  const list = live.claude || [];
  return list.find((s) => s.state === 'waiting') || list.find((s) => s.state === 'working') || list[0] || null;
}

function mediaPosition(m) {
  if (!m || !m.duration) return 0;
  const moved = m.playing ? (Date.now() - (m.updated || Date.now())) / 1000 : 0;
  return Math.min(1, Math.max(0, (m.position + moved) / m.duration));
}

// ---------- the faces ----------

const FACES = {
  home(c) {
    const now = new Date();
    const on = live.page === 'home';
    tile(c, { ring: on && theme.accent });
    line(c, `${WEEKDAYS[now.getDay()]} ${now.getDate()} ${MONTHS[now.getMonth()]}`, S / 2, 36, { size: 20, color: theme.muted });
    const h = now.getHours();
    const time = live.settings.clock24h ? `${pad(h)}:${pad(now.getMinutes())}` : `${h % 12 || 12}:${pad(now.getMinutes())}`;
    line(c, time, S / 2, 92, { size: 54, min: 40, weight: theme.clockWeight, family: theme.clockFont, width: S - 20 });
    if (!live.settings.clock24h) line(c, h < 12 ? 'AM' : 'PM', S / 2, 124, { size: 20, weight: 600, color: theme.accent });
    else icon(c, 'home', S / 2, 116, 22, theme.accent);
  },

  todo(c) {
    const open = openTodos().length;
    tile(c, { ring: live.page === 'todo' && theme.accent });
    icon(c, open ? 'todo' : 'check', 38, 40, 40, theme.accent);
    line(c, open ? String(open) : '', 96, 56, { size: 50, weight: 700, width: 70 });
    if (!open) icon(c, 'check', 96, 40, 44, theme.ok, 2.5);
    line(c, open ? 'to do' : 'all done', S / 2, 122, { size: 22, color: theme.muted });
  },

  schedule(c) {
    const now = new Date();
    const next = nextEvent(now);
    tile(c, { ring: live.page === 'schedule' && theme.accent });
    // A little calendar sheet with today's date.
    rounded(c, 30, 14, 84, 84, 12);
    c.save();
    c.clip();
    c.fillStyle = theme.bg;
    c.fillRect(30, 14, 84, 84);
    c.fillStyle = theme.accent;
    c.fillRect(30, 14, 84, 26);
    c.restore();
    line(c, WEEKDAYS[now.getDay()].toUpperCase(), 72, 34, { size: 18, weight: 700, color: theme.onAccent });
    line(c, String(now.getDate()), 72, 88, { size: 46, weight: 700 });
    const soon = next && next.date === ymd(now);
    line(c, next ? eventWhen(next, now) : 'nothing on', S / 2, 126, { size: 20, color: soon ? theme.accent : theme.muted, weight: soon ? 600 : 500 });
  },

  claude(c) {
    const s = claudeNow();
    const count = (live.claude || []).length;
    const state = s ? s.state : 'idle';
    const color = state === 'waiting' ? theme.warn : state === 'working' ? theme.accent : state === 'done' ? theme.ok : theme.muted;
    const ring = live.page === 'claude' ? theme.accent : state === 'waiting' ? theme.warn : null;
    tile(c, { ring });
    icon(c, 'claude', S / 2, 52, 60, color, 2.4);
    line(c, state === 'waiting' ? 'needs you' : state === 'working' ? 'working' : state === 'done' ? 'done' : 'idle', S / 2, 112, { size: 22, color: state === 'idle' ? theme.muted : theme.text });
    if (count > 1) line(c, `${count} sessions`, S / 2, 134, { size: 17, color: theme.muted });
  },

  system(c) {
    const s = live.sys;
    tile(c, { ring: live.page === 'system' && theme.accent });
    // Two columns: load as the big number, temperature under it, a bar at the foot.
    const column = (label, value, temp, x) => {
      const hot = value >= 0.85;
      line(c, label, x, 34, { size: 19, color: theme.muted, width: 58 });
      line(c, s ? `${Math.round(value * 100)}%` : '–', x, 72, { size: 30, min: 22, weight: 700, width: 60 });
      if (temp != null) line(c, `${Math.round(temp)}°`, x, 98, { size: 19, color: temp >= 85 ? theme.warn : theme.muted, width: 58 });
      bar(c, x - 26, 112, 52, 9, value, hot ? theme.warn : theme.accent);
    };
    const gpu = s && s.gpu;
    column('CPU', s ? s.cpu : 0, s && s.cpuTemp ? s.cpuTemp.value : null, 40);
    if (gpu) column('GPU', gpu.load, gpu.temp, 104);
    else column('RAM', s && s.memTotal ? s.memUsed / s.memTotal : 0, null, 104);
  },

  mail(c) {
    const m = live.mail;
    const unread = m ? m.unread || 0 : 0;
    const none = !m || !(m.accounts || []).length;
    const failed = m && (m.accounts || []).some((a) => a.error);
    tile(c, { ring: live.page === 'mail' && theme.accent });
    icon(c, 'mail', S / 2, 52, 62, unread ? theme.accent : theme.muted);
    if (unread) {
      const label = unread > 99 ? '99+' : String(unread);
      c.beginPath();
      c.arc(104, 30, 22, 0, Math.PI * 2);
      c.fillStyle = theme.accent;
      c.fill();
      line(c, label, 104, 39, { size: label.length > 2 ? 17 : 24, min: 14, weight: 700, color: theme.onAccent, width: 38 });
    }
    line(c, none ? 'not set up' : failed && !unread ? 'check sign-in' : unread ? `${unread} new` : 'no new mail', S / 2, 122, { size: 21, color: failed && !unread ? theme.warn : theme.muted });
  },

  'prev-page': (c) => simple(c, 'left', 'page', { size: 66 }),
  'next-page': (c) => simple(c, 'right', 'page', { size: 66 }),

  'media-prev': (c) => simple(c, 'prev', 'back', { color: live.media ? theme.accent : theme.muted, size: 56 }),
  'media-next': (c) => simple(c, 'next', 'skip', { color: live.media ? theme.accent : theme.muted, size: 56 }),
  'media-toggle'(c) {
    const m = live.media;
    tile(c, { ring: m && m.playing && theme.accent });
    // The icon shows what a press will do, like the button on the display.
    icon(c, m && m.playing ? 'pause' : 'play', S / 2, 42, 50, m ? theme.accent : theme.muted);
    if (!m) {
      line(c, 'nothing playing', S / 2, 112, { size: 19, color: theme.muted });
      return;
    }
    line(c, m.title || m.app, S / 2, 94, { size: 22, min: 19, weight: 600, width: S - 20 });
    line(c, m.artist || m.app, S / 2, 116, { size: 18, min: 16, color: theme.muted, width: S - 20 });
    if (m.duration) bar(c, 16, 126, S - 32, 6, mediaPosition(m), theme.accent);
  },

  voice(c) {
    const v = live.voice;
    const enabled = !!(live.settings.voice || {}).enabled;
    if (!enabled) return simple(c, 'micOff', 'muted', { color: theme.err });
    if (v && v.status === 'thinking') return simple(c, 'mic', 'working…', { color: theme.info, ring: theme.info, labelColor: theme.text });
    if (v && (v.armed || v.awake)) return simple(c, 'mic', 'go ahead', { color: theme.onAccent, fill: theme.accent, labelColor: theme.onAccent });
    if (v && v.status === 'error') return simple(c, 'micOff', 'not working', { color: theme.warn });
    if (v && v.status === 'loading') return simple(c, 'mic', 'starting…', { color: theme.muted });
    return simple(c, 'mic', v && v.hearing ? 'hearing…' : 'talk', { ring: v && v.hearing ? theme.line : null });
  },

  quick(c) {
    tile(c);
    c.beginPath();
    c.arc(S / 2, 56, 34, 0, Math.PI * 2);
    c.fillStyle = theme.accent;
    c.fill();
    icon(c, 'plus', S / 2, 56, 44, theme.onAccent, 2.6);
    line(c, 'add', S / 2, 124, { size: 22, color: theme.muted });
  },

  theme(c) {
    tile(c);
    // Four swatches of the current theme.
    const colors = [theme.accent, theme.text, theme.info, theme.ok];
    colors.forEach((color, i) => {
      rounded(c, 34 + (i % 2) * 40, 16 + Math.floor(i / 2) * 40, 34, 34, 9);
      c.fillStyle = color;
      c.fill();
    });
    const name = ((live.themes || []).find((t) => t.id === live.settings.theme) || {}).name || 'Theme';
    line(c, name, S / 2, 124, { size: 22 });
  },

  dimmer: (c) => brightness(c, 'sunSmall', 46),
  brighter: (c) => brightness(c, 'sun', 62),

  blank(c) {
    if (live.blank) return simple(c, 'sun', 'wake', { ring: theme.accent, labelColor: theme.text });
    simple(c, 'moon', 'blank', { size: 58 });
  },

  saver: (c) => simple(c, 'stars', live.saver ? 'stop' : 'saver', { ring: live.saver && theme.accent, labelColor: live.saver ? theme.text : theme.muted }),

  'next-todo'(c) {
    const open = openTodos();
    const next = open[0];
    tile(c, { ring: live.page === 'todo' && theme.accent });
    if (!next) {
      icon(c, 'check', S / 2, 56, 60, theme.ok, 2.4);
      line(c, 'all done', S / 2, 122, { size: 22, color: theme.muted });
      return;
    }
    const step = (next.children || []).find((k) => !k.done);
    icon(c, 'box', 26, 28, 26, theme.accent);
    line(c, open.length > 1 ? `1 of ${open.length}` : 'next', S - 16, 35, { size: 18, color: theme.muted, align: 'right', width: 80 });
    wrapped(c, step ? step.text : next.text, 16, 68, { size: 21, gap: 25, max: 3 });
  },

  'next-event'(c) {
    const now = new Date();
    const e = nextEvent(now);
    tile(c, { ring: live.page === 'schedule' && theme.accent });
    if (!e) {
      icon(c, 'schedule', S / 2, 56, 58, theme.muted);
      line(c, 'nothing on', S / 2, 122, { size: 21, color: theme.muted });
      return;
    }
    line(c, eventWhen(e, now), 16, 36, { size: 21, weight: 700, color: theme.accent, align: 'left', width: S - 32 });
    wrapped(c, e.title, 16, 68, { size: 21, gap: 25, max: 3 });
  },

  settings: (c) => simple(c, 'gear', 'settings', { size: 60, color: theme.muted, labelColor: theme.muted }),
};

function brightness(c, name, size) {
  const steps = [10, 25, 50, 75, 100];
  const level = live.blank ? 0 : Number(live.settings.brightness) || 100;
  tile(c);
  icon(c, name, S / 2, 52, size, theme.accent);
  steps.forEach((step, i) => {
    rounded(c, 22 + i * 21, 108, 16, 16, 5);
    c.fillStyle = level >= step ? theme.accent : theme.line;
    c.fill();
  });
}

// ---------- rendering and sending ----------

function draw(id, size = S, staticFace = false) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const c = canvas.getContext('2d');
  c.scale(size / S, size / S);
  if (staticFace) simple(c, BUTTON_ICON[id], BUTTON_LABEL[id], { color: theme.accent });
  else {
    const flash = live.flash[id];
    if (flash && flash.until > Date.now()) simple(c, flash.icon, flash.text, { color: theme.onAccent, fill: theme.accent, labelColor: theme.onAccent });
    else FACES[id](c);
  }
  return canvas.toDataURL('image/png');
}

const sent = {};
let pending = null;

function renderNow() {
  pending = null;
  theme = readTheme(live.settings.theme || 'ember');
  const changed = {};
  for (const id of IDS) {
    let image;
    try {
      image = draw(id);
    } catch (err) {
      console.error(`face ${id}: ${err.message}`);
      continue;
    }
    if (sent[id] !== image) {
      sent[id] = image;
      changed[id] = image;
    }
  }
  if (Object.keys(changed).length) window.tiny.deckFaces(changed);
}

// Several things often change at once (a page switch, a settings save); draw once for all of them.
function render() {
  if (!pending) pending = setTimeout(renderNow, 40);
}

// The pictures the plugin ships with: each button in a plain style for when
// WingMon is not running, small white icons for the Stream Deck software's
// list, and the plugin's own icon. Returned as { 'path/in/plugin.png': dataURL }.
window.deckAssets = () => {
  const keep = theme;
  theme = readTheme('ember');
  const out = {};
  const glyph = (name, size, color = '#ffffff') => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    icon(canvas.getContext('2d'), name, size / 2, size / 2, size * 0.86, color, 2);
    return canvas.toDataURL('image/png');
  };
  const logo = (size) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const c = canvas.getContext('2d');
    c.scale(size / 32, size / 32);
    rounded(c, 1, 5, 30, 22, 5);
    c.fillStyle = '#e8a15b';
    c.fill();
    rounded(c, 4, 8, 24, 16, 2);
    c.fillStyle = '#0e1013';
    c.fill();
    c.fillStyle = '#e8a15b';
    c.fillRect(7, 11, 15, 3);
    c.fillRect(7, 17, 9, 3);
    return canvas.toDataURL('image/png');
  };
  for (const id of IDS) {
    out[`imgs/keys/${id}.png`] = draw(id, 72, true);
    out[`imgs/keys/${id}@2x.png`] = draw(id, 144, true);
    out[`imgs/actions/${id}.png`] = glyph(BUTTON_ICON[id], 20);
    out[`imgs/actions/${id}@2x.png`] = glyph(BUTTON_ICON[id], 40);
  }
  out['imgs/category.png'] = glyph('schedule', 28);
  out['imgs/category@2x.png'] = glyph('schedule', 56);
  out['imgs/plugin.png'] = logo(256);
  out['imgs/plugin@2x.png'] = logo(512);
  theme = keep;
  return out;
};

async function boot() {
  const applySettings = (payload) => {
    live.settings = payload.settings || {};
    live.blank = !!payload.blank;
    live.themes = payload.themes || [];
    render();
  };
  const load = async (name) => {
    live[name] = (await window.tiny.load(name)) || [];
  };
  applySettings(await window.tiny.getSettings());
  await Promise.all([load('todos'), load('events')]);
  live.claude = (await window.tiny.claude()) || [];
  live.mail = await window.tiny.mail();
  live.media = await window.tiny.media();
  live.voice = await window.tiny.voice();
  Object.assign(live, await window.tiny.deckInfo());

  window.tiny.onSettings(applySettings);
  window.tiny.onChanged(async (name) => {
    await load(name);
    render();
  });
  window.tiny.onClaude(async () => {
    live.claude = (await window.tiny.claude()) || [];
    render();
  });
  window.tiny.onMail(async () => {
    live.mail = await window.tiny.mail();
    render();
  });
  window.tiny.onMedia((m) => {
    live.media = m;
    render();
  });
  window.tiny.onVoice((v) => {
    live.voice = v;
    render();
  });
  window.tiny.onDeckInfo((info) => {
    Object.assign(live, info);
    render();
  });
  // A brief confirmation on the key itself (a to-do ticked off, the microphone muted).
  window.tiny.onDeckFlash(({ id, icon: name, text }) => {
    live.flash[id] = { icon: name || 'check', text: text || 'done', until: Date.now() + 1300 };
    render();
    setTimeout(render, 1400);
  });
  // Processor load arrives every second; a key that redraws that often is a distraction.
  let sysAt = 0;
  window.tiny.onSys((s) => {
    live.sys = s;
    if (Date.now() - sysAt < 3000) return;
    sysAt = Date.now();
    render();
  });

  // The clock, countdowns and the progress bar move on their own.
  let minute = -1;
  let tick = 0;
  setInterval(() => {
    const now = new Date();
    tick += 1;
    if (now.getMinutes() !== minute) {
      minute = now.getMinutes();
      render();
    } else if (live.media && live.media.playing && tick % 5 === 0) render();
  }, 1000);
  render();
}

if (window.tiny) boot();
