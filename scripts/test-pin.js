// Your last message stays pinned above a Claude tab's terminal: the UserPromptSubmit hook posts the prompt,
// the newest one replaces the last, click expands it, and a hook call with no body (a session started by an
// older Deck) changes nothing.
// node scripts/test-pin.js  (throwaway Deck, temp profile, a shell tab posing as a Claude tab)
const { spawnSync } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const P = JSON.stringify(process.env.PV_PROJECT || 'random_project');
const shot = path.join(os.tmpdir(), 'deck-pin.png');
const read = `(() => { const t = tabs.find(x => x.id === window.__T), r = t.pin.getBoundingClientRect(), x = t.el.querySelector('.xterm').getBoundingClientRect();
  return JSON.stringify({ on: t.pin.classList.contains('on'), open: t.pin.classList.contains('open'), text: t.pin.querySelector('.txt').textContent, h: Math.round(r.height), below: x.top >= r.bottom - 1 }); })()`;
const prompt = text => ({ call: 'prompt', tab: 'window.__T', body: { hook_event_name: 'UserPromptSubmit', session_id: 'x', prompt: text } });
const long = 'lets add this new feature within deck where my most recent message is stuck to the top. '.repeat(6).trim();
const steps = [
  { js: `(async () => { const p = projects.find(x => x.name === ${P}); await newTab(p, 'shell'); window.__T = activeId; tabs.find(x => x.id === activeId).kind = 'claude'; return activeId; })()`, label: 'tab' },
  { wait: 800 },
  { js: read, label: 'A' },
  prompt('first message'), { wait: 300 }, { js: read, label: 'B' },
  prompt(long), { wait: 300 }, { js: read, label: 'C' },
  { call: 'prompt', tab: 'window.__T' }, { wait: 300 }, { js: read, label: 'D' },
  { js: `tabs.find(x => x.id === window.__T).pin.click(), 0` }, { wait: 300 }, { js: read, label: 'E' },
  { shot },
];
const f = path.join(os.tmpdir(), 'deck-pin-steps.json');
fs.writeFileSync(f, JSON.stringify(steps));
const r = spawnSync(require('electron'), ['.'], { cwd: path.join(__dirname, '..'), env: { ...process.env, DECK_SHOT: shot, DECK_STEPS: f }, encoding: 'utf8', timeout: 60000 });
const got = {};
for (const l of (r.stdout || '').split('\n')) { const m = l.match(/^STEP ([A-Z]) (.*)$/); if (m) got[m[1]] = JSON.parse(m[2]); }
const checks = [
  ['no pin before the first message', got.A && !got.A.on],
  ['the hook\'s prompt is pinned', got.B?.on && got.B.text === 'first message'],
  ['the newest message replaces it, on one line', got.C?.text === long && got.C.h < 40],
  ['the terminal sits below the pin', got.C?.below],
  ['a hook call without a body keeps the pin', got.D?.text === long],
  ['click expands the whole message', got.E?.open && got.E.h > got.C?.h],
];
for (const [n, ok] of checks) console.log(ok ? 'ok  ' : 'FAIL', n, ok ? '' : JSON.stringify(got));
console.log('shot', shot);
process.exit(checks.every(c => c[1]) ? 0 : 1);
