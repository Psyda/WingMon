const $ = (sel) => document.querySelector(sel);

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

const HOTKEYS = [
  ['quickAdd', 'Quick panel (add a to-do, quick tweaks)'],
  ['settings', 'Open this settings window'],
  ['next', 'Next page'],
  ['prev', 'Previous page'],
  ['page1', 'Show Home'],
  ['page2', 'Show To-do'],
  ['page3', 'Show Schedule'],
  ['page4', 'Show Claude'],
  ['page5', 'Show System'],
  ['page6', 'Show Mail'],
  ['schedMode', 'Schedule: switch week / month'],
  ['theme', 'Next theme'],
  ['brighter', 'Brighter'],
  ['dimmer', 'Dimmer'],
  ['blank', 'Blank / wake the display'],
  ['voiceTalk', 'Voice: listen now (no wake word needed)'],
  ['voiceMute', 'Voice: turn the microphone on / off'],
];
const STATUS = {
  ok: ['ok', 'Active'],
  taken: ['bad', 'In use by another app'],
  invalid: ['bad', 'Not a valid shortcut'],
  off: ['off', 'Off'],
};

let payload = null;
let recording = null; // hotkey name being re-bound

const set = async (patch) => apply(await window.tiny.setSettings(patch));

function themeCard(t, active) {
  const bars = [9, 5, 7].map((lit) => h('span', {}, Array.from({ length: 12 }, (_, i) => h('i', { class: i < lit ? 'on' : '' }))));
  return h('button', { class: `theme${active ? ' active' : ''}`, onclick: () => set({ theme: t.id }) },
    h('div', { class: 'preview', 'data-theme': t.id },
      h('div', { class: 'p-card' }, h('span', { class: 'p-time' }, '9:41'), h('div', { class: 'p-bars' }, bars)),
      h('div', { class: 'p-line' }, h('span', { class: 'p-dot' }), 'Claude is working', h('span', { class: 'p-muted' }, '3/5'))),
    h('div', { class: 'meta' }, h('b', {}, t.name), h('span', {}, t.desc || '')));
}

function hotkeyRow([name, label]) {
  const accel = payload.settings.hotkeys[name];
  const [cls, text] = STATUS[payload.hotkeyStatus[name]] || STATUS.off;
  const isRec = recording === name;
  return h('div', { class: 'field' },
    h('span', {}, label),
    h('span', { class: 'right' },
      h('button', {
        class: `btn hotkey${isRec ? ' recording' : ''}`,
        onclick: () => {
          recording = isRec ? null : name;
          render();
        },
      }, isRec ? 'Press keys…' : accel || 'None'),
      h('span', { class: `status ${cls}` }, text)));
}

function render() {
  const s = payload.settings;
  document.documentElement.dataset.theme = s.theme;
  $('#themes').replaceChildren(...payload.themes.map((t) => themeCard(t, t.id === s.theme)));
  $('#pages').replaceChildren(...payload.pages.map((p) => h('button', { class: 'btn', onclick: () => window.tiny.go(p.id) }, p.name)));
  $('#auto-rotate').value = String(s.autoRotate || 0);
  $('#brightness').value = String(s.brightness || 100);
  $('#mailInterval').value = String(s.mailInterval || 2);
  $('#clock24h').checked = !!s.clock24h;
  $('#showSeconds').checked = !!s.showSeconds;
  $('#alwaysOnTop').checked = !!s.alwaysOnTop;
  $('#showMedia').checked = s.showMedia !== false;
  $('#weekStartsOn').value = String(s.weekStartsOn || 0);
  $('#hotkeys').replaceChildren(...HOTKEYS.map(hotkeyRow));
  renderVoiceSettings(s);
  $('#saver-mode').value = (s.screensaver && s.screensaver.mode) || 'off';
  $('#saver-minutes').value = String((s.screensaver && s.screensaver.minutes) || 10);
  renderSecondClock(s.secondClock || {});
}

// ---------- second clock ----------

const CLOCK2_PINK = '#ff6fae'; // what the color picker starts on when no color is set

function renderSecondClock(c) {
  const zones = $('#clock2-zone');
  if (!zones.options.length) {
    const names = Intl.supportedValuesOf('timeZone');
    if (c.zone && !names.includes(c.zone)) names.unshift(c.zone);
    zones.replaceChildren(...names.map((z) => h('option', { value: z }, z.replace(/_/g, ' '))));
  }
  $('#clock2-enabled').checked = !!c.enabled;
  $('#clock2-options').hidden = !c.enabled;
  zones.value = c.zone;
  if (document.activeElement !== $('#clock2-label')) $('#clock2-label').value = c.label || '';
  $('#clock2-romance').checked = !!c.romance;
  $('#clock2-color').value = c.color || CLOCK2_PINK;
  $('#clock2-color-status').textContent = c.color ? '' : 'using the main clock\'s color';
  $('#clock2-color-reset').hidden = !c.color;
  renderClock2Preview();
}

// What the clock corner of the display will look like with these choices.
function renderClock2Preview() {
  if (!payload) return;
  const s = payload.settings;
  const c = s.secondClock || {};
  const now = new Date();
  const opts = { hour: 'numeric', minute: '2-digit', hour12: !s.clock24h };
  $('#clock2-preview-main').textContent = now.toLocaleTimeString([], opts).replace(/\s?[AP]M$/i, '');
  const second = $('#clock2-preview-second');
  let time = '';
  try {
    time = now.toLocaleTimeString([], { ...opts, timeZone: c.zone });
  } catch {
    /* unknown zone */
  }
  second.classList.toggle('off', !c.enabled);
  second.classList.toggle('romance', !!c.romance);
  second.style.color = c.color || '';
  $('#clock2-preview-time').textContent = time;
  $('#clock2-preview-label').textContent = c.label || '';
}
setInterval(renderClock2Preview, 1000);

const setClock2 = (patch) => set({ secondClock: patch });
$('#clock2-enabled').addEventListener('change', (e) => setClock2({ enabled: e.target.checked }));
$('#clock2-zone').addEventListener('change', (e) => {
  // A fresh zone gets its city as the name, unless a name was typed in already.
  const city = e.target.value.split('/').pop().replace(/_/g, ' ');
  const old = (payload.settings.secondClock.zone || '').split('/').pop().replace(/_/g, ' ');
  const label = payload.settings.secondClock.label;
  setClock2({ zone: e.target.value, ...(!label || label === old ? { label: city } : {}) });
});
$('#clock2-label').addEventListener('change', (e) => setClock2({ label: e.target.value.trim() }));
$('#clock2-romance').addEventListener('change', (e) => setClock2({ romance: e.target.checked }));
$('#clock2-color').addEventListener('change', (e) => setClock2({ color: e.target.value }));
$('#clock2-color-reset').addEventListener('click', () => setClock2({ color: '' }));

$('#saver-mode').addEventListener('change', (e) => set({ screensaver: { mode: e.target.value } }));
$('#saver-minutes').addEventListener('change', (e) => set({ screensaver: { minutes: Number(e.target.value) } }));
$('#saver-preview').addEventListener('click', () => {
  const mode = $('#saver-mode').value;
  window.tiny.previewSaver(mode === 'off' ? 'random' : mode);
});

function apply(next) {
  payload = next;
  render();
}

for (const id of ['clock24h', 'showSeconds', 'alwaysOnTop', 'showMedia']) {
  $(`#${id}`).addEventListener('change', (e) => set({ [id]: e.target.checked }));
}
$('#auto-rotate').addEventListener('change', (e) => set({ autoRotate: Number(e.target.value) }));
$('#brightness').addEventListener('change', (e) => set({ brightness: Number(e.target.value) }));
$('#weekStartsOn').addEventListener('change', (e) => set({ weekStartsOn: Number(e.target.value) }));
$('#nav-prev').addEventListener('click', () => window.tiny.step(-1));
$('#nav-next').addEventListener('click', () => window.tiny.step(1));

$('#quick-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#quick-input');
  if (!input.value.trim()) return;
  window.tiny.addTodo(input.value);
  window.tiny.go('todo');
  input.value = '';
});

// Turn a keydown into an Electron accelerator string such as "Ctrl+Alt+Right".
function toAccelerator(e) {
  const named = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', ' ': 'Space', Enter: 'Return', Escape: 'Esc' };
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return null;
  let key = named[e.key];
  if (!key) {
    if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
    else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
    else if (/^F\d{1,2}$/.test(e.key)) key = e.key;
    else if (e.key.length === 1) key = e.key.toUpperCase();
    else key = e.key;
  }
  const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Super'].filter(Boolean);
  if (!mods.length && !/^F\d{1,2}$/.test(key)) return null; // a bare letter would swallow normal typing
  return [...mods, key].join('+');
}

document.addEventListener('keydown', (e) => {
  if (!recording) return;
  e.preventDefault();
  const name = recording;
  if (e.key === 'Escape') {
    recording = null;
    render();
    return;
  }
  if (e.key === 'Backspace' || e.key === 'Delete') {
    recording = null;
    set({ hotkeys: { [name]: '' } });
    return;
  }
  const accel = toAccelerator(e);
  if (!accel) return;
  recording = null;
  set({ hotkeys: { [name]: accel } });
});

// ---------- start with Windows ----------

if (navigator.platform.startsWith('Mac')) {
  // Same switches, named for what they are on a Mac.
  document.querySelector('label[for=startup]').textContent = 'Start at login';
  document.querySelector('label[for=showMedia]').textContent = 'Show what\'s playing (Spotify, Music)';
}
window.tiny.startup().then((on) => ($('#startup').checked = !!on));
$('#startup').addEventListener('change', async (e) => {
  e.target.checked = !!(await window.tiny.setStartup(e.target.checked)); // show what Windows actually accepted
});

// ---------- calendar ----------

const efield = (id) => $(`#event-${id}`);
const EVENT_COLORS = ['#6ea8fe', '#e8a15b', '#e2748a', '#7fd1a6', '#b79cf2'];
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
let events = [];
let editingEvent = null;
let eventLimit = 40;

const saveEvents = () => window.tiny.save('events', events);
const eventTime = (hm) => {
  const [hh, mm] = hm.split(':').map(Number);
  return new Date(2000, 0, 1, hh, mm).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: !(payload && payload.settings.clock24h) });
};

function resetEventForm() {
  editingEvent = null;
  efield('title').value = '';
  efield('start').value = '';
  efield('end').value = '';
  if (!efield('date').value) efield('date').value = today();
  efield('save').textContent = 'Add';
  efield('cancel').hidden = true;
}

function renderEvents() {
  const showPast = efield('past').checked;
  const matching = events
    .filter((e) => showPast || e.date >= today())
    .sort((a, b) => (a.date + (a.start || '')).localeCompare(b.date + (b.start || '')));
  const list = matching.slice(0, eventLimit);
  efield('more').hidden = matching.length <= eventLimit;
  efield('more').textContent = `Show more (${matching.length - eventLimit} further events)`;
  efield('list').replaceChildren(
    ...(list.length
      ? list.map((e) => h('div', { class: `event-row${e.date < today() ? ' past' : ''}` },
          h('span', { class: 'dot', 'data-color': e.color || EVENT_COLORS[0] }),
          h('span', { class: 'when' },
            `${new Date(`${e.date}T12:00:00`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })} · ${e.start ? eventTime(e.start) + (e.end ? ` – ${eventTime(e.end)}` : '') : 'all day'}`),
          h('span', { class: 'what' }, e.title),
          // Repeating, multi-day and read-only events can only be changed in the online calendar.
          e.locked && h('span', { class: 'tag', title: 'Change this one in the online calendar' }, e.repeats ? 'repeats' : 'online only'),
          !e.locked && h('button', {
            class: 'btn small',
            onclick: () => {
              editingEvent = e.id;
              efield('title').value = e.title;
              efield('date').value = e.date;
              efield('start').value = e.start || '';
              efield('end').value = e.end || '';
              efield('save').textContent = 'Save';
              efield('cancel').hidden = false;
              efield('title').focus();
            },
          }, 'Edit'),
          !e.locked && h('button', {
            class: 'btn small',
            onclick: () => {
              events = events.filter((x) => x.id !== e.id);
              saveEvents();
              renderEvents();
            },
          }, 'Delete')))
      : [h('div', { class: 'empty-note' }, showPast ? 'No events.' : 'No upcoming events.')])
  );
  // Colors are applied from script because the page's security policy blocks inline styles.
  for (const dot of efield('list').querySelectorAll('.dot')) dot.style.background = dot.dataset.color;
}

async function loadEvents() {
  events = (await window.tiny.load('events')) || [];
  renderEvents();
}

efield('form').addEventListener('submit', (e) => {
  e.preventDefault();
  const title = efield('title').value.trim();
  const date = efield('date').value;
  if (!title || !date) return;
  const start = efield('start').value || undefined;
  const end = start ? efield('end').value || undefined : undefined;
  const existing = events.find((x) => x.id === editingEvent);
  if (existing) Object.assign(existing, { title, date, start, end });
  else events.push({ id: Math.random().toString(36).slice(2, 9), title, date, start, end, color: EVENT_COLORS[events.length % EVENT_COLORS.length] });
  saveEvents();
  resetEventForm();
  renderEvents();
});
efield('cancel').addEventListener('click', resetEventForm);
efield('past').addEventListener('change', renderEvents);
efield('more').addEventListener('click', () => {
  eventLimit += 100;
  renderEvents();
});

// Deleting everything takes a second, deliberate click.
let clearArmed = null;
efield('clear').addEventListener('click', () => {
  if (!clearArmed) {
    efield('clear').textContent = `Click again to delete all ${events.length} events`;
    clearArmed = setTimeout(() => {
      clearArmed = null;
      efield('clear').textContent = 'Delete all events…';
    }, 4000);
    return;
  }
  clearTimeout(clearArmed);
  clearArmed = null;
  efield('clear').textContent = 'Delete all events…';
  events = [];
  saveEvents();
  renderEvents();
});

window.tiny.onChanged((name) => name === 'events' && loadEvents());
resetEventForm();
loadEvents();

// ---------- online calendar ----------

const cfield = (id) => $(`#cal-${id}`);
let calState = null;
let calSources = '';

function calResult(text, cls) {
  cfield('result').textContent = text || '';
  cfield('result').className = cls || '';
}

function applyCalForm() {
  const own = cfield('source').value === 'own';
  for (const el of document.querySelectorAll('.cal-own')) el.hidden = !own;
  cfield('server-row').hidden = cfield('provider').value !== 'custom';
  const zoho = cfield('provider').value !== 'custom';
  cfield('help').replaceChildren(
    h('ol', {},
      own
        ? h('li', {}, zoho ? 'Use your Zoho email address and an app password (Zoho Accounts → Security → App Passwords), not your normal password.' : 'Use the address and app password your calendar provider gives you for CalDAV.')
        : h('li', {}, 'This signs in with the app password already saved for that email account. Nothing needs typing.'),
      zoho && h('li', {}, 'If a calendar is missing afterwards, switch it on in Zoho Calendar under Settings → Calendar → Synchronize → CalDAV.'),
      h('li', {}, 'Connecting makes the online calendar the source: events that exist only on this PC are set aside in a backup file, not uploaded.')),
    ...(zoho && own ? [h('button', { class: 'link', type: 'button', onclick: () => window.tiny.openHelp('zoho') }, 'Open Zoho app passwords in your browser')] : [])
  );
}

function renderCalendar() {
  const c = calState;
  cfield('connected').hidden = !c.connected;
  cfield('form').hidden = c.connected;
  efield('clear').hidden = c.connected; // wiping the list would mean wiping the online calendar
  cfield('hint').textContent = c.connected
    ? 'Events come from your online calendar. Whatever you add, change or delete here, on the display or by voice is sent there as well. Repeating, multi-day and read-only events can only be changed online.'
    : 'Events are stored on this PC only (data/events.json). Connect an online calendar to keep them in step with your phone and browser.';

  if (!c.connected) {
    const sources = [...c.mailAccounts.map((a) => [a.id, `Saved sign-in for ${a.label} (${a.user})`]), ['own', 'An email address and app password']];
    const key = JSON.stringify(sources);
    if (key !== calSources) {
      calSources = key;
      cfield('source').replaceChildren(...sources.map(([id, name]) => h('option', { value: id }, name)));
      applyCalForm();
    }
    return;
  }
  cfield('who').textContent = c.user || 'Connected';
  cfield('where').textContent = (c.server || '').replace(/^https?:\/\//, '');
  const when = c.lastSync ? new Date(c.lastSync).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : null;
  cfield('state').className = `state ${c.error ? 'bad' : 'ok'}`;
  cfield('state').textContent = c.syncing ? 'Syncing…' : c.error || (when ? `${c.count} events · synced ${when}` : 'Waiting for the first sync');
  cfield('notes').replaceChildren(...(c.notes || []).map((n) => h('div', {}, n)));
  cfield('list').replaceChildren(
    ...c.calendars.map((cal) => h('label', { class: 'cal-row' },
      h('input', { type: 'checkbox', ...(cal.show ? { checked: '' } : {}), onchange: (e) => window.tiny.setCalendar({ show: { [cal.url]: e.target.checked } }) }),
      h('span', { class: 'dot', 'data-color': cal.color || '' }),
      h('span', {}, cal.name),
      cal.readOnly && h('small', {}, 'read-only')))
  );
  for (const dot of cfield('list').querySelectorAll('.dot')) dot.style.background = dot.dataset.color || 'var(--muted)';
  const writable = c.calendars.filter((cal) => !cal.readOnly);
  cfield('write').replaceChildren(...writable.map((cal) => h('option', { value: cal.url }, cal.name)));
  cfield('write').value = c.writeTo || '';
}

async function loadCalendar(first) {
  calState = await window.tiny.calendar();
  if (first) {
    cfield('provider').replaceChildren(...Object.entries(calState.servers).map(([id, s]) => h('option', { value: id }, s.name)));
    cfield('provider').value = 'zoho';
  }
  renderCalendar();
  if (first) applyCalForm();
}

cfield('provider').addEventListener('change', applyCalForm);
cfield('source').addEventListener('change', applyCalForm);
cfield('write').addEventListener('change', (e) => window.tiny.setCalendar({ writeTo: e.target.value }));
cfield('sync').addEventListener('click', () => window.tiny.syncCalendar());
cfield('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const source = cfield('source').value;
  cfield('connect').disabled = true;
  calResult('Connecting…');
  const r = await window.tiny.connectCalendar({
    provider: cfield('provider').value,
    server: cfield('server').value,
    calendar: cfield('address').value.trim() || undefined,
    ...(source === 'own' ? { user: cfield('user').value, password: cfield('password').value } : { mailAccount: source }),
  });
  cfield('connect').disabled = false;
  cfield('password').value = '';
  calResult(r.ok ? '' : r.error, r.ok ? 'ok' : 'bad');
});

// Disconnecting takes a second, deliberate click.
let disconnectArmed = null;
cfield('disconnect').addEventListener('click', () => {
  if (!disconnectArmed) {
    cfield('disconnect').textContent = 'Click again to stop syncing';
    disconnectArmed = setTimeout(() => {
      disconnectArmed = null;
      cfield('disconnect').textContent = 'Disconnect';
    }, 4000);
    return;
  }
  clearTimeout(disconnectArmed);
  disconnectArmed = null;
  cfield('disconnect').textContent = 'Disconnect';
  window.tiny.disconnectCalendar();
});

// Dev preview (screenshots only): show a made-up connected calendar without saving anything.
window.previewCalendar = (sample, sampleEvents) => {
  calState = { ...calState, ...sample };
  renderCalendar();
  if (sampleEvents) {
    events = sampleEvents;
    renderEvents();
  }
};

window.tiny.onCalendar(() => loadCalendar(false));
window.tiny.onMail(() => loadCalendar(false));
loadCalendar(true);

// ---------- email accounts ----------

const HELP = {
  zoho: ['zoho', 'Zoho', [
    'In Zoho Mail, open Settings → Mail Accounts → IMAP Access and turn IMAP on.',
    'Create an app password under Security → App Passwords, and paste it above.',
    'Accounts outside the US data centre use a regional server, e.g. imap.zoho.eu or imap.zoho.in.',
  ]],
  zohopro: ['zoho', 'Zoho', [
    'In Zoho Mail, open Settings → Mail Accounts → IMAP Access and turn IMAP on.',
    'Create an app password under Security → App Passwords, and paste it above.',
    'Accounts outside the US data centre use a regional server, e.g. imappro.zoho.eu or imappro.zoho.in.',
  ]],
  gmail: ['gmail', 'Google', [
    'Turn on 2-Step Verification for your Google account if it is not on already.',
    'Create an app password (16 letters) and paste it above. Your normal Google password will not work.',
  ]],
  yahoo: [null, '', ['In your Yahoo account, open Security → Generate app password, and paste it above. Your normal password will not work.']],
  icloud: [null, '', ['At account.apple.com, open Sign-In and Security → App-Specific Passwords, create one and paste it above.']],
  fastmail: [null, '', ['In Fastmail, open Settings → Privacy & Security → App passwords, create one with IMAP access and paste it above.']],
  custom: [null, '', [
    'Enter your provider\'s IMAP server and port (usually 993), and an app password if they offer one.',
    'Outlook, Hotmail and Live accounts do not work here: Microsoft only lets apps in through its own sign-in page, which WingMon does not have yet.',
  ]],
};

let mailState = null;
let editing = null; // id of the account being edited, or null when adding

const field = (id) => $(`#mail-${id}`);

function mailInput() {
  return {
    id: editing || undefined,
    provider: field('provider').value,
    label: field('label').value,
    user: field('user').value,
    password: field('password').value,
    host: field('host').value,
    port: Number(field('port').value) || 993,
  };
}

function showResult(text, cls) {
  field('result').textContent = text || '';
  field('result').className = cls || '';
}

function renderHelp() {
  const [key, who, steps] = HELP[field('provider').value] || HELP.custom;
  field('help').replaceChildren(
    h('ol', {}, steps.map((s) => h('li', {}, s))),
    key && h('button', { class: 'link', type: 'button', onclick: () => window.tiny.openHelp(key) }, `Open ${who} app passwords in your browser`)
  );
}

function resetMailForm() {
  editing = null;
  for (const id of ['label', 'user', 'password']) field(id).value = '';
  field('save').textContent = 'Add account';
  field('cancel').hidden = true;
  field('password').placeholder = 'App-specific password';
  applyProvider();
}

function applyProvider() {
  const p = mailState.providers[field('provider').value];
  if (p && !editing) {
    field('host').value = p.host;
    field('port').value = p.port;
  }
  renderHelp();
}

function editAccount(a) {
  editing = a.id;
  field('provider').value = a.provider;
  field('label').value = a.label;
  field('user').value = a.user;
  field('host').value = a.host;
  field('port').value = a.port;
  field('password').value = '';
  field('password').placeholder = 'Leave blank to keep the saved one';
  field('save').textContent = 'Save changes';
  field('cancel').hidden = false;
  renderHelp();
  showResult('');
}

function renderMail() {
  field('accounts').replaceChildren(
    ...mailState.accounts.map((a) => h('div', { class: 'account' },
      h('div', { class: 'who' }, h('b', {}, a.label), h('span', {}, `${a.user} · ${a.host}`)),
      h('span', { class: `state ${a.error ? 'bad' : 'ok'}` }, a.error || (a.updated ? `${a.unread} unread` : 'Checking…')),
      h('button', { class: 'btn small', onclick: () => editAccount(a) }, 'Edit'),
      h('button', { class: 'btn small', onclick: () => window.tiny.removeMailAccount(a.id) }, 'Remove')))
  );
}

async function loadMailState(first) {
  mailState = await window.tiny.mail();
  if (first) {
    field('provider').replaceChildren(...Object.entries(mailState.providers).map(([id, p]) => h('option', { value: id }, p.name)));
    field('provider').value = 'zohopro';
    applyProvider();
    if (!mailState.canStore) showResult('Secure password storage is unavailable on this PC, so accounts cannot be saved.', 'bad');
  }
  renderMail();
}

field('provider').addEventListener('change', () => {
  const p = mailState.providers[field('provider').value];
  field('host').value = p.host;
  field('port').value = p.port;
  renderHelp();
});
field('cancel').addEventListener('click', () => {
  resetMailForm();
  showResult('');
});
field('test').addEventListener('click', async () => {
  showResult('Testing…');
  const r = await window.tiny.testMailAccount(mailInput());
  showResult(r.ok ? `Connected. ${r.unread} unread in the inbox.` : r.error, r.ok ? 'ok' : 'bad');
});
field('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  showResult('Saving…');
  const r = await window.tiny.saveMailAccount(mailInput());
  if (!r.ok) {
    showResult(r.error, 'bad');
    return;
  }
  resetMailForm();
  showResult('Saved. Checking the inbox…', 'ok');
});
$('#mailInterval').addEventListener('change', (e) => set({ mailInterval: Number(e.target.value) }));

window.tiny.onMail(() => loadMailState(false));
loadMailState(true);

// ---------- voice ----------

const vfield = (id) => $(`#voice-${id}`);
const setVoice = (patch) => set({ voice: patch });
const VOICE_STATUS = {
  off: ['off', 'Off'],
  loading: ['off', 'Loading speech model…'],
  listening: ['ok', 'Listening'],
  thinking: ['ok', 'Working on a command…'],
  error: ['bad', 'Problem'],
};

function renderVoiceState(v) {
  if (!v) return;
  const [cls, text] = VOICE_STATUS[v.status] || VOICE_STATUS.off;
  const detail = v.status === 'error' ? `: ${v.error}` : v.status === 'listening' && v.device ? ` on ${v.device}` : '';
  vfield('status').className = `status ${cls}`;
  vfield('status').textContent = v.installed ? text + detail : 'Not installed';
  vfield('key-status').className = `status ${v.hasKey ? 'ok' : 'off'}`;
  vfield('key-status').textContent = v.hasKey ? 'Saved' : 'Not set';
  vfield('log').replaceChildren(
    ...(v.log || []).slice(0, 8).map((e) => h('div', { class: 'heard' },
      h('span', { class: 'when' }, `${new Date(e.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · ${e.source}`),
      h('div', { class: 'said' }, `“${e.heard}”`),
      h('div', { class: `did ${e.ok ? 'ok' : 'bad'}` }, e.result)))
  );
}

// Called from render() whenever settings change.
function renderVoiceSettings(s) {
  const v = s.voice || {};
  vfield('enabled').checked = !!v.enabled;
  if (document.activeElement !== vfield('wake')) vfield('wake').value = v.wake || '';
  vfield('example').textContent = v.wake || 'hey';
  vfield('provider').value = v.provider || 'ollama';
  if (document.activeElement !== vfield('ollama-model')) vfield('ollama-model').value = v.ollamaModel || '';
  if (document.activeElement !== vfield('openrouter-model')) vfield('openrouter-model').value = v.openrouterModel || '';
  vfield('ollama-row').hidden = v.provider === 'openrouter';
  vfield('openrouter-rows').hidden = v.provider !== 'openrouter';
  vfield('device').value = String(v.device ?? '');
  if (document.activeElement !== vfield('cancel')) vfield('cancel').value = v.cancel || 'stop listening';
  vfield('subtitles').value = v.subtitles || 'commands';
  vfield('sounds').checked = v.sounds !== false;
  vfield('volume').value = String(v.volume == null ? 0.5 : v.volume);
}

vfield('sounds').addEventListener('change', (e) => setVoice({ sounds: e.target.checked }));
vfield('volume').addEventListener('change', (e) => setVoice({ volume: Number(e.target.value) }));
vfield('test-wake').addEventListener('click', () => window.tiny.testVoiceSound('wake'));
vfield('test-accept').addEventListener('click', () => window.tiny.testVoiceSound('accept'));
vfield('test-cancel').addEventListener('click', () => window.tiny.testVoiceSound('cancel'));
vfield('cancel').addEventListener('change', (e) => setVoice({ cancel: e.target.value.trim() || 'stop listening' }));
vfield('subtitles').addEventListener('change', (e) => setVoice({ subtitles: e.target.value }));

// Live microphone level. The scale is compressed so quiet speech is visible;
// the white line marks how loud a sound must be to count as speech.
const levelScale = (x) => Math.min(100, Math.sqrt(Math.max(0, x) / 0.3) * 100);
window.tiny.onVoiceLevel((l) => {
  vfield('level').style.width = `${levelScale(l.rms)}%`;
  vfield('level').className = l.rms > l.threshold ? 'loud' : '';
  vfield('level-mark').style.left = `${levelScale(l.threshold)}%`;
});

vfield('enabled').addEventListener('change', (e) => setVoice({ enabled: e.target.checked }));
vfield('wake').addEventListener('change', (e) => setVoice({ wake: e.target.value.trim() || 'hey' }));
vfield('device').addEventListener('change', (e) => setVoice({ device: e.target.value }));
vfield('provider').addEventListener('change', (e) => setVoice({ provider: e.target.value }));
vfield('ollama-model').addEventListener('change', (e) => setVoice({ ollamaModel: e.target.value.trim() }));
vfield('openrouter-model').addEventListener('change', (e) => setVoice({ openrouterModel: e.target.value.trim() }));
vfield('key-save').addEventListener('click', async () => {
  await window.tiny.voiceKey(vfield('key').value);
  vfield('key').value = '';
});
vfield('test-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = vfield('test');
  if (!input.value.trim()) return;
  const text = input.value;
  input.value = '';
  input.placeholder = 'Working on it…';
  await window.tiny.voiceTest(text);
  input.placeholder = 'Try another command';
});

window.tiny.voiceDevices().then((devices) => {
  vfield('device').replaceChildren(
    h('option', { value: '' }, 'Windows default microphone'),
    ...devices.map((d) => h('option', { value: d.name }, d.name))
  );
  if (payload) renderVoiceSettings(payload.settings);
});
window.tiny.onVoice(renderVoiceState);
window.tiny.voice().then(renderVoiceState);

window.tiny.onSettings(apply);
window.tiny.getSettings().then(apply);

// ---------- watch ----------

function renderWatch(w) {
  $('#watch-on').hidden = !w.enabled;
  $('#watch-hint').textContent = w.enabled
    ? (w.watchSeenAt ? 'A watch is connected to this PC.' : 'The watch link is on. No watch has connected since WingMon started.')
    : 'No watch is set up. To add one, get WingMon Watch (github.com/Psyda/WingMon-Watch) and run its setup: it installs the watch face and pairs it with this PC.';
  if (!w.enabled) return;
  $('#watch-away').checked = !!w.away;
  $('#watch-seen').textContent = w.outsideSeenAt ? 'working from outside' : '';
  $('#watch-port-row').hidden = !w.away;
  // Spell out what has to be done on the router, until the port is seen to be open.
  const open = w.outsideSeenAt || w.reach === 'open';
  $('#watch-port').textContent = open
    ? w.advice
    : `You need to forward port ${w.outsidePort} on your router to this PC${w.lan ? ` (${w.lan})` : ''}, so your phone and watch can reach WingMon away from home.`;
  $('#watch-port').className = open ? 'status ok wide' : 'status bad wide';
}
$('#watch-away').addEventListener('change', async (e) => renderWatch(await window.tiny.setWatchAway(e.target.checked)));
$('#watch-check').addEventListener('click', async () => {
  $('#watch-port').textContent = 'Checking…';
  renderWatch(await window.tiny.checkWatchPort());
});
window.tiny.onWatch(renderWatch);
window.tiny.watch().then(renderWatch);

// ---------- Stream Deck ----------

let deckFaces = {};
let deckNow = null;

function deckKeyButton(entry) {
  const img = h('img', { alt: entry.name, 'data-face': entry.id });
  if (deckFaces[entry.id]) img.src = deckFaces[entry.id];
  return h('button', {
    class: 'deck-key',
    type: 'button',
    title: `${entry.name}: ${entry.tip}`,
    onclick: () => window.tiny.pressDeck(entry.id, false),
    oncontextmenu: (e) => {
      e.preventDefault();
      if (entry.hold) window.tiny.pressDeck(entry.id, true);
    },
  }, img);
}

function renderDeck(d) {
  const first = !deckNow;
  deckNow = { ...deckNow, ...d };
  if (d.faces) deckFaces = d.faces;
  const s = deckNow;
  const count = (s.shown || []).length;
  $('#deck-hint').textContent = !s.supported
    ? 'Stream Deck buttons are not available on this kind of computer.'
    : !s.software
      ? 'Buttons for an Elgato Stream Deck: pages, music, voice, themes and more, drawn in your theme with live information. Install the Stream Deck software from elgato.com/downloads first, then set it up here.'
      : !s.installed
        ? 'Buttons for your Stream Deck: pages, music, voice, themes and more, drawn in your theme with live information. Setting up adds WingMon to the Stream Deck software, puts a page of buttons on the deck, and restarts that software once.'
        : 'WingMon is in the Stream Deck software. Rearrange, add or remove its buttons there like any others.';
  $('#deck-setup').hidden = !s.supported || s.installed;
  $('#deck-setup').disabled = !s.software || !!s.busy;
  $('#deck-update').hidden = $('#deck-reset').hidden = !s.installed;
  $('#deck-update').disabled = $('#deck-reset').disabled = !!s.busy;
  if (s.busy) $('#deck-state').textContent = s.busy;
  else if (s.error) $('#deck-state').textContent = s.error;
  else if (!s.installed) $('#deck-state').textContent = '';
  else $('#deck-state').textContent = s.connected ? `Connected · ${count} button${count === 1 ? '' : 's'} on the deck` : 'Waiting for the Stream Deck software';
  if (!s.busy) $('#deck-state').className = `status wide ${s.error ? 'bad' : s.installed && s.connected ? 'ok' : 'off'}`;
  $('#deck-preview').hidden = !s.supported;
  if (first && s.catalog) {
    const byId = Object.fromEntries(s.catalog.map((c) => [c.id, c]));
    const placed = s.layout.flat();
    $('#deck-grid').replaceChildren(...placed.map((id) => deckKeyButton(byId[id])));
    $('#deck-more').replaceChildren(...s.catalog.filter((c) => !placed.includes(c.id)).map(deckKeyButton));
  }
}

async function deckSetup(options, button, label) {
  button.textContent = 'Working…';
  const result = await window.tiny.setupDeck(options);
  button.textContent = label;
  renderDeck(await window.tiny.deck());
  if (!result.ok) {
    $('#deck-state').textContent = result.message || 'That did not work.';
    $('#deck-state').className = 'status wide bad';
  }
}
$('#deck-setup').addEventListener('click', (e) => deckSetup({ layout: true }, e.target, 'Set up Stream Deck'));
$('#deck-update').addEventListener('click', (e) => deckSetup({ layout: false }, e.target, 'Update the buttons'));
// Resetting replaces the WingMon page with the standard one, so ask twice.
let deckResetArmed = 0;
$('#deck-reset').addEventListener('click', (e) => {
  if (Date.now() - deckResetArmed > 4000) {
    deckResetArmed = Date.now();
    e.target.textContent = 'Click again to reset';
    setTimeout(() => {
      if (e.target.textContent === 'Click again to reset') e.target.textContent = 'Reset the WingMon page';
    }, 4000);
    return;
  }
  deckResetArmed = 0;
  deckSetup({ layout: true }, e.target, 'Reset the WingMon page');
});
window.tiny.onDeck(renderDeck);
window.tiny.onDeckFaces((changed) => {
  Object.assign(deckFaces, changed);
  for (const img of document.querySelectorAll('[data-face]')) if (changed[img.dataset.face]) img.src = changed[img.dataset.face];
});
window.tiny.deck().then(renderDeck);

// ---------- setup guide ----------
// The same page, one section at a time. Every step can be skipped, and
// everything in it can be changed later in the ordinary settings.

const SETUP = [
  ['theme', 'Pick a look', 'Choose a theme. It changes on the display as you click, and a paired watch follows it.'],
  ['mail', 'Add an email account?', 'Shows unread mail on the display. Gmail, Zoho, Yahoo, iCloud, Fastmail or any IMAP server; you can add more than one.'],
  ['calendar', 'Choose a calendar', 'Connect Zoho Calendar or any CalDAV server to keep the schedule in sync, or skip this and keep events on this PC only. Google Calendar is not supported yet.'],
  ['clock2', 'Second timezone clock for a loved one? \u{1F440}', 'Their time, right under yours. Turn on romance mode for a beating heart.'],
  ['watch', 'Got a Wear OS watch?', 'WingMon has a matching watch face that shows all this on your wrist.'],
];
let setupAt = -1;

function showSetup(step) {
  setupAt = step;
  const done = step >= SETUP.length;
  document.body.classList.toggle('setup', !done);
  $('#setup-head').hidden = done;
  $('#setup-nav').hidden = done;
  for (const section of document.querySelectorAll('section')) section.classList.toggle('current', !done && section.dataset.setup === SETUP[step][0]);
  if (done) {
    history.replaceState(null, '', location.pathname); // a reload shows the ordinary settings
    return;
  }
  $('#setup-count').textContent = `Setup · step ${step + 1} of ${SETUP.length}`;
  $('#setup-title').textContent = SETUP[step][1];
  $('#setup-text').textContent = SETUP[step][2];
  $('#setup-back').hidden = step === 0;
  $('#setup-next').textContent = step === SETUP.length - 1 ? 'Finish' : 'Next';
  $('#setup-skip').hidden = step === SETUP.length - 1;
  window.scrollTo(0, 0);
}
$('#setup-next').addEventListener('click', () => showSetup(setupAt + 1));
$('#setup-skip').addEventListener('click', () => showSetup(setupAt + 1));
$('#setup-back').addEventListener('click', () => showSetup(setupAt - 1));
if (location.hash === '#setup') showSetup(0);
