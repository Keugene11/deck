// Two sessions in one project folder building different apps must never take over each other's preview.
// Runs a throwaway Deck (DECK_SHOT mode, temp profile) with two shell tabs standing in for Claude sessions.
// Then more sessions, repeated pages and a restart: Claude's tabs must not pile up. Serves its own test pages.
// node scripts/test-preview.js
const { spawnSync, spawn } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const A = 'http://localhost:48711/', B = 'http://localhost:48712/';
const server = spawn(process.execPath, ['-e', "for (const p of [48711, 48712]) require('http').createServer((q, r) => r.writeHead(200, { 'content-type': 'text/html' }).end('<title>' + p + q.url + '</title>' + q.url)).listen(p)"], { stdio: 'ignore' });
process.on('exit', () => server.kill());
const PROJ = process.env.PV_PROJECT || 'random_project';
const state = `JSON.stringify((() => { const p = projects.find(x => x.name === ${JSON.stringify(PROJ)}); const g = groupFor(p);
  return { front: g.active.url, tabs: g.tabs.map(v => ({ url: v.url, owner: v.owner || '', user: !!v.user })),
    row: [...document.querySelectorAll('#pv-screens .pv-screen span')].map(x => x.textContent), active: activeId }; })())`;
const enc = encodeURIComponent;
const steps = [
  { js: `(async () => { while (restoring) await new Promise(r => setTimeout(r, 100)); pv.saved = {}; pv.urls = {}; pv.screens = {}; pv.groups.clear(); const p = projects.find(x => x.name === ${JSON.stringify(PROJ)}); await newTab(p, 'shell'); window.__A = activeId; await newTab(p, 'shell'); window.__B = activeId; activate(window.__A); return [window.__A, window.__B].join(','); })()`, label: 'tabs' },
  { wait: 1200 },
  { call: `preview?url=${enc(A)}`, tab: 'window.__A' }, { wait: 1200 },
  { js: state, label: '1 A opened its app' },
  { js: 'activate(window.__B); 0' }, { wait: 500 },
  { call: `preview?url=${enc(B)}`, tab: 'window.__B' }, { wait: 1200 },
  { js: state, label: '2 B (on screen) opened its app' },
  { call: `screens?s=${enc('B one|' + B)}&s=${enc('B two|' + B + '?x=2')}`, tab: 'window.__B' }, { wait: 1200 },
  { js: state, label: '3 B registered a row' },
  { js: 'activate(window.__A); 0' }, { wait: 1200 },
  { js: state, label: '4 back on A' },
  { call: `preview?url=${enc(A + '?again=1')}`, tab: 'window.__B' }, { wait: 1200 },
  { js: state, label: '5 B (background) called preview while A is on screen' },
  ...['one', 'two', 'three'].flatMap(x => [{ call: `preview?newtab=1&url=${enc(A + x)}`, tab: 'window.__A' }, { wait: 800 }]),
  { js: state, label: '6 A asked for three new tabs' },
  { call: `preview?url=${enc(A + 'three')}`, tab: 'window.__B' }, { wait: 800 },
  { js: state, label: '7 background B opened the page already in front' },
  { js: `(async () => { const p = projects.find(x => x.name === ${JSON.stringify(PROJ)}); previewGo(p, ${JSON.stringify(A + 'mine')}, { newTab: true }); pvFor(p).user = true; window.__M = []; for (let i = 0; i < 4; i++) { const had = new Set(tabs.map(t => t.id)); await newTab(p, 'shell', false); window.__M.push(tabs.find(t => !had.has(t.id)).id); } return window.__M.join(); })()` }, { wait: 1200 },
  ...[0, 1, 2, 3].flatMap(i => [{ call: `preview?url=${enc(B + 's' + i)}`, tab: `window.__M[${i}]` }, { wait: 800 }]),
  { js: state, label: '8 four more sessions, and a tab of your own in front' },
  { call: 'shot', tab: 'window.__M[0]' },
  { js: 'activate(window.__M[0]); 0' }, { wait: 1200 },
  { js: state, label: '9 going to a session whose tab was trimmed' },
  { js: `(() => { const p = projects.find(x => x.name === ${JSON.stringify(PROJ)}); savePvTabs(p); pv.groups.delete(p.path); return 0; })()` },
  { js: state, label: '10 restart with every session gone' },
];
const f = path.join(os.tmpdir(), 'deck-pv-steps.json');
fs.writeFileSync(f, JSON.stringify(steps));
const electron = require('electron');
const r = spawnSync(electron, ['.'], { cwd: path.join(__dirname, '..'), env: { ...process.env, DECK_SHOT: path.join(os.tmpdir(), 'deck-pv.png'), DECK_STEPS: f }, encoding: 'utf8', timeout: 90000 });
const out = (r.stdout || '') + (r.stderr || '');
const got = {};
for (const line of out.split('\n')) { const m = line.match(/^STEP (\d+) [^{]*(\{.*\})\s*$/); if (m) got[m[1]] = JSON.parse(m[2]); }
const host = u => { try { return new URL(u).origin; } catch { return ''; } };
const checks = [
  ['A sees its own page', got[1]?.front && host(got[1].front) === host(A)],
  ['B on screen gets its page in front', host(got[2]?.front) === host(B)],
  ["A's page survived (not navigated to B)", got[2]?.tabs.some(t => host(t.url) === host(A))],
  ["B's row shows while on B", got[3]?.row.join() === 'B one,B two'],
  ['back on A shows A again', host(got[4]?.front) === host(A)],
  ["B's row is not under A's page", got[4] && got[4].row.length === 0],
  ['background B never changes the front tab', host(got[5]?.front) === host(A)],
  ['newtab=1 three times leaves A with one tab', got[6]?.front === A + 'three' && got[6].tabs.filter(t => t.owner === got[6].active).length === 1],
  ['a page already in front is not opened twice', got[7]?.tabs.filter(t => t.url === A + 'three').length === 1 && got[7].front === A + 'three'],
  ['many sessions: at most 3 Claude tabs', got[8]?.tabs.filter(t => !t.user).length <= 3],
  ['your own tab is left alone, in front', got[8]?.front === A + 'mine'],
  ['a trimmed page comes back when you go to its session', got[9]?.front === B + 's0' && got[9].tabs.filter(t => !t.user).length <= 3],
  ['/shot from a trimmed session refuses instead of showing another page', /CALL shot -> 404 Your preview tab was closed/.test(out)],
  ['restart keeps only your tab and the front one', got[10]?.tabs.length === 2 && got[10].tabs.some(t => t.url === A + 'mine')],
];
for (const [n, ok] of checks) console.log(ok ? 'ok  ' : 'FAIL', n);
const failed = checks.filter(c => !c[1]).length;
if (failed) console.log(out.split('\n').filter(l => /STEP|CALL|Error|error/.test(l)).join('\n'));
process.exit(failed ? 1 : 0);
