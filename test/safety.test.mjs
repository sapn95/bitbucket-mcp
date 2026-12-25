import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dispatch, mergePullRequest, TOOLS } from '../index.js';

const CREDS = { url: 'https://bitbucket.example.com', user: 'Example_User', token: 'Example_Token' };

function fakeFetch(responses) {
  const calls = [];
  let i = 0;
  const impl = async (url, init) => {
    calls.push({ url, init });
    const r = Array.isArray(responses) ? responses[i++] : responses;
    return { ok: r.ok ?? true, status: r.status ?? 200, text: async () => (r.body === undefined ? '' : JSON.stringify(r.body)) };
  };
  impl.calls = calls;
  return impl;
}

test('merge refuses without confirm:true and makes no HTTP call', async () => {
  const impl = fakeFetch({ body: {} });
  const out = await dispatch(
    'bitbucket_merge_pull_request',
    { project: 'P', repo: 'r', id: 7 },
    { credsLoader: () => CREDS, deps: { fetchImpl: impl } },
  );
  assert.match(out.refused, /confirm:true/);
  assert.equal(impl.calls.length, 0);
});

test('merge proceeds with confirm:true and sends the version', async () => {
  const impl = fakeFetch([
    { body: { version: 4 } },
    { body: { state: 'MERGED' } },
  ]);
  await mergePullRequest(CREDS, { project: 'P', repo: 'r', id: 7, confirm: true }, { fetchImpl: impl });
  const sent = JSON.parse(impl.calls[1].init.body);
  assert.equal(sent.version, 4);
});

test('no SBB host is baked into the source', async () => {
  const src = await (await import('node:fs/promises')).readFile(new URL('../index.js', import.meta.url), 'utf8');
  assert.equal(/sbb\.ch/i.test(src), false, 'index.js must not hardcode an SBB host');
});

test('every tool exposes a name, description and object input schema', () => {
  for (const t of TOOLS) {
    assert.ok(t.name && t.description, `${t.name} needs name+description`);
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(typeof t.handler, 'function');
  }
});

// npm records where it fetched each package from: one `resolved` URL per
// package in package-lock.json. A lockfile written on a machine that is
// pointed at a private mirror therefore publishes that mirror's host name.
// `.npmrc` pins the default registry against that. The lockfile test is what
// notices when it happened anyway, through a scoped registry for instance, and
// it reads the URLs themselves because they are what `npm ci` goes by.
//
// An allow list, not a list of hosts to refuse: naming a private registry in
// a public test would publish the very name the test is there to keep out.
const REGISTRY_OK = new Set(['registry.npmjs.org']);

test('.npmrc pins the public registry', async () => {
  const npmrc = await (await import('node:fs/promises')).readFile(new URL('../.npmrc', import.meta.url), 'utf8');
  const settings = npmrc.split('\n').map((line) => line.trim()).filter((line) => line && !/^[;#]/.test(line));
  assert.ok(settings.includes('registry=https://registry.npmjs.org/'), 'the registry line is missing from .npmrc');
});

test('every package in the lockfile was fetched from an allowed registry', async () => {
  const lock = await (await import('node:fs/promises')).readFile(new URL('../package-lock.json', import.meta.url), 'utf8');
  const strays = new Map();
  let fetched = 0;
  for (const m of lock.matchAll(/"resolved"\s*:\s*"([^"]+)"/g)) {
    let url;
    try { url = new URL(m[1]); } catch { continue; }
    // A `file:` or `link:` entry points into the workspace, not at a registry.
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
    fetched++;
    if (!REGISTRY_OK.has(url.host)) strays.set(url.host, (strays.get(url.host) || 0) + 1);
  }
  // Without this the test would pass on a lockfile it could not read.
  assert.ok(fetched > 0, 'no resolved URL found in package-lock.json');
  const report = [...strays].map(([host, n]) => `${n} package(s) resolve to ${host}`).join('; ');
  assert.equal(strays.size, 0, `${report}, which is not an allowed registry`);
});
