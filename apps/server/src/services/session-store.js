import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pidAlive, sameProcess } from './proc-info.js';

export { pidAlive };

// 終端機 session 的持久化（SQLite 的 terminal_sessions / codd_instances）。
// - 每個 server 行程是一個 instance（隨機 id），每 15 秒更新 heartbeat。session 列記著哪個 instance 在管它（owner_instance）。
// - 啟動時只接手「同一個 data_dir、而且 owner 已經不在」的列（claimOrphans）：開發用的 server、試跑的 server
//   跟常駐的 server 共用同一個 DB 時，不會把對方還活著的 session 標成中斷，更不會拿去接續。
// - 寫入失敗只記 log、不往外丟：這些呼叫有一半在 PTY 的 callback 裡，丟出去就是整個 server 崩潰。
//   apps/mcp 也開同一個 DB，偶爾會遇到 SQLITE_BUSY。

const HEARTBEAT_MS = 15_000;
// 查不到行程開始時間時的備案：heartbeat 超過這麼久沒更新就當那個 server 不在了
const INSTANCE_STALE_MS = 60_000;
// 行程開始時間跟 instance 的 started_at 差在這個範圍內 = 同一個行程（server 啟動到寫入這列之間有載入模組的時間）
const INSTANCE_START_TOLERANCE_MS = 120_000;
const ALIVE_CACHE_MS = 10_000;
const INSTANCE_KEEP_DAYS = 7;

// update() 只收這些欄位（record 欄位名 → DB 欄位名）
const FIELD_MAP = {
  profile_id: 'profile_id',
  profile_name: 'profile_name',
  command: 'command',
  cwd: 'cwd',
  status: 'status',
  backend: 'backend',
  pid: 'pid',
  started_at: 'started_at',
  exited_at: 'exited_at',
  exit_code: 'exit_code',
  interrupted_at: 'interrupted_at',
  interrupt_reason: 'interrupt_reason',
  kill_requested: 'kill_requested',
  restart_count: 'restart_count',
  removed: 'removed',
  order: 'sort_order',
  cols: 'cols',
  rows: 'rows',
  color: 'color',
  claude_session_id: 'claude_session_id',
  last_reported_session_id: 'last_reported_session_id',
  claude_config_dir: 'claude_config_dir',
  replaced_by: 'replaced_by',
  account_mode: 'account_mode',
  account_number: 'account_number',
  account_isolated: 'account_isolated',
  mcp: 'mcp',
  resume_attempts: 'resume_attempts',
};

function iso(ms = Date.now()) {
  return new Date(ms).toISOString();
}

// SQLite 只吃數字 / 字串 / null / Buffer：布林轉 0/1，undefined 轉 null
function dbValue(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

export class SessionStore {
  constructor(db, { dataDir, pid = process.pid } = {}) {
    if (!db) throw new Error('SessionStore: db is required');
    if (!dataDir) throw new Error('SessionStore: dataDir is required');
    this.db = db;
    this.dataDir = resolve(dataDir);
    this.pid = pid;
    this.instanceId = randomUUID();
    this._hb = null;
    this._lastErr = '';
    this._aliveCache = new Map();
    const p = (sql) => db.prepare(sql);
    this.q = {
      insertInstance: p(`INSERT INTO codd_instances (id, pid, data_dir, started_at, heartbeat_at) VALUES (?, ?, ?, ?, ?)`),
      heartbeat: p('UPDATE codd_instances SET heartbeat_at = ? WHERE id = ?'),
      stopInstance: p('UPDATE codd_instances SET stopped_at = ?, heartbeat_at = ? WHERE id = ?'),
      getInstance: p('SELECT * FROM codd_instances WHERE id = ?'),
      pruneInstances: p(`DELETE FROM codd_instances WHERE id != ?
        AND (stopped_at IS NOT NULL OR heartbeat_at < ?) AND heartbeat_at < ?
        AND id NOT IN (SELECT owner_instance FROM terminal_sessions WHERE owner_instance IS NOT NULL)`),
      owners: p(`SELECT DISTINCT owner_instance AS owner FROM terminal_sessions
        WHERE data_dir = ? AND (owner_instance IS NULL OR owner_instance != ?)`),
      claim: p(`UPDATE terminal_sessions SET owner_instance = ?, updated_at = ?
        WHERE data_dir = ? AND owner_instance IS ?`),
      get: p('SELECT * FROM terminal_sessions WHERE id = ?'),
      ownedRunning: p(`SELECT * FROM terminal_sessions WHERE data_dir = ? AND owner_instance = ? AND status = 'running'`),
      ownedInterrupted: p(`SELECT * FROM terminal_sessions WHERE data_dir = ? AND owner_instance = ?
        AND status = 'exited' AND removed = 0 AND replaced_by IS NULL AND interrupted_at IS NOT NULL
        AND interrupted_at >= ? ORDER BY interrupted_at DESC LIMIT ?`),
      ownedEnded: p(`SELECT * FROM terminal_sessions WHERE data_dir = ? AND owner_instance = ?
        AND status = 'exited' AND removed = 0 AND replaced_by IS NULL AND interrupted_at IS NULL
        AND COALESCE(exited_at, updated_at) >= ? ORDER BY COALESCE(exited_at, updated_at) DESC LIMIT ?`),
      markShutdown: p(`UPDATE terminal_sessions SET interrupt_reason = ?, updated_at = ?
        WHERE owner_instance = ? AND status = 'running' AND backend = 'local' AND kill_requested = 0`),
      allIds: p('SELECT id FROM terminal_sessions WHERE data_dir = ?'),
      pruneTails: p(`DELETE FROM terminal_sessions WHERE data_dir = ? AND status = 'exited'
        AND COALESCE(exited_at, updated_at) < ? AND replaced_by IS NULL
        AND (owner_instance IS NULL OR owner_instance = ?)`),
      // 前一輪刪掉了鏈尾，指向它的舊列（restart / 接續之前的 id）也一起刪
      pruneDangling: p(`DELETE FROM terminal_sessions WHERE data_dir = ? AND status = 'exited'
        AND COALESCE(exited_at, updated_at) < ? AND replaced_by IS NOT NULL
        AND replaced_by NOT IN (SELECT id FROM terminal_sessions)
        AND (owner_instance IS NULL OR owner_instance = ?)`),
    };
    this._run(() => {
      const now = iso();
      this.q.insertInstance.run(this.instanceId, this.pid, this.dataDir, now, now);
    }, 'register instance');
  }

  // ---------- instance ----------

  startHeartbeat() {
    if (this._hb) return;
    this._hb = setInterval(() => {
      this._run(() => this.q.heartbeat.run(iso(), this.instanceId), 'heartbeat');
    }, HEARTBEAT_MS);
    this._hb.unref?.();
  }

  // 正常關機：標成已停止，下一個啟動的 server 立刻接手（不用等 heartbeat 過期）
  stop() {
    if (this._hb) { clearInterval(this._hb); this._hb = null; }
    this._run(() => { const now = iso(); this.q.stopInstance.run(now, now, this.instanceId); }, 'stop instance');
  }

  // 那個 server 行程還在不在。先看 pid 與行程開始時間（跟 instance 的 started_at 對得上 = 同一個行程，
  // 不管 heartbeat：Mac 睡眠醒來時 heartbeat 會落後好幾個小時）；查不到開始時間才退回看 heartbeat 新不新
  instanceAlive(instanceId) {
    if (!instanceId) return false;
    if (instanceId === this.instanceId) return true;
    // 要呼叫同步的 ps：同一個 instance 短時間內只查一次
    const hit = this._aliveCache.get(instanceId);
    if (hit && Date.now() - hit.at < ALIVE_CACHE_MS) return hit.alive;
    const alive = this._instanceAlive(instanceId);
    this._aliveCache.set(instanceId, { alive, at: Date.now() });
    if (this._aliveCache.size > 100) this._aliveCache.delete(this._aliveCache.keys().next().value);
    return alive;
  }

  _instanceAlive(instanceId) {
    const row = this._get(() => this.q.getInstance.get(instanceId), 'get instance');
    if (!row) return false;
    if (row.stopped_at) return false;
    // 跟自己同一個 pid（重開機後 pid 重新分配）= 那個 instance 早就不在了
    if (row.pid === this.pid) return false;
    const same = sameProcess(row.pid, Date.parse(row.started_at), INSTANCE_START_TOLERANCE_MS);
    if (same !== null) return same;
    const hb = Date.parse(row.heartbeat_at);
    if (!Number.isFinite(hb) || Date.now() - hb > INSTANCE_STALE_MS) return false;
    return pidAlive(row.pid);
  }

  // 這個 session 是不是另一個還活著的 server 在管（給 MCP 設定檔清理、artifact 通知判斷）。
  // 不限 data_dir：共用同一個 DB、data 目錄不同的 server 也算別人的
  isForeignLive(id) {
    const row = this.get(id);
    if (!row) return false;
    if (!row.owner_instance || row.owner_instance === this.instanceId) return false;
    return this.instanceAlive(row.owner_instance);
  }

  // 接手同一個 data_dir 裡、owner 已經不在的列。只在啟動時呼叫：執行中途接手會搶走剛重啟、還沒起來的 server 的 session
  claimOrphans() {
    const owners = this._get(() => this.q.owners.all(this.dataDir, this.instanceId), 'list owners') || [];
    let claimed = 0;
    for (const { owner } of owners) {
      if (owner && this.instanceAlive(owner)) continue;
      const r = this._get(() => this.q.claim.run(this.instanceId, iso(), this.dataDir, owner ?? null), 'claim');
      claimed += r?.changes ?? 0;
    }
    this._run(() => {
      const cutoff = iso(Date.now() - INSTANCE_KEEP_DAYS * 86400_000);
      this.q.pruneInstances.run(this.instanceId, cutoff, cutoff);
    }, 'prune instances');
    return claimed;
  }

  // ---------- session 列 ----------

  get(id) {
    if (typeof id !== 'string' || !id) return null;
    return this._get(() => this.q.get.get(id), 'get') || null;
  }

  // 自己的 running 列（啟動時接手後要逐一對帳：holder 還在就接回，不在就標中斷）
  ownedRunning() {
    return this._get(() => this.q.ownedRunning.all(this.dataDir, this.instanceId), 'owned running') || [];
  }

  // 要放回列表的已結束列：中斷的（retentionDays 內，最多 interruptedLimit 個）+ 最近正常結束的（endedDays 內 endedLimit 個）
  ownedEnded({ retentionDays = 14, interruptedLimit = 50, endedDays = 7, endedLimit = 12 } = {}) {
    const now = Date.now();
    const a = this._get(() => this.q.ownedInterrupted.all(
      this.dataDir, this.instanceId, iso(now - retentionDays * 86400_000), interruptedLimit), 'owned interrupted') || [];
    const b = this._get(() => this.q.ownedEnded.all(
      this.dataDir, this.instanceId, iso(now - endedDays * 86400_000), endedLimit), 'owned ended') || [];
    return [...a, ...b];
  }

  insert(rec) {
    this._run(() => {
      const row = { ...this._rowFromRecord(rec), id: rec.id, data_dir: this.dataDir, owner_instance: this.instanceId, updated_at: iso() };
      const cols = Object.keys(row);
      this.db.prepare(`INSERT OR REPLACE INTO terminal_sessions (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .run(...cols.map(c => dbValue(row[c])));
    }, 'insert');
  }

  // fields：record 欄位名（見 FIELD_MAP），沒列在裡面的忽略
  update(id, fields) {
    if (typeof id !== 'string' || !id || !fields) return;
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(fields)) {
      const col = FIELD_MAP[k];
      if (!col) continue;
      sets.push(`${col} = ?`);
      vals.push(dbValue(v));
    }
    if (!sets.length) return;
    sets.push('updated_at = ?');
    vals.push(iso());
    this._run(() => this.db.prepare(`UPDATE terminal_sessions SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id), 'update');
  }

  // resume_attempts + 1（接續前先記，崩潰迴圈時自動接續不會一直重來）
  bumpResumeAttempts(id) {
    this._run(() => this.db.prepare('UPDATE terminal_sessions SET resume_attempts = resume_attempts + 1, updated_at = ? WHERE id = ?')
      .run(iso(), id), 'bump resume attempts');
  }

  // 重開 / 接續：新列跟舊列的 replaced_by 一起寫
  replace(oldId, fresh) {
    this._run(() => this.db.transaction(() => {
      this.db.prepare('UPDATE terminal_sessions SET replaced_by = ?, updated_at = ? WHERE id = ?').run(fresh.id, iso(), oldId);
      const row = { ...this._rowFromRecord(fresh), id: fresh.id, data_dir: this.dataDir, owner_instance: this.instanceId, updated_at: iso() };
      const cols = Object.keys(row);
      this.db.prepare(`INSERT OR REPLACE INTO terminal_sessions (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .run(...cols.map(c => dbValue(row[c])));
    })(), 'replace');
  }

  reorder(pairs) {
    this._run(() => this.db.transaction(() => {
      const st = this.db.prepare('UPDATE terminal_sessions SET sort_order = ? WHERE id = ? AND owner_instance = ?');
      for (const { id, order } of pairs) st.run(order, id, this.instanceId);
    })(), 'reorder');
  }

  // 關機：還在跑的 in-process session 先標中斷原因（shutdown / crash），萬一 12 秒的 hard timeout 先到，下次啟動也知道原因
  markShutdown(reason = 'shutdown') {
    const r = reason === 'crash' ? 'crash' : 'shutdown';
    this._run(() => this.q.markShutdown.run(r, iso(), this.instanceId), 'mark shutdown');
  }

  // 被 ids 這些 session 取代的舊列（重開 / 接續前的 id）：放回列表，開著舊 id 的分頁才跟得到新的
  ownedPredecessors(ids) {
    const list = [...ids].filter(x => typeof x === 'string' && x);
    if (!list.length) return [];
    const out = [];
    for (let i = 0; i < list.length; i += 200) {
      const chunk = list.slice(i, i + 200);
      const rows = this._get(() => this.db.prepare(`SELECT * FROM terminal_sessions WHERE data_dir = ? AND owner_instance = ?
        AND removed = 0 AND replaced_by IN (${chunk.map(() => '?').join(', ')})`).all(this.dataDir, this.instanceId, ...chunk),
      'owned predecessors') || [];
      out.push(...rows);
    }
    return out;
  }

  allIds() {
    const rows = this._get(() => this.q.allIds.all(this.dataDir), 'all ids') || [];
    return new Set(rows.map(r => r.id));
  }

  // 刪掉 retentionDays 以前結束的列。只刪鏈尾（沒被接手的），再刪指向已刪列的舊列，
  // 這樣還活著的 session 的 replaced_by 鏈（artifact 用來找建立者）不會被切斷
  prune(retentionDays = 14) {
    const cutoff = iso(Date.now() - retentionDays * 86400_000);
    let total = 0;
    this._run(() => {
      total += this.q.pruneTails.run(this.dataDir, cutoff, this.instanceId).changes;
      for (let i = 0; i < 25; i++) {
        const n = this.q.pruneDangling.run(this.dataDir, cutoff, this.instanceId).changes;
        total += n;
        if (!n) break;
      }
    }, 'prune');
    return total;
  }

  // ---------- 內部 ----------

  _rowFromRecord(rec) {
    const row = {};
    for (const [k, col] of Object.entries(FIELD_MAP)) {
      if (Object.hasOwn(rec, k)) row[col] = rec[k];
    }
    return row;
  }

  _run(fn, what) {
    try { return fn(); } catch (e) { this._report(what, e); return undefined; }
  }

  _get(fn, what) {
    try { return fn(); } catch (e) { this._report(what, e); return undefined; }
  }

  _report(what, e) {
    const msg = `${what}: ${e?.code || ''} ${e?.message || e}`;
    if (msg === this._lastErr) return;
    this._lastErr = msg;
    console.error('[session-store]', msg);
  }
}
