// A stand-in for a Raspberry Pi: a real SSH server that runs commands in a temporary home folder with its own tmux.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import ssh2 from 'ssh2';

export async function fakePi({ user = 'pi', password = 'raspberry', name = 'fakepi', host = '127.0.0.1', port = 0, ips = '', macs = [], forwards = {}, acceptKeys = true, hostKey, sudoPassword = '', rebootMs = 300, reallyReboots = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fakepi-'));
  fs.mkdirSync(path.join(home, 'bin'));
  fs.writeFileSync(path.join(home, 'bin', 'hostname'), `#!/bin/sh\nif [ "$1" = -I ]; then echo "${ips}"; else echo ${name}; ${macs.map((m) => `echo "mac|${m}"; `).join('')}fi\n`, { mode: 0o755 });
  // Pretend sudo, reboot, boot id and network cards (this computer's own would make all fake Pis the same machine).
  // Everything else is the real program.
  const script = (file, text) => fs.writeFileSync(path.join(home, 'bin', file), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(home, 'boot_id'), 'boot-1\n');
  script('cat', `[ "$1" = /proc/sys/kernel/random/boot_id ] && exec /bin/cat ${home}/boot_id\ncase "$1" in /sys/class/net/*) exit 0 ;; esac\nexec /bin/cat "$@"`);
  script('sudo', `if [ "$1" = -n ]; then shift; [ -n "${sudoPassword}" ] && exit 1; exec "$@"; fi
[ "$1" = -S ] && { read -r p; [ "$p" = "${sudoPassword}" ] || { echo "Sorry, try again. no password was provided" >&2; exit 1; }; shift 3; }
exec "$@"`);
  // `peerchat.unit`, when a test writes it, is what systemd knows about a user service called peerchat.
  script('systemctl', `[ "$1" = reboot ] && touch ${home}/reboot-now
[ "$1 $2" = "--user show" ] && cat ${home}/peerchat.unit 2>/dev/null
[ "$1 $2" = "--user start" ] && touch ${home}/peerchat-started
exit 0`);
  const env = { HOME: home, TMUX_TMPDIR: home, PATH: `${home}/bin:${process.env.PATH}`, SHELL: '/bin/sh', TERM: 'xterm-256color', LANG: 'C.UTF-8', PS1: `${user}@${name}:~ $ ` };
  const key = hostKey || ssh2.utils.generateKeyPairSync('ed25519').private;
  let closed = false;
  const clients = new Set();
  const seen = { passwordLogins: 0, keyLogins: 0 };

  const server = new ssh2.Server({ hostKeys: [key] }, (client) => {
    clients.add(client);
    client.on('error', () => {}).on('close', () => clients.delete(client));
    client.on('authentication', (ctx) => {
      if (ctx.username !== user) return ctx.reject(['password', 'publickey']);
      if (ctx.method === 'password' && ctx.password === password) { seen.passwordLogins++; return ctx.accept(); }
      if (ctx.method === 'publickey' && acceptKeys) {
        const file = path.join(home, '.ssh', 'authorized_keys');
        const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : [];
        if (lines.some((l) => l.split(' ')[1] === ctx.key.data.toString('base64'))) {
          if (!ctx.signature) return ctx.accept();
          const pub = ssh2.utils.parseKey(`ssh-ed25519 ${ctx.key.data.toString('base64')}`);
          if (pub.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) { seen.keyLogins++; return ctx.accept(); }
        }
      }
      return ctx.reject(['password', 'publickey']);
    });
    client.on('tcpip', (accept, reject, info) => {
      const socket = net.connect(forwards[info.destPort] || 1, '127.0.0.1');
      socket.on('error', () => reject()).once('connect', () => { const s = accept(); s.on('error', () => {}); socket.pipe(s).pipe(socket); });
    });
    client.on('session', (accept) => {
      const session = accept();
      let pty = null;
      session.on('pty', (ok, _no, info) => { pty = info; ok?.(); });
      let child;
      session.on('window-change', (ok, _no, size) => {
        ok?.();
        spawn('/bin/sh', ['-c', `t=$(ps -o tty= --ppid ${child?.pid} | head -1 | tr -d ' ') && stty -F /dev/$t cols ${size.cols} rows ${size.rows}`], { stdio: 'ignore' });
      });
      const run = (command) => (ok) => {
        const stream = ok();
        // `script` gives the command a real terminal.
        child = pty
          ? spawn('script', ['-qfec', `stty cols ${pty.cols} rows ${pty.rows}; ${command}`, '/dev/null'], { env, cwd: home, detached: true })
          : spawn('/bin/sh', ['-c', command], { env, cwd: home });
        stream.pipe(child.stdin);
        child.stdin.on('error', () => {});
        child.stdout.on('data', (d) => stream.write(d));
        child.stderr.on('data', (d) => stream.stderr.write(d));
        child.on('close', (code) => { if (stream.writable) { stream.exit(code ?? 1); stream.end(); } });
        stream.on('close', () => {
          child.stdout.destroy(); // like a real server: whatever still prints gets SIGPIPE
          try { if (pty) process.kill(-child.pid, 'SIGHUP'); } catch { /* already gone */ }
        });
      };
      session.on('exec', (ok, _no, info) => run(info.command)(ok));
      session.on('shell', (ok) => run('exec sh -i')(ok));
    });
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  const listenOn = server.address().port;
  const tick = setInterval(() => {
    if (!fs.existsSync(path.join(home, 'reboot-now'))) return;
    fs.rmSync(path.join(home, 'reboot-now'));
    for (const c of clients) c.end();
    if (!reallyReboots) return;
    server.close();
    spawn('tmux', ['kill-server'], { env, stdio: 'ignore' });
    setTimeout(() => {
      fs.writeFileSync(path.join(home, 'boot_id'), `boot-${Date.now()}\n`);
      server.listen(listenOn, '127.0.0.1');
    }, rebootMs);
  }, 50);

  return {
    port: listenOn, key, seen, env,
    sh: (command) => new Promise((resolve) => {
      const c = spawn('/bin/sh', ['-c', command], { env, cwd: home });
      let out = '';
      c.stdout.on('data', (d) => { out += d; });
      c.on('close', () => resolve(out.trim()));
    }),
    home, forwards, // forwards: what listens inside the machine, {port there: port here}
    drop() { for (const c of clients) c.end(); },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(tick);
      this.drop();
      await new Promise((resolve) => server.close(resolve));
      await this.sh('tmux kill-server 2>/dev/null');
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}
