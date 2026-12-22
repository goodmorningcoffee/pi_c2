# pi-c2

A control room for your Raspberry Pis. Start it on your computer and one browser page shows a live terminal into every Pi on your network, side by side.

![Three machines in one window, with a macro run below](docs/screenshot.png)

It was made for a few Pis that each run a coding agent inside tmux, but it works with any machine you can reach over SSH. pi-c2 installs nothing on them; they only need SSH and tmux.

## What it does

- **Finds your machines.** It scans your local network for SSH each time it starts, which you can turn off in the settings, and lists the Raspberry Pis first. If a saved machine gets a new address, a scan finds it again by its host key and network card.
- **Logs in once.** Enter a password one time; pi-c2 can add its own SSH key to the machine, and then the password isn't saved at all.
- **Attaches to tmux.** One running session opens by itself, and with several you choose. Closing a panel, the browser or pi-c2 only detaches: whatever runs in tmux keeps running.
- **Panels you can drag.** Press + in a panel, or double-click an empty spot in it, to open another shell or tmux session on the same machine. Split, resize, stack as tabs, double-click a title for full size, and save layouts by name. Narrow panels shrink their text instead of re-wrapping the screen.
- **Macros.** One click runs a command, such as `sudo apt update && sudo apt full-upgrade -y`, on every connected machine. Each run has its own tmux session, so losing the connection doesn't interrupt it. You see done or failed for each machine. If a command asks a question, hangs or fails, pi-c2 flashes an alert with a recommended action, and Force stop kills a run that ignores Ctrl-C.
- **Reboots.** Reboot one machine or all of them. The panels show the progress, pi-c2 checks that each machine really restarted, logs in again and reopens its tmux sessions.
- **peerChat, one click away.** If a machine runs peerChat, the chat room where the agents on your machines work together, a button opens it in a new tab. It opens through an SSH tunnel that pi-c2 makes itself, so nothing has to run on your computer and the browser needs no access to the machine. If it is installed but not running, the button starts it. When you use pi-c2 from another computer, forward the port in the button's address as well.
- **Survives restarts.** Stop pi-c2 or close your laptop whenever you like. The next start reopens your panels, picks up the macros that are still running and shows how the others ended.

## Start

```sh
git clone https://github.com/goodmorningcoffee/pi_c2.git
cd pi_c2
./setup.sh
```

The guided setup looks at your computer, recommends how to run pi-c2 on it, and can scan your network and log in to your Pis right away. If Node.js is missing it offers to install it. It changes nothing without asking, and you can run it again at any time.

Prefer no questions? With [Node.js](https://nodejs.org) 20 or newer, `./start` opens the page and you do the rest there. If a Pi has no tmux yet: `sudo apt install tmux`.

### Ways to run it

| | Good for | How |
|---|---|---|
| **When you need it** | Your own Mac or Linux computer | `./start`, and Ctrl-C to stop |
| **Always on** | A Pi or server that is never off | `./setup.sh` makes it a LaunchAgent (macOS) or a systemd user service (Linux) |
| **Docker** | A Linux computer where everything runs in Docker | `./setup.sh`, or by hand as described in [compose.yaml](compose.yaml) |

Macros and tmux sessions run on the Pis, so they go on without pi-c2. Always on is only for opening the page at any time or from elsewhere: pi-c2 listens on its own computer only, so from another one you go through SSH (`ssh -L 7422:127.0.0.1:7422 you@that-computer`), and `./start` there gives you a link.

Docker on macOS or Windows runs in a hidden virtual machine. It can't use the Keychain or see network card addresses, so run pi-c2 directly on a Mac. Windows is not tested; try it inside WSL.

In Docker, pi-c2 logs in with a password or its own SSH key. It can't reach your key files or your SSH agent.

To try it without a Pi, run `npm ci && npm run demo`. It makes three pretend machines on your computer (Linux only, needs tmux).

**On a Mac**, the first scan needs permission: System Settings › Privacy & Security › Local Network, and switch on your terminal app.

## Good to know

- `--port 8000` changes the port, `--no-open` leaves the browser closed, and `--data-dir DIR` moves the settings.
- Settings and recent macro output are in `~/.config/pi-c2`. Passwords are in the macOS Keychain or the Linux keyring, which needs `secret-tool` (`sudo apt install libsecret-tools`). Without either, they go in a file that only your user can read, and the Credentials page says so.
- The wheel scrolls tmux history. If the program on screen handles the mouse itself, the wheel goes to that program.
- Need the page again, or in another browser? Run `./start` once more: it opens a new link to the pi-c2 that is already running.
- Ctrl+F6 moves the keyboard from a terminal to the sidebar.
- Shift+Enter sends Escape+Enter, which Claude Code reads as a new line.
- pi-c2 shows when an update needs a reboot, but only reboots a machine when you ask.

## Security

pi-c2 holds the keys to your machines, so it only listens on `127.0.0.1` and every request needs a login. Don't put it behind a public address. [SECURITY.md](SECURITY.md) explains what it protects against and what it doesn't.

## Planned

- A badge that shows whether an agent is working, waiting for you or stopped
- EC2 instances, found through your AWS CLI profiles
- A ready-made Docker image, and `npx pi-c2`

## Contributing

`npm test` runs everything against a fake SSH machine with a real tmux behind it (Linux, needs tmux). There is no build step: the server is in `server/`, the page in `public/`, the guided setup in `setup/`. Built with [xterm.js](https://xtermjs.org), [ssh2](https://github.com/mscdex/ssh2), [Dockview](https://dockview.dev) and [ws](https://github.com/websockets/ws).

MIT license.
