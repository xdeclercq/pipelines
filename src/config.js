// The applications, in this order (menu, overview). Each repository has the same workflows (see the
// README); qa and prod are the addresses of its servers (the app lines of its fly.*.toml).
// androidOptional: its workflows Deploy to qa and Promote to prod take the input android, so the
// web can go without the APKs (one button per stage); without it, both always go together.
export const APPS = [
  {
    name: 'Tabula',
    repo: 'xdeclercq/tabula',
    qa: 'https://tabula-qa.fly.dev',
    prod: 'https://tabula-prod.fly.dev',
    android: true,
    androidOptional: true,
  },
  {
    name: 'Outsmart',
    repo: 'xdeclercq/outsmart',
    qa: 'https://outsmart-qa.fly.dev',
    prod: 'https://outsmart-prod.fly.dev',
    android: true,
    androidOptional: true,
  },
  {
    name: 'Ticket Scanner',
    repo: 'xdeclercq/ticket-scanner',
    qa: 'https://ticket-scanner-6a1b3e-qa.fly.dev',
    prod: 'https://ticket-scanner-6a1b3e-prod.fly.dev',
    android: true,
  },
];

// The key of an application in the menu and in the address (#tabula).
export const keyOf = (app) => app.repo.split('/')[1];

// The workflows started from this page; each takes the input sha.
export const WORKFLOWS = {
  deployQa: { file: 'deploy-qa.yml', name: 'Deploy to qa' }, // web, then the APKs
  promote: { file: 'promote.yml', name: 'Promote to prod' },
};

// Whether an application's Android part can be left out (see androidOptional above).
export const androidOptional = (app) => Boolean(app.android && app.androidOptional);

// What each button starts: its workflow and, for an application whose Android part is optional,
// the input android (other applications get only the sha: web and Android together).
export const ACTIONS = {
  deployQa: { workflow: 'deployQa', android: false },
  deployQaAndroid: { workflow: 'deployQa', android: true },
  promote: { workflow: 'promote', android: false },
  promoteAndroid: { workflow: 'promote', android: true },
};

// The end of the name of a run started without Android (its run-name): the runs list does not
// give their inputs.
export const WEB_ONLY = '(web only)';

// GitHub deployment environments written by the workflows.
export const ENVIRONMENTS = ['qa', 'android-qa', 'prod', 'android-prod'];

// Commits of main read per application (to place the versions), and how many of the newest are
// shown; the versions in qa and in prod are shown too, however old.
export const COMMITS = 15;
export const RECENT = 3;
