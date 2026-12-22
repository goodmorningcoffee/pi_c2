// Starting pi-c2 by itself: a LaunchAgent on macOS, a systemd user service on Linux. Neither needs administrator rights.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ask } from './computer.js';

const LABEL = 'io.github.pi-c2';
const PROGRAM = fileURLToPath(new URL('../bin/pi-c2.js', import.meta.url));
const isMac = process.platform === 'darwin';
export const serviceFile = isMac
  ? path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)
  : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user', 'pi-c2.service');

export const isInstalled = () => fs.existsSync(serviceFile);

/** Homebrew's real path changes with every update, so there take the path you would type. Elsewhere that one may be
 *  temporary: fnm makes a new one for every terminal. */
async function nodePath() {
  if (!/\/(Cellar|\.?linuxbrew)\//.test(process.execPath)) return process.execPath;
  const found = await ask('sh', ['-c', 'command -v node']);
  try { if (found && fs.realpathSync(found) === fs.realpathSync(process.execPath)) return found; } catch { /* use ours */ }
  return process.execPath;
}

const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const plist = (args, log) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>${args.map((a) => `<string>${xml(a)}</string>`).join('')}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;

// systemd has its own quoting, where % and $ have a meaning too.
const unitQuote = (s) => `"${s.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
export const unit = (args) => `[Unit]
Description=pi-c2, a control room for your Raspberry Pis

[Service]
ExecStart=${args.map(unitQuote).join(' ')}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;

function must(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 20000 }, (err, _out, stderr) => (err ? reject(new Error(`${cmd} ${args.join(' ')}: ${stderr.trim() || err.message}`)) : resolve()));
  });
}

export async function install(options, dataDir) {
  const args = [await nodePath(), PROGRAM, '--service', ...options];
  fs.mkdirSync(path.dirname(serviceFile), { recursive: true });
  if (isMac) {
    fs.writeFileSync(serviceFile, plist(args, path.join(dataDir, 'service.log')));
    await ask('launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}`]);
    await must('launchctl', ['bootstrap', `gui/${process.getuid()}`, serviceFile]);
  } else {
    fs.writeFileSync(serviceFile, unit(args));
    await must('systemctl', ['--user', 'daemon-reload']);
    await must('systemctl', ['--user', 'enable', 'pi-c2.service']);
    await must('systemctl', ['--user', 'restart', 'pi-c2.service']);
  }
}

export async function remove() {
  if (isMac) await ask('launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}`]);
  else await ask('systemctl', ['--user', 'disable', '--now', 'pi-c2.service']);
  fs.rmSync(serviceFile, { force: true });
  if (!isMac) await ask('systemctl', ['--user', 'daemon-reload']);
}

/** Without "linger", Linux starts a user's services at login and stops them at logout. True when they start at boot. */
export async function startAtBoot() {
  const { username } = os.userInfo();
  const on = async () => (await ask('loginctl', ['show-user', username, '-p', 'Linger', '--value'])) === 'yes';
  if (await on()) return true;
  await ask('loginctl', ['--no-ask-password', 'enable-linger', username]);
  return on();
}
