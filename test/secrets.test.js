// In a file of its own, because it changes the environment that the other tests share.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Machines } from '../server/machines.js';
import { openSecrets } from '../server/secrets.js';
import { Store } from '../server/store.js';

test('a keyring that is closed today does not send passwords to the file', { skip: process.platform !== 'linux' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-c2-keyring-'));
  const { PATH } = process.env;
  t.after(() => { process.env.PATH = PATH; fs.rmSync(dir, { recursive: true, force: true }); });
  // A stand-in for secret-tool: `store` keeps stdin, `lookup` prints it, and it fails while the file "closed" is there.
  fs.writeFileSync(path.join(dir, 'secret-tool'), `#!/bin/sh\n[ -e ${dir}/closed ] && exit 1\nfor id; do :; done\ncase $1 in store) cat > ${dir}/$id;; lookup) cat ${dir}/$id;; clear) rm -f ${dir}/$id;; esac\n`, { mode: 0o755 });
  process.env.PATH = `${dir}:${PATH}`;
  delete process.env.PI_C2_SECRETS;
  const store = new Store(path.join(dir, 'data'));
  await (await openSecrets(store)).set('c1', 'raspberry');
  store.data.credentials.push({ id: 'c1', kind: 'password', username: 'pi' });
  fs.writeFileSync(path.join(dir, 'closed'), '');
  const closed = await openSecrets(store);
  await assert.rejects(closed.get('c1'), /in the system keyring, which isn't available/);
  const machines = new Machines(store, closed);
  t.after(() => machines.stopAll());
  store.data.credentials.push({ id: 'k1', kind: 'appkey', username: 'pi' });
  assert.equal((await machines.loginFor('k1')).methods[0].type, 'publickey', "pi-c2's own key needs no keyring");
  await assert.rejects(closed.set('c2', 'x'), /can't be saved/);
  assert.equal(store.readPrivate('secrets.json'), null);
  fs.rmSync(path.join(dir, 'closed'));
  assert.equal(await (await openSecrets(store)).get('c1'), 'raspberry');
});
