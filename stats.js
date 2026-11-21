// Live system stats: CPU and memory from Node, GPU from nvidia-smi,
// network throughput from Windows performance counters. The two external
// tools run once in streaming mode rather than being re-spawned every tick.
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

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
      memUsed: os.totalmem() - os.freemem(),
      memTotal: os.totalmem(),
      uptime: os.uptime(),
      gpu,
      net,
    });
  }, 1000);

  return () => {
    clearInterval(timer);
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
