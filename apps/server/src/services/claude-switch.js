// 切換 Claude 預設帳號時，顧到「固定帳號」的 session（POST /api/accounts/claude/switch）。
//
// 會受影響的（running、沒被移除、互動式 claude 且固定帳號）：
//   leave：固定 #from、跑在預設登入上（非 isolated）。切換後預設登入變成 #to，它會跟著跑到 #to
//   join ：固定 #to、跑在 cswap session 模式（isolated）。切換後 #to 同時有預設登入與 session 模式兩份登入，
//          OAuth refresh token 輪替後其中一份會被登出
// from 不知道（預設登入不是 cswap 存過的帳號、或清單讀不到）時 leave 判斷不了，但 join 只跟 to 有關，照樣算
// （規格原本寫 from 未知就當沒有受影響的，那樣切到 #to 時不會提醒兩份登入）。
//
// sessions 參數：
//   不帶      → 有受影響的就回 409 pinned_sessions，什麼都不做（前端問完使用者再帶 restart / keep 重送）
//   'restart' → 先驗證（不合法照原本的錯誤回，不 kill 任何東西）→ 確認每個受影響的都重開得起來
//               （重開不了的不關，留著跑，結果標 kept）→ kill 其他受影響的 → 切換 → 一個個 respawn 接續對話。
//               切換失敗也照樣 respawn，免得留下一堆死掉的 session；錯誤照原本的回，body 多帶 restarted
//   'keep'    → 只切換；leave 的改標成預設（它們實際上已跟著預設走），join 的不動
// confirm 參數（選填，前端一定帶）：使用者在 409 看到的 { from, affected: [{ id, effect }] }。
//   伺服器重算的結果跟它不一樣（中間有人開了新的固定 session、或預設帳號在 CODD 外面被換掉）就再回一次 409
//   （body 多 changed: true），不動使用者沒看過的 session
// 沒有受影響的 → 照舊直接切換（sessions / confirm 參數忽略）
//
// 整段切換期間 TerminalManager 不接受新的固定帳號 session（beginAccountSwitch / endAccountSwitch）：
// 那時開的會用切換前的清單判斷 isolated，這裡也看不到它

import { httpError, sanitizeMessage } from './accounts-common.js';
import { parseAccountNumber } from './claude-accounts.js';

const SESSION_MODES = new Set(['restart', 'keep']);
const EFFECTS = new Set(['leave', 'join']);
const RESTART_ERROR_MAX = 120;
const CONFIRM_MAX = 200;

function isRunningPinned(r) {
  return !!r && r.status === 'running' && !r.removed
    && r.account?.mode === 'pinned' && Number.isInteger(r.account.number);
}

/**
 * 純函式：records 是 TerminalManager.list() 的元素，from / to 是切換前後的預設帳號編號。
 * from === to → 沒有受影響的；from 未知（null）→ 只算 join。回傳 [{ id, effect: 'leave' | 'join', number }]
 */
export function planSwitch(records, { from, to } = {}) {
  if (!Number.isInteger(to)) return [];
  const knownFrom = Number.isInteger(from);
  if (knownFrom && from === to) return [];
  const out = [];
  for (const r of Array.isArray(records) ? records : []) {
    if (!isRunningPinned(r)) continue;
    const { number, isolated } = r.account;
    if (knownFrom && number === from && isolated !== true) out.push({ id: r.id, effect: 'leave', number });
    else if (number === to && isolated === true) out.push({ id: r.id, effect: 'join', number });
  }
  return out;
}

/** body.confirm → { from, affected: [{ id, effect }] }；沒帶回 null，格式不對 throw 400 */
export function parseConfirm(v) {
  if (v === undefined || v === null) return null;
  const bad = () => httpError(400, 'confirm 格式不對');
  if (typeof v !== 'object' || Array.isArray(v)) throw bad();
  if (v.from !== null && v.from !== undefined && !Number.isInteger(v.from)) throw bad();
  if (!Array.isArray(v.affected) || v.affected.length > CONFIRM_MAX) throw bad();
  const affected = [];
  for (const x of v.affected) {
    if (!x || typeof x !== 'object' || typeof x.id !== 'string' || !x.id || x.id.length > 64 || !EFFECTS.has(x.effect)) {
      throw bad();
    }
    affected.push({ id: x.id, effect: x.effect });
  }
  return { from: Number.isInteger(v.from) ? v.from : null, affected };
}

/** 使用者確認過的跟伺服器現在算出來的是不是同一組（from 一樣、每個 session 與影響都一樣） */
export function sameAffected(confirm, from, affected) {
  if (!confirm) return true;
  if ((confirm.from ?? null) !== (Number.isInteger(from) ? from : null)) return false;
  const key = (x) => `${x.id}\u0000${x.effect}`;
  const a = new Set(confirm.affected.map(key));
  const b = new Set(affected.map(key));
  if (a.size !== b.size) return false;
  for (const k of b) if (!a.has(k)) return false;
  return true;
}

function shortError(e) {
  return sanitizeMessage(e?.message || '重開失敗', RESTART_ERROR_MAX) || '重開失敗';
}

export class ClaudeSwitchCoordinator {
  // claude：ClaudeAccounts；terminal：TerminalManager
  constructor({ claude, terminal }) {
    this.claude = claude;
    this.terminal = terminal;
    this._busy = false;
  }

  /**
   * 成功回 ClaudeAccounts.switch 的 payload（有處理受影響的 session 時多一個 sessions 欄位）；
   * 失敗 throw（err.status；需要額外欄位時放在 err.body，route 原樣回）
   */
  async switch(input, sessions, confirmInput) {
    const number = parseAccountNumber(input);
    if (number === null) throw httpError(400, '帳號編號必須是正整數');
    if (sessions !== undefined && sessions !== null && !SESSION_MODES.has(sessions)) {
      throw httpError(400, 'sessions 必須是 restart 或 keep');
    }
    const confirm = parseConfirm(confirmInput);
    if (this._busy) throw httpError(409, '另一個切換正在進行中，請稍候');
    this._busy = true;
    this.terminal.beginAccountSwitch?.();
    try {
      return await this._run(number, sessions ?? null, confirm);
    } finally {
      this._busy = false;
      this.terminal.endAccountSwitch?.();
    }
  }

  async _run(to, sessions, confirm) {
    // 沒有任何固定帳號的 session 在跑：不必多跑一次 cswap list，照舊直接切換
    if (!this.terminal.list().some(isRunningPinned)) return this.claude.switch(to);

    let list = null;
    try { list = await this.claude.get({ refresh: true }); } catch { list = null; }
    const from = list?.available && Number.isInteger(list.active_number) ? list.active_number : null;
    const affected = planSwitch(this.terminal.list(), { from, to });
    if (!affected.length) return this.claude.switch(to);

    const changed = Boolean(sessions) && !sameAffected(confirm, from, affected);
    if (!sessions || changed) {
      const err = httpError(409, '有固定帳號的 session 會受影響');
      err.body = { error: err.message, code: 'pinned_sessions', from, to, affected, ...(changed ? { changed: true } : {}) };
      throw err;
    }
    if (sessions === 'keep') return this._keep(to, affected);
    return this._restart(to, list, affected);
  }

  async _keep(to, affected) {
    const result = await this.claude.switch(to);
    for (const a of affected) {
      if (a.effect === 'leave') this.terminal.followDefaultAccount(a.id);
    }
    return { ...result, sessions: { mode: 'keep', restarted: [] } };
  }

  async _restart(to, list, affected) {
    // kill 之前先把切換一定會失敗的情況擋掉（訊息跟 ClaudeAccounts.switch 一樣）
    if (!list?.available) throw httpError(503, list?.error || 'cswap 無法使用');
    const accounts = Array.isArray(list.accounts) ? list.accounts : [];
    if (!accounts.some(a => a?.number === to)) throw httpError(404, `找不到帳號 #${to}`);
    if (typeof this.claude.cswapBin === 'function') {
      const bin = this.claude.cswapBin();
      if (!bin?.path) throw httpError(503, bin?.error || '找不到 cswap，安裝後即可切換帳號');
    }

    // 每個受影響的先確認重開得起來（project 還在、cwd 還在、指令與 env 還能固定、帳號還在）：
    // 重開不了的不關，留著跑（關掉就回不來了），結果標 kept
    const go = [];
    const kept = new Map(); // id → 原因
    for (const a of affected) {
      try {
        await this.terminal.checkRespawn(a.id, { accounts: list });
        go.push(a);
      } catch (e) {
        kept.set(a.id, shortError(e));
      }
    }

    await Promise.all(go.map(a => this.terminal.kill(a.id)));

    let result = null;
    let switchErr = null;
    try {
      result = await this.claude.switch(to);
    } catch (e) {
      switchErr = e;
    }

    // 重開用的帳號清單：不靠快取（切換失敗時快取可能是 available:false，重開會全部 503）
    const after = await this._listAfterSwitch(list, to, result, switchErr);
    // leave 的會變成獨立登入（#from 不再是預設），join 的會跑在預設登入上
    const outcome = new Map();
    for (const a of go) {
      try {
        const fresh = await this.terminal.respawn(a.id, { resume: true, accounts: after });
        outcome.set(a.id, fresh ? { from: a.id, to: fresh.id } : { from: a.id, to: null, error: '找不到 session' });
      } catch (e) {
        console.error('[accounts] respawn after switch failed:', e?.status ?? '', shortError(e));
        outcome.set(a.id, { from: a.id, to: null, error: shortError(e) });
      }
    }
    // 沒關掉的 leave：切換成功後它已經跟著預設登入走了，改標成預設（同「只切換」）
    if (!switchErr) {
      for (const a of affected) {
        if (kept.has(a.id) && a.effect === 'leave') this.terminal.followDefaultAccount(a.id);
      }
    }
    const restarted = affected.map(a => (kept.has(a.id)
      ? { from: a.id, to: null, kept: true, error: kept.get(a.id) }
      : outcome.get(a.id)));

    if (switchErr) {
      let err = switchErr;
      if (!err?.status) {
        console.error('[accounts] claude switch failed:', err?.message);
        err = httpError(500, '切換帳號時發生錯誤');
      }
      err.body = { error: err.message, restarted };
      throw err;
    }
    return { ...result, sessions: { mode: 'restart', restarted } };
  }

  // 切換成功：用 switch 回傳的新清單（重抓失敗就拿切換前的清單、預設帳號改成 to）。
  // 切換失敗：重抓一次（cswap switch 失敗時快取已清掉）；還是不能用就當成沒切換
  // （多半是切換前的 cswap list 就失敗了，cswap switch 根本沒跑）
  async _listAfterSwitch(before, to, result, switchErr) {
    if (!switchErr) {
      if (result?.available) return result;
      const n = parseAccountNumber(result?.switched?.to) ?? to;
      return { ...before, active_number: n };
    }
    let now = null;
    try { now = await this.claude.get(); } catch { now = null; }
    return now?.available ? now : before;
  }
}
