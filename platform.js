const TEXT = {
  win32: {
    here: 'PC',
    trayIcon: 'tray icon',
    startup: 'Start with Windows',
    showMedia: "Show what's playing (Spotify, YouTube in a browser)",
    defaultMic: 'Windows default microphone',
    quickModifier: 'ctrlKey',
    quickModifierName: 'Ctrl',
    modifiers: { CmdOrCtrl: 'Ctrl+', CommandOrControl: 'Ctrl+' },
    keys: {},
  },
  darwin: {
    here: 'Mac',
    trayIcon: 'menu bar icon',
    startup: 'Start at login',
    showMedia: "Show what's playing (Spotify, Music)",
    defaultMic: 'System default microphone',
    quickModifier: 'metaKey', // Ctrl+number switches Spaces on a Mac
    quickModifierName: '⌘',
    modifiers: { Ctrl: '⌃', Control: '⌃', Alt: '⌥', Option: '⌥', Shift: '⇧', Super: '⌘', Cmd: '⌘', Command: '⌘', CmdOrCtrl: '⌘', CommandOrControl: '⌘', Meta: '⌘' },
    keys: { Left: '←', Right: '→', Up: '↑', Down: '↓', Return: '↩', Esc: '⎋' },
  },
};

module.exports = TEXT[process.platform] || TEXT.win32;
