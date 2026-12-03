const $ = (sel) => document.querySelector(sel);
const input = $('#input');
let payload = null;

function button(label, onclick, extra) {
  const b = document.createElement('button');
  b.type = 'button';
  b.append(...label);
  b.addEventListener('click', onclick);
  if (extra) extra(b);
  return b;
}

const kbd = (text) => Object.assign(document.createElement('kbd'), { textContent: text });

function render() {
  const s = payload.settings;
  document.documentElement.dataset.theme = s.theme;

  $('#pages').replaceChildren(
    ...payload.pages.map((p, i) => button([p.name, kbd(String(i + 1))], () => window.tiny.action('page', p.id)))
  );
  $('#themes').replaceChildren(
    ...payload.themes.map((t) =>
      button([document.createElement('i'), t.name], () => window.tiny.action('theme', t.id), (b) => {
        b.dataset.theme = t.id;
        b.classList.toggle('active', t.id === s.theme);
      })
    )
  );

  $('#brightness').textContent = `${s.brightness || 100}%`;
  $('#blank').classList.toggle('on', !!payload.blank);
  $('#rotate span').textContent = s.autoRotate ? `Rotate ${s.autoRotate >= 60 ? `${s.autoRotate / 60}m` : `${s.autoRotate}s`}` : 'Rotate off';
  $('#rotate').classList.toggle('on', s.autoRotate > 0);
  $('#clock24h').classList.toggle('on', !!s.clock24h);
  $('#showSeconds').classList.toggle('on', !!s.showSeconds);
}

function apply(next) {
  payload = next;
  render();
}

// Buttons declared in the HTML carry their action in data attributes.
for (const el of document.querySelectorAll('[data-action]')) {
  el.addEventListener('click', () => {
    window.tiny.action(el.dataset.action, el.dataset.arg);
    if ('close' in el.dataset) window.tiny.closeQuickAdd();
    else input.focus();
  });
}

$('#form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (input.value.trim()) {
    window.tiny.addTodo(input.value);
    window.tiny.action('page', 'todo');
  }
  window.tiny.closeQuickAdd();
});

// Ctrl+key shortcuts (⌘+key on a Mac), so plain typing always goes into the to-do box.
const KEYS = {
  t: ['theme'],
  b: ['blank'],
  r: ['rotate'],
  h: ['toggle', 'clock24h'],
  s: ['toggle', 'showSeconds'],
  m: ['schedMode'],
  '-': ['dimmer'],
  '=': ['brighter'],
  '+': ['brighter'],
  ArrowLeft: ['prev'],
  ArrowRight: ['next'],
};

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    window.tiny.closeQuickAdd();
    return;
  }
  if (!e[platform.quickModifier] || e.altKey) return;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (key >= '1' && key <= '9' && payload && payload.pages[Number(key) - 1]) {
    e.preventDefault();
    window.tiny.action('page', payload.pages[Number(key) - 1].id);
  } else if (key === ',') {
    e.preventDefault();
    window.tiny.action('settings');
    window.tiny.closeQuickAdd();
  } else if (KEYS[key]) {
    e.preventDefault();
    window.tiny.action(...KEYS[key]);
  }
});

window.tiny.onSettings(apply);
window.tiny.getSettings().then(apply);
input.focus();
