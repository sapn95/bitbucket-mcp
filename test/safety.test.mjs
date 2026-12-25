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

// Every argument below ends up in the request URL. Before they were checked, a
// string in place of the number was spliced in as it came, and the first case
// reached POST …/pull-requests/7/merge?version=3 through the comment tool,
// which has no confirm gate at all.
const call = (name, args, impl) => dispatch(name, args, { credsLoader: () => CREDS, deps: { fetchImpl: impl } });

test('a path-shaped id cannot turn the comment tool into a merge', async () => {
  const impl = fakeFetch({ body: {} });
  await assert.rejects(
    () => call('bitbucket_add_comment', { project: 'P', repo: 'r', id: '7/merge?version=3#', text: 'x' }, impl),
    /id must be a whole number/,
  );
  assert.equal(impl.calls.length, 0, `a request left for ${impl.calls[0]?.url}`);
});

test('no argument can carry a path, a query or a fragment into the URL', async () => {
  const ok = { project: 'P', repo: 'r', id: 7 };
  const cases = [
    ['bitbucket_add_comment', { ...ok, id: '7/approve#', text: 'x' }, /id must be/],
    ['bitbucket_add_comment', { ...ok, id: '7/decline?version=3#', text: 'x' }, /id must be/],
    ['bitbucket_add_comment', { ...ok, text: 'x', parentId: '5#' }, /parentId must be/],
    ['bitbucket_add_comment', { ...ok, text: '' }, /text must be/],
    ['bitbucket_get_pull_request', { ...ok, project: '../../../../rest/api/1.0/admin/users?limit=1000#' }, /project must be/],
    ['bitbucket_get_pull_request', { ...ok, repo: 'r/../../x' }, /repo must be/],
    ['bitbucket_get_pull_request', { ...ok, repo: '..' }, /repo must be/],
    ['bitbucket_get_pull_request', { ...ok, id: 7.5 }, /id must be/],
    ['bitbucket_get_pull_request', { ...ok, id: 0 }, /id must be/],
    ['bitbucket_get_pull_request', { project: 'P', repo: 'r' }, /id must be/],
    ['bitbucket_get_merge_status', { ...ok, id: '7#' }, /id must be/],
    ['bitbucket_get_blocker_comments', { ...ok, id: '7?x=1' }, /id must be/],
    ['bitbucket_get_activities', { ...ok, limit: '1&start=0' }, /limit must be/],
    ['bitbucket_list_pull_requests', { ...ok, limit: '1&start=0&state=ALL' }, /limit must be/],
    ['bitbucket_list_pull_requests', { ...ok, state: 'OPEN&limit=1000' }, /state must be/],
    ['bitbucket_resolve_task', { ...ok, commentId: '1/../../../merge' }, /commentId must be/],
    ['bitbucket_merge_pull_request', { ...ok, id: '7/../8', confirm: true }, /id must be/],
    ['bitbucket_merge_pull_request', { ...ok, version: '3#', confirm: true }, /version must be/],
    ['bitbucket_merge_pull_request', { ...ok, version: 3, strategyId: { $ne: 1 }, confirm: true }, /strategyId must be/],
  ];
  for (const [name, args, message] of cases) {
    const impl = fakeFetch({ body: { version: 1 } });
    await assert.rejects(() => call(name, args, impl), message, `${name} ${JSON.stringify(args)}`);
    assert.equal(impl.calls.length, 0, `${name} ${JSON.stringify(args)} sent ${impl.calls[0]?.url}`);
  }
});

test('the draft flag is a boolean, not a word that happens to be truthy', async () => {
  // Boolean("false") is true, and the PUT behind this replaces the pull request.
  for (const draft of ['false', 'true', 0, 1, null, undefined]) {
    const impl = fakeFetch({ body: { version: 1, title: 't', reviewers: [] } });
    await assert.rejects(
      () => call('bitbucket_set_draft', { project: 'P', repo: 'r', id: 7, draft }, impl),
      /draft must be true or false/, `draft: ${JSON.stringify(draft)}`,
    );
    assert.equal(impl.calls.length, 0);
  }
});

test('ordinary names still reach the URL they name', async () => {
  // A personal project is `~user`, a slug may carry dots and dashes, and a
  // client that sends the id as a string of digits means the number.
  const impl = fakeFetch({ body: {} });
  await call('bitbucket_get_pull_request', { project: '~jane.doe', repo: 'my-repo.v2_x', id: '12' }, impl);
  assert.equal(impl.calls[0].url, 'https://bitbucket.example.com/rest/api/1.0/projects/~jane.doe/repos/my-repo.v2_x/pull-requests/12');

  const list = fakeFetch({ body: { values: [] } });
  await call('bitbucket_list_pull_requests', { project: 'P', repo: 'r', state: 'merged', limit: 5 }, list);
  assert.match(list.calls[0].url, /\/pull-requests\?state=MERGED&limit=5$/);

  // null is how some clients spell an argument they leave out.
  const bare = fakeFetch({ body: { values: [] } });
  await call('bitbucket_list_pull_requests', { project: 'P', repo: 'r', state: null, limit: null }, bare);
  assert.match(bare.calls[0].url, /\/pull-requests\?state=OPEN&limit=25$/);

  // Version 0 is the version of a pull request nobody has touched yet: it must
  // be sent as given, not looked up as if it were missing.
  const merge = fakeFetch({ body: { state: 'MERGED' } });
  await call('bitbucket_merge_pull_request', { project: 'P', repo: 'r', id: 7, version: 0, confirm: true }, merge);
  assert.equal(merge.calls.length, 1);
  assert.deepEqual(JSON.parse(merge.calls[0].init.body), { version: 0 });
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
