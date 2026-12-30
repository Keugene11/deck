// Sessions survive a Deck restart: Deck A starts a shell tab and detaches (as an update restart does),
// Deck B starts against the same terminal host, finds the tab, sees its old output and can still type
// into it, with the scrollback whole (also what was printed while the terminal was narrower) and still there after
// a repaint. Then B quits normally, which must end the session and the host. Uses a private host pipe and
// throwaway profile, never the real Deck's. Run: node scripts/test-survive.js
const { spawn, execSync } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os');
const electron = require('electron');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-survive-'));
const pipe = `test-${process.pid}`;   // DECK_PIPE: names the private host's state file
// Waits for Electron's own exit, not its stdio: the terminal host it starts outlives it on purpose.
const run = (steps, label) => new Promise((resolve, reject) => {
  const f = path.join(dir, `${label}.json`);
  fs.writeFileSync(f, JSON.stringify(steps));
  const log = path.join(dir, `${label}.log`), fd = fs.openSync(log, 'w');
  const p = spawn(electron, ['.'], { cwd: path.join(__dirname, '..'), stdio: ['ignore', fd, fd],
    env: { ...process.env, DECK_SHOT: path.join(dir, `${label}.png`), DECK_STEPS: f, DECK_PIPE: pipe } });
  const timer = setTimeout(() => { p.kill(); reject(new Error(`${label} timed out`)); }, 90000);
  p.on('exit', () => { clearTimeout(timer); fs.closeSync(fd); resolve(fs.readFileSync(log, 'utf8').split('\n').filter(l => l.startsWith('STEP')).map(l => l.replace(/^STEP\s*/, '').trim())); });
});
const state = path.join(process.env.LOCALAPPDATA, 'Deck', `ptyhost-${pipe}.json`);
const hostAlive = () => { try { process.kill(JSON.parse(fs.readFileSync(state, 'utf8')).pid, 0); return true; } catch { return false; } };

// The numbered lines (and their wrapped ends) in the active terminal, scrollback included.
const history = `(() => { const b = activeTab().term.buffer.active, o = []; for (let i = 0; i < b.length; i++) o.push(b.getLine(i).translateToString(true)); return JSON.stringify(o.filter(l => /^(L\\d|x)/.test(l))); })()`;
// Waits (up to 20 s) until the last numbered line has been printed.
const printed = `(async () => { for (let i = 0; i < 200; i++) { if (JSON.parse(${history}).some(l => l.startsWith('L120 '))) return 'after ' + i * 100 + ' ms'; await new Promise(r => setTimeout(r, 100)); } return 'never'; })()`;
(async () => {
const a = await run([
  { wait: 2500 },
  { label: 'clean', js: `(async () => { for (const t of [...tabs]) closeTab(t.id); await newTab(projects[0], 'shell', true); return tabs.map(t => t.id).join(',') })()` },
  { wait: 3000 },
  { label: 'typed', js: `window.deck.write(activeId, 'echo BEFORE-' + 'RESTART\\r'), 'ok'` },
  { wait: 2000 },
  { js: `(() => { const T = activeTab().term; window.__cols = T.cols; T.resize(50, T.rows); return 0; })()` },
  { wait: 1200 },
  { js: `window.deck.write(activeId, "1..120 | % { 'L' + $_ + ' ' + 'x' * 70 }\\r"), 0` },
  { label: 'printed', js: printed },   // however long a busy PC takes
  { wait: 500 },
  { js: `(() => { const T = activeTab().term; T.resize(window.__cols, T.rows); return 0; })()` },
  { wait: 1200 },
  { label: 'history', js: history },
  { label: 'idA', js: 'activeId' },
  { detach: true },
], 'a');
const hist = (list, label) => list.find(l => l.startsWith(label + ' '))?.slice(label.length + 1);
const show = list => list.map(l => l.length > 200 ? l.slice(0, 60) + '…' : l);
console.log('A:', show(a));
const idA = a.find(l => l.startsWith('idA'))?.split(' ').pop();
const aliveBetween = hostAlive();
console.log('host alive between Decks:', aliveBetween);

const b = await run([
  { wait: 5000 },
  { label: 'idsB', js: `tabs.map(t => t.id + ':' + t.kind).join(',')` },
  { label: 'replay', js: `(() => { const t = activeTab(); const b = t.term.buffer.active; let s = ''; for (let i = 0; i < b.length; i++) s += b.getLine(i)?.translateToString(true) + '\\n'; return /BEFORE-RESTART/.test(s) })()` },
  { label: 'history', js: history },
  { js: `repaint(activeTab()), 0` },
  { wait: 2000 },
  { label: 'repainted', js: history },
  { label: 'typed', js: `window.deck.write(activeId, 'echo AFTER-' + 'RESTART\\r'), 'ok'` },
  { wait: 2500 },
  { label: 'live', js: `(() => { const b = activeTab().term.buffer.active; let s = ''; for (let i = 0; i < b.length; i++) s += b.getLine(i)?.translateToString(true) + '\\n'; return /AFTER-RESTART/.test(s) })()` },
], 'b');
console.log('B:', show(b));
execSync('powershell -NoProfile -Command "Start-Sleep 4"');
const aliveAfter = hostAlive();
console.log('host alive after a normal quit:', aliveAfter);

const before = hist(a, 'history'), lines = JSON.parse(before || '[]').length;
const same = lines >= 240 && hist(b, 'history') === before, kept = hist(b, 'repainted') === before;
console.log(`scrollback (${lines} rows) the same after the restart: ${same}, after a repaint: ${kept}`);
if (!same || !kept) for (const l of ['history', 'repainted']) { const x = JSON.parse(hist(b, l) || '[]'), y = JSON.parse(before || '[]'), i = y.findIndex((v, k) => v !== x[k]); console.log(l, x.length, 'first difference', i, x.slice(i, i + 3), y.slice(i, i + 3)); }
const ok = same && kept && aliveBetween && b.some(l => l.startsWith('idsB') && l.includes(idA + ':shell')) && b.includes('replay true') && b.includes('live true') && !aliveAfter;
console.log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
})().catch(e => { console.error(e.message); process.exit(1); });
