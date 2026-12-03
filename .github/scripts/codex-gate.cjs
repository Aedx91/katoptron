'use strict';
/*
 * Codex gate v2: runs from the default branch (pull_request_target) so a PR
 * cannot run its own code with statuses: write. Fork PRs are out of our flow
 * (agents push in-repo branches); pull_request_review from forks stays
 * read-only, so the issue_comment path recomputes on the next comment.
 */
const BOT = 'chatgpt-codex-connector[bot]';
const BOT_ALT = 'chatgpt-codex-connector';

function isBot(login) {
  return login === BOT || login === BOT_ALT;
}

function receiptSha(body) {
  const raw = String(body || '');
  const m = raw.match(/\*\*Reviewed commit:\*\*\s*`([0-9a-fA-F]{4,40})`/);
  return m ? m[1].toLowerCase() : null;
}

function isCleanReceipt(body) {
  const raw = String(body || '');
  if (raw.includes('To use Codex here, create a Codex account')) return false;
  if (!raw.includes('codex-review-receipt:v1')) return false;
  if (!raw.includes("Didn't find any major issues")) return false;
  return receiptSha(raw) !== null;
}

function isFailureReview(rev) {
  const login = rev?.user?.login || rev?.login;
  if (!isBot(login)) return false;
  const body = String(rev?.body || '');
  if (!body.includes('Here are some automated review suggestions')) return false;
  return true;
}

/**
 * Pure verdict for a head sha.
 * @param {{headSha: string, headTime?: string|null, comments?: Array, reviews?: Array}} input
 * @returns {'success'|'failure'|'pending'}
 */
function decide(input) {
  const o = input || {};
  const headSha = String(o.headSha || '').toLowerCase();
  const headTime = o.headTime || null;
  const comments = Array.isArray(o.comments) ? o.comments : [];
  const reviews = Array.isArray(o.reviews) ? o.reviews : [];

  if (!headSha) return 'pending';

  // Owner override: OWNER comment '/codex-gate pass <sha7+>' bound to head SHA.
  // Passes only when head startsWith that prefix (min 7 chars). No timestamp.
  for (const c of comments) {
    const assoc = c?.author_association || c?.authorAssociation;
    if (assoc !== 'OWNER') continue;
    const body = String(c?.body || '').trim();
    const m = body.match(/^\/codex-gate\s+pass\s+([0-9a-fA-F]{7,40})\b/);
    if (!m) continue;
    const prefix = String(m[1]).toLowerCase();
    if (headSha.startsWith(prefix)) return 'success';
  }

  // Failure: bot review whose commit_id === head sha (body has suggestions)
  for (const rev of reviews) {
    if (!isFailureReview(rev)) continue;
    const commitId = String(rev?.commit_id || rev?.commitId || '').toLowerCase();
    if (commitId && headSha === commitId) return 'failure';
    // Fallback for test payloads without commit_id: treat bot suggestion review
    // as failure whether it names the head via body sha prefix.
    if (!commitId) {
      const body = String(rev?.body || '');
      const short = headSha.slice(0, 7);
      const lower = body.toLowerCase();
      if (short && lower.includes(short)) return 'failure';
      // No sha binding: conservative fallback only when body mentions head prefix
      // is handled above; otherwise leave pending (not failure).
    }
  }

  // Clean: bot receipt for head sha
  for (const c of comments) {
    const login = c?.user?.login || c?.login || c?.author?.login;
    if (!isBot(login)) continue;
    if (!isCleanReceipt(c.body)) continue;
    const sha = receiptSha(c.body);
    if (!sha) continue;
    if (headSha.startsWith(sha)) return 'success';
  }

  return 'pending';
}

async function run({ github, context, core }) {
  const owner = context.repo.owner;
  const repo = context.repo.repo;
  const payload = context.payload || {};
  const log = (msg) => { try { core.info(msg); } catch { console.log(msg); } };

  const isIssueComment = context.eventName === 'issue_comment';
  if (isIssueComment && !(payload.issue && payload.issue.pull_request)) {
    log('codex-gate: not a PR comment, skipping');
    return;
  }

  let prNumber = null;
  if (payload.pull_request && payload.pull_request.number) prNumber = payload.pull_request.number;
  else if (payload.issue && payload.issue.number) prNumber = payload.issue.number;

  if (!prNumber) {
    log('codex-gate: no PR number in payload, skipping');
    return;
  }

  let pr = null;
  let fetchFailed = false;
  try {
    const res = await github.rest.pulls.get({ owner, repo, pull_number: prNumber });
    pr = res.data;
  } catch {
    fetchFailed = true;
    pr = null;
  }
  const payloadSha = (payload.pull_request && payload.pull_request.head && payload.pull_request.head.sha) || null;
  const headSha = (pr && pr.head && pr.head.sha) ? String(pr.head.sha) : (payloadSha ? String(payloadSha) : '');
  if (!headSha) {
    log('codex-gate: could not read PR, skipping (no head sha)');
    return;
  }
  const sha7 = headSha.slice(0, 7);

  if (fetchFailed) {
    log(`codex-gate: pulls.get failed, pending head=${sha7}`);
    await github.rest.repos.createCommitStatus({
      owner, repo, sha: headSha, state: 'pending',
      description: 'Gate could not read Codex; retry',
      context: 'codex-review',
    });
    return;
  }

  let headTime = null;
  try {
    const { data: commit } = await github.rest.repos.getCommit({ owner, repo, ref: headSha });
    headTime = (commit && commit.commit && commit.commit.committer && commit.commit.committer.date) || null;
  } catch {
    headTime = null;
  }

  let comments = null;
  let reviews = null;
  try {
    comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: prNumber, per_page: 100 });
  } catch {
    comments = null;
  }
  try {
    reviews = await github.paginate(github.rest.pulls.listReviews, { owner, repo, pull_number: prNumber, per_page: 100 });
  } catch {
    reviews = null;
  }
  if (comments === null || reviews === null) {
    log(`codex-gate: list fetch failed, pending head=${sha7}`);
    await github.rest.repos.createCommitStatus({
      owner, repo, sha: headSha, state: 'pending',
      description: 'Gate could not read Codex; retry',
      context: 'codex-review',
    });
    return;
  }

  const verdict = decide({ headSha, headTime, comments, reviews });

  let state;
  let description;
  if (verdict === 'success') {
    // Distinguish owner override description when override was the decider
    const hasClean = (() => {
      for (const c of comments) {
        const login = c?.user?.login || c?.login || c?.author?.login;
        if (!isBot(login)) continue;
        if (!isCleanReceipt(c.body)) continue;
        const sha = receiptSha(c.body);
        if (sha && headSha.toLowerCase().startsWith(sha)) return true;
      }
      return false;
    })();
    if (hasClean) {
      state = 'success';
      description = `Codex: clean on ${sha7}`;
    } else {
      state = 'success';
      description = 'Codex gate passed by owner';
    }
  } else if (verdict === 'failure') {
    state = 'failure';
    description = `Codex found issues on ${sha7}: fix, then hodos task finish again`;
  } else {
    state = 'pending';
    description = `Waiting for Codex on ${sha7} (run hodos task finish to request)`;
  }

  log(`codex-gate: verdict=${verdict} head=${sha7} state=${state}`);
  await github.rest.repos.createCommitStatus({
    owner,
    repo,
    sha: headSha,
    state,
    description,
    context: 'codex-review',
  });
}

if (require.main === module) {
  console.error('codex-gate.cjs is imported by the workflow, not run directly');
  process.exit(2);
}

module.exports = { decide, run, BOT };
