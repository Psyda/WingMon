// "Now playing". On Windows: whatever Windows says is playing (Spotify, YouTube
// in a browser, any app that shows up in the volume flyout); a PowerShell helper
// streams the system media sessions once a second. On macOS, which has no such
// list for other apps to read: Spotify and Music, asked over AppleScript.
// Either way this module then picks the one worth showing.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const APP_NAMES = [
  [/spotify/i, 'Spotify'],
  [/operagx/i, 'Opera GX'],
  [/opera/i, 'Opera'],
  [/firefox|mozilla|308046B0AF4A39CB/i, 'Firefox'], // the hash is how an installed Firefox names itself to Windows
  [/msedge|edge/i, 'Edge'],
  [/chrome/i, 'Chrome'],
  [/brave/i, 'Brave'],
  [/vlc/i, 'VLC'],
];

function appName(id) {
  for (const [pattern, name] of APP_NAMES) if (pattern.test(id)) return name;
  return String(id || '').replace(/\.exe$/i, '').split(/[.!_]/)[0] || 'Media';
}

const describe = (s) => ({
  id: s.app, // Windows' id for the player, used to send it play/pause
  app: appName(s.app),
  title: s.title,
  artist: s.artist || '',
  playing: s.status === 'Playing',
  position: s.position || 0,
  duration: s.duration || 0,
  updated: s.updated || Date.now(),
});

// Prefer whatever is actually playing; among several, the one Windows calls current.
// When two different apps are playing at once (say Spotify and a video in a
// browser), the second one rides along as `also`.
function choose(sessions) {
  const usable = sessions.filter((s) => s.title);
  const playing = usable.filter((s) => s.status === 'Playing');
  const pool = playing.length ? playing : usable.filter((s) => s.status === 'Paused');
  const best = pool.find((s) => s.current) || pool[0];
  if (!best) return null;
  // A second player from another app: one that is playing, else one that is paused
  // (the display decides whether a paused one is recent enough to keep showing).
  const others = usable.filter((s) => s !== best && s.app !== best.app);
  const second = others.find((s) => s.status === 'Playing') || others.find((s) => s.status === 'Paused');
  if (!second) return describe(best);
  // A fixed order (music first, then by name) so the two halves never swap sides.
  const rank = (m) => `${m.app === 'Spotify' ? 0 : 1}${m.app}`;
  const [left, right] = [describe(best), describe(second)].sort((a, b) => rank(a).localeCompare(rank(b)));
  return { ...left, also: right };
}

// ---------- macOS ----------

// The players that can be asked what they are playing. Spotify reports a
// track's length in milliseconds, Music in seconds.
const MAC_PLAYERS = [
  { app: 'Spotify', seconds: '(duration of current track) / 1000', paths: ['/Applications/Spotify.app'] },
  { app: 'Music', seconds: 'duration of current track', paths: ['/System/Applications/Music.app', '/Applications/Music.app'] },
];

// One line: title, artist, state, position, length. Nothing when the player is closed or stopped.
const macScript = (p) => `if application "${p.app}" is running then
  tell application "${p.app}"
    if player state is playing or player state is paused then
      return (name of current track) & tab & (artist of current track) & tab & (player state as text) & tab & (player position as text) & tab & ((${p.seconds}) as text)
    end if
  end tell
end if
return ""`;

function startMac(onUpdate) {
  // Only talk to players that are installed: naming a missing app makes macOS ask where it is.
  const players = MAC_PLAYERS.filter((p) => [...p.paths, path.join(os.homedir(), 'Applications', `${p.app}.app`)].some((f) => fs.existsSync(f)));
  let last = '';
  let busy = false;
  const number = (text) => Number(String(text).replace(',', '.')) || 0; // some languages write 83,5
  const ask = (p) => new Promise((resolve) => {
    execFile('osascript', ['-e', macScript(p)], { timeout: 4000 }, (err, out) => {
      const [title, artist, state, position, duration] = String(err ? '' : out).trim().split('\t');
      if (!title) return resolve(null);
      resolve({ app: p.app, title, artist: artist || '', status: /playing/i.test(state) ? 'Playing' : 'Paused', position: number(position), duration: number(duration), updated: Date.now() });
    });
  });
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const sessions = (await Promise.all(players.map(ask))).filter(Boolean);
      const playing = sessions.find((s) => s.status === 'Playing');
      if (playing) playing.current = true;
      const now = choose(sessions);
      // The position moves on every poll; only report when something else changed, or every few polls.
      const key = JSON.stringify(now && { ...now, position: Math.round(now.position / 6), updated: 0, also: now.also && { ...now.also, position: 0, updated: 0 } });
      if (key !== last) {
        last = key;
        onUpdate(now);
      }
    } finally {
      busy = false;
    }
  };
  const timer = players.length ? setInterval(tick, 2000) : null;
  if (players.length) tick();
  return {
    stop: () => clearInterval(timer),
    toggle(id) {
      const p = players.find((x) => x.app === id); // only ever a name from our own list
      if (!p) return;
      execFile('osascript', ['-e', `tell application "${p.app}" to playpause`], { timeout: 4000 }, () => {
        last = '';
        tick();
      });
    },
    skip(id, dir) {
      const p = players.find((x) => x.app === id);
      if (!p) return;
      execFile('osascript', ['-e', `tell application "${p.app}" to ${dir < 0 ? 'previous' : 'next'} track`], { timeout: 4000 }, () => {
        last = '';
        tick();
      });
    },
  };
}

function start(onUpdate) {
  if (process.platform === 'darwin') return startMac(onUpdate);
  if (process.platform !== 'win32') return { stop() {}, toggle() {}, skip() {}, focus() {} };
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = path.join(__dirname, 'tools', 'media-sessions.ps1');
  let child = null;
  let stopped = false;
  let last = '';
  let retry = null;

  const launch = () => {
    child = spawn(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    child.stdin.on('error', () => {});
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line.startsWith('focus: ')) console.log(`Window ${line}`); // how a bring-to-front request went
        if (!line.startsWith('[')) continue;
        try {
          const now = choose(JSON.parse(line));
          const key = JSON.stringify(now);
          if (key !== last) {
            last = key;
            onUpdate(now);
          }
        } catch {
          /* ignore a malformed line */
        }
      }
    });
    child.on('error', () => {});
    child.on('exit', () => {
      child = null;
      if (!stopped) retry = setTimeout(launch, 15000); // the helper should run forever; restart it if it dies
    });
  };
  launch();

  return {
    stop() {
      stopped = true;
      clearTimeout(retry);
      if (child) child.kill();
    },
    // Press play/pause on one player, named by the id it was reported with.
    toggle(id) {
      const clean = String(id || '').replace(/[\r\n]/g, '').slice(0, 300);
      if (clean && child && child.stdin.writable) child.stdin.write(`toggle ${clean}\n`);
    },
    // Bring one of this app's windows to the front, by its native handle (see the helper).
    focus(handle) {
      if (/^\d+$/.test(String(handle)) && child && child.stdin.writable) child.stdin.write(`focus ${handle}\n`);
    },
    // Next (dir 1) or previous (dir -1) track in that player.
    skip(id, dir) {
      const clean = String(id || '').replace(/[\r\n]/g, '').slice(0, 300);
      if (clean && child && child.stdin.writable) child.stdin.write(`${dir < 0 ? 'prev' : 'next'} ${clean}\n`);
    },
  };
}

module.exports = { start, choose, appName };
