// The "Claude finished" mark goes away once you look at the tab, and stays away until something new happens.
// node scripts/test-done-mark.js  (throwaway Deck, temp profile, two shell tabs)
const { spawnSync } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const P = JSON.stringify(process.env.PV_PROJECT || 'random_project');
const read = `String(tabs.find(x => x.id === window.__T).tabEl.classList.contains('done'))`;
const hook = (event, label) => [{ call: event, tab: 'window.__T', body: {} }, { wait: 300 }, { js: read, label }];
const steps = [
  { js: `(async () => { const p = projects.find(x => x.name === ${P}); await newTab(p, 'shell'); window.__T = activeId; await newTab(p, 'shell'); window.__O = activeId; return activeId; })()`, label: 'tabs' },
  { wait: 800 },
  ...hook('prompt', 'A'),
  ...hook('notify', 'B'),
  ...hook('stop', 'C'),
  { js: `(() => { activate(window.__T); activate(window.__O); return ${read}; })()`, label: 'D' },
  ...hook('notify', 'E'),
  ...hook('prompt', 'F'),
  ...hook('stop', 'G'),
];
const f = path.join(os.tmpdir(), 'deck-done-steps.json');
fs.writeFileSync(f, JSON.stringify(steps));
const r = spawnSync(require('electron'), ['.'], { cwd: path.join(__dirname, '..'), env: { ...process.env, DECK_SHOT: path.join(os.tmpdir(), 'deck-done.png'), DECK_STEPS: f }, encoding: 'utf8', timeout: 60000 });
const got = {};
for (const l of (r.stdout || '').split('\n')) { const m = l.match(/^STEP ([A-Z]) (.*)$/); if (m) got[m[1]] = m[2].trim(); }
const checks = [
  ['no mark while working', got.A === 'false'],
  ['a question mid-turn marks the tab', got.B === 'true'],
  ['finishing marks the tab', got.C === 'true'],
  ['looking at it clears the mark', got.D === 'false'],
  ["the later 'waiting for you' notification doesn't bring it back", got.E === 'false'],
  ['a new prompt has no mark, and its finish marks again', got.F === 'false' && got.G === 'true'],
];
for (const [n, ok] of checks) console.log(ok ? 'ok  ' : 'FAIL', n, ok ? '' : JSON.stringify(got));
process.exit(checks.every(c => c[1]) ? 0 : 1);
