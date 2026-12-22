// Try pi-c2 without any Pi: three pretend machines on this computer (needs tmux and Linux's `script`), and throwaway settings.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startApp } from '../server/app.js';
import { fakePi } from './fake-pi.js';

process.env.PI_C2_SECRETS = 'file';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-c2-demo-'));
const app = await startApp({ port: Number(process.env.PI_C2_PORT || 7423), dataDir, autoScan: false });
const pis = [];
for (const [name, session, command] of [['kitchen', 'main', 'ls -l /etc | head -14; uptime'], ['garage', '0', 'seq 1 60 | column -c 90'], ['attic', 'work', 'free -h; uptime']]) {
  const pi = await fakePi({ name });
  pis.push(pi);
  await pi.sh(`tmux new-session -d -s ${session} -x 100 -y 30; tmux set -g status-right %H:%M; tmux send-keys -t ${session}: ${JSON.stringify(command)} Enter`);
  await app.machines.login({ host: '127.0.0.1', port: pi.port, username: 'pi', kind: 'password', secret: 'raspberry', installKey: true });
}
console.log(`Demo: ${app.url}\nCtrl-C stops it and removes everything it made.`);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await app.close();
    await Promise.all(pis.map((p) => p.close()));
    fs.rmSync(dataDir, { recursive: true, force: true });
    process.exit(0);
  });
}
