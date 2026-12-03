// Read-only inbox watcher for IMAP accounts (Zoho, Gmail, or any IMAP host).
// It only ever fetches message envelopes (sender, subject, date) from INBOX
// opened read-only, so nothing is marked as read or changed on the server.
// Passwords are encrypted with the OS keystore via Electron safeStorage and
// never leave the main process.
const fs = require('fs');
const path = require('path');
const { ImapFlow } = require('imapflow');

const PROVIDERS = {
  zoho: { name: 'Zoho Mail (@zoho.com address)', host: 'imap.zoho.com', port: 993 },
  zohopro: { name: 'Zoho Mail (own domain / paid plan)', host: 'imappro.zoho.com', port: 993 },
  gmail: { name: 'Gmail', host: 'imap.gmail.com', port: 993 },
  yahoo: { name: 'Yahoo Mail', host: 'imap.mail.yahoo.com', port: 993 },
  icloud: { name: 'iCloud Mail', host: 'imap.mail.me.com', port: 993 },
  fastmail: { name: 'Fastmail', host: 'imap.fastmail.com', port: 993 },
  custom: { name: 'Other IMAP server', host: '', port: 993 },
};
const MAX_MESSAGES = 20;

function explain(err) {
  if (err && err.authenticationFailed) {
    // Include the server's own wording: it often says exactly what is wrong
    // (e.g. that an application-specific password is required).
    const said = String(err.responseText || '').replace(/^\[[^\]]*\]\s*/, '').trim();
    return `Sign-in was rejected${said ? ` — server said: "${said.slice(0, 110)}"` : ''}. Use the address you log in to the mail service with, and an app password rather than your normal password.`;
  }
  const code = err && err.code;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'Could not find the mail server. Check the host name and your connection.';
  if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'ETIMEOUT') return 'Could not connect to the mail server.';
  return String((err && (err.responseText || err.message)) || 'Unknown error').slice(0, 160);
}

async function fetchInbox({ host, port, user, pass, secure = true }) {
  const client = new ImapFlow({
    host,
    port,
    secure,
    auth: { user, pass },
    logger: false,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
  });
  client.on('error', () => {}); // failures surface through the awaited calls below
  await client.connect();
  try {
    await client.mailboxOpen('INBOX', { readOnly: true });
    const found = await client.search({ seen: false }, { uid: true });
    const uids = Array.isArray(found) ? found : [];
    const messages = [];
    const latest = uids.slice(-MAX_MESSAGES);
    if (latest.length) {
      for await (const msg of client.fetch(latest.join(','), { envelope: true, internalDate: true }, { uid: true })) {
        const env = msg.envelope || {};
        const from = (env.from && env.from[0]) || {};
        const date = env.date || msg.internalDate;
        messages.push({
          uid: msg.uid,
          from: from.name || from.address || 'Unknown sender',
          address: from.address || '',
          subject: env.subject || '(no subject)',
          date: date ? new Date(date).toISOString() : null,
        });
      }
    }
    return { unread: uids.length, messages };
  } finally {
    await client.logout().catch(() => client.close());
  }
}

function create({ dataDir, safeStorage, onChange, getIntervalMinutes }) {
  const file = path.join(dataDir, 'mail.json');
  let accounts = [];
  const results = new Map(); // account id -> { unread, messages, error, updated }
  let timer = null;
  let running = false;

  const load = () => {
    try {
      accounts = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      accounts = [];
    }
  };
  const save = () => {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(accounts, null, 2));
    fs.renameSync(`${file}.tmp`, file);
  };

  const encrypt = (text) => safeStorage.encryptString(text).toString('base64');
  const decrypt = (secret) => safeStorage.decryptString(Buffer.from(secret, 'base64'));
  const connection = (a, pass) => ({ host: a.host, port: a.port, secure: a.secure !== false, user: a.user, pass });

  // What renderers are allowed to see: never the stored secret.
  function publicState() {
    const list = accounts.map((a, index) => {
      const r = results.get(a.id) || {};
      return {
        id: a.id,
        index,
        label: a.label,
        provider: a.provider,
        host: a.host,
        port: a.port,
        user: a.user,
        unread: r.unread || 0,
        error: r.error || null,
        updated: r.updated || null,
      };
    });
    const messages = [];
    for (const a of list) {
      for (const m of (results.get(a.id) || {}).messages || []) messages.push({ ...m, account: a.id, accountIndex: a.index, accountLabel: a.label });
    }
    messages.sort((x, y) => String(y.date).localeCompare(String(x.date)));
    return {
      providers: PROVIDERS,
      accounts: list,
      messages: messages.slice(0, 30),
      unread: list.reduce((n, a) => n + a.unread, 0),
      canStore: safeStorage.isEncryptionAvailable(),
    };
  }

  async function check(account) {
    const previous = results.get(account.id) || {};
    try {
      const inbox = await fetchInbox(connection(account, decrypt(account.secret)));
      results.set(account.id, { ...inbox, error: null, updated: new Date().toISOString() });
    } catch (err) {
      // Keep the last good list on screen; just flag the problem.
      results.set(account.id, { ...previous, error: explain(err), updated: new Date().toISOString() });
    }
  }

  async function refresh() {
    if (running) return;
    running = true;
    try {
      await Promise.all(accounts.map(check));
    } finally {
      running = false;
    }
    onChange();
  }

  function schedule() {
    clearTimeout(timer);
    const minutes = Math.max(1, Number(getIntervalMinutes()) || 2);
    timer = setTimeout(async () => {
      await refresh();
      schedule();
    }, minutes * 60000);
  }

  // Try a connection without saving anything. Uses the typed password, or the
  // stored one when editing an existing account without retyping it.
  async function test(input) {
    try {
      const existing = accounts.find((a) => a.id === input.id);
      const pass = input.password || (existing ? decrypt(existing.secret) : '');
      if (!input.host || !input.user || !pass) return { ok: false, error: 'Fill in the address, password and server first.' };
      const inbox = await fetchInbox(connection({ ...input, port: Number(input.port) || 993 }, pass));
      return { ok: true, unread: inbox.unread };
    } catch (err) {
      return { ok: false, error: explain(err) };
    }
  }

  function saveAccount(input) {
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'Secure password storage is not available on this device.' };
    const existing = accounts.find((a) => a.id === input.id);
    if (!existing && !input.password) return { ok: false, error: 'Enter the app password.' };
    if (!input.host || !input.user) return { ok: false, error: 'Enter the email address and server.' };
    const account = existing || { id: Math.random().toString(36).slice(2, 10) };
    Object.assign(account, {
      label: String(input.label || input.user).trim(),
      provider: PROVIDERS[input.provider] ? input.provider : 'custom',
      host: String(input.host).trim(),
      port: Number(input.port) || 993,
      user: String(input.user).trim(),
    });
    if (input.secure === false) account.secure = false;
    if (input.password) account.secret = encrypt(input.password);
    if (!existing) accounts.push(account);
    save();
    results.delete(account.id);
    check(account).then(onChange);
    onChange();
    return { ok: true };
  }

  function removeAccount(id) {
    accounts = accounts.filter((a) => a.id !== id);
    results.delete(id);
    save();
    onChange();
  }

  return {
    publicState,
    // Main process only: lets calendar sync sign in with an account's saved app password.
    login(id) {
      const a = accounts.find((x) => x.id === id);
      return a ? { user: a.user, pass: decrypt(a.secret) } : null;
    },
    list: () => accounts.map((a) => ({ id: a.id, label: a.label, user: a.user, provider: a.provider, host: a.host })),
    refresh,
    test,
    saveAccount,
    removeAccount,
    reschedule: schedule,
    start() {
      load();
      refresh();
      schedule();
    },
    stop: () => clearTimeout(timer),
  };
}

module.exports = { create, fetchInbox, explain, PROVIDERS };
