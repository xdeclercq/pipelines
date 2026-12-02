// Renders the pipelines, compact enough for a phone: per version, one line for the commit and one
// for its five stages, an icon and a duration each. A button that can be used takes the place of
// the stage it starts. Text from GitHub (commit messages)
// only ever goes through textContent.

import { WORKFLOWS, ACTIONS as STARTS, keyOf, androidOptional } from './config.js';
import { shortDuration, longDuration, elapsed, age } from './format.js';

const STATE = {
  success: 'réussi',
  failure: 'échec',
  cancelled: 'annulé',
  running: 'en cours',
  waiting: 'en attente',
  none: 'pas encore',
};

// key, legend, name in the tooltips
const COLUMNS = [
  ['commit', 'Commit', 'Commit (tests et image)'],
  ['qa', 'QA 🌐', 'QA web (déploiement et tests d’acceptation)'],
  ['androidQa', 'QA 📱', 'QA Android (APK envoyé aux testeurs)'],
  ['prod', 'Prod 🌐', 'Prod web'],
  ['androidProd', 'Prod 📱', 'Prod Android (APK publié)'],
];

// Each button shows in place of a stage it starts (its slot, see pipeline() in model.js). When
// Android is optional, one per stage: the column says 🌐 or 📱, the name says what goes.
const ACTIONS = [
  ['rerun', '↻\uFE0E Relancer', 'Relancer les jobs en échec de Deliver'],
  // U+FE0E: the triangle as text, not as an emoji (iOS).
  ['deployQa', '▶\uFE0E QA', 'Déployer en QA'],
  ['deployQaAndroid', '▶\uFE0E QA', 'Déployer en QA, web et Android'],
  ['promote', '▶\uFE0E Prod', 'Mettre en prod'],
  ['promoteAndroid', '▶\uFE0E Prod', 'Mettre en prod, web et Android'],
];
const WEB_ALONE = { deployQa: 'Déployer en QA, web seul', promote: 'Mettre en prod, web seul' };
const actionsOf = (app) =>
  ACTIONS.map(([key, label, name]) => [key, label, (androidOptional(app) && WEB_ALONE[key]) || name]);

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('data-') || k.startsWith('aria-')) el.setAttribute(k, v);
    else if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

// Where a version is: QA and Prod, with 🌐 or 📱 when only the web or only Android is there.
function chips(app, here) {
  const out = [];
  for (const [env, web, android] of [['qa', 'qa', 'androidQa'], ['prod', 'prod', 'androidProd']]) {
    const w = here.includes(web);
    const a = app.android && here.includes(android);
    if (!w && !a) continue;
    const both = w && (a || !app.android);
    const label = `${env === 'qa' ? 'QA' : 'Prod'}${both ? '' : w ? ' 🌐' : ' 📱'}`;
    out.push(h('span', { class: `chip ${env}` }, label));
  }
  return out;
}

function stageCell(key, name, stage, now) {
  const ms = elapsed(stage.start, stage.end, now);
  const running = stage.state === 'running' || stage.state === 'waiting';
  const time = ms == null ? '' : shortDuration(ms);
  const tip = [
    `${name} : ${STATE[stage.state] ?? stage.state}`,
    ms == null ? '' : running ? ` depuis ${longDuration(ms)}` : ` en ${longDuration(ms)}`,
    stage.versionCode != null ? ` (APK ${stage.versionCode})` : '',
  ].join('');
  return h(
    stage.link ? 'a' : 'span',
    {
      class: `cell ${stage.state}`,
      href: stage.link ?? null,
      target: stage.link ? '_blank' : null,
      rel: stage.link ? 'noopener' : null,
      title: tip,
      'aria-label': tip,
    },
    h('span', { class: 'icon', 'aria-hidden': 'true' }),
    // A running stage's time is updated every second (see main.js).
    h('span', { class: 'time', 'data-since': running && stage.start ? stage.start : null }, time),
  );
}

// A button that starts a workflow for a version (see main.js); state: that of the stage it takes
// the place of.
function button(app, sha, key, label, name, state, extra = {}) {
  const was = state === 'none' ? '' : ` (actuellement : ${STATE[state] ?? state})`;
  return h(
    'button',
    {
      type: 'button',
      class: `go was-${state}${androidOptional(app) ? ' split' : ''}${extra.class ? ` ${extra.class}` : ''}`, // a failure frames it in red
      title: `${name}${was}`,
      'aria-label': `${name}${was}`,
      'data-action': key,
      'data-repo': app.repo,
      'data-sha': sha,
      'data-run': extra.run ?? null, // rerun: the run of Deliver
    },
    label,
    extra.children ?? null,
  );
}

function row(app, r, now) {
  const slots = {};
  for (const [key, label, name] of actionsOf(app)) if (r.actions[key]?.slot) slots[r.actions[key].slot] = [key, label, name];
  return h(
    'div',
    { class: `row${r.here.length ? ' here' : ''}` },
    h(
      'div',
      { class: 'line' },
      h('a', { class: 'sha', href: r.link, target: '_blank', rel: 'noopener' }, r.short),
      chips(app, r.here),
      h('span', { class: 'title', title: r.title }, r.title),
      h('span', { class: 'age', title: r.date ? new Date(r.date).toLocaleString('fr-BE') : '' }, age(r.date, now)),
    ),
    h(
      'div',
      { class: 'grid' },
      COLUMNS.map(([key, , name]) => {
        const stage = r.stages[key];
        if (!slots[key]) return stageCell(key, name, stage, now);
        const go = button(app, r.sha, ...slots[key], stage.state, { run: r.actions[slots[key][0]].run });
        // A stage that failed keeps its icon, which leads to the error, above the button that tries again.
        return stage.link && (stage.state === 'failure' || stage.state === 'cancelled')
          ? h('div', { class: 'slot' }, stageCell(key, name, stage, now), go)
          : go;
      }),
    ),
  );
}

export function appSection(app, result, error, now = Date.now()) {
  const head = h(
    'h2',
    {},
    h('span', { class: 'sr-only' }, app.name), // the menu shows it
    h('a', { href: app.qa, target: '_blank', rel: 'noopener' }, 'qa'),
    h('a', { href: app.prod, target: '_blank', rel: 'noopener' }, 'prod'),
    h('a', { href: `https://github.com/${app.repo}/actions`, target: '_blank', rel: 'noopener' }, 'Actions'),
  );
  if (error) return h('section', { class: 'app' }, head, h('p', { class: 'error' }, error));
  if (!result) return h('section', { class: 'app' }, head, h('p', { class: 'loading' }, 'Chargement…'));
  return h(
    'section',
    { class: 'app' },
    head,
    h('div', { class: 'grid legend', 'aria-hidden': 'true' }, COLUMNS.map(([, legend, name]) => h('span', { title: name }, legend))),
    result.rows.map((r) => row(app, r, now)),
  );
}

// What goes, when Android is optional: ", web seul" or ", web et Android"; else nothing.
const scope = (action, app) => (androidOptional(app) && STARTS[action] ? (STARTS[action].android ? ', web et Android' : ', web seul') : '');

// The question asked before starting a workflow: which application and which version.
export function confirmText(action, app, sha) {
  const what = `${app.name} ${sha.slice(0, 7)}`;
  if (action === 'rerun') return `Relancer les jobs en échec de Deliver pour ${what} ?`;
  const where = STARTS[action].workflow === 'deployQa' ? 'en QA' : 'en prod';
  return `${where === 'en QA' ? 'Déployer' : 'Mettre'} ${what} ${where}${scope(action, app)} ?`;
}

// What a button starts, as said once it is started.
export const startedText = (action, app, sha) =>
  action === 'rerun'
    ? `Deliver relancé pour ${sha.slice(0, 7)}.`
    : `« ${WORKFLOWS[STARTS[action].workflow].name} » lancé pour ${sha.slice(0, 7)}${scope(action, app)}.`;

// The overview: per application, the version each environment runs and whether it is the newest
// deployable version of main (✓) or how many deployable versions behind (−3), and under it the
// buttons that move it on: ▶ QA (that newest version) under QA, or ↻ Relancer when its commit
// stage failed, ▶ Prod (the version in QA) under Prod; when Android is optional, a ▶ under each
// column (🌐: the web alone, 📱: web and Android). The name opens the application's pipeline. Only the applications the token reaches are
// given.
function versionCell(name, env, read) {
  if (!env) return h('span', { class: 'version none', title: `${name} : rien`, 'aria-label': `${name} : rien` }, '—');
  const late = env.behind === null ? `${read}+` : String(env.behind);
  const tip =
    env.behind === 0
      ? `${name} : ${env.short}, la dernière version déployable de main`
      : `${name} : ${env.short}, ${late} version(s) déployable(s) de retard sur main`;
  return h(
    'span',
    { class: `version ${env.behind === 0 ? 'fresh' : 'late'}`, title: tip, 'aria-label': tip },
    h('span', { class: 'vsha' }, env.short),
    h('span', { class: 'badge' }, env.behind === 0 ? '✓' : `−${late}`),
  );
}

export function overview(states) {
  if (!states.length) return h('section', { class: 'overview' }, h('p', { class: 'error' }, 'Ce jeton n’a accès à aucune des applications.'));
  return h(
    'section',
    { class: 'overview' },
    h('div', { class: 'ogrid legend', 'aria-hidden': 'true' }, h('span', {}, ''), COLUMNS.slice(1).map(([, legend, name]) => h('span', { title: name }, legend))),
    states.map(({ app, summary, error }) =>
      h(
        'div',
        { class: 'ogrid orow' },
        h(
          'a',
          { class: 'oapp', href: `#${keyOf(app)}` },
          h('span', { class: 'oname' }, app.name, summary?.busy ? h('span', { class: 'cell running mini', title: 'Une étape est en cours' }, h('span', { class: 'icon' })) : null),
          h(
            'span',
            { class: 'ohead', title: 'Dernière version déployable de main (un commit qui ne change que la doc n’en est pas une)' },
            summary?.head ? `main ${summary.head.short}` : '',
          ),
        ),
        error
          ? h('span', { class: 'error oerror' }, error)
          : !summary
            ? h('span', { class: 'loading oerror' }, 'Chargement…')
            : [
                ...COLUMNS.slice(1).map(([key, , name]) => versionCell(name, summary.envs[key], summary.read)),
                ...overviewButtons(app, summary.actions),
              ],
      ),
    ),
  );
}

function overviewButtons(app, actions) {
  return actionsOf(app).map(([key, label, name]) => {
    const v = actions[key];
    if (!v) return null;
    // One per column when Android is optional: the legend above says where, the triangle is enough.
    const short = androidOptional(app) && key !== 'rerun' ? '▶\uFE0E' : label;
    return button(app, v.sha, key, short, `${name} ${v.short} : ${v.title}`, v.was, {
      class: `ogo ${key}`,
      run: v.run,
      children: h('span', { class: 'vsha' }, v.short),
    });
  });
}
