// Spotify link: lets playback move between this PC and the phone, picking up
// where it left off, and shows what Spotify is playing on another device.
// Uses the Spotify Web API (needs Spotify Premium for the playback commands).
//
// Sign-in is the browser flow with PKCE, so there is no client secret. The
// app's Client ID lives in data/spotify.json; the refresh token is stored there
// too, encrypted with the OS keystore via Electron safeStorage like the mail
// passwords. Neither is in version control and neither reaches a renderer.
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const SCOPES = 'user-read-playback-state user-modify-playback-state user-read-currently-playing';
const REDIRECT_PORT = 8766;
const REDIRECT = `http://127.0.0.1:${REDIRECT_PORT}/callback`; // must match the Spotify app's redirect URI
const REMOTE_ID = 'spotify:remote'; // the media strip's id for "Spotify on another device"
const POLL_MS = 5000;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const isThisPc = (device) => device && device.type === 'Computer';

function create({ dataDir, safeStorage, openExternal, onChange }) {
  const file = path.join(dataDir, 'spotify.json');
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* not set up yet */
  }
  let access = null; // { token, expires }
  let playback = null; // what Spotify is playing, on whichever device
  let timer = null;
  let signIn = null; // the sign-in in progress, if any

  const save = () => {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(cfg, null, 2));
    fs.renameSync(`${file}.tmp`, file);
  };
  const connected = () => !!(cfg.clientId && cfg.refresh);

  async function tokenRequest(params) {
    const res = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...params, client_id: cfg.clientId }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      // The sign-in was revoked or expired: forget it, so the tray offers to connect again.
      if (body.error === 'invalid_grant') disconnect();
      throw new Error(body.error_description || body.error || `Spotify sign-in failed (${res.status})`);
    }
    access = { token: body.access_token, expires: Date.now() + body.expires_in * 1000 };
    if (body.refresh_token) {
      cfg.refresh = safeStorage.encryptString(body.refresh_token).toString('base64');
      save();
    }
    return access.token;
  }

  async function token() {
    if (access && access.expires > Date.now() + 30000) return access.token;
    if (!connected()) throw new Error('Spotify is not connected');
    const refresh = safeStorage.decryptString(Buffer.from(cfg.refresh, 'base64'));
    return tokenRequest({ grant_type: 'refresh_token', refresh_token: refresh });
  }

  async function api(method, route, body) {
    const res = await fetch(`https://api.spotify.com/v1${route}`, {
      method,
      headers: { Authorization: `Bearer ${await token()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* some player commands answer with plain text */
    }
    if (!res.ok) throw new Error((json && json.error && json.error.message) || `Spotify error ${res.status}`);
    return json;
  }

  // ---------- what is playing ----------

  async function poll() {
    let next = null;
    try {
      const p = await api('GET', '/me/player?additional_types=track,episode');
      if (p && p.item && p.device) {
        next = {
          device: { id: p.device.id, name: p.device.name, type: p.device.type },
          playing: !!p.is_playing,
          title: p.item.name,
          artist: (p.item.artists || []).map((a) => a.name).join(', ') || (p.item.show && p.item.show.name) || '',
          position: (p.progress_ms || 0) / 1000,
          duration: (p.item.duration_ms || 0) / 1000,
          updated: Date.now(),
        };
      }
    } catch {
      return; // offline or rate limited: keep what we had and try again next time
    }
    const wasRemote = !!remote();
    playback = next;
    // Only playback on another device changes what the display shows.
    if (wasRemote || remote()) onChange();
  }

  function startPolling() {
    clearInterval(timer);
    if (!connected()) return;
    timer = setInterval(poll, POLL_MS);
    poll();
  }

  // Spotify playing somewhere other than this PC, in the shape the media strip uses.
  function remote() {
    if (!playback || isThisPc(playback.device)) return null;
    const { device, ...rest } = playback;
    return { id: REMOTE_ID, app: 'Spotify', ...rest, device: device.name, handoff: 'pc' };
  }

  async function toggle() {
    if (!playback) return;
    try {
      await api('PUT', playback.playing ? '/me/player/pause' : '/me/player/play');
    } catch {
      /* the next poll shows the real state */
    }
    setTimeout(poll, 500);
  }

  // Move playback to this PC ('pc') or to the phone ('phone'). Spotify carries
  // the track and position over, so it continues where it was.
  async function handoff(to) {
    if (!connected()) return { ok: false, message: 'Spotify is not connected' };
    const host = os.hostname().toLowerCase();
    const find = async () => {
      const list = (((await api('GET', '/me/player/devices')) || {}).devices || []).filter((d) => !d.is_restricted);
      if (to !== 'pc') return list.find((d) => d.type === 'Smartphone');
      const computers = list.filter(isThisPc);
      return computers.find((d) => String(d.name).toLowerCase() === host) || computers[0];
    };
    try {
      let device = await find();
      if (!device && to === 'pc') {
        // Spotify is not running here: start it and give it a moment to show up.
        openExternal('spotify:');
        for (let i = 0; i < 6 && !device; i++) {
          await wait(2000);
          device = await find();
        }
      }
      if (!device) return { ok: false, message: to === 'pc' ? 'Spotify is not running on this device' : 'Phone not found. Open Spotify on it.' };
      await api('PUT', '/me/player', { device_ids: [device.id], play: true });
      setTimeout(poll, 1200);
      return { ok: true, message: `Playing on ${device.name}` };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }

  // ---------- sign-in ----------

  // Opens Spotify's consent page in the browser and waits for it to send the user back.
  function connect() {
    if (signIn) return signIn;
    if (!cfg.clientId) return Promise.resolve({ ok: false, error: 'Add the Spotify Client ID to data/spotify.json first.' });
    if (!safeStorage.isEncryptionAvailable()) return Promise.resolve({ ok: false, error: 'Secure storage is not available on this device.' });
    const verifier = crypto.randomBytes(48).toString('base64url');
    const state = crypto.randomBytes(12).toString('base64url');
    const authorize = `https://accounts.spotify.com/authorize?${new URLSearchParams({
      client_id: cfg.clientId,
      response_type: 'code',
      redirect_uri: REDIRECT,
      scope: SCOPES,
      state,
      code_challenge_method: 'S256',
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    })}`;

    signIn = new Promise((resolve) => {
      let timeout = null;
      const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, REDIRECT);
        if (url.pathname !== '/callback') {
          res.writeHead(404).end();
          return;
        }
        const finish = (result, text) => {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<body style="font:16px system-ui;background:#0e1013;color:#eef0f3;padding:40px">${text} You can close this tab.</body>`);
          clearTimeout(timeout);
          server.close();
          signIn = null;
          resolve(result);
        };
        const code = url.searchParams.get('code');
        if (!code || url.searchParams.get('state') !== state) {
          finish({ ok: false, error: url.searchParams.get('error') || 'Sign-in was cancelled' }, 'Spotify was not connected.');
          return;
        }
        try {
          await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier });
          startPolling();
          finish({ ok: true }, 'Spotify is now connected to WingMon.');
        } catch (err) {
          finish({ ok: false, error: err.message }, 'Spotify was not connected.');
        }
      });
      const fail = (error) => {
        clearTimeout(timeout);
        server.close();
        signIn = null;
        resolve({ ok: false, error });
      };
      server.on('error', (err) => fail(err.message));
      server.listen(REDIRECT_PORT, '127.0.0.1', () => openExternal(authorize));
      timeout = setTimeout(() => fail('Sign-in timed out'), 5 * 60000);
    });
    return signIn;
  }

  function disconnect() {
    delete cfg.refresh;
    access = null;
    playback = null;
    clearInterval(timer);
    save();
    onChange();
  }

  return {
    start: startPolling,
    stop: () => clearInterval(timer),
    connected,
    connect,
    disconnect,
    remote,
    toggle,
    // Next (dir 1) or previous (dir -1) track, wherever Spotify is playing.
    async skip(dir) {
      if (!playback) return;
      try {
        await api('POST', dir < 0 ? '/me/player/previous' : '/me/player/next');
      } catch {
        /* the next poll shows the real state */
      }
      setTimeout(poll, 500);
    },
    handoff,
  };
}

module.exports = { create, REMOTE_ID };
