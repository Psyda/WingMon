// Talks to the running app's watch link the way the watch does (encrypted), for testing.
//   node tools/watch-probe.js                      print the snapshot
//   node tools/watch-probe.js snapshot <rev> 20    wait up to 20 s for a change from <rev>
//   node tools/watch-probe.js media.toggle <player id>
//   node tools/watch-probe.js media.handoff pc
const crypto = require('crypto');
const path = require('path');
const { keyFor, seal, open } = require('../watch');

const cfg = require(path.join(__dirname, '..', 'data', 'watch.json'));
const [op = 'snapshot', a, b] = process.argv.slice(2);
const request = { id: crypto.randomUUID(), at: Date.now(), op };
if (op === 'snapshot') Object.assign(request, { since: a, wait: Number(b) || 0 });
if (op === 'media.toggle') request.player = a;
if (op === 'media.handoff') request.to = a;

const key = keyFor(cfg.token);
fetch(`http://127.0.0.1:${cfg.port}/watch`, { method: 'POST', body: seal(key, 'req', request) })
  .then(async (res) => {
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    console.log(JSON.stringify(open(key, 'res', Buffer.from(await res.arrayBuffer())), null, 1));
  })
  .catch((err) => {
    console.error(`failed: ${err.message}`);
    process.exit(1);
  });
