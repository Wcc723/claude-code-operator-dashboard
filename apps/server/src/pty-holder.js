#!/usr/bin/env node
// CODD 的 PTY holder：每個 session 一個，跟 server 分開的小行程，持有 PTY 的 master 端。
// server 崩潰或重啟時 PTY 不會被關，claude 照常跑；新的 server 透過 Unix socket 連回來接手。
//
// 由 server（services/pty-backend.js）用 detached（setsid）啟動：
//   node pty-holder.js --socket <path> --id <PTY id> [--diag <holder log>]
// 協定：一行一個 JSON（資料用 base64），見 pty-backend.js 的說明。
// - socket 只給同一個使用者：目錄 0700、listen 前 umask 077（檔案 0600）。沒有 TCP。
// - PTY 的輸出：寫進 session log（server 給的 logPath）、留一份 ring（最近 4 MB），連著的 client 即時轉送。
// - PTY 結束後保留結束資訊，等 server 回 ack-exit 才結束（server 停機期間結束的也能對帳）；最多等 24 小時。
// - 自己不能隨便死：holder 一死 PTY 就跟著關（claude 收到 SIGHUP）。所以 uncaughtException 只記錄、不結束。

import { createServer, createConnection } from 'node:net';
import { createRequire } from 'node:module';
import {
  createWriteStream, unlinkSync, existsSync, chmodSync, statSync, mkdirSync, appendFileSync, truncateSync,
} from 'node:fs';
import { dirname } from 'node:path';

const require = createRequire(import.meta.url);

const PROTOCOL_VERSION = 1;
const RING_MAX_BYTES = 4 * 1024 * 1024;
const RING_MAX_CHUNKS = 4000;
const REPLAY_CHUNK = 64 * 1024;
// client 讀太慢：積壓超過這個量就斷掉它，讓它重新 attach、從 ring 補
const CLIENT_BACKLOG_MAX = 32 * 1024 * 1024;
// 等 server 送 spawn 的時間（server 在 spawn holder 之後當掉，holder 不要永遠留著）
const SPAWN_WAIT_MS = 60_000;
// PTY 結束後等 ack-exit 的時間
const EXIT_LINGER_MS = 24 * 3600_000;
const LINE_MAX = 64 * 1024 * 1024;
const DIAG_MAX = 1024 * 1024;

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

const SOCKET = arg('--socket');
const ID = arg('--id');
const DIAG = arg('--diag');

// 除錯用的 log：每個 holder 最多寫 DIAG_MAX（同一個錯誤在資料路徑上重複發生時不會無限長大）
let diagBytes = 0;
function diag(...parts) {
  if (!DIAG || diagBytes > DIAG_MAX) return;
  let line = `${new Date().toISOString()} [${process.pid}] ${parts.join(' ')}\n`;
  diagBytes += Buffer.byteLength(line);
  if (diagBytes > DIAG_MAX) line = `${new Date().toISOString()} [${process.pid}] diag log full, stop logging\n`;
  try {
    appendFileSync(DIAG, line, { mode: 0o600 });
  } catch { /* 記不了就算了 */ }
}

if (!SOCKET || !ID) {
  process.stderr.write('usage: pty-holder.js --socket <path> --id <id>\n');
  process.exit(2);
}

// diag 檔太大就從頭開始（只是除錯用）
try { if (DIAG && statSync(DIAG).size > DIAG_MAX) truncateSync(DIAG, 0); } catch {}

// umask 只在建立 socket 的那一刻收緊（listen 時），之後還原：PTY 裡的 shell、claude、npm、git 要沿用原本的 umask
process.on('uncaughtException', (e) => { diag('uncaughtException', e?.stack || e?.message || String(e)); });
process.on('unhandledRejection', (e) => { diag('unhandledRejection', e?.stack || e?.message || String(e)); });
// detached 之後沒有控制終端機，SIGHUP / SIGINT 不該讓 holder 結束
process.on('SIGHUP', () => diag('SIGHUP ignored'));
process.on('SIGINT', () => diag('SIGINT ignored'));
// SIGTERM（登出、關機、有人要收掉它）：轉給 PTY 裡的程式，讓 claude 好好結束，PTY 結束後 holder 也跟著結束
// （不再等 server 的 ack：下一個 server 找不到 holder，會把它標成中斷、可以接續）
// server 送 abort（開 session 的流程失敗）也一樣：PTY 結束就收工
let termRequested = false;
process.on('SIGTERM', () => {
  diag('SIGTERM');
  termRequested = true;
  if (state === 'running' && term) {
    // 送給整個 PTY 的行程群組（PTY 的程式是 session leader）：shell 沒有 exec、或 cswap 用子行程帶起 claude 時也收得到
    try { process.kill(-term.pid, 'SIGTERM'); } catch { try { process.kill(term.pid, 'SIGTERM'); } catch {} }
  } else {
    shutdown(0);
  }
});

let state = 'new'; // new | running | exited
let term = null;
let ptyPid = null;
let cols = 0;
let rows = 0;
let exitInfo = null; // { code, signal, at }
let seq = 0;         // 累計輸出的 bytes（ring 的位置）
const ring = [];     // [{ buf, end }]：end = 這塊結束時的 seq
let ringBytes = 0;
let logStream = null;
let logBroken = false;
const clients = new Set();
let spawnTimer = null;
let lingerTimer = null;
let closing = false;

function send(sock, msg) {
  if (sock.destroyed) return;
  try {
    sock.write(JSON.stringify(msg) + '\n');
  } catch (e) {
    diag('send failed', e?.code || e?.message);
    sock.destroy();
    return;
  }
  if (sock.writableLength > CLIENT_BACKLOG_MAX) {
    diag('client too slow, dropping');
    sock.destroy();
  }
}

function broadcast(msg) {
  for (const c of clients) if (c._attached) send(c, msg);
}

function pushRing(buf) {
  seq += buf.length;
  ring.push({ buf, end: seq });
  ringBytes += buf.length;
  let drop = 0;
  while (ring.length - drop > 1 && (ring.length - drop > RING_MAX_CHUNKS || ringBytes > RING_MAX_BYTES)) {
    ringBytes -= ring[drop].buf.length;
    drop++;
  }
  if (drop) ring.splice(0, drop);
}

// from 之後的輸出（client 已經有 from 之前的）。ring 不夠舊時回 gap:true + 整個 ring
function replayFrom(from) {
  const start = ring.length ? ring[0].end - ring[0].buf.length : seq;
  const gap = from < start;
  const out = [];
  for (const { buf, end } of ring) {
    if (end <= from && !gap) continue;
    const begin = end - buf.length;
    const piece = !gap && begin < from ? buf.subarray(from - begin) : buf;
    for (let i = 0; i < piece.length; i += REPLAY_CHUNK) out.push(piece.subarray(i, i + REPLAY_CHUNK));
  }
  return { gap, chunks: out };
}

function helloMsg() {
  return {
    t: 'hello', v: PROTOCOL_VERSION, id: ID, holderPid: process.pid,
    state, pid: ptyPid, cols, rows, exit: exitInfo, seq,
  };
}

function doSpawn(sock, m) {
  if (state !== 'new') return send(sock, { t: 'error', code: 'already_spawned', message: 'already spawned' });
  let pty;
  try {
    pty = require('@homebridge/node-pty-prebuilt-multiarch');
  } catch (e) {
    diag('load node-pty failed', e?.message);
    return send(sock, { t: 'error', code: 'spawn_failed', message: 'node-pty unavailable' });
  }
  const file = typeof m.file === 'string' ? m.file : null;
  const args = Array.isArray(m.args) && m.args.every(a => typeof a === 'string') ? m.args : null;
  if (!file || !args) return send(sock, { t: 'error', code: 'spawn_failed', message: 'bad spawn request' });
  const env = {};
  if (m.env && typeof m.env === 'object') {
    for (const [k, v] of Object.entries(m.env)) if (typeof v === 'string') env[k] = v;
  }
  cols = Number.isInteger(m.cols) ? m.cols : 120;
  rows = Number.isInteger(m.rows) ? m.rows : 30;
  if (typeof m.logPath === 'string' && m.logPath) {
    try {
      mkdirSync(dirname(m.logPath), { recursive: true });
      logStream = createWriteStream(m.logPath, { flags: 'a', mode: 0o600 });
      logStream.on('error', (e) => { logBroken = true; diag('log write failed', e?.code || e?.message); });
    } catch (e) {
      logBroken = true;
      diag('log open failed', e?.code || e?.message);
    }
  }
  try {
    term = pty.spawn(file, args, {
      name: typeof m.name === 'string' ? m.name : 'xterm-256color',
      cols, rows,
      cwd: typeof m.cwd === 'string' ? m.cwd : process.env.HOME,
      env,
      encoding: null,
    });
  } catch (e) {
    diag('spawn failed', e?.message);
    try { logStream?.end(); } catch {}
    return send(sock, { t: 'error', code: 'spawn_failed', message: String(e?.message || 'spawn failed') });
  }
  state = 'running';
  ptyPid = term.pid;
  if (spawnTimer) { clearTimeout(spawnTimer); spawnTimer = null; }
  diag('spawned pid', ptyPid);
  // node-pty 的 socket 錯誤：listener 少於 2 個時它會直接 throw
  term.on?.('error', (e) => diag('pty error', e?.code || e?.message));
  term.onData((chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (logStream && !logBroken) logStream.write(buf);
    pushRing(buf);
    broadcast({ t: 'data', d: buf.toString('base64'), s: seq });
  });
  term.onExit(({ exitCode, signal }) => {
    state = 'exited';
    exitInfo = { code: exitCode ?? null, signal: signal || null, at: new Date().toISOString(), terminated: termRequested };
    diag('pty exited', JSON.stringify(exitInfo));
    try { logStream?.end(); } catch {}
    broadcast({ t: 'exit', ...exitInfo });
    // 被要求結束的：給連著的 client 一點時間收 exit，然後收工；否則等 server 的 ack-exit（最多 24 小時）
    lingerTimer = setTimeout(() => { diag(termRequested ? 'terminated' : 'no ack-exit, giving up'); shutdown(0); },
      termRequested ? 2000 : EXIT_LINGER_MS);
  });
  send(sock, { t: 'spawned', pid: ptyPid });
}

function doAttach(sock, m) {
  const from = Number.isInteger(m.from) && m.from >= 0 ? m.from : 0;
  const { gap, chunks } = replayFrom(Math.min(from, seq));
  // attached → 補的資料 → replayed，然後才開始收即時資料；全部同步做完，中間不會漏也不會重複
  send(sock, { t: 'attached', state, pid: ptyPid, cols, rows, seq, gap });
  let pos = gap ? (ring.length ? ring[0].end - ring[0].buf.length : seq) : Math.min(from, seq);
  for (const c of chunks) {
    pos += c.length;
    send(sock, { t: 'data', d: c.toString('base64'), s: pos, replay: true });
  }
  send(sock, { t: 'replayed', seq });
  sock._attached = true;
  if (state === 'exited') send(sock, { t: 'exit', ...exitInfo });
}

function handle(sock, m) {
  switch (m?.t) {
    case 'hello':
      if (m.v !== PROTOCOL_VERSION) return send(sock, { t: 'error', code: 'version', message: `protocol ${PROTOCOL_VERSION}` });
      return send(sock, helloMsg());
    case 'spawn':
      return doSpawn(sock, m);
    case 'attach':
      return doAttach(sock, m);
    case 'detach':
      sock._attached = false;
      return undefined;
    case 'input': {
      if (state !== 'running' || !term || typeof m.d !== 'string') return undefined;
      // node-pty 0.15 起寫入走自己的非同步佇列（EAGAIN 時讓出 event loop），大量貼上不會卡死
      try { term.write(Buffer.from(m.d, 'base64')); } catch (e) { diag('write failed', e?.message); }
      return undefined;
    }
    case 'resize': {
      if (state !== 'running' || !term) return undefined;
      const c = Number(m.cols), r = Number(m.rows);
      if (!Number.isInteger(c) || !Number.isInteger(r) || c < 1 || r < 1 || c > 1000 || r > 1000) return undefined;
      try { term.resize(c, r); cols = c; rows = r; } catch (e) { diag('resize failed', e?.message); }
      return undefined;
    }
    case 'kill': {
      const sig = typeof m.sig === 'string' && /^SIG[A-Z0-9]+$/.test(m.sig) ? m.sig : 'SIGTERM';
      if (state === 'running' && ptyPid) { try { process.kill(ptyPid, sig); } catch {} }
      else if (state === 'new') shutdown(0);
      return undefined;
    }
    case 'ack-exit':
      if (state === 'exited' || state === 'new') shutdown(0);
      // 還在跑時收到 ack-exit：server 已經不管它了（開 session 的流程失敗），PTY 結束就收工
      else termRequested = true;
      return undefined;
    case 'abort': {
      // server 放棄這個 session（開到一半失敗）：結束 PTY，結束後不等 ack
      termRequested = true;
      if (state === 'running' && ptyPid) {
        try { process.kill(ptyPid, 'SIGHUP'); } catch {}
        setTimeout(() => { if (state === 'running' && ptyPid) { try { process.kill(ptyPid, 'SIGKILL'); } catch {} } }, 5000).unref?.();
      } else {
        shutdown(0);
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

function onClient(sock) {
  clients.add(sock);
  sock._attached = false;
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (chunk) => {
    buf += chunk;
    if (buf.length > LINE_MAX) { diag('client line too long'); sock.destroy(); return; }
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      try { handle(sock, m); } catch (e) { diag('handle failed', e?.stack || e?.message); }
    }
  });
  sock.on('error', (e) => diag('client error', e?.code || e?.message));
  sock.on('close', () => { clients.delete(sock); });
}

let server = null;

function shutdown(code) {
  if (closing) return;
  closing = true;
  diag('holder exiting');
  try { server?.close(); } catch {}
  try { unlinkSync(SOCKET); } catch {}
  for (const c of clients) { try { c.end(); } catch {} }
  // 等 session log 寫完再走（最多 2 秒）
  const bye = () => setTimeout(() => process.exit(code), 100);
  const t = setTimeout(bye, 2000);
  if (logStream && !logStream.destroyed && !logStream.writableFinished) {
    try {
      logStream.end(() => { clearTimeout(t); bye(); });
      return;
    } catch { /* 交給 timeout */ }
  }
  clearTimeout(t);
  bye();
}

function listen() {
  let listening = false;
  server = createServer(onClient);
  // listen 失敗才結束；開始服務之後的錯誤（例如 accept 時 EMFILE）只記下來：holder 一死 PTY 就跟著關
  const oldUmask = process.umask(0o077);
  server.on('error', (e) => {
    diag(listening ? 'server error' : 'listen failed', e?.code || e?.message);
    if (!listening) process.exit(1);
  });
  server.listen(SOCKET, () => {
    listening = true;
    process.umask(oldUmask);
    try { chmodSync(SOCKET, 0o600); } catch {}
    diag('listening', SOCKET, 'for', ID);
    spawnTimer = setTimeout(() => {
      if (state === 'new') { diag('no spawn request, exiting'); shutdown(0); }
    }, SPAWN_WAIT_MS);
  });
}

// 同一個 socket 路徑已經有活著的 holder（不該發生，保險）：不搶，直接結束。連不上才當成舊檔刪掉
if (existsSync(SOCKET)) {
  const probe = createConnection(SOCKET);
  probe.once('connect', () => { diag('socket already served, exiting'); probe.destroy(); process.exit(0); });
  probe.once('error', () => {
    try { unlinkSync(SOCKET); } catch {}
    listen();
  });
} else {
  listen();
}
