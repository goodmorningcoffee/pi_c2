#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { startApp } from '../server/app.js';
import { askForLink, defaultDataDir } from '../server/store.js';

const fail = (text) => { console.error(text); process.exit(1); };
const readArgs = () => parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string', short: 'p', default: process.env.PI_C2_PORT || '7422' },
    'data-dir': { type: 'string' },
    service: { type: 'boolean', default: false },
    'no-open': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});
let args;
try { args = readArgs(); } catch (err) { fail(`${err.message.split('. ')[0].replace(/\.$/, '')}. See ./start --help.`); }
const { values, positionals } = args;
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`${values.port} is not a port. Choose a number from 1 to 65535.`);
const dataDir = values['data-dir'];
// The running pi-c2 may see this folder under another name (in Docker), so its answer is not used for the path.
const linkFile = () => path.join(path.resolve(dataDir || defaultDataDir()), 'open.html');

if (values.help) {
  console.log(`pi-c2: every Pi's terminal in one browser page

  ./start [--port 7422] [--data-dir DIR] [--no-open]
  ./setup.sh    guided setup: how to run it, find your Pis, log in

  --port      port on 127.0.0.1 (default 7422)
  --data-dir  where settings are kept (default ~/.config/pi-c2)
  --no-open   print the address instead of opening the browser
  --service   for automatic starts: print no login link, open nothing`);
  process.exit(0);
}

// The browser gets the path of a private file, not the link: other users can read a program's arguments.
function openBrowser(file) {
  if (values['no-open'] || values.service) return;
  const [cmd, opts] =
    process.platform === 'darwin' ? ['open', [file]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', file]]
    : ['xdg-open', [file]];
  spawn(cmd, opts, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}
const linkText = (url) => `If your browser doesn't show the page, use this link. It works once, within 10 minutes:

  ${url}`;

if (positionals[0] === 'setup') {
  const { setup } = await import('../setup/setup.js');
  const { Cancelled } = await import('../setup/tui.js');
  try {
    const { start, link } = await setup({ port, dataDir });
    if (link) { console.log(linkText(link.url)); if (process.platform !== 'linux' || process.env.DISPLAY || process.env.WAYLAND_DISPLAY) openBrowser(linkFile()); }
    if (!start) process.exit(0);
  } catch (err) {
    console.error(err instanceof Cancelled ? '\nSetup stopped. Run ./setup.sh to continue, or ./start to begin right away.' : `\n${err.message}`);
    process.exit(1);
  }
} else if (positionals.length) {
  fail(`Unknown command: ${positionals[0]}. See ./start --help.`);
}

const app = await startApp({ port, dataDir }).catch(async (err) => {
  if (err.running && values.service) {
    console.error('pi-c2 is already running, so this one stops.');
    process.exit(0);
  }
  if (err.running) {
    const link = await askForLink(err.running);
    if (link) {
      console.log(`pi-c2 is already running on http://127.0.0.1:${err.running.port}, so here is a new link to it.\n\n${linkText(link.url)}\n\nTo restart it, stop the other one first (${err.running.docker ? 'docker compose down' : 'Ctrl-C in its terminal'}).`);
      openBrowser(linkFile());
      process.exit(0);
    }
    console.error(`pi-c2 is already running (process ${err.running.pid}), but it doesn't answer. If it is suspended, continue it with fg. Otherwise stop it and start again.`);
  } else if (err.code === 'EADDRINUSE') {
    console.error(`Port ${values.port} is in use. Try another one: --port 7423.`);
  } else {
    console.error(err.message);
  }
  process.exit(1);
});

// A service's output goes to a log that others may read, so no link there.
if (values.service) console.log(`pi-c2 is running on http://127.0.0.1:${app.port}`);
else console.log(`pi-c2 is running on http://127.0.0.1:${app.port}

${linkText(app.url)}

For another link, start pi-c2 again while this one runs. Ctrl-C stops it; your tmux sessions keep running.`);

openBrowser(app.linkFile());

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, async () => { await app.close(); process.exit(0); });
}
