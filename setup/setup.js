// The guided setup, started by ./setup.sh. It uses the same code as the page for scanning and logging in.
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Machines } from '../server/machines.js';
import { openSecrets } from '../server/secrets.js';
import { Store, askForLink, lock, readLock } from '../server/store.js';
import { inspect, recommend } from './computer.js';
import * as service from './service.js';
import { bold, choose, dim, green, input, red, say, select, wait, yellow } from './tui.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WAYS = {
  manual: { label: 'When I need it', note: 'You start it with ./start and stop it with Ctrl-C.' },
  service: { label: 'Always on', note: process.platform === 'darwin' ? 'It starts by itself when you log in to this Mac.' : 'It starts by itself with this computer.' },
  docker: { label: 'Always on, in Docker', note: 'The same, inside a container. Choose this if you already run everything in Docker.' },
};

/** @returns {Promise<{start: boolean, link?: object}>} whether to go on and start pi-c2 here, or a link to one that runs */
export async function setup({ port, dataDir, computer, scan = (machines) => machines.runScan() }) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Setup asks questions, so run it in a terminal.');
  console.log(`\n  ${bold('pi-c2 setup')}\n`);
  const c = computer || await wait('Looking at this computer', inspect());
  const row = (name, value) => console.log(`  ${dim(name.padEnd(10))} ${value}`);
  row('Computer', c.model);
  row('System', `${c.system}, ${c.arch}, ${c.memoryMb >= 1024 ? `${Math.round(c.memoryMb / 1024)} GB` : `${c.memoryMb} MB`} of memory`);
  row('Node.js', `${c.node} ${green('✓')}`);
  row('Docker', c.docker ? `${c.docker} ${green('✓')}` : dim('not found, and not needed'));
  row('AWS CLI', c.aws ? `${c.aws} ${green('✓')}${c.awsProfiles.length ? dim(`  profiles: ${c.awsProfiles.join(', ')}`) : ''}` : dim('not found, and not needed'));
  console.log();
  if (c.aws) say("pi-c2 can't list your EC2 machines through the AWS CLI yet; that is planned. You can already add one by its address.\n");

  // --- how to run it
  const { ways, recommended, why, notes } = recommend(c);
  for (const n of notes) say(`${yellow('!')} ${n}\n`);
  const hadService = service.isInstalled();
  const options = ways.map((value) => ({ value, ...WAYS[value], label: WAYS[value].label + (value === recommended ? ' (recommended)' : '') + (value === 'service' && hadService ? ' (as it is now)' : ''), note: value === recommended ? `${WAYS[value].note} ${why}` : WAYS[value].note }));
  const way = await select('How do you want to run pi-c2?', options, ways.indexOf(hadService ? 'service' : recommended));
  if (way === 'docker') process.env.PI_C2_SECRETS = 'file'; // a container can't use this computer's keyring

  const store = new Store(dataDir);
  if (hadService && way !== 'service') {
    await wait('Turning off the automatic start', service.remove());
    say(`${green('✓')} pi-c2 no longer starts by itself.\n`);
  }

  // --- find machines and log in
  try { await lock(store); } catch (err) {
    if (!err.running) throw err;
    if (way === 'service' && hadService) { await wait('Restarting pi-c2', service.install(serviceOptions(port, store.dir), store.dir)); return finishAlwaysOn(c, store, way); }
    const { docker } = err.running;
    if (way === 'docker' && docker) { await startDocker(port, store.dir); return finishAlwaysOn(c, store, way); } // builds it again if something changed
    say(`pi-c2 is running already${docker ? ' in Docker' : ''}, so scan and log in on its page.${way === 'manual' && !docker ? '' : ` To change how it runs, stop it first (${docker ? 'docker compose down' : 'Ctrl-C in its terminal'}) and run ./setup.sh again.`}\n`);
    return { start: false, link: await askForLink(err.running) };
  }
  const machines = new Machines(store, await openSecrets(store));
  if (machines.list.length) say(`Already saved: ${machines.list.map((m) => m.name).join(', ')}\n`);
  const now = await select('Find your Pis and log in to them now?', [
    { value: true, label: 'Scan my network now', note: 'It asks every address on your local network whether SSH answers.' },
    { value: false, label: 'Later, on the page', note: 'The page does the same with a few clicks. pi-c2 then scans only when you ask, which you can change in its settings.' },
  ], c.isEc2 || c.inContainer ? 1 : 0);
  store.data.settings.scanAtStart = now;
  store.save();
  if (now) await findAndLogIn(machines, scan, way);
  machines.stopAll();

  // --- run it
  if (way === 'manual') {
    console.log();
    return { start: await select('Start pi-c2 now?', [{ value: true, label: 'Yes, and open the page' }, { value: false, label: 'No, I will run ./start myself' }]) };
  }
  if (way === 'service') {
    if (c.platform === 'darwin' && /^\/Users\/[^/]+\/(Documents|Desktop|Downloads)\//.test(ROOT)) {
      say(`${yellow('!')} pi-c2 is in a folder that macOS protects, so it may not be allowed to start by itself from there. If it doesn't start, move it, for example to ~/pi-c2, and run ./setup.sh again.\n`);
    }
    await wait('Starting pi-c2', service.install(serviceOptions(port, store.dir), store.dir));
  } else await startDocker(port, store.dir);
  return finishAlwaysOn(c, store, way);
}

const serviceOptions = (port, dataDir) => [...(port === 7422 ? [] : ['--port', String(port)]), '--data-dir', dataDir];

async function findAndLogIn(machines, scan, way) {
  await wait('Scanning your network, about 5 seconds', scan(machines));
  if (machines.scan.error) say(`${red('✗')} ${machines.scan.error}`);
  const fresh = machines.found.filter((d) => d.ssh && !machines.list.some((m) => m.host === d.host && m.port === d.port));
  const off = machines.found.filter((d) => !d.ssh && d.isPi);
  if (off.length) say(`${yellow('!')} Raspberry Pi without SSH: ${off.map((d) => d.name || d.host).join(', ')}. Turn SSH on with sudo raspi-config, under Interface Options.\n`);
  if (!fresh.length) {
    say('No new machines with SSH were found. You can scan again on the page.');
    if (process.platform === 'darwin' && !machines.found.length) say('On a Mac, first allow it: System Settings, Privacy & Security, Local Network, and switch on your terminal app.');
    return;
  }
  fresh.sort((a, b) => b.isPi - a.isPi);
  const width = Math.max(...fresh.map((d) => (d.name || '').length));
  const chosen = await choose('Which machines do you want to log in to?', fresh.map((d) => ({ value: d, on: d.isPi, label: `${d.host.padEnd(15)}  ${(d.name || '').padEnd(width)}${d.isPi ? '  Raspberry Pi' : ''}` })));
  if (!chosen.length) return;

  let login = null;
  for (const [i, d] of chosen.entries()) {
    const name = d.name || d.host;
    console.log(`\n  ${bold(name)} ${dim(d.host)}\n  ${dim(`Host key ${d.hostKey || 'unknown'}`)}`);
    if (login && !(await select(`Use the same login for ${name}?`, [{ value: true, label: `Yes, log in as ${login.username}` }, { value: false, label: 'No, enter another one' }]))) login = null;
    for (;;) {
      login ||= await askLogin(way);
      try {
        const id = await wait(`Logging in to ${name}`, machines.login({ ...login, host: d.host, port: d.port, expectedHostKey: d.hostKey }));
        say(`${green('✓')} ${machines.machine(id).name} is saved.${login.installKey ? " It has pi-c2's key now; your password was not saved." : ''}`);
        break;
      } catch (err) {
        say(`${red('✗')} ${err.message}`);
        login = null;
        const more = chosen.length > i + 1 ? 'Skip this machine' : 'Skip it, I will do this on the page';
        if (!(await select('Try again?', [{ value: true, label: 'Yes' }, { value: false, label: more }]))) break;
      }
    }
  }
}

async function askLogin(way) {
  const username = await input('Username');
  // A container can't read key files outside its own folder.
  const kind = way === 'docker' ? 'password' : await select('How do you log in?', [{ value: 'password', label: 'With a password' }, { value: 'key', label: 'With an SSH key file' }]);
  if (kind === 'key') {
    return { username, kind, keyPath: await input('Key file', { value: '~/.ssh/id_ed25519' }), secret: await input('Passphrase of the key, or nothing', { secret: true, optional: true }) };
  }
  const secret = await input('Password', { secret: true });
  const installKey = await select('Keep using the password?', [
    { value: true, label: "Use it once, to add pi-c2's own SSH key (recommended)", note: 'After that the password is not needed and not saved.' },
    { value: false, label: 'Save the password' },
  ]);
  return { username, kind, secret, installKey };
}

/** Docker's own output is worth seeing: a first build takes minutes. */
function startDocker(port, dataDir) {
  console.log(`\n  ${dim('docker compose up --detach --build')}\n`);
  const env = { ...process.env, PI_C2_PORT: String(port), PI_C2_DATA: dataDir, PI_C2_UID: String(process.getuid()), PI_C2_GID: String(process.getgid()) };
  return new Promise((resolve, reject) => {
    spawn('docker', ['compose', 'up', '--detach', '--build'], { cwd: ROOT, env, stdio: 'inherit' })
      .on('error', reject).on('close', (code) => (code === 0 ? resolve() : reject(new Error('Docker could not start pi-c2. The reason is above.'))));
  });
}

/** Wait until it answers, then say how to reach it from here. */
async function finishAlwaysOn(c, store, way) {
  const link = await wait('Waiting for pi-c2', (async () => {
    for (let i = 0; i < 40; i++) {
      const running = readLock(store);
      const answer = running && await askForLink(running);
      if (answer) return answer;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return null;
  })());
  const logs = way === 'docker' ? 'docker compose logs' : c.platform === 'darwin' ? path.join(store.dir, 'service.log') : 'journalctl --user -u pi-c2';
  if (!link) throw new Error(`pi-c2 didn't start. Its log: ${logs}`);
  console.log();
  say(`${green('✓')} pi-c2 is running${way === 'docker' ? ' in Docker' : ''} and starts by itself from now on.`);
  if (way === 'service' && c.platform === 'linux' && (c.headless || c.overSsh) && !(await service.startAtBoot())) {
    say(`${yellow('!')} One more step, or it stops when you log out: sudo loginctl enable-linger ${os.userInfo().username}`);
  }
  if (c.headless || c.overSsh) {
    const { port } = new URL(link.url);
    say(`\nIt only listens on this computer itself. To open it on another one, run this there and keep it open:\n\n  ssh -L ${port}:127.0.0.1:${port} ${os.userInfo().username}@${os.hostname()}\n\nThen open the link below there.`);
  }
  say(`\n${dim(`For a new link: ./start. To change this: ./setup.sh. Log: ${logs}`)}\n`);
  return { start: false, link };
}
