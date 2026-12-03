// Voice commands: runs the microphone listener (voice/listener.py), decides
// which utterances are addressed to the dashboard (wake word or push-to-talk),
// asks a language model to turn the messy spoken sentence into structured
// actions, and carries them out. Speech recognition is always local; the
// "understanding" step uses Ollama (local) or OpenRouter (cloud), per settings.
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const PAGES = ['home', 'todo', 'schedule', 'claude', 'system', 'mail'];
const EVENT_COLORS = ['#6ea8fe', '#e8a15b', '#e2748a', '#7fd1a6', '#b79cf2'];
const ARM_MS = 12000; // how long push-to-talk / a bare wake word waits for the command
const FILLERS = new Set(['um', 'uh', 'er', 'ok', 'okay', 'so', 'and', 'well', 'oh', 'yeah']);

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const words = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9']+/g, ' ').trim().split(' ').filter(Boolean);

// If the utterance starts with the wake word, return what follows it
// (possibly an empty string); otherwise null. Tolerates fillers and a
// stuttered wake word ("um, hey, hey add milk").
function afterWake(text, wake) {
  // Compare letters only, so "Yo Todo" matches "Yo, to-do" and "yotodo".
  // Longer wake phrases also tolerate a few wrong letters ("yo toto"),
  // because speech recognition rarely spells an invented name the same way twice.
  const letters = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '');
  const target = letters(wake);
  if (!target) return null;
  const slack = target.length < 5 ? 0 : Math.floor(target.length * 0.3);
  const parts = String(text).trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < parts.length && (FILLERS.has(letters(parts[i])) || !letters(parts[i]))) i++;

  let end = -1;
  let best = slack + 1;
  let joined = '';
  for (let k = i; k < parts.length && k < i + words(wake).length + 3; k++) {
    joined += letters(parts[k]);
    if (joined.length > target.length + slack + 2) break;
    const d = editDistance(joined, target);
    if (d < best) {
      best = d;
      end = k + 1;
    }
  }
  if (end < 0) return null;
  const rest = parts.slice(end).join(' ').replace(/^[\s,.:;!-]+/, '');
  const again = afterWake(rest, wake); // a stuttered wake word: "hey, hey, add..."
  return again !== null ? again : rest;
}

function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const keep = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = keep;
    }
  }
  return row[b.length];
}

// True when what was said ends with a cancel phrase ("... no, stop listening").
function endsWithCancel(text, phrase) {
  const said = words(text).join(' ');
  return [phrase, 'never mind', 'nevermind', 'cancel that'].some((p) => {
    const want = words(p).join(' ');
    return want && (said === want || said.endsWith(` ${want}`));
  });
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

// Small language models are unreliable at date arithmetic ("next Tuesday"),
// so the model also reports the date phrase as spoken and we resolve the
// common forms here. Returns 'YYYY-MM-DD', or null if the phrase is not one
// we recognise (the model's own date is used then).
function resolveDate(phrase, now) {
  const t = String(phrase || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const at = (offset) => ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset));
  if (/\bday after tomorrow\b/.test(t)) return at(2);
  if (/\btomorrow\b/.test(t)) return at(1);
  if (/\b(today|tonight|this (morning|afternoon|evening))\b/.test(t)) return at(0);

  const month = MONTHS.findIndex((m) => new RegExp(`\\b${m.slice(0, 3)}[a-z]*\\b`).test(t) && t.includes(m.slice(0, 3)));
  const dayNum = (/\b(\d{1,2})(st|nd|rd|th)?\b/.exec(t) || [])[1];
  if (month >= 0 && dayNum) {
    let d = new Date(now.getFullYear(), month, Number(dayNum));
    if (d < new Date(now.getFullYear(), now.getMonth(), now.getDate())) d = new Date(now.getFullYear() + 1, month, Number(dayNum));
    return ymd(d);
  }
  const weekday = WEEKDAYS.findIndex((w) => new RegExp(`\\b${w.slice(0, 3)}[a-z]*\\b`).test(t));
  if (weekday >= 0) {
    let ahead = (weekday - now.getDay() + 7) % 7;
    if (ahead === 0) ahead = 7; // "Friday" said on a Friday means the next one
    return at(ahead);
  }
  if (dayNum && Number(dayNum) >= 1 && Number(dayNum) <= 31) {
    for (let i = 0; i < 62; i++) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
      if (d.getDate() === Number(dayNum)) return ymd(d);
    }
  }
  return null;
}

function buildPrompt(now, todos, themes, events = []) {
  const upcoming = events
    .filter((e) => e.date >= ymd(now))
    .sort((a, b) => (a.date + (a.start || '')).localeCompare(b.date + (b.start || '')))
    .slice(0, 25)
    .map((e) => `- ${e.title} (${e.date}${e.start ? ` ${e.start}` : ''})`)
    .join('\n') || '(none)';
  const days = [];
  for (let i = 0; i < 35; i++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
    const tag = i === 0 ? ' (today)' : i === 1 ? ' (tomorrow)' : '';
    days.push(`${d.toLocaleDateString('en-US', { weekday: 'short' })} ${ymd(d)}${tag}`);
  }
  const open = todos.filter((t) => !t.done).map((t) => `- ${t.text}`).slice(0, 25).join('\n') || '(none)';
  return `You turn a spoken request into actions for a personal desk dashboard (to-do list and calendar).

The text comes from speech recognition of casual speech. Expect stutters, repeated words, false starts, filler words, small mis-hearings, and self-corrections ("on the 21st, no wait, the 22nd" means the 22nd). Work out what the person meant, not what they literally said.

Reply with JSON only: {"actions": [ ... ]}. Each action is one of:
- {"type":"add_event","title":"...","date_text":"...","date":"YYYY-MM-DD","start":"HH:MM","end":"HH:MM"}  date_text is the day as the person finally meant it, in their words ("the 22nd", "next tuesday", "tomorrow", "december 3"); start/end are 24-hour; use null for start when no time was given (all-day), null for end when not given
- {"type":"remove_event","title":"...","date_text":"..."}  delete / cancel / remove an existing calendar event; title is what the person called it, date_text is the day if they said one, else ""
- {"type":"add_todo","text":"..."}
- {"type":"complete_todo","text":"..."}  text of the matching open to-do
- {"type":"show_page","page":"..."}  one of: ${PAGES.join(', ')}
- {"type":"set_theme","theme":"..."}  one of: ${themes.join(', ')}
- {"type":"undo"}  undo the last voice command
- {"type":"none","reason":"..."}  if this is not a request for the dashboard, or is too unclear to act on

Rules:
- Use add_event only when the person actually said a day or a time. "Remind me to ..." or "I need to ..." with no day and no time is add_todo.
- Titles and to-do text: short, clean, capitalised, no filler ("Therapist appointment", "Buy milk").
- Dates: pick from the calendar below. A bare day number ("the 22nd") means the next date with that day number on or after today.
- Times: "11:30" with no am/pm means 11:30. For 1 to 6 with no am/pm, assume afternoon (13:00-18:00). "noon" is 12:00.
- Several requests in one sentence give several actions. Never invent details that were not said.

Now: ${now.toLocaleDateString('en-US', { weekday: 'long' })} ${ymd(now)} ${pad(now.getHours())}:${pad(now.getMinutes())}
Calendar: ${days.join(', ')}
Upcoming events:
${upcoming}
Open to-dos:
${open}`;
}

const ACTION_SCHEMA = {
  type: 'object',
  properties: {
    actions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['add_event', 'remove_event', 'add_todo', 'complete_todo', 'show_page', 'set_theme', 'undo', 'none'] },
          title: { type: 'string' },
          date_text: { type: 'string' },
          date: { type: 'string' },
          start: { type: ['string', 'null'] },
          end: { type: ['string', 'null'] },
          text: { type: 'string' },
          page: { type: 'string' },
          theme: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['type'],
      },
    },
  },
  required: ['actions'],
};

function parseJson(text) {
  const s = String(text || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('The model did not return JSON.');
  return JSON.parse(s.slice(a, b + 1));
}

function create({ root, dataDir, safeStorage, getSettings, themes, navigate, selectDate, setTheme, onState, onSound = () => {}, onLevel = () => {} }) {
  const python = process.platform === 'win32' ? path.join(root, '.venv', 'Scripts', 'python.exe') : path.join(root, '.venv', 'bin', 'python');
  const script = path.join(root, 'voice', 'listener.py');
  const secretFile = path.join(dataDir, 'voice-secret.json');
  const logFile = path.join(dataDir, 'voice-log.json');
  const file = (name) => path.join(dataDir, `${name}.json`);
  const read = (name, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(file(name), 'utf8'));
    } catch {
      return fallback;
    }
  };
  const write = (name, value) => {
    fs.writeFileSync(`${file(name)}.tmp`, JSON.stringify(value, null, 2));
    fs.renameSync(`${file(name)}.tmp`, file(name));
  };

  let child = null;
  let wantRunning = false;
  let armedUntil = 0;
  let undo = null; // snapshot taken before the last voice command changed anything
  let busy = false;
  let awakeId = null; // utterance in which the wake word was heard
  let acceptedId = null; // utterance already confirmed (sound + "working")
  const commandIds = new Set(); // utterances spoken while armed: commands without a wake word
  const cancelledIds = new Set();
  const doneIds = new Set(); // utterances whose final transcript has arrived: nothing more will follow
  let awakeTimer = null;
  let log = [];
  try {
    log = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  } catch {
    log = [];
  }

  const state = { status: 'off', device: '', error: '', hearing: false, armed: false, awake: false, live: '', heard: '', result: null };
  const cfg = () => getSettings().voice || {};
  const push = (patch) => {
    Object.assign(state, patch, { armed: Date.now() < armedUntil, awake: awakeId !== null });
    onState();
  };

  const hasKey = () => fs.existsSync(secretFile);
  function setKey(key) {
    const clean = String(key || '').trim();
    if (!clean) {
      fs.rmSync(secretFile, { force: true });
    } else {
      if (!safeStorage.isEncryptionAvailable()) return false;
      fs.writeFileSync(secretFile, JSON.stringify({ openrouter: safeStorage.encryptString(clean).toString('base64') }));
    }
    onState();
    return true;
  }
  const getKey = () => safeStorage.decryptString(Buffer.from(JSON.parse(fs.readFileSync(secretFile, 'utf8')).openrouter, 'base64'));

  // ---------- understanding ----------

  async function understand(text) {
    const c = cfg();
    const messages = [
      { role: 'system', content: buildPrompt(new Date(), read('todos', []), themes.map((t) => t.id), read('events', [])) },
      { role: 'user', content: text },
    ];
    if (c.provider === 'openrouter') {
      if (!hasKey()) throw new Error('No OpenRouter key saved. Add it in Settings > Voice.');
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${getKey()}`, 'Content-Type': 'application/json', 'X-Title': 'WingMon' },
        body: JSON.stringify({ model: c.openrouterModel || 'openrouter/auto', messages, temperature: 0, response_format: { type: 'json_object' } }),
        signal: AbortSignal.timeout(60000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`OpenRouter: ${(body.error && body.error.message) || res.status}`);
      return parseJson(body.choices[0].message.content);
    }
    let res;
    try {
      res = await fetch('http://127.0.0.1:11434/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: c.ollamaModel || 'qwen2.5:7b',
          messages,
          stream: false,
          format: ACTION_SCHEMA,
          options: { temperature: 0, num_ctx: 4096 },
          keep_alive: '15m',
        }),
        signal: AbortSignal.timeout(90000),
      });
    } catch (err) {
      throw new Error(err.name === 'TimeoutError' ? 'Ollama took too long to answer.' : 'Could not reach Ollama. Is it running?');
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Ollama: ${body.error || res.status}`);
    return parseJson(body.message.content);
  }

  // ---------- doing ----------

  const fmtDate = (s) => new Date(`${s}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  const fmtTime = (hm) => {
    const [h, m] = hm.split(':').map(Number);
    return new Date(2000, 0, 1, h, m).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  };
  const validTime = (t) => typeof t === 'string' && /^([01]?\d|2[0-3]):[0-5]\d$/.test(t);
  const normTime = (t) => (validTime(t) ? t.split(':').map((x, i) => (i === 0 ? pad(Number(x)) : x)).join(':') : null);

  function findTodo(todos, text) {
    const want = new Set(words(text));
    let best = null;
    let bestScore = 0;
    const consider = (item) => {
      if (item.done) return;
      const have = words(item.text);
      const hit = have.filter((w) => want.has(w)).length;
      const score = hit / Math.max(1, Math.min(have.length, want.size));
      if (score > bestScore) {
        best = item;
        bestScore = score;
      }
    };
    for (const t of todos) {
      consider(t);
      for (const c of t.children || []) consider(c);
    }
    return bestScore >= 0.5 ? best : null;
  }

  // True when the date phrase the model reported was really in what was said.
  // Guards against the model inventing a day for a plain reminder.
  function dateWasSaid(dateText, command) {
    const strip = (w) => w.replace(/(st|nd|rd|th)$/, '');
    const said = new Set(words(command).map(strip));
    return words(dateText).map(strip).some((w) => !['the', 'next', 'this', 'on', 'of'].includes(w) && said.has(w));
  }

  function execute(actions, command) {
    // Events are undone one by one rather than by restoring an old copy of the list:
    // with an online calendar connected, the list may have changed in between.
    const snapshot = { todos: read('todos', []), theme: getSettings().theme, addedEvents: [], removedEvents: [] };
    const done = [];
    let changed = false;
    for (const raw of Array.isArray(actions) ? actions.slice(0, 6) : []) {
      let a = raw;
      if (a.type === 'add_event' && !normTime(a.start) && !dateWasSaid(a.date_text, command)) {
        a = { type: 'add_todo', text: a.title }; // no day and no time were spoken: it is a to-do
      }
      if (a.type === 'add_event') {
        const modelDate = /^\d{4}-\d\d-\d\d$/.test(a.date || '') && !Number.isNaN(new Date(`${a.date}T12:00:00`).getTime()) ? a.date : null;
        const date = resolveDate(a.date_text, new Date()) || modelDate;
        const title = String(a.title || '').trim();
        if (!date || !title) {
          done.push({ ok: false, text: 'Could not work out the date for that event' });
          continue;
        }
        const start = normTime(a.start);
        let end = normTime(a.end);
        if (start && !end) {
          const [h, m] = start.split(':').map(Number);
          end = h < 23 ? `${pad(h + 1)}:${pad(m)}` : null;
        }
        const events = read('events', []);
        const id = Math.random().toString(36).slice(2, 9);
        snapshot.addedEvents.push(id);
        events.push({ id, title, date, ...(start ? { start } : {}), ...(end ? { end } : {}), color: EVENT_COLORS[events.length % EVENT_COLORS.length], source: 'voice' });
        write('events', events);
        changed = true;
        navigate('schedule');
        selectDate(date);
        done.push({ ok: true, text: `Added: ${title} · ${fmtDate(date)}${start ? ` · ${fmtTime(start)}` : ''}` });
      } else if (a.type === 'remove_event') {
        const events = read('events', []);
        const today = ymd(new Date());
        const date = resolveDate(a.date_text, new Date());
        const want = words(a.title).filter((w) => !['my', 'the', 'a', 'an', 'appointment', 'meeting', 'event'].includes(w));
        // Best match: upcoming events sharing the most title words, on that day if one was given.
        let best = null;
        let bestScore = 0;
        for (const ev of events) {
          if (ev.date < today || (date && ev.date !== date)) continue;
          const have = new Set(words(ev.title));
          const score = want.length ? want.filter((w) => have.has(w)).length / want.length : date ? 0.6 : 0;
          // On a tie, prefer one that can actually be removed from here.
          if (score > bestScore || (score === bestScore && best && best.locked && !ev.locked)) {
            best = ev;
            bestScore = score;
          }
        }
        if (!best || bestScore < 0.5) {
          done.push({ ok: false, text: `No upcoming event matching "${String(a.title || '').slice(0, 40)}"` });
          continue;
        }
        if (best.locked) {
          done.push({ ok: false, text: `"${best.title.slice(0, 30)}" ${best.repeats ? 'repeats' : 'is read-only'}: change it in the online calendar` });
          continue;
        }
        snapshot.removedEvents.push(best);
        write('events', events.filter((ev) => ev !== best));
        changed = true;
        navigate('schedule');
        selectDate(best.date);
        done.push({ ok: true, text: `Removed: ${best.title} · ${fmtDate(best.date)}` });
      } else if (a.type === 'add_todo') {
        const text = String(a.text || '').trim();
        if (!text) continue;
        const todos = read('todos', []);
        todos.push({ id: Math.random().toString(36).slice(2, 9), text, done: false, children: [] });
        write('todos', todos);
        changed = true;
        navigate('todo');
        done.push({ ok: true, text: `To-do added: ${text}` });
      } else if (a.type === 'complete_todo') {
        const todos = read('todos', []);
        const match = findTodo(todos, a.text);
        if (!match) {
          done.push({ ok: false, text: `No open to-do matching "${String(a.text || '').slice(0, 40)}"` });
          continue;
        }
        match.done = true;
        write('todos', todos);
        changed = true;
        navigate('todo');
        done.push({ ok: true, text: `Done: ${match.text}` });
      } else if (a.type === 'show_page' && PAGES.includes(a.page)) {
        navigate(a.page);
        done.push({ ok: true, text: `Showing ${a.page}` });
      } else if (a.type === 'set_theme' && themes.some((t) => t.id === a.theme)) {
        setTheme(a.theme);
        changed = true;
        done.push({ ok: true, text: `Theme: ${themes.find((t) => t.id === a.theme).name}` });
      } else if (a.type === 'undo') {
        if (!undo) {
          done.push({ ok: false, text: 'Nothing to undo' });
          continue;
        }
        write('todos', undo.todos);
        if (undo.addedEvents.length || undo.removedEvents.length) {
          const events = read('events', []).filter((ev) => !undo.addedEvents.includes(ev.id));
          // Brought back as new events (a fresh id, no link to the online copy that was deleted).
          for (const { remote, locked, repeats, ...ev } of undo.removedEvents) events.push({ ...ev, id: Math.random().toString(36).slice(2, 9) });
          write('events', events);
        }
        if (undo.theme !== getSettings().theme) setTheme(undo.theme);
        undo = null;
        done.push({ ok: true, text: 'Undid the last voice command' });
        return done; // do not snapshot the undo itself
      } else if (a.type === 'none') {
        done.push({ ok: false, text: a.reason ? `No action: ${String(a.reason).slice(0, 70)}` : 'Not a command' });
      }
    }
    if (changed) undo = snapshot;
    return done;
  }

  async function run(command, source) {
    if (busy) return null;
    busy = true;
    push({ status: 'thinking', heard: command, result: null });
    let result;
    try {
      const parsed = await understand(command);
      const done = execute(parsed.actions, command);
      result = done.length
        ? { ok: done.some((d) => d.ok), text: done.map((d) => d.text).join('  ·  ') }
        : { ok: false, text: 'Not sure what to do with that' };
    } catch (err) {
      result = { ok: false, text: String(err.message || err).slice(0, 120) };
    }
    busy = false;
    result.at = Date.now();
    log.unshift({ at: new Date().toISOString(), heard: command, result: result.text, ok: result.ok, source });
    log = log.slice(0, 20);
    fs.writeFileSync(logFile, JSON.stringify(log, null, 2));
    push({ status: child ? 'listening' : 'off', live: '', result });
    return result;
  }

  // ---------- deciding what is addressed to us ----------
  // Utterances are numbered by the listener. Two things can make one a command:
  // the wake word at its start (spotted early by the quick transcript), or it
  // being spoken while "armed" (after a bare wake word, or push-to-talk).

  const wakeWord = () => cfg().wake || 'hey';

  // Messages to the listener process, so it transcribes commands before ordinary speech.
  const tell = (line) => {
    try {
      if (child && child.stdin && child.stdin.writable) child.stdin.write(`${line}\n`);
    } catch {
      /* the listener is restarting */
    }
  };
  function setArmed(ms) {
    armedUntil = ms ? Date.now() + ms : 0;
    tell(`arm ${ms / 1000}`);
  }
  const isCommand = (id) => commandIds.has(id) || awakeId === id;

  // Timing diagnostics (settings.voice.debug): one line per listener event in
  // data/voice-debug.log. For speech that is not a command it records only the
  // first two words, enough to see how the wake word was misheard.
  const debugFile = path.join(dataDir, 'voice-debug.log');
  function debug(kind, id, info) {
    if (!cfg().debug) return;
    try {
      if (fs.existsSync(debugFile) && fs.statSync(debugFile).size > 200000) fs.rmSync(debugFile);
      const t = new Date();
      const clock = `${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}.${String(t.getMilliseconds()).padStart(3, '0')}`;
      fs.appendFileSync(debugFile, `${clock} #${id ?? '-'} ${kind} ${info}\n`);
    } catch {
      /* diagnostics must never break voice */
    }
  }
  const firstWords = (text) => `${words(text).slice(0, 2).join(' ')} (${words(text).length} words)`;

  function litTimeout() {
    clearTimeout(awakeTimer);
    awakeTimer = setTimeout(() => {
      awakeId = null;
      acceptedId = null;
      push({ status: child ? 'listening' : 'off', live: '' });
    }, 45000); // never stay lit if a transcript somehow fails to arrive
  }

  // "Stop listening" lets go of everything: the utterance it was said in, and
  // any other one that had the display lit.
  function cancel(id) {
    for (const lit of [id, awakeId, acceptedId]) if (lit != null && !doneIds.has(lit)) cancelledIds.add(lit);
    awakeId = null;
    acceptedId = null;
    commandIds.delete(id);
    clearTimeout(awakeTimer);
    setArmed(0);
    onSound('cancel');
    push({ status: child ? 'listening' : 'off', live: '', result: { ok: false, text: 'Cancelled', at: Date.now() } });
  }

  function onSpeechStart(id) {
    if (Date.now() < armedUntil) commandIds.add(id);
  }

  // Quick transcript of the utterance so far, refreshed about once a second:
  // spots the wake word while the person is still talking and feeds the subtitles.
  function onPartial(text, id) {
    // A quick look can arrive after the utterance is finished and dealt with.
    // Acting on it then would light the display with nothing left to turn it off.
    if (cancelledIds.has(id) || doneIds.has(id)) return;
    // While lit, the cancel phrase works in any utterance, command or not.
    if (!isCommand(id) && (awakeId !== null || acceptedId !== null) && !busy
      && endsWithCancel(text, cfg().cancel || 'stop listening')) {
      cancel(id);
      return;
    }
    if (!isCommand(id) && !busy && afterWake(text, wakeWord()) !== null) {
      awakeId = id;
      tell(`wake ${id}`);
      litTimeout();
      onSound('wake');
      push({ result: null, heard: '' });
    }
    if (isCommand(id)) {
      const stripped = afterWake(text, wakeWord());
      const live = stripped !== null ? stripped : text;
      if (endsWithCancel(live, cfg().cancel || 'stop listening')) {
        cancel(id);
        return;
      }
      push({ live });
    } else if (cfg().subtitles === 'always') {
      push({ live: text });
    }
  }

  // The person stopped talking. If this was a command, confirm right away
  // rather than waiting the few seconds the accurate transcript takes.
  function onSpeechEnd(id, seconds) {
    if (cancelledIds.has(id) || !isCommand(id) || busy) {
      if (cfg().subtitles === 'always' && !isCommand(id)) push({ live: '' });
      return;
    }
    if (seconds >= 2 || (commandIds.has(id) && seconds >= 0.8)) {
      acceptedId = id;
      setArmed(0);
      litTimeout();
      onSound('accept');
      push({ status: 'thinking', heard: state.live || '', result: null });
    } else if (awakeId === id) {
      // Just the wake word, then a pause: stay lit and take the next sentence.
      setArmed(ARM_MS);
      push({ live: '' });
      setTimeout(() => push({}), ARM_MS + 100);
    }
  }

  // The accurate transcript of a finished utterance.
  function onTranscript(heardText, id, seconds) {
    // Nobody speaks more than about five words a second. A transcript far
    // longer than the time spoken is the model making things up from a short
    // clip, so keep only the wake word (if it is there) and drop the rest.
    let text = heardText;
    doneIds.add(id);
    if (doneIds.size > 200) doneIds.delete(doneIds.values().next().value);
    if (seconds > 0 && words(text).length > seconds * 5 + 2) {
      text = afterWake(text, wakeWord()) !== null ? wakeWord() : '';
    }
    const wasAwake = awakeId === id;
    const wasAccepted = acceptedId === id;
    if (wasAwake) awakeId = null;
    if (wasAccepted) acceptedId = null;
    const wasArmed = commandIds.delete(id);
    if (cancelledIds.delete(id)) return;
    const missed = () => push({ status: child ? 'listening' : 'off', live: '', result: { ok: false, text: "Didn't catch that", at: Date.now() } });

    if (!text.trim()) {
      if (wasAccepted) missed(); // otherwise a cough or click: ignore, keep any armed window
      return;
    }
    const stripped = afterWake(text, wakeWord());
    const rest = wasArmed ? (stripped !== null ? stripped : text.trim()) : stripped;
    if (rest === null) {
      // Ordinary speech, not for us. If the quick transcript lit us up by mistake, reset.
      if (wasAwake || wasAccepted) {
        setArmed(0);
        missed();
      }
      return;
    }
    if (endsWithCancel(rest, cfg().cancel || 'stop listening')) {
      cancel(null);
      return;
    }
    if (words(rest).length < 2) {
      // Only the wake word. If a later sentence is already being handled, nothing to do;
      // otherwise make sure we are armed for the request that follows.
      if (acceptedId !== null || busy) return;
      if (Date.now() >= armedUntil) {
        setArmed(ARM_MS);
        if (!wasAwake) onSound('wake');
        setTimeout(() => push({}), ARM_MS + 100);
      }
      push({ status: 'listening', live: '', result: null });
      return;
    }
    setArmed(0);
    if (!wasAccepted) onSound('accept');
    run(rest, wasArmed ? 'after wake word' : 'wake word');
  }

  // ---------- listener process ----------

  function start() {
    wantRunning = true;
    if (child) return;
    if (!fs.existsSync(python)) {
      push({ status: 'error', error: 'Voice is not installed (.venv is missing).' });
      return;
    }
    const args = [script, '--threads', '8'];
    if (cfg().device !== '' && cfg().device != null) args.push('--device', String(cfg().device));
    args.push('--hint', wakeWord()); // helps the speech model spell the wake word
    if (process.env.TINY_VOICE_WAV) args.push('--wav', process.env.TINY_VOICE_WAV); // test mode, no microphone
    const proc = spawn(python, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child = proc;
    push({ status: 'loading', error: '', hearing: false });
    let buf = '';
    let errText = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith('{')) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.type === 'ready') push({ status: 'listening', device: msg.device, error: '' });
        else if (msg.type === 'speech') {
          debug(msg.active ? 'speech-start' : 'speech-end', msg.id, msg.active ? '' : `${msg.seconds}s spoken`);
          if (msg.active) onSpeechStart(msg.id);
          push({ hearing: !!msg.active });
          if (!msg.active) onSpeechEnd(msg.id, Number(msg.seconds) || 0);
        } else if (msg.type === 'partial') {
          const known = isCommand(msg.id);
          onPartial(String(msg.text || ''), msg.id);
          debug(msg.final ? 'quick-final' : 'quick', msg.id, `${isCommand(msg.id) ? 'COMMAND' : 'no-wake'} "${firstWords(msg.text)}"`);
          // A quick look taken after the person stopped: if it is what revealed
          // the wake word, do the end-of-speech handling we skipped earlier.
          if (msg.final && !known && isCommand(msg.id)) onSpeechEnd(msg.id, Number(msg.seconds) || 0);
        }
        else if (msg.type === 'transcript') {
          debug('transcript', msg.id, `took ${msg.took}s, wake ${afterWake(String(msg.text || ''), wakeWord()) !== null ? 'yes' : 'no'}, "${firstWords(msg.text)}"`);
          onTranscript(String(msg.text || ''), msg.id, Number(msg.seconds) || 0);
        }
        else if (msg.type === 'level') onLevel(msg);
        else if (msg.type === 'error') push(msg.fatal ? { status: 'error', error: msg.message } : { error: msg.message });
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => (errText = (errText + d).slice(-400)));
    proc.on('error', (err) => push({ status: 'error', error: err.message }));
    proc.on('exit', (code) => {
      if (child !== proc) return;
      child = null;
      if (wantRunning && code !== 0 && state.status !== 'error') push({ status: 'error', error: errText.trim().split('\n').pop() || `Listener stopped (code ${code}).` });
      else if (!wantRunning) push({ status: 'off', hearing: false });
    });
  }

  function stop() {
    wantRunning = false;
    setArmed(0);
    if (child) {
      const proc = child;
      child = null;
      proc.kill();
    }
    push({ status: 'off', hearing: false, error: '' });
  }

  return {
    start,
    stop,
    restart() {
      stop();
      if (cfg().enabled) start();
    },
    // Push-to-talk: treat the next thing said as a command, no wake word needed.
    arm() {
      if (!child) return;
      setArmed(ARM_MS);
      onSound('wake');
      push({ heard: '', result: null });
      setTimeout(() => push({}), ARM_MS + 100);
    },
    // Lit = waiting for, or in the middle of, a command.
    lit: () => Date.now() < armedUntil || awakeId !== null || acceptedId !== null,
    cancelNow() {
      if (Date.now() < armedUntil || awakeId !== null || acceptedId !== null) cancel(null);
    },
    runText: (text) => run(String(text || '').trim(), 'typed'),
    setKey,
    publicState: () => ({ ...state, armed: Date.now() < armedUntil, awake: awakeId !== null, hasKey: hasKey(), installed: fs.existsSync(python), log }),
    devices: () =>
      new Promise((resolve) => {
        if (!fs.existsSync(python)) return resolve([]);
        execFile(python, [script, '--list-devices'], { windowsHide: true, timeout: 20000 }, (err, out) => {
          try {
            resolve(JSON.parse(out));
          } catch {
            resolve([]);
          }
        });
      }),
  };
}

module.exports = { create, afterWake, endsWithCancel, resolveDate, buildPrompt, ACTION_SCHEMA, parseJson };
