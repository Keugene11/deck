// Claude Code's terminal title becomes the tab name (spinner glyphs stripped, generic titles ignored).
// node scripts/test-tab-title.js  (throwaway Deck, temp profile, a shell tab posing as a Claude tab)
const { spawnSync } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const P = JSON.stringify(process.env.PV_PROJECT || 'random_project');
const set = t => `(async () => { const t = tabs.find(x => x.id === window.__T); await new Promise(r => t.term.write('\\x1b]0;' + ${JSON.stringify(t)} + '\\x07', r)); return t.tabEl.querySelector('.label').textContent + ' | ' + t.tabEl.title; })()`;
const steps = [
  { js: `(async () => { const p = projects.find(x => x.name === ${P}); await newTab(p, 'shell'); window.__T = activeId; tabs.find(x => x.id === activeId).kind = 'claude'; return activeId; })()`, label: 'tab' },
  { wait: 800 },
  { js: set('✳ Claude Code'), label: 'A' },
  { js: set('⠐ Fix preview tab switching'), label: 'B' },
  { js: set('✳ Fix preview tab switching'), label: 'C' },
  { js: set('C:\\WINDOWS\\system32\\cmd.exe'), label: 'D' },
];
const f = path.join(os.tmpdir(), 'deck-title-steps.json');
fs.writeFileSync(f, JSON.stringify(steps));
const r = spawnSync(require('electron'), ['.'], { cwd: path.join(__dirname, '..'), env: { ...process.env, DECK_SHOT: path.join(os.tmpdir(), 'deck-title.png'), DECK_STEPS: f }, encoding: 'utf8', timeout: 60000 });
const got = {};
for (const l of (r.stdout || '').split('\n')) { const m = l.match(/^STEP ([A-D]) (.*)$/); if (m) got[m[1]] = m[2].split(' | ')[0].trim(); }
const base = 'random_project';
const checks = [
  ['generic "Claude Code" keeps the project name', got.A?.startsWith(base)],
  ['busy spinner stripped, topic shown', got.B === 'Fix preview tab switching'],
  ['done glyph stripped', got.C === 'Fix preview tab switching'],
  ['a shell path title falls back to the project name', got.D?.startsWith(base)],
];
for (const [n, ok] of checks) console.log(ok ? 'ok  ' : 'FAIL', n, ok ? '' : JSON.stringify(got));
process.exit(checks.every(c => c[1]) ? 0 : 1);
