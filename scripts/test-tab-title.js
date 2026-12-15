// Claude Code's terminal title becomes the tab name (spinner glyphs stripped, generic titles ignored), until
// Claude's tool calls move into another project folder: Claude Code keeps its old topic, so the tab then
// shows the project it's working in.
// node scripts/test-tab-title.js  (throwaway Deck, temp profile, a shell tab posing as a Claude tab)
const { spawnSync } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const base = process.env.PV_PROJECT || 'random_project', P = JSON.stringify(base);
const home = os.homedir().replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase());
const read = t => `(() => { const t = tabs.find(x => x.id === window.__T); return t.tabEl.querySelector('.label').textContent + ' | ' + t.tabEl.title; })()`;
const set = t => `(async () => { const t = tabs.find(x => x.id === window.__T); await new Promise(r => t.term.write('\\x1b]0;' + ${JSON.stringify(t)} + '\\x07', r)); return ${read()}; })()`;
const tool = (label, tool_input) => [{ call: 'tool', tab: 'window.__T', body: { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input } }, { wait: 300 }, { js: read(), label }];
const steps = [
  { js: `(async () => { const p = projects.find(x => x.name === ${P}); await newTab(p, 'shell'); window.__T = activeId; tabs.find(x => x.id === activeId).kind = 'claude'; return activeId; })()`, label: 'tab' },
  { wait: 800 },
  { js: set('✳ Claude Code'), label: 'A' },
  { js: set('⠐ Fix preview tab switching'), label: 'B' },
  { js: set('✳ Fix preview tab switching'), label: 'C' },
  { js: set('C:\\WINDOWS\\system32\\cmd.exe'), label: 'D' },
  // The bug: titled "watcher project", then sent into frontend_god; the tab kept saying watcher.
  { js: set('✳ Explore watcher project'), label: 'E' },
  ...tool('F', { command: `cd ${home}/Projects/watcher && git status --short` }),
  ...tool('G', { command: `cd ${home}/Projects/frontend_god && ls skill` }),
  { js: set('⠐ Explore watcher project'), label: 'H' },
  { js: set('✳ Fix Deck tab title'), label: 'I' },
  ...tool('J', { command: 'ls C:/Windows/Temp' }),
  ...tool('K', { file_path: path.join(os.homedir(), 'Projects', base, 'README.md') }),
];
const f = path.join(os.tmpdir(), 'deck-title-steps.json');
fs.writeFileSync(f, JSON.stringify(steps));
const r = spawnSync(require('electron'), ['.'], { cwd: path.join(__dirname, '..'), env: { ...process.env, DECK_SHOT: path.join(os.tmpdir(), 'deck-title.png'), DECK_STEPS: f }, encoding: 'utf8', timeout: 60000 });
const got = {};
for (const l of (r.stdout || '').split('\n')) { const m = l.match(/^STEP ([A-Z]) (.*)$/); if (m) got[m[1]] = m[2].split(' | ')[0].trim(); }
const checks = [
  ['generic "Claude Code" keeps the project name', got.A?.startsWith(base)],
  ['busy spinner stripped, topic shown', got.B === 'Fix preview tab switching'],
  ['done glyph stripped', got.C === 'Fix preview tab switching'],
  ['a shell path title falls back to the project name', got.D?.startsWith(base)],
  ['topic shown while nothing has moved', got.E === 'Explore watcher project'],
  ['tool calls in another project show that project', got.F === 'watcher'],
  ['moving on to a third project follows it (the bug)', got.G === 'frontend_god'],
  ['the spinner re-sending the old topic does not bring it back', got.H === 'frontend_god'],
  ['a new topic from Claude Code wins again', got.I === 'Fix Deck tab title'],
  ['paths outside every project change nothing', got.J === 'Fix Deck tab title'],
  ['back in its own project, the stale topic gives way to the project name', got.K?.startsWith(base)],
];
for (const [n, ok] of checks) console.log(ok ? 'ok  ' : 'FAIL', n, ok ? '' : JSON.stringify(got));
process.exit(checks.every(c => c[1]) ? 0 : 1);
