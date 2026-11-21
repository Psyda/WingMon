// Screensavers for the tiny display, drawn on one canvas in the current
// theme's colors. window.Saver.start(mode) / .stop(); modes are listed in
// Saver.MODES. All of them keep the picture moving so nothing sits still.
(() => {
  const W = 480;
  const H = 320;
  const canvas = document.getElementById('saver');
  const ctx = canvas.getContext('2d');
  let raf = 0;
  let current = null;
  let colors = {};

  const rand = (a, b) => a + Math.random() * (b - a);
  const pick = (list) => list[Math.floor(Math.random() * list.length)];
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  function readColors() {
    colors = {
      bg: css('--bg') || '#000',
      text: css('--text') || '#fff',
      muted: css('--muted') || '#888',
      accent: css('--accent') || '#e8a15b',
      ok: css('--ok') || '#7fd1a6',
      warn: css('--warn') || '#f0c35e',
      err: css('--err') || '#e2748a',
      info: css('--info') || '#6ea8fe',
      line: css('--line') || '#333',
      font: css('--font') || 'Segoe UI, sans-serif',
      mascot: document.documentElement.dataset.theme === 'terminal' ? css('--accent') : document.documentElement.dataset.theme === 'oled' ? '#fff' : '#d97757',
    };
  }
  const palette = () => [colors.accent, colors.ok, colors.info, colors.warn, colors.err];
  const clockText = () => new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s?[AP]M$/i, '');

  // The pixel critter from the Claude strip, drawn with rectangles.
  // (x, y) is the top-left of its 14x11 grid; s is the size of one pixel.
  function drawMascot(x, y, s, o = {}) {
    const r = (px, py, w, h) => ctx.fillRect(Math.round(x + px * s), Math.round(y + py * s), Math.ceil(w * s), Math.ceil(h * s));
    ctx.fillStyle = colors.mascot;
    const lift = o.step ? 1 : 0;
    r(3, 9 - (lift ? 1 : 0), 1, 2); r(8, 9 - (lift ? 1 : 0), 1, 2);
    r(5, 9 - (lift ? 0 : o.walking ? 1 : 0), 1, 2); r(10, 9 - (lift ? 0 : o.walking ? 1 : 0), 1, 2);
    const arm = o.armsUp ? 3 : 5;
    r(0, o.wave ? arm - 1 : arm, 2, 2); r(12, arm, 2, 2);
    r(2, 2, 10, 7);
    ctx.fillStyle = '#1d1512';
    const look = o.look || 0;
    if (o.eyesClosed) { r(4 + look, 5, 1, 0.5); r(9 + look, 5, 1, 0.5); } else { r(4 + look, 4, 1, 2); r(9 + look, 4, 1, 2); }
  }

  const SAVERS = {
    // Claude wanders about: walks, hops, waves, dozes off.
    claude() {
      const s = 7;
      const ground = 196;
      const me = { x: 190, dir: 1, act: 'walk', until: 0, target: 300, hop: 0 };
      const zs = [];
      let clockX = rand(40, 300);
      let clockDir = 0.08;
      const choose = (t) => {
        const act = pick(['walk', 'walk', 'walk', 'idle', 'hop', 'wave', 'sleep', 'look']);
        me.act = act;
        if (act === 'walk') {
          me.target = rand(20, W - 14 * s - 20);
          me.dir = me.target > me.x ? 1 : -1;
          me.until = Infinity;
        } else me.until = t + { idle: 2500, hop: 1800, wave: 2200, sleep: 7000, look: 2600 }[act];
      };
      return (t) => {
        ctx.fillStyle = colors.bg;
        ctx.fillRect(0, 0, W, H);
        // faint drifting clock in the sky
        clockX += clockDir;
        if (clockX < 20 || clockX > W - 150) clockDir *= -1;
        ctx.fillStyle = colors.line;
        ctx.font = `600 54px ${colors.font}`;
        ctx.fillText(clockText(), clockX, 96);
        // ground
        ctx.fillStyle = colors.line;
        ctx.fillRect(0, ground + 11 * s, W, 2);

        if (me.act === 'walk') {
          me.x += me.dir * 0.9;
          if ((me.dir > 0 && me.x >= me.target) || (me.dir < 0 && me.x <= me.target)) choose(t);
        } else if (t > me.until) choose(t);

        let y = ground;
        const o = {};
        if (me.act === 'walk') { o.walking = true; o.step = Math.floor(t / 140) % 2 === 0; o.look = me.dir; }
        if (me.act === 'hop') { y -= Math.abs(Math.sin(t / 150)) * 26; o.armsUp = true; }
        if (me.act === 'wave') { o.wave = Math.floor(t / 180) % 2 === 0; o.armsUp = true; }
        if (me.act === 'idle') o.eyesClosed = t % 2600 > 2450;
        if (me.act === 'look') o.look = Math.floor(t / 650) % 2 ? 1 : -1;
        if (me.act === 'sleep') {
          o.eyesClosed = true;
          y += Math.sin(t / 700) * 1.5 + 2;
          if (zs.length < 3 && Math.random() < 0.012) zs.push({ x: me.x + 12 * s, y: y - 4, a: 1 });
        }
        drawMascot(me.x, y, s, o);
        ctx.font = `600 16px ${colors.font}`;
        for (const z of zs) {
          z.y -= 0.35; z.x += 0.18; z.a -= 0.006;
          ctx.globalAlpha = Math.max(0, z.a);
          ctx.fillStyle = colors.muted;
          ctx.fillText('z', z.x, z.y);
        }
        ctx.globalAlpha = 1;
        while (zs.length && zs[0].a <= 0) zs.shift();
      };
    },

    // The time bounces around, changing color on every wall it hits.
    clock() {
      const b = { x: 80, y: 90, vx: 0.75, vy: 0.55, c: 0 };
      return () => {
        ctx.fillStyle = colors.bg;
        ctx.fillRect(0, 0, W, H);
        const time = clockText();
        const date = new Date().toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
        ctx.font = `600 64px ${colors.font}`;
        const w = ctx.measureText(time).width;
        const h = 78;
        b.x += b.vx; b.y += b.vy;
        if (b.x < 0 || b.x + w > W) { b.vx *= -1; b.c++; b.x = Math.max(0, Math.min(W - w, b.x)); }
        if (b.y < 0 || b.y + h > H) { b.vy *= -1; b.c++; b.y = Math.max(0, Math.min(H - h, b.y)); }
        ctx.fillStyle = palette()[b.c % 5];
        ctx.textBaseline = 'top';
        ctx.fillText(time, b.x, b.y);
        ctx.font = `400 15px ${colors.font}`;
        ctx.fillStyle = colors.muted;
        ctx.fillText(date, b.x + 3, b.y + 60);
        ctx.textBaseline = 'alphabetic';
      };
    },

    // Flying through a field of stars.
    stars() {
      const stars = Array.from({ length: 170 }, () => ({ x: rand(-1, 1), y: rand(-1, 1), z: rand(0.05, 1) }));
      return () => {
        ctx.fillStyle = colors.bg;
        ctx.fillRect(0, 0, W, H);
        for (const st of stars) {
          st.z -= 0.004;
          if (st.z <= 0.02) Object.assign(st, { x: rand(-1, 1), y: rand(-1, 1), z: 1 });
          const px = W / 2 + (st.x / st.z) * 150;
          const py = H / 2 + (st.y / st.z) * 150;
          if (px < 0 || px > W || py < 0 || py > H) { st.z = 0; continue; }
          const size = Math.min(3.2, 0.5 + (1 - st.z) * 2.6);
          ctx.globalAlpha = Math.min(1, 1.25 - st.z);
          ctx.fillStyle = st.z < 0.25 ? colors.accent : colors.text;
          ctx.fillRect(px, py, size, size);
        }
        ctx.globalAlpha = 1;
      };
    },

    // A snake that plays itself: it path-finds to the food, and starts over when stuck.
    snake() {
      const C = 20;
      const cols = W / C;
      const rows = H / C;
      let snake, food, last = 0, score = 0;
      const key = (p) => p.y * cols + p.x;
      const reset = () => { snake = [{ x: 6, y: 8 }, { x: 5, y: 8 }, { x: 4, y: 8 }]; score = 0; place(); };
      const place = () => {
        const taken = new Set(snake.map(key));
        do food = { x: Math.floor(rand(0, cols)), y: Math.floor(rand(0, rows)) }; while (taken.has(key(food)));
      };
      const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
      function nextStep() {
        const blocked = new Set(snake.slice(0, -1).map(key));
        const head = snake[0];
        // breadth-first search from the head to the food
        const from = new Map([[key(head), null]]);
        const queue = [head];
        let found = null;
        while (queue.length && !found) {
          const p = queue.shift();
          for (const [dx, dy] of DIRS) {
            const n = { x: p.x + dx, y: p.y + dy };
            if (n.x < 0 || n.y < 0 || n.x >= cols || n.y >= rows || blocked.has(key(n)) || from.has(key(n))) continue;
            from.set(key(n), p);
            if (n.x === food.x && n.y === food.y) { found = n; break; }
            queue.push(n);
          }
        }
        if (found) {
          let step = found;
          while (from.get(key(step)) !== head) step = from.get(key(step));
          return step;
        }
        const open = DIRS.map(([dx, dy]) => ({ x: head.x + dx, y: head.y + dy }))
          .filter((n) => n.x >= 0 && n.y >= 0 && n.x < cols && n.y < rows && !blocked.has(key(n)));
        return open.length ? pick(open) : null;
      }
      reset();
      return (t) => {
        if (t - last > 85) {
          last = t;
          const step = nextStep();
          if (!step) reset();
          else {
            snake.unshift(step);
            if (step.x === food.x && step.y === food.y) { score++; if (snake.length > cols * rows * 0.5) reset(); else place(); } else snake.pop();
          }
        }
        ctx.fillStyle = colors.bg;
        ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = colors.err;
        ctx.fillRect(food.x * C + 4, food.y * C + 4, C - 8, C - 8);
        snake.forEach((p, i) => {
          ctx.globalAlpha = Math.max(0.35, 1 - i / (snake.length * 1.4));
          ctx.fillStyle = i === 0 ? colors.text : colors.accent;
          ctx.fillRect(p.x * C + 1, p.y * C + 1, C - 2, C - 2);
        });
        ctx.globalAlpha = 1;
        ctx.fillStyle = colors.muted;
        ctx.font = `400 12px ${colors.font}`;
        ctx.fillText(`${score}`, 8, 16);
      };
    },

    // Conway's Game of Life: cells are born, survive and die; it reseeds when it settles.
    life() {
      const C = 8;
      const cols = W / C;
      const rows = H / C;
      let grid, age, last = 0, quiet = 0, prevAlive = 0;
      const seed = () => {
        grid = new Uint8Array(cols * rows).map(() => (Math.random() < 0.28 ? 1 : 0));
        age = new Uint8Array(cols * rows);
        quiet = 0;
      };
      seed();
      return (t) => {
        if (t - last > 130) {
          last = t;
          const next = new Uint8Array(cols * rows);
          let alive = 0;
          for (let y = 0; y < rows; y++) {
            for (let x = 0; x < cols; x++) {
              let n = 0;
              for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                  if (dx || dy) n += grid[((y + dy + rows) % rows) * cols + ((x + dx + cols) % cols)];
                }
              }
              const i = y * cols + x;
              next[i] = n === 3 || (n === 2 && grid[i]) ? 1 : 0;
              age[i] = next[i] ? Math.min(60, age[i] + 1) : 0;
              alive += next[i];
            }
          }
          quiet = Math.abs(alive - prevAlive) < 3 ? quiet + 1 : 0;
          prevAlive = alive;
          grid = next;
          if (quiet > 45 || alive < 12) seed();
        }
        ctx.fillStyle = colors.bg;
        ctx.fillRect(0, 0, W, H);
        for (let i = 0; i < grid.length; i++) {
          if (!grid[i]) continue;
          ctx.fillStyle = age[i] < 3 ? colors.text : age[i] < 14 ? colors.accent : colors.info;
          ctx.fillRect((i % cols) * C + 1, Math.floor(i / cols) * C + 1, C - 2, C - 2);
        }
      };
    },
  };

  const MODES = Object.keys(SAVERS);

  function start(mode) {
    stop();
    readColors();
    const name = mode === 'random' || !SAVERS[mode] ? pick(MODES) : mode;
    current = name;
    canvas.width = W * 2; // drawn at twice the logical size so it stays crisp on the display
    canvas.height = H * 2;
    ctx.setTransform(2, 0, 0, 2, 0, 0);
    const frame = SAVERS[name]();
    canvas.hidden = false;
    const loop = (t) => {
      frame(t);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
  }

  function stop() {
    cancelAnimationFrame(raf);
    raf = 0;
    current = null;
    canvas.hidden = true;
  }

  window.Saver = { MODES, start, stop, get active() { return current; } };
})();
