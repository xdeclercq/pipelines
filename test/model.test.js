import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { pipeline, deploymentState, runState, runOf, summary, deployable } from '../src/model.js';

const A = 'a'.repeat(40); // newest commit
const B = 'b'.repeat(40);
const C = 'c'.repeat(40); // oldest
const APP = { android: true };

const at = (minutes) => new Date(Date.UTC(2026, 10, 12, 10, minutes)).toISOString();
const commit = (sha, minutes) => ({ sha, html_url: `https://github.com/x/y/commit/${sha}`, commit: { message: `Change ${sha[0]}\n\nBody`, author: { date: at(minutes) } } });
const run = (id, sha, status = 'completed', conclusion = 'success') => ({ id, head_sha: sha, status, conclusion, html_url: `run/${id}`, run_attempt: 1 });
const job = (name, conclusion = 'success', status = 'completed') => ({ name, status, conclusion, html_url: `job/${name}`, created_at: at(1) });
const deployment = (id, sha, minutes, states, payload = {}) => ({
  id,
  sha,
  created_at: at(minutes),
  payload,
  statuses: states.map((state) => ({ state, log_url: `log/${id}` })),
});
// A run started by hand, as GitHub gives it: its name is its run-name, its workflow is its path.
const FILES = { 'Deploy to qa': 'deploy-qa.yml', 'Promote to prod': 'promote.yml' };
const dispatch = (name, sha, minutes, status = 'completed', conclusion = 'success') => ({
  id: 900 + minutes,
  name: `${name.split(' ')[0]} ${sha} ${name.split(' ').slice(1).join(' ')}`,
  path: `.github/workflows/${FILES[name]}`,
  display_title: `${name.split(' ')[0]} ${sha} ${name.split(' ').slice(1).join(' ')}`,
  status,
  conclusion,
  html_url: `dispatch/${name}/${minutes}`,
  created_at: at(minutes),
});

// Three commits that passed the commit stage; C in prod, B tested on Android, A just deployed to qa.
function data(overrides = {}) {
  return {
    commits: [commit(A, 30), commit(B, 20), commit(C, 10)],
    deliverRuns: [run(3, A), run(2, B), run(1, C)],
    jobs: {
      3: [job('test'), job('build'), job('deploy-qa / deploy')],
      2: [job('test'), job('build'), job('deploy-qa / deploy')],
      1: [job('test'), job('build'), job('deploy-qa / deploy')],
    },
    deployments: {
      qa: [deployment(13, A, 32, ['success']), deployment(12, B, 22, ['inactive', 'success']), deployment(11, C, 12, ['inactive', 'success'])],
      'android-qa': [deployment(22, B, 25, ['success'], { version_code: 459000 }), deployment(21, C, 15, ['inactive', 'success'], { version_code: 458000 })],
      prod: [deployment(31, C, 16, ['success'])],
      'android-prod': [deployment(41, C, 17, ['success'], { version_code: 458000 })],
    },
    dispatchRuns: [],
    live: { qa: A, prod: C },
    ...overrides,
  };
}
const rowOf = (p, sha) => p.rows.find((r) => r.sha === sha);

describe('states', () => {
  test('of a deployment: the newest status that is not "inactive"', () => {
    assert.equal(deploymentState([{ state: 'inactive' }, { state: 'success' }]), 'success');
    assert.equal(deploymentState([{ state: 'inactive' }]), 'success');
    assert.equal(deploymentState([{ state: 'failure' }, { state: 'in_progress' }]), 'failure');
    assert.equal(deploymentState([{ state: 'in_progress' }]), 'running');
    assert.equal(deploymentState([{ state: 'error' }]), 'cancelled');
    assert.equal(deploymentState([]), 'waiting');
  });

  test('of a run or job', () => {
    assert.equal(runState(run(1, A, 'in_progress', null)), 'running');
    assert.equal(runState(run(1, A, 'queued', null)), 'waiting');
    assert.equal(runState(run(1, A, 'completed', 'timed_out')), 'failure');
    assert.equal(runState(run(1, A, 'completed', 'skipped')), 'none');
    assert.equal(runState(undefined), 'none');
  });
});

describe('the pipeline of a version', () => {
  test('shows each stage and where each environment is', () => {
    const p = pipeline(APP, data());
    assert.deepEqual(p.where, { qa: A, prod: C, androidQa: B, androidProd: C });
    const b = rowOf(p, B);
    assert.deepEqual(
      Object.fromEntries(Object.entries(b.stages).map(([k, v]) => [k, v.state])),
      { commit: 'success', qa: 'success', androidQa: 'success', prod: 'none', androidProd: 'none' },
    );
    assert.equal(b.stages.androidQa.versionCode, 459000);
    assert.equal(b.stages.androidQa.link, 'log/22');
    assert.deepEqual(rowOf(p, A).here, ['qa']);
    assert.deepEqual(rowOf(p, C).here, ['prod', 'androidProd']);
    assert.equal(b.short, 'bbbbbbb');
    assert.equal(b.title, 'Change b');
    assert.equal(p.busy, false);
  });

  test('opens a stage only to the versions that passed the previous ones', () => {
    const p = pipeline(APP, data());
    const a = rowOf(p, A);
    assert.equal(a.actions.deployQa.enabled, true, 'web in qa, but not yet on Android');
    assert.equal(a.actions.promote.enabled, false);
    assert.match(a.actions.promote.reason, /jamais été envoyé aux testeurs/);
    const b = rowOf(p, B);
    assert.equal(b.actions.deployQa.enabled, true, 'back to an earlier version in qa');
    assert.equal(b.actions.promote.enabled, true);
    const c = rowOf(p, C);
    assert.equal(c.actions.promote.enabled, false);
    assert.match(c.actions.promote.reason, /déjà en prod/);
  });

  test('a version in qa, web and Android, cannot be deployed there again', () => {
    const d = data();
    d.deployments['android-qa'].unshift(deployment(23, A, 45, ['success'], { version_code: 460000 }));
    const a = rowOf(pipeline(APP, d), A);
    assert.equal(a.actions.deployQa.enabled, false);
    assert.match(a.actions.deployQa.reason, /web et Android/);
  });

  test('without Android, qa and prod are the web alone', () => {
    const p = pipeline({ android: false }, data());
    assert.equal(rowOf(p, A).actions.promote.enabled, true);
    assert.equal(rowOf(p, A).actions.deployQa.enabled, false, 'already in qa');
  });

  test('failed tests stop the line', () => {
    const d = data();
    d.jobs[3] = [job('test', 'failure'), job('build'), job('deploy-qa / deploy', 'skipped')];
    d.deployments.qa = d.deployments.qa.filter((x) => x.sha !== A);
    d.live.qa = B;
    const a = rowOf(pipeline(APP, d), A);
    assert.equal(a.stages.commit.state, 'failure');
    assert.equal(a.stages.commit.link, 'job/test');
    assert.equal(a.stages.qa.state, 'none');
    assert.equal(a.actions.deployQa.enabled, false);
    assert.equal(a.actions.promote.enabled, false);
  });

  test('a version refused by its acceptance tests runs in qa but goes no further', () => {
    const d = data();
    d.deployments.qa[0] = deployment(13, A, 32, ['failure', 'in_progress']);
    d.jobs[3][2] = job('deploy-qa / deploy', 'failure');
    const p = pipeline(APP, d);
    const a = rowOf(p, A);
    assert.equal(a.stages.qa.state, 'failure');
    assert.deepEqual(a.here, ['qa'], 'the app says it runs A');
    assert.equal(a.actions.promote.enabled, false);
  });

  test('without the app answering, qa is the newest deployment that succeeded', () => {
    const d = data({ live: { qa: null, prod: null } });
    d.deployments.qa[0] = deployment(13, A, 32, ['failure']);
    const p = pipeline(APP, d);
    assert.equal(p.where.qa, B);
    assert.equal(p.where.prod, C);
  });

  test('a run started by hand shows while it runs, and its failure on its last stage', () => {
    const running = pipeline(APP, data({ dispatchRuns: [dispatch('Deploy to qa', A, 40, 'in_progress', null)] }));
    assert.equal(rowOf(running, A).stages.qa.state, 'running');
    assert.equal(rowOf(running, A).stages.androidQa.state, 'running');
    assert.equal(rowOf(running, A).actions.deployQa.enabled, false);
    assert.equal(running.busy, true);

    // The web was already in qa (skipped), the APK build failed: Android shows it, the web does not.
    const failed = pipeline(APP, data({ dispatchRuns: [dispatch('Deploy to qa', A, 40, 'completed', 'failure')] }));
    assert.equal(rowOf(failed, A).stages.qa.state, 'success');
    assert.equal(rowOf(failed, A).stages.androidQa.state, 'failure');
    assert.equal(rowOf(failed, A).stages.androidQa.link, 'dispatch/Deploy to qa/40');

    const refused = pipeline(APP, data({ dispatchRuns: [dispatch('Promote to prod', A, 40, 'completed', 'failure')] }));
    assert.equal(rowOf(refused, A).stages.androidProd.state, 'failure');
    assert.equal(rowOf(refused, A).stages.androidProd.link, 'dispatch/Promote to prod/40');
    assert.equal(rowOf(refused, A).stages.prod.state, 'none');
    assert.equal(rowOf(refused, B).stages.prod.state, 'none', 'another version is not concerned');
  });

  test('a run in progress, stage by stage from its jobs', () => {
    const run = dispatch('Deploy to qa', A, 40, 'in_progress', null);
    const d = data({ dispatchRuns: [run] });
    const states = (jobs) => {
      d.dispatchJobs = { [run.id]: jobs };
      const a = rowOf(pipeline(APP, d), A);
      return [a.stages.qa.state, a.stages.androidQa.state];
    };
    assert.deepEqual(states([job('resolve', null, 'in_progress')]), ['running', 'running']);
    assert.deepEqual(states([job('resolve'), job('deploy / deploy', null, 'in_progress')]), ['running', 'waiting']);
    // qa already ran A: the web is skipped, only Android builds.
    assert.deepEqual(states([job('resolve'), job('deploy', 'skipped'), { ...job('android-build / build', null, 'in_progress'), started_at: at(42) }]), ['success', 'running']);
    assert.equal(rowOf(pipeline(APP, d), A).stages.androidQa.start, at(42));
  });

  test('the newest event wins: a redeploy to qa after an older success', () => {
    const d = data({ dispatchRuns: [dispatch('Deploy to qa', B, 50, 'in_progress', null)] });
    const b = rowOf(pipeline(APP, d), B);
    assert.equal(b.stages.qa.state, 'running');
    assert.equal(b.actions.deployQa.enabled, false);
    d.deployments.qa.unshift(deployment(14, B, 51, ['failure']));
    d.dispatchRuns[0] = dispatch('Deploy to qa', B, 50, 'completed', 'failure');
    const b2 = rowOf(pipeline(APP, d), B);
    assert.equal(b2.stages.qa.state, 'failure', 'its deployment says the web failed');
    assert.equal(b2.stages.qa.link, 'log/14');
  });

  test('Deliver deploying to qa shows before its deployment is recorded', () => {
    const d = data();
    d.deliverRuns[0] = run(3, A, 'in_progress', null);
    d.jobs[3] = [job('test'), job('build'), job('deploy-qa / deploy', null, 'queued')];
    d.deployments.qa.shift();
    d.live.qa = B;
    const a = rowOf(pipeline(APP, d), A);
    assert.equal(a.stages.commit.state, 'success');
    assert.equal(a.stages.qa.state, 'waiting');
  });

  test('each stage has its start and end, no end while it runs', () => {
    const d = data();
    d.jobs[3] = [
      { ...job('test'), started_at: at(31), completed_at: at(34) },
      { ...job('build'), started_at: at(31), completed_at: at(33) },
      { ...job('deploy-qa / deploy'), started_at: at(34), completed_at: at(36) },
    ];
    d.deployments.qa[0] = deployment(13, A, 34, []);
    d.deployments.qa[0].statuses = [{ state: 'success', log_url: 'log/13', created_at: at(36) }, { state: 'in_progress', created_at: at(34) }];
    d.dispatchRuns = [{ ...dispatch('Deploy to qa', A, 40, 'in_progress', null), run_started_at: at(41) }];
    const a = rowOf(pipeline(APP, d), A);
    assert.deepEqual([a.stages.commit.start, a.stages.commit.end], [at(31), at(34)]);
    assert.deepEqual([a.stages.androidQa.state, a.stages.androidQa.start, a.stages.androidQa.end], ['running', at(41), null]);
    d.dispatchRuns = [];
    const done = rowOf(pipeline(APP, d), A);
    assert.deepEqual([done.stages.qa.start, done.stages.qa.end], [at(34), at(36)]);
  });

  test('a stage lasts as long as the jobs of its run: Android counts the build of the APKs', () => {
    // Deploy to qa of A, already accepted in qa: the web is skipped, the APKs take 8 minutes to
    // build, and the deployment is only recorded when the qa one is sent (1 minute).
    const url = 'https://github.com/x/y/actions/runs/940';
    const timed = (name, start, end, more = {}) => ({ ...job(name, end == null ? null : 'success', end == null ? 'in_progress' : 'completed'), started_at: at(start), completed_at: end == null ? null : at(end), ...more });
    const recorded = (states) => ({ ...deployment(23, A, 49, []), statuses: states.map(([state, minutes]) => ({ state, log_url: url, created_at: at(minutes) })) });
    assert.equal(runOf(recorded([['success', 50]]).statuses), '940');
    assert.equal(runOf([{ state: 'success', log_url: 'log/13' }]), null);

    const d = data({ dispatchRuns: [dispatch('Deploy to qa', A, 40)] });
    d.deployments['android-qa'].unshift(recorded([['success', 50], ['in_progress', 49]]));
    const span = () => {
      const s = rowOf(pipeline(APP, d), A).stages.androidQa;
      return [s.state, s.start, s.end];
    };
    assert.deepEqual(span(), ['success', at(49), at(50)], 'without the jobs: the deployment alone');

    const build = timed('android-build / build', 41, 49);
    d.dispatchJobs = { 940: [job('resolve'), { ...job('deploy', 'skipped'), started_at: at(40), completed_at: at(40) }, build, timed('android-qa / publish', 49, 51)] };
    assert.deepEqual(span(), ['success', at(41), at(51)]);
    assert.equal(rowOf(pipeline(APP, d), A).stages.qa.start, at(32), 'the web keeps the start of its own deployment');

    // While the APK is sent, the time goes on from the start of the build.
    d.deployments['android-qa'][0] = recorded([['in_progress', 49]]);
    d.dispatchRuns = [dispatch('Deploy to qa', A, 40, 'in_progress', null)];
    d.dispatchJobs[940][3] = timed('android-qa / publish', 49, null);
    assert.deepEqual(span(), ['running', at(41), null]);
    // Recorded as sent a moment before its job ends.
    d.deployments['android-qa'][0] = recorded([['success', 50], ['in_progress', 49]]);
    assert.deepEqual(span(), ['success', at(41), at(50)]);

    // The failed publication run again later: only that attempt counts, not the wait.
    d.deployments['android-qa'][0] = recorded([['success', 58], ['in_progress', 57]]);
    d.dispatchJobs[940][3] = timed('android-qa / publish', 57, 58, { run_attempt: 2 });
    assert.deepEqual(span(), ['success', at(57), at(58)]);
  });

  test('shows the 3 newest versions, and those in qa and prod however old', () => {
    const D = 'd'.repeat(40);
    const E = 'e'.repeat(40);
    const F = 'f'.repeat(40);
    const d = data();
    d.commits = [commit(F, 60), commit(E, 50), commit(D, 40), ...d.commits];
    d.deliverRuns = [run(6, F), run(5, E), run(4, D), ...d.deliverRuns];
    const p = pipeline(APP, d);
    assert.deepEqual(p.rows.map((r) => r.short[0]), ['f', 'e', 'd', 'a', 'b', 'c'], 'A in qa, B android qa, C prod');
    d.deployments['android-qa'].unshift(deployment(23, A, 45, ['success']));
    assert.deepEqual(pipeline(APP, d).rows.map((r) => r.short[0]), ['f', 'e', 'd', 'a', 'c']);
    d.live = { qa: E, prod: E };
    d.deployments['android-qa'][0] = deployment(23, E, 55, ['success']);
    d.deployments['android-prod'].unshift(deployment(42, E, 56, ['success']));
    assert.deepEqual(pipeline(APP, d).rows.map((r) => r.short[0]), ['f', 'e', 'd']);
  });

  test('a version tested on Android stays promotable after a newer one is tested', () => {
    const d = data();
    d.deployments['android-qa'].unshift(deployment(23, A, 45, ['success'], { version_code: 460000 }));
    d.deployments['android-qa'][1].statuses.unshift({ state: 'inactive' });
    assert.equal(rowOf(pipeline(APP, d), B).actions.promote.enabled, true);
  });

  test('a version deployed to qa by Deliver before deployments were recorded passed acceptance', () => {
    const d = data();
    d.deployments.qa = d.deployments.qa.filter((x) => x.sha !== A);
    const a = rowOf(pipeline(APP, d), A);
    assert.equal(a.stages.qa.state, 'success');
    d.deployments['android-qa'].unshift(deployment(23, A, 45, ['success']));
    assert.equal(rowOf(pipeline(APP, d), A).actions.promote.enabled, true);
  });
});

describe('the overview', () => {
  test('the version of each environment, and how far behind main', () => {
    const d = data();
    d.recent = 3;
    const o = summary(APP, d);
    assert.deepEqual(o.head, { sha: A, short: 'aaaaaaa' });
    assert.deepEqual(o.envs.qa, { sha: A, short: 'aaaaaaa', behind: 0 });
    assert.deepEqual(o.envs.androidQa, { sha: B, short: 'bbbbbbb', behind: 1 });
    assert.deepEqual(o.envs.prod, { sha: C, short: 'ccccccc', behind: 2 });
    assert.equal(o.read, 3);
    assert.equal(o.busy, false);
  });

  test('a version older than the commits read, and an environment with nothing', () => {
    const d = data();
    d.recent = 2; // C was fetched on its own, being in prod
    d.deployments['android-prod'] = [];
    const o = summary(APP, d);
    assert.equal(o.envs.prod.behind, null);
    assert.equal(o.envs.androidProd, null);
    assert.equal(summary({ android: false }, d).envs.androidQa, null);
  });

  test('offers main to qa, and the version the testers have to prod', () => {
    const d = data();
    d.recent = 3;
    const o = summary(APP, d);
    assert.deepEqual(o.actions.deployQa, { sha: A, short: 'aaaaaaa', title: 'Change a', was: 'none' }, 'web in qa, Android not yet');
    assert.deepEqual(o.actions.promote, { sha: B, short: 'bbbbbbb', title: 'Change b', was: 'none' });
  });

  test('offers nothing the pipeline would not show', () => {
    const d = data();
    d.recent = 3;
    d.deployments['android-qa'].unshift(deployment(23, A, 45, ['success']));
    d.deployments.prod.unshift(deployment(32, A, 50, ['in_progress']));
    const o = summary(APP, d);
    assert.equal(o.actions.deployQa, null, 'main already in qa, web and Android');
    assert.equal(o.actions.promote, null, 'a promotion is under way');
  });

  test('a failed stage is offered again, framed as such', () => {
    const d = data();
    d.recent = 3;
    d.deployments['android-qa'].unshift(deployment(23, A, 45, ['failure']));
    assert.equal(summary(APP, d).actions.deployQa.was, 'failure');
  });

  test('only forwards: the version in qa is not promoted over a newer one in prod', () => {
    const d = data();
    d.recent = 3;
    // C back in qa (web and Android) while B is in prod.
    d.live = { qa: C, prod: B };
    d.deployments['android-qa'].unshift(deployment(24, C, 50, ['success']));
    d.deployments['android-prod'].unshift(deployment(42, B, 40, ['success']));
    const p = pipeline(APP, d);
    assert.equal(rowOf(p, C).actions.promote.enabled, true, 'the pipeline allows going back');
    assert.equal(summary(APP, d, p).actions.promote, null);
  });

  test('without Android, the web version in qa', () => {
    const d = data();
    d.recent = 3;
    // A has not reached qa yet.
    d.live = { qa: B, prod: C };
    d.deployments.qa = d.deployments.qa.filter((x) => x.sha !== A);
    d.jobs[3] = [job('test'), job('build')];
    const o = summary({ android: false }, d);
    assert.equal(o.actions.promote.sha, B);
    assert.equal(o.actions.deployQa.sha, A);
  });
});

describe('docs-only commits', () => {
  // D and E change the docs alone: Deliver does not run for them (its paths-ignore).
  const D = 'd'.repeat(40);
  const E = 'e'.repeat(40);
  const withDocs = (...shas) => {
    const d = data();
    d.commits = [...shas.map((sha, i) => commit(sha, 40 + i)), ...d.commits];
    d.recent = d.commits.length;
    return d;
  };

  test('are not versions', () => {
    const d = withDocs(D);
    assert.equal(deployable(D, d.deliverRuns), false);
    assert.equal(deployable(A, d.deliverRuns), true);
  });

  test('the overview measures against the newest deployable version', () => {
    const o = summary(APP, withDocs(D));
    assert.deepEqual(o.head, { sha: A, short: 'aaaaaaa' });
    assert.equal(o.envs.qa.behind, 0, 'A, under a docs commit, is up to date');
    assert.equal(o.envs.androidQa.behind, 1);
    assert.equal(o.envs.prod.behind, 2);
    assert.equal(o.read, 3);
    assert.equal(o.actions.deployQa.sha, A);
  });

  test('are not counted between two versions', () => {
    const d = data();
    d.commits = [commit(A, 30), commit(D, 25), commit(B, 20), commit(C, 10)];
    d.recent = 4;
    const o = summary(APP, d);
    assert.equal(o.envs.androidQa.behind, 1);
    assert.equal(o.envs.prod.behind, 2);
  });

  test('the pipeline shows the newest deployable version even under newer docs commits', () => {
    const d = withDocs(D, E, 'f'.repeat(40));
    d.live = { qa: B, prod: C };
    d.deployments.qa = d.deployments.qa.filter((x) => x.sha !== A);
    const p = pipeline(APP, d);
    assert.ok(rowOf(p, A), 'A is shown');
    assert.equal(summary(APP, d, p).actions.deployQa.sha, A);
  });
});

describe('re-running the commit stage', () => {
  // A's Deliver failed before its jobs could run (no budget left): no deploy to qa either.
  function failed() {
    const d = data();
    d.recent = 3;
    d.deliverRuns[0] = run(3, A, 'completed', 'failure');
    d.jobs[3] = [job('test', 'failure'), job('build', 'failure'), job('deploy-qa', 'skipped')];
    d.deployments.qa = d.deployments.qa.filter((x) => x.sha !== A);
    d.live.qa = B;
    return d;
  }

  test('is offered in place of the failed commit stage of the newest version', () => {
    const a = rowOf(pipeline(APP, failed()), A);
    assert.deepEqual(a.actions.rerun, { enabled: true, run: 3, slot: 'commit' });
    assert.equal(a.actions.deployQa.enabled, false);
  });

  test('and in the overview, under QA', () => {
    const o = summary(APP, failed());
    assert.deepEqual(o.actions.rerun, { sha: A, short: 'aaaaaaa', title: 'Change a', was: 'failure', run: 3 });
    assert.equal(o.actions.deployQa, null);
    assert.equal(o.actions.promote.sha, B, 'the version in qa can still be promoted');
  });

  test('a cancelled run too', () => {
    const d = failed();
    d.deliverRuns[0] = run(3, A, 'completed', 'cancelled');
    d.jobs[3] = [job('test', 'cancelled'), job('build'), job('deploy-qa', 'skipped')];
    assert.equal(rowOf(pipeline(APP, d), A).actions.rerun.slot, 'commit');
  });

  test('not while the run is still going, nor once the commit stage passed', () => {
    const d = failed();
    d.deliverRuns[0] = run(3, A, 'in_progress', null);
    d.jobs[3] = [job('test', 'failure'), job('build', null, 'in_progress')];
    assert.equal(rowOf(pipeline(APP, d), A).actions.rerun.enabled, false);
    assert.equal(summary(APP, d).actions.rerun, null);
    const p = pipeline(APP, data());
    assert.equal(rowOf(p, A).actions.rerun.enabled, false);
    assert.equal(summary(APP, data()).actions.rerun, null);
  });

  test('not for an older version: its deploy would put it back in qa', () => {
    const d = data();
    d.jobs[2] = [job('test', 'failure'), job('build'), job('deploy-qa / deploy', 'skipped')];
    d.deliverRuns[1] = run(2, B, 'completed', 'failure');
    const b = rowOf(pipeline(APP, d), B);
    assert.equal(b.stages.commit.state, 'failure');
    assert.equal(b.actions.rerun.enabled, false);
    assert.equal(b.actions.rerun.slot, null);
  });
});

describe('the buttons', () => {
  test('take the place of the first stage not reached, or failed, never of one that went well', () => {
    const p = pipeline(APP, data());
    assert.equal(rowOf(p, A).actions.deployQa.slot, 'androidQa');
    assert.equal(rowOf(p, B).actions.promote.slot, 'prod');
    assert.equal(rowOf(p, A).actions.promote.slot, null, 'not enabled');
  });

  test('none when both stages went well, even if the version is no longer there', () => {
    const d = data();
    d.live = { qa: A, prod: C };
    d.deployments['android-qa'].unshift(deployment(23, A, 45, ['success']), deployment(24, B, 46, ['success']));
    // B: web and Android went well in qa, but qa web runs A.
    const b = rowOf(pipeline(APP, d), B);
    assert.equal(b.actions.deployQa.enabled, true);
    assert.equal(b.actions.deployQa.slot, null);
  });
});

describe('Android optional', () => {
  const OPT = { android: true, androidOptional: true };
  // A run started without Android: its name ends with "(web only)".
  const webOnly = (run) => ({ ...run, name: `${run.name} (web only)`, display_title: `${run.display_title} (web only)` });
  const enabled = (row) => Object.fromEntries(Object.entries(row.actions).map(([k, v]) => [k, v.enabled]));
  const slots = (row) => Object.fromEntries(Object.entries(row.actions).map(([k, v]) => [k, v.slot]));

  test('one button per stage, the web alone or the web and Android', () => {
    const p = pipeline(OPT, data());
    const a = rowOf(p, A);
    assert.deepEqual(enabled(a), { rerun: false, deployQa: false, deployQaAndroid: true, promote: true, promoteAndroid: false });
    assert.deepEqual(slots(a), { rerun: null, deployQa: null, deployQaAndroid: 'androidQa', promote: 'prod', promoteAndroid: null });
    assert.match(a.actions.deployQa.reason, /déjà en qa web/);
    assert.match(a.actions.promoteAndroid.reason, /jamais été envoyé aux testeurs/);
    const b = rowOf(p, B);
    assert.deepEqual(slots(b), { rerun: null, deployQa: null, deployQaAndroid: null, promote: 'prod', promoteAndroid: 'androidProd' });
    assert.match(b.actions.deployQaAndroid.reason, /déjà en qa sur Android/);
    const c = rowOf(p, C);
    assert.match(c.actions.promote.reason, /déjà en prod web/);
    assert.match(c.actions.promoteAndroid.reason, /déjà en prod sur Android/);
  });

  test('the web goes to prod without the Android test, then Android can follow', () => {
    const d = data();
    d.live = { qa: A, prod: A };
    d.deployments.prod.unshift(deployment(32, A, 50, ['success']));
    const a = rowOf(pipeline(OPT, d), A);
    assert.deepEqual(a.here, ['qa', 'prod']);
    assert.equal(a.actions.promote.enabled, false);
    assert.equal(a.actions.deployQaAndroid.slot, 'androidQa');
    d.deployments['android-qa'].unshift(deployment(23, A, 55, ['success']));
    assert.equal(rowOf(pipeline(OPT, d), A).actions.promoteAndroid.slot, 'androidProd');
  });

  test('a run without Android only shows on the web', () => {
    const running = pipeline(OPT, data({ dispatchRuns: [webOnly(dispatch('Deploy to qa', B, 40, 'in_progress', null))] }));
    assert.equal(rowOf(running, B).stages.qa.state, 'running');
    assert.equal(rowOf(running, B).stages.androidQa.state, 'success');
    assert.equal(rowOf(running, B).actions.deployQa.enabled, false, 'qa is busy');

    const refused = pipeline(OPT, data({ dispatchRuns: [webOnly(dispatch('Promote to prod', A, 40, 'completed', 'failure'))] }));
    assert.equal(rowOf(refused, A).stages.prod.state, 'failure');
    assert.equal(rowOf(refused, A).stages.androidProd.state, 'none');
    assert.equal(rowOf(refused, A).actions.promote.slot, 'prod', 'to try again');

    // With Android, as for the other applications: its failure on Android.
    const failed = pipeline(OPT, data({ dispatchRuns: [dispatch('Promote to prod', A, 40, 'completed', 'failure')] }));
    assert.equal(rowOf(failed, A).stages.prod.state, 'none');
    assert.equal(rowOf(failed, A).stages.androidProd.state, 'failure');
  });

  test('the overview offers each button under its column', () => {
    const d = data();
    d.recent = 3;
    const o = summary(OPT, d);
    assert.equal(o.actions.deployQa, null, 'main already in qa web');
    assert.equal(o.actions.deployQaAndroid.sha, A);
    assert.equal(o.actions.promote.sha, A, 'the web version in qa, never tested on Android');
    assert.equal(o.actions.promoteAndroid.sha, B, 'the version the testers have');
  });

  test('the overview never promotes Android behind the web in prod', () => {
    const d = data();
    d.recent = 3;
    // A in prod web alone; the testers still have B.
    d.live = { qa: A, prod: A };
    d.deployments.prod.unshift(deployment(32, A, 50, ['success']));
    const p = pipeline(OPT, d);
    assert.equal(rowOf(p, B).actions.promoteAndroid.enabled, true, 'the pipeline allows it');
    const o = summary(OPT, d, p);
    assert.equal(o.actions.promoteAndroid, null, 'it would put the web back to B');
    assert.equal(o.actions.promote, null, 'already in prod');
  });

  test('the other applications keep one button for web and Android', () => {
    const d = data();
    d.recent = 3;
    assert.deepEqual(Object.keys(rowOf(pipeline(APP, d), A).actions), ['rerun', 'deployQa', 'promote']);
    assert.deepEqual(Object.keys(summary(APP, d).actions), ['rerun', 'deployQa', 'promote']);
    assert.equal(summary(APP, d).actions.promote.sha, B, 'the version the testers have, web and Android');
  });
});
