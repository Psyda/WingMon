<p align="center">
  <img src="docs/hero.png" alt="WingMon on a small desk display, with the matching watch face" width="100%">
</p>

<p align="center">
  <img alt="Windows" src="https://img.shields.io/badge/Windows-10%20%7C%2011-2b7cd3">
  <img alt="macOS" src="https://img.shields.io/badge/macOS-experimental-8b93a1">
  <img alt="Electron" src="https://img.shields.io/badge/built%20with-Electron-47848f">
  <a href="https://github.com/Psyda/WingMon-Watch"><img alt="WingMon Watch" src="https://img.shields.io/badge/watch%20face-WingMon%20Watch-e8a15b"></a>
</p>

# WingMon

A dashboard for a tiny second screen on your desk: clock, to-dos, schedule, unread mail, what's
playing, system load, and what Claude Code is working on. Runs on Windows, and experimentally on macOS.

There is a matching Wear OS watch face, **[WingMon Watch](https://github.com/Psyda/WingMon-Watch)**, in its own project. The two are separate:
WingMon works fine without a watch, and the watch face gets everything it shows from WingMon.

## On the desk

<p align="center">
  <img src="docs/desk-clocks.jpg" alt="Close-up of the two clocks on the display: local time on top, Curitiba time under it, with a handwritten note pointing at it that reads Love you Laura" width="62%">
  &nbsp;
  <img src="docs/desk-device.jpg" alt="WingMon running on a small display behind a keyboard" width="28%">
</p>

<p align="center"><em>Two times at a glance: mine, and Laura's in Curitiba.</em></p>

## Six themes

<p align="center">
  <img src="docs/themes.gif" alt="The home page cycling through the six themes" width="720">
</p>

Ember, Glacier, Synthwave, Terminal, OLED and Paper. Switch with a hotkey, from the tray, or in
Settings; a paired watch follows along.

## What it shows

![The to-do, schedule, Claude, system and mail pages](docs/pages.png)

| Page | |
| --- | --- |
| Home | Clock, an optional second clock for another time zone, CPU / GPU / memory meters, next event, open to-dos, what's playing, Steam downloads, Claude status, unread mail |
| To-do | A list with sub-tasks |
| Schedule | Week and month views, optionally synced with an online calendar |
| Claude | What each Claude Code session is doing, step by step |
| System | CPU, GPU, memory and network in more detail |
| Mail | Unread messages from your inboxes (read-only) |

![Two players with a Steam download, voice commands, and a screensaver](docs/extras.png)

Plus a screensaver, global hotkeys, and optional voice commands.

## Install

You need [Node.js](https://nodejs.org) 20 or newer.

### Windows

1. Download this project (or `git clone` it).
2. Double-click **`Start WingMon.cmd`**. The first run installs what it needs, then starts the app.

### macOS (experimental)

Tested on an Apple Silicon Mac (M4, macOS 26) with a 960×640 USB-C display. Some features still differ, see below.

1. Download this project (or `git clone` it).
2. Double-click **`Start WingMon.command`**. If macOS refuses because the file came from the
   internet, right-click it and choose **Open** the first time.
3. macOS will ask for permission to control Spotify and Music (that is how WingMon reads what is
   playing), and to use the keychain (where the key for saved sign-ins is kept).

What differs on a Mac:

| | Windows | macOS |
| --- | --- | --- |
| What's playing | Anything Windows knows about, browsers included | Spotify and Music only |
| System page | CPU, memory, network, NVIDIA GPU, CPU temperature | CPU, memory, network and Apple Silicon GPU (no temperatures) |
| Steam downloads | Yes | Yes |
| Voice | Yes | Yes, with the venv made the macOS way (see below) |
| Watch setup | `setup.cmd` in WingMon Watch | Not yet: the watch setup script is Windows-only |
| Quick panel keys | Ctrl+key | ⌘+key |

### Either system

From a terminal, the launcher is the same as:

```
npm install
npm start
```

WingMon shows itself on the smallest non-primary display it finds, and runs in a normal window when
there is only one screen. It lives in the system tray (the menu bar on a Mac): click the icon for
settings, right-click for the menu. To have it start when you log in, turn that on in Settings.

### Picking the display

If it lands on the wrong screen, run `npm run displays` to list your displays, then put the size and
label of the right one in `config.json`:

```json
{ "display": { "width": 960, "height": 640, "label": "HDMI" }, "logicalWidth": 480 }
```

## Setup

The first time it starts, WingMon opens a short setup guide. Every step can be skipped, and all of it
can be changed later in Settings. You can reopen it from the tray menu: **Setup guide…**

1. **Theme.**
2. **Email.** Gmail, Zoho, Yahoo, iCloud, Fastmail, or any IMAP server, using an app password.
   Outlook / Hotmail accounts are not supported: Microsoft only allows sign-in through its own page.
3. **Calendar.** Zoho Calendar or any CalDAV server. Google Calendar is not supported yet. Without a
   calendar, events are simply kept on this PC.
4. **Second clock.** Another time zone under the main clock, with a live preview. "Romance mode" adds
   a beating heart, and it can have its own color.
5. **Watch.** Status of the watch link, if you use WingMon Watch.

## Optional extras

### Claude Code status

`hooks/claude-status.js` is a Claude Code hook that records what each session is doing. To turn it
on, add it to the `hooks` section of your Claude Code `settings.json`, once for each of these events:
`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PermissionRequest`, `Notification`,
`Stop`, `SessionEnd`.

```json
"PreToolUse": [{ "hooks": [{ "type": "command", "command": "node", "args": ["C:/path/to/wingmon/hooks/claude-status.js"], "async": true }] }]
```

The hook never prints anything and always exits successfully, so it cannot block a session.

### Spotify hand-off

Lets you move what Spotify is playing between this PC and your phone, picking up where it left off.
Needs Spotify Premium.

1. Create an app at [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard) with
   the redirect URI `http://127.0.0.1:8766/callback` and the Web API ticked.
2. Put its Client ID in `data/spotify.json`: `{ "clientId": "..." }`
3. Start WingMon and choose **Connect Spotify…** in the tray menu.

Click a Spotify song's title on the display to move it.

### Voice commands

Voice runs entirely on this PC: a Python listener transcribes with Whisper, and a local model
(Ollama) or OpenRouter turns the sentence into an action.

```
python -m venv .venv
.venv\Scripts\python -m pip install -r voice\requirements.txt
```

On macOS: `python3 -m venv .venv && .venv/bin/python -m pip install -r voice/requirements.txt`

Then turn it on in Settings, where you also pick the microphone, wake word and model.

### Watch

Get [WingMon Watch](https://github.com/Psyda/WingMon-Watch) and run its `setup.cmd`. It installs the watch face, turns on WingMon's
watch link, and pairs the two. The link is off until then.

At home the watch talks to this PC directly over your network. To use it **away from home**, turn on
**Watch > Use away from home** in the tray menu, and forward the port it names (8765 unless you
changed it) on your router to this PC. The tray menu and Settings say whether the port is open.
Everything between the watch and the PC is encrypted, and only a paired watch can make a request.

### Stream Deck

With Elgato's Stream Deck software installed, open **Settings > Stream Deck** and click
**Set up Stream Deck**. WingMon adds itself to that software as a plugin, puts a page of buttons at
the front of the deck's profile, and restarts the software once. The buttons are drawn by WingMon,
so they follow the theme and show live information: the time, open to-dos, the next event, what
Claude is doing, unread mail, what is playing, processor load.

| | |
| --- | --- |
| Home, To-do, Schedule, Claude, System, Mail | Show that page (Schedule again: week / month; hold Mail: check now) |
| Back, Play / pause, Skip | The player the display shows first |
| Voice | Press: give a command without the wake word (again: cancel). Hold: mute |
| Add | Open the quick panel |
| Theme, Dimmer, Brighter, Blank | The display's look and brightness |
| Screensaver, Next to-do (hold: tick it off), Next event, Previous / Next page, Settings | More buttons, in the WingMon group of the Stream Deck software |

Rearrange them in the Stream Deck software like any other buttons. While WingMon is not running
they show plain icons and do nothing. The link between the two stays on this PC (127.0.0.1) and
needs the token in `data/deck.json`.

## Hotkeys

All of these work from anywhere and can be changed in Settings.

| | |
| --- | --- |
| `Ctrl+Alt+A` | Quick panel (add a to-do) |
| `Ctrl+Alt+D` | Settings |
| `Ctrl+Alt+Left` / `Right` | Previous / next page |
| `Ctrl+Alt+1` … `6` | Jump to a page |
| `Ctrl+Alt+M` | Schedule: week / month |
| `Ctrl+Alt+T` | Next theme |
| `Ctrl+Alt+=` / `-` | Brighter / dimmer |
| `Ctrl+Alt+0` | Blank the display |
| `Ctrl+Alt+H` | Talk (voice) |
| `Ctrl+Alt+V` | Mute voice |

## Your data

Everything WingMon stores is in the `data` folder next to the app, which is not part of the project:
settings, to-dos, events, mail and calendar accounts, the watch link's token. Passwords and sign-in
tokens in there are encrypted, with a key that Windows protects for your account and that lives in
`%APPDATA%\wingmon`. So they only work for your Windows account on this PC: after moving `data` to
another PC, or losing that folder, sign in to your mail, calendar and Spotify again. Nothing is sent
anywhere except to the services you connect.

## Development

- `renderer/` is the display and the settings window; `main.js` is the app; each of `mail.js`,
  `calendar.js`, `media.js`, `spotify.js`, `steam.js`, `stats.js`, `voice.js` and `watch.js` is one feature.
- `renderer/themes.css` and `themes.json` define the themes. The watch face is generated from them.
- Screenshots of every page: start with `TINY_SHOT_DIR=<folder>` set (add `TINY_SHOT_ONLY=quick` for
  a short run).
- `node tools/watch-probe.js` talks to the running app's watch link the way a watch does.
