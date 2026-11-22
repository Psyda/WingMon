// Watches Steam downloads without any API: Steam writes every update start,
// phase change, download rate and finish to logs/content_log.txt, and keeps
// byte counts in each game's steamapps/appmanifest_<id>.acf. This module
// tails the log, reads the manifests of games that are updating, and reports
// { active: [...], ready: [...] }. Everything here is read-only.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const POLL_MS = 2000;
const TAIL_BYTES = 400 * 1024; // how far back to read at startup
const FRESH_MS = 3 * 60000; // a "running" update is trusted only while the log is still being written
const READY_MS = 21 * 60000; // how long a finished game stays listed (the display fades it out at 20 minutes)

const stamp = (line) => {
  const m = /^\[(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\]/.exec(line);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : Date.now();
};

function createTracker() {
  const apps = new Map(); // id -> state
  let rate = 0; // bytes per second, from the log
  let rateAt = 0;

  const app = (id) => {
    if (!apps.has(id)) apps.set(id, { id, running: false, phase: '', total: 0, est: 0, readyAt: 0 });
    return apps.get(id);
  };

  function line(text) {
    const ts = stamp(text);
    let m;
    if ((m = /AppID (\d+) state changed : (.*)/.exec(text))) {
      const a = app(m[1]);
      const flags = m[2].split(',').map((s) => s.trim());
      const running = flags.includes('Update Running');
      if (running && !a.running) {
        a.readyAt = 0;
        a.est = 0;
        a.total = 0;
        a.startedAt = ts;
      }
      if (!running && a.running && flags.includes('Fully Installed') && !flags.includes('Update Required')) a.readyAt = ts;
      if (!running) a.phase = '';
      a.running = running;
    } else if ((m = /AppID (\d+) App update changed : (.*)/.exec(text))) {
      const phases = m[2].split(',').map((s) => s.trim()).filter((s) => s && s !== 'Running Update' && s !== 'None');
      app(m[1]).phase = phases.includes('Downloading') ? 'Downloading' : phases[0] || '';
    } else if ((m = /AppID (\d+) update started : download (\d+)\/(\d+)/.exec(text))) {
      const a = app(m[1]);
      a.est = Number(m[2]);
      a.total = Number(m[3]);
    } else if ((m = /AppID (\d+) update canceled/.exec(text))) {
      const a = app(m[1]);
      a.running = false;
      a.phase = '';
    } else if ((m = /Current download rate: ([\d.]+) Mbps/.exec(text))) {
      // Between two rate lines, assume the earlier rate held: gives a progress
      // estimate even if the manifest's byte count lags behind.
      if (rateAt && ts > rateAt) {
        const gained = rate * ((ts - rateAt) / 1000);
        for (const a of apps.values()) {
          if (a.running && a.phase === 'Downloading' && a.total) a.est = Math.min(a.total, a.est + gained);
        }
      }
      rate = Number(m[1]) * 125000;
      rateAt = ts;
    }
  }

  return { apps, line, rate: () => rate };
}

function readManifest(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const get = (key) => (new RegExp(`"${key}"\\s+"([^"]*)"`).exec(text) || [])[1];
    return { name: get('name'), done: Number(get('BytesDownloaded')) || 0, total: Number(get('BytesToDownload')) || 0 };
  } catch {
    return null;
  }
}

function findSteam() {
  return new Promise((resolve) => {
    const fallback = 'C:\\Program Files (x86)\\Steam';
    if (process.platform === 'darwin') {
      const dir = path.join(os.homedir(), 'Library', 'Application Support', 'Steam');
      return resolve(fs.existsSync(dir) ? dir : null);
    }
    if (process.platform !== 'win32') return resolve(null);
    execFile('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], { windowsHide: true }, (err, out) => {
      const m = !err && /SteamPath\s+REG_SZ\s+(.+)/.exec(out);
      const dir = m ? m[1].trim().replace(/\//g, '\\') : fallback;
      resolve(fs.existsSync(dir) ? dir : null);
    });
  });
}

function libraries(steamDir) {
  const dirs = new Set([steamDir]);
  try {
    const text = fs.readFileSync(path.join(steamDir, 'steamapps', 'libraryfolders.vdf'), 'utf8');
    for (const m of text.matchAll(/"path"\s+"([^"]+)"/g)) dirs.add(m[1].replace(/\\\\/g, '\\'));
  } catch {
    /* single library */
  }
  return [...dirs];
}

async function start(onUpdate) {
  const steamDir = await findSteam();
  if (!steamDir) return () => {};
  const log = path.join(steamDir, 'logs', 'content_log.txt');
  const tracker = createTracker();
  const manifests = new Map(); // id -> manifest path
  let offset = 0;
  let partial = '';
  let skipFirst = false;
  let lastSent = '';

  const manifestFor = (id) => {
    if (manifests.has(id) && fs.existsSync(manifests.get(id))) return manifests.get(id);
    for (const lib of libraries(steamDir)) {
      const file = path.join(lib, 'steamapps', `appmanifest_${id}.acf`);
      if (fs.existsSync(file)) {
        manifests.set(id, file);
        return file;
      }
    }
    return null;
  };

  function readNew() {
    let stat;
    try {
      stat = fs.statSync(log);
    } catch {
      return null;
    }
    if (stat.size < offset) offset = 0; // Steam rotated the log
    if (stat.size > offset) {
      const fd = fs.openSync(log, 'r');
      try {
        const buf = Buffer.alloc(stat.size - offset);
        fs.readSync(fd, buf, 0, buf.length, offset);
        offset = stat.size;
        const lines = (partial + buf.toString('utf8')).split(/\r?\n/);
        partial = lines.pop();
        if (skipFirst) {
          lines.shift();
          skipFirst = false;
        }
        for (const l of lines) if (l) tracker.line(l);
      } finally {
        fs.closeSync(fd);
      }
    }
    return stat;
  }

  function poll() {
    const stat = readNew();
    if (!stat) return;
    const now = Date.now();
    const fresh = now - stat.mtimeMs < FRESH_MS;
    const active = [];
    const ready = [];
    for (const a of tracker.apps.values()) {
      if (a.running && fresh) {
        const file = manifestFor(a.id);
        const mf = file ? readManifest(file) : null;
        const total = a.total || (mf && mf.total) || 0;
        const done = Math.min(total, Math.max(a.est, mf ? mf.done : 0));
        active.push({
          id: a.id,
          name: (mf && mf.name) || `App ${a.id}`,
          phase: a.phase || 'Preparing',
          done,
          total,
          rate: a.phase === 'Downloading' ? tracker.rate() : 0,
        });
      } else if (a.readyAt && now - a.readyAt < READY_MS) {
        const file = manifestFor(a.id);
        const mf = file ? readManifest(file) : null;
        ready.push({ id: a.id, name: (mf && mf.name) || `App ${a.id}`, at: a.readyAt });
      }
    }
    ready.sort((x, y) => y.at - x.at);
    const state = { active, ready };
    const key = JSON.stringify(state);
    if (key !== lastSent) {
      lastSent = key;
      onUpdate(state);
    }
  }

  try {
    const size = fs.statSync(log).size;
    offset = Math.max(0, size - TAIL_BYTES);
    skipFirst = offset > 0; // starting mid-file, so the first line is a fragment
  } catch {
    /* log appears once Steam has run */
  }
  poll();
  const timer = setInterval(poll, POLL_MS);
  return () => clearInterval(timer);
}

module.exports = { start, createTracker };
