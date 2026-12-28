// A Claude tab is named after the project it's working in: the one it was opened on, until most of its recent tool
// calls land in another project folder. Claude Code's topic only shows on hover.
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
  ...tool('C', { command: 'cd ~/Projects/watcher && git status --short' }),
  ...tool('D', { command: `cd ${home}/Projects/watcher && ls` }),
  ...tool('E', { file_path: path.join(os.homedir(), 'Projects', 'watcher', 'README.md') }),
  // Saving a rule elsewhere must not rename the tab.
  ...tool('F', { command: 'cd "$HOME/Projects/frontend_god" && ls skill' }),
  ...tool('G', { command: 'cd ~/Projects/frontend_god && bash install.sh' }),
  ...tool('H', { command: 'ls C:/Windows/Temp' }),
  ...tool('I', { command: 'cd ~/Projects/frontend_god && ls' }),
  ...tool('J', { command: 'cd ~/Projects/frontend_god && ls' }),
  // Borrowing another project's installed package (Playwright from alerts) isn't working in it.
  ...['K', 'L', 'M', 'N', 'O', 'P'].flatMap(l => tool(l, { command: `node -e "import('file:///C:/Users/${os.userInfo().username}/Projects/watcher/node_modules/playwright/index.mjs')"; ls ~/Projects/watcher/node_modules` })),
];
const f = path.join(os.tmpdir(), 'deck-title-steps.json');
fs.writeFileSync(f, JSON.stringify(steps));
const r = spawnSync(require('electron'), ['.'], { cwd: path.join(__dirname, '..'), env: { ...process.env, DECK_SHOT: path.join(os.tmpdir(), 'deck-title.png'), DECK_STEPS: f }, encoding: 'utf8', timeout: 60000 });
const got = {};
for (const l of (r.stdout || '').split('\n')) { const m = l.match(/^STEP ([A-Z]) (.*)$/); if (m) { const [name, hover] = m[2].split(' | '); got[m[1]] = name.trim(); got[m[1] + '_'] = hover; } }
const checks = [
  ['starts as the project it was opened on', got.A === base],
  ["Claude Code's topic doesn't rename it, but shows on hover", got.B === base && /Fix preview tab switching/.test(got.B_)],
  ['one call elsewhere changes nothing', got.C === base],
  ['working in another project shows that project', got.D === 'watcher' && got.E === 'watcher'],
  ['a couple of calls in a third project change nothing', got.F === 'watcher' && got.G === 'watcher'],
  ['paths outside every project change nothing', got.H === 'watcher' && got.I === 'watcher'],
  ['really moving on to it does', got.J === 'frontend_god'],
  ["using another project's node_modules changes nothing", got.P === 'frontend_god'],
];
for (const [n, ok] of checks) console.log(ok ? 'ok  ' : 'FAIL', n, ok ? '' : JSON.stringify(got));
process.exit(checks.every(c => c[1]) ? 0 : 1);
