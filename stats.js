// Live system stats: CPU and memory from Node, GPU from nvidia-smi (when there
// is one), network throughput from Windows performance counters or, on macOS,
// from netstat's byte counters. The Windows tools run once in streaming mode
// rather than being re-spawned every tick.
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    for (const k of Object.keys(c.times)) total += c.times[k];
    idle += c.times.idle;
  }
  return { idle, total };
}

function lines(stream, onLine) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  });
}

function start(onUpdate) {
  const children = [];
  let gpu = null;
  let net = null;
  let cpuTemp = null;
  let last = cpuTimes();

  const launch = (cmd, args, onLine) => {
    try {
      const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      child.on('error', () => {});
      lines(child.stdout, onLine);
      children.push(child);
    } catch {
      /* tool not available: that stat simply stays null */
    }
  };

  launch(
    'nvidia-smi',
    ['--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,fan.speed,name', '--format=csv,noheader,nounits', '-l', '1'],
    (line) => {
      const p = line.split(',').map((x) => x.trim());
      const n = p.slice(0, 6).map(Number);
      if (n.slice(0, 3).some(Number.isNaN)) return;
      gpu = { load: n[0] / 100, memUsed: n[1], memTotal: n[2], temp: n[3], power: n[4], fan: n[5], name: p[6] };
    }
  );

  if (process.platform === 'win32') {
    // Windows has no built-in CPU temperature, so read it from MSI Afterburner
    // when that is running. `approx` marks the fallback die sensor.
    launch(
      // Full path: PATH does not always include the PowerShell folder.
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'tools', 'afterburner-temps.ps1')],
      (line) => {
        const m = /^cpu=([\d.]*);die=([\d.]*)$/.exec(line);
        if (!m) return;
        if (m[1]) cpuTemp = { value: Number(m[1]), approx: false };
        else if (m[2]) cpuTemp = { value: Number(m[2]), approx: true };
        else cpuTemp = null;
      }
    );

    let rxCols = [];
    let txCols = [];
    launch(
      'typeperf',
      ['\\Network Interface(*)\\Bytes Received/sec', '\\Network Interface(*)\\Bytes Sent/sec', '-si', '1'],
      (line) => {
        if (!line.startsWith('"')) return;
        const cells = line.split('","').map((c) => c.replace(/"/g, ''));
        if (cells[0].includes('PDH-CSV')) {
          rxCols = [];
          txCols = [];
          cells.forEach((c, i) => {
            if (/Bytes Received\/sec$/i.test(c)) rxCols.push(i);
            else if (/Bytes Sent\/sec$/i.test(c)) txCols.push(i);
          });
          return;
        }
        const sum = (cols) => cols.reduce((a, i) => a + (Number(cells[i]) || 0), 0);
        net = { down: sum(rxCols), up: sum(txCols) };
      }
    );
  }

  let macTimer = null;
  let macFree = null; // bytes macOS could hand out right now
  if (process.platform === 'darwin') {
    let lastBytes = null;
    const poll = () => {
      // os.freemem() counts only untouched memory on macOS, which makes it look full.
      execFile('vm_stat', { timeout: 3000 }, (err, out) => {
        if (err) return;
        const page = Number((/page size of (\d+) bytes/.exec(out) || [])[1]) || 4096;
        const pages = (name) => Number((new RegExp(`Pages ${name}:\\s+(\\d+)`).exec(out) || [])[1]) || 0;
        macFree = (pages('free') + pages('inactive') + pages('speculative') + pages('purgeable')) * page;
      });
      // One line per network card, with the total bytes in and out since boot.
      execFile('netstat', ['-ibn'], { timeout: 3000 }, (err, out) => {
        if (err) return;
        let rx = 0;
        let tx = 0;
        for (const line of String(out).split('\n')) {
          if (!/^en\d/.test(line) || !line.includes('<Link#')) continue;
          const cols = line.trim().split(/\s+/); // ... Ibytes Opkts Oerrs Obytes Coll
          rx += Number(cols[cols.length - 5]) || 0;
          tx += Number(cols[cols.length - 2]) || 0;
        }
        const at = Date.now();
        if (lastBytes && at > lastBytes.at) {
          const seconds = (at - lastBytes.at) / 1000;
          net = { down: Math.max(0, rx - lastBytes.rx) / seconds, up: Math.max(0, tx - lastBytes.tx) / seconds };
        }
        lastBytes = { rx, tx, at };
      });
      // Apple Silicon GPU, from ioreg (no admin rights needed).
      execFile('ioreg', ['-r', '-c', 'IOAccelerator', '-d', '1'], { timeout: 3000 }, (err, out) => {
        if (err) return;
        const num = (key) => Number((new RegExp(`"${key}"\\s*=\\s*(\\d+)`).exec(out) || [])[1]);
        const load = num('Device Utilization %');
        if (Number.isNaN(load)) return;
        const MB = 1024 * 1024;
        gpu = {
          load: load / 100,
          memUsed: Math.round((num('In use system memory') || 0) / MB),
          memTotal: Math.round(os.totalmem() / MB), // unified memory
          temp: null,
          power: NaN,
          fan: NaN,
          name: gpuName,
        };
      });
    };
    let gpuName = 'Apple GPU';
    execFile('sysctl', ['-n', 'machdep.cpu.brand_string'], { timeout: 3000 }, (err, out) => {
      if (!err && String(out).trim()) gpuName = `${String(out).trim()} GPU`;
    });
    macTimer = setInterval(poll, 2000);
    poll();
  }

  const timer = setInterval(() => {
    const now = cpuTimes();
    const idle = now.idle - last.idle;
    const total = now.total - last.total;
    last = now;
    onUpdate({
      host: os.hostname(),
      cpu: total > 0 ? 1 - idle / total : 0,
      cpuTemp,
      cores: os.cpus().length,
      memUsed: os.totalmem() - (macFree === null ? os.freemem() : macFree),
      memTotal: os.totalmem(),
      uptime: os.uptime(),
      gpu,
      net,
    });
  }, 1000);

  return () => {
    clearInterval(timer);
    clearInterval(macTimer);
    for (const c of children) {
      try {
        c.kill();
      } catch {
        /* already gone */
      }
    }
  };
}

module.exports = { start };
