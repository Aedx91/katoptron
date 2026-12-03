'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { decide, run } = require('./codex-gate.cjs');

const BOT = 'chatgpt-codex-connector[bot]';
const HEAD = 'abc123def4567890abcdef1234567890abcdef1';

function cleanReceipt(sha) {
  return {
    user: { login: BOT },
    body: `<!-- codex-review-receipt:v1 -->\nDidn't find any major issues\n\n**Reviewed commit:** \`${sha}\``,
    created_at: '2026-12-02T22:00:00Z',
  };
}

test('clean receipt for head passes', () => {
  const comments = [cleanReceipt(HEAD.slice(0, 10))];
  assert.equal(decide({ headSha: HEAD, headTime: '2026-12-02T21:00:00Z', comments, reviews: [] }), 'success');
});

test('receipt for older sha stays pending', () => {
  const comments = [cleanReceipt('0000000000')];
  assert.equal(decide({ headSha: HEAD, headTime: '2026-12-02T21:00:00Z', comments, reviews: [] }), 'pending');
});

test('bot review on head fails', () => {
  const reviews = [{
    user: { login: BOT },
    commit_id: HEAD,
    body: 'Here are some automated review suggestions for this pull request.',
  }];
  assert.equal(decide({ headSha: HEAD, headTime: '2026-12-02T21:00:00Z', comments: [], reviews }), 'failure');
});

test('owner override for head passes', () => {
  const comments = [{
    user: { login: 'Aedx91' },
    author_association: 'OWNER',
    body: `/codex-gate pass ${HEAD.slice(0, 7)}`,
    created_at: '2026-12-02T22:00:00Z',
  }];
  assert.equal(decide({ headSha: HEAD, headTime: '2026-12-02T21:00:00Z', comments, reviews: [] }), 'success');
});

test('owner override for old sha stays pending', () => {
  const comments = [{
    user: { login: 'Aedx91' },
    author_association: 'OWNER',
    body: '/codex-gate pass 0000000',
    created_at: '2026-12-02T22:00:00Z',
  }];
  assert.equal(decide({ headSha: HEAD, headTime: '2026-12-02T21:00:00Z', comments, reviews: [] }), 'pending');
});

test('owner override without sha ignored', () => {
  const comments = [{
    user: { login: 'Aedx91' },
    author_association: 'OWNER',
    body: '/codex-gate pass',
    created_at: '2026-12-02T22:00:00Z',
  }];
  assert.equal(decide({ headSha: HEAD, headTime: '2026-12-02T21:00:00Z', comments, reviews: [] }), 'pending');
});

test('noise comment ignored', () => {
  const comments = [{
    user: { login: BOT },
    body: 'To use Codex here, create a Codex account from https://chatgpt.com/codex and connect this repository.',
    created_at: '2026-12-02T22:00:00Z',
  }];
  assert.equal(decide({ headSha: HEAD, headTime: '2026-12-02T21:00:00Z', comments, reviews: [] }), 'pending');
});

test('findings win over clean receipt', () => {
  const comments = [cleanReceipt(HEAD.slice(0, 10))];
  const reviews = [{
    user: { login: BOT },
    commit_id: HEAD,
    body: 'Here are some automated review suggestions for this pull request.',
  }];
  assert.equal(decide({ headSha: HEAD, headTime: '2026-12-02T21:00:00Z', comments, reviews }), 'failure');
});

test('fetch failure stays pending and never success', async () => {
  const created = [];
  const github = {
    rest: {
      pulls: {
        get: async () => ({ data: { head: { sha: HEAD } } }),
        listReviews: async () => [],
      },
      issues: { listComments: async () => [] },
      repos: {
        getCommit: async () => ({ data: { commit: { committer: { date: '2026-12-02T21:00:00Z' } } } }),
        createCommitStatus: async (arg) => { created.push(arg); },
      },
    },
    paginate: async (fn) => {
      if (fn === github.rest.pulls.listReviews) throw new Error('flaky');
      return fn({});
    },
  };
  const context = {
    repo: { owner: 'Aedx91', repo: 'aedxstudios-crm' },
    eventName: 'pull_request',
    payload: { pull_request: { number: 30, head: { sha: HEAD } } },
  };
  const core = { info: () => {} };
  await run({ github, context, core });
  assert.equal(created.length, 1);
  assert.equal(created[0].state, 'pending');
  assert.equal(created[0].description, 'Gate could not read Codex; retry');
  assert.equal(created[0].context, 'codex-review');
});
