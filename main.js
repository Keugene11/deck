// Deck: a project list and terminal tabs, each tab running Claude Code.
const { app, BrowserWindow, ipcMain, clipboard, shell, dialog, webContents, Menu } = require('electron');
// No app menu: Electron's default one reloaded the whole window on Ctrl+Shift+R and closed it on Ctrl+Shift+W.
Menu.setApplicationMenu(null);
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile, spawn } = require('child_process');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const { notTyped } = require('./ui/nottyped.js');
const { Jobs } = require('./jobs.js');

const PROJECTS = path.join(os.homedir(), 'projects');
const CLAUDE = [path.join(os.homedir(), '.local', 'bin', 'claude.exe')].find(fs.existsSync) || 'claude';
const SHELL = 'powershell.exe';
// Several Claude tabs usually share one project folder, so each is told how to commit, push and deploy without
// taking the others' half-finished edits with it (see parallel.md).
const PARALLEL_RULES = path.join(__dirname, 'parallel.md');
// ...and that a live preview sits next to its terminal, with $DECK_PREVIEW to drive it (see preview.md).
const PREVIEW_RULES = path.join(__dirname, 'preview.md');

const secondInstance = !process.env.DECK_SHOT && !app.requestSingleInstanceLock();
if (secondInstance) app.quit();

let win;
const terms = new Set(); // ids of terminals this Deck knows the host is running

// ---------- terminal host ----------
// Terminals run in ptyhost.js, a background process that outlives Deck, so an update restart (or a crash)
// never kills a Claude session: the next Deck reconnects and replays each terminal's output.
// Screenshot/test runs (DECK_SHOT) get a private host that dies with them, never the real one.
const HOST_STATE = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Deck', `ptyhost-${process.env.DECK_PIPE || (process.env.DECK_SHOT ? `shot-${process.pid}` : 'main')}.json`);
let host = null, hostQueue = [], hostRid = 0, keepSessions = false;
const hostWaiters = new Map();
const hostSend = m => { if (host && !host.destroyed) host.write(JSON.stringify(m) + '\n'); else hostQueue.push(m); };

// The host runs from its own copy under %LOCALAPPDATA%\Deck\ptyhost\<version>, never from Deck's install
// folder: a running host would lock the files an update has to replace.
function hostScript() {
  const src = path.join(__dirname, 'ptyhost.js');
  const ptyPkg = path.join(__dirname, 'node_modules', '@lydell');
  const ver = fs.readFileSync(path.join(ptyPkg, 'node-pty', 'package.json'), 'utf8').match(/"version":\s*"([^"]+)"/)?.[1] || '0';
  const hash = crypto.createHash('sha1').update(fs.readFileSync(src)).update(ver).digest('hex').slice(0, 10);
  const dir = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Deck', 'ptyhost', hash);
  if (!fs.existsSync(path.join(dir, 'ready'))) {
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(src, path.join(dir, 'ptyhost.js'));
    fs.cpSync(ptyPkg, path.join(dir, 'node_modules', '@lydell'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ready'), ver);
  }
  // Older host versions: removed once no host runs from them. Windows won't open a loaded .node file for writing, so
  // that is checked first: deleting straight away took every file but the locked ones, and left a gutted folder no
  // host could start from again. Test runs clean nothing: the real Deck may be running from another version.
  if (!process.env.DECK_SHOT) for (const old of fs.readdirSync(path.dirname(dir))) if (old !== hash) removeHost(path.join(path.dirname(dir), old));
  return path.join(dir, 'ptyhost.js');
}

function removeHost(dir) {
  try {
    for (const f of fs.readdirSync(dir, { recursive: true })) if (f.endsWith('.node')) fs.closeSync(fs.openSync(path.join(dir, f), 'r+'));
    fs.rmSync(dir, { recursive: true });
  } catch {}
}

function launchHost() {
  const script = hostScript();
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^ELECTRON_/i.test(k)) delete env[k];
  // Plain Node if it's installed; otherwise Deck's own runtime in Node mode.
  const node = (env.PATH || env.Path || '').split(';').map(d => path.join(d, 'node.exe')).find(f => { try { return fs.statSync(f).isFile(); } catch { return false; } });
  if (!node) env.ELECTRON_RUN_AS_NODE = '1';
  // Started by PowerShell's Start-Process (ShellExecute), so it inherits none of Deck's handles and isn't
  // Deck's child: it must outlive Deck.
  const q = v => `'${String(v).replace(/'/g, "''")}'`;
  const cmd = `Start-Process -WindowStyle Hidden -WorkingDirectory ${q(path.dirname(script))} -FilePath ${q(node || process.execPath)} -ArgumentList ${q(`"${script}" "${HOST_STATE}"`)}`;
  spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { stdio: 'ignore', windowsHide: true, env }).unref();
}

function connectHost() {
  return new Promise((resolve, reject) => {
    let launched = false, tries = 0;
    const attempt = () => {
      let st = null;
      try { st = JSON.parse(fs.readFileSync(HOST_STATE, 'utf8')); } catch {}
      if (!st) return retry();
      const sock = net.connect(st.port, '127.0.0.1');
      sock.once('connect', () => {
        sock.write(JSON.stringify({ t: 'hello', token: st.token }) + '\n');
        host = sock;
        sock.setEncoding('utf8');
        let pending = '';
        sock.on('data', chunk => {
          pending += chunk;
          let i;
          while ((i = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, i);
            pending = pending.slice(i + 1);
            let m; try { m = JSON.parse(line); } catch { continue; }
            if (m.t === 'data') win?.webContents.send('pty:data', m.id, m.data);
            else if (m.t === 'exit') { terms.delete(m.id); jobs.gone(m.id); win?.webContents.send('pty:exit', m.id, m.code); }
            else if (m.t === 'list') { hostWaiters.get(m.rid)?.(m.items); hostWaiters.delete(m.rid); }
          }
        });
        sock.on('close', () => {
          if (host !== sock) return;
          host = null;
          // The host itself died: its terminals went with it.
          for (const id of terms) win?.webContents.send('pty:exit', id, -1);
          terms.clear();
          if (!quitting) hostReady = connectHost().catch(() => {});
        });
        sock.on('error', () => {});
        for (const m of hostQueue.splice(0)) hostSend(m);
        resolve();
      });
      sock.once('error', () => { sock.destroy(); retry(); });
    };
    const retry = () => {
      if (!launched) { launched = true; try { fs.rmSync(HOST_STATE, { force: true }); fs.mkdirSync(path.dirname(HOST_STATE), { recursive: true }); launchHost(); } catch (err) { return reject(err); } }
      if (++tries > 80) return reject(new Error('Terminal host did not start'));
      setTimeout(attempt, 150);
    };
    attempt();
  });
}
let quitting = false;
let hostReady = secondInstance ? Promise.resolve() : connectHost().catch(err => console.error('ptyhost:', err));
// Tell the host to keep the terminals for the next Deck, and wait until it has heard. Without this, Deck
// going away (closed, or crashed) ends its sessions, as it always did.
const detachHost = () => new Promise(res => { if (!host || host.destroyed) return res(); host.write(JSON.stringify({ t: 'detach' }) + '\n', () => res()); setTimeout(res, 1000); });
const hostList = async () => {
  await hostReady;
  const rid = ++hostRid;
  return new Promise(res => { hostWaiters.set(rid, res); hostSend({ t: 'list', rid }); setTimeout(() => { if (hostWaiters.delete(rid)) res([]); }, 3000); });
};

// Test runs (DECK_SHOT) happen while the person is using the PC: their window is drawn far off-screen, never takes
// focus and has no taskbar button. It still counts as shown, so pages lay out, paint and can be captured.
const TEST_WINDOW = process.env.DECK_SHOT ? { x: -20000, y: -20000, show: false, skipTaskbar: true } : {};
if (process.env.DECK_SHOT) app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    ...TEST_WINDOW,
    backgroundColor: '#1e1e1e',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    title: 'Deck',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#1f1f1f', symbolColor: '#cccccc', height: 35 },
    webPreferences: { preload: path.join(__dirname, 'preload.js'), webviewTag: true, backgroundThrottling: !process.env.DECK_SHOT },
  });
  if (process.env.DECK_SHOT) win.showInactive();
  // The preview pane is a <webview>: a plain web page, never Node or Deck's preload.
  win.webContents.on('will-attach-webview', (_e, prefs, params) => {
    delete prefs.preload;
    prefs.nodeIntegration = false;
    prefs.contextIsolation = true;
    if (!/^(https?|file):/i.test(params.src || 'about:blank') && params.src !== 'about:blank') params.src = 'about:blank';
  });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  if (process.env.DECK_SHOT) win.webContents.on('console-message', e => console.log('RENDERER', e.message));
  win.on('closed', () => {
    // Closing Deck drops the pipe, and the host ends the sessions (unless an update restart detached first).
    win = null;
  });
}

// DECK_SHOT=out.png: open a project (DECK_PROJECT, default the first) in a throwaway
// profile, optionally type DECK_TYPE into it, screenshot, quit.
if (process.env.DECK_SHOT) {
  app.setPath('userData', path.join(os.tmpdir(), 'deck-shot' + (process.env.DECK_PROFILE ? '-' + process.env.DECK_PROFILE : '')));
  const wait = ms => new Promise(r => setTimeout(r, ms));
  app.whenReady().then(async () => {
    await wait(1500);
    // DECK_STEPS=steps.json: a scripted run instead of opening a project. Each step is { js } (run in the
    // renderer, result logged), { call, tab, body? } (hit this Deck's hook endpoint as the terminal tab whose id the
    // JS expression `tab` gives, like Claude's curl would) { wait } ms or { shot: file.png }. Used by scripts/test-preview.js.
    if (process.env.DECK_STEPS) {
      const port = await hookPort;
      const get = url => new Promise(res => http.get(url, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => res(`${r.statusCode} ${b.trim()}`)); }).on('error', e => res(String(e))));
      // { call, body }: POST the body instead, like a hook that pipes Claude's JSON with curl --data-binary @-.
      const post = (url, body) => new Promise(res => { const q = http.request(url, { method: 'POST' }, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => res(`${r.statusCode} ${b.trim()}`.trim())); }); q.on('error', e => res(String(e))); q.end(JSON.stringify(body)); });
      for (const st of JSON.parse(fs.readFileSync(process.env.DECK_STEPS, 'utf8'))) {
        if (st.wait) await wait(st.wait);
        // { until, match, ms }: ask this endpoint (as Chalk) until the answer matches, instead of a fixed wait.
        if (st.until) { let a = ''; for (const t = Date.now(); Date.now() - t < (st.ms || 40000); await wait(400)) { a = await get(`http://127.0.0.1:${port}/${HOOK_TOKEN}/chalk/${st.until}`); if (new RegExp(st.match).test(a)) break; } console.log('UNTIL', st.label, a); }
        if (st.detach) { keepSessions = true; await detachHost(); }
        if (st.write) fs.appendFileSync(st.write, st.text.replaceAll('__NOW__', new Date().toISOString()));
        if (st.shot) for (let i = 0; i < 5; i++) { try { fs.writeFileSync(st.shot, (await win.webContents.capturePage()).toPNG()); break; } catch { await wait(800); } }
        if (st.js) console.log('STEP', st.label || '', await win.webContents.executeJavaScript(st.js));
        if (st.call) { const tid = await win.webContents.executeJavaScript(st.tab || 'activeId'); console.log('CALL', st.call, '->', await (st.body ? post : get)(`http://127.0.0.1:${port}/${HOOK_TOKEN}/${tid}/${st.call}`, st.body)); }
      }
      return app.quit();
    }
    const name = JSON.stringify(process.env.DECK_PROJECT || '');
    await win.webContents.executeJavaScript(`(projects.find(p => p.name === ${name}) ? openProject(projects.find(p => p.name === ${name})) : document.querySelector('#projects li').click())`);
    await wait(Number(process.env.DECK_PRE || 9000));
    await win.webContents.executeJavaScript(`window.__ev = []; window.deck.onClaudeEvent((id, e) => window.__ev.push(e + '@' + Math.round(performance.now()))); 0`);
    // DECK_CURL=preview?url=…: call this Deck's own preview endpoint as the first tab, like Claude would with curl.
    // DECK_SETUP: JS to run first (e.g. open a background tab); DECK_CURLTAB: JS giving the calling tab's id.
    if (process.env.DECK_SETUP) { await win.webContents.executeJavaScript(process.env.DECK_SETUP); await wait(2000); }
    if (process.env.DECK_CURL) {
      const port = await hookPort;
      const tid = await win.webContents.executeJavaScript(process.env.DECK_CURLTAB || 'activeId');
      const body = await new Promise(res => http.get(`http://127.0.0.1:${port}/${HOOK_TOKEN}/${tid}/${process.env.DECK_CURL}`, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => res(`${r.statusCode} ${b}`)); }).on('error', e => res(String(e))));
      console.log('DECK_CURL', body);
      await wait(Number(process.env.DECK_CURLWAIT || 6000));
      if (process.env.DECK_CURL2) {
        const b2 = await new Promise(res => http.get(`http://127.0.0.1:${port}/${HOOK_TOKEN}/${tid}/${process.env.DECK_CURL2}`, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => res(`${r.statusCode} ${b}`)); }).on('error', e => res(String(e))));
        console.log('DECK_CURL2', b2);
      }
    }
    if (process.env.DECK_TYPE) {
      await win.webContents.executeJavaScript(`window.deck.write(activeId, ${JSON.stringify(process.env.DECK_TYPE)})`);
      await wait(400);
      await win.webContents.executeJavaScript(`window.deck.write(activeId, String.fromCharCode(13))`);
      await wait(Number(process.env.DECK_WAIT || 15000));
      console.log('DECK_EVENTS', await win.webContents.executeJavaScript(`JSON.stringify({ events: window.__ev, tab: document.querySelector('.tab').className, pin: activeTab()?.pin?.textContent })`));
    }
    if (process.env.DECK_JS) {
      console.log('DECK_JS', await win.webContents.executeJavaScript(process.env.DECK_JS));
      await wait(Number(process.env.DECK_JSWAIT || 1500));
    }
    for (let i = 0; i < 4; i++) {
      try { fs.writeFileSync(process.env.DECK_SHOT, (await win.webContents.capturePage()).toPNG()); console.log('DECK_SHOT ok'); break; }
      catch (err) { console.log('DECK_SHOT capture failed', i, String(err)); await wait(1000); }
    }
    app.quit();
  });
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());

ipcMain.handle('projects:list', () => {
  fs.mkdirSync(PROJECTS, { recursive: true });
  return fs.readdirSync(PROJECTS, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith('.'))
    .map(d => {
      const full = path.join(PROJECTS, d.name);
      let mtime = 0;
      try { mtime = fs.statSync(full).mtimeMs; } catch {}
      return { name: d.name, path: full, mtime };
    });
});

ipcMain.handle('projects:create', async (_e, name) => {
  name = String(name || '').trim().replace(/[<>:"/\\|?*]/g, '-');
  if (!name) throw new Error('Name is empty');
  const full = path.join(PROJECTS, name);
  if (fs.existsSync(full)) return { name, path: full };
  fs.mkdirSync(full, { recursive: true });
  await new Promise(res => execFile('git', ['init', '-q'], { cwd: full, windowsHide: true }, () => res()));
  return { name, path: full };
});

// The Windows folder picker (it has its own "New folder" button).
ipcMain.handle('projects:pick', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Open Folder',
    defaultPath: PROJECTS,
    properties: ['openDirectory', 'createDirectory'],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  const full = r.filePaths[0];
  return { name: path.basename(full) || full, path: full, mtime: Date.now() };
});

// ---------- files (the viewer/editor tabs, quick open, file tree) ----------

// Folders nobody wants to browse or search: dependencies, build output, VCS internals.
const SKIP_DIRS = new Set(['node_modules', '.git', '.next', '.turbo', '.vercel', 'dist', 'build', '__pycache__', '.cache', 'coverage', '.venv', 'venv', 'target']);
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.bmp': 'image/bmp' };
const MAX_TEXT = 3 * 1024 * 1024;

// Every file under a project (relative, forward slashes) for quick open.
ipcMain.handle('files:list', async (_e, root) => {
  const out = [];
  const walk = async (dir, depth) => {
    if (out.length >= 30000 || depth > 10) return;
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const d of entries) {
      if (d.isDirectory()) {
        if (!SKIP_DIRS.has(d.name)) await walk(path.join(dir, d.name), depth + 1);
      } else if (d.isFile()) out.push(path.relative(root, path.join(dir, d.name)).split(path.sep).join('/'));
    }
  };
  await walk(root, 0);
  return out;
});

// One folder's children for the tree: folders first, then files, each A to Z.
ipcMain.handle('files:dir', async (_e, dir) => {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    return entries
      .filter(d => (d.isDirectory() && !SKIP_DIRS.has(d.name)) || d.isFile())
      .map(d => ({ name: d.name, path: path.join(dir, d.name), dir: d.isDirectory() }))
      .sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
  } catch { return []; }
});

// A path as typed in terminal output (relative to the tab's folder, or absolute) -> the real file, or null.
ipcMain.handle('files:resolve', (_e, cwd, candidate) => {
  try {
    const full = path.resolve(cwd, String(candidate).replace(/^file:[/][/][/]?/, ''));
    return fs.statSync(full).isFile() ? full : null;
  } catch { return null; }
});

ipcMain.handle('files:read', async (_e, file) => {
  try {
    const st = await fs.promises.stat(file);
    const ext = path.extname(file).toLowerCase();
    if (IMAGE_TYPES[ext] && st.size < 20 * 1024 * 1024) {
      const buf = await fs.promises.readFile(file);
      return { mtime: st.mtimeMs, size: st.size, image: `data:${IMAGE_TYPES[ext]};base64,${buf.toString('base64')}` };
    }
    if (st.size > MAX_TEXT) return { mtime: st.mtimeMs, size: st.size, tooBig: true };
    const buf = await fs.promises.readFile(file);
    if (buf.subarray(0, 8000).includes(0)) return { mtime: st.mtimeMs, size: st.size, binary: true };
    return { mtime: st.mtimeMs, size: st.size, text: buf.toString('utf8') };
  } catch (err) { return { error: String(err.message || err) }; }
});

ipcMain.handle('files:stat', async (_e, file) => {
  try { return (await fs.promises.stat(file)).mtimeMs; } catch { return null; }
});

ipcMain.handle('files:write', async (_e, file, text) => {
  try {
    await fs.promises.writeFile(file, text, 'utf8');
    return { mtime: (await fs.promises.stat(file)).mtimeMs };
  } catch (err) { return { error: String(err.message || err) }; }
});

ipcMain.handle('projects:reveal', (_e, dir) => shell.openPath(dir));

// Deck may itself be launched from inside a Claude session; a tab must not inherit
// that session's markers or NO_COLOR, or Claude starts as a colorless child.
function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(CLAUDE|NO_COLOR$|FORCE_COLOR$|ELECTRON_)/i.test(k)) delete env[k];
  }
  return { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor', DISABLE_TELEMETRY: '1' };
}

// Each Claude tab gets hooks (through --settings) that tell Deck when a prompt is
// sent and when Claude stops or wants attention, so the tab can show working/done.
// Token and port persist across Deck restarts: sessions that survived one still call the same address.
const HOOK_FILE = path.join(app.getPath('userData'), 'hook.json');
const hookSaved = (() => { if (process.env.DECK_SHOT) return {}; try { return JSON.parse(fs.readFileSync(HOOK_FILE, 'utf8')); } catch { return {}; } })();
const HOOK_TOKEN = hookSaved.token || crypto.randomBytes(12).toString('hex');
const HOOK_DIR = path.join(os.tmpdir(), 'deck-hooks');
const CURL = 'C:/Windows/System32/curl.exe';
const readBody = req => new Promise(res => {
  let b = '';
  req.setEncoding('utf8');
  req.on('data', c => { if (b.length < 400000) b += c; });
  req.on('end', () => res(b)); req.on('error', () => res(b));
});

// ---------- jobs from Chalk ----------
// Chalk (the desktop assistant) hands coding jobs to Deck: each opens a Claude tab in the background with the job
// already sent, and Chalk asks how it's going. Same server and token as the hooks (hook.json), with `chalk` as the tab:
//   POST open {job, path, task, notes?, resume?} | GET jobs?id=a&id=b | POST say {job, text} | POST stop {job} | POST show {job}
const jobs = new Jobs(path.join(process.env.DECK_SHOT ? os.tmpdir() : app.getPath('userData'), process.env.DECK_SHOT ? `deck-jobs-${process.env.DECK_PIPE || process.pid}.json` : 'jobs.json'));
const inPage = (fn, ...a) => win.webContents.executeJavaScript(`${fn}(${a.map(x => JSON.stringify(x)).join(', ')})`);
async function chalkApi(event, u, req, res) {
  const out = (code, o) => { if (!res.headersSent) res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(o)); };
  try {
    if (event === 'jobs') return out(200, { ok: true, jobs: Object.fromEntries(u.searchParams.getAll('id').map(i => [i, jobs.view(i)])) });
    if (req.method !== 'POST') return out(405, { error: 'POST only' });
    let b = {}; try { b = JSON.parse(await readBody(req)); } catch {}
    if (!/^[\w-]{1,64}$/.test(String(b.job))) return out(400, { error: 'job is missing' });
    const j = jobs.get(b.job);
    if (event === 'open') {
      if (j && j.state !== 'closed') return out(200, jobs.view(b.job));   // asked twice: never two tabs for one job
      const dir = path.resolve(String(b.path || ''));
      if (!b.task || !b.path || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return out(400, { error: 'path or task is missing' });
      jobs.add(b.job, { path: dir, task: String(b.task), notes: String(b.notes || ''), resume: /^[\w-]{8,64}$/.test(b.resume || '') ? b.resume : '' });
      try { jobs.tab(b.job, await inPage('openJob', b.job, dir)); } catch (err) { jobs.drop(b.job); throw err; }
      return out(200, jobs.view(b.job));
    }
    if (!j || j.state === 'closed') return out(410, { error: 'Its tab is closed.' });
    if (event === 'show') {
      if (win.isMinimized()) win.restore();
      win.show(); win.focus();
      await inPage('activate', j.tab);
      return out(200, { ok: true });
    }
    if (event === 'say') {
      if (j.state === 'starting' || j.state === 'needs') return out(409, { error: j.state === 'needs' ? 'It is waiting for your answer in its Deck tab.' : 'It is still starting.' });
      // Pasted, then Enter on its own: as one write, Claude Code takes the Enter for part of the paste.
      hostSend({ t: 'write', id: j.tab, data: `\x1b[200~${String(b.text || '').replace(/\x1b/g, '')}\x1b[201~` });
      await new Promise(r => setTimeout(r, 400));
      hostSend({ t: 'write', id: j.tab, data: '\r' });
      jobs.set(b.job, 'working');
      return out(200, jobs.view(b.job));
    }
    if (event === 'stop') {
      if (['working', 'needs'].includes(j.state)) hostSend({ t: 'write', id: j.tab, data: '\x1b' });
      jobs.set(b.job, 'idle');
      return out(200, jobs.view(b.job));
    }
    out(404, { error: 'unknown' });
  } catch (err) { out(500, { error: String(err.message || err) }); }
}
ipcMain.on('tab:title', (_e, id, raw) => jobs.title(id, raw));

const hookHandler = async (req, res) => {
  const u = new URL(req.url || '/', 'http://x');
  const [, token, id, event] = u.pathname.split('/');
  if (token !== HOOK_TOKEN || !win) return res.writeHead(204).end();
  if (id === 'chalk') return chalkApi(event, u, req, res);
  if (event === 'notify') {
    win.webContents.send('claude:event', id, event);
    jobs.event(id, event);
    return res.writeHead(204).end();
  }
  // Stop posts Claude's last message, for jobs another app started (see jobs.js). `fail`: the turn died on an API error.
  if (event === 'stop' || event === 'fail') {
    win.webContents.send('claude:event', id, 'stop');
    let p = {};
    try { p = JSON.parse(await readBody(req)); } catch {}
    jobs.event(id, event, p);
    return res.writeHead(204).end();
  }
  // UserPromptSubmit posts the prompt itself, so the tab can keep your last message pinned above the
  // transcript. (Sessions started by an older Deck call it without a body: they still show as working.)
  if (event === 'prompt') {
    win.webContents.send('claude:event', id, event);
    let body = '';
    req.on('data', c => { if (body.length < 200000) body += c; });
    req.on('end', () => {
      let p = null;
      try { const b = JSON.parse(body); p = b.prompt; jobs.event(id, event, b); } catch {}
      if (typeof p === 'string' && notTyped(p)) return;
      if (typeof p === 'string' && p.trim()) return win.webContents.send('claude:prompt', id, p);
      promptFromTranscript(id, Date.now()).then(t => { if (t && win) win.webContents.send('claude:prompt', id, t); });
    });
    return res.writeHead(204).end();
  }
  // After every tool call Claude Code posts the call (PostToolUse); the absolute paths in it tell which
  // project folder the session is really working in, which can drift from the one its tab was opened on.
  if (event === 'tool') {
    jobs.event(id, event);
    let body = '';
    req.on('data', c => { if (body.length < 200000) body += c; });
    req.on('end', () => {
      try { const paths = toolPaths(JSON.parse(body).tool_input); if (paths.length) win.webContents.send('claude:workdir', id, paths); } catch {}
    });
    return res.writeHead(204).end();
  }
  const text = (code, body) => res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' }).end(body + '\n');
  try {
    if (event === 'preview') {
      const url = u.searchParams.get('url') || '';
      const newtab = /^(1|true|yes)$/i.test(u.searchParams.get('newtab') || '');
      // A local page with nothing behind it would only add a dead "Nothing is running" tab to the pane.
      if (isLocal(url) && !(await localUp(url))) return text(409, `Nothing is running at ${url}, so it was not opened. Start the server first (or check the port), then call /preview again.`);
      win.webContents.send('preview:open', id, url, { newtab });
      return text(200, !url ? 'Preview shown.' : `Opened in the preview: ${url}`);
    }
    // A row picker under the page: the screens/states/designs of the thing being built, one click apart.
    // s=Label|url[|phone|pc], repeated, in order. clear=1 removes it. The first screen opens now.
    if (event === 'screens') {
      const clear = /^(1|true|yes)$/i.test(u.searchParams.get('clear') || '');
      const list = u.searchParams.getAll('s').map(x => {
        const parts = x.split('|'), mode = /^(phone|pc)$/i.test(parts[parts.length - 1]) && parts.length > 2 ? parts.pop().toLowerCase() : '';
        return { label: parts[0].trim(), url: parts.slice(1).join('|').trim(), mode };
      }).filter(s => s.label && s.url);
      if (!clear && !list.length) return text(400, 'Give the screens as s=Label|url (repeat s=… in order; add |phone or |pc to pin a viewport), or clear=1.');
      const dead = [];
      for (const s of list) if (isLocal(s.url) && !(await localUp(s.url))) dead.push(s.url);
      if (dead.length) return text(409, `Nothing is running at ${dead[0]}. Start the server first, then call /screens again.`);
      win.webContents.send('preview:screens', id, clear ? [] : list);
      return text(200, clear ? 'Screen picker removed.' : `Screen picker set with ${list.length} screens: ${list.map(s => s.label).join(' · ')}. The first is open now; the person switches with the row under the page or Alt+1..9.`);
    }
    if (event === 'tabs' || event === 'close') {
      const q = Object.fromEntries(u.searchParams);
      const r = await win.webContents.executeJavaScript(`window.pvApi(${JSON.stringify(id)}, ${JSON.stringify(event)}, ${JSON.stringify(q)})`);
      return r?.error ? text(400, r.error) : text(200, r?.text ?? '');
    }
    const project = tabProject.get(id);
    if (event === 'shot' || event === 'console') {
      // A session that isn't on screen checks the page it loaded itself, not whatever tab you have in front.
      const own = String(id) !== activeTabId ? ownedWc.get(String(id)) : null;
      if (own?.isDestroyed()) return text(404, 'Your preview tab was closed to keep the pane tidy. Open your page again with /preview?url=…');
      const mine = own || null;
      const wc = mine || (project && previewWc.get(project.toLowerCase()));
      if (!wc || wc.isDestroyed()) return text(404, 'No page is open in the front preview tab for this project. Open one with /preview?url=…');
      if (event === 'console') {
        const onlyBad = u.searchParams.get('errors') === '1';
        const lines = (consoleLog.get(wc.id) || []).filter(l => !onlyBad || /^(error|warning)/.test(l));
        return text(200, `${wc.getURL()}\n${lines.slice(-80).join('\n') || '(no console output)'}`);
      }
      // A tab whose project isn't on screen must never pull Deck over to it (that's what made tabs
      // "randomly switch" while background Claude sessions checked their work): shoot it offscreen.
      if (mine || String(project).toLowerCase() !== activeProject) {
        const img = await offscreenShot(wc.getURL());
        if (!img || img.isEmpty()) return text(500, 'Could not render the preview in the background.');
        return text(200, `${saveShot(img)}\n${wc.getURL()}\n(rendered in the background: this project isn't on screen right now)`);
      }
      win.webContents.send('preview:open', id, '');
      await new Promise(r => setTimeout(r, 500));
      const img = await wc.capturePage();
      if (img.isEmpty()) return text(500, 'The preview has nothing on screen to capture.');
      return text(200, `${saveShot(img)}\n${wc.getURL()}`);
    }
  } catch (err) { return text(500, String(err.message || err)); }
  res.writeHead(404).end();
};
const hookServer = http.createServer(hookHandler);

// Absolute paths inside a tool call's input (file_path, path, a Bash command...), as C:\\-style paths.
// Git Bash's /c/... form counts too. Paths into node_modules don't: borrowing another project's installed
// package (Playwright from alerts, for test screenshots) isn't working in that project. A path in a git worktree
// in the temp folder ($TEMP/godel-lab-live) counts as the repo it was made from.
const TEMP_DIR = path.resolve(os.tmpdir());
const worktrees = new Map();   // temp folder -> its repo (kept after the worktree is deleted)
function repoOfWorktree(p) {
  const rel = path.relative(TEMP_DIR, p);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const parts = rel.split('\\');
  for (let n = Math.min(parts.length, 6); n > 0; n--) {
    const dir = path.join(TEMP_DIR, ...parts.slice(0, n));
    if (worktrees.has(dir)) return worktrees.get(dir);
    try {
      const m = fs.readFileSync(path.join(dir, '.git'), 'utf8').match(/^gitdir: (.+?)[\\/]\.git[\\/]worktrees[\\/]/);
      if (m) { const repo = path.resolve(m[1]); worktrees.set(dir, repo); return repo; }
    } catch {}
  }
  return null;
}
function toolPaths(input) {
  const out = [];
  for (const v of Object.values(input || {})) {
    if (typeof v !== 'string') continue;
    for (const [p] of v.replace(/(?<![\w.~\/\\-])(?:~|\$HOME|\$\{HOME\})(?=[\\/])/g, () => os.homedir()).replace(/(?<![\w.~\/\\-])(?:\$TEMP|\$TMP|\$\{TEMP\}|\$\{TMP\}|\/tmp)(?=[\\/])/g, () => TEMP_DIR).matchAll(/(?:\b[A-Za-z]:|(?<![\w.~-])\/[A-Za-z](?=\/))[\\/][^\s"'`;&|<>()*?]*/g)) {
      if (/[\\/]node_modules(?![\w.-])/i.test(p)) continue;
      const full = p.replace(/^\/([A-Za-z])(?=\/)/, '$1:').replace(/\//g, '\\');
      out.push(repoOfWorktree(full) || full);
    }
  }
  return out;
}

// ---------- preview pane ----------

const LOCAL_RE = /^(https?:\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(:\d+)?(\/|$|\?)/i;
const isLocal = url => LOCAL_RE.test(String(url || '').trim());
// Does anything answer at this local URL? Any HTTP response counts (even a 404 or 500); only a refused
// or hung connection means the server is gone.
function localUp(raw, ms = 1500) {
  let url = String(raw || '').trim();
  if (!/^https?:/i.test(url)) url = 'http://' + url;
  url = url.replace('://0.0.0.0', '://127.0.0.1');
  return new Promise(resolve => {
    let done = false;
    const end = v => { if (!done) { done = true; resolve(v); } };
    try {
      const req = (url.startsWith('https:') ? require('https') : http).get(url, { timeout: ms, rejectUnauthorized: false }, r => { r.destroy(); end(true); });
      req.on('timeout', () => { req.destroy(); end(false); });
      req.on('error', () => end(false));
    } catch { end(false); }
  });
}
ipcMain.handle('preview:alive', (_e, url) => localUp(url));

const tabProject = new Map();   // tab id -> project folder (for /shot and /console)
let activeProject = '';         // project folder (lowercase) of the tab on screen
let activeTabId = '';           // terminal tab on screen
ipcMain.on('deck:active', (_e, project, id) => { activeProject = String(project || '').toLowerCase(); activeTabId = String(id || ''); });
const ownedWc = new Map();      // terminal tab id -> webContents of the preview tab it loaded while not on screen
ipcMain.on('preview:owned', (_e, id, wcId) => { const wc = wcId ? webContents.fromId(wcId) : null; if (wc) ownedWc.set(String(id), wc); });

function saveShot(img) {
  const dir = path.join(os.tmpdir(), 'deck-shots');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `preview-${Date.now()}.png`);
  fs.writeFileSync(file, img.toPNG());
  return file;
}

// Renders a URL in a hidden window (same session as the pane, so sign-ins carry over) and captures it.
async function offscreenShot(url) {
  if (!/^(https?|file):/i.test(url || '')) return null;
  const w = new BrowserWindow({
    show: false, width: 1280, height: 800,
    webPreferences: { offscreen: true, partition: 'persist:preview', sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  try {
    await Promise.race([w.loadURL(url).catch(() => {}), new Promise(r => setTimeout(r, 15000))]);
    await new Promise(r => setTimeout(r, 1200));   // let client-side rendering settle
    return await w.webContents.capturePage();
  } finally { w.destroy(); }
}
const previewWc = new Map();    // project folder (lowercase) -> webContents of its front preview tab
const consoleLog = new Map();   // webContents id -> recent console lines
const CONSOLE_LEVELS = ['debug', 'info', 'warning', 'error'];

// The renderer reports which preview tab is in front (0: an empty tab, so /shot and /console have nothing).
ipcMain.on('preview:attached', (_e, project, wcId) => {
  const key = String(project).toLowerCase();
  const wc = wcId ? webContents.fromId(wcId) : null;
  if (wc) previewWc.set(key, wc); else previewWc.delete(key);
});

app.on('web-contents-created', (_e, wc) => {
  if (wc.getType() !== 'webview') return;
  // Links that open a new window: local ones open as a new preview tab, everything else goes to the real browser.
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(url)) win?.webContents.send('preview:popup', wc.id, url);
    else if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('console-message', e => {
    const lv = typeof e.level === 'string' ? e.level : CONSOLE_LEVELS[e.level] || 'info';
    const msg = e.message;
    const src = e.sourceId, ln = e.lineNumber;
    const buf = consoleLog.get(wc.id) || [];
    buf.push(`${lv}: ${msg}${src ? ` (${String(src).replace(/^.*\//, '')}:${ln})` : ''}`);
    if (buf.length > 200) buf.splice(0, buf.length - 200);
    consoleLog.set(wc.id, buf);
  });
  wc.on('did-start-navigation', (_ev, _url, inPage, isMain) => { if (isMain && !inPage) consoleLog.set(wc.id, []); });
  wc.on('destroyed', () => consoleLog.delete(wc.id));
  // Keys pressed while the page has focus: Deck's own shortcuts still work.
  wc.on('before-input-event', (ev, input) => {
    if (input.type !== 'keyDown') return;
    const k = input.key.toLowerCase();
    if (input.control && k === '\\') { ev.preventDefault(); win?.webContents.send('preview:key', 'toggle'); }
    else if (k === 'f11') { ev.preventDefault(); win?.webContents.send('preview:key', 'full'); }
    // Esc still reaches the page (closing its own dialogs); Deck just also leaves fullscreen if it's on.
    else if (k === 'escape') { win?.webContents.send('preview:key', 'exit-full'); }
    else if ((input.control && k === 'r') || k === 'f5') { ev.preventDefault(); wc.reload(); }
    else if (k === 'f12') { ev.preventDefault(); wc.openDevTools({ mode: 'detach' }); }
    else if (input.control && k === 'tab') { ev.preventDefault(); win?.webContents.send('preview:key', input.shift ? 'prev' : 'next'); }
    // The preview's own tabs. Ctrl+Tab above stays Deck's (switches terminal tabs), so these cycle with Ctrl+PgDn/PgUp.
    else if (input.control && !input.shift && !input.alt && k === 't') { ev.preventDefault(); win?.webContents.send('preview:key', 'tab-new'); }
    else if (input.control && !input.shift && !input.alt && k === 'w') { ev.preventDefault(); win?.webContents.send('preview:key', 'tab-close'); }
    else if (input.alt && !input.control && !input.shift && /^[1-9]$/.test(k)) { ev.preventDefault(); win?.webContents.send('preview:key', 'screen-' + k); }
    else if (input.control && (k === 'pagedown' || k === 'pageup')) { ev.preventDefault(); win?.webContents.send('preview:key', k === 'pageup' ? 'tab-prev' : 'tab-next'); }
  });
});

ipcMain.on('preview:devtools', (_e, wcId) => webContents.fromId(wcId)?.openDevTools({ mode: 'detach' }));
ipcMain.on('preview:external', (_e, url) => { if (/^(https?|file):/i.test(url)) shell.openExternal(url); });

// What would serve this project: a package.json dev script (root or a usual subfolder), Django, or a plain index.html.
ipcMain.handle('preview:detect', (_e, root) => {
  const has = (...p) => fs.existsSync(path.join(...p));
  for (const sub of ['', 'web', 'app', 'frontend', 'client', 'site', 'apps/web', 'packages/web']) {
    const dir = path.join(root, sub);
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { continue; }
    const scripts = pkg.scripts || {};
    const script = ['dev', 'start', 'serve'].find(k => scripts[k] && !/\belectron\b/.test(scripts[k]));
    if (!script) continue;
    const pm = has(dir, 'pnpm-lock.yaml') || has(root, 'pnpm-lock.yaml') ? 'pnpm'
      : has(dir, 'yarn.lock') || has(root, 'yarn.lock') ? 'yarn'
      : has(dir, 'bun.lockb') || has(dir, 'bun.lock') ? 'bun' : 'npm';
    const cmd = pm === 'npm' ? `npm run ${script}` : `${pm} ${script}`;
    return { cmd, cwd: dir, label: sub ? `${cmd} in ${sub.replace(/\\/g, '/')}/` : cmd };
  }
  if (has(root, 'manage.py')) return { cmd: 'python manage.py runserver', cwd: root, label: 'python manage.py runserver' };
  if (has(root, 'index.html')) return { file: 'file:///' + path.join(root, 'index.html').replace(/\\/g, '/'), label: 'index.html' };
  return null;
});
const hookPort = new Promise(res => {
  const done = () => {
    const port = hookServer.address().port;
    if (!process.env.DECK_SHOT) try { fs.writeFileSync(HOOK_FILE, JSON.stringify({ token: HOOK_TOKEN, port })); } catch {}
    if (process.env.DECK_HOOK_OUT) fs.writeFileSync(process.env.DECK_HOOK_OUT, JSON.stringify({ token: HOOK_TOKEN, port }));   // tests: where Chalk finds a throwaway Deck
    res(port);
  };
  // The last port again: sessions that survived a restart were told it. Right after an update restart the old
  // Deck may still hold it for a moment, so keep trying for a while before settling for any port (which strands
  // those sessions: their hooks fail and their pins and dots stop).
  let tries = 0;
  const tryPort = () => {
    hookServer.once('error', () => { if (++tries < 40) setTimeout(tryPort, 250); else hookServer.listen(0, '127.0.0.1', done); });
    hookServer.listen(hookSaved.port || 0, '127.0.0.1', done);
  };
  tryPort();
});
// Sessions still pointed at another port (a Deck that had to fall back to a new one): answer there too. Their
// hook files (in HOOK_DIR) name the port.
const legacyPorts = new Map();
async function listenLegacy() {
  const main = await hookPort;
  let files = [];
  try { files = fs.readdirSync(HOOK_DIR).filter(f => f.endsWith('.json')); } catch {}
  for (const f of files) {
    let text = ''; try { text = fs.readFileSync(path.join(HOOK_DIR, f), 'utf8'); } catch {}
    for (const m of text.matchAll(/127\.0\.0\.1:(\d+)\/([0-9a-f]+)\//g)) {
      const port = Number(m[1]);
      if (m[2] !== HOOK_TOKEN || port === main || legacyPorts.has(port)) continue;
      const srv = http.createServer(hookHandler);
      legacyPorts.set(port, srv);
      srv.once('error', () => legacyPorts.delete(port));   // still taken: try again next round
      srv.listen(port, '127.0.0.1');
    }
  }
}
if (!process.env.DECK_SHOT) { listenLegacy(); setInterval(listenLegacy, 15000).unref(); }

// A session started by an older Deck sends the prompt hook without the prompt. Its text is in Claude Code's
// transcript (~/.claude/projects/<folder>/<session>.jsonl): the file in the tab's folder that gets a new typed
// message right now. Once found, the tab keeps that file.
const tabTranscript = new Map();   // tab id -> transcript path
const CLAUDE_PROJECTS = process.env.DECK_CLAUDE_PROJECTS || path.join(os.homedir(), '.claude', 'projects');
function lastTyped(file, since) {
  let text;
  try {
    const fd = fs.openSync(file, 'r'), size = fs.fstatSync(fd).size, len = Math.min(size, 400000), buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len); fs.closeSync(fd);
    text = buf.toString('utf8');
  } catch { return null; }
  for (const line of text.split('\n').reverse()) {
    if (!line.includes('"type":"user"')) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.type !== 'user' || e.isMeta || e.isSidechain || (e.origin?.kind && e.origin.kind !== 'human') || Date.parse(e.timestamp) < since) continue;
    const c = e.message?.content;
    const t = typeof c === 'string' ? c : Array.isArray(c) && !c.some(x => x.type === 'tool_result') ? c.filter(x => x.type === 'text').map(x => x.text).join('\n') : '';
    if (t.trim() && !notTyped(t)) return t;
  }
  return null;
}
async function promptFromTranscript(id, at) {
  const folder = String(tabProject.get(id) || '').replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
  let dir;
  try { dir = fs.readdirSync(CLAUDE_PROJECTS).find(d => d.toLowerCase() === folder); } catch {}
  const known = tabTranscript.get(id);
  if (!dir && !known) return null;
  const claimed = new Set([...tabTranscript].filter(([k]) => k !== id).map(([, v]) => v));
  for (let i = 0; i < 12; i++) {   // the hook runs before Claude Code writes the message: give it a few seconds
    await new Promise(r => setTimeout(r, 400));
    if (known) { const t = lastTyped(known, at - 3000); if (t) return t; continue; }
    let files = [];
    try { files = fs.readdirSync(path.join(CLAUDE_PROJECTS, dir)).filter(f => f.endsWith('.jsonl')).map(f => path.join(CLAUDE_PROJECTS, dir, f)); } catch {}
    const fresh = files.filter(f => !claimed.has(f)).map(f => { try { return [f, fs.statSync(f).mtimeMs]; } catch { return [f, 0]; } })
      .filter(([, m]) => m >= at - 3000).sort((a, b) => b[1] - a[1]);
    for (const [f] of fresh) { const t = lastTyped(f, at - 3000); if (t) { tabTranscript.set(id, f); return t; } }
  }
  return null;
}

// What a session has been working on, from its transcript: the paths in each of its latest tool calls. For a tab
// that comes back after a Deck restart without a saved project name. The transcript is the one in the tab's
// folder where you typed the tab's pinned message; if several fit equally well, none is picked.
const scans = new Map();   // transcript path -> { typed, calls }, for the few seconds all tabs are asking
async function scanTranscript(file) {
  const typed = [], calls = [];
  let text = '';
  try { text = await fs.promises.readFile(file, 'utf8'); } catch {}
  for (const line of text.split('\n')) {
    const user = line.includes('"type":"user"'), tool = line.includes('"type":"tool_use"');
    if (!user && !tool) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    const c = e.message?.content;
    if (e.type === 'assistant' && Array.isArray(c)) {
      for (const b of c) if (b.type === 'tool_use') calls.push(b.input);
    } else if (e.type === 'user' && !e.isMeta && !e.isSidechain && (!e.origin?.kind || e.origin.kind === 'human')) {
      const t = typeof c === 'string' ? c : Array.isArray(c) && !c.some(x => x.type === 'tool_result') ? c.filter(x => x.type === 'text').map(x => x.text).join('\n') : '';
      if (t.trim() && !notTyped(t)) typed.push(squash(t));
    }
  }
  return { typed, calls: calls.slice(-200) };
}
const squash = t => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 300);
ipcMain.handle('claude:history', async (_e, folder, pin) => {
  const want = squash(pin), name = String(folder || '').replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
  if (!want) return [];
  try {
    const dir = path.join(CLAUDE_PROJECTS, fs.readdirSync(CLAUDE_PROJECTS).find(d => d.toLowerCase() === name));
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => path.join(dir, f))
      .map(f => [f, fs.statSync(f).mtimeMs]).sort((a, b) => b[1] - a[1]).slice(0, 60);
    const found = [];
    for (const [f] of files) {
      if (!scans.has(f)) { scans.set(f, scanTranscript(f)); setTimeout(() => scans.delete(f), 30000).unref(); }
      const s = await scans.get(f);
      if (s.typed.includes(want)) found.push(s);
    }
    const last = found.filter(s => s.typed[s.typed.length - 1] === want);
    const hit = last.length === 1 ? last[0] : found.length === 1 ? found[0] : null;
    return hit ? hit.calls.map(toolPaths).filter(p => p.length) : [];
  } catch { return []; }
});

async function hookSettings(id) {
  const port = await hookPort;
  // `|| exit 0`: Deck being away for a moment (restarting) is no failure of yours, so Claude never shows one.
  const hook = event => [{ hooks: [{ type: 'command', command: `${CURL} -s -m 2 http://127.0.0.1:${port}/${HOOK_TOKEN}/${id}/${event} || exit 0` }] }];
  const ended = event => [{ hooks: [{ type: 'command', timeout: 25, command: `${CURL} -s -m 20 --retry 8 --retry-connrefused --retry-delay 2 --data-binary @- http://127.0.0.1:${port}/${HOOK_TOKEN}/${id}/${event} || exit 0` }] }];
  const file = path.join(HOOK_DIR, `${process.pid}-${id}.json`);
  fs.mkdirSync(HOOK_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    hooks: {
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: `${CURL} -s -m 2 --data-binary @- http://127.0.0.1:${port}/${HOOK_TOKEN}/${id}/prompt || exit 0` }] }],
      // Retried while Deck restarts: a job another app waits for would otherwise never be seen to finish.
      Stop: ended('stop'), StopFailure: ended('fail'), Notification: hook('notify'),
      PostToolUse: [{ hooks: [{ type: 'command', command: `${CURL} -s -m 2 --data-binary @- http://127.0.0.1:${port}/${HOOK_TOKEN}/${id}/tool || exit 0` }] }],
    },
  }));
  return file;
}
app.on('before-quit', () => { quitting = true; });
app.on('will-quit', () => { try { host?.destroy(); } catch {} hookServer.close(); });
app.on('quit', () => {
  if (keepSessions) return;   // surviving sessions still use their hook files
  for (const f of fs.readdirSync(HOOK_DIR, { withFileTypes: true }).filter(f => f.name.startsWith(`${process.pid}-`))) {
    try { fs.rmSync(path.join(HOOK_DIR, f.name)); } catch {}
  }
});

// Terminals started at the same instant fail on Windows (all but the first exit -1
// with no output), so restoring several tabs at once queues them a little apart.
const SPAWN_GAP = 400;
let spawnQueue = Promise.resolve();
const nextSpawnSlot = () => {
  const slot = spawnQueue;
  spawnQueue = slot.then(() => new Promise(r => setTimeout(r, SPAWN_GAP)));
  return slot;
};

// One file for --append-system-prompt-file: the parallel rules plus the preview instructions.
function systemPromptFile(job) {
  if (job?.notes) {   // a job from another app brings its own notes along
    const f = path.join(HOOK_DIR, `${process.pid}-job-${job.id}.md`);
    fs.writeFileSync(f, fs.readFileSync(systemPromptFile(), 'utf8') + '\n\n' + job.notes);
    return f;
  }
  const file = path.join(HOOK_DIR, `${process.pid}-prompt.md`);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(HOOK_DIR, { recursive: true });
    fs.writeFileSync(file, [PARALLEL_RULES, PREVIEW_RULES].map(f => fs.readFileSync(f, 'utf8')).join('\n'));
  }
  return file;
}

ipcMain.handle('pty:spawn', async (_e, { id, cwd, cols, rows, kind, cmd, project, meta, job }) => {
  await nextSpawnSlot();
  jobs.gone(id);   // a new session under this id: whatever job it had is over
  const work = job && jobs.get(job);
  const env = cleanEnv();
  tabProject.set(id, project || cwd);
  let file, args;
  if (kind === 'shell') [file, args] = [SHELL, ['-NoLogo']];
  else if (kind === 'server') {
    // The dev server runs in its own tab so its logs (and errors) stay visible; -NoExit keeps the tab when it stops.
    [file, args] = [SHELL, ['-NoLogo', '-NoExit', '-Command', String(cmd || '')]];
    env.BROWSER = 'none';
  } else {
    [file, args] = [CLAUDE, ['--dangerously-skip-permissions', '--settings', await hookSettings(id), '--append-system-prompt-file', systemPromptFile(work)]];
    if (work) args.push(...(work.resume ? ['--resume', work.resume] : []), jobs.prompt(job));
    env.DECK_PREVIEW = `http://127.0.0.1:${await hookPort}/${HOOK_TOKEN}/${id}`;
  }
  await hostReady;
  hostSend({ t: 'spawn', id, file, args, opts: { name: 'xterm-256color', cwd, cols: cols || 120, rows: rows || 30, env }, meta: meta || {} });
  terms.add(id);
  if (work) jobs.tab(job, id);
  return true;
});

// Terminals still running in the host from before a restart; the renderer turns them back into tabs.
ipcMain.handle('pty:list', async () => {
  const items = await hostList();
  jobs.keep(new Set(items.filter(it => !it.exited).map(it => it.id)));
  for (const it of items) { if (!it.exited) terms.add(it.id); if (it.meta?.project || it.meta?.path) tabProject.set(it.id, it.meta.project || it.meta.path); }
  return items;
});
ipcMain.on('pty:attach', (_e, id) => hostSend({ t: 'attach', id }));
ipcMain.on('pty:write', (_e, id, data) => hostSend({ t: 'write', id, data }));
ipcMain.on('os:build', e => { e.returnValue = Number(os.release().split('.')[2]) || 0; });
ipcMain.on('pty:resize', (_e, id, cols, rows) => hostSend({ t: 'resize', id, cols, rows }));
ipcMain.on('pty:kill', (_e, id) => { jobs.gone(id); hostSend({ t: 'kill', id }); terms.delete(id); });

// ---------- updates ----------
// `npm run release` while Deck is open stages the new build next to the installed one (<install>.next,
// with a READY file written last). Deck notices and offers a restart: a small script waits for Deck to
// exit, swaps the folders and starts it again. The terminals live in the host, so every session survives.
const INSTALL_DIR = path.dirname(process.execPath);
const NEXT_DIR = INSTALL_DIR + '.next';
let updateTold = false;
if (app.isPackaged && !process.env.DECK_SHOT) setInterval(() => {
  const ready = fs.existsSync(path.join(NEXT_DIR, 'READY'));
  if (ready !== updateTold) { updateTold = ready; win?.webContents.send('deck:update', ready); }
}, 3000);
ipcMain.handle('deck:update-state', () => updateTold);
ipcMain.on('deck:update-apply', () => {
  if (!fs.existsSync(path.join(NEXT_DIR, 'READY'))) return;
  const script = path.join(os.tmpdir(), `deck-update-${Date.now()}.ps1`);
  fs.copyFileSync(path.join(__dirname, 'scripts', 'update-swap.ps1'), script);   // the install folder is about to be replaced
  // A plain child (even detached) is killed when Deck exits, before it can swap anything: that's why
  // "Restart" closed Deck and left the update staged. Like the terminal host, the script is started through
  // Start-Process so it isn't Deck's child, and Deck quits only once it has been handed off.
  const q = v => `'${String(v).replace(/'/g, "''")}'`, dq = v => `"${v}"`;
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', dq(script), '-Exe', dq(process.execPath), '-Dest', dq(INSTALL_DIR), '-Next', dq(NEXT_DIR)].join(' ');
  const launcher = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Start-Process -WindowStyle Hidden -FilePath powershell.exe -ArgumentList ${q(args)}`], { stdio: 'ignore', windowsHide: true });
  let quit = false;
  const go = () => { if (quit) return; quit = true; keepSessions = true; detachHost().then(() => app.quit()); };
  launcher.on('exit', go); launcher.on('error', go);
  setTimeout(go, 8000);
});
// Restart Deck in place (e.g. after editing it while running from source): sessions survive the same way.
ipcMain.on('deck:relaunch', () => { keepSessions = true; detachHost().then(() => { app.relaunch(); app.quit(); }); });

ipcMain.handle('clip:read', () => clipboard.readText());
ipcMain.on('clip:write', (_e, text) => clipboard.writeText(text));
