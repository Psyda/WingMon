// Two-way calendar sync over CalDAV (Zoho Calendar, or any other CalDAV server).
//
// The display keeps showing data/events.json. While a calendar is connected,
// that file mirrors the online calendar:
//   - pull: events from about two months back to a year ahead are fetched and
//     repeating events are expanded into their individual days;
//   - push: events added, edited or deleted on this PC (display, settings,
//     voice) are sent to the server.
// What was last seen on the server is remembered in data/calendar-sync.json
// (the "shadow"), which is how local changes are told apart from remote ones.
//
// Passwords are encrypted with the OS keystore via Electron safeStorage and
// never leave the main process.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const icalLib = require('ical.js');

const ICAL = icalLib.default || icalLib;

const SERVERS = {
  zoho: { name: 'Zoho Calendar (zoho.com)', url: 'https://calendar.zoho.com' },
  zohoeu: { name: 'Zoho Calendar (zoho.eu)', url: 'https://calendar.zoho.eu' },
  zohoin: { name: 'Zoho Calendar (zoho.in)', url: 'https://calendar.zoho.in' },
  zohoau: { name: 'Zoho Calendar (zoho.com.au)', url: 'https://calendar.zoho.com.au' },
  zohojp: { name: 'Zoho Calendar (zoho.jp)', url: 'https://calendar.zoho.jp' },
  custom: { name: 'Other CalDAV server', url: '' },
};
const PALETTE = ['#6ea8fe', '#e8a15b', '#e2748a', '#7fd1a6', '#b79cf2'];
const DAYS_BACK = 62;
const DAYS_AHEAD = 370;
const MAX_DELETES = 5; // more than this in one go looks like an accident, not an intention
const MAX_OCCURRENCES = 20000;
const FRESH_MS = 10 * 60000; // how long a just-sent event is shown before the server lists it
const SYNC_MINUTES = 5;

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const sha = (text) => crypto.createHash('sha1').update(text).digest('hex');
const fieldsOf = (ev) => ({ title: ev.title || '', date: ev.date || '', start: ev.start || '', end: ev.end || '' });
const hashOf = (ev) => Object.values(fieldsOf(ev)).join('|');

class DavError extends Error {
  constructor(step, status, message) {
    super(message || `${step} failed (HTTP ${status})`);
    this.step = step;
    this.status = status;
  }
}

function explain(err) {
  if (err instanceof DavError) {
    if (err.status === 401) return 'Sign-in was rejected. Use the email address you log in to the calendar with, and an app password rather than your normal password.';
    if (err.status === 403) return `The server refused access (${err.step}).`;
    return err.message;
  }
  const code = err && (err.code || (err.cause && err.cause.code));
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'Could not find the calendar server. Check the address and your connection.';
  if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return 'Could not connect to the calendar server.';
  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) return 'The calendar server took too long to answer.';
  return String((err && err.message) || 'Unknown error').slice(0, 160);
}

// ---------- a very small XML reader (namespace prefixes are dropped) ----------

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const unescapeXml = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, code) => {
    if (code[0] !== '#') return code in ENTITIES ? ENTITIES[code] : all;
    const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return Number.isFinite(n) ? String.fromCodePoint(n) : all;
  });
const escapeXml = (s) => String(s).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]);

function parseXml(text) {
  const root = { name: '#root', attrs: '', children: [], text: '' };
  const stack = [root];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<![^>]*>|<\/([^\s>]+)\s*>|<([^\s>/]+)((?:\s+[^\s=>/]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(String(text)))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2]) {
      if (stack.length > 1) stack.pop();
    } else if (m[3]) {
      const node = { name: m[3].replace(/^.*:/, '').toLowerCase(), attrs: m[4] || '', children: [], text: '' };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6]) top.text += unescapeXml(m[6]);
  }
  return root;
}
function all(node, name, out = []) {
  for (const c of node.children) {
    if (c.name === name) out.push(c);
    all(c, name, out);
  }
  return out;
}
const first = (node, name) => (node ? all(node, name)[0] || null : null);
const textOf = (node, name) => {
  const n = first(node, name);
  return n ? n.text.trim() : '';
};

// ---------- HTTP ----------

const propfind = (props) => `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/" xmlns:a="http://apple.com/ns/ical/"><d:prop>${props}</d:prop></d:propfind>`;
const stamp = (d) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
const calendarQuery = (range) =>
  `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">${
    range ? `<c:time-range start="${stamp(range.from)}" end="${stamp(range.to)}"/>` : ''
  }</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;

// One request. Redirects are followed by hand so the method and body survive,
// and never to a different host (the sign-in must not be sent elsewhere).
async function dav(ctx, method, url, { depth, body, headers, type } = {}) {
  let target = url;
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetch(target, {
      method,
      redirect: 'manual',
      headers: {
        Authorization: ctx.auth,
        'User-Agent': 'WingMon/1.0 (CalDAV)',
        ...(depth !== undefined ? { Depth: String(depth) } : {}),
        ...(body ? { 'Content-Type': type || 'application/xml; charset=utf-8' } : {}),
        ...headers,
      },
      body,
      signal: AbortSignal.timeout(30000),
    });
    if ([301, 302, 307, 308].includes(res.status) && res.headers.get('location')) {
      const next = new URL(res.headers.get('location'), target);
      if (next.host !== new URL(url).host || next.protocol !== new URL(url).protocol) throw new DavError(method, res.status, 'The calendar server redirected to a different address, which is not followed.');
      target = next.href;
      continue;
    }
    const text = await res.text();
    if (ctx.log) ctx.log(`${method} ${target} -> ${res.status}${res.status >= 400 ? ` ${text.slice(0, 200).replace(/\s+/g, ' ')}` : ''}`);
    return { status: res.status, text, etag: res.headers.get('etag'), url: target };
  }
  throw new DavError(method, 310, 'The calendar server keeps redirecting.');
}

const hrefIn = (node) => (node ? textOf(node, 'href') : '');

// Find the account's calendars: well-known address -> principal -> calendar home -> list.
async function discover(ctx, server) {
  const base = server.replace(/\/+$/, '');
  let principal = null;
  let home = null;
  let lastStatus = 0;
  for (const start of [`${base}/.well-known/caldav`, `${base}/`, `${base}/caldav/`]) {
    const r = await dav(ctx, 'PROPFIND', start, { depth: 0, body: propfind('<d:current-user-principal/><c:calendar-home-set/>') });
    lastStatus = r.status;
    if (r.status === 401) throw new DavError('sign-in', 401);
    if (r.status !== 207) continue;
    const xml = parseXml(r.text);
    const h = hrefIn(first(xml, 'calendar-home-set'));
    const p = hrefIn(first(xml, 'current-user-principal'));
    if (h) home = new URL(h, r.url).href;
    if (p) principal = new URL(p, r.url).href;
    if (home || principal) break;
  }
  if (!home && principal) {
    const r = await dav(ctx, 'PROPFIND', principal, { depth: 0, body: propfind('<c:calendar-home-set/>') });
    if (r.status === 401) throw new DavError('sign-in', 401);
    const h = r.status === 207 ? hrefIn(first(parseXml(r.text), 'calendar-home-set')) : '';
    home = h ? new URL(h, r.url).href : principal;
  }
  if (!home) throw new DavError('discover', lastStatus, `Could not find the calendars on this account automatically (the server answered ${lastStatus}). Paste the calendar's CalDAV address instead.`);
  return listCalendars(ctx, home, 1);
}

const CALENDAR_PROPS = '<d:resourcetype/><d:displayname/><a:calendar-color/><c:supported-calendar-component-set/><d:current-user-privilege-set/>';

async function listCalendars(ctx, url, depth) {
  const r = await dav(ctx, 'PROPFIND', url, { depth, body: propfind(CALENDAR_PROPS) });
  if (r.status === 401) throw new DavError('sign-in', 401);
  if (r.status !== 207) throw new DavError('list calendars', r.status, `The server would not list the calendars (HTTP ${r.status}).`);
  const out = [];
  for (const res of all(parseXml(r.text), 'response')) {
    const href = textOf(res, 'href');
    const type = first(res, 'resourcetype');
    if (!href || !type || !first(type, 'calendar')) continue;
    const comps = all(res, 'comp').map((c) => (/name\s*=\s*["']([^"']+)/i.exec(c.attrs) || [])[1]).filter(Boolean);
    if (comps.length && !comps.some((c) => c.toUpperCase() === 'VEVENT')) continue; // task lists and the like
    const privs = first(res, 'current-user-privilege-set');
    const canWrite = !privs || ['write', 'write-content', 'all', 'bind'].some((p) => first(privs, p));
    const color = /^#[0-9a-f]{6}/i.exec(textOf(res, 'calendar-color'));
    const full = new URL(href, r.url).href;
    out.push({
      url: full.endsWith('/') ? full : `${full}/`,
      name: textOf(res, 'displayname') || decodeURIComponent(full.replace(/\/+$/, '').split('/').slice(-2, -1)[0] || 'Calendar'),
      color: color ? color[0] : null,
      readOnly: !canWrite,
    });
  }
  return out;
}

// A single calendar given by its address (or a bare Zoho calendar ID).
async function calendarAt(ctx, server, given) {
  const value = String(given).trim();
  const url = /^https?:\/\//i.test(value) ? value : `${server.replace(/\/+$/, '')}/caldav/${encodeURIComponent(value)}/events/`;
  const found = await listCalendars(ctx, url.endsWith('/') ? url : `${url}/`, 0).catch((err) => {
    if (err.status === 401) throw err;
    return [];
  });
  if (found.length) return found;
  // Some servers will not describe the collection but still answer queries on it.
  const r = await dav(ctx, 'REPORT', url, { depth: 1, body: calendarQuery({ from: new Date(), to: new Date(Date.now() + 864e5) }) });
  if (r.status === 401) throw new DavError('sign-in', 401);
  if (r.status !== 207) throw new DavError('open calendar', r.status, `That calendar address did not work (HTTP ${r.status}).`);
  return [{ url: url.endsWith('/') ? url : `${url}/`, name: 'Calendar', color: null, readOnly: false }];
}

// Every event object in a calendar that touches the window: [{ href, etag, data }].
async function fetchObjects(ctx, cal, range) {
  let r = await dav(ctx, 'REPORT', cal.url, { depth: 1, body: calendarQuery(range) });
  if (r.status === 401) throw new DavError('sign-in', 401);
  if (r.status !== 207) r = await dav(ctx, 'REPORT', cal.url, { depth: 1, body: calendarQuery(null) });
  if (r.status !== 207) throw new DavError('read calendar', r.status, `Could not read "${cal.name}" (HTTP ${r.status}).`);
  const out = [];
  for (const res of all(parseXml(r.text), 'response')) {
    const href = textOf(res, 'href');
    if (!href) continue;
    const full = new URL(href, r.url).href;
    if (full.replace(/\/+$/, '') === cal.url.replace(/\/+$/, '')) continue;
    out.push({ href: full, etag: textOf(res, 'getetag') || null, data: textOf(res, 'calendar-data') });
  }
  // Servers that list the events without their contents (Zoho does): fetch each
  // one, but only when its ETag changed since the last time it was fetched.
  let fetched = 0;
  for (const item of out) {
    if (item.data) continue;
    const cached = objectCache.get(item.href);
    if (cached && item.etag && cached.etag === item.etag) {
      item.data = cached.data;
      continue;
    }
    if (fetched >= 400) continue;
    fetched += 1;
    const g = await dav(ctx, 'GET', item.href);
    if (g.status !== 200) continue;
    item.data = g.text;
    if (item.etag) objectCache.set(item.href, { etag: item.etag, data: g.text });
    if (ctx.log) ctx.log(`  shape ${shapeOf(g.text)}`);
  }
  const listed = new Set(out.map((o) => o.href));
  for (const href of objectCache.keys()) if (href.startsWith(cal.url) && !listed.has(href)) objectCache.delete(href);
  return out.filter((o) => /BEGIN:VEVENT/i.test(o.data));
}

const objectCache = new Map(); // href -> { etag, data }, for this run of the app

// The date and repeat lines of a calendar object, for the debug log. Never the
// title, place, people or notes.
function shapeOf(ics) {
  const unfolded = String(ics).replace(/\r?\n[ \t]/g, '');
  const keep = /^(BEGIN:VEVENT|DTSTART|DTEND|DURATION|RRULE|RECURRENCE-ID|STATUS|TZID)[;:]?/i;
  const lines = unfolded.split(/\r?\n/).filter((l) => keep.test(l));
  const exdates = (unfolded.match(/^EXDATE/gim) || []).length;
  return `${lines.join(' | ')}${exdates ? ` | EXDATE x${exdates}` : ''}`.slice(0, 900);
}

// ---------- iCalendar ----------

const zoneFormats = new Map();
// Wall-clock time in a named time zone -> the moment it denotes.
function zonedToDate(t, tzid) {
  try {
    if (!zoneFormats.has(tzid)) {
      zoneFormats.set(tzid, new Intl.DateTimeFormat('en-US', { timeZone: tzid, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }));
    }
    const fmt = zoneFormats.get(tzid);
    const wall = Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);
    const offset = (ts) => {
      const p = Object.fromEntries(fmt.formatToParts(new Date(ts)).map((x) => [x.type, Number(x.value)]));
      return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ts;
    };
    let ts = wall - offset(wall);
    ts = wall - offset(ts);
    return new Date(ts);
  } catch {
    return null;
  }
}

// An ICAL.Time as a JS Date in this PC's time. `tzid` is the property's TZID,
// used when the file did not carry a definition for that zone.
function toDate(t, tzid) {
  if (t.isDate) return new Date(t.year, t.month - 1, t.day);
  const zone = t.zone;
  const known = zone && zone.tzid && zone.tzid !== 'floating';
  if (known) return t.toJSDate();
  const viaName = tzid ? zonedToDate(t, tzid) : null;
  return viaName || new Date(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);
}

const tzidOf = (component, name) => {
  const prop = component.getFirstProperty(name);
  return prop ? prop.getParameter('tzid') || null : null;
};

// One occurrence -> one or more day entries in the display's own shape.
function dayEntries(item, startTime, endTime) {
  const comp = item.component;
  const startTz = tzidOf(comp, 'dtstart');
  const s = toDate(startTime, startTz);
  const e = endTime ? toDate(endTime, tzidOf(comp, 'dtend') || startTz) : s;
  const title = String(item.summary || '').trim() || '(no title)';
  if (startTime.isDate) {
    const days = Math.max(1, Math.min(31, Math.round((e - s) / 864e5)));
    return Array.from({ length: days }, (_, i) => ({ title, date: ymd(new Date(s.getFullYear(), s.getMonth(), s.getDate() + i)), part: i, multi: days > 1, from: s, to: e }));
  }
  const entry = { title, date: ymd(s), start: hm(s), part: 0, multi: false, from: s, to: e };
  if (e > s) {
    if (ymd(e) === entry.date) entry.end = hm(e);
    else if (e - new Date(s.getFullYear(), s.getMonth(), s.getDate() + 1) > 0) {
      entry.end = '23:59'; // runs past midnight: shown on its first day only
      entry.multi = true;
    } else entry.end = '23:59'; // ends exactly at midnight
  }
  return entry.end === entry.start ? [{ ...entry, end: undefined }] : [entry];
}

// Expand the events of one calendar object into day entries inside the window.
function occurrences(ics, range) {
  const out = [];
  let root;
  try {
    root = new ICAL.Component(ICAL.parse(ics));
  } catch {
    return out;
  }
  const byUid = new Map();
  for (const v of root.getAllSubcomponents('vevent')) {
    const uid = String(v.getFirstPropertyValue('uid') || '');
    if (!byUid.has(uid)) byUid.set(uid, []);
    byUid.get(uid).push(v);
  }
  const cancelled = (c) => String(c.getFirstPropertyValue('status') || '').toUpperCase() === 'CANCELLED';
  const add = (uid, rid, recurring, item, startTime, endTime) => {
    if (!startTime || cancelled(item.component)) return;
    for (const d of dayEntries(item, startTime, endTime)) {
      if (d.to < range.from || d.from > range.to) continue;
      out.push({ uid, rid, recurring, title: d.title, date: d.date, start: d.start, end: d.end, part: d.part, multi: d.multi });
    }
  };
  for (const [uid, list] of byUid) {
    const master = list.find((v) => !v.hasProperty('recurrence-id'));
    const exceptions = list.filter((v) => v.hasProperty('recurrence-id'));
    try {
      if (!master) {
        // Only single changed instances of a series someone else owns.
        for (const v of exceptions) {
          const ev = new ICAL.Event(v);
          add(uid, String(v.getFirstPropertyValue('recurrence-id')), true, ev, ev.startDate, ev.endDate);
        }
        continue;
      }
      const ev = new ICAL.Event(master, { exceptions });
      if (!ev.isRecurring()) {
        add(uid, '', false, ev, ev.startDate, ev.endDate);
        continue;
      }
      const startTz = tzidOf(master, 'dtstart');
      const lengthMs = ev.duration ? ev.duration.toSeconds() * 1000 : 0;
      const it = ev.iterator();
      let next;
      let n = 0;
      while ((next = it.next()) && n++ < MAX_OCCURRENCES) {
        const at = toDate(next, startTz);
        if (at > range.to) break;
        if (at.getTime() + lengthMs + 864e5 < range.from.getTime()) continue; // long before the window
        const occ = ev.getOccurrenceDetails(next);
        add(uid, next.toString(), true, occ.item, occ.startDate, occ.endDate);
      }
    } catch {
      /* one unreadable event must not stop the rest */
    }
  }
  return out;
}

const utcTime = (date) => ICAL.Time.fromJSDate(date, true);
function setProp(component, name, value) {
  component.removeAllProperties(name);
  const prop = new ICAL.Property(name);
  prop.setValue(value);
  component.addProperty(prop);
}
function setTimes(vevent, ev) {
  const [y, m, d] = ev.date.split('-').map(Number);
  vevent.removeAllProperties('duration');
  if (!ev.start) {
    const next = new Date(y, m - 1, d + 1);
    setProp(vevent, 'dtstart', ICAL.Time.fromData({ year: y, month: m, day: d, isDate: true }));
    setProp(vevent, 'dtend', ICAL.Time.fromData({ year: next.getFullYear(), month: next.getMonth() + 1, day: next.getDate(), isDate: true }));
    return;
  }
  const at = (text) => {
    const [hh, mm] = text.split(':').map(Number);
    return new Date(y, m - 1, d, hh, mm);
  };
  const from = at(ev.start);
  let to = ev.end ? at(ev.end) : new Date(from.getTime() + 3600e3);
  if (to <= from) to = new Date(from.getTime() + 3600e3);
  setProp(vevent, 'dtstart', utcTime(from));
  setProp(vevent, 'dtend', utcTime(to));
}

function buildIcs(ev, uid) {
  const cal = new ICAL.Component(['vcalendar', [], []]);
  cal.updatePropertyWithValue('version', '2.0');
  cal.updatePropertyWithValue('prodid', '-//WingMon//Calendar//EN');
  const v = new ICAL.Component('vevent');
  v.updatePropertyWithValue('uid', uid);
  v.updatePropertyWithValue('dtstamp', utcTime(new Date()));
  v.updatePropertyWithValue('summary', ev.title);
  setTimes(v, ev);
  cal.addSubcomponent(v);
  return cal.toString();
}

// Apply a local edit to the server's copy, keeping everything else it holds.
// Returns null when the server copy changed since it was last seen (remote wins).
function editIcs(ics, ev, seen, range) {
  const root = new ICAL.Component(ICAL.parse(ics));
  const vevents = root.getAllSubcomponents('vevent');
  const master = vevents.find((v) => !v.hasProperty('recurrence-id'));
  if (!master || vevents.length !== 1) return null;
  const now = occurrences(ics, range)[0];
  if (!now || hashOf(now) !== hashOf(seen)) return null;
  if (ev.title !== seen.title) master.updatePropertyWithValue('summary', ev.title);
  if (ev.date !== seen.date || (ev.start || '') !== seen.start || (ev.end || '') !== seen.end) setTimes(master, ev);
  master.updatePropertyWithValue('sequence', (Number(master.getFirstPropertyValue('sequence')) || 0) + 1);
  master.updatePropertyWithValue('last-modified', utcTime(new Date()));
  master.updatePropertyWithValue('dtstamp', utcTime(new Date()));
  return root.toString();
}

// ---------- the sync engine ----------

function create({ dataDir, safeStorage, getMailLogin, mailAccounts, readEvents, writeEvents, onChange }) {
  const cfgFile = path.join(dataDir, 'calendar.json');
  const shadowFile = path.join(dataDir, 'calendar-sync.json');
  const logFile = path.join(dataDir, 'calendar-debug.log');
  let cfg = { connected: false };
  let shadow = {}; // event id -> { uid, href, cal, hash, fields, locked }
  let status = { syncing: false, error: null, lastSync: null, notes: [], count: 0 };
  let running = false;
  let again = false;
  let timer = null;
  let localTimer = null;

  const readJson = (file, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return fallback;
    }
  };
  const writeJson = (file, value) => {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
    fs.renameSync(`${file}.tmp`, file);
  };
  const log = (line) => {
    try {
      // Keep the log small: start over once it passes ~200 KB.
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > 200000) fs.unlinkSync(logFile);
      fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
    } catch {
      /* logging is best effort */
    }
  };

  const encrypt = (text) => safeStorage.encryptString(text).toString('base64');
  const decrypt = (secret) => safeStorage.decryptString(Buffer.from(secret, 'base64'));

  function login(source = cfg) {
    if (source.mailAccount) {
      const got = getMailLogin(source.mailAccount);
      if (!got) throw new DavError('sign-in', 0, 'The email account this calendar signs in with was removed. Connect the calendar again.');
      return got;
    }
    return { user: source.user, pass: source.password || decrypt(source.secret) };
  }
  const context = (source) => {
    const { user, pass } = login(source);
    return { auth: `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`, log };
  };

  const range = () => {
    const today = new Date();
    const day = (n) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + n);
    return { from: day(-DAYS_BACK), to: day(DAYS_AHEAD) };
  };

  // What renderers may see: never a password.
  function publicState() {
    const mail = mailAccounts().filter((a) => /zoho/i.test(`${a.provider} ${a.host}`));
    return {
      servers: SERVERS,
      connected: !!cfg.connected,
      server: cfg.server || null,
      user: cfg.connected ? (cfg.mailAccount ? (mailAccounts().find((a) => a.id === cfg.mailAccount) || {}).user || '' : cfg.user) : null,
      calendars: (cfg.calendars || []).map((c) => ({ url: c.url, name: c.name, color: c.color, readOnly: !!c.readOnly, show: c.show !== false })),
      writeTo: cfg.writeTo || null,
      mailAccounts: mail.map((a) => ({ id: a.id, label: a.label, user: a.user })),
      canStore: safeStorage.isEncryptionAvailable(),
      ...status,
    };
  }

  const uidFor = (ev) => `tiny-${ev.id}@tiny-display`;

  async function pushNew(ctx, ev, cal) {
    const uid = uidFor(ev);
    const href = `${cal.url}${encodeURIComponent(uid)}.ics`;
    const r = await dav(ctx, 'PUT', href, { body: buildIcs(ev, uid), type: 'text/calendar; charset=utf-8', headers: { 'If-None-Match': '*' } });
    // 412: it is already there (an earlier attempt got through but its answer was lost).
    if (![200, 201, 204, 412].includes(r.status)) throw new DavError('add event', r.status, `Could not add "${ev.title}" to the online calendar (HTTP ${r.status}).`);
    shadow[ev.id] = { uid, href, cal: cal.url, hash: hashOf(ev), fields: fieldsOf(ev), locked: false, fresh: Date.now() };
  }

  async function pushEdit(ctx, ev, seen, notes) {
    const got = await dav(ctx, 'GET', seen.href);
    if (got.status === 404) return; // deleted online meanwhile: the pull removes it here too
    if (got.status !== 200) throw new DavError('change event', got.status, `Could not open "${ev.title}" on the online calendar (HTTP ${got.status}).`);
    const edited = editIcs(got.text, ev, seen.fields, range());
    if (!edited) {
      notes.push(`"${seen.fields.title}" was also changed in the online calendar, so that version was kept.`);
      return;
    }
    const put = (headers) => dav(ctx, 'PUT', seen.href, { body: edited, type: 'text/calendar; charset=utf-8', headers });
    let r = await put(got.etag ? { 'If-Match': got.etag } : {});
    if (r.status === 412) r = await put({}); // content was compared a moment ago; some servers hand out unstable ETags
    if (![200, 201, 204].includes(r.status)) throw new DavError('change event', r.status, `Could not change "${ev.title}" on the online calendar (HTTP ${r.status}).`);
    shadow[ev.id] = { ...seen, hash: hashOf(ev), fields: fieldsOf(ev) };
  }

  async function pushDelete(ctx, seen) {
    const r = await dav(ctx, 'DELETE', seen.href);
    if (![200, 202, 204, 404, 410].includes(r.status)) throw new DavError('delete event', r.status, `Could not delete "${seen.fields.title}" from the online calendar (HTTP ${r.status}).`);
  }

  // The local changes waiting to be sent.
  function plan(local) {
    const ids = new Set(local.map((e) => e.id));
    return {
      gone: Object.keys(shadow).filter((id) => !ids.has(id)),
      edited: local.filter((e) => shadow[e.id] && shadow[e.id].hash !== hashOf(e)),
      added: local.filter((e) => !shadow[e.id] && !e.remote && e.title && /^\d{4}-\d\d-\d\d$/.test(e.date || '')),
    };
  }

  async function sync(reason = 'timer') {
    if (!cfg.connected) return;
    if (running) {
      again = true;
      return;
    }
    const before = JSON.stringify(readEvents());
    const local = JSON.parse(before);
    const todo = plan(local);
    const pending = todo.gone.length + todo.edited.length + todo.added.length;
    if (reason === 'local' && !pending) return; // our own write, or nothing that concerns the server

    running = true;
    status = { ...status, syncing: true };
    onChange();
    const notes = [];
    let error = null;
    try {
      const ctx = context();
      const calendars = cfg.calendars || [];
      const target = calendars.find((c) => c.url === cfg.writeTo && !c.readOnly) || calendars.find((c) => !c.readOnly);

      // ---- push: deletions, edits, additions ----
      const lockedGone = todo.gone.filter((id) => shadow[id].locked);
      const deletable = todo.gone.filter((id) => !shadow[id].locked);
      const wiped = todo.gone.length > MAX_DELETES; // counts locked ones too: a real deletion never includes those
      if (wiped) {
        notes.push(`${todo.gone.length} events disappeared from this device at once. That looks like a mistake, so nothing was deleted online and they were put back.`);
      } else {
        for (const id of deletable) {
          await pushDelete(ctx, shadow[id]);
          delete shadow[id];
        }
      }
      const lockedEdits = todo.edited.filter((e) => shadow[e.id].locked);
      if ((lockedGone.length && !wiped) || lockedEdits.length) notes.push('Repeating, multi-day and read-only events can only be changed in the online calendar, so that change was undone.');
      for (const ev of todo.edited) if (!shadow[ev.id].locked) await pushEdit(ctx, ev, shadow[ev.id], notes);
      if (todo.added.length && !target) notes.push('New events could not be sent: none of the calendars can be written to.');
      else for (const ev of todo.added) await pushNew(ctx, ev, target);
      writeJson(shadowFile, shadow);

      // ---- pull ----
      const win = range();
      const known = new Map(); // "uid|rid|part" -> the id that event already has here
      for (const ev of local) {
        const r = ev.remote;
        if (r) known.set(`${r.uid}|${r.rid || ''}|${r.part || 0}`, ev.id);
        else if (shadow[ev.id]) known.set(`${shadow[ev.id].uid}||0`, ev.id);
      }
      const events = [];
      const nextShadow = {};
      const seenUids = new Set();
      const sameRepeat = new Set();
      let index = 0;
      for (const cal of calendars) {
        const color = cal.color || PALETTE[index++ % PALETTE.length];
        if (cal.show === false) continue;
        for (const obj of await fetchObjects(ctx, cal, win)) {
          for (const occ of occurrences(obj.data, win)) {
            const key = `${occ.uid}|${occ.rid}|${occ.part}`;
            const id = known.get(key) || `z${sha(`${cal.url}|${key}`).slice(0, 9)}`;
            if (nextShadow[id]) continue;
            // A series that was split in two (Google does this when "this and following"
            // is edited) can arrive as two overlapping series: show each occurrence once.
            if (occ.recurring) {
              const same = `${occ.title}|${occ.date}|${occ.start || ''}|${occ.end || ''}`;
              if (sameRepeat.has(same)) continue;
              sameRepeat.add(same);
            }
            const locked = occ.recurring || occ.multi || !!cal.readOnly;
            const ev = { id, title: occ.title, date: occ.date, ...(occ.start ? { start: occ.start } : {}), ...(occ.end ? { end: occ.end } : {}), color };
            ev.remote = { uid: occ.uid, ...(occ.rid ? { rid: occ.rid } : {}), ...(occ.part ? { part: occ.part } : {}), calendar: cal.name };
            if (locked) ev.locked = true;
            if (occ.recurring) ev.repeats = true;
            events.push(ev);
            nextShadow[id] = { uid: occ.uid, href: obj.href, cal: cal.url, hash: hashOf(ev), fields: fieldsOf(ev), locked };
            seenUids.add(occ.uid);
          }
        }
      }
      for (const ev of local) {
        const sh = shadow[ev.id];
        if (sh && sh.fresh && !seenUids.has(sh.uid) && !nextShadow[ev.id]) {
          // Sent, but the server does not list it (yet).
          const outside = ev.date < ymd(win.from) || ev.date > ymd(win.to);
          if (outside) {
            notes.push(`"${ev.title}" was added to the online calendar. It is outside the dates shown here (two months back to a year ahead).`);
          } else if (Date.now() - sh.fresh < FRESH_MS) {
            events.push({ ...ev, remote: { uid: sh.uid, calendar: (calendars.find((c) => c.url === sh.cal) || {}).name || '' } });
            nextShadow[ev.id] = sh;
          } else {
            notes.push(`"${ev.title}" was sent, but the online calendar does not list it.`);
          }
        } else if (!sh && !ev.remote && !nextShadow[ev.id]) {
          events.push(ev); // could not be sent yet: stays here and is retried
        }
      }
      events.sort((a, b) => (a.date + (a.start || '')).localeCompare(b.date + (b.start || '')));

      if (JSON.stringify(readEvents()) !== before) {
        again = true; // something changed here while talking to the server: go round again
      } else {
        shadow = nextShadow;
        writeJson(shadowFile, shadow);
        if (JSON.stringify(events) !== before) writeEvents(events);
        status.count = events.length;
      }
    } catch (err) {
      error = explain(err);
      log(`sync failed: ${error}`);
      try {
        writeJson(shadowFile, shadow);
      } catch {
        /* keep going */
      }
    }
    running = false;
    status = { ...status, syncing: false, error, notes: notes.length ? notes : error ? status.notes : [], lastSync: error ? status.lastSync : new Date().toISOString() };
    onChange();
    if (again) {
      again = false;
      setTimeout(() => sync('retry'), 300);
    }
  }

  function schedule() {
    clearInterval(timer);
    if (cfg.connected) timer = setInterval(() => sync('timer'), SYNC_MINUTES * 60000);
  }

  // Sign in, find the calendars, and from then on mirror them.
  async function connect(input) {
    try {
      if (!safeStorage.isEncryptionAvailable() && !input.mailAccount) return { ok: false, error: 'Secure password storage is not available on this device.' };
      const preset = SERVERS[input.provider] || SERVERS.zoho;
      const server = String(preset.url || input.server || '').trim().replace(/\/+$/, '');
      if (!/^https?:\/\//i.test(server)) return { ok: false, error: 'Enter the calendar server address, starting with https://' };
      const source = input.mailAccount ? { mailAccount: input.mailAccount } : { user: String(input.user || '').trim(), password: input.password };
      if (!source.mailAccount && (!source.user || !source.password)) return { ok: false, error: 'Enter the email address and the app password.' };
      const ctx = context(source);
      log(`connect to ${server}`);
      const found = input.calendar ? await calendarAt(ctx, server, input.calendar) : await discover(ctx, server);
      if (!found.length) return { ok: false, error: 'Signed in, but the account has no calendars that sync. In Zoho Calendar, check Settings → Calendar → Synchronize → CalDAV.' };

      // The online calendar becomes the source of truth: whatever was only on
      // this PC is set aside in a backup file rather than uploaded.
      const existing = readEvents();
      const leftovers = existing.filter((e) => !e.remote);
      if (leftovers.length) {
        const d = new Date();
        writeJson(path.join(dataDir, `events.backup-${ymd(d)}-${pad(d.getHours())}${pad(d.getMinutes())}.json`), leftovers);
      }
      if (existing.length) writeEvents([]);
      shadow = {};
      writeJson(shadowFile, shadow);
      cfg = {
        connected: true,
        provider: SERVERS[input.provider] ? input.provider : 'zoho',
        server,
        ...(source.mailAccount ? { mailAccount: source.mailAccount } : { user: source.user, secret: encrypt(source.password) }),
        calendars: found.map((c) => ({ ...c, show: true })),
        writeTo: (found.find((c) => !c.readOnly) || {}).url || null,
      };
      writeJson(cfgFile, cfg);
      status = { syncing: false, error: null, lastSync: null, notes: [], count: 0 };
      schedule();
      await sync('connect');
      return { ok: !status.error, error: status.error, calendars: found.length, events: status.count, setAside: leftovers.length };
    } catch (err) {
      log(`connect failed: ${explain(err)}`);
      return { ok: false, error: explain(err) };
    }
  }

  // Stop syncing. What is on the display stays, as plain local events.
  function disconnect() {
    cfg = { connected: false };
    writeJson(cfgFile, cfg);
    shadow = {};
    writeJson(shadowFile, shadow);
    clearInterval(timer);
    const kept = readEvents().map(({ remote, locked, ...rest }) => rest);
    writeEvents(kept);
    status = { syncing: false, error: null, lastSync: null, notes: [], count: kept.length };
    onChange();
  }

  // Which calendars are shown, and which one receives new events.
  function configure(patch) {
    if (!cfg.connected) return;
    if (patch.show && typeof patch.show === 'object') {
      for (const c of cfg.calendars) if (c.url in patch.show) c.show = !!patch.show[c.url];
    }
    if (patch.writeTo && cfg.calendars.some((c) => c.url === patch.writeTo && !c.readOnly)) cfg.writeTo = patch.writeTo;
    writeJson(cfgFile, cfg);
    onChange();
    sync('settings');
  }

  return {
    publicState,
    connect,
    disconnect,
    configure,
    sync,
    // Called whenever events.json changes on this PC.
    localChanged() {
      if (!cfg.connected) return;
      clearTimeout(localTimer);
      localTimer = setTimeout(() => sync('local'), 1500);
    },
    start() {
      cfg = readJson(cfgFile, { connected: false });
      shadow = readJson(shadowFile, {});
      if (cfg.connected) {
        schedule();
        sync('start');
      }
    },
    stop() {
      clearInterval(timer);
      clearTimeout(localTimer);
    },
  };
}

module.exports = { create, SERVERS, parseXml, occurrences, buildIcs, editIcs, discover, explain };
