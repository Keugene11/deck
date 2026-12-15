// Two sessions in one project folder building different apps must never take over each other's preview.
// Runs a throwaway Deck (DECK_SHOT mode, temp profile) with two shell tabs standing in for Claude sessions.
// Needs two local pages up: PV_A and PV_B (defaults: Watcher on :4111, Latch on :4810).
// node scripts/test-preview.js
const { spawnSync } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const A = process.env.PV_A || 'http://localhost:4111/', B = process.env.PV_B || 'http://localhost:4810/';
const PROJ = process.env.PV_PROJECT || 'random_project';
const state = `JSON.stringify((() => { const p = projects.find(x => x.name === ${JSON.stringify(PROJ)}); const g = groupFor(p);
  return { front: g.active.url, tabs: g.tabs.map(v => ({ url: v.url, owner: v.owner || v.opener || '' })),
    row: [...document.querySelectorAll('#pv-screens .pv-screen span')].map(x => x.textContent), active: activeId }; })())`;
const enc = encodeURIComponent;
const steps = [
  { js: `(async () => { const p = projects.find(x => x.name === ${JSON.stringify(PROJ)}); await newTab(p, 'shell'); window.__A = activeId; await newTab(p, 'shell'); window.__B = activeId; activate(window.__A); return [window.__A, window.__B].join(','); })()`, label: 'tabs' },
  { wait: 1500 },
  { call: `preview?url=${enc(A)}`, tab: 'window.__A' }, { wait: 2500 },
  { js: state, label: '1 A opened its app' },
  { js: 'activate(window.__B); 0' }, { wait: 500 },
  { call: `preview?url=${enc(B)}`, tab: 'window.__B' }, { wait: 2500 },
  { js: state, label: '2 B (on screen) opened its app' },
  { call: `screens?s=${enc('B one|' + B)}&s=${enc('B two|' + B + '?x=2')}`, tab: 'window.__B' }, { wait: 2000 },
  { js: state, label: '3 B registered a row' },
  { js: 'activate(window.__A); 0' }, { wait: 1500 },
  { js: state, label: '4 back on A' },
  { call: `preview?url=${enc(A + '?again=1')}`, tab: 'window.__B' }, { wait: 2000 },
  { js: state, label: '5 B (background) called preview while A is on screen' },
];
const f = path.join(os.tmpdir(), 'deck-pv-steps.json');
fs.writeFileSync(f, JSON.stringify(steps));
const electron = require('electron');
const r = spawnSync(electron, ['.'], { cwd: path.join(__dirname, '..'), env: { ...process.env, DECK_SHOT: path.join(os.tmpdir(), 'deck-pv.png'), DECK_STEPS: f }, encoding: 'utf8', timeout: 90000 });
const out = (r.stdout || '') + (r.stderr || '');
const got = {};
for (const line of out.split('\n')) { const m = line.match(/^STEP (\d) [^{]*(\{.*\})\s*$/); if (m) got[m[1]] = JSON.parse(m[2]); }
const host = u => { try { return new URL(u).origin; } catch { return ''; } };
const checks = [
  ['A sees its own page', got[1]?.front && host(got[1].front) === host(A)],
  ['B on screen gets its page in front', host(got[2]?.front) === host(B)],
  ["A's page survived (not navigated to B)", got[2]?.tabs.some(t => host(t.url) === host(A))],
  ["B's row shows while on B", got[3]?.row.join() === 'B one,B two'],
  ['back on A shows A again', host(got[4]?.front) === host(A)],
  ["B's row is not under A's page", got[4] && got[4].row.length === 0],
  ['background B never changes the front tab', host(got[5]?.front) === host(A)],
];
for (const [n, ok] of checks) console.log(ok ? 'ok  ' : 'FAIL', n);
const failed = checks.filter(c => !c[1]).length;
if (failed) console.log(out.split('\n').filter(l => /STEP|CALL|Error|error/.test(l)).join('\n'));
process.exit(failed ? 1 : 0);
