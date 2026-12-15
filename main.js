// Deck: a project list and terminal tabs, each tab running Claude Code.
const { app, BrowserWindow, ipcMain, clipboard, shell, dialog, webContents } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const pty = require('@lydell/node-pty');
const http = require('http');
const crypto = require('crypto');

const PROJECTS = path.join(os.homedir(), 'projects');
const CLAUDE = [path.join(os.homedir(), '.local', 'bin', 'claude.exe')].find(fs.existsSync) || 'claude';
const SHELL = 'powershell.exe';
// Several Claude tabs usually share one project folder, so each is told how to commit, push and deploy without
// taking the others' half-finished edits with it (see parallel.md).
const PARALLEL_RULES = path.join(__dirname, 'parallel.md');
// ...and that a live preview sits next to its terminal, with $DECK_PREVIEW to drive it (see preview.md).
const PREVIEW_RULES = path.join(__dirname, 'preview.md');

if (!process.env.DECK_SHOT && !app.requestSingleInstanceLock()) app.quit();

let win;
const terms = new Map(); // id -> pty

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    backgroundColor: '#1e1e1e',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    title: 'Deck',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#1f1f1f', symbolColor: '#cccccc', height: 35 },
    webPreferences: { preload: path.join(__dirname, 'preload.js'), webviewTag: true },
  });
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
    for (const p of terms.values()) try { p.kill(); } catch {}
    terms.clear();
    win = null;
  });
}

// DECK_SHOT=out.png: open a project (DECK_PROJECT, default the first) in a throwaway
// profile, optionally type DECK_TYPE into it, screenshot, quit.
if (process.env.DECK_SHOT) {
  app.setPath('userData', path.join(os.tmpdir(), 'deck-shot'));
  const wait = ms => new Promise(r => setTimeout(r, ms));
  app.whenReady().then(async () => {
    await wait(1500);
    // DECK_STEPS=steps.json: a scripted run instead of opening a project. Each step is { js } (run in the
    // renderer, result logged), { call, tab } (hit this Deck's hook endpoint as the terminal tab whose id the
    // JS expression `tab` gives, like Claude's curl would) or { wait } ms. Used by scripts/test-preview.js.
    if (process.env.DECK_STEPS) {
      const port = await hookPort;
      const get = url => new Promise(res => http.get(url, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => res(`${r.statusCode} ${b.trim()}`)); }).on('error', e => res(String(e))));
      for (const st of JSON.parse(fs.readFileSync(process.env.DECK_STEPS, 'utf8'))) {
        if (st.wait) await wait(st.wait);
        if (st.js) console.log('STEP', st.label || '', await win.webContents.executeJavaScript(st.js));
        if (st.call) { const tid = await win.webContents.executeJavaScript(st.tab || 'activeId'); console.log('CALL', st.call, '->', await get(`http://127.0.0.1:${port}/${HOOK_TOKEN}/${tid}/${st.call}`)); }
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
      console.log('DECK_EVENTS', await win.webContents.executeJavaScript(`JSON.stringify({ events: window.__ev, tab: document.querySelector('.tab').className })`));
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
  await new Promise(res => execFile('git', ['init', '-q'], { cwd: full }, () => res()));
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
const HOOK_TOKEN = crypto.randomBytes(12).toString('hex');
const HOOK_DIR = path.join(os.tmpdir(), 'deck-hooks');
const CURL = 'C:/Windows/System32/curl.exe';
const hookServer = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://x');
  const [, token, id, event] = u.pathname.split('/');
  if (token !== HOOK_TOKEN || !win) return res.writeHead(204).end();
  if (['prompt', 'stop', 'notify'].includes(event)) {
    win.webContents.send('claude:event', id, event);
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
      return text(200, !url ? 'Preview shown.' : newtab ? `Opened in a new preview tab: ${url}` : `Opened in the preview: ${url}`);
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
      const mine = own && !own.isDestroyed() ? own : null;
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
});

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
const hookPort = new Promise(res => hookServer.listen(0, '127.0.0.1', () => res(hookServer.address().port)));

async function hookSettings(id) {
  const port = await hookPort;
  const hook = event => [{ hooks: [{ type: 'command', command: `${CURL} -s -m 2 http://127.0.0.1:${port}/${HOOK_TOKEN}/${id}/${event}` }] }];
  const file = path.join(HOOK_DIR, `${process.pid}-${id}.json`);
  fs.mkdirSync(HOOK_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    hooks: { UserPromptSubmit: hook('prompt'), Stop: hook('stop'), StopFailure: hook('stop'), Notification: hook('notify') },
  }));
  return file;
}
app.on('quit', () => {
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
function systemPromptFile() {
  const file = path.join(HOOK_DIR, `${process.pid}-prompt.md`);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(HOOK_DIR, { recursive: true });
    fs.writeFileSync(file, [PARALLEL_RULES, PREVIEW_RULES].map(f => fs.readFileSync(f, 'utf8')).join('\n'));
  }
  return file;
}

ipcMain.handle('pty:spawn', async (_e, { id, cwd, cols, rows, kind, cmd, project }) => {
  await nextSpawnSlot();
  const env = cleanEnv();
  tabProject.set(id, project || cwd);
  let file, args;
  if (kind === 'shell') [file, args] = [SHELL, ['-NoLogo']];
  else if (kind === 'server') {
    // The dev server runs in its own tab so its logs (and errors) stay visible; -NoExit keeps the tab when it stops.
    [file, args] = [SHELL, ['-NoLogo', '-NoExit', '-Command', String(cmd || '')]];
    env.BROWSER = 'none';
  } else {
    [file, args] = [CLAUDE, ['--dangerously-skip-permissions', '--settings', await hookSettings(id), '--append-system-prompt-file', systemPromptFile()]];
    env.DECK_PREVIEW = `http://127.0.0.1:${await hookPort}/${HOOK_TOKEN}/${id}`;
  }
  const p = pty.spawn(file, args, {
    name: 'xterm-256color',
    cwd,
    cols: cols || 120,
    rows: rows || 30,
    env,
  });
  terms.set(id, p);
  p.onData(data => win && win.webContents.send('pty:data', id, data));
  p.onExit(({ exitCode }) => {
    terms.delete(id);
    if (win) win.webContents.send('pty:exit', id, exitCode);
  });
  return true;
});

ipcMain.on('pty:write', (_e, id, data) => terms.get(id)?.write(data));
ipcMain.on('os:build', e => { e.returnValue = Number(os.release().split('.')[2]) || 0; });
ipcMain.on('pty:resize', (_e, id, cols, rows) => { try { terms.get(id)?.resize(cols, rows); } catch {} });
ipcMain.on('pty:kill', (_e, id) => { try { terms.get(id)?.kill(); } catch {} terms.delete(id); });

ipcMain.handle('clip:read', () => clipboard.readText());
ipcMain.on('clip:write', (_e, text) => clipboard.writeText(text));
