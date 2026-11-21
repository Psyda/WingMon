// "Now playing": what Windows says is playing (Spotify, YouTube in a browser,
// any app that shows up in the volume flyout). A PowerShell helper streams the
// system media sessions once a second; this module picks the one worth showing.
const path = require('path');
const { spawn } = require('child_process');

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

function start(onUpdate) {
  if (process.platform !== 'win32') return { stop() {}, toggle() {} };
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
  };
}

module.exports = { start, choose, appName };
