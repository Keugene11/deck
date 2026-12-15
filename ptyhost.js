// Deck's terminal host: a small background process that owns every terminal, so Claude sessions outlive
// Deck itself. An update restart closes Deck's window; the sessions keep running here, and the next Deck
// reconnects and replays each terminal's recent output.
// It listens on 127.0.0.1 (a named pipe would be nicer, but an Electron process holding a named-pipe
// socket never exits on Windows) and writes its port and a secret token to the state file in argv[2];
// a connection must send that token first or it's dropped.
//
// Run from a copy outside Deck's install folder (see hostDir in main.js), so it never locks the files an
// update has to replace. Protocol: one JSON object per line each way.
//   Deck -> host: spawn {id,file,args,opts,meta} | write {id,data} | resize {id,cols,rows} | kill {id}
//                 list {rid} | attach {id} | detach | shutdown
// Deck disconnecting without `detach` first (closed or crashed) ends every session, like a normal terminal
// app. After `detach` (an update restart) they wait up to DETACHED_WAIT for the next Deck.
//   host -> Deck: data {id,data} | exit {id,code} | list {rid,items:[{id,meta,exited,code}]}
const net = require('net');
const fs = require('fs');
const crypto = require('crypto');
const pty = require(process.env.DECK_NODE_PTY || '@lydell/node-pty');

const STATE = process.argv[2];
const TOKEN = crypto.randomBytes(16).toString('hex');
const KEEP = 2 * 1024 * 1024;           // output kept per terminal for the replay after a reconnect
const IDLE_EXIT = 20000;                // no Deck and no live terminal for this long: quit
const DETACHED_WAIT = 10 * 60 * 1000;
const terms = new Map();                // id -> { p, meta, buf: string[], size, exited, code }
let client = null, idleTimer = null;

const send = msg => { if (client && !client.destroyed) client.write(JSON.stringify(msg) + '\n'); };

function killAll() {
  for (const x of terms.values()) if (!x.exited) try { x.p.kill(); } catch {}
  terms.clear();
}
let detached = false;
function checkIdle() {
  clearTimeout(idleTimer);
  if (client) return;
  const live = [...terms.values()].some(t => !t.exited);
  if (!live) idleTimer = setTimeout(() => process.exit(0), IDLE_EXIT);
  else if (detached) idleTimer = setTimeout(() => { killAll(); process.exit(0); }, DETACHED_WAIT);
  else { killAll(); setTimeout(() => process.exit(0), 1500); }   // not idleTimer: the kills' exits would reset it
}

function keep(t, data) {
  t.buf.push(data);
  t.size += data.length;
  while (t.size > KEEP && t.buf.length > 1) t.size -= t.buf.shift().length;
}

function handle(m) {
  const t = terms.get(m.id);
  switch (m.t) {
    case 'spawn': {
      if (t && !t.exited) try { t.p.kill(); } catch {}
      const entry = { meta: m.meta || {}, buf: [], size: 0, exited: false, code: 0 };
      try { entry.p = pty.spawn(m.file, m.args || [], m.opts || {}); }
      catch (err) { entry.exited = true; entry.code = -1; terms.set(m.id, entry); send({ t: 'data', id: m.id, data: `\r\n${err.message || err}\r\n` }); send({ t: 'exit', id: m.id, code: -1 }); return; }
      terms.set(m.id, entry);
      entry.p.onData(d => { keep(entry, d); if (terms.get(m.id) === entry) send({ t: 'data', id: m.id, data: d }); });
      entry.p.onExit(({ exitCode }) => {
        entry.exited = true; entry.code = exitCode;
        if (terms.get(m.id) === entry) send({ t: 'exit', id: m.id, code: exitCode });
        checkIdle();
      });
      clearTimeout(idleTimer);
      return;
    }
    case 'write': if (t && !t.exited) t.p.write(m.data); return;
    case 'resize': if (t && !t.exited) try { t.p.resize(m.cols, m.rows); } catch {} return;
    case 'kill': if (t) { if (!t.exited) try { t.p.kill(); } catch {} terms.delete(m.id); } checkIdle(); return;
    case 'list': send({ t: 'list', rid: m.rid, items: [...terms].map(([id, x]) => ({ id, meta: x.meta, exited: x.exited, code: x.code, size: x.p ? x.p.cols + 'x' + x.p.rows : '' })) }); return;
    case 'attach':
      if (!t) return;
      send({ t: 'data', id: m.id, data: t.buf.join(''), replay: true });
      if (t.exited) send({ t: 'exit', id: m.id, code: t.code });
      return;
    case 'detach': detached = true; return;
    case 'shutdown': killAll(); process.exit(0);
  }
}

const server = net.createServer(sock => {
  let authed = false;
  setTimeout(() => { if (!authed) sock.destroy(); }, 3000);
  sock.setEncoding('utf8');
  let pending = '';
  sock.on('data', chunk => {
    pending += chunk;
    let i;
    while ((i = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, i);
      pending = pending.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (!authed) {
        if (m.t !== 'hello' || m.token !== TOKEN) return sock.destroy();
        authed = true;
        if (client) client.destroy();     // the newest Deck wins
        client = sock;
        detached = false;
        clearTimeout(idleTimer);
        continue;
      }
      if (client === sock) try { handle(m); } catch {}
    }
  });
  sock.on('close', () => { if (client === sock) { client = null; checkIdle(); } });
  sock.on('error', () => {});
});
server.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(STATE, JSON.stringify({ port: server.address().port, token: TOKEN, pid: process.pid }));
  checkIdle();
});
process.on('exit', () => { try { if (JSON.parse(fs.readFileSync(STATE, 'utf8')).pid === process.pid) fs.rmSync(STATE); } catch {} });
process.on('uncaughtException', () => {});
