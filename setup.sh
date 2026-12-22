#!/bin/sh
# Guided setup: makes sure Node.js is here (asks before installing anything), then starts the setup screens.
# Nothing is installed or changed without a yes. Prefer no questions? Just run ./start.
set -e
self=$0
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case $link in /*) self=$link ;; *) self=$(dirname "$self")/$link ;; esac
done
cd "$(dirname "$self")"

if [ ! -t 0 ] || [ ! -t 1 ]; then echo "setup.sh asks questions, so run it in a terminal. Without questions: ./start"; exit 1; fi

node_ok() { command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ]; }
ask() { printf '%s [y/N] ' "$1"; read -r answer; case $answer in [yY]*) return 0 ;; *) return 1 ;; esac; }
by_hand() { echo "Install Node.js 20 or newer from https://nodejs.org/en/download and run ./setup.sh again."; exit 1; }

if ! node_ok; then
  if command -v node >/dev/null 2>&1; then echo "pi-c2 needs Node.js 20 or newer with npm. This computer has Node.js $(node -v)."
  else echo "pi-c2 needs Node.js 20 or newer. It isn't installed yet."; fi
  if [ "$(uname -s)" = Darwin ] && command -v brew >/dev/null 2>&1; then
    ask "Install it with Homebrew (brew install node)?" || by_hand
    brew install node
  elif command -v apt-get >/dev/null 2>&1; then
    # Older systems offer a Node.js that is too old; installing that would not help.
    offered=$(apt-cache policy nodejs 2>/dev/null | sed -n 's/^ *Candidate: *\([0-9][0-9]*\)\..*/\1/p')
    [ "${offered:-0}" -ge 20 ] || { echo "The version your system offers is too old${offered:+ ($offered)}."; by_hand; }
    ask "Install it with apt (sudo apt-get install nodejs npm)?" || by_hand
    # Packages from nodesource.com include npm and conflict with Debian's npm package.
    sudo apt-get install -y nodejs
    command -v npm >/dev/null 2>&1 || sudo apt-get install -y npm
  else
    by_hand
  fi
  hash -r
  node_ok || by_hand
fi

exec ./start setup "$@"
