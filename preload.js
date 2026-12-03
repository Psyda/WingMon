const { contextBridge, ipcRenderer } = require('electron');

const text = ipcRenderer.sendSync('platform:text');

// "Ctrl+Alt+Right" on Windows, "⌃⌥→" on a Mac.
function keys(accel) {
  if (!accel) return accel;
  const s = String(accel);
  const plus = s.endsWith('++'); // the key itself is "+"
  const parts = (plus ? s.slice(0, -2) : s).split('+');
  const key = plus ? '+' : parts.pop();
  return parts.map((p) => text.modifiers[p] || `${p}+`).join('') + (text.keys[key] || key);
}

contextBridge.exposeInMainWorld('platform', { ...text, keys });

window.addEventListener('DOMContentLoaded', () => {
  for (const el of document.querySelectorAll('[data-word]')) el.textContent = text[el.dataset.word];
  for (const el of document.querySelectorAll('[data-keys]')) el.title = `${el.title} (${keys(el.dataset.keys)})`;
});

const on = (channel) => (fn) => ipcRenderer.on(channel, (_e, ...args) => fn(...args));

contextBridge.exposeInMainWorld('tiny', {
  load: (name) => ipcRenderer.invoke('data:load', name),
  save: (name, value) => ipcRenderer.invoke('data:save', name, value),
  onChanged: on('data:changed'),

  claude: () => ipcRenderer.invoke('claude:list'),
  onClaude: on('claude:changed'),

  onSys: on('sys:update'),

  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  onSettings: on('settings:changed'),

  go: (page) => ipcRenderer.send('nav:go', page),
  step: (dir) => ipcRenderer.send('nav:step', dir),
  onNav: on('nav:go'),
  at: (page) => ipcRenderer.send('nav:at', page),

  // Stream Deck: the hidden face-drawing window, and the settings window's section.
  deckInfo: () => ipcRenderer.invoke('deck:info'),
  onDeckInfo: on('deck:info'),
  onDeckFlash: on('deck:flash'),
  deckFaces: (changed) => ipcRenderer.send('deck:faces', changed),
  deck: () => ipcRenderer.invoke('deck:get'),
  setupDeck: (options) => ipcRenderer.invoke('deck:setup', options),
  pressDeck: (id, hold) => ipcRenderer.send('deck:press', id, !!hold),
  onDeck: on('deck:changed'),
  onDeckFaces: on('deck:faces'),

  voice: () => ipcRenderer.invoke('voice:get'),
  voiceDevices: () => ipcRenderer.invoke('voice:devices'),
  voiceTest: (text) => ipcRenderer.invoke('voice:test', text),
  voiceKey: (key) => ipcRenderer.invoke('voice:key', key),
  onVoice: on('voice:state'),
  onVoiceSound: on('voice:sound'),
  onVoiceLevel: on('voice:level'),
  testVoiceSound: (name) => ipcRenderer.send('voice:sound-test', name),
  onSchedSelect: on('sched:select'),

  onSaver: on('saver:state'),
  previewSaver: (mode) => ipcRenderer.send('saver:preview', mode),

  media: () => ipcRenderer.invoke('media:get'),
  onMedia: on('media:update'),
  toggleMedia: (id) => ipcRenderer.send('media:toggle', id),
  handoffMedia: (to) => ipcRenderer.invoke('media:handoff', to),
  watch: () => ipcRenderer.invoke('watch:get'),
  setWatchAway: (on) => ipcRenderer.invoke('watch:away', on),
  checkWatchPort: () => ipcRenderer.invoke('watch:check'),
  onWatch: on('watch:changed'),
  startup: () => ipcRenderer.invoke('startup:get'),
  setStartup: (on) => ipcRenderer.invoke('startup:set', on),

  steam: () => ipcRenderer.invoke('steam:get'),
  onSteam: on('steam:update'),

  mail: () => ipcRenderer.invoke('mail:get'),
  saveMailAccount: (input) => ipcRenderer.invoke('mail:save', input),
  testMailAccount: (input) => ipcRenderer.invoke('mail:test', input),
  removeMailAccount: (id) => ipcRenderer.send('mail:remove', id),
  refreshMail: () => ipcRenderer.send('mail:refresh'),
  onMail: on('mail:changed'),
  calendar: () => ipcRenderer.invoke('cal:get'),
  connectCalendar: (input) => ipcRenderer.invoke('cal:connect', input),
  disconnectCalendar: () => ipcRenderer.send('cal:disconnect'),
  setCalendar: (patch) => ipcRenderer.send('cal:set', patch),
  syncCalendar: () => ipcRenderer.send('cal:sync'),
  onCalendar: on('cal:changed'),
  openHelp: (key) => ipcRenderer.send('help:open', key),

  action: (name, arg) => ipcRenderer.send('action', name, arg),

  addTodo: (text) => ipcRenderer.send('todo:add', text),
  closeQuickAdd: () => ipcRenderer.send('quick:close'),
});
