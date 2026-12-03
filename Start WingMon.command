#!/bin/sh
# macOS: double-click to start WingMon. The first run downloads what it needs.
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Get it from https://nodejs.org and run this again."
  printf "Press Return to close."
  read -r _
  exit 1
fi

# npm can install the electron package without its binary.
if [ ! -d node_modules/electron/dist/Electron.app ]; then
  echo "First run: installing, this takes a minute..."
  npm install
  [ -d node_modules/electron/dist/Electron.app ] || node node_modules/electron/install.js
  if [ ! -d node_modules/electron/dist/Electron.app ]; then
    echo "Install failed. See the messages above."
    printf "Press Return to close."
    read -r _
    exit 1
  fi
fi

# Start it detached, so this Terminal window can be closed.
nohup node_modules/.bin/electron . >/dev/null 2>&1 &
echo "WingMon is starting. You can close this window."
