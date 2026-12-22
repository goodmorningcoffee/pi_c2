// Where passwords and key passphrases live: the macOS Keychain, the Linux secret service (secret-tool),
// or, when neither exists, a file only your user can read.
import { spawn } from 'node:child_process';
import { UserError } from './machines.js';

const SERVICE = 'pi-c2';
const KEYRING = 'system keyring';

// Secrets go in through stdin, never as arguments, because any program can read another one's arguments.
function run(cmd, args, input = '') {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => resolve({ code: -1, out: '' }));
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const encode = (s) => Buffer.from(s, 'utf8').toString('base64');
const decode = (s) => Buffer.from(s.trim(), 'base64').toString('utf8');

const keychain = {
  label: 'macOS Keychain',
  async set(id, value) {
    await run('security', ['-i'], `add-generic-password -U -s ${SERVICE} -a ${id} -w ${encode(value)}\n`);
    // `security -i` reports success even when a command inside it failed, so read the value back.
    if ((await this.get(id).catch(() => null)) !== value) throw new UserError('The macOS Keychain refused to save the password. Is it locked?');
  },
  async get(id) {
    const r = await run('security', ['find-generic-password', '-s', SERVICE, '-a', id, '-w']);
    if (r.code === 0) return decode(r.out);
    if (r.code === 44) return null; // not in there
    throw new UserError("The macOS Keychain can't be read from here. It may be locked, which is normal over SSH.");
  },
  async delete(id) { await run('security', ['delete-generic-password', '-s', SERVICE, '-a', id]); },
};

const secretService = {
  label: KEYRING,
  async set(id, value) {
    const r = await run('secret-tool', ['store', '--label', `pi-c2 ${id}`, 'service', SERVICE, 'account', id], encode(value));
    if (r.code !== 0) throw new UserError('The system keyring refused to save the password. Is it unlocked?');
  },
  async get(id) {
    const r = await run('secret-tool', ['lookup', 'service', SERVICE, 'account', id]);
    return r.code === 0 && r.out ? decode(r.out) : null;
  },
  async delete(id) { await run('secret-tool', ['clear', 'service', SERVICE, 'account', id]); },
};

/** Note where the passwords are once one is saved there. */
const remember = (store, backend) => ({
  ...backend,
  async set(id, value) {
    await backend.set(id, value);
    if (store.data.passwordsIn !== backend.label) { store.data.passwordsIn = backend.label; store.save(); }
  },
});

function fileBackend(store) {
  const read = () => JSON.parse(store.readPrivate('secrets.json') || '{}');
  const write = (all) => store.writePrivate('secrets.json', JSON.stringify(all));
  return {
    label: 'a private file on this computer (not encrypted)',
    async set(id, value) { write({ ...read(), [id]: encode(value) }); },
    async get(id) { const v = read()[id]; return v === undefined ? null : decode(v); },
    async delete(id) { const all = read(); delete all[id]; write(all); },
  };
}

// The keyring of a Linux desktop is closed until somebody logs in there. Passwords in it are not lost, so say that, and
// don't put the next one in an unencrypted file without a word.
const closedKeyring = {
  label: 'system keyring, not available at the moment',
  async set() { throw new UserError("The system keyring isn't available, so this password can't be saved. Let pi-c2 add its own SSH key instead, or start pi-c2 after logging in to this computer's desktop."); },
  async get() { throw new UserError("The password is in the system keyring, which isn't available. Log in to this computer's desktop and start pi-c2 again, or log in here with a password and let pi-c2 add its own SSH key."); },
  async delete() {},
};

export async function openSecrets(store) {
  if (process.env.PI_C2_SECRETS !== 'file') {
    if (process.platform === 'darwin') return keychain;
    // The search fails with code -1 when secret-tool is missing; without a running keyring it prints an error and exits 1,
    // so a real write is the only reliable test.
    if (process.platform === 'linux') {
      try {
        await secretService.set('selftest', 'ok');
        if ((await secretService.get('selftest')) === 'ok') { await secretService.delete('selftest'); return remember(store, secretService); }
      } catch { /* no keyring */ }
      if (store.data.passwordsIn === KEYRING && store.data.credentials.some((c) => c.kind === 'password' || c.kind === 'key')) return closedKeyring;
    }
  }
  return remember(store, fileBackend(store));
}
