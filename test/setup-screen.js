// Runs the guided setup against fake machines instead of the real network. Used by setup.test.js, inside tmux.
import { probeHostKey } from '../server/connection.js';
import { setup } from '../setup/setup.js';
import { Cancelled } from '../setup/tui.js';

const [dataDir, ...ports] = process.argv.slice(2);
const computer = {
  platform: 'linux', arch: 'arm64', model: 'Raspberry Pi 5 Model B', system: 'Test OS', memoryMb: 8192, isPi: true, headless: false,
  overSsh: false, node: process.versions.node, docker: null, aws: '2.31.0', awsProfiles: ['default'], canRunService: true,
};
const scan = async (machines) => {
  machines.found = await Promise.all(ports.map(async (port, i) => ({ host: '127.0.0.1', port: Number(port), ssh: true, banner: '', mac: '', name: `pi${i + 1}`, isPi: true, hostKey: await probeHostKey('127.0.0.1', Number(port)) })));
  machines.found.push({ host: '127.0.0.8', port: 22, ssh: false, banner: '', mac: '', name: 'sleepy', isPi: true, hostKey: null });
};
try {
  console.log(`RESULT ${JSON.stringify(await setup({ port: 7422, dataDir, computer, scan }))}`);
} catch (err) { console.log(err instanceof Cancelled ? 'CANCELLED' : `ERROR ${err.message}`); }
setTimeout(() => process.exit(0), 200);
