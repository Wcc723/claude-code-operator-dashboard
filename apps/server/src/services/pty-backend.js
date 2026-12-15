import pty from '@homebridge/node-pty-prebuilt-multiarch';
import { spawn as spawnChild } from 'node:child_process';
import { createConnection } from 'node:net';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import {
  mkdirSync, chmodSync, readdirSync, statSync, lstatSync, unlinkSync, existsSync, accessSync, constants as fsc,
} from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir, constants as osc } from 'node:os';

// TerminalManager 開 PTY 的兩種方式，回傳同一種 handle：
//   { pid, persistent, writesLog, write(buf), resize(c, r), kill(sig), onData(cb), onExit(cb), on('pid'|'resync'), detach(), ackExit() }
// - LocalPtyBackend：PTY 開在 server 行程裡（以前的做法）。server 一死，claude 收到 SIGHUP 跟著結束。
// - HolderPtyBackend：每個 session 一個 PTY holder 行程（src/pty-holder.js，detached），server 透過 Unix socket 控制。
//   server 崩潰或重啟時 holder 跟 claude 照常跑，新的 server 用 adopt() 接回來。
//
// holder 協定（一行一個 JSON，資料 base64）：
//   client → holder：hello{v} / spawn{file,args,cwd,env,cols,rows,name,logPath} / attach{from} / input{d} / resize{cols,rows} /
//                    kill{sig} / detach / ack-exit
//   holder → client：hello{v,id,holderPid,state,pid,cols,rows,exit,seq} / spawned{pid} / attached{state,pid,cols,rows,seq,gap} /
//                    data{d,s,replay?} / replayed{seq} / exit{code,signal,at} / error{code,message}
//   s / seq = 累計輸出的 bytes；重新 attach 時帶 from = 已經收到的位置，holder 只補後面的。

const PROTOCOL_VERSION = 1;
const HOLDER_SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../pty-holder.js');
// macOS 的 sun_path 上限是 104 bytes（含結尾的 \0）
const SOCKET_PATH_MAX = 103;
const CONNECT_RETRY_MS = 25;
const SPAWN_CONNECT_TIMEOUT_MS = 5000;
const HELLO_TIMEOUT_MS = 3000;
// attach 補資料（最多 4 MB）：每收到一筆就重新計時，這麼久沒有新資料才算逾時
const ATTACH_IDLE_TIMEOUT_MS = 10_000;
// 斷線後重連：連得上但回應慢（server 正忙）時最多重試這麼久；ECONNREFUSED / ENOENT（holder 不在了）立刻放棄
const RECONNECT_WINDOW_MS = 60_000;
const LINE_MAX = 64 * 1024 * 1024;
// holder 行程自己的環境：只給找得到 node、寫得了暫存檔的最小集合（PTY 的 env 另外在 spawn 訊息裡給）
const HOLDER_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'USER', 'LOGNAME'];

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ---------- in-process ----------

export class LocalPtyBackend {
  get kind() { return 'local'; }

  spawn({ file, args, name, cols, rows, cwd, env }) {
    const p = pty.spawn(file, args, { name, cols, rows, cwd, env, encoding: null });
    // node-pty 的 socket 遇到 EAGAIN / EIO 以外的錯誤時，error listener 少於 2 個就直接 throw（等於 server 崩潰）
    p.on?.('error', (e) => console.error('[terminal] pty error:', e?.code || e?.message));
    const ee = new EventEmitter();
    return {
      get pid() { return p.pid; },
      persistent: false,
      writesLog: false,
      write: (buf) => p.write(buf),
      resize: (c, r) => p.resize(c, r),
      kill: (sig) => p.kill(sig),
      onData: (cb) => p.onData(cb),
      onExit: (cb) => p.onExit(cb),
      on: (ev, cb) => ee.on(ev, cb),
      detach() {},
      ackExit() {},
    };
  }
}

// ---------- holder ----------

// 確定 holder 已經不在（不是暫時連不上）的連線錯誤
function holderGone(e) {
  return e?.code === 'ECONNREFUSED' || e?.code === 'ENOENT';
}

export class HolderPtyBackend {
  // dataDir：socket 放在 <dataDir>/pty/（太長時改放 <tmpdir>/codd-pty-<uid>-<hash>/）
  constructor({ dataDir, nodePath = process.execPath, holderScript = HOLDER_SCRIPT } = {}) {
    if (!dataDir) throw new Error('HolderPtyBackend: dataDir is required');
    this.nodePath = nodePath;
    this.holderScript = holderScript;
    const preferred = join(resolve(dataDir), 'pty');
    // 用最長的檔名試算：s-<16 hex>.sock。sun_path 的上限是 bytes，路徑有中文時不能用字元數算
    if (Buffer.byteLength(join(preferred, 's-0123456789abcdef.sock')) <= SOCKET_PATH_MAX) {
      this.runDir = preferred;
      this._shared = false;
    } else {
      const h = createHash('sha256').update(resolve(dataDir)).digest('hex').slice(0, 12);
      const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
      this.runDir = join(tmpdir(), `codd-pty-${uid}-${h}`);
      // tmpdir 可能是大家共用的 /tmp：目錄一定要是自己的、權限 0700，不然不用
      this._shared = true;
    }
    this._ensureDir();
  }

  get kind() { return 'holder'; }

  _ensureDir() {
    mkdirSync(this.runDir, { recursive: true, mode: 0o700 });
    if (this._shared) {
      // 先 lstat 再 chmod：別人放了一個 symlink 的話，不要跟著它去改別的目錄的權限
      const st = lstatSync(this.runDir);
      const uid = typeof process.getuid === 'function' ? process.getuid() : st.uid;
      if (!st.isDirectory() || st.uid !== uid) {
        throw new Error(`unsafe pty holder directory: ${this.runDir}`);
      }
    }
    try { chmodSync(this.runDir, 0o700); } catch {}
    if (this._shared && (lstatSync(this.runDir).mode & 0o077) !== 0) {
      throw new Error(`unsafe pty holder directory: ${this.runDir}`);
    }
  }

  _short(id) {
    return String(id).replace(/[^0-9a-f]/gi, '').slice(0, 16).toLowerCase();
  }

  socketPath(id) {
    return join(this.runDir, `s-${this._short(id)}.sock`);
  }

  diagPath(id) {
    return join(this.runDir, `s-${this._short(id)}.holder.log`);
  }

  // 開新的 holder + PTY。node 或 holder 程式不在（例如 node 被升級移除）就同步 throw，呼叫端退回 in-process。
  // 之後才發現起不來（holder 沒回應），handle 會以 lost + beforeSpawn 結束，TerminalManager 也會退回 in-process
  spawn({ id, file, args, name, cols, rows, cwd, env, logPath }) {
    this._ensureDir();
    accessSync(this.nodePath, fsc.X_OK);
    accessSync(this.holderScript, fsc.R_OK);
    const sock = this.socketPath(id);
    const holderEnv = {};
    for (const k of HOLDER_ENV_KEYS) if (typeof process.env[k] === 'string') holderEnv[k] = process.env[k];
    const child = spawnChild(this.nodePath, [this.holderScript, '--socket', sock, '--id', id, '--diag', this.diagPath(id)], {
      detached: true,
      stdio: 'ignore',
      cwd: this.runDir,
      env: holderEnv,
    });
    child.unref();
    const handle = new HolderPty({ id, socketPath: sock });
    // 還沒連上 holder 就要取消時（KILL、啟動失敗）直接對 holder 送 SIGTERM：它在還沒開 PTY 的狀態收到會馬上收工
    handle._childPid = Number.isInteger(child.pid) ? child.pid : null;
    child.once('error', (e) => {
      console.error('[pty-holder] holder process failed to start:', e?.code || e?.message);
      handle._abortStart('holder_spawn_failed');
    });
    // holder 還沒開 PTY 就結束了（例如程式壞掉）：馬上退回，不用等連線逾時
    child.once('exit', (code, signal) => {
      if (!handle._spawnSent && !handle._exited) {
        console.error(`[pty-holder] holder exited before starting the PTY (code ${code ?? ''} ${signal ?? ''})`);
        handle._abortStart('holder_exited');
      }
    });
    handle._startNew({ file, args, name, cols, rows, cwd, env, logPath });
    return handle;
  }

  // 接回既有的 holder（server 重啟後）。
  // → { handle, info }：接得上（handle 還沒 attach：呼叫端先掛好 onData / onExit，再 await handle.attach(0)）
  // → null：確定不在（沒有 socket、連線被拒、id 不符、holder 還沒開 PTY）
  // → { uncertain: true }：連得上但沒回應（逾時），holder 可能還活著，呼叫端應該等一下再試
  // → { neverStarted: true }：holder 還沒開 PTY（server 在開 session 的途中掛了），已經叫它結束
  async adopt(id) {
    const sock = this.socketPath(id);
    if (!existsSync(sock)) return null;
    const handle = new HolderPty({ id, socketPath: sock });
    let info;
    try {
      info = await handle._connectHello(HELLO_TIMEOUT_MS);
    } catch (e) {
      handle._dispose();
      if (holderGone(e)) {
        // 沒有 holder 在聽的舊 socket 檔
        if (e?.code === 'ECONNREFUSED') { try { unlinkSync(sock); } catch {} }
        return null;
      }
      return { uncertain: true };
    }
    if (!info || info.id !== id) {
      // socket 檔名只取 id 的前 16 hex：不是這個 session 的 holder 就只斷線，不送任何控制訊息
      handle._dispose();
      return null;
    }
    if (info.state === 'new') {
      // server 在送 spawn 之前就掛了：這個 holder 沒有 PTY（session 從來沒開起來），叫它結束
      handle._sendRaw({ t: 'ack-exit' });
      handle._dispose();
      return { neverStarted: true };
    }
    // 接回來的 holder 早就開好 PTY 了：kill() 等不能走「還沒開 PTY」的取消路徑
    handle._spawnSent = true;
    return { handle, info };
  }

  // 清掉沒有 holder 在聽的舊 socket 檔（holder 被 SIGKILL 時留下的）、太舊的 diag 檔。
  // liveIds：還在跑的 session（不碰它們的 socket）
  async cleanup({ retentionDays = 14, liveIds = new Set() } = {}) {
    let names = [];
    try { names = readdirSync(this.runDir); } catch { return; }
    const live = new Set([...liveIds].map(id => `s-${this._short(id)}.sock`));
    for (const n of names) {
      if (!/^s-[0-9a-f]{1,16}\.sock$/.test(n) || live.has(n)) continue;
      const p = join(this.runDir, n);
      const refused = await new Promise((res) => {
        const c = createConnection(p);
        const t = setTimeout(() => { c.destroy(); res(false); }, 1000);
        c.once('connect', () => { clearTimeout(t); c.destroy(); res(false); });
        c.once('error', (e) => { clearTimeout(t); res(e?.code === 'ECONNREFUSED'); });
      });
      if (refused) { try { unlinkSync(p); } catch {} }
    }
    const cutoff = Date.now() - retentionDays * 86400_000;
    for (const n of names) {
      if (!/^s-[0-9a-f]{1,16}\.holder\.log$/.test(n)) continue;
      const p = join(this.runDir, n);
      const sockFile = p.replace(/\.holder\.log$/, '.sock');
      try {
        if (!existsSync(sockFile) && statSync(p).mtimeMs < cutoff) unlinkSync(p);
      } catch {}
    }
  }
}

// server 端對一個 holder 的連線。對 TerminalManager 來說就是一個 PTY
export class HolderPty extends EventEmitter {
  constructor({ id, socketPath }) {
    super();
    this.id = id;
    this.socketPath = socketPath;
    this.persistent = true;
    this.writesLog = true;
    this._pid = null;
    this._holderPid = null;
    this._sock = null;
    this._buf = '';
    this._seq = 0;           // 已經收到的輸出位置
    this._attached = false;
    this._exited = false;
    this._detached = false;  // server 關機 / 放棄：斷線但不殺，也不再重連
    this._spawnSent = false; // 已經叫 holder 開 PTY 了（之後失敗就不能退回 in-process，免得開出兩個 claude）
    this._pending = [];      // attach 之前的 input / resize
    this._dataCbs = [];
    this._exitCbs = [];
    this._waiters = new Map(); // t → [entry]
    this._attachIdle = null;   // attach 補資料期間的閒置計時
    this._reconnecting = false;
    this._killSignalPending = null;
  }

  get pid() { return this._pid; }

  onData(cb) { this._dataCbs.push(cb); return { dispose: () => { this._dataCbs = this._dataCbs.filter(f => f !== cb); } }; }
  onExit(cb) { this._exitCbs.push(cb); return { dispose: () => { this._exitCbs = this._exitCbs.filter(f => f !== cb); } }; }

  // → false：已經送不出去（PTY 結束了、或 server 正在關機斷線）
  write(buf) {
    if (this._exited || this._detached) return false;
    const msg = { t: 'input', d: Buffer.from(buf).toString('base64') };
    if (this._attached && this._sock && !this._sock.destroyed && this._sock.writable) return this._sendRaw(msg);
    this._pending.push(msg);
    return true;
  }

  resize(cols, rows) {
    if (this._exited) return;
    const msg = { t: 'resize', cols, rows };
    if (this._attached && this._sock && !this._sock.destroyed) this._sendRaw(msg);
    else {
      this._pending = this._pending.filter(m => m.t !== 'resize');
      this._pending.push(msg);
    }
  }

  // 直接對 PTY 裡的程式送訊號（跟 node-pty 的 kill 一樣），不依賴 holder 連線；pid 還不知道就請 holder 代送
  kill(sig = 'SIGHUP') {
    if (this._exited) return;
    if (this._pid) {
      try { process.kill(this._pid, sig); return; } catch { /* 交給 holder */ }
    }
    // 還沒叫 holder 開 PTY：直接取消，當成被這個訊號結束（不用等 holder 起來）
    if (!this._spawnSent) {
      this._cancelHolder();
      // 跟 node-pty 一樣回訊號編號（exit_code 會是 signal:15 這種格式）
      this._finish({ exitCode: null, signal: osc.signals?.[sig] ?? sig });
      this._dispose();
      return;
    }
    if (this._sock && !this._sock.destroyed) this._sendRaw({ t: 'kill', sig });
    else this._killSignalPending = sig;
  }

  // server 關機：斷線，holder 與 PTY 繼續跑
  detach() {
    this._detached = true;
    this._clearAttachIdle();
    try { this._sock?.end(); } catch {}
  }

  // PTY 結束、server 也記下來了：holder 可以收工
  ackExit() {
    if (this._sock && !this._sock.destroyed) this._sendRaw({ t: 'ack-exit' });
  }

  // 重啟後接回：先掛好 onData / onExit 再呼叫。replayed 之前收到的資料都會先餵給 onData。
  // 補資料期間每收到一筆就重新計時，idleMs 沒有新資料才算失敗
  attach(from = 0, idleMs = ATTACH_IDLE_TIMEOUT_MS) {
    const done = this._wait('replayed', 0);
    const fail = (e) => {
      const list = this._waiters.get('replayed') || [];
      for (const w of list.splice(0)) w.rej(e);
    };
    this._clearAttachIdle();
    this._attachIdle = { ms: idleMs, timer: null, fail };
    this._kickAttachIdle();
    if (!this._sendRaw({ t: 'attach', from })) fail(new Error('holder connection closed'));
    return done.then(() => {
      this._clearAttachIdle();
      this._attached = true;
      this._flushPending();
    }, (e) => {
      this._clearAttachIdle();
      throw e;
    });
  }

  // ---------- 內部 ----------

  _kickAttachIdle() {
    const a = this._attachIdle;
    if (!a) return;
    if (a.timer) clearTimeout(a.timer);
    a.timer = setTimeout(() => a.fail(new Error('holder attach timeout')), a.ms);
    a.timer.unref?.();
  }

  _clearAttachIdle() {
    if (this._attachIdle?.timer) clearTimeout(this._attachIdle.timer);
    this._attachIdle = null;
  }

  async _startNew(spawnReq) {
    try {
      const info = await this._connectHello(SPAWN_CONNECT_TIMEOUT_MS, { retry: true });
      if (info.id !== this.id) {
        // 不是我們開的 holder（socket 檔名碰撞）：不送任何控制訊息
        const err = new Error('holder id mismatch');
        err.mismatch = true;
        throw err;
      }
      if (info.state !== 'new') throw new Error('unexpected holder state');
      if (this._detached || this._exited) return;
      const spawned = this._wait('spawned', SPAWN_CONNECT_TIMEOUT_MS);
      this._spawnSent = true;
      this._sendRaw({ t: 'spawn', ...spawnReq });
      const s = await spawned;
      this._pid = Number.isInteger(s.pid) ? s.pid : null;
      this.emit('pid', this._pid);
      if (this._killSignalPending) { const sig = this._killSignalPending; this._killSignalPending = null; this.kill(sig); }
      if (this._detached || this._exited) return;
      await this.attach(0, ATTACH_IDLE_TIMEOUT_MS);
    } catch (e) {
      // server 關機中斷了這個流程：holder（如果 PTY 已經開了）會被下一個 server 接回，不要當成失敗
      if (this._detached) return;
      console.error('[pty-holder] start failed:', e?.message || e);
      this._abortStart('holder_start_failed', { mismatch: e?.mismatch === true });
    }
  }

  // 開 session 的流程失敗：請 holder 收掉（還沒開 PTY 的自己結束；開了的結束 PTY 後不等 ack 就走），然後斷線。
  // beforeSpawn：還沒叫 holder 開 PTY，TerminalManager 可以放心改用 in-process 重開
  _abortStart(reason, { mismatch = false } = {}) {
    if (this._exited) return;
    const beforeSpawn = !this._spawnSent;
    if (!mismatch) {
      if (beforeSpawn) this._cancelHolder();
      else this._sendRaw({ t: 'abort' });
    }
    // 還沒送出去的輸入交給呼叫端（退回 in-process 時補寫進新的 PTY）
    const pendingInput = beforeSpawn
      ? this._pending.filter(m => m.t === 'input').map(m => Buffer.from(m.d, 'base64'))
      : [];
    this._finish({ exitCode: null, signal: undefined, lost: reason, beforeSpawn, pendingInput });
    this._dispose();
  }

  // 還沒開 PTY 的 holder：連著就送 ack-exit，還沒連上就直接送 SIGTERM（不然它會等滿 60 秒才自己收工）
  _cancelHolder() {
    if (this._sendRaw({ t: 'ack-exit' })) return;
    if (this._childPid) { try { process.kill(this._childPid, 'SIGTERM'); } catch {} }
  }

  // 連上 socket 並交換 hello。retry：holder 剛啟動，socket 還沒出現時一直重試到 timeout
  _connectHello(timeoutMs, { retry = false } = {}) {
    const deadline = Date.now() + timeoutMs;
    const attempt = () => new Promise((res, rej) => {
      const sock = createConnection(this.socketPath);
      const onErr = (e) => { sock.destroy(); rej(e); };
      sock.once('error', onErr);
      sock.once('connect', () => {
        sock.off('error', onErr);
        if (this._detached || this._exited) { sock.destroy(); rej(new Error('handle closed')); return; }
        this._bind(sock);
        res();
      });
    });
    return (async () => {
      for (;;) {
        try {
          await attempt();
          break;
        } catch (e) {
          if (!retry || Date.now() >= deadline || this._detached || this._exited) throw e;
          await sleep(CONNECT_RETRY_MS);
        }
      }
      const hello = this._wait('hello', Math.max(500, deadline - Date.now()));
      this._sendRaw({ t: 'hello', v: PROTOCOL_VERSION });
      const info = await hello;
      if (Number.isInteger(info.pid)) this._pid = info.pid;
      if (Number.isInteger(info.holderPid)) this._holderPid = info.holderPid;
      return info;
    })();
  }

  _bind(sock) {
    this._sock = sock;
    this._buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      this._buf += chunk;
      if (this._buf.length > LINE_MAX) { sock.destroy(); return; }
      let i;
      while ((i = this._buf.indexOf('\n')) >= 0) {
        const line = this._buf.slice(0, i);
        this._buf = this._buf.slice(i + 1);
        if (!line) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        try { this._onMsg(m); } catch (e) { console.error('[pty-holder] message handling failed:', e?.message); }
      }
    });
    sock.on('error', () => { /* close 會接著來 */ });
    sock.on('close', () => {
      if (this._sock !== sock) return;
      this._sock = null;
      this._attached = false;
      this._clearAttachIdle();
      this._rejectWaiters(new Error('holder connection closed'));
      if (!this._exited && !this._detached && this._pid) this._reconnect();
    });
  }

  _onMsg(m) {
    // 關機斷線之後還在路上的訊息（例如 exit）不處理：那是下一個 server 的事
    if (this._detached) return;
    switch (m.t) {
      case 'data': {
        this._kickAttachIdle();
        const buf = Buffer.from(String(m.d || ''), 'base64');
        if (Number.isInteger(m.s)) {
          // 重新 attach 時 holder 從 from 開始補，正常不會重複；保險起見丟掉已經收過的部分
          const begin = m.s - buf.length;
          if (m.s <= this._seq) return;
          const piece = begin < this._seq ? buf.subarray(this._seq - begin) : buf;
          this._seq = m.s;
          for (const cb of this._dataCbs) cb(piece);
        } else {
          for (const cb of this._dataCbs) cb(buf);
        }
        return;
      }
      case 'exit':
        this._finish({
          exitCode: Number.isInteger(m.code) ? m.code : (m.code ?? null),
          signal: m.signal ?? undefined,
          // holder 被要求結束（登出、關機）才結束的：算中斷，不是 session 自己結束
          terminated: m.terminated === true,
        });
        return;
      case 'attached':
        this._kickAttachIdle();
        // 斷線太久，holder 的 ring 已經沒有我們缺的那段（中間掉了一些輸出）：請前端整個重播
        if (m.gap && this._seq > 0) this.emit('resync');
        this._resolve('attached', m);
        return;
      default:
        this._resolve(m.t, m);
    }
  }

  // timeoutMs = 0：不設逾時（由呼叫端自己處理）
  _wait(t, timeoutMs) {
    return new Promise((res, rej) => {
      const entry = { res, rej };
      const list = this._waiters.get(t) || [];
      list.push(entry);
      this._waiters.set(t, list);
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const l = this._waiters.get(t) || [];
          const i = l.indexOf(entry);
          if (i >= 0) l.splice(i, 1);
          rej(new Error(`holder ${t} timeout`));
        }, timeoutMs);
        timer.unref?.();
      }
      entry.res = (v) => { if (timer) clearTimeout(timer); res(v); };
      entry.rej = (e) => { if (timer) clearTimeout(timer); rej(e); };
    });
  }

  _resolve(t, m) {
    if (t === 'error') {
      // 錯誤回應給所有在等的人
      for (const [, list] of this._waiters) for (const w of list.splice(0)) w.rej(new Error(m.message || m.code || 'holder error'));
      return;
    }
    const list = this._waiters.get(t);
    if (list?.length) list.shift().res(m);
  }

  _rejectWaiters(err) {
    for (const [, list] of this._waiters) for (const w of list.splice(0)) w.rej(err);
  }

  _sendRaw(msg) {
    const sock = this._sock;
    if (!sock || sock.destroyed) return false;
    try { sock.write(JSON.stringify(msg) + '\n'); return true; } catch { return false; }
  }

  _flushPending() {
    const list = this._pending;
    this._pending = [];
    for (const m of list) this._sendRaw(m);
    if (this._killSignalPending) { const sig = this._killSignalPending; this._killSignalPending = null; this.kill(sig); }
  }

  // 連線斷了但 PTY 應該還在（holder 斷掉讀太慢的 server、或短暫錯誤）：重連並從斷掉的地方接著收。
  // 確定 holder 不在了（連線被拒 / socket 不見 / holder 行程不在）才當成 PTY 結束；只是慢就一直重試到 RECONNECT_WINDOW_MS
  async _reconnect() {
    if (this._reconnecting) return;
    this._reconnecting = true;
    const deadline = Date.now() + RECONNECT_WINDOW_MS;
    let gone = false;
    try {
      while (!this._exited && !this._detached && Date.now() < deadline) {
        if (this._holderPid && !this._pidAlive(this._holderPid)) {
          gone = true;
          try { unlinkSync(this.socketPath); } catch {}
          break;
        }
        try {
          const info = await this._connectHello(Math.min(HELLO_TIMEOUT_MS, Math.max(300, deadline - Date.now())), { retry: false });
          if (this._exited || this._detached) { try { this._sock?.destroy(); } catch {} return; }
          if (info.id !== this.id) { gone = true; break; }
          await this.attach(this._seq, ATTACH_IDLE_TIMEOUT_MS);
          if (this._exited || this._detached) { try { this._sock?.destroy(); } catch {} }
          return;
        } catch (e) {
          try { this._sock?.destroy(); } catch {}
          if (holderGone(e)) {
            gone = true;
            if (e?.code === 'ECONNREFUSED') { try { unlinkSync(this.socketPath); } catch {} }
            break;
          }
          await sleep(500);
        }
      }
      if (this._exited || this._detached) return;
      // 不管是確定不在還是一直連不上：當成 PTY 結束（holder 還活著的話，接續時的舊行程檢查會擋住重複的 claude）
      if (!gone) console.error(`[pty-holder] holder for ${this.id} unreachable for ${RECONNECT_WINDOW_MS / 1000}s, giving up`);
      this._finish({ exitCode: null, signal: undefined, lost: 'holder_lost' });
    } finally {
      this._reconnecting = false;
    }
  }

  _pidAlive(pid) {
    try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
  }

  _fail(reason) {
    this._finish({ exitCode: null, signal: undefined, lost: reason });
  }

  _finish(payload) {
    if (this._exited) return;
    this._exited = true;
    this._pending = [];
    this._clearAttachIdle();
    for (const cb of this._exitCbs) {
      try { cb(payload); } catch (e) { console.error('[pty-holder] exit handler failed:', e?.message); }
    }
  }

  _dispose() {
    this._detached = true;
    this._clearAttachIdle();
    try { this._sock?.destroy(); } catch {}
    this._sock = null;
  }
}
