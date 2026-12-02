// The pipeline of one application, computed from what the GitHub API returned. Pure functions:
// no DOM, no network (tested in test/model.test.js).
//
// Stages, in the order of the deployment pipeline:
//   commit       Deliver's jobs "test" and "build" (tests, image built once)
//   qa           web deployed to qa and acceptance tests passed (deployment environment "qa")
//   androidQa    qa APK sent to the testers, by "Deploy to qa" (environment "android-qa")
//   prod         web release (environment "prod")
//   androidProd  Android release (environment "android-prod")
//
// For an application whose Android part is optional (androidOptional), each stage after the commit
// has its own button: the web alone (input android off, run named "… (web only)"), or the web and
// Android (the web skipped where it already runs that version).
//
// A stage's state: success, failure, cancelled, running, waiting or none; with its start and end
// (ISO dates; no end while it runs) when known: those of the jobs that did it, so that Android
// counts the build of the APKs and not only their publication, which is all its deployment covers.

import { WORKFLOWS, RECENT, WEB_ONLY, androidOptional } from './config.js';

export const STAGES = ['commit', 'qa', 'androidQa', 'prod', 'androidProd'];

const STAGE_ENV = { qa: 'qa', androidQa: 'android-qa', prod: 'prod', androidProd: 'android-prod' };
// The workflow started by hand that moves a version into each stage (its file: a run's `name` is
// its run-name, "Deploy <sha> to qa"), and the prefix of its jobs doing that stage ("deploy / …",
// "android-build / …", "android-qa / …"); its first job, "resolve", checks for all of them.
const STAGE_WORKFLOW = {
  qa: WORKFLOWS.deployQa.file,
  androidQa: WORKFLOWS.deployQa.file,
  prod: WORKFLOWS.promote.file,
  androidProd: WORKFLOWS.promote.file,
};
const STAGE_JOBS = { qa: 'deploy', androidQa: 'android', prod: 'deploy', androidProd: 'android' };
const fileOf = (run) => (run.path ?? '').split('/').pop();
const webOnly = (run) => (run.display_title ?? run.name ?? '').endsWith(WEB_ONLY);
// The stages a run of those workflows goes through: the web, then Android unless started without
// it. Its failure shows on the last one when it left no deployment saying more (refused at the
// start, or the APK build failed).
function runStages(app, run) {
  const qa = fileOf(run) === WORKFLOWS.deployQa.file;
  const web = qa ? 'qa' : 'prod';
  return app.android && !webOnly(run) ? [web, qa ? 'androidQa' : 'androidProd'] : [web];
}

// State of a workflow run or job (same fields).
export function runState(run) {
  if (!run) return 'none';
  if (run.status !== 'completed') return ['queued', 'waiting', 'pending', 'requested'].includes(run.status) ? 'waiting' : 'running';
  switch (run.conclusion) {
    case 'success':
      return 'success';
    case 'cancelled':
      return 'cancelled';
    case 'skipped':
    case 'neutral':
      return 'none';
    default:
      return 'failure';
  }
}

// State of a deployment from its statuses (newest first). "inactive" only means a newer deployment
// to the same environment succeeded after this one: it had succeeded.
export function deploymentState(statuses) {
  if (!statuses || statuses.length === 0) return 'waiting';
  const s = statuses.find((x) => x.state !== 'inactive');
  if (!s) return 'success';
  return (
    { success: 'success', failure: 'failure', error: 'cancelled', in_progress: 'running', queued: 'waiting', pending: 'waiting' }[s.state] ??
    'waiting'
  );
}

// Whether a deployment's statuses can no longer change what deploymentState says.
export function isFinal(statuses) {
  return ['success', 'failure', 'cancelled'].includes(deploymentState(statuses));
}

const time = (iso) => (iso ? Date.parse(iso) : 0);
const busy = (s) => s === 'running' || s === 'waiting';

// The stages each button starts. It shows in the first one not reached yet, or that failed (to try
// again), never over a stage that went well: a version already deployed is not offered again
// (going back to it: Actions → the workflow → Run workflow). rerun: the failed jobs of Deliver run
// again, in place of the commit stage that failed. When Android is optional, deployQa and promote
// do the web alone, deployQaAndroid and promoteAndroid the web and Android.
const ACTION_STAGES = (app) =>
  androidOptional(app)
    ? { rerun: ['commit'], deployQa: ['qa'], deployQaAndroid: ['androidQa'], promote: ['prod'], promoteAndroid: ['androidProd'] }
    : {
        rerun: ['commit'],
        deployQa: app.android ? ['qa', 'androidQa'] : ['qa'],
        promote: app.android ? ['prod', 'androidProd'] : ['prod'],
      };
const OPEN = ['none', 'failure', 'cancelled'];

function combine(states) {
  if (states.includes('failure')) return 'failure';
  if (states.includes('cancelled')) return 'cancelled';
  if (states.every((s) => s === 'success')) return 'success';
  if (states.includes('running')) return 'running';
  return 'waiting';
}

const earliest = (dates) => dates.filter(Boolean).sort()[0] ?? null;
const latest = (dates) => dates.filter(Boolean).sort().at(-1) ?? null;

function commitStage(run, jobs) {
  if (!run) return { state: 'none' };
  const own = (jobs ?? []).filter((j) => j.name === 'test' || j.name === 'build');
  if (own.length === 0) {
    const state = runState(run);
    return { state, link: run.html_url, start: run.run_started_at ?? run.created_at ?? null, end: busy(state) ? null : (run.updated_at ?? null) };
  }
  const state = combine(own.map(runState));
  const failed = own.find((j) => runState(j) === 'failure');
  return {
    state,
    link: failed?.html_url ?? run.html_url,
    start: earliest(own.map((j) => j.started_at)),
    end: own.every((j) => j.status === 'completed') ? latest(own.map((j) => j.completed_at)) : null,
  };
}

// The deployments of a version to an environment.
function deploymentsOf(deployments, sha) {
  return (deployments ?? []).filter((d) => d.sha === sha);
}

// The id of the run that made a deployment: its statuses link to it (log_url). Null if unknown.
export function runOf(statuses) {
  for (const s of statuses ?? []) {
    const id = /\/actions\/runs\/(\d+)/.exec(s.log_url ?? '')?.[1];
    if (id) return id;
  }
  return null;
}

// When the jobs of a run did a stage: from the start of the first to the end of the last (the APK
// build, then its publication); no end while one is going. Skipped jobs apart and, after a re-run
// of the failed jobs, only those run again. Nothing known without such a job.
function jobsSpan(jobs, name) {
  const ran = (jobs ?? []).filter((j) => j.name.startsWith(STAGE_JOBS[name]) && runState(j) !== 'none');
  const attempt = Math.max(...ran.map((j) => j.run_attempt ?? 1));
  const own = ran.filter((j) => (j.run_attempt ?? 1) === attempt);
  return {
    start: earliest(own.map((j) => j.started_at)),
    end: own.length > 0 && own.every((j) => j.status === 'completed') ? latest(own.map((j) => j.completed_at)) : null,
  };
}

// What a run that is still going does in a stage, from its jobs: nothing once that stage's jobs
// are all done or skipped (its deployment then says how it went), else running or waiting, since
// its first job of that stage started (or since the run started). Without its jobs: running.
function runningStage(run, name, jobs) {
  const at = time(run.created_at);
  const runStart = run.run_started_at ?? run.created_at ?? null;
  if (!jobs) return { at, state: runState(run), link: run.html_url, start: runStart, end: null };
  const own = jobs.filter((j) => j.name.startsWith(STAGE_JOBS[name]));
  if (own.length > 0 && own.every((j) => j.status === 'completed')) return null;
  const going = own.find((j) => runState(j) === 'running');
  return {
    at,
    state: going || jobs.some((j) => j.name === 'resolve' && runState(j) === 'running') ? 'running' : 'waiting',
    link: going?.html_url ?? run.html_url,
    start: earliest(own.map((j) => j.started_at)) ?? runStart,
    end: null,
  };
}

// The newest of what happened to a version in a stage: its deployments, the runs started by hand
// for it (named after its sha) that go through that stage, while they run, or that failed if it is
// their last stage, and, for qa, the deploy job of Deliver.
function stage(app, name, sha, data, deliverJob) {
  const events = [];
  for (const d of deploymentsOf(data.deployments[STAGE_ENV[name]], sha)) {
    const status = d.statuses?.find((s) => s.state !== 'inactive') ?? d.statuses?.[0];
    const state = deploymentState(d.statuses);
    // The deployment is only recorded once the stage is under way (after the APK build): the
    // jobs of its run say how long the stage took; without them, the deployment itself.
    const run = runOf(d.statuses);
    const span = jobsSpan(data.jobs?.[run] ?? data.dispatchJobs?.[run], name);
    events.push({
      at: time(d.created_at),
      state,
      link: status?.log_url || null,
      versionCode: d.payload?.version_code ?? null,
      start: span.start ?? d.created_at ?? null,
      end: busy(state) ? null : (span.end ?? status?.created_at ?? null),
    });
  }
  for (const r of data.dispatchRuns ?? []) {
    if (fileOf(r) !== STAGE_WORKFLOW[name] || !(r.display_title ?? '').includes(sha)) continue;
    const covers = runStages(app, r);
    if (!covers.includes(name)) continue;
    const state = runState(r);
    if (busy(state)) {
      const event = runningStage(r, name, data.dispatchJobs?.[r.id]);
      if (event) events.push(event);
    } else if ((state === 'failure' || state === 'cancelled') && covers.at(-1) === name) {
      events.push({ at: time(r.created_at), state, link: r.html_url, start: r.run_started_at ?? r.created_at ?? null, end: r.updated_at ?? null });
    }
  }
  if (deliverJob && runState(deliverJob) !== 'none') {
    const state = runState(deliverJob);
    events.push({
      at: time(deliverJob.created_at ?? deliverJob.started_at),
      state,
      link: deliverJob.html_url,
      start: deliverJob.started_at ?? deliverJob.created_at ?? null,
      end: busy(state) ? null : (deliverJob.completed_at ?? null),
    });
  }
  if (events.length === 0) return { state: 'none' };
  events.sort((a, b) => b.at - a.at);
  const newest = events[0];
  return {
    state: newest.state,
    link: newest.link,
    start: newest.start ?? null,
    end: newest.end ?? null,
    versionCode: events.find((e) => e.versionCode != null)?.versionCode ?? null,
  };
}

const everSucceeded = (deployments, sha) => deploymentsOf(deployments, sha).some((d) => deploymentState(d.statuses) === 'success');

// The version an environment runs: the newest deployment that succeeded. For qa and prod the app
// itself says it (live), which also covers a version deployed but refused by its acceptance tests.
function current(deployments, live) {
  if (typeof live === 'string' && live) return live;
  const ok = (deployments ?? []).filter((d) => deploymentState(d.statuses) === 'success').sort((a, b) => time(b.created_at) - time(a.created_at));
  return ok[0]?.sha ?? null;
}

/**
 * data: {
 *   commits: [{ sha, commit: { message, author: { date } }, html_url }]   (newest first)
 *   deliverRuns: [workflow run]                (Deliver, push to main, newest first)
 *   jobs: { [runId]: [job] }
 *   deployments: { qa: [deployment with .statuses], 'android-qa': …, prod: …, 'android-prod': … }
 *   dispatchRuns: [workflow run]               (started by hand, newest first)
 *   dispatchJobs: { [runId]: [job] }           (of those still going, and of the runs that made
 *                                               the deployments of the versions shown)
 *   live: { qa: sha | null, prod: sha | null }
 * }
 * app: { android: boolean }
 */
// Where each environment is: { qa, prod, androidQa, androidProd } → sha or null.
export function positions(data) {
  return {
    qa: current(data.deployments.qa, data.live?.qa),
    prod: current(data.deployments.prod, data.live?.prod),
    androidQa: current(data.deployments['android-qa']),
    androidProd: current(data.deployments['android-prod']),
  };
}

// Whether a commit of main is a version that can be deployed: Deliver ran for it. A change to
// the docs alone (Markdown, docs/) starts no Deliver (its paths-ignore), so no image, no "test"
// check, and deploy-qa refuses it.
export function deployable(sha, deliverRuns) {
  return (deliverRuns ?? []).some((r) => r.head_sha === sha);
}

// The newest commit read that is a version (see deployable()), or undefined.
export const newestVersion = (commits, deliverRuns) => commits.find((c) => deployable(c.sha, deliverRuns))?.sha;

// The versions shown: the RECENT newest commits, the newest deployable one, then those in qa or
// prod, newest first.
export function shownCommits(commits, where, deliverRuns) {
  const placed = new Set(Object.values(where).filter(Boolean));
  const newest = newestVersion(commits, deliverRuns);
  return commits.filter((c, i) => i < RECENT || c.sha === newest || placed.has(c.sha));
}

export function pipeline(app, data) {
  const where = positions(data);
  const newest = newestVersion(data.commits, data.deliverRuns);
  const rows = shownCommits(data.commits, where, data.deliverRuns).map((c) => {
    const sha = c.sha;
    const run = (data.deliverRuns ?? []).find((r) => r.head_sha === sha);
    const jobs = run ? data.jobs?.[run.id] : null;
    // The deploy job itself ("deploy-qa / deploy"); some repositories run a check job before it.
    const deliverQa = jobs?.find((j) => j.name === 'deploy-qa / deploy') ?? jobs?.find((j) => j.name.startsWith('deploy-qa'));
    const stages = {
      commit: commitStage(run, jobs),
      qa: stage(app, 'qa', sha, data, deliverQa),
      androidQa: stage(app, 'androidQa', sha, data),
      prod: stage(app, 'prod', sha, data),
      androidProd: stage(app, 'androidProd', sha, data),
    };
    // Deliver's deploy job only succeeds once the acceptance tests passed (and qa-<sha> is tagged),
    // also for the versions deployed before deployments were recorded.
    const accepted = everSucceeded(data.deployments.qa, sha) || runState(deliverQa) === 'success';
    const tested = everSucceeded(data.deployments['android-qa'], sha) || everSucceeded(data.deployments['android-prod'], sha);
    const qaBusy = busy(stages.qa.state) || busy(stages.androidQa.state);
    const prodBusy = busy(stages.prod.state) || busy(stages.androidProd.state);
    // Web then APKs: the workflow runs the acceptance tests itself before building the APKs. One
    // concurrency group per workflow: nothing while either stage it does is going.
    const toQa = (there, already) =>
      stages.commit.state !== 'success'
        ? { enabled: false, reason: "L'étape de commit n'a pas réussi pour cette version." }
        : qaBusy
          ? { enabled: false, reason: 'Un déploiement en qa est en cours.' }
          : there
            ? { enabled: false, reason: already }
            : { enabled: true };
    const toProd = (withAndroid, there, already) =>
      !accepted
        ? { enabled: false, reason: "Cette version n'a pas passé les tests d'acceptation en qa." }
        : withAndroid && !tested
          ? { enabled: false, reason: "L'APK qa de cette version n'a jamais été envoyé aux testeurs : déployez-la d'abord en qa sur Android." }
          : there
            ? { enabled: false, reason: already }
            : prodBusy
              ? { enabled: false, reason: 'Une mise en prod est en cours.' }
              : { enabled: true };
    const actions = {
      // Re-runs the failed jobs of Deliver (tests, image, then its deploy to qa web): only for the
      // newest version, since the deploy that follows would put an older one back in qa.
      rerun:
        sha !== newest
          ? { enabled: false, reason: 'Seule la dernière version de main se relance ici.' }
          : !['failure', 'cancelled'].includes(stages.commit.state) || run?.status !== 'completed'
            ? { enabled: false, reason: "L'étape de commit de cette version n'est pas en échec." }
            : { enabled: true, run: run.id },
      ...(androidOptional(app)
        ? {
            deployQa: toQa(where.qa === sha, 'Cette version est déjà en qa web.'),
            deployQaAndroid: toQa(where.androidQa === sha, 'Cette version est déjà en qa sur Android.'),
            // The web alone needs no Android test; with Android, the web goes too (or stays).
            promote: toProd(false, where.prod === sha, 'Cette version est déjà en prod web.'),
            promoteAndroid: toProd(true, where.androidProd === sha, 'Cette version est déjà en prod sur Android.'),
          }
        : {
            deployQa: toQa(
              where.qa === sha && (!app.android || where.androidQa === sha),
              app.android ? 'Cette version est déjà en qa, web et Android.' : 'Cette version est déjà en qa.',
            ),
            promote: toProd(app.android, where.prod === sha && (!app.android || where.androidProd === sha), 'Cette version est déjà en prod.'),
          }),
    };
    // Where its button shows (null: nowhere).
    for (const [key, names] of Object.entries(ACTION_STAGES(app))) {
      actions[key].slot = actions[key].enabled ? (names.find((n) => OPEN.includes(stages[n].state)) ?? null) : null;
    }
    return {
      sha,
      short: sha.slice(0, 7),
      title: (c.commit?.message ?? '').split('\n')[0],
      date: c.commit?.author?.date ?? c.commit?.committer?.date ?? null,
      link: c.html_url,
      here: Object.entries(where)
        .filter(([, s]) => s === sha)
        .map(([env]) => env),
      stages,
      actions,
    };
  });
  return { rows, where, busy: rows.some((r) => STAGES.some((s) => busy(r.stages[s].state))) };
}

/**
 * For the overview: the version each environment runs, how far behind the newest deployable
 * version of main it is, and what can be moved on from there. Commits that change the docs alone
 * are not versions (see deployable()): they are not counted.
 * data.recent: how many of data.commits are the newest commits of main, in order (the others are
 * older versions in place, fetched one by one).
 * → { head: { sha, short }, envs: { qa, androidQa, prod, androidProd }, actions, read, busy }
 *   head: the newest deployable commit read (else the newest commit).
 *   each env: null (nothing there) or { sha, short, behind } where behind is the number of
 *   deployable commits of main since that version (0: up to date), or null when older than the
 *   commits read (read: how many deployable ones were read).
 *   actions: { rerun, deployQa, promote } (and deployQaAndroid, promoteAndroid when Android is
 *   optional), each null or { sha, short, title, was } (was: the state of the stage its button
 *   takes the place of; rerun also has the run), offered when the pipeline would show that button:
 *   rerun            the failed jobs of Deliver for the head (its commit stage failed);
 *   deployQa         the head to qa (web alone when Android is optional);
 *   deployQaAndroid  the head to qa, web and Android;
 *   promote          the version in qa (on Android when the app has it and Android is not
 *                    optional: the one the testers have; else the web one) to prod;
 *   promoteAndroid   the version the testers have to prod, web and Android.
 *   Promotions only go forwards: never older than what prod runs, web or Android, where they
 *   deploy (going back is done in GitHub).
 */
export function summary(app, data, result = pipeline(app, data)) {
  const recent = data.commits.slice(0, data.recent ?? data.commits.length);
  const isVersion = recent.map((c) => deployable(c.sha, data.deliverRuns));
  const top = recent.find((c, i) => isVersion[i]) ?? recent[0];
  const head = top ? { sha: top.sha, short: top.sha.slice(0, 7) } : null;
  const index = (sha) => recent.findIndex((c) => c.sha === sha);
  const env = (sha) => {
    if (!sha) return null;
    const i = index(sha);
    return { sha, short: sha.slice(0, 7), behind: i >= 0 ? isVersion.slice(0, i).filter(Boolean).length : null };
  };
  const envs = {
    qa: env(result.where.qa),
    androidQa: app.android ? env(result.where.androidQa) : null,
    prod: env(result.where.prod),
    androidProd: app.android ? env(result.where.androidProd) : null,
  };
  const offer = (key, sha) => {
    const r = sha ? result.rows.find((x) => x.sha === sha) : null;
    const a = r?.actions[key];
    if (!a?.enabled || !a.slot) return null;
    return { sha: r.sha, short: r.short, title: r.title, was: r.stages[a.slot].state, ...(a.run ? { run: a.run } : {}) };
  };
  // Not older than a version in prod (one older than the commits read is older than it).
  const forwards = (candidate, prods) =>
    candidate && index(candidate) >= 0 && prods.every((p) => !p || index(p) < 0 || index(candidate) <= index(p));
  const { qa, androidQa, prod, androidProd } = result.where;
  const promoteFrom = (key, candidate, prods) => (forwards(candidate, prods) ? offer(key, candidate) : null);
  const actions = {
    rerun: offer('rerun', head?.sha),
    deployQa: offer('deployQa', head?.sha),
    ...(androidOptional(app)
      ? {
          deployQaAndroid: offer('deployQaAndroid', head?.sha),
          promote: promoteFrom('promote', qa, [prod]),
          promoteAndroid: promoteFrom('promoteAndroid', androidQa, [prod, androidProd]),
        }
      : { promote: app.android ? promoteFrom('promote', androidQa, [prod, androidProd]) : promoteFrom('promote', qa, [prod]) }),
  };
  return { head, envs, actions, read: isVersion.filter(Boolean).length, busy: result.busy };
}
