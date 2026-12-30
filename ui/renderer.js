// Sidebar of projects, tab bar of terminals. Every Claude tab runs
// `claude --dangerously-skip-permissions` in its project's folder.
const $ = sel => document.querySelector(sel);
const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} },
};

const THEME = {
  background: '#1e1e1e', foreground: '#cccccc', cursor: '#aeafad', cursorAccent: '#1e1e1e',
  selectionBackground: '#264f78',
  black: '#000000', red: '#cd3131', green: '#0dbc79', yellow: '#e5e510', blue: '#2472c8',
  magenta: '#bc3fbc', cyan: '#11a8cd', white: '#e5e5e5',
  brightBlack: '#666666', brightRed: '#f14c4c', brightGreen: '#23d18b', brightYellow: '#f5f543',
  brightBlue: '#3b8eea', brightMagenta: '#d670d6', brightCyan: '#29b8db', brightWhite: '#e5e5e5',
};

let projects = [];
let lastWinResize = 0;     // last window 'resize' event; PTY resizes wait until the window has settled
let tabs = [];            // { id, project, kind, term, fit, el, tabEl, exited }
let activeId = null;
let fontSize = store.get('fontSize', 14);
const cssFontSize = () => document.documentElement.style.setProperty('--term-size', fontSize + 'px');   // the pinned message follows it
cssFontSize();
const lastUsed = store.get('lastUsed', {});   // project path -> timestamp
let nextId = 1;
const START_TABS = 3;

// ---------- projects ----------

async function loadProjects() {
  const found = await window.deck.listProjects();
  // Folders opened from elsewhere through Open Folder stay listed too.
  const extra = store.get('extraFolders', []).filter(e => !found.some(p => p.path === e.path));
  projects = [...found, ...extra.map(e => ({ ...e, mtime: 0 }))];
  renderProjects();
}

function sortedProjects() {
  return [...projects].sort((a, b) =>
    (lastUsed[b.path] || 0) - (lastUsed[a.path] || 0) || b.mtime - a.mtime);
}

function renderProjects() {
  const q = $('#search').value.trim().toLowerCase();
  const list = $('#projects');
  list.innerHTML = '';
  const current = activeTab()?.project.path;
  const shown = sortedProjects().filter(p => !q || p.name.toLowerCase().includes(q));
  for (const p of shown) {
    const li = document.createElement('li');
    if (p.path === current) li.classList.add('current');
    const mine = tabs.filter(t => t.project.path === p.path && t.kind !== 'file');
    const open = mine.length;
    const state = ['done', 'working'].find(s => mine.some(t => t.state === s));
    li.innerHTML = `<span class="name"></span>${state ? `<span class="dot ${state}" title="${state === 'done' ? 'Claude finished' : 'Claude is working'}"></span>` : ''}${open ? `<span class="count">${open}</span>` : ''}<button class="add" title="New Claude tab here">+</button>`;
    li.querySelector('.name').textContent = p.name;
    li.title = p.path;
    li.onclick = () => openProject(p);
    li.querySelector('.add').onclick = e => { e.stopPropagation(); newTab(p, 'claude'); };
    list.appendChild(li);
  }
  if (q && !projects.some(p => p.name.toLowerCase() === q)) {
    const li = document.createElement('li');
    li.className = 'create';
    li.innerHTML = '<span class="name"></span>';
    li.querySelector('.name').textContent = `Create "${$('#search').value.trim()}"`;
    li.onclick = () => createProject($('#search').value);
    list.appendChild(li);
  }
}

// Clicking a project jumps to its newest tab, or opens one if it has none.
function openProject(p) {
  const existing = tabs.filter(t => t.project.path === p.path && t.kind !== 'file').pop();
  if (existing) activate(existing.id); else newTab(p, 'claude');
}

async function createProject(name) {
  name = name.trim();
  if (!name) return;
  const p = await window.deck.createProject(name);
  $('#search').value = '';
  await loadProjects();
  newTab(projects.find(x => x.path === p.path) || { ...p, mtime: Date.now() }, 'claude');
}

$('#search').addEventListener('input', renderProjects);
$('#search').addEventListener('keydown', e => {
  if (e.key === 'Enter') {
    const q = $('#search').value.trim();
    const first = sortedProjects().find(p => p.name.toLowerCase().includes(q.toLowerCase()));
    if (q && !first) createProject(q);
    else if (first) { $('#search').value = ''; renderProjects(); openProject(first); }
  } else if (e.key === 'Escape') {
    $('#search').value = ''; renderProjects(); activeTab()?.term.focus();
  }
});
async function openFolder() {
  const p = await window.deck.pickFolder();
  if (!p) return;
  if (!projects.some(x => x.path === p.path)) {
    store.set('extraFolders', [...store.get('extraFolders', []), { name: p.name, path: p.path }]);
  }
  await loadProjects();
  openProject(projects.find(x => x.path === p.path) || p);
}
$('#new-project').onclick = openFolder;

// ---------- tabs ----------

const activeTab = () => tabs.find(t => t.id === activeId);

// A new tab goes directly to the right of the one you're on (Chrome-style), in the bar and in `tabs`,
// so Ctrl+Tab and the saved session follow what you see. Restoring the session at startup appends instead.
let restoring = false, started = false;
function placeTab(t) {
  const cur = restoring ? null : activeTab();
  const i = cur ? tabs.indexOf(cur) : -1;
  if (i < 0) { $('#tabs').appendChild(t.tabEl); tabs.push(t); return; }
  cur.tabEl.after(t.tabEl);
  tabs.splice(i + 1, 0, t);
}

// A Claude tab's name is just the project it's working in: the one it was opened on, until most of its recent
// tool calls land in another project folder (see onWorkdir). Hover shows both, and Claude Code's topic.
function relabel(tab) {
  const work = tab.work || null;
  if (tab.kind === 'claude') tab.tabEl.querySelector('.label').textContent = (work || tab.project).name;
  tab.tabEl.title = `${tab.project.name}${work ? ` → ${work.name}` : ''}${tab.title ? ` · ${tab.title}` : ''}`;
}
// The project a path is in (the deepest project folder that contains it), or null.
const normPath = p => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
function projectOfPath(p) {
  const f = normPath(p);
  let best = null;
  for (const pr of projects) {
    const root = normPath(pr.path);
    if ((f === root || f.startsWith(root + '\\')) && (!best || root.length > normPath(best.path).length)) best = pr;
  }
  return best;
}

function labelFor(project, kind) {
  const same = tabs.filter(t => t.project.path === project.path && t.kind === kind).length;
  return project.name + (same ? ` ${same + 1}` : '');
}

// `live`: a terminal still running in the host from before a Deck restart; the tab reattaches to it
// (same id, its recent output replayed) instead of starting a new session.
// `job`: a job from Chalk; main.js starts the session with it already sent (see openJob).
async function newTab(project, kind = 'claude', focus = true, server = null, live = null, job = null) {
  const id = live ? live.id : `t${nextId++}`;
  const el = document.createElement('div');
  el.className = 'term' + (kind === 'claude' ? ' claude' : '');
  // Your last message to Claude stays pinned above the terminal (filled by the UserPromptSubmit hook), so a
  // long turn never scrolls it out of sight. Scrolled up, it's the message the part you're reading answers
  // (see syncPin). Click it to read all of it.
  const pin = document.createElement('div');
  pin.className = 'pin';
  pin.innerHTML = '<span class="who">❯</span><span class="txt">Your last message shows here</span>';
  pin.title = 'Your message for this part of the conversation. Click to expand';
  // Expanding drops it over the terminal: the terminal itself never changes size for the pin (every resize
  // makes Claude Code redraw, and ConPTY leaves the half-drawn frames behind as stray lines).
  pin.onclick = () => { if (pin.classList.contains('on') && !getSelection().toString()) pin.classList.toggle('open'); };
  const xt = document.createElement('div');
  xt.className = 'xt';
  el.append(pin, xt);
  $('#terminals').appendChild(el);

  const term = new Terminal({
    fontFamily: '"Cascadia Mono", Consolas, "Courier New", monospace',
    fontSize, lineHeight: 1.15, theme: THEME, cursorBlink: true,
    scrollback: 10000, allowProposedApi: true,
    scrollSensitivity: 4, fastScrollSensitivity: 12, smoothScrollDuration: 0,
    // Tell xterm the PTY is ConPTY: ConPTY redraws the screen itself on resize, and xterm reflowing the
    // same lines on top of that is what garbled text when the window or the preview divider moved.
    windowsPty: { backend: 'conpty', buildNumber: window.deck.osBuild },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(xt);
  // Opened in the background it can't be measured, and what Claude Code prints at a wrong size stays that way: take the
  // size of the terminal on screen.
  const shown = job && !focus ? activeTab()?.term : null;
  if (shown?.cols) term.resize(shown.cols, shown.rows);
  term.attachCustomKeyEventHandler(e => terminalKey(e, term));
  term.registerLinkProvider(fileLinkProvider(term, project));
  term.onData(d => {
    const t = tabs.find(x => x.id === id);
    if (t?.exited) { if (d === '\r') restart(t); return; }
    window.deck.write(id, d);
  });
  // The xterm view resizes at once (fit), but the PTY hears about it only after the size has been stable
  // for a moment, and only if it differs from what it was last told: Claude Code redraws on every resize,
  // and a burst of them (fullscreen toggle, divider drag) interleaves half-drawn frames. The final size always goes out.
  let ptySize = `${term.cols}x${term.rows}`, ptyTimer;
  // Mid-drag (divider or window edge) the PTY is never told: every size Claude Code hears, it prints at for good.
  const sendPty = () => {
      if (tab.replaying || document.body.classList.contains('resizing') || Date.now() - lastWinResize < 200) { ptyTimer = setTimeout(sendPty, 120); return; }
      const cols = term.cols, rows = term.rows, key = `${cols}x${rows}`;
      if (key === ptySize) return;
      ptySize = key;
      window.deck.resize(id, cols, rows);
      term.refresh(0, rows - 1);
  };
  term.onResize(() => { clearTimeout(ptyTimer); ptyTimer = setTimeout(sendPty, 150); });
  // Claude Code titles its terminal with what it's working on ("✳ Fix preview tab switching"), with a spinner
  // glyph in front while busy. That goes in the tab's hover text.
  term.onTitleChange(raw => {
    window.deck.title(id, String(raw || ''));
    const title = String(raw || '').replace(/^[\s\u2800-\u28FF✳✶✻✽✢·*⏺●◐◓◑◒…]+/u, '').trim();
    tab.title = title;
    relabel(tab);
  });
  el.addEventListener('contextmenu', async e => {
    e.preventDefault();
    if (term.hasSelection()) { window.deck.writeClipboard(term.getSelection()); term.clearSelection(); }
    else term.paste(await window.deck.readClipboard());
  });

  const tabEl = document.createElement('div');
  tabEl.className = 'tab';
  tabEl.innerHTML = `<span class="dot"></span><span class="label"></span><span class="kind">${kind === 'shell' ? 'pwsh' : kind === 'server' ? 'server' : ''}</span><button class="close" title="Close (Ctrl+Shift+W)">×</button>`;
  tabEl.querySelector('.label').textContent = kind === 'server' ? `▶ ${server?.label || 'dev server'}` : labelFor(project, kind);
  tabEl.onclick = () => activate(id);
  tabEl.onauxclick = e => { if (e.button === 1) closeTab(id); };
  tabEl.querySelector('.close').onclick = e => { e.stopPropagation(); closeTab(id); };
  draggable(tabEl);

  const tab = { id, project, kind, term, fit, el, pin, tabEl, exited: false, state: 'idle', server, tail: '' };
  // A reattached session's replay was drawn for the sizes its terminal had then: replay it at exactly those
  // (Claude Code's redraws erase by counting lines, so at another size every old frame piles up), then fit.
  // See replay().
  const was = live && /^(\d+)x(\d+)$/.exec(live.size || '');
  if (was) {
    tab.replaying = true;
    ptySize = live.size;   // the PTY is already this size: don't echo it back
    term.resize(Number(was[1]), Number(was[2]));
    setTimeout(() => { if (tab.replaying && !tab.replayQueue) replayed(tab); }, 4000);   // nothing came
  }
  if (live && pins[id] && !notTyped(pins[id])) setPin(tab, pins[id]);   // a session that survived a Deck restart keeps its pin
  // Tab ids are reused, so only a session that survived a restart gets its saved project back.
  if (live && works[id]) tab.work = projects.find(p => p.path === works[id]) || null;
  else if (works[id]) { delete works[id]; store.set('works', works); }
  if (kind === 'claude') relabel(tab);
  if (live && kind === 'claude' && !tab.work && pins[id]) workFromHistory(tab);
  // The pin follows every scroll, and every redraw (Claude Code reprinting the conversation under you).
  term.onScroll(() => syncPin(tab));
  term.onRender(() => syncPin(tab));
  placeTab(tab);
  // Fit the view on every size change (coalesced to one per frame) so the text never sits at a stale width;
  // the PTY resize is debounced separately above. A settle fit 150ms later catches fullscreen/maximize
  // animations whose last observer callback fired mid-transition. Hidden tabs are skipped (display:none
  // measures 0); activate() fits them when shown.
  let fitRaf, settleTimer;
  const fitNow = () => { if (el.classList.contains('active') && el.clientWidth > 0 && el.clientHeight > 0) safeFit(tab); };
  new ResizeObserver(() => {
    if (!fitRaf) fitRaf = requestAnimationFrame(() => { fitRaf = 0; fitNow(); });
    clearTimeout(settleTimer);
    settleTimer = setTimeout(fitNow, 150);
  }).observe(el);

  lastUsed[project.path] = Date.now();
  store.set('lastUsed', lastUsed);
  if (focus || !activeId) activate(id); else renderProjects();
  safeFit(tab);
  if (live) {
    if (kind === 'claude') tab.needsRepaint = true;
    window.deck.attach(id);
  } else await window.deck.spawn({ id, cwd: server?.cwd || project.path, project: project.path, cmd: server?.cmd, cols: term.cols, rows: term.rows, kind, job, meta: { path: project.path, name: project.name, kind, server } });
  saveSession();
  return tab;
}

// A job from Chalk (chalkApi in main.js): its own Claude tab, opened behind the one you're on.
async function openJob(job, dir) {
  while (restoring || !started) await new Promise(r => setTimeout(r, 100));
  const known = () => projects.find(p => normPath(p.path) === normPath(dir));
  if (!known()) await loadProjects();
  const t = await newTab(known() || { name: baseName(dir), path: dir, mtime: Date.now() }, 'claude', false, null, null, job);
  return t.id;
}

// Drag a tab sideways to reorder it, Chrome-style: the tab sticks to the cursor, the
// tabs it passes slide aside, and on release it glides into its slot. The DOM is only
// reordered at the end, so `tabs` follows the new order and Ctrl+Tab, Ctrl+1…9 and the
// saved session match what you see.
const SLIDE = 'transform 150ms cubic-bezier(0.2, 0, 0, 1)';
let tabSettling = false;
function draggable(tabEl) {
  tabEl.addEventListener('pointerdown', down => {
    if (down.button !== 0 || down.target.closest('.close') || tabSettling) return;
    const bar = $('#tabs');
    let dragging = false, others, from, to, w, startScroll, lastX = down.clientX, raf = 0;
    const left = el => el.offsetLeft, right = el => el.offsetLeft + el.offsetWidth;
    const begin = () => {
      dragging = true;
      const all = [...bar.children];
      from = to = all.indexOf(tabEl);
      others = all.filter(el => el !== tabEl);
      w = tabEl.offsetWidth;
      startScroll = bar.scrollLeft;
      for (const o of others) o.style.transition = SLIDE;
      tabEl.classList.add('dragging');
      document.body.style.cursor = 'grabbing';
    };
    const layout = () => {
      raf = 0;
      const first = bar.firstElementChild, last = bar.lastElementChild;
      let dx = lastX - down.clientX + bar.scrollLeft - startScroll;
      dx = Math.max(left(first) - left(tabEl), Math.min(right(last) - right(tabEl), dx));
      tabEl.style.transform = `translateX(${dx}px)`;
      // Slot = how many other tabs' centres the dragged tab's centre has passed.
      const centre = left(tabEl) + dx + w / 2;
      to = others.filter(o => left(o) + o.offsetWidth / 2 < centre).length;
      others.forEach((o, i) => {
        const idx = i < from ? i : i + 1; // index in the original order
        const shift = idx < from && idx >= to ? w : idx > from && idx <= to ? -w : 0;
        o.style.transform = shift ? `translateX(${shift}px)` : '';
      });
      // Near an edge, keep scrolling while the pointer is held there.
      const r = bar.getBoundingClientRect();
      const step = lastX < r.left + 30 ? -12 : lastX > r.right - 30 ? 12 : 0;
      if (step && dragging) {
        const before = bar.scrollLeft;
        bar.scrollLeft += step;
        if (bar.scrollLeft !== before) raf = requestAnimationFrame(layout);
      }
    };
    const move = e => {
      lastX = e.clientX;
      if (!dragging) {
        if (Math.abs(e.clientX - down.clientX) < 5) return;
        begin();
      }
      if (!raf) raf = requestAnimationFrame(layout);
    };
    // Listen on window, not the tab, so a fast drag never leaves the tab behind the cursor.
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      if (!dragging) return;
      dragging = false;
      cancelAnimationFrame(raf); raf = 0;
      document.body.style.cursor = '';
      // The click that ends a drag shouldn't count as a click on the tab.
      tabEl.addEventListener('click', e => e.stopImmediatePropagation(), { capture: true, once: true });
      // Glide into the slot: the left edge of the tab it lands before, or the right edge of the one it lands after.
      const target = to === from ? 0 : to < from ? left(others[to]) - left(tabEl) : right(others[to - 1]) - right(tabEl);
      tabSettling = true;
      tabEl.style.transition = SLIDE;
      tabEl.style.transform = `translateX(${target}px)`;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        tabSettling = false;
        // Reorder and drop every transform in one frame; positions already match, so nothing jumps.
        for (const el of [tabEl, ...others]) { el.style.transition = 'none'; el.style.transform = ''; }
        tabEl.classList.remove('dragging');
        if (to !== from) bar.insertBefore(tabEl, others[to]?.parentNode === bar ? others[to] : null);
        bar.offsetWidth; // flush before transitions come back
        for (const el of [tabEl, ...others]) el.style.transition = '';
        const order = [...bar.children];
        tabs.sort((a, b) => order.indexOf(a.tabEl) - order.indexOf(b.tabEl));
        saveSession();
      };
      tabEl.addEventListener('transitionend', function end(e) {
        if (e.target !== tabEl || e.propertyName !== 'transform') return;
        tabEl.removeEventListener('transitionend', end);
        finish();
      });
      setTimeout(finish, 200);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
}

function restart(t) {
  t.exited = false;
  t.tabEl.classList.remove('exited');
  t.term.reset();
  window.deck.spawn({ id: t.id, cwd: t.server?.cwd || t.project.path, project: t.project.path, cmd: t.server?.cmd, cols: t.term.cols, rows: t.term.rows, kind: t.kind, meta: { path: t.project.path, name: t.project.name, kind: t.kind, server: t.server } });
}

// Write a reattached session's output again, resizing the view wherever the terminal was resized back then (ConPTY
// announces each new size in its output: ESC [ 8 ; rows ; cols t), so the scrollback comes out as it was. Output
// that arrives meanwhile waits its turn.
function replay(t, data) {
  const parts = data.split(/(?=\x1b\[8;\d+;\d+t)/);
  if (t.replayQueue) { t.replayQueue.push(...parts); return; }
  t.replayQueue = parts;
  const next = () => {
    if (!t.replayQueue.length) return replayed(t);
    const part = t.replayQueue.shift(), size = /^\x1b\[8;(\d+);(\d+)t/.exec(part);
    if (size) t.term.resize(Math.max(2, Number(size[2])), Math.max(1, Number(size[1])));
    t.term.write(part, next);
  };
  next();
}
function replayed(t) {
  t.replaying = false;
  t.replayQueue = null;
  if (t.el.classList.contains('active')) safeFit(t);
  // A changed size makes the program redraw the screen the replay ends on.
  setTimeout(() => nudge(t), 300);
}
function nudge(t) {
  if (t.exited || !tabs.includes(t)) return;
  window.deck.resize(t.id, Math.max(20, t.term.cols - 1), t.term.rows);
  setTimeout(() => window.deck.resize(t.id, t.term.cols, t.term.rows), 200);
}

// Clear the screen and have Claude Code draw it again. Cleans up a garbled screen (stacked spinner frames,
// overlapping lines). Ctrl+Shift+L, and once for every session that comes back after a restart, the first time
// it's on screen. Only the screen: a resize makes it redraw just that, so wiping the scrollback too loses it for good.
function repaint(t) {
  if (!t?.term || t.exited || t.kind === 'file') return;
  if (t.replaying) { setTimeout(() => repaint(t), 300); return; }
  safeFit(t);
  t.term.write('\x1b[H\x1b[2J');
  nudge(t);
}

function safeFit(t) {
  if (t.replaying) return;
  try { t.fit.fit(); t.term.refresh(0, t.term.rows - 1); } catch {}
}

function activate(id) {
  // Each terminal tab remembers which preview tab it had in front, so coming back to it shows its page again
  // (not whatever another session of the same project brought forward meanwhile).
  const prev = activeTab();
  if (prev && prev.id !== id && pv.groups.has(prev.project.path)) prev.pvFront = pv.groups.get(prev.project.path).active;
  activeId = id;
  store.set('liveActive', id);
  for (const t of tabs) {
    const on = t.id === id;
    t.el.classList.toggle('active', on);
    t.tabEl.classList.toggle('active', on);
  }
  const t = activeTab();
  $('#empty').style.display = t ? 'none' : '';
  if (t) {
    if (t.state === 'done') setState(t, 'idle');
    requestAnimationFrame(() => { if (t.kind === 'file') { t.focus?.(); checkDisk(t); } else { safeFit(t); t.term.focus(); } });
    if (t.needsRepaint) { t.needsRepaint = false; setTimeout(() => repaint(t), 1200); }
    t.tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  $('#title-path').textContent = t ? t.project.path : '';
  window.deck.setActive(t?.project.path || '', t?.id || '');
  // A session that loaded a page while you were elsewhere: its own preview tab comes to the front now.
  const bring = t?.tabEl.classList.contains('pv-ready') && t.pvView;
  t?.tabEl.classList.remove('pv-ready');
  renderProjects();
  renderFileTree();
  showPreviewFor(t?.project || null);
  const own = t && groupFor(t.project).tabs.filter(v => pvOwner(v) === t.id).sort((a, b) => (b.usedAt || 0) - (a.usedAt || 0))[0];
  if (t?.pvTrimmed) { previewGo(t.project, t.pvTrimmed, { show: false, match: true, by: t }); return; }
  const back = bring || t?.pvFront || own;
  if (back && groupFor(t.project).tabs.includes(back) && groupFor(t.project).active !== back) selectPvTab(t.project, back);
}

function closeTab(id) {
  const i = tabs.findIndex(t => t.id === id);
  if (i < 0) return;
  if (tabs[i].dirty && !confirm(`Close ${tabs[i].tabEl.title || 'this file'} without saving?`)) return;
  const [t] = tabs.splice(i, 1);
  if (t.kind === 'file') clearInterval(t.timer); else { window.deck.kill(id); t.term.dispose(); }
  t.el.remove(); t.tabEl.remove();
  if (pins[id]) { delete pins[id]; store.set('pins', pins); }
  // Its session is gone: drop the preview tabs it opened in the background (never the one you're looking at).
  for (const [path, g] of pv.groups) {
    const p = t.project?.path === path ? t.project : projects.find(x => x.path === path) || (pv.project?.path === path ? pv.project : null);
    if (p) for (const v of g.tabs.filter(v => (v.owner === id) && v !== g.active)) closePvTab(p, v);
  }
  if (t.kind === 'server') serverStopped(t);
  if (activeId === id) activate(tabs[Math.min(i, tabs.length - 1)]?.id ?? null);
  else renderProjects();
  saveSession();
}

function cycle(dir) {
  if (!tabs.length) return;
  const i = tabs.findIndex(t => t.id === activeId);
  activate(tabs[(i + dir + tabs.length) % tabs.length].id);
}

function setFontSize(n) {
  fontSize = Math.max(8, Math.min(24, n));
  store.set('fontSize', fontSize);
  cssFontSize();
  for (const t of tabs) { if (t.kind === 'file') t.applyFont(); else { t.term.options.fontSize = fontSize; safeFit(t); } }
}

window.deck.onData((id, data) => {
  const t = tabs.find(x => x.id === id);
  if (!t) return;
  if (t.replaying) { replay(t, data); return; }
  t.term.write(data);
  if (t.kind !== 'file') sniffUrls(t, data);
});

// Claude's own hooks report each tab's turns (see hookSettings in main.js): a sent
// prompt makes the tab "working"; Claude stopping or asking for attention makes it
// "done" until you look at it.
function setState(t, state) {
  if (state === 'done' && t.id === activeId && document.hasFocus()) state = 'idle';
  t.state = state;
  t.tabEl.classList.toggle('working', state === 'working');
  t.tabEl.classList.toggle('done', state === 'done');
  renderProjects();
}
window.deck.onClaudeEvent((id, event) => {
  const t = tabs.find(x => x.id === id);
  if (t && !t.exited) {
    // About a minute after finishing, Claude Code also notifies that it's waiting for you. That's no news: it
    // brought the check mark back on tabs you had already looked at. Mid-turn notifications (a question, a permission) count.
    if (event !== 'notify' || t.midTurn) setState(t, event === 'prompt' ? 'working' : 'done');
    if (event !== 'notify') t.midTurn = event === 'prompt';
  }
  if (t && event === 'stop') previewMaybeStale(t.project);
});
const pins = store.get('pins', {});   // tab id -> last prompt, for tabs that reattach after an update restart
function setPin(t, text) {
  t.lastPrompt = text.replace(/<\/?pasted_content\b[^>]*>\n?/g, '').trim();   // Claude Code wraps what you paste in tags
  syncPin(t);
}
function showPin(t, text) {
  if (t.pinText === text) return;
  t.pinText = text;
  t.pin.querySelector('.txt').textContent = text;
  t.pin.classList.add('on');
  t.pin.classList.remove('open');
}
// At the bottom the pin is your last message. Scrolled up, it's the one the top line on screen belongs to: the
// nearest message at or above it, or the first message when you're above them all.
// Read from the terminal's own lines each time, since Claude Code reprints everything on a resize.
function syncPin(t) {
  if (t.kind !== 'claude') return;
  const buf = t.term.buffer.active;
  let text = null;
  if (buf.viewportY < buf.baseY) {
    for (let y = buf.viewportY; y >= 0 && !text; y--) text = messageAt(t.term, y);
    for (let y = buf.viewportY + 1; y < buf.length && !text; y++) text = messageAt(t.term, y);
  }
  text = text || t.lastPrompt;
  if (text) showPin(t, text);
}
// Claude Code draws your messages as a band of background colour across the whole row, "❯ " in front and the
// following rows indented by two (its input box has the ❯ but no band). The message starting on row y, or null.
function messageAt(term, y) {
  const buf = term.buffer.active, cols = term.cols;
  const band = l => {
    const a = l?.getCell(0), b = l?.getCell(cols - 1);
    return a && b && !a.isBgDefault() && a.getBgColor() === b.getBgColor() ? a.getBgColorMode() + ':' + a.getBgColor() : '';
  };
  const first = buf.getLine(y);
  if (first?.getCell(0)?.getChars() !== '❯') return null;
  const colour = band(first);
  if (!colour) return null;
  const rows = [first.translateToString(true).trimEnd()];
  for (let l; (l = buf.getLine(y + rows.length)) && band(l) === colour && l.getCell(0).getChars() !== '❯';) rows.push(l.translateToString(true).trimEnd());
  // A row that had room for the next row's first word ended in a line break of yours; otherwise it only wrapped.
  let text = rows[0].slice(2);
  for (let i = 1; i < rows.length; i++) {
    const next = rows[i].slice(2), word = next.split(' ')[0];
    text += (!next || !rows[i - 1].trim() || rows[i - 1].length + 1 + word.length <= cols - 2 ? '\n' : ' ') + next;
  }
  text = text.trim();
  return text && !notTyped(text) ? text : null;
}
window.deck.onPrompt((id, text) => {
  const t = tabs.find(x => x.id === id);
  if (!t || t.kind !== 'claude') return;
  setPin(t, text);
  pins[id] = text.slice(0, 20000);
  store.set('pins', pins);
});
// Where a Claude tab's tool calls land (PostToolUse hook). Each call is a vote for the project it touched; the
// tab takes another project's name once that one leads the last 12 votes, so a quick look elsewhere (saving a
// rule in frontend_god) doesn't rename it.
const works = store.get('works', {});   // tab id -> project path, for tabs that reattach after an update restart
// Once: drop the "alerts" names saved while borrowing its Playwright still counted as working there.
if (!store.get('worksCleaned', false)) {
  for (const id of Object.keys(works)) if (/[\\/]alerts$/i.test(works[id])) delete works[id];
  store.set('works', works);
  store.set('worksCleaned', true);
}
window.deck.onWorkdir(voteWork);
function voteWork(id, paths) {
  const t = tabs.find(x => x.id === id);
  if (!t || t.kind !== 'claude') return;
  const hit = paths.map(projectOfPath).find(Boolean);
  if (!hit) return;
  t.votes = [...(t.votes || []), hit.path].slice(-12);
  const count = p => t.votes.filter(v => v === p).length;
  const now = (t.work || t.project).path;
  if (hit.path === now || count(hit.path) < 2 || count(hit.path) <= count(now)) return;
  t.work = hit.path === t.project.path ? null : hit;
  if (t.work) works[id] = t.work.path; else delete works[id];
  store.set('works', works);
  relabel(t);
}
// A tab that came back without a saved project: count its session's past tool calls, as if they'd just happened.
async function workFromHistory(t) {
  const past = await window.deck.history(t.project.path, pins[t.id]);
  if (t.work || t.votes || !tabs.includes(t)) return;   // it has been working meanwhile: that's newer
  for (const paths of past) voteWork(t.id, paths);
}
window.addEventListener('focus', () => { const t = activeTab(); if (t?.state === 'done') setState(t, 'idle'); });
window.deck.onExit((id, code) => {
  const t = tabs.find(x => x.id === id);
  if (!t) return;
  t.exited = true;
  t.tabEl.classList.add('exited');
  setState(t, 'idle');
  if (t.kind === 'server') serverStopped(t);
  t.term.write(`\r\n\x1b[90m[exited${code ? ` with code ${code}` : ''}. Press Enter to start again, Ctrl+Shift+W to close.]\x1b[0m\r\n`);
});

// Open tabs come back (as fresh sessions) next time Deck starts.
function saveSession() {
  store.set('session', tabs.filter(t => t.kind === 'claude' || t.kind === 'shell').map(t => ({ path: t.project.path, kind: t.kind })));
  store.set('liveOrder', tabs.filter(t => t.kind !== 'file').map(t => t.id));
  store.set('liveActive', activeId);
}

// ---------- keys ----------

// Returns false for keys Deck handles itself, so the terminal never sees them.
function terminalKey(e, term) {
  if (e.type !== 'keydown') return true;
  if (e.ctrlKey && !e.shiftKey && e.key === 'c' && term.hasSelection()) {
    window.deck.writeClipboard(term.getSelection()); term.clearSelection(); return false;
  }
  // Ctrl+V: only keep xterm from sending ^V. The browser's own paste follows this keydown and xterm's paste
  // listener sends it; pasting here as well put everything in twice (dictation tools press Ctrl+V too).
  if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'v') return false;
  return !appKey(e);
}

function appKey(e) {
  const k = e.key.toLowerCase();
  const t = activeTab();
  // Focus on the preview's own bar (URL box, its tab strip): browser-style keys act on the preview's tabs.
  // (Keys pressed inside the page itself come through main.js as preview:key.) Ctrl+Tab stays Deck's.
  if (document.activeElement?.closest?.('#preview') && e.ctrlKey && !e.shiftKey && !e.altKey) {
    if (k === 't') { newPvTabUi(); return true; }
    if (k === 'w') { closePvTabUi(); return true; }
    if (e.key === 'PageDown' || e.key === 'PageUp') { cyclePvTab(e.key === 'PageUp' ? -1 : 1); return true; }
  }
  if (e.ctrlKey && !e.shiftKey && k === 'p') { openQuickOpen(); return true; }
  if (e.ctrlKey && !e.shiftKey && k === 's' && t?.kind === 'file') { saveFile(t); return true; }
  if (e.ctrlKey && e.shiftKey && k === 't') { if (t) newTab(t.project, 'claude'); else $('#search').focus(); return true; }
  if (e.ctrlKey && e.shiftKey && (e.code === 'Backquote')) { if (t) newTab(t.project, 'shell'); return true; }
  if (e.ctrlKey && e.shiftKey && k === 'w') { if (t) closeTab(t.id); return true; }
  if (e.ctrlKey && e.shiftKey && k === 'l') { repaint(t); return true; }
  if (e.ctrlKey && k === 'tab') { cycle(e.shiftKey ? -1 : 1); return true; }
  if (e.ctrlKey && !e.shiftKey && /^[1-9]$/.test(e.key)) { const x = tabs[+e.key - 1]; if (x) activate(x.id); return true; }
  if (e.ctrlKey && e.shiftKey && k === 'b') { setSidebar(!document.body.classList.contains('side-hidden')); return true; }
  if (e.ctrlKey && e.shiftKey && k === 'o') { openFolder(); return true; }
  if (e.ctrlKey && e.shiftKey && k === 'p') { setSidebar(false); $('#search').focus(); $('#search').select(); return true; }
  if (e.ctrlKey && (k === '=' || k === '+')) { setFontSize(fontSize + 1); return true; }
  if (e.ctrlKey && k === '-') { setFontSize(fontSize - 1); return true; }
  if (e.ctrlKey && k === '0') { setFontSize(14); return true; }
  if (e.ctrlKey && !e.shiftKey && e.key === '\\') { togglePreview(); return true; }
  if (e.key === 'F11') { setPreviewFull(!pv.full); return true; }
  if (e.key === 'Escape' && pv.full) { setPreviewFull(false); return true; }
  return false;
}

document.addEventListener('keydown', e => { if (appKey(e)) { e.preventDefault(); e.stopPropagation(); } }, true);
function setSidebar(hidden) {
  document.body.classList.toggle('side-hidden', hidden);
  store.set('sideHidden', hidden);
  requestAnimationFrame(() => { const t = activeTab(); if (t) safeFit(t); });
}
$('#toggle-side').onclick = () => setSidebar(!document.body.classList.contains('side-hidden'));
$('#new-tab').onclick = () => { const t = activeTab(); if (t) newTab(t.project, 'claude'); else $('#search').focus(); };
$('#new-shell').onclick = () => { const t = activeTab(); if (t) newTab(t.project, 'shell'); };
window.addEventListener('focus', () => { loadProjects(); renderFileTree(true); const t = activeTab(); if (t?.kind === 'file') checkDisk(t); });
$('#quick-open-btn').onclick = () => openQuickOpen();

// ---------- files: viewer/editor tabs, tree, quick open, clickable paths ----------

const baseName = p => p.split(/[\\/]/).pop();
const joinPath = (root, rel) => root.replace(/[\\/]+$/, '') + '\\' + rel.replace(/\//g, '\\');
const relPath = (root, file) => file.toLowerCase().startsWith(root.toLowerCase()) ? file.slice(root.length).replace(/^[\\/]+/, '').replace(/\\/g, '/') : file;
const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const recent = store.get('recentFiles', {});   // project path -> [relative files, newest first]

// Opens a file in its own tab (or jumps to the tab it is already in), optionally at a line.
async function openFile(project, file, line, col) {
  let t = tabs.find(x => x.kind === 'file' && x.filePath.toLowerCase() === file.toLowerCase());
  if (!t) t = await newFileTab(project, file);
  activate(t.id);
  if (line) requestAnimationFrame(() => gotoLine(t, line, col));
  const rel = relPath(project.path, file);
  recent[project.path] = [rel, ...(recent[project.path] || []).filter(x => x !== rel)].slice(0, 30);
  store.set('recentFiles', recent);
  return t;
}

async function newFileTab(project, file) {
  const id = `f${nextId++}`;
  const el = document.createElement('div');
  el.className = 'fileview';
  el.innerHTML = `<div class="fv-bar"><span class="fv-path"></span><button class="fv-reload" title="Reload from disk">Reload</button><button class="fv-save" title="Save (Ctrl+S)" disabled>Save</button></div>
    <div class="fv-note"><span></span><button>Reload</button></div><div class="fv-body"></div>`;
  $('#terminals').appendChild(el);
  el.querySelector('.fv-path').textContent = relPath(project.path, file);
  el.querySelector('.fv-path').title = file;

  const tabEl = document.createElement('div');
  tabEl.className = 'tab file';
  tabEl.innerHTML = `<span class="dot"></span><span class="label"></span><span class="kind"></span><button class="close" title="Close (Ctrl+Shift+W)">×</button>`;
  tabEl.querySelector('.label').textContent = baseName(file);
  tabEl.title = file;
  tabEl.onclick = () => activate(id);
  tabEl.onauxclick = e => { if (e.button === 1) closeTab(id); };
  tabEl.querySelector('.close').onclick = e => { e.stopPropagation(); closeTab(id); };
  draggable(tabEl);

  const t = { id, project, kind: 'file', filePath: file, el, tabEl, state: 'idle', dirty: false, saved: '', mtime: 0, ta: null };
  const note = el.querySelector('.fv-note');
  const saveBtn = el.querySelector('.fv-save');
  const setNote = text => { note.classList.toggle('show', !!text); note.querySelector('span').textContent = text || ''; };
  t.setDirty = d => { t.dirty = d; tabEl.classList.toggle('dirty', d); saveBtn.disabled = !d; };
  t.setNote = setNote;
  t.applyFont = () => {
    if (!t.ta) return;
    const lh = Math.round(fontSize * 1.5) + 'px';
    for (const n of [t.ta, t.gutter]) { n.style.fontSize = fontSize + 'px'; n.style.lineHeight = lh; }
  };
  t.focus = () => t.ta?.focus();
  saveBtn.onclick = () => saveFile(t);
  el.querySelector('.fv-reload').onclick = () => reloadFile(t, true);
  note.querySelector('button').onclick = () => reloadFile(t, true);
  placeTab(t);
  await loadInto(t, await window.deck.readFile(file));
  // Claude edits files constantly: a clean tab quietly follows the disk, a modified one asks first.
  t.timer = setInterval(() => { if (t.id === activeId && document.hasFocus()) checkDisk(t); }, 1500);
  return t;
}

// Fills the body of a file tab from what main.js read.
async function loadInto(t, data, keepView) {
  const body = t.el.querySelector('.fv-body');
  const view = keepView && t.ta ? { top: t.ta.scrollTop, left: t.ta.scrollLeft, a: t.ta.selectionStart, b: t.ta.selectionEnd } : null;
  body.innerHTML = '';
  t.ta = null;
  t.mtime = data.mtime || 0;
  const msg = text => { const d = document.createElement('div'); d.className = 'fv-msg'; d.textContent = text; body.appendChild(d); };
  if (data.error) return msg(`Can't open this file: ${data.error}`);
  if (data.image) { const img = document.createElement('img'); img.className = 'fv-image'; img.src = data.image; body.appendChild(img); return; }
  if (data.tooBig) return msg(`This file is ${(data.size / 1048576).toFixed(1)} MB, too big to open here.`);
  if (data.binary) return msg(`Binary file (${(data.size / 1024).toFixed(0)} KB). Nothing to show.`);

  const gutter = document.createElement('div');
  gutter.className = 'fv-gutter';
  const ta = document.createElement('textarea');
  ta.className = 'fv-text';
  ta.spellcheck = false;
  ta.wrap = 'off';
  ta.value = data.text;
  body.append(gutter, ta);
  t.ta = ta; t.gutter = gutter; t.saved = data.text;
  const numbers = () => {
    const n = ta.value.split('\n').length;
    if (t.lines === n) return;
    t.lines = n;
    gutter.textContent = Array.from({ length: n }, (_, i) => i + 1).join('\n');
    gutter.style.minWidth = `${String(n).length * 0.62 + 2.2}em`;
  };
  t.lines = 0; numbers();
  ta.addEventListener('input', () => { numbers(); t.setDirty(ta.value !== t.saved); });
  ta.addEventListener('scroll', () => { gutter.scrollTop = ta.scrollTop; });
  ta.addEventListener('keydown', e => {
    if (e.key === 'Tab' && !e.ctrlKey && !e.altKey) { e.preventDefault(); document.execCommand('insertText', false, '  '); }
  });
  t.applyFont();
  t.setDirty(false);
  t.setNote('');
  if (view) { ta.scrollTop = view.top; ta.scrollLeft = view.left; ta.setSelectionRange(Math.min(view.a, ta.value.length), Math.min(view.b, ta.value.length)); gutter.scrollTop = view.top; }
}

async function reloadFile(t, force) {
  const data = await window.deck.readFile(t.filePath);
  if (!force && !data.error && data.text === t.saved) { t.mtime = data.mtime; return; }
  await loadInto(t, data, true);
}

// Called while a file tab is on screen: follows changes on disk.
async function checkDisk(t) {
  if (t.kind !== 'file' || t.checking) return;
  t.checking = true;
  try {
    const m = await window.deck.statFile(t.filePath);
    if (m == null) { t.setNote('This file was deleted or moved on disk.'); return; }
    if (m === t.mtime) return;
    if (!t.dirty) await reloadFile(t, false);
    else t.setNote('This file changed on disk while you were editing it.');
  } finally { t.checking = false; }
}

async function saveFile(t) {
  if (!t.ta || !t.dirty) return;
  const m = await window.deck.statFile(t.filePath);
  if (m != null && m !== t.mtime && !confirm('This file changed on disk since you opened it. Overwrite it with your version?')) return;
  const text = t.ta.value;
  const res = await window.deck.writeFile(t.filePath, text);
  if (res.error) { t.setNote(`Couldn't save: ${res.error}`); return; }
  t.saved = text; t.mtime = res.mtime;
  t.setDirty(t.ta.value !== text);
  t.setNote('');
}

function gotoLine(t, line, col) {
  const ta = t.ta;
  if (!ta) return;
  const lines = ta.value.split('\n');
  const n = Math.max(1, Math.min(line, lines.length));
  let off = 0;
  for (let i = 0; i < n - 1; i++) off += lines[i].length + 1;
  const start = off + Math.max(0, Math.min((col || 1) - 1, lines[n - 1].length));
  ta.focus();
  ta.setSelectionRange(start, col ? start : off + lines[n - 1].length);
  const lh = Math.round(fontSize * 1.5);
  ta.scrollTop = Math.max(0, (n - 1) * lh - ta.clientHeight / 3);
  t.gutter.scrollTop = ta.scrollTop;
}

// ----- clickable paths in terminal output -----

const FILE_RE = /(?:[A-Za-z]:[\\/][^\s"'`<>|*?:()]+|(?:\.{1,2}[\\/])?[\w@.\-[\]()]+(?:[\\/][\w@.\-[\]()]+)+|\b[\w-]+\.(?:md|mdx|txt|json|jsonc|ts|tsx|mts|js|jsx|mjs|cjs|css|html|py|sql|ya?ml|toml|sh|ps1|csv|lock|env))(?::(\d+)(?::(\d+))?)?/g;
const resolved = new Map();   // "cwd|text" -> { at, file }
async function resolveLink(cwd, text) {
  const key = `${cwd}|${text}`;
  const hit = resolved.get(key);
  if (hit && Date.now() - hit.at < (hit.file ? 600000 : 5000)) return hit.file;
  const file = await window.deck.resolveFile(cwd, text);
  resolved.set(key, { at: Date.now(), file });
  return file;
}

function fileLinkProvider(term, project) {
  return {
    async provideLinks(y, cb) {
      const line = term.buffer.active.getLine(y - 1)?.translateToString(true);
      if (!line) return cb(undefined);
      const found = [];
      for (const m of line.matchAll(FILE_RE)) {
        const suffix = m[1] ? `:${m[1]}${m[2] ? ':' + m[2] : ''}` : '';
        let text = m[0].slice(0, m[0].length - suffix.length);
        if (!suffix) text = text.replace(/[.,;:)\]]+$/, '');
        if (!text || /^\d+(\.\d+)*$/.test(text)) continue;
        found.push({ text, at: m.index, len: text.length + suffix.length, line: m[1] && +m[1], col: m[2] && +m[2] });
      }
      const files = await Promise.all(found.map(f => resolveLink(project.path, f.text)));
      const links = [];
      found.forEach((f, i) => {
        if (!files[i]) return;
        links.push({
          range: { start: { x: f.at + 1, y }, end: { x: f.at + f.len, y } },
          text: line.slice(f.at, f.at + f.len),
          activate: () => openFile(project, files[i], f.line, f.col),
        });
      });
      cb(links.length ? links : undefined);
    },
  };
}

// ----- file tree (sidebar) -----

const treeOpen = new Set(store.get('treeOpen', []));
let treeRoot = null;
let treeBusy = false;

async function buildDir(dir, depth) {
  const frag = document.createDocumentFragment();
  const entries = await window.deck.listDir(dir);
  for (const e of entries) {
    const node = document.createElement('div');
    node.className = 'node' + (e.dir ? ' dir' : '');
    node.dataset.path = e.path;
    node.style.paddingLeft = `${14 + depth * 12}px`;
    node.innerHTML = `<span class="twist">${e.dir ? (treeOpen.has(e.path) ? '▾' : '▸') : ''}</span><span class="nm"></span>`;
    node.querySelector('.nm').textContent = e.name;
    node.title = e.path;
    frag.appendChild(node);
    if (e.dir) {
      const kids = document.createElement('div');
      frag.appendChild(kids);
      if (treeOpen.has(e.path)) kids.appendChild(await buildDir(e.path, depth + 1));
      node.onclick = async () => {
        if (treeOpen.has(e.path)) { treeOpen.delete(e.path); kids.innerHTML = ''; node.querySelector('.twist').textContent = '▸'; }
        else { treeOpen.add(e.path); node.querySelector('.twist').textContent = '▾'; kids.appendChild(await buildDir(e.path, depth + 1)); markTree(); }
        store.set('treeOpen', [...treeOpen]);
      };
    } else {
      node.onclick = () => { const t = activeTab(); if (t) openFile(t.project, e.path); };
    }
  }
  return frag;
}

function markTree() {
  const t = activeTab();
  for (const n of document.querySelectorAll('#filetree .node')) n.classList.toggle('open-file', !!t && t.kind === 'file' && n.dataset.path.toLowerCase() === t.filePath.toLowerCase());
}

async function renderFileTree(force) {
  const t = activeTab();
  const root = t?.project.path || null;
  $('#files-title').textContent = t ? `FILES · ${t.project.name.toUpperCase()}` : 'FILES';
  if (!root) { treeRoot = null; $('#filetree').innerHTML = ''; return; }
  if (root === treeRoot && !force) return markTree();
  if (treeBusy) return;
  treeBusy = true;
  try {
    const frag = await buildDir(root, 0);
    const box = $('#filetree');
    const top = root === treeRoot ? box.scrollTop : 0;
    box.innerHTML = '';
    box.appendChild(frag);
    box.scrollTop = top;
    treeRoot = root;
    markTree();
  } finally { treeBusy = false; }
  if (activeTab()?.project.path !== treeRoot) renderFileTree();
}

// ----- quick open (Ctrl+P) -----

const qo = { root: null, files: [], list: [], sel: 0, cache: {} };

// Subsequence match: every typed letter in order. Higher is better: a hit in the file name, at word starts, in a row.
function fuzzy(query, file) {
  const q = query.toLowerCase(), f = file.toLowerCase();
  const slash = f.lastIndexOf('/');
  let best = null;
  for (const from of [slash + 1, 0]) {
    let qi = 0, score = 0, run = 0, last = -2;
    const hits = [];
    for (let i = from; i < f.length && qi < q.length; i++) {
      if (f[i] !== q[qi]) { run = 0; continue; }
      const start = i === 0 || /[\/._\-\s]/.test(f[i - 1]);
      run = last === i - 1 ? run + 1 : 0;
      score += 1 + run * 2 + (start ? 3 : 0) + (i >= slash + 1 ? 2 : 0);
      hits.push(i); last = i; qi++;
    }
    if (qi === q.length) { score -= file.length * 0.02; if (!best || score > best.score) best = { score, hits }; }
  }
  return best;
}

function highlight(text, hits, offset) {
  let out = '';
  for (let i = 0; i < text.length; i++) out += hits.has(i + offset) ? `<mark>${esc(text[i])}</mark>` : esc(text[i]);
  return out;
}

function renderQuickOpen() {
  const raw = $('#qo-input').value.trim();
  const m = /^(.*?)(?::(\d+))?$/.exec(raw);
  const q = (m[1] || '').trim();
  let list;
  if (!q) {
    const rec = (recent[qo.root] || []).filter(f => qo.files.includes(f));
    list = [...rec, ...qo.files.filter(f => !rec.includes(f))].slice(0, 40).map(file => ({ file, hits: new Set() }));
  } else {
    list = [];
    for (const file of qo.files) { const r = fuzzy(q, file); if (r) list.push({ file, score: r.score, hits: new Set(r.hits) }); }
    list.sort((a, b) => b.score - a.score);
    list = list.slice(0, 40);
  }
  qo.list = list;
  qo.line = m[2] ? +m[2] : null;
  qo.sel = Math.min(qo.sel, Math.max(0, list.length - 1));
  const ul = $('#qo-list');
  ul.innerHTML = '';
  if (!list.length) { ul.innerHTML = `<li class="none">${qo.files.length ? 'No matching files' : 'Loading files…'}</li>`; return; }
  list.forEach((it, i) => {
    const li = document.createElement('li');
    if (i === qo.sel) li.className = 'sel';
    const slash = it.file.lastIndexOf('/');
    li.innerHTML = `<span class="base">${highlight(it.file.slice(slash + 1), it.hits, slash + 1)}</span><span class="dir">${highlight(it.file.slice(0, slash + 1), it.hits, 0)}</span>`;
    li.onclick = () => chooseQuickOpen(i);
    ul.appendChild(li);
  });
  ul.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}

async function openQuickOpen() {
  const t = activeTab();
  if (!t) return;
  qo.root = t.project.path; qo.project = t.project;
  qo.files = qo.cache[qo.root] || [];
  qo.sel = 0;
  $('#quickopen').hidden = false;
  $('#qo-input').value = '';
  $('#qo-input').focus();
  renderQuickOpen();
  const root = qo.root;
  const files = await window.deck.listFiles(root);   // fresh every time: Claude adds files all day
  qo.cache[root] = files;
  if (root === qo.root && !$('#quickopen').hidden) { qo.files = files; renderQuickOpen(); }
}

function closeQuickOpen() {
  $('#quickopen').hidden = true;
  const t = activeTab();
  if (t?.kind === 'file') t.focus?.(); else t?.term.focus();
}

function chooseQuickOpen(i) {
  const it = qo.list[i];
  if (!it) return;
  const line = qo.line;
  const project = qo.project;
  $('#quickopen').hidden = true;
  openFile(project, joinPath(qo.root, it.file), line);
}

$('#qo-input').addEventListener('input', () => { qo.sel = 0; renderQuickOpen(); });
$('#qo-input').addEventListener('keydown', e => {
  if (e.key === 'ArrowDown') { qo.sel = Math.min(qo.sel + 1, qo.list.length - 1); renderQuickOpen(); e.preventDefault(); }
  else if (e.key === 'ArrowUp') { qo.sel = Math.max(qo.sel - 1, 0); renderQuickOpen(); e.preventDefault(); }
  else if (e.key === 'Enter') { chooseQuickOpen(qo.sel); e.preventDefault(); }
  else if (e.key === 'Escape') { closeQuickOpen(); e.preventDefault(); }
});
$('#quickopen').addEventListener('mousedown', e => { if (e.target.id === 'quickopen') closeQuickOpen(); });


// ---------- preview: the app you're building, beside the terminal ----------
// One live page per project (kept alive while you switch tabs), opened by: a URL a dev server prints, the
// Start button (runs the project's dev script in a server tab), the URL bar, or Claude calling $DECK_PREVIEW.

const pv = {
  open: store.get('previewOpen', false),
  // The preview's share of the work area (0..1), not pixels: a fixed pixel width made every window shrink
  // (un-maximize, snap, leaving fullscreen) come out of the terminal alone, squeezing it to ~38 columns, and
  // Claude Code hard-wraps whatever it prints at that width, so the transcript stayed garbled after.
  share: store.get('previewShare', 0) || (store.get('previewWidth', 0) / (window.innerWidth || 1)) || 0,
  urls: store.get('previewUrls', {}),       // project path -> URL of the tab in front (also read for pre-tabs saves)
  saved: store.get('previewTabs', {}),      // project path -> { urls: [...], active: index }: its preview tabs
  phone: store.get('previewPhone', {}),
  screens: store.get('previewScreens', {}), // project path -> [{ label, url, mode }]: the row picker under the page     // project path -> true when shown at phone width, else PC (1280px, scaled)
  full: false,                              // preview filling the whole window
  groups: new Map(),                        // project path -> { tabs: [view], active: view }
  seen: new Map(),                          // project path -> Set of local URLs seen in its terminals
  project: null,
};
// A view is one preview tab: { key, url, title, box, wv, ready, wcId, failed, stale }. Its webview is made the
// first time it's shown or navigated, then kept (hidden) while other tabs are in front, so switching never reloads.
let pvKey = 1;
const LOCAL_URL = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d{2,5})?(?:\/[^\s'"`<>)\]]*)?/g;
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

function normUrl(raw) {
  let u = String(raw || '').trim();
  if (!u) return '';
  if (/^[a-z]:[\\/]/i.test(u)) return 'file:///' + u.replace(/\\/g, '/');
  if (!/^[a-z][\w+.-]*:/i.test(u)) u = (/^(localhost|127\.|\[::1\]|[\w.-]+:\d+)/i.test(u) ? 'http://' : 'https://') + u;
  return u.replace('://0.0.0.0', '://localhost');
}
const newView = url => ({ key: pvKey++, url: url || '', title: '', box: null, wv: null, ready: false, failed: null, stale: false });
// This project's tabs, restored from the last run (lazily: a tab only loads once you look at it).
const liveIds = new Set();   // sessions that survived the restart, so their saved preview tabs are still theirs
function groupFor(p) {
  let g = pv.groups.get(p.path);
  if (g) return g;
  const saved = pv.saved[p.path] || (pv.urls[p.path] ? { urls: [pv.urls[p.path]], active: 0 } : null);
  const all = (saved?.urls || []).map((url, i) => Object.assign(newView(url), {
    user: !!saved.user?.[i], owner: liveIds.has(saved.owners?.[i]) ? saved.owners[i] : '' }));
  const front = all[Math.min(Math.max(saved?.active || 0, 0), all.length - 1)];
  // Leftovers of sessions that are gone stay gone: only your own tabs, live sessions' tabs and the front one return.
  const list = all.filter(v => v === front || v.user || v.owner);
  if (!list.length) list.push(newView(''));
  g = { tabs: list, active: front || list[0] };
  pv.groups.set(p.path, g);
  // Restored local pages whose server has since stopped are just dead tabs: drop them.
  for (const v of list) if (isLocalUrl(v.url)) window.deck.previewAlive(v.url).then(up => { if (!up && !serverRunning(p) && g.tabs.includes(v)) closePvTab(p, v); });
  return g;
}
const isLocalUrl = u => /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(:\d+)?(\/|$|\?)/i.test(u || '');
const serverRunning = p => tabs.some(t => t.kind === 'server' && t.project.path === p.path && !t.exited);
const pvFor = p => groupFor(p).active;
const pvOnScreen = p => pv.project?.path === p.path;
function savePvTabs(p) {
  const g = pv.groups.get(p.path);
  if (!g) return;
  const kept = g.tabs.filter(v => v.url);
  if (kept.length) {
    pv.saved[p.path] = { urls: kept.map(v => v.url), user: kept.map(v => !!v.user), owners: kept.map(v => v.owner || ''), active: Math.max(0, kept.indexOf(g.active)) };
    pv.urls[p.path] = g.active.url || kept[0].url;
  } else { delete pv.saved[p.path]; delete pv.urls[p.path]; }
  store.set('previewTabs', pv.saved);
  store.set('previewUrls', pv.urls);
}
const sameDoc = (a, b) => {
  try {
    const x = new URL(a), y = new URL(b);
    return x.origin === y.origin && x.pathname.replace(/\/+$/, '') === y.pathname.replace(/\/+$/, '');
  } catch { return false; }
};
function tabLabel(v) {
  if (v.title) return v.title;
  if (!v.url) return 'New tab';
  try {
    const u = new URL(v.url);
    return u.protocol === 'file:' ? decodeURIComponent(u.pathname.split('/').pop()) : u.host + (u.pathname === '/' ? '' : u.pathname);
  } catch { return v.url; }
}

function layoutPreview() {
  const on = pv.open && !!pv.project;
  $('#preview').hidden = !on;
  $('#splitter').hidden = !on;
  $('#toggle-preview').classList.toggle('on', on);
  if (on) {
    const total = $('#work').clientWidth || window.innerWidth;
    const w = Math.round(Math.max(320, Math.min(total * (pv.share || 0.48), total - 480)));
    $('#preview').style.width = w + 'px';
  }
  requestAnimationFrame(() => { fitViewport(); const t = activeTab(); if (t && t.kind !== 'file') safeFit(t); });
}

function setPreviewOpen(open) {
  pv.open = open;
  store.set('previewOpen', open);
  layoutPreview();
  if (open && pv.project) renderPreview();
}
function togglePreview() { setPreviewOpen(!pv.open); }

// Only the front tab of the project on screen is visible; every other webview stays alive, hidden.
function showBoxes() {
  for (const [path, g] of pv.groups) for (const v of g.tabs) if (v.box) v.box.hidden = !pv.project || path !== pv.project.path || v !== g.active;
}
function showPreviewFor(project) {
  pv.project = project;
  showBoxes();
  layoutPreview();
  if (project) renderPreview();
}

// Makes the tab's webview (the first time it's needed) and starts loading its URL.
function ensureView(project, v) {
  if (v.wv || !v.url) return;
  const box = document.createElement('div');
  box.className = 'pv-box';
  const wv = document.createElement('webview');
  wv.setAttribute('partition', 'persist:preview');
  wv.setAttribute('allowpopups', '');
  box.appendChild(wv);
  $('#pv-stage').appendChild(box);
  Object.assign(v, { box, wv, ready: false, failed: null });
  const g = groupFor(project);
  const inFront = () => pvOnScreen(project) && g.active === v;
  const nav = e => {
    if (e.isMainFrame === false) return;
    v.url = e.url; v.failed = null;
    savePvTabs(project);
    if (pvOnScreen(project)) renderPreview();
  };
  wv.addEventListener('did-navigate', nav);
  wv.addEventListener('did-navigate-in-page', nav);
  wv.addEventListener('page-title-updated', e => { v.title = e.title || ''; if (pvOnScreen(project)) renderPvTabs(project); });
  wv.addEventListener('dom-ready', () => {
    v.ready = true;
    v.wcId = wv.getWebContentsId();
    if (g.active === v) window.deck.previewAttached(project.path, v.wcId);
    if (v.owner) window.deck.previewOwned(v.owner, v.wcId);
    if (pvOnScreen(project)) renderPreview();
  });
  wv.addEventListener('did-fail-load', e => {
    if (!e.isMainFrame || e.errorCode === -3) return;   // -3: aborted by a newer navigation
    v.failed = { url: e.validatedURL, why: e.errorDescription, code: e.errorCode };
    // Nothing listening at a local address and no dev server of this project starting: the page is gone, so is
    // the tab (an empty pane beats a "Nothing is running" tab nobody asked for).
    if (e.errorCode === -102 && isLocalUrl(e.validatedURL) && !serverRunning(project)) { closePvTab(project, v); return; }
    if (pvOnScreen(project)) renderPreview();
    // A dev server that is still starting: keep trying for a bit.
    if (e.errorCode === -102 && (v.retries = (v.retries || 0) + 1) < 40) setTimeout(() => { if (v.failed) wv.loadURL(v.failed.url).catch(() => {}); }, 1500);
  });
  wv.addEventListener('did-start-loading', () => { if (inFront()) $('#pv-reload').classList.add('busy'); });
  wv.addEventListener('did-stop-loading', () => { if (inFront()) $('#pv-reload').classList.remove('busy'); });
  box.hidden = !inFront();
  wv.src = v.url;
  fitViewport();
}

// Brings one of a project's tabs to the front (visible only if that project is on screen). Never reloads it.
function selectPvTab(project, v) {
  const g = groupFor(project);
  if (!g.tabs.includes(v)) return;
  g.active = v;
  if (v.url && !v.wv) ensureView(project, v);
  window.deck.previewAttached(project.path, v.ready ? v.wcId : 0);   // /shot and /console follow the front tab
  showBoxes();
  savePvTabs(project);
  if (pvOnScreen(project)) {
    let loading = false;
    try { loading = !!(v.ready && v.wv.isLoading()); } catch {}
    $('#pv-reload').classList.toggle('busy', loading);
    $('#pv-url').value = v.url;   // even while the URL box has focus (Ctrl+W / Ctrl+PgDn from it)
    renderPreview();
  }
}
function addPvTab(project, url = '') {
  const g = groupFor(project);
  const v = newView(url);
  g.tabs.splice(g.tabs.indexOf(g.active) + 1, 0, v);
  return v;
}
// Closing the last tab leaves one empty tab.
function closePvTab(project, v) {
  const g = groupFor(project);
  const i = g.tabs.indexOf(v);
  if (i < 0) return;
  g.tabs.splice(i, 1);
  v.box?.remove();
  if (!g.tabs.length) g.tabs.push(newView(''));
  if (g.active === v) selectPvTab(project, g.tabs[Math.min(i, g.tabs.length - 1)]);
  else { savePvTabs(project); if (pvOnScreen(project)) renderPreview(); }
}
function newPvTabUi() {
  const p = pv.project;
  if (!p) return;
  if (!pv.open) setPreviewOpen(true);
  selectPvTab(p, addPvTab(p));
  requestAnimationFrame(() => $('#pv-url').focus());
}
function closePvTabUi() { const p = pv.project; if (p && pv.open) closePvTab(p, pvFor(p)); }
function cyclePvTab(dir) {
  const p = pv.project;
  if (!p || !pv.open) return;
  const g = groupFor(p);
  selectPvTab(p, g.tabs[(g.tabs.indexOf(g.active) + dir + g.tabs.length) % g.tabs.length]);
}

// Navigates a project's preview: by default the tab in front. newTab opens a fresh tab for the URL; match
// reuses a tab already showing that page (same origin + path), bringing it to the front and loading the URL again.
// quiet: the terminal tab of a session that isn't on screen. Its page goes into a preview tab it owns (reused
// on its next call) and the tab in front is never navigated or switched; you see it when you go to that session.
// Claude's tabs never pile up: one per session, PV_MAX per project, and no page twice in the background. Tabs you
// opened yourself (v.user: a URL you typed in a tab of your own) don't count and are never reused or closed here.
const PV_MAX = 3;
const pvOwner = v => v?.owner || '';
function trimPvTabs(project, keep) {
  const g = groupFor(project);
  // Another session's page: going to that session opens it again (see activate).
  const drop = x => { const t = tabs.find(t => t.id === x.owner); if (t && x.owner !== keep.owner) t.pvTrimmed = x.url; closePvTab(project, x); };
  const spare = () => g.tabs.filter(x => x !== keep && x !== g.active && !x.user && x.url);
  for (const x of spare()) if (x.url === keep.url || (keep.owner && x.owner === keep.owner)) drop(x);
  const over = g.tabs.filter(x => !x.user && x.url).length - PV_MAX;
  if (over > 0) for (const x of spare().sort((a, b) => (a.usedAt || 0) - (b.usedAt || 0)).slice(0, over)) drop(x);
}

function previewGo(project, raw, { show = true, newTab = false, match = false, quiet = null, by = null } = {}) {
  const url = normUrl(raw);
  if (!url) return;
  const g = groupFor(project);
  const who = quiet || by;
  let v;
  if (who) {
    who.pvTrimmed = null;
    // The page you're looking at, wanted by a session in the background: no second copy, just offer a reload.
    if (quiet && g.active.url === url) {
      g.active.stale = true; quiet.pvView = g.active;
      if (g.active.ready) window.deck.previewOwned(quiet.id, g.active.wcId);
      if (pvOnScreen(project)) renderPreview();
      return;
    }
    // A session never loads its page over a tab another live session put there (sessions in one folder often build
    // different apps), over a tab of yours, or, from the background, over the one in front.
    const theirs = x => pvOwner(x) && pvOwner(x) !== who.id && tabs.some(t => t.id === pvOwner(x));
    const free = x => !(quiet && x === g.active) && !theirs(x);
    v = (match && g.tabs.find(x => free(x) && x.url && sameDoc(x.url, url))) ||
      g.tabs.find(x => free(x) && x.owner === who.id) ||
      (free(g.active) && !g.active.user ? g.active : null) || addPvTab(project);
    if (!v.user) v.owner = who.id;
    who.pvView = v;
  } else v = newTab && g.active.url ? addPvTab(project) : g.active;   // an empty tab in front takes it instead
  v.url = url; v.stale = false; v.retries = 0; v.failed = null; v.usedAt = Date.now();
  if (!v.wv) ensureView(project, v);
  else if (v.ready) v.wv.loadURL(url).catch(() => {}); else v.wv.src = url;
  if (quiet) {
    if (v.ready) window.deck.previewOwned(quiet.id, v.wcId);
    trimPvTabs(project, v);
    savePvTabs(project);
    if (pvOnScreen(project)) renderPvTabs(project);
    return v;
  }
  if (by && v.ready) window.deck.previewOwned(by.id, v.wcId);   // its /shot and /console follow its own page
  if (g.active !== v) selectPvTab(project, v); else savePvTabs(project);
  trimPvTabs(project, v);
  if (show && !pv.open) setPreviewOpen(true);
  if (pvOnScreen(project)) renderPreview();
  return v;
}

// The strip of this project's preview tabs, above the URL bar.
function renderPvTabs(p) {
  const g = groupFor(p);
  const strip = $('#pv-tabs');
  strip.innerHTML = '';
  for (const v of g.tabs) {
    const el = document.createElement('div');
    el.className = 'pv-tab' + (v === g.active ? ' active' : '');
    el.innerHTML = '<span class="label"></span><button class="close" title="Close tab (Ctrl+W)">×</button>';
    el.querySelector('.label').textContent = tabLabel(v);
    el.title = v.url ? (v.title ? `${v.title}\n${v.url}` : v.url) : 'New tab';
    el.onclick = () => selectPvTab(p, v);
    el.onmousedown = e => { if (e.button === 1) e.preventDefault(); };   // no autoscroll on middle-click
    el.onauxclick = e => { if (e.button === 1) closePvTab(p, v); };
    el.querySelector('.close').onclick = e => { e.stopPropagation(); closePvTab(p, v); };
    strip.appendChild(el);
  }
  const add = document.createElement('button');
  add.className = 'pv-add';
  add.title = 'New preview tab (Ctrl+T)';
  add.textContent = '+';
  add.onclick = newPvTabUi;
  strip.appendChild(add);
  strip.querySelector('.pv-tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

async function renderPreview() {
  const p = pv.project;
  if (!p || !pv.open) return;
  const v = pvFor(p);
  // Coming back to a project whose front tab isn't loaded yet in this run: load it now.
  if (v.url && !v.wv) { ensureView(p, v); window.deck.previewAttached(p.path, 0); }
  renderPvTabs(p);
  renderScreens(p);
  const phone = !!pv.phone[p.path];
  $('#pv-stage').classList.toggle('phone', phone);
  $('#pv-stage').classList.toggle('pc', !phone);
  for (const b of document.querySelectorAll('#pv-mode button')) b.classList.toggle('on', (b.dataset.mode === 'phone') === phone);
  fitViewport();
  if (document.activeElement !== $('#pv-url')) $('#pv-url').value = v?.url || '';
  $('#pv-back').disabled = !v?.ready || !v.wv.canGoBack();
  $('#pv-fwd').disabled = !v?.ready || !v.wv.canGoForward();
  $('#pv-reload').classList.toggle('stale', !!v?.stale);
  $('#pv-reload').title = v?.stale ? 'Claude finished. Reload to see the latest (Ctrl+R)' : 'Reload (Ctrl+R)';
  const seen = [...(pv.seen.get(p.path) || [])];
  $('#pv-seen').innerHTML = seen.map(u => `<option value="${esc(u)}">`).join('');
  const note = $('#pv-note');
  const server = tabs.find(t => t.kind === 'server' && t.project.path === p.path && !t.exited);
  if (v?.failed) {
    note.hidden = false;
    note.innerHTML = `<span></span>${server ? '' : '<button data-act="start">Start dev server</button>'}<button data-act="retry">Retry</button>`;
    note.querySelector('span').textContent = v.failed.code === -102
      ? `Nothing is running at ${new URL(v.failed.url).host}${server ? ' yet. The server is starting…' : '.'}`
      : `Couldn't load ${v.failed.url}: ${v.failed.why}`;
  } else note.hidden = true;
  const empty = !v.wv;
  $('#pv-empty').hidden = !empty;
  if (empty) {
    const dev = await detectFor(p);
    if (pv.project !== p || pvFor(p) !== v) return;
    const btn = $('#pv-start');
    btn.hidden = !dev || !!server;
    if (dev) btn.innerHTML = `<span class="play">▶</span> ${dev.file ? 'Open' : 'Start'} <code></code>`, btn.querySelector('code').textContent = dev.label;
    $('#pv-found').innerHTML = '';
    for (const u of seen.slice(-5).reverse()) {
      const b = document.createElement('button');
      b.className = 'found'; b.textContent = u;
      b.onclick = () => previewGo(p, u);
      $('#pv-found').appendChild(b);
    }
    if (server) $('#pv-found').insertAdjacentHTML('afterbegin', '<div class="waiting">Dev server starting… the page opens when it prints its URL.</div>');
  }
}

const detected = new Map();
async function detectFor(p) {
  if (!detected.has(p.path)) detected.set(p.path, await window.deck.detectDev(p.path));
  return detected.get(p.path);
}

async function startServer(p) {
  const dev = await detectFor(p);
  if (!dev) return;
  if (dev.file) return previewGo(p, dev.file);
  const running = tabs.find(t => t.kind === 'server' && t.project.path === p.path && !t.exited);
  if (running) return;
  // Opened in the background (newTab with focus=false), so the tab you're on stays put. No "switch back"
  // after the await: by then you may have clicked another tab, and it would yank you away from it.
  await newTab(p, 'server', false, dev);
  setPreviewOpen(true);
}
function serverStopped(t) { if (pv.project?.path === t.project.path) renderPreview(); }

// Local URLs printed in any terminal of a project become suggestions; the first one a server or shell
// prints opens automatically when the preview has nothing loaded (or is showing a dead page).
function sniffUrls(t, data) {
  t.tail = (t.tail + data.replace(ANSI, '')).slice(-600);
  const found = t.tail.match(LOCAL_URL);
  if (!found) return;
  const set = pv.seen.get(t.project.path) || new Set();
  pv.seen.set(t.project.path, set);
  let fresh = null;
  for (let u of found) {
    u = normUrl(u.replace(/[.,;:]+$/, ''));
    if (!/:\d+/.test(u) || set.has(u)) continue;
    set.add(u); fresh = fresh || u;
  }
  t.tail = t.tail.slice(-80);   // don't match the same text twice
  if (!fresh) return;
  const v = pvFor(t.project);
  if ((t.kind === 'server' || t.kind === 'shell') && (!v.wv || v.failed)) previewGo(t.project, fresh, { show: t.kind === 'server' || pv.open });
  else if (pv.project?.path === t.project.path) renderPreview();
}

// Claude finished a turn: mark reload (dev servers with hot reload already updated the page).
function previewMaybeStale(project) {
  const v = pvFor(project);
  if (!v.wv) return;
  v.stale = true;
  if (pv.project?.path === project.path) renderPreview();
}

// Claude's /preview: a tab already showing that page is reused (and reloaded); otherwise the front tab
// navigates, unless that one is yours or another session's (see previewGo).
window.deck.onPreviewOpen((id, url, opts = {}) => {
  const t = tabs.find(x => x.id === id);
  const p = t?.project || pv.project;
  if (!p) return;
  const how = { match: !opts.newtab };   // newtab=1 only skips the same-page match: a session still has one tab
  // Never switch tabs for this: background Claude sessions call it all the time, often in the same project
  // as the tab you're looking at. A session that isn't on screen loads its page into its own preview tab and
  // its terminal tab gets a marker; going to that tab brings its page to the front.
  if (t && activeTab() && t.id !== activeId) {
    if (url) { previewGo(p, url, { ...how, show: false, quiet: t }); t.tabEl.classList.add('pv-ready'); }
    return;
  }
  if (activeTab() && activeTab().project.path !== p.path) {
    if (url) previewGo(p, url, { ...how, show: false, by: t });
    return;
  }
  if (url) previewGo(p, url, { ...how, by: t }); else { setPreviewOpen(true); showPreviewFor(p); }
});

// The row picker: the screens Claude registered for this project (/screens), one button each, under the page.
// The one whose URL is in the front tab is lit. Clicking (or Alt+1..9) loads it in the front tab.
// Rows are kept per session: two sessions in one folder building different apps each get their own row,
// shown while you're on that session. pv.screens (per folder) is the fallback, and what survives a restart.
const sessScreens = new Map();   // terminal tab id -> [{ label, url, mode }]
// A row only shows under a page from the same site (origin): a row for localhost:4810 never sits under a
// localhost:4111 tab. Of the rows that fit, the active session's wins, then the front tab owner's, then any.
const originOf = u => { try { const o = new URL(normUrl(u)).origin; return o === 'null' ? normUrl(u).replace(/[^/]*$/, '') : o; } catch { return ''; } };
function screensFor(p) {
  const v = pvFor(p), front = originOf(v.url);
  const fits = l => !!l?.length && (!front || l.some(s => originOf(s.url) === front));
  const t = activeTab(), o = pvOwner(v), here = tabs.filter(x => x.project.path === p.path && sessScreens.has(x.id));
  const cands = [];
  if (t && t.project.path === p.path && sessScreens.has(t.id)) cands.push(sessScreens.get(t.id));
  if (o && sessScreens.has(o)) cands.push(sessScreens.get(o));
  for (const x of here) cands.push(sessScreens.get(x.id));
  // The saved per-folder row only when no live session here has its own (e.g. right after a restart).
  if (!here.length) cands.push(pv.screens[p.path]);
  return cands.find(fits) || [];
}
function renderScreens(p) {
  const bar = $('#pv-screens');
  const list = screensFor(p);
  bar.hidden = !list.length;
  if (!list.length) { bar.innerHTML = ''; return; }
  const cur = pvFor(p).url;
  bar.innerHTML = '';
  list.forEach((s, i) => {
    const b = document.createElement('button');
    const on = normUrl(s.url) === cur;
    b.className = 'pv-screen' + (on ? ' on' : '');
    b.title = `${s.label}${i < 9 ? `  (Alt+${i + 1})` : ''}\n${s.url}`;
    b.innerHTML = `<i>${i + 1}</i><span></span>${s.mode === 'phone' ? '<em>phone</em>' : ''}`;
    b.querySelector('span').textContent = s.label;
    b.onclick = () => pickScreen(p, i);
    bar.appendChild(b);
    if (on) requestAnimationFrame(() => b.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
  });
  const x = document.createElement('button');
  x.className = 'pv-screens-x'; x.title = 'Remove this row'; x.textContent = '×';
  x.onclick = () => { const t = activeTab(); if (t) sessScreens.delete(t.id); delete pv.screens[p.path]; store.set('previewScreens', pv.screens); renderPreview(); };
  bar.appendChild(x);
}
function pickScreen(p, i, by = null) {
  const list = by && sessScreens.has(by.id) ? sessScreens.get(by.id) : screensFor(p);
  const s = list[i];
  if (!s) return;
  if (s.mode) { pv.phone[p.path] = s.mode === 'phone'; store.set('previewPhone', pv.phone); }
  // Into the tab of the session the row belongs to, never over another session's page.
  const owner = by || tabs.find(t => sessScreens.get(t.id) === list) || null;
  previewGo(p, s.url, owner ? { by: owner } : {});
}
window.deck.onPreviewScreens((id, list) => {
  const t = tabs.find(x => x.id === id);
  const p = t?.project || pv.project;
  if (!p) return;
  if (list.length) pv.screens[p.path] = list; else delete pv.screens[p.path];
  if (t) { if (list.length) sessScreens.set(t.id, list); else sessScreens.delete(t.id); }
  store.set('previewScreens', pv.screens);
  // Same rule as /preview: a session that isn't on screen never pulls the pane over to its project.
  // It still gets its first screen loaded into its own tab, waiting for when you go to it.
  if (!list.length) { if (pvOnScreen(p)) renderPreview(); return; }
  if ((!t || !activeTab() || t.id === activeId) && (!activeTab() || activeTab().project.path === p.path)) pickScreen(p, 0, t);
  else if (t) { previewGo(p, list[0].url, { show: false, quiet: t }); t.tabEl.classList.add('pv-ready'); }
  if (pvOnScreen(p)) renderPreview();
});

// Claude's /tabs and /close (main.js calls this): list or close the preview tabs of the calling session's project.
// close takes n (1-based, as /tabs numbers them), url (same page), mine=1 (every tab this session opened) or all=1.
window.pvApi = (id, cmd, q = {}) => {
  const t = tabs.find(x => x.id === id);
  const p = t?.project || pv.project;
  if (!p) return { error: 'No project is open for this session.' };
  const g = groupFor(p);
  const list = () => g.tabs.map((v, i) => `${i + 1}${v === g.active ? ' [front]' : ''}${v.owner === id ? ' [yours]' : ''}  ${v.url || '(empty)'}`).join('\n');
  if (cmd === 'tabs') return { text: list() };
  let pick;
  if (/^(1|true|yes)$/i.test(q.all || '')) pick = [...g.tabs];
  else if (/^(1|true|yes)$/i.test(q.mine || '')) pick = g.tabs.filter(v => v.owner === id);
  else if (q.n) pick = String(q.n).split(',').map(n => g.tabs[Number(n) - 1]).filter(Boolean);
  else if (q.url) { const u = normUrl(q.url); pick = g.tabs.filter(v => v.url && (v.url === u || sameDoc(v.url, u))); }
  else return { error: 'Say which: /close?n=2 (numbers from /tabs, comma-separated), ?url=…, ?mine=1 or ?all=1' };
  for (const v of pick) closePvTab(p, v);
  if (t && pick.includes(t.pvView)) t.pvView = null;
  return { text: `Closed ${pick.length} tab${pick.length === 1 ? '' : 's'}. Left:\n${list()}` };
};
// A link in the preview that opens a new window (target=_blank, window.open) to a local page: a new preview tab
// next to the one it came from. Other sites still go to the real browser (main.js decides which).
window.deck.onPreviewPopup((wcId, url) => {
  for (const [path, g] of pv.groups) {
    if (!g.tabs.some(v => v.wcId === wcId)) continue;
    const p = projects.find(x => x.path === path) || (pv.project?.path === path ? pv.project : null);
    if (p) previewGo(p, url, { newTab: true, show: false });
    return;
  }
});
window.deck.onPreviewKey(k => {
  if (k === 'toggle') togglePreview();
  else if (k === 'full') setPreviewFull(!pv.full);
  else if (k === 'exit-full') { if (pv.full) setPreviewFull(false); }
  else if (k === 'tab-new') newPvTabUi();
  else if (k === 'tab-close') closePvTabUi();
  else if (k === 'tab-next' || k === 'tab-prev') cyclePvTab(k === 'tab-prev' ? -1 : 1);
  else if (k.startsWith('screen-')) { if (pv.project) pickScreen(pv.project, Number(k.slice(7)) - 1); }
  else cycle(k === 'prev' ? -1 : 1);
});

$('#toggle-preview').onclick = togglePreview;
$('#pv-close').onclick = () => { setPreviewFull(false); setPreviewOpen(false); };
$('#pv-back').onclick = () => { const v = pv.project && pvFor(pv.project); if (v?.ready && v.wv.canGoBack()) v.wv.goBack(); };
$('#pv-fwd').onclick = () => { const v = pv.project && pvFor(pv.project); if (v?.ready && v.wv.canGoForward()) v.wv.goForward(); };
$('#pv-reload').onclick = () => {
  const v = pv.project && pvFor(pv.project);
  if (!v?.wv) return;
  v.stale = false;
  if (v.failed) previewGo(pv.project, v.failed.url); else if (v.ready) v.wv.reload();
  renderPreview();
};
$('#pv-mode').onclick = e => {
  const mode = e.target.closest('button')?.dataset.mode;
  if (!mode || !pv.project) return;
  pv.phone[pv.project.path] = mode === 'phone';
  store.set('previewPhone', pv.phone);
  renderPreview();
};

// PC mode: lay the page out at a real desktop width and scale it to the pane, so a narrow pane still shows
// the desktop site instead of its tablet breakpoint. Phone mode clears it (CSS gives the 390px frame).
function fitViewport() {
  const PC_WIDTH = 1280;
  const stage = $('#pv-stage');
  const pc = stage.classList.contains('pc');
  for (const v of [...pv.groups.values()].flatMap(g => g.tabs)) {
    if (!v.wv) continue;
    const s = v.wv.style;
    const W = stage.clientWidth, H = stage.clientHeight;
    const scale = pc && W ? W / PC_WIDTH : 1;
    // Pane at least desktop-wide (or phone mode): the page just fills it, no fixed size.
    if (scale >= 1) { s.width = s.height = s.transform = s.flex = ''; continue; }
    s.flex = 'none';
    s.width = PC_WIDTH + 'px';
    s.height = Math.round(H / scale) + 'px';
    s.transform = `scale(${scale})`;
  }
}
new ResizeObserver(fitViewport).observe($('#pv-stage'));

function setPreviewFull(on) {
  if (on && !pv.open) setPreviewOpen(true);
  pv.full = on && pv.open && !!pv.project;
  document.body.classList.toggle('pv-full', pv.full);
  $('#pv-full').classList.toggle('on', pv.full);
  $('#pv-full').title = pv.full ? 'Exit fullscreen (F11 or Esc)' : 'Fullscreen (F11)';
  $('#pv-full').innerHTML = pv.full ? '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M6 2v4H2M10 2v4h4M6 14v-4H2M10 14v-4h4"/></svg>' : '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4"/></svg>';
  layoutPreview();
}
$('#pv-full').onclick = () => setPreviewFull(!pv.full);
$('#pv-devtools').onclick = () => { const v = pv.project && pvFor(pv.project); if (v?.wcId) window.deck.previewDevtools(v.wcId); };
$('#pv-external').onclick = () => { const v = pv.project && pvFor(pv.project); if (v?.url) window.deck.openExternal(v.url); };
$('#pv-url').addEventListener('keydown', e => {
  if (e.key === 'Enter' && pv.project) { const v = pvFor(pv.project); if (!v.owner) v.user = true; previewGo(pv.project, $('#pv-url').value); e.target.blur(); }
  else if (e.key === 'Escape') { e.target.blur(); renderPreview(); }
});
$('#pv-url').addEventListener('focus', e => e.target.select());
$('#pv-start').onclick = () => pv.project && startServer(pv.project);
$('#pv-note').addEventListener('click', e => {
  const act = e.target.dataset?.act;
  const v = pv.project && pvFor(pv.project);
  if (act === 'start') startServer(pv.project);
  else if (act === 'retry' && v?.failed) previewGo(pv.project, v.failed.url);
});

// Drag the divider to resize; the webview would swallow the pointer, so a shield covers it while dragging.
$('#splitter').addEventListener('pointerdown', down => {
  down.preventDefault();
  const work = $('#work').getBoundingClientRect();
  document.body.classList.add('resizing');
  const move = e => {
    const w = Math.round(Math.max(320, Math.min(work.right - e.clientX, work.width - 480)));
    pv.share = w / work.width;
    $('#preview').style.width = w + 'px';
    fitViewport();
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    document.body.classList.remove('resizing');
    store.set('previewShare', pv.share);
    fitViewport();
    const t = activeTab(); if (t && t.kind !== 'file') safeFit(t);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
});
window.addEventListener('resize', () => { lastWinResize = Date.now(); layoutPreview(); });

// ---------- start ----------

// A new build staged by `npm run release`: one click swaps it in and restarts, and the sessions keep running.
const showUpdate = ready => { $('#update').hidden = !ready; };
window.deck.onUpdate(showUpdate);
window.deck.updateState().then(showUpdate);
$('#update').onclick = () => { $('#update').textContent = 'Restarting…'; window.deck.applyUpdate(); };

(async () => {
  await loadProjects();
  setSidebar(store.get('sideHidden', false));
  restoring = true;
  // After an update restart the sessions are still running in the terminal host: reattach to them, in
  // the order the tabs had. Otherwise (Deck was closed) reopen the saved tabs as fresh sessions.
  const live = await window.deck.listLive().catch(() => []);
  for (const l of live) liveIds.add(l.id);
  if (live.length) {
    const order = store.get('liveOrder', []);
    live.sort((a, b) => (order.indexOf(a.id) + 1 || 1e9) - (order.indexOf(b.id) + 1 || 1e9));
    nextId = Math.max(nextId, ...live.map(l => Number(String(l.id).slice(1)) + 1 || 1));
    const wanted = store.get('liveActive', null);
    for (const l of live) {
      const m = l.meta || {};
      const p = projects.find(x => x.path === m.path) || { name: m.name || String(m.path || '').split(/[\\/]/).pop(), path: m.path, mtime: 0 };
      if (!p.path) continue;
      await newTab(p, m.kind || 'claude', false, m.server || null, l);
    }
    activate((tabs.find(t => t.id === wanted) || tabs[0])?.id ?? null);
  } else {
    const session = store.get('session', []);
    let first = true;
    for (const s of session) {
      const p = projects.find(x => x.path === s.path);
      if (p) { await newTab(p, s.kind, first); first = false; }
    }
  }
  // Nothing to restore: open the project used last with a few Claude tabs.
  const last = sortedProjects()[0];
  if (!tabs.length && last) for (let i = 0; i < START_TABS; i++) await newTab(last, 'claude', i === 0);
  restoring = false;
  started = true;
  if (!tabs.length) $('#search').focus();
})();
