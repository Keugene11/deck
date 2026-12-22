// Every insert reaches the pty exactly once: dictation (Claude desktop puts each chunk on the clipboard, sends
// Ctrl+V, then puts the old clipboard back), Ctrl+V, right-click, multiline, IME text, and after switching tabs.
// Trusted key/mouse events go into a throwaway Deck; a raw stdin reader in each terminal records what arrived.
// Uses the real clipboard for a few seconds and puts it back.
// node scripts/test-paste.js [-v]   (-v: the full trace of every input path)
const path = require('path'), fs = require('fs'), os = require('os');
if (!process.versions.electron) {
  const { spawnSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-paste-'));
  fs.writeFileSync(path.join(dir, 'steps.json'), JSON.stringify([{ wait: 55000 }]));   // main.js idles; this file drives
  fs.writeFileSync(path.join(dir, 'sink.js'), `process.stdin.setRawMode(true); process.stdout.write('\\x1b[?2004hSINK');
process.stdin.on('data', d => d[0] === 4 ? process.exit() : require('fs').appendFileSync(process.argv[2], d));`);
  const r = spawnSync(require('electron'), [__filename, ...process.argv.slice(2)], { encoding: 'utf8', timeout: 60000,
    env: { ...process.env, DECK_SHOT: path.join(dir, 'x.png'), DECK_STEPS: path.join(dir, 'steps.json'), PASTE_DIR: dir } });
  const out = (r.stdout || '').split('\n').filter(l => /^(ok|FAIL|  |\d+ )/.test(l)).join('\n');
  console.log(out || r.stdout + r.stderr);
  process.exit(r.status ?? 1);
}

const { app, ipcMain, clipboard, nativeImage, ClipboardItem } = require('electron');
process.on('unhandledRejection', e => { console.log('FAIL', e?.stack || e); app.exit(1); });
const dir = process.env.PASTE_DIR, verbose = process.argv.includes('-v');
app.commandLine.appendSwitch('mute-audio');
// Off screen and never activated, so it can't take the focus from whatever you're typing in.
app.on('browser-window-created', (_e, w) => { w.setFocusable(false); w.setSkipTaskbar(true); w.setPosition(-5000, 0); });
require('../main.js');
const wait = ms => new Promise(r => setTimeout(r, ms));
const trace = [];
ipcMain.on('pty:write', (_e, id, data) => trace.push(`pty:write ${id} ${JSON.stringify(data)}`));

app.whenReady().then(async () => {
  let failed = 0, ours = null;
  // Everything on the clipboard now, to put back at the end. Something this can't copy (files): don't run.
  const saved = [];
  for (const it of await clipboard.read()) {
    const d = {};
    for (const t of it.types) if (/^(text\/(plain|html|rtf)|image\/png)$/.test(t)) d[t] = await it.getType(t);
    if (Object.keys(d).length) saved.push(new ClipboardItem(d));
    else if (it.types.length) { console.log('FAIL the clipboard holds something this test cannot put back:', it.types.join(', ')); return app.exit(1); }
  }
  const put = async t => { ours = t; await clipboard.writeText(t); };
  const restore = async () => {
    if (ours === null || await clipboard.readText() !== ours) return;   // you copied something meanwhile: keep it
    if (saved.length) await clipboard.write(saved); else clipboard.clear();
  };
  try {
    await wait(2500);
    const { BrowserWindow } = require('electron');
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    const js = c => wc.executeJavaScript(c);
    wc.debugger.attach();
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    wc.on('console-message', e => { if (e.message.startsWith('T ')) trace.push(e.message.slice(2)); });
    const log = n => path.join(dir, `sink${n}.bin`);
    const open = n => js(`(async () => {
      const t = await newTab({ name: 'paste-test', path: ${JSON.stringify(dir)} }, 'server', true, { label: 's${n}', cwd: ${JSON.stringify(dir)}, cmd: ${JSON.stringify(`node sink.js sink${n}.bin`)} });
      const T = (...a) => console.log('T ' + a.join(' ')), q = JSON.stringify;
      for (const k of ['keydown', 'keypress', 'paste', 'beforeinput', 'input', 'compositionstart', 'compositionend', 'contextmenu'])
        t.el.addEventListener(k, e => T('DOM', k, e.key || e.inputType || '', q(e.data ?? e.clipboardData?.getData('text/plain') ?? ''), 'trusted=' + e.isTrusted), true);
      const p = t.term.paste.bind(t.term);
      t.term.paste = s => { T('term.paste (Deck code)', q(s)); p(s); };
      t.term.onData(d => T('onData', q(d)));
      return t.id; })()`);
    const ids = [await open(1), await open(2)];
    const ready = id => js(`(() => { const b = tabs.find(t => t.id === '${id}').term.buffer.active; for (let i = 0; i < b.length; i++) if (/SINK/.test(b.getLine(i)?.translateToString())) return true; return false })()`);
    for (let i = 0; !(await ready(ids[0]) && await ready(ids[1])); i++) { if (i > 60) throw new Error('the terminals did not start: ' + await js(`JSON.stringify(tabs.map(t => [t.id, t.exited, (b => Array.from({ length: b.length }, (_, i) => b.getLine(i).translateToString(true)).join('|').slice(0, 400))(t.term.buffer.active)]))`)); await wait(250); }
    const key = async (k, mods = []) => {
      wc.sendInputEvent({ type: 'keyDown', keyCode: k, modifiers: mods });
      if (!mods.includes('control') && k.length === 1) wc.sendInputEvent({ type: 'char', keyCode: k, modifiers: mods });
      wc.sendInputEvent({ type: 'keyUp', keyCode: k, modifiers: mods });
    };
    const show = async i => { await js(`activate('${ids[i]}')`); await wait(300); };
    const rightClick = async () => {
      const r = await js(`(() => { const r = activeTab().el.querySelector('.xterm-screen').getBoundingClientRect(); return { x: Math.round(r.x + 60), y: Math.round(r.y + 60) } })()`);
      for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, button: 'right', clickCount: 1, ...r });
    };
    // One dictated chunk, the way Claude desktop delivers it.
    const dictate = async t => { await put(t); await key('V', ['control']); await wait(100); await put('clipboard before dictation'); await wait(200); };
    const P = s => `\x1b[200~${s}\x1b[201~`;
    const read = n => { try { return fs.readFileSync(log(n), 'utf8'); } catch { return ''; } };
    const check = async (name, tab, act, want) => {
      await show(tab);
      const before = [read(1).length, read(2).length];
      trace.length = 0;
      await act();
      await wait(500);
      const got = read(tab + 1).slice(before[tab]), other = read(2 - tab).slice(before[1 - tab]);
      const ok = got === want && !other;
      if (!ok) failed++;
      console.log(ok ? 'ok  ' : 'FAIL', name);
      if (!ok) console.log('   want', JSON.stringify(want), '\n   got ', JSON.stringify(got), other ? '\n   other tab got ' + JSON.stringify(other) : '');
      if (verbose) for (const l of trace) console.log('     ', l);
    };
    const ctrlV = t => async () => { await put(t); await key('V', ['control']); };

    await check('typing', 0, async () => { for (const c of 'abc') await key(c); }, 'abc');
    await check('dictation: one chunk', 0, () => dictate('hello there'), P('hello there'));
    await check('dictation: three chunks in a row', 0, async () => { for (const c of ['one ', 'two ', 'three']) await dictate(c); }, P('one ') + P('two ') + P('three'));
    await check('Ctrl+V', 0, ctrlV('pasted'), P('pasted'));
    await check('Ctrl+V of the same text twice on purpose stays twice', 0, async () => { await ctrlV('again')(); await wait(150); await key('V', ['control']); }, P('again') + P('again'));
    await check('Ctrl+V multiline', 0, ctrlV('line 1\r\nline 2\nline 3'), P('line 1\rline 2\rline 3'));
    await check('Ctrl+V with Caps Lock on', 0, async () => { await put('caps'); await key('V', ['control', 'capslock']); }, P('caps'));
    await check('Ctrl+Shift+V', 0, async () => { await put('shifted'); await key('V', ['control', 'shift']); }, P('shifted'));
    await check('Shift+Insert', 0, async () => { await put('inserted'); await key('Insert', ['shift']); }, P('inserted'));
    await check('right-click paste', 0, async () => { await put('right'); await rightClick(); }, P('right'));
    await check('right-click paste multiline', 0, async () => { await put('r1\r\nr2'); await rightClick(); }, P('r1\rr2'));
    await check('text inserted without the clipboard (IME, touch keyboard)', 0, () => wc.insertText('spoken'), 'spoken');
    await check('IME composition', 0, async () => {
      await wc.debugger.sendCommand('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 }); await wait(50);
      await wc.debugger.sendCommand('Input.insertText', { text: '你' });
    }, '你');
    await check('Ctrl+V of an image signals one empty paste', 0, async () => {
      const png = nativeImage.createFromBitmap(Buffer.alloc(16, 255), { width: 2, height: 2 }).toPNG();
      ours = ''; await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
      await key('V', ['control']);
    }, P(''));
    await check('second tab: Ctrl+V', 1, ctrlV('tab two'), P('tab two'));
    for (let i = 0; i < 6; i++) await show(i % 2);
    await check('back on the first tab after switching: dictation', 0, () => dictate('back again'), P('back again'));
    await check('back on the first tab: Ctrl+V', 0, ctrlV('back paste'), P('back paste'));
    await check('second tab again: right-click', 1, async () => { await put('two right'); await rightClick(); }, P('two right'));
    // A real restart: the reader quits (Ctrl+D), its shell exits, Enter starts the tab again.
    const until = async (what, fn) => { for (let i = 0; i < 80; i++) { if (await fn()) return; await wait(200); } throw new Error('timed out waiting for ' + what); };
    await show(0);
    await key('D', ['control']);
    await until('the shell prompt', () => js(`/PS .*>\\s*$/.test((b => b.getLine(b.baseY + b.cursorY)?.translateToString(true))(activeTab().term.buffer.active) || '')`));
    await js(`window.deck.write(activeId, 'exit' + String.fromCharCode(13))`);
    await until('the tab to exit', () => js('activeTab().exited'));
    await key('Return');
    await until('the tab to restart', () => ready(ids[0]));
    await check('a restarted tab: Ctrl+V', 0, ctrlV('after restart'), P('after restart'));
  } catch (e) { failed++; console.log('FAIL', e.stack); }
  await restore();
  console.log(`${failed} failed`);
  app.exit(failed ? 1 : 0);
});
