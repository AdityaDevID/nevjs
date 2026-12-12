import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNev } from '../src/index.js';

test('apiDir: custom folder is served at /api/*, invalid names are rejected', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nev-apidir-'));
  fs.mkdirSync(path.join(root, 'server-api'));
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(root, 'server-api', 'hi.js'), 'export const get = () => ({ ok: true });');
  fs.writeFileSync(path.join(root, 'nev.config.js'), "export default { apiDir: 'server-api' };");
  const nev = await createNev({ root, silent: true, env: false });
  const res = await nev.app.request('/api/hi');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal((await nev.app.request('/__nev/app/server-api/hi.js')).status, 404);
  await assert.rejects(createNev({ root, silent: true, env: false, config: { apiDir: '../x' } }), /invalid apiDir/);
});
