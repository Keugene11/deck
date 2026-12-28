// Your last message stays pinned above a Claude tab's terminal: the UserPromptSubmit hook posts the prompt,
// the newest one replaces the last, click expands it over the terminal, and the terminal never changes size
// for any of it. A session started by an older Deck (hook without a body) gets its text from the transcript.
// Scrolled up, the pin is the message the top line on screen belongs to, read from Claude Code's grey bands.
// node scripts/test-pin.js  (throwaway Deck, temp profile, a shell tab posing as a Claude tab)
const { spawnSync } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const name = process.env.PV_PROJECT || 'random_project', P = JSON.stringify(name);
const shot = path.join(os.tmpdir(), 'deck-pin.png');
// A fake ~/.claude/projects with one transcript for this project, written to just before the old-style hook call.
const cp = path.join(os.tmpdir(), 'deck-pin-claude'), dir = path.join(cp, path.join(os.homedir(), 'projects', name).replace(/[^a-zA-Z0-9]/g, '-'));
fs.rmSync(cp, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
const tr = path.join(dir, 'abc.jsonl').replace(/\\/g, '/');
const read = `(() => { const t = tabs.find(x => x.id === window.__T), r = t.pin.getBoundingClientRect(), x = t.el.querySelector('.xterm').getBoundingClientRect();
  return JSON.stringify({ on: t.pin.classList.contains('on'), open: t.pin.classList.contains('open'), text: t.pin.querySelector('.txt').textContent, font: getComputedStyle(t.pin).fontSize === t.term.options.fontSize + 'px' && getComputedStyle(t.pin).fontFamily === t.term.options.fontFamily, h: Math.round(r.height), below: x.top >= r.bottom - 1, size: t.term.cols + 'x' + t.term.rows }); })()`;
const prompt = text => ({ call: 'prompt', tab: 'window.__T', body: { hook_event_name: 'UserPromptSubmit', session_id: 'x', prompt: text } });
const long = 'lets add this new feature within deck where my most recent message is stuck to the top. '.repeat(6).trim();
const line = (o) => JSON.stringify({ type: 'user', timestamp: '__NOW__', message: o }) + '\n';
// A conversation as Claude Code draws it: three messages (the second wraps and has a line break), 60 lines of reply each.
const wrapped = 'second message ' + 'wraps over the row '.repeat(12).trim() + '\nown line';
const talk = `(async () => { const t = tabs.find(x => x.id === window.__T), T = t.term, w = T.cols, out = [];
  const say = text => { const rows = []; for (const p of text.split('\\n')) { let r = ''; for (const x of p.split(' ')) { if (r && r.length + 1 + x.length > w - 4) { rows.push(r); r = x; } else r = r ? r + ' ' + x : x; } rows.push(r); }
    rows.forEach((r, i) => out.push('\\x1b[48;2;50;50;50m' + ((i ? '  ' : '❯ ') + r).padEnd(w) + '\\x1b[0m')); };
  window.__at = [];
  T.reset(); out.push('banner', '');
  for (const m of ['one', ${JSON.stringify(wrapped)}, 'three']) { window.__at.push(out.length); say(m); for (let i = 0; i < 60; i++) out.push(i === 30 ? '❯ not a message, no band' : '  reply ' + i); }
  await new Promise(r => T.write(out.join('\\r\\n'), r)); setPin(t, 'three in full'); return 0; })()`;
const at = (expr, label) => [{ js: `(() => { const T = tabs.find(x => x.id === window.__T).term, at = window.__at; ${expr}; return 0; })()` }, { wait: 250 }, { js: read, label }];
const steps = [
  { js: `(async () => { const p = projects.find(x => x.name === ${P}); await newTab(p, 'shell'); window.__T = activeId; const t = tabs.find(x => x.id === activeId); t.kind = 'claude'; t.el.classList.add('claude'); safeFit(t); return activeId; })()`, label: 'tab' },
  { wait: 800 },
  { js: read, label: 'A' },
  prompt('first message'), { wait: 300 }, { js: read, label: 'B' },
  prompt(long), { wait: 300 }, { js: read, label: 'C' },
  prompt('<task-notification>\n<task-id>b1</task-id>'), { wait: 300 }, { js: read, label: 'G' },
  prompt('Another Claude session sent a message:\n<cross-session-message from="uds:x" from-name="Other">\nhi'), { wait: 300 }, { js: read, label: 'H' },
  prompt('[Cross-session idle notice] "uds:x" is idle now'), { wait: 300 }, { js: read, label: 'I' },
  prompt('This session is being continued from a previous conversation that ran out of context.'), { wait: 300 }, { js: read, label: 'J' },
  prompt('look:\n<pasted_content id="0aa0">\npasted words\n</pasted_content id="0aa0">'), { wait: 300 }, { js: read, label: 'R' }, prompt(long), { wait: 300 },
  { js: `tabs.find(x => x.id === window.__T).pin.click(), 0` }, { wait: 300 }, { js: read, label: 'E' },
  { shot },
  { js: `tabs.find(x => x.id === window.__T).pin.click(), 0` },
  { write: tr, text: line({ role: 'user', content: [{ type: 'tool_result', content: 'noise' }] }) + line({ role: 'user', content: 'typed in an old session' }) + JSON.stringify({ type: 'user', timestamp: '__NOW__', origin: { kind: 'peer' }, message: { role: 'user', content: 'from another session' } }) + '\n' },
  { call: 'prompt', tab: 'window.__T' }, { wait: 1500 }, { js: read, label: 'F' },
  { js: talk }, ...at('T.scrollToBottom()', 'K'), ...at('T.scrollToLine(at[2] + 5)', 'L'), ...at('T.scrollToLine(at[2] - 1)', 'M'),
  ...at('T.scrollToLine(at[1] + 45)', 'N'), { shot: shot.replace('.png', '-scrolled.png') }, ...at('T.scrollToLine(at[1] - 1)', 'O'), ...at('T.scrollToLine(0)', 'P'), ...at('T.scrollToBottom()', 'Q'),
];
const f = path.join(os.tmpdir(), 'deck-pin-steps.json');
fs.writeFileSync(f, JSON.stringify(steps));
const r = spawnSync(require('electron'), ['.'], { cwd: path.join(__dirname, '..'), env: { ...process.env, DECK_SHOT: shot, DECK_STEPS: f, DECK_CLAUDE_PROJECTS: cp }, encoding: 'utf8', timeout: 90000 });
const got = {};
for (const l of (r.stdout || '').split('\n')) { const m = l.match(/^STEP ([A-Z]) (.*)$/); if (m) got[m[1]] = JSON.parse(m[2]); }
const checks = [
  ['an empty slot before the first message', got.A && !got.A.on && got.A.below],
  ['the hook\'s prompt is pinned', got.B?.on && got.B.text === 'first message'],
  ['the newest message replaces it, on one line', got.C?.text === long && got.C.h < 40],
  ['the terminal sits below the pin', got.C?.below],
  ['background task notices are not pinned', got.G?.text === long],
  ['messages from other Claude sessions and compaction summaries are not pinned', [got.H, got.I, got.J].every(x => x?.text === long)],
  ['pasted text is pinned without Claude Code\'s tags around it', got.R?.text === 'look:\npasted words'],
  ['the pin uses the terminal\'s font and size', got.B?.font],
  ['click expands the whole message', got.E?.open && got.E.h > got.C?.h],
  ['the terminal never resizes for the pin', got.A?.size && [got.B, got.C, got.E, got.F].every(x => x?.size === got.A.size)],
  ['an old-style hook call reads the message from the transcript', got.F?.text === 'typed in an old session'],
  ['at the bottom the pin is the last message, before and after scrolling', got.K?.text === 'three in full' && got.Q?.text === 'three in full'],
  ['scrolled up, it is the message that part answers, whole, with its line breaks', got.M?.text === wrapped && got.N?.text === wrapped && got.O?.text === 'one'],
  ['above the first message it is the first message', got.P?.text === 'one'],
  ['scrolling never resizes the terminal', [got.K, got.M, got.O, got.P].every(x => x?.size === got.A?.size)],
];
for (const [n, ok] of checks) console.log(ok ? 'ok  ' : 'FAIL', n, ok ? '' : JSON.stringify(got));
console.log('shot', shot);
process.exit(checks.every(c => c[1]) ? 0 : 1);
