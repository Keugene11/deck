// Jobs from Chalk: a coding job opens a Claude tab behind the one on screen, with the job already sent, and Deck
// can tell how it stands (jobs.js, chalkApi in main.js). First the logic, then a throwaway Deck with real Claude
// sessions (Haiku, tiny jobs), three at once, in a throwaway worktree of this folder's trusted neighbour (Claude Code asks
// about every folder it hasn't been trusted in). node scripts/test-jobs.js [logic]
const { spawn, spawnSync } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const { Jobs } = require('../jobs.js');
let bad = 0;
const ok = (n, v, w = '') => { console.log(v ? 'ok  ' : 'FAIL', n, v ? '' : JSON.stringify(w).slice(0, 700)); if (!v) bad++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-jobs-')), file = path.join(tmp, 'jobs.json');

const J = new Jobs(file), st = () => J.view('a').state;
J.add('a', { path: tmp, task: '/clear everything', notes: '' }); J.tab('a', 't1');
ok('a task never becomes a slash command', J.prompt('a') === 'Job: /clear everything');
ok('starts as starting', st() === 'starting');
J.event('t1', 'prompt', { session_id: 's-1' }); ok('sent: working, session known', st() === 'working' && J.view('a').session === 's-1');
J.event('t1', 'notify'); ok('a question mid-turn: needs him', st() === 'needs');
J.event('t1', 'tool'); ok('answered: working', st() === 'working');
J.event('t1', 'stop', { last_assistant_message: 'All good.' }); ok('done with its report', st() === 'done' && J.view('a').text === 'All good.');
J.event('t1', 'notify'); ok("the idle reminder afterwards isn't a question", st() === 'done');
ok('another Deck start still knows it', new Jobs(file).view('a').text === 'All good.');
J.event('t9', 'stop', { last_assistant_message: 'x' }); ok("other tabs don't touch it", J.view('a').text === 'All good.');
J.gone('t1'); J.add('b', { path: tmp, task: 'x' }); J.tab('b', 't1'); J.event('t1', 'prompt'); ok('a reused tab id belongs to the new job only', st() === 'closed' && J.view('b').state === 'working');
J.event('t1', 'fail', { error: 'rate_limit' }); ok('an API error is a failure', J.view('b').state === 'failed' && J.view('b').text === 'rate_limit');
J.keep(new Set()); ok('Deck came back without the tab: closed', J.view('b').state === 'closed');
if (process.argv[2] === 'logic') process.exit(bad ? 1 : 0);

const repo = path.join(os.homedir(), 'Projects', process.env.PV_PROJECT || 'random_project'), proj = path.join(tmp, 'job project'), fresh = path.join(tmp, 'new folder');
fs.mkdirSync(fresh); spawnSync('git', ['worktree', 'add', '-q', '--detach', proj, 'HEAD'], { cwd: repo });
const chalk = (label, call, body) => ({ call, tab: `(console.log('AT ${label}'), 'chalk')`, body });
const start = { js: `(async () => { while (!started) await new Promise(r => setTimeout(r, 100)); for (const t of [...tabs]) closeTab(t.id); await newTab(projects[0], 'shell'); window.__front = activeId; return activeId; })()`, label: 'front' };
const until = (label, match, ms) => ({ until: 'jobs?id=j1&id=zz', label, match: `"state":"(${match})"`, ms }), job1 = (task, more) => ({ job: 'j1', path: proj, task, ...more });
const state = label => ({ js: `JSON.stringify({ n: tabs.length, stayed: activeId === window.__front, cols: tabs.map(t => t.term.cols), dot: tabs.find(t => t.id !== window.__front)?.state })`, label });
const open = job1('Create a file named "made by job.txt" containing the word hello.\nThen reply with exactly: FINISHED-ONE "quoted" & 100%', { notes: 'The secret word for this job is PINEAPPLE.' });
const runs = {
  work: [start, chalk('badpath', 'open', { job: 'j1', path: path.join(tmp, 'nope'), task: 'x' }), chalk('open', 'open', open), chalk('again', 'open', open), state('tabs'),
    until('first', 'done|failed'), state('after'), chalk('say', 'say', { job: 'j1', text: 'What is the secret word for this job?\nReply with the word only.' }), until('second', 'done|failed')],
  stop: [start, chalk('open2', 'open', job1('Run this shell command in the foreground, nothing else: sleep 60')), until('busy', 'working'), { wait: 7000 }, until('busy2', '.*', 500),
    { js: `window.deck.write(tabs.find(t => t.id !== window.__front).id, String.fromCharCode(27)), 0` }, until('esc', 'idle', 16000),
    chalk('show', 'show', { job: 'j1' }), { js: `String(activeId !== window.__front)`, label: 'shown' }, { js: `closeTab(activeId), 0` }, until('gone', 'closed', 3000), chalk('saygone', 'say', { job: 'j1', text: 'hi' })],
  ask: [start, chalk('open3', 'open', { job: 'j1', path: fresh, task: 'Reply with HI' }), { wait: 9000 }, until('untrusted', '.*', 500)],
};
const got = {}, logs = [];
const run = (name, steps) => new Promise(res => {
  const f = path.join(tmp, name + '.json'), pipe = `jobs-${name}-${process.pid}`; fs.writeFileSync(f, JSON.stringify(steps));
  const p = spawn(require('electron'), ['.'], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ANTHROPIC_MODEL: 'haiku', DECK_PIPE: pipe, DECK_PROFILE: pipe, DECK_SHOT: path.join(tmp, name + '.png'), DECK_STEPS: f } });
  let out = ''; p.stdout.on('data', d => { out += d; }); const t = setTimeout(() => p.kill(), 100000);
  p.on('exit', () => {
    clearTimeout(t); logs.push(name + '\n' + out); let at = '';
    for (const l of out.split('\n')) { let m = l.match(/AT (\w+)/); if (m) { at = m[1]; continue; } if ((m = l.match(/^CALL .*? -> (.*)$/))) got[at] = m[1]; else if ((m = l.match(/^(?:STEP|UNTIL) (\w+) (.*)$/))) got[m[1]] = m[2]; }
    for (const x of [path.join(os.tmpdir(), 'deck-shot-' + pipe), path.join(os.tmpdir(), `deck-jobs-${pipe}.json`)]) try { fs.rmSync(x, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch {}
    res();
  });
});
const js = k => { try { return JSON.parse(got[k].replace(/^\d+ /, '')); } catch { return {}; } }, job = k => js(k).jobs?.j1 || {};
(async () => {
  await Promise.all(Object.entries(runs).map(([n, s], i) => new Promise(r => setTimeout(r, i * 700)).then(() => run(n, s))));
  ok('a folder that is not there is refused', /^400/.test(got.badpath), got.badpath);
  ok('asked twice, still one tab', js('tabs').n === 2 && /^200/.test(got.open) && /^200/.test(got.again), got);
  ok('your tab stays in front, and the new one has its size', js('tabs').stayed && js('tabs').cols?.[0] === js('tabs').cols?.[1], got.tabs);
  ok('it did the job', fs.existsSync(path.join(proj, 'made by job.txt')), got.first);
  ok('done, with the report as written', job('first').state === 'done' && /FINISHED-ONE "quoted" & 100%/.test(job('first').text), got.first);
  ok('an unknown job is null', js('first').jobs?.zz === null, got.first);
  ok('the tab shows the finished mark behind yours', js('after').dot === 'done' && js('after').stayed, got.after);
  ok('a follow-up lands in the same session, which knows the notes', job('second').state === 'done' && /PINEAPPLE/i.test(job('second').text), got.second);
  ok('working while it works', job('busy').state === 'working' && job('busy2').state === 'working', [got.busy, got.busy2]);
  ok('Esc in the tab: no longer working', job('esc').state === 'idle', got.esc);
  ok('show brings it to the front', /^200/.test(got.show) && got.shown === 'true', [got.show, got.shown]);
  ok('its tab closed: closed, and nothing can be said to it', job('gone').state === 'closed' && /^410/.test(got.saygone), [got.gone, got.saygone]);
  ok('a folder Claude asks about stays "starting"', job('untrusted').state === 'starting', got.untrusted);
  if (bad) console.log(logs.join('\n').slice(-7000));
  spawnSync('git', ['worktree', 'remove', '--force', proj], { cwd: repo }); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch {}
  process.exit(bad ? 1 : 0);
})();
