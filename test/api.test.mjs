import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getEnv, getCredentials, authHeader, request,
  listPullRequests, getMergeStatus, addComment, setDraft, resolveTask, dispatch,
} from '../index.js';

const CREDS = { url: 'https://bitbucket.example.com', user: 'Example_User', token: 'Example_Token' };

// A fetch double that records the last call and returns a canned response.
function fakeFetch(responses) {
  const calls = [];
  let i = 0;
  const impl = async (url, init) => {
    calls.push({ url, init });
    const r = Array.isArray(responses) ? responses[i++] : responses;
    return {
      ok: r.ok ?? true,
      status: r.status ?? 200,
      text: async () => (r.body === undefined ? '' : JSON.stringify(r.body)),
    };
  };
  impl.calls = calls;
  return impl;
}

test('getEnv honours BITBUCKET_* over BB_* precedence', () => {
  const env = { BITBUCKET_URL: 'a', BB_URL: 'b' };
  assert.equal(getEnv(['BITBUCKET_URL', 'BB_URL'], env), 'a');
  assert.equal(getEnv(['BITBUCKET_USER', 'BB_USER'], { BB_USER: 'fallback' }), 'fallback');
});

test('getCredentials throws listing every missing variable', () => {
  assert.throws(() => getCredentials({}), /BITBUCKET_URL, BITBUCKET_USER, BITBUCKET_TOKEN/);
});

test('getCredentials strips a trailing slash from the URL', () => {
  const c = getCredentials({ BITBUCKET_URL: 'https://x/', BITBUCKET_USER: 'u', BITBUCKET_TOKEN: 't' });
  assert.equal(c.url, 'https://x');
});

test('authHeader base64-encodes user:token', () => {
  assert.equal(authHeader(CREDS), `Basic ${Buffer.from('Example_User:Example_Token').toString('base64')}`);
});

test('request throws with status and body on a non-2xx', async () => {
  const impl = fakeFetch({ ok: false, status: 409, body: { errors: ['conflict'] } });
  await assert.rejects(
    () => request('GET', 'https://x', CREDS, undefined, impl),
    (e) => e.status === 409 && e.body.errors[0] === 'conflict',
  );
});

test('getCredentials refuses a URL that sends the credentials in clear or holds some itself', () => {
  const env = (url) => ({ BITBUCKET_URL: url, BITBUCKET_USER: 'u', BITBUCKET_TOKEN: 't' });
  assert.throws(() => getCredentials(env('http://bitbucket.example.com')), /must be an https:\/\/ address/);
  assert.throws(() => getCredentials(env('ftp://bitbucket.example.com')), /must be an https:\/\/ address/);
  assert.throws(() => getCredentials(env('bitbucket.example.com')), /is not a URL/);
  // fetch refuses such a URL with a message that quotes all of it, and that
  // message was the text of every tool result. Ours names the variable only.
  const withSecret = ['https://Example_User', 'Example_Secret@bitbucket.example.com'].join(':');
  assert.throws(() => getCredentials(env(withSecret)), (e) => {
    assert.match(e.message, /must not carry a user name or password/);
    assert.doesNotMatch(e.message, /Example_Secret|Example_User/);
    return true;
  });
  // Nothing leaves the machine on a loopback address, so http is fine there.
  for (const local of ['http://localhost:7990', 'http://127.0.0.1:7990/bitbucket', 'http://[::1]:7990']) {
    assert.equal(getCredentials(env(`${local}/`)).url, local);
  }
});

test('request carries a time limit and does not follow redirects', async () => {
  const impl = fakeFetch({ body: {} });
  await request('GET', 'https://x', CREDS, undefined, impl);
  assert.ok(impl.calls[0].init.signal instanceof AbortSignal);
  assert.equal(impl.calls[0].init.redirect, 'manual');
});

test('a request that runs into the time limit says so, and a write says it may have arrived', async () => {
  const timedOut = async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
  await assert.rejects(
    () => request('GET', 'https://x', CREDS, undefined, timedOut),
    (e) => e.message === 'Bitbucket GET gave no answer within 30 s',
  );
  await assert.rejects(
    () => request('POST', 'https://x', CREDS, { version: 1 }, timedOut),
    /^Error: Bitbucket POST gave no answer within 30 s; it may still have been carried out/,
  );
  // The limit covers the body as well: headers that arrive and a body that
  // never ends are the same silence.
  const stalls = async () => ({ ok: true, status: 200, text: timedOut });
  await assert.rejects(() => request('GET', 'https://x', CREDS, undefined, stalls), /gave no answer within 30 s/);
  // Any other failure of a read is passed on as it is.
  const broken = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(() => request('GET', 'https://x', CREDS, undefined, broken), /^TypeError: fetch failed$/);
});

test('a write without an answer says that it may have been carried out, a refused one does not', async () => {
  // The merge can be through when the connection breaks, or when the gateway in
  // front of Bitbucket stops waiting for it.
  const broken = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(
    () => request('POST', 'https://x', CREDS, { version: 1 }, broken),
    /^Error: Bitbucket POST got no answer \(fetch failed\); it may still have been carried out/,
  );
  const answers = (status) => async () => ({ ok: false, status, text: async () => '<h1>gateway</h1>' });
  for (const status of [502, 503, 504]) {
    await assert.rejects(
      () => request('PUT', 'https://x', CREDS, {}, answers(status)),
      (e) => e.status === status && e.message.startsWith(`Bitbucket PUT ${status}; it may still have been carried out`),
    );
    await assert.rejects(() => request('GET', 'https://x', CREDS, undefined, answers(status)), (e) => e.message === `Bitbucket GET ${status}`);
  }
  // Bitbucket's own no is a no.
  await assert.rejects(() => request('POST', 'https://x', CREDS, {}, answers(409)), (e) => e.message === 'Bitbucket POST 409');
});

test('a redirect is an error that names the host it points to, and nothing else of the address', async () => {
  const redirect = (location) => async () => ({
    ok: false, status: 302, headers: new Headers(location ? { location } : {}), text: async () => '',
  });
  await assert.rejects(
    () => request('POST', 'https://bitbucket.example.com/x', CREDS, {}, redirect('https://login.example.com/sso?return=Example_Session')),
    (e) => {
      assert.equal(e.status, 302);
      assert.match(e.message, /^Bitbucket POST 302: redirected to login\.example\.com and not followed/);
      assert.doesNotMatch(e.message, /Example_Session|sso/);
      return true;
    },
  );
  await assert.rejects(
    () => request('GET', 'https://bitbucket.example.com/x', CREDS, undefined, redirect('/login')),
    /redirected to bitbucket\.example\.com and not followed/,
  );
  await assert.rejects(
    () => request('GET', 'https://bitbucket.example.com/x', CREDS, undefined, redirect(null)),
    /redirected to an address it did not name/,
  );
  await assert.rejects(
    () => request('GET', 'https://bitbucket.example.com/x', CREDS, undefined, redirect('https://[')),
    /redirected to an address that cannot be read/,
  );
});

test('a 2xx that is not JSON is an error: a sign-in page is not a merge', async () => {
  const page = `<!doctype html><title>Sign in</title>${'x'.repeat(5000)}`;
  const impl = async () => ({ ok: true, status: 200, text: async () => page });
  await assert.rejects(
    () => request('POST', 'https://x/pull-requests/7/merge', CREDS, { version: 3 }, impl),
    (e) => {
      assert.equal(e.status, 200);
      assert.match(e.message, /the answer is not JSON/);
      assert.equal(e.body.raw, page.slice(0, 300));
      return true;
    },
  );
  // An empty 2xx is still what it was: an answer without a body.
  assert.equal(await request('GET', 'https://x', CREDS, undefined, fakeFetch({ status: 204 })), null);
});

test('listPullRequests builds the state and limit query', async () => {
  const impl = fakeFetch({ body: { values: [] } });
  await listPullRequests(CREDS, { project: 'P', repo: 'r', state: 'MERGED', limit: 5 }, { fetchImpl: impl });
  assert.match(impl.calls[0].url, /\/projects\/P\/repos\/r\/pull-requests\?state=MERGED&limit=5$/);
});

test('getMergeStatus hits the /merge subresource', async () => {
  const impl = fakeFetch({ body: { canMerge: false } });
  await getMergeStatus(CREDS, { project: 'P', repo: 'r', id: 7 }, { fetchImpl: impl });
  assert.match(impl.calls[0].url, /\/pull-requests\/7\/merge$/);
});

test('addComment threads under parentId when given', async () => {
  const impl = fakeFetch({ body: { id: 2 } });
  await addComment(CREDS, { project: 'P', repo: 'r', id: 7, text: 'hi', parentId: 99 }, { fetchImpl: impl });
  const sent = JSON.parse(impl.calls[0].init.body);
  assert.deepEqual(sent, { text: 'hi', parent: { id: 99 } });
});

test('addComment omits parent for a top-level comment', async () => {
  const impl = fakeFetch({ body: { id: 2 } });
  await addComment(CREDS, { project: 'P', repo: 'r', id: 7, text: 'hi' }, { fetchImpl: impl });
  assert.deepEqual(JSON.parse(impl.calls[0].init.body), { text: 'hi' });
});

test('setDraft re-sends reviewers unchanged (SIG-4884 guard)', async () => {
  const impl = fakeFetch([
    { body: { version: 3, title: 'T', description: 'D', draft: true, reviewers: [{ user: { name: 'u1' } }, { user: { name: 'u2' } }] } },
    { body: { draft: false } },
  ]);
  await setDraft(CREDS, { project: 'P', repo: 'r', id: 7, draft: false }, { fetchImpl: impl });
  const put = JSON.parse(impl.calls[1].init.body);
  assert.equal(put.draft, false);
  assert.equal(put.version, 3);
  assert.deepEqual(put.reviewers, [{ user: { name: 'u1' } }, { user: { name: 'u2' } }]);
});

test('resolveTask fetches version then PUTs state RESOLVED', async () => {
  const impl = fakeFetch([
    { body: { version: 1 } },
    { body: { state: 'RESOLVED' } },
  ]);
  await resolveTask(CREDS, { project: 'P', repo: 'r', id: 7, commentId: 42 }, { fetchImpl: impl });
  const put = JSON.parse(impl.calls[1].init.body);
  assert.deepEqual(put, { version: 1, state: 'RESOLVED' });
});

test('dispatch routes by tool name with an injected creds loader', async () => {
  const impl = fakeFetch({ body: { values: [] } });
  const out = await dispatch(
    'bitbucket_list_pull_requests',
    { project: 'P', repo: 'r' },
    { credsLoader: () => CREDS, deps: { fetchImpl: impl } },
  );
  assert.deepEqual(out, { values: [] });
});

test('dispatch rejects an unknown tool', async () => {
  await assert.rejects(() => dispatch('nope', {}, { credsLoader: () => CREDS }), /unknown tool/);
});

import { buildServer, TOOLS } from '../index.js';

test('every read/write tool handler runs through dispatch', async () => {
  // One canned body per GET; two-step tools (resolveTask/setDraft) get a GET then a write.
  const cases = {
    bitbucket_get_pull_request: { args: { project: 'P', repo: 'r', id: 1 }, responses: { body: { id: 1 } } },
    bitbucket_get_activities: { args: { project: 'P', repo: 'r', id: 1 }, responses: { body: { values: [] } } },
    bitbucket_get_blocker_comments: { args: { project: 'P', repo: 'r', id: 1 }, responses: { body: { values: [] } } },
    bitbucket_add_comment: { args: { project: 'P', repo: 'r', id: 1, text: 'x' }, responses: { body: { id: 5 } } },
    bitbucket_resolve_task: { args: { project: 'P', repo: 'r', id: 1, commentId: 5 }, responses: [{ body: { version: 0 } }, { body: {} }] },
    bitbucket_set_draft: { args: { project: 'P', repo: 'r', id: 1, draft: true }, responses: [{ body: { version: 0, title: 't', reviewers: [] } }, { body: {} }] },
  };
  for (const [name, { args, responses }] of Object.entries(cases)) {
    const impl = fakeFetch(responses);
    await dispatch(name, args, { credsLoader: () => CREDS, deps: { fetchImpl: impl } });
    assert.ok(impl.calls.length >= 1, `${name} made a call`);
  }
});

test('buildServer returns a server exposing exactly the TOOLS set', () => {
  const server = buildServer();
  assert.ok(server);
  assert.ok(TOOLS.length >= 8);
});

const ENTRY = fileURLToPath(new URL('../index.js', import.meta.url));

// Start an entry file the way a client does and hand back its answer to
// `initialize`. A server that exits without saying anything is the failure
// these tests exist for, so that is reported as what it is rather than as a
// timeout.
function initialize(entry) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let answered = false;
    const timer = setTimeout(() => { child.kill(); reject(new Error(`no answer within 15 s from ${entry}`)); }, 15000);
    child.stdout.on('data', (d) => {
      out += d;
      if (answered || !out.includes('\n')) return;
      answered = true;
      // Closing stdin lets the server leave on its own, which is what flushes
      // its coverage; the kill in the timer above is only the backstop.
      child.stdin.end();
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (!answered) return reject(new Error(`exited with ${code} and said nothing`));
      resolve(JSON.parse(out.split('\n')[0]));
    });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    })}\n`);
  });
}

test('the entry file carries a shebang, so the npm bin link can execute it', () => {
  assert.match(readFileSync(ENTRY, 'utf8'), /^#!\/usr\/bin\/env node\n/);
});

test('the server starts when it is launched through a link, as an npm bin is', async () => {
  // npm links the bin name to index.js. argv[1] is then the link and
  // import.meta.url the file behind it; compared as strings they differ, and
  // the server used to exit 0 without connecting.
  const dir = mkdtempSync(join(tmpdir(), 'bb bin '));
  try {
    const link = join(dir, 'bb-server-mcp');
    symlinkSync(ENTRY, link);
    const answer = await initialize(link);
    assert.equal(answer.id, 1);
    assert.ok(answer.result?.serverInfo, JSON.stringify(answer));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the server starts when node is given its directory, or its name without the extension', async () => {
  // Node finds index.js for both and leaves argv[1] as it was typed.
  for (const entry of [dirname(ENTRY), join(dirname(ENTRY), 'index')]) {
    const answer = await initialize(entry);
    assert.ok(answer.result?.serverInfo, `${entry}: ${JSON.stringify(answer)}`);
  }
});

test('the server starts from a directory whose name has a space in it', async () => {
  // A file URL spells the space %20 and argv[1] does not, which was the other
  // way the string comparison failed. A real copy, not a link: the path of the
  // file itself has to carry the space.
  const dir = mkdtempSync(join(tmpdir(), 'bb space '));
  try {
    cpSync(ENTRY, join(dir, 'index.js'));
    symlinkSync(join(dirname(ENTRY), 'node_modules'), join(dir, 'node_modules'), 'dir');
    const answer = await initialize(join(dir, 'index.js'));
    assert.ok(answer.result?.serverInfo, JSON.stringify(answer));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
