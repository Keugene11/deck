// Jobs that Chalk handed to Deck: which tab each one runs in and how it stands, from the same hooks that drive the
// tab's dot. Kept in a file, so a job is still known after an update restart (its session goes on in ptyhost.js).
// state: starting (tab open, nothing sent yet) | working | needs (Claude asks something) | done | failed |
//        idle (it stopped without finishing: Esc in the tab) | closed (its tab is gone)
const fs = require('fs');
const IDLE_MS = 8000;      // Claude's own title says it stopped, and no Stop hook came
const KEEP = 60;

class Jobs {
  constructor(file, now = Date.now) {
    this.file = file; this.now = now; this.timers = new Map();
    try { this.all = new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))); } catch { this.all = new Map(); }
  }
  save() {
    for (const [id] of [...this.all].sort((a, b) => b[1].at - a[1].at).slice(KEEP)) this.all.delete(id);
    try { fs.writeFileSync(this.file, JSON.stringify(Object.fromEntries(this.all))); } catch {}
  }
  get(id) { return this.all.get(String(id)) || null; }
  view(id) { const j = this.get(id); return j && { state: j.state, text: j.text, title: j.topic, session: j.session, tab: j.tab }; }
  add(id, o) { this.all.set(String(id), { id: String(id), state: 'starting', text: '', topic: '', session: '', tab: '', at: this.now(), ...o }); this.save(); }
  drop(id) { this.all.delete(String(id)); this.save(); }
  tab(id, tab) { const j = this.get(id); if (j && j.tab !== tab) { j.tab = tab; this.save(); } }
  set(id, state, text = '') {
    const j = this.get(id); if (!j) return;
    clearTimeout(this.timers.get(j.id)); this.timers.delete(j.id);
    j.state = state; j.text = String(text || '').slice(0, 60000); this.save();
  }
  of(tab) { return [...this.all.values()].find(j => j.tab === tab && j.state !== 'closed'); }
  gone(tab) { const j = this.of(tab); if (j) { const { text, state } = j; this.set(j.id, 'closed', state === 'done' ? text : ''); } }
  /** Deck started: only these tabs are still there. */
  keep(tabs) { for (const j of this.all.values()) if (j.state !== 'closed' && !tabs.has(j.tab)) this.set(j.id, 'closed', j.text); }
  /** What Claude Code is started with. A leading - / ! # or @ would mean something else to it than a message. */
  prompt(id) { const t = this.get(id).task.trim().slice(0, 20000); return /^[-/!#@]/.test(t) ? 'Job: ' + t : t; }
  /** A hook of the session in `tab`. */
  event(tab, event, p = {}) {
    const j = this.of(tab); if (!j) return;
    if (p.session_id) j.session = p.session_id;
    if (event === 'prompt') return this.set(j.id, 'working');
    if (event === 'tool') { if (j.state === 'needs' || j.state === 'idle') this.set(j.id, 'working'); return; }
    if (event === 'notify') { if (j.state === 'working') this.set(j.id, 'needs'); return; }   // after a turn it's only "waiting for you"
    if (event === 'stop') return this.set(j.id, 'done', p.last_assistant_message);
    if (event === 'fail') return this.set(j.id, 'failed', p.last_assistant_message || p.error_details || p.error || 'Claude hit an error.');
  }
  /** Claude Code's terminal title: a moving glyph in front while it works, ✳ when it doesn't. */
  title(tab, raw) {
    const j = this.of(tab); if (!j) return;
    const busy = !/^✳/.test(raw), topic = String(raw).replace(/^[^\p{L}\p{N}]+/u, '').trim();
    if (topic && !/^claude( code)?$/i.test(topic) && topic !== j.topic) { j.topic = topic.slice(0, 120); this.save(); }
    clearTimeout(this.timers.get(j.id)); this.timers.delete(j.id);
    if (!busy && j.state === 'working') this.timers.set(j.id, setTimeout(() => { if (j.state === 'working') this.set(j.id, 'idle'); }, IDLE_MS));
  }
}
module.exports = { Jobs };
