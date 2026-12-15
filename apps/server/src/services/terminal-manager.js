import { randomUUID } from 'node:crypto';
import {
  createWriteStream, mkdirSync, existsSync, openSync, readSync, fstatSync, closeSync, readdirSync, statSync, unlinkSync,
} from 'node:fs';
import { resolve, join, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { EventEmitter } from 'node:events';
import { parseColor, sanitizeColor } from './colors.js';
import { resolveBin } from './bin-resolve.js';
import { httpError } from './accounts-common.js';
import { parseAccountNumber, serverConfigDirPinError } from './claude-accounts.js';
import { LocalPtyBackend } from './pty-backend.js';
import { pidAlive, processCommand, looksLikeClaude, sameProcess } from './proc-info.js';

const RING_MAX = 2000;
// chunk 數之外再限總 bytes：避免大量輸出（例如 cat 大檔）讓單一 session 吃掉幾百 MB
const RING_MAX_BYTES = 4 * 1024 * 1024;

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 30;
const COLS_MIN = 20, COLS_MAX = 500;
const ROWS_MIN = 5, ROWS_MAX = 200;

// 兩階段強制終止：SIGTERM → 等 5s → SIGKILL → 再等 2s 收尾
const KILL_TERM_TIMEOUT_MS = 5000;
const KILL_FORCE_TIMEOUT_MS = 2000;

// 結束的 session 的 ring 留多久（之後清掉省記憶體；要看時再從 log 檔尾端讀回來）
const EXITED_RING_KEEP_MS = 10 * 60 * 1000;
// 從 log 檔還原畫面時切成的 chunk 大小
const LOG_TAIL_CHUNK = 64 * 1024;
// resize 寫 DB 的 debounce
const SIZE_PERSIST_DELAY_MS = 2000;
// 自動接續：一個接完隔多久再開下一個；只接多久以內中斷的
const AUTO_RESUME_GAP_MS = 1500;
const AUTO_RESUME_MAX_AGE_MS = 24 * 3600 * 1000;
// 接續出來的 session 跑不到這麼久就又中斷，算崩潰迴圈：自動接續不再碰它（手動照樣可以）
const AUTO_RESUME_MIN_RUN_MS = 10 * 60 * 1000;
// server 重啟時，holder 連得上但沒回應的，重試這麼多次（每次間隔 ADOPT_RETRY_GAP_MS）
const ADOPT_RETRIES = 3;
const ADOPT_RETRY_GAP_MS = 2000;
// 舊行程的開始時間跟 record 的 started_at 差超過這個值，就當成 pid 被別的行程重用了
const PID_START_TOLERANCE_MS = 15000;

// 只把無關 secret 的環境變數傳給 PTY 子進程；避免 SESSION_SECRET / GOOGLE_CLIENT_ID
// 等被 spawn 出來的 shell 看見或寫進 session log。
const SAFE_ENV_KEYS = [
  'HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'TERM_PROGRAM', 'TERM_PROGRAM_VERSION',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'TMPDIR',
  // setup 寫的是 $CLAUDE_CONFIG_DIR/settings.json：spawn 出來的 claude 要讀同一份才會跑到 CODD 的 hooks / statusline
  'CLAUDE_CONFIG_DIR',
];

// 阻擋 user-supplied profile.env 注入危險 key
const BLOCKED_ENV_PREFIX = ['LD_', 'DYLD_', 'NODE_OPTIONS'];
const BLOCKED_ENV_EXACT = new Set(['PATH', 'NODE_PATH']);

function sanitizeProfileEnv(envObj) {
  if (!envObj || typeof envObj !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(envObj)) {
    if (BLOCKED_ENV_EXACT.has(k)) continue;
    if (BLOCKED_ENV_PREFIX.some(p => k.startsWith(p))) continue;
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function expandHome(p) {
  if (!p) return p;
  if (p.startsWith('~')) return resolve(homedir(), p.slice(1).replace(/^\//, ''));
  return p;
}

function clampDim(v, min, max, fallback) {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

// 只有「開互動 session」的形式才接 --session-id：單純 `claude`，或第一個參數是 flag / 帶引號的 prompt。
// `claude mcp list`、`claude doctor`、`claude update` 這類子指令不認 --session-id，接上去會直接報錯退出；
// 子指令清單每版都在變，所以用正面表列。沒接上的（例如沒加引號的單字 prompt）仍會靠 hook 的 CODD_TERMINAL_ID 連結
const CLAUDE_CMD_RE = /^\s*claude(\s*$|\s+['"-])/;
const SESSION_FLAG_RE = /(^|\s)(-c|-r|--continue|--resume|--session-id|--fork-session)(\s|=|$)/;
// 換行 = 另一條指令、# = 後面接的 flag 會被當註解吃掉，這兩種也不能直接往後接
const SHELL_CONTROL_RE = /[;&|<>`\n\r#]|\$\(/;
// profile 自己帶了 --settings：再接一個會把它蓋掉（後面的贏），這時不接 CODD 的權限設定
const SETTINGS_FLAG_RE = /(^|\s)--settings(\s|=|$)/;
// 續接用的 Claude session id 只接受 UUID（會直接接進 shell 指令）
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEADING_CLAUDE_RE = /^\s*claude/;
const MAX_PIN_NUMBER = 9999;

const DEFAULT_ACCOUNT = Object.freeze({ mode: 'default', number: null });
const ACCOUNT_CHOICE_ERROR = 'account 必須是 default 或帳號編號';

// project env 有這些就不能固定帳號：claude 會改用它們指定的憑證，不是 #N 的登入。
// CLAUDE_SECURESTORAGE_CONFIG_DIR（連空字串都算）指定 claude 讀哪一個 keychain 項目，cswap 的 session 模式不會清掉它；
// 其他幾個是 cswap 的 AUTH_OVERRIDE_ENV_VARS：session 模式會清掉，但同帳號快速路徑原樣傳下去
const PIN_BLOCKED_ENV_KEYS = [
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
];

// 會吃掉後面一個值的 claude 旗標（`--model opus` 的 opus 不是 prompt）。--debug 的值可有可無，有接字就會被它吃掉
const VALUE_FLAGS = new Set([
  '--model', '--fallback-model', '--permission-mode', '--settings', '--setting-sources', '--session-id',
  '--system-prompt', '--system-prompt-file', '--append-system-prompt', '--append-system-prompt-file',
  '--output-format', '--input-format', '--json-schema', '--agent', '--agents', '--permission-prompt-tool',
  '--max-turns', '--max-budget-usd', '--debug', '-d',
]);
// 吃掉後面所有不是旗標的字（commander 的 <values...>）
const VARIADIC_FLAGS = new Set([
  '--mcp-config', '--add-dir', '--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools',
  '--tools', '--betas', '--plugin-dir',
]);

// 把指令拆成 shell 的字（只處理單引號、雙引號、反斜線；isInteractiveClaude 已經排除其他 shell 語法）。
// 引號沒有成對回 null
function shellWords(command) {
  const s = String(command ?? '');
  const words = [];
  let cur = '';
  let inWord = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (/\s/.test(ch)) {
      if (inWord) { words.push(cur); cur = ''; inWord = false; }
      continue;
    }
    inWord = true;
    if (ch === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) return null;
      cur += s.slice(i + 1, end);
      i = end;
    } else if (ch === '"') {
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === '\\' && j + 1 < s.length) { cur += s[j + 1]; j++; } else cur += s[j];
      }
      if (j >= s.length) return null;
      i = j;
    } else if (ch === '\\' && i + 1 < s.length) {
      cur += s[i + 1];
      i++;
    } else {
      cur += ch;
    }
  }
  if (inWord) words.push(cur);
  return words;
}

// `claude …` 指令裡有沒有 prompt（位置參數）。重開接續對話時用：`claude --resume <id> "prompt"` 會把 prompt
// 當成新訊息在接回來的對話裡再送一次（等於把開場指令重做一遍），所以有 prompt 的不接續。
// 判斷不出來的一律當成有（寧可開新對話，也不要重送）：不認得的旗標當成不吃值，後面接的字算 prompt
export function hasPromptArg(command) {
  const words = shellWords(command);
  if (!words || !words.length) return true;
  for (let i = 1; i < words.length;) {
    const w = words[i];
    if (w === '--') return i + 1 < words.length;
    if (w.length > 1 && w.startsWith('-')) {
      i++;
      if (w.includes('=')) continue;
      if (VARIADIC_FLAGS.has(w)) {
        while (i < words.length && !words[i].startsWith('-')) i++;
      } else if (VALUE_FLAGS.has(w) && i < words.length && !words[i].startsWith('-')) {
        i++;
      }
      continue;
    }
    return true;
  }
  return false;
}


// POST /api/terminal/sessions 的 account：沒帶 / null / 'default' = 預設，1..9999 的整數（或純數字字串）= 固定 #N。
// 其他一律 400，不默默當成預設
export function parseAccountChoice(v) {
  if (v === undefined || v === null || v === 'default') return DEFAULT_ACCOUNT;
  const number = parseAccountNumber(v);
  if (number === null) throw httpError(400, ACCOUNT_CHOICE_ERROR);
  return { mode: 'pinned', number };
}

// 互動式 `claude …` 指令：可以安全地往後接 flag 的形式（沒有 shell 控制字元、結尾不是續行的 \\）
export function isInteractiveClaude(command) {
  const cmd = String(command ?? '');
  return CLAUDE_CMD_RE.test(cmd)
    && !SHELL_CONTROL_RE.test(cmd)
    && !cmd.trimEnd().endsWith('\\');
}

// 能用 --resume 接續的指令：互動式 claude、沒有自己指定續接 / fork、沒帶 prompt（帶 prompt 會被當成新訊息再送一次）
export function isResumableCommand(command) {
  return isInteractiveClaude(command) && !SESSION_FLAG_RE.test(String(command ?? '')) && !hasPromptArg(command);
}

// 帶 code 的 HTTP 錯誤：route 會回 { error, code, ...extra }，前端靠 code 決定要怎麼處理
function codedError(status, code, message, extra = null) {
  const err = httpError(status, message);
  err.publicCode = code;
  if (extra) err.extra = extra;
  return err;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// 單引號包起來給 shell：' → '\''
function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// 固定帳號：開頭的 `claude` 換成 `'<cswap>' run <N> --share-history [--require-session] --`，
// `--` 後面的參數 cswap 原樣交給 claude。isolated（N 不是預設帳號）加 --require-session：
// 萬一 exec 當下 N 剛好變成預設帳號，cswap 會拒絕，而不是悄悄跑在預設登入上（CODD 會以為它是獨立登入）。
// 非 isolated 不加，讓 cswap 自己走同帳號快速路徑。參數不合法直接 throw，不退回成預設帳號
function pinPrefix(pin) {
  const n = pin?.number;
  const bin = pin?.cswapPath;
  if (!Number.isInteger(n) || n < 1 || n > MAX_PIN_NUMBER || typeof bin !== 'string' || !isAbsolute(bin)) {
    throw new Error('固定帳號的參數不合法');
  }
  return `${shellQuote(bin)} run ${n} --share-history${pin.isolated === true ? ' --require-session' : ''} --`;
}

// 單純的 `claude …` 指令就帶 --session-id（PTY id 兼任 Claude session id），
// 之後不靠 hook 也能從 transcript 找到這個 session 的標題。
// 有 resumeId（UUID）時改帶 --resume <resumeId>（重開時接續原本的對話），claude_session_id 就是 resumeId。
// 指令裡有 prompt（hasPromptArg）時不接續、照樣開新對話：--resume 會把 prompt 當成新訊息在舊對話裡再送一次。
// 已指定續接 / fork 的、或含 shell 控制字元（往後接 flag 會接錯位置）的一律不動（resumeId 也不用）。
// 有 mcpConfigPath 時再接 --mcp-config（CODD 的 artifact MCP）：-c / --resume 也接（跟 --session-id 不同），
// 一定放在最後面，因為 --mcp-config 吃多個值，放在 prompt 前面會把 prompt 當成設定檔。
// 有 settingsPath（自動允許 mcp__codd-artifacts 的權限設定檔）時，在 --mcp-config 前面接 --settings；
// profile 自己已經有 --settings 就不接（只略過這一段，--mcp-config 照接）。
// pin（{ cswapPath, number, isolated }）：上面都組好之後，再把開頭的 claude 換成 cswap run（見 pinPrefix）。
// 只有互動式 claude 能固定，其他指令帶 pin 會 throw。
export function buildSpawnCommand(command, id, { mcpConfigPath, settingsPath, resumeId, pin } = {}) {
  const cmd = String(command ?? '');
  const interactive = isInteractiveClaude(cmd);
  if (pin && !interactive) throw new Error('只有互動式 claude 指令能固定帳號');
  if (!interactive) return { command: cmd, claude_session_id: null, mcp: false, pinned: false };
  const linkSession = !SESSION_FLAG_RE.test(cmd);
  const resume = linkSession && typeof resumeId === 'string' && UUID_RE.test(resumeId) && !hasPromptArg(cmd)
    ? resumeId
    : null;
  const mcp = typeof mcpConfigPath === 'string' && mcpConfigPath.length > 0;
  const prefix = pin ? pinPrefix(pin) : null;
  if (!linkSession && !mcp && !prefix) return { command: cmd, claude_session_id: null, mcp: false, pinned: false };
  let out = cmd.trimEnd();
  if (linkSession) out += resume ? ` --resume ${resume}` : ` --session-id ${id}`;
  if (mcp) {
    if (typeof settingsPath === 'string' && settingsPath.length > 0 && !SETTINGS_FLAG_RE.test(cmd)) {
      out += ` --settings ${shellQuote(settingsPath)}`;
    }
    out += ` --mcp-config ${shellQuote(mcpConfigPath)}`;
  }
  // 用函式當替換值：路徑裡的 $& 之類不會被 String.replace 當成特殊樣式
  if (prefix) out = out.replace(LEADING_CLAUDE_RE, () => prefix);
  return {
    command: out,
    claude_session_id: linkSession ? (resume ?? id) : null,
    mcp,
    pinned: Boolean(prefix),
  };
}

function expandConfigDir(v) {
  if (typeof v !== 'string' || !v.trim()) return null;
  const p = expandHome(v.trim());
  return p.startsWith('/') ? resolve(p) : null;
}

export class TerminalManager {
  // mcp：McpTokens（CODD artifact MCP）或 null。null 時 spawn 行為與沒有這個功能時完全相同
  // claudeAccounts：ClaudeAccounts（固定帳號要查帳號清單與 cswap）；null 時只能開預設帳號的 session
  // hasTranscript(cwd, claudeSessionId)：重開時判斷能不能 --resume；沒給就一律開新對話
  // reportedSessionId(terminalId)：hook / statusline 回報的目前 Claude session id（/clear 之後會換）；沒給就只看 record
  // store：SessionStore（session 寫進 SQLite，server 重啟後還原 / 接續）；null 時跟以前一樣只放記憶體
  // backend：開 PTY 的方式（pty-backend.js）。預設 in-process；HolderPtyBackend = 每個 session 一個 holder 行程，server 重啟不會斷
  // adoptBackend：server 重啟後接回既有 holder 用（沒給就用 backend；關掉 holder 之後，之前開的 holder session 照樣接得回來）
  // onResumed(oldId, newId)：接續成功（真的帶了 --resume）之後呼叫，例如把 artifact 的 origin 換到新 session
  // sessionInUse(terminalId, claudeSessionId)：這段對話是不是在別的 claude 行程裡開著（→ pid | null）
  constructor({
    profiles, logDir, shell = process.env.SHELL || '/bin/zsh', mcp = null,
    claudeAccounts = null, hasTranscript = null, reportedSessionId = null,
    store = null, backend = null, adoptBackend = null, onResumed = null, sessionInUse = null,
    retentionDays = 14,
  }) {
    this.profiles = profiles;
    this.logDir = resolve(logDir);
    this.shell = shell;
    this.mcp = mcp || null;
    this.claudeAccounts = claudeAccounts || null;
    this.hasTranscript = typeof hasTranscript === 'function' ? hasTranscript : null;
    this.reportedSessionId = typeof reportedSessionId === 'function' ? reportedSessionId : null;
    this.store = store || null;
    this.localBackend = new LocalPtyBackend();
    this.backend = backend || this.localBackend;
    this.adoptBackend = adoptBackend || (typeof this.backend.adopt === 'function' ? this.backend : null);
    this.onResumed = typeof onResumed === 'function' ? onResumed : null;
    this.sessionInUse = typeof sessionInUse === 'function' ? sessionInUse : null;
    this.retentionDays = Number.isFinite(retentionDays) && retentionDays > 0 ? retentionDays : 14;
    // ClaudeSwitchCoordinator 正在切換預設帳號（計數）：這段時間不接受新的固定帳號 session（見 _assertNotSwitching）
    this._accountSwitching = 0;
    this._shuttingDown = false;
    this._shutdownReason = 'shutdown';
    // 結束時非同步寫 DB 的工作（關機時等它們）
    this._pendingWrites = new Set();
    // 同一個 session 同時只能有一個重開 / 接續在跑（兩台裝置同時按）
    this._locks = new Set();
    this.sessions = new Map();
    mkdirSync(this.logDir, { recursive: true });

    // 同步保險：process 'exit' 是同步事件，event loop 已停，無法 await。
    // 這裡只是「人都要走了還是禮貌敲一下」，讓還活著的 in-process PTY 收到 SIGTERM。
    // 真正等子進程死乾淨的邏輯在 index.js 的 shutdown() 裡 await terminal.shutdown()。
    // holder 持有的 session 不動：server 不在時它們照常跑，下一個 server 接回來（MCP 設定檔也要留著）
    process.on('exit', () => {
      for (const s of this.sessions.values()) {
        if (s.status === 'running' && s._pty && !s._pty.persistent) {
          try { s._pty.kill('SIGTERM'); } catch {}
          // 設定檔裡有 token：同步刪掉（漏掉的下次啟動由 McpTokens.cleanupStale() 清）
          if (s._mcp) this._revokeMcp(s.id);
        }
      }
    });
  }

  list() {
    return [...this.sessions.values()]
      .sort((a, b) => a.order - b.order)
      .map(s => this._toJson(s));
  }

  has(id) {
    return this.sessions.has(id);
  }

  // 側欄拖曳排序：ids 依新順序排最前面，沒列到的（例如已停止的）維持原本相對順序接在後面
  reorder(ids) {
    const listed = [];
    const seen = new Set();
    for (const id of ids) {
      const s = this.sessions.get(id);
      if (s && !seen.has(id)) { seen.add(id); listed.push(s); }
    }
    const rest = [...this.sessions.values()]
      .filter(s => !seen.has(s.id))
      .sort((a, b) => a.order - b.order);
    [...listed, ...rest].forEach((s, i) => { s.order = i; });
    this.store?.reorder([...this.sessions.values()].map(s => ({ id: s.id, order: s.order })));
    return this.list();
  }

  _nextOrder() {
    let max = -1;
    for (const s of this.sessions.values()) if (s.order > max) max = s.order;
    return max + 1;
  }

  get(id) {
    const s = this.sessions.get(id);
    return s ? this._toJson(s) : null;
  }

  // 寫 bytes 進 PTY stdin（給 /input route 用）
  // 回傳：null = session 不存在；false = session 已結束；true = 成功 write
  write(id, bytes) {
    const s = this.sessions.get(id);
    if (!s) return null;
    if (s.status !== 'running' || !s._pty) return false;
    // holder 的 handle 在送不出去時（server 正在關機斷線）回 false；in-process 的沒有回傳值
    return s._pty.write(bytes) !== false;
  }

  // 給 JSON /log API 用：取最後 N 個 chunk、concat 後 decode 成 utf8 string
  // 注意：lines 參數是「最近 N 個 PTY chunk」，不是真正的「行數」（歷史遺留命名）
  logTail(id, lines = 200) {
    const s = this.sessions.get(id);
    if (!s) return null;
    this._ensureRing(s);
    const ring = s.output_ring;
    const tail = ring.slice(Math.max(0, ring.length - lines));
    return Buffer.concat(tail).toString('utf8');
  }

  // account：'default' / null / 沒帶 = 預設帳號，整數 N = 固定 #N（不合法 throw 400，見 parseAccountChoice）。
  // resumeId：內部用（respawn），API 不開放
  async spawn({ profile_id, cols, rows, account, resumeId } = {}) {
    const choice = parseAccountChoice(account);
    this._assertNotSwitching(choice);
    const plan = await this._prepare(profile_id, choice);
    // 等帳號清單的期間切換可能開始了：開 PTY 前再看一次（這之後到 _launch 都是同步的，切換流程一定看得到這個 session）
    this._assertNotSwitching(choice);
    return this._launch(plan, { cols, rows, resumeId });
  }

  // 帳號切換流程（ClaudeSwitchCoordinator）包住整段切換：期間開的固定帳號 session 會用切換前的清單判斷 isolated，
  // 切換流程也看不到它（不會被問、不會被重開），所以直接擋。預設帳號的 session 不受影響
  beginAccountSwitch() { this._accountSwitching++; }
  endAccountSwitch() { this._accountSwitching = Math.max(0, this._accountSwitching - 1); }
  _assertNotSwitching(choice) {
    if (choice?.mode === 'pinned' && this._accountSwitching > 0) {
      throw codedError(409, 'switching', '正在切換 Claude 帳號，等切換完成再開固定帳號的 session');
    }
  }

  // spawn / restart / respawn 共用的事前檢查：全部在 kill 舊的、發 MCP 設定檔、開 PTY 之前做，失敗什麼都不留。
  // accounts：給切換流程用，直接用這份帳號清單（不再查 cswap list）
  async _prepare(profile_id, choice, { accounts = null } = {}) {
    const profile = this.profiles.get(profile_id);
    if (!profile) {
      const err = new Error(`launch profile not found: ${profile_id}`);
      err.status = 404;
      throw err;
    }
    const cwd = expandHome(profile.cwd);
    if (!existsSync(cwd)) {
      const err = new Error(`cwd does not exist: ${cwd}`);
      err.status = 422;
      throw err;
    }
    const account = await this._resolveAccount(profile, choice, { list: accounts });
    return { profile, cwd, account };
  }

  // 帳號選擇 → { mode, number, isolated, cswapPath }。isolated = #N 不是目前的預設帳號（跑 cswap session 模式、獨立登入）。
  // 清單用 claudeAccounts.get({ refresh: true })：快取超過 5 秒就重抓（規格原本是 ≤ 20 秒的快取；
  // 主機上直接 cswap switch / cswap auto 換了預設帳號時，舊快取會把 isolated 判斷錯，而且錯的值會一直留在 record）。
  // list：呼叫端已經有的清單（切換流程）就直接用
  async _resolveAccount(profile, choice, { list: given = null } = {}) {
    if (choice?.mode !== 'pinned') return { mode: 'default', number: null, isolated: false, cswapPath: null };
    const n = choice.number;
    if (!Number.isInteger(n) || n < 1 || n > MAX_PIN_NUMBER) throw httpError(400, ACCOUNT_CHOICE_ERROR);
    if (!isInteractiveClaude(profile.command)) {
      throw httpError(422, '這個 project 的指令不是互動式 claude，不能固定帳號');
    }
    const profileEnv = sanitizeProfileEnv(profile.env);
    if (Object.hasOwn(profileEnv, 'CLAUDE_CONFIG_DIR')) {
      throw httpError(422, '這個 project 已用環境變數指定 CLAUDE_CONFIG_DIR，不能再固定帳號');
    }
    const blockedKey = PIN_BLOCKED_ENV_KEYS.find(k => Object.hasOwn(profileEnv, k));
    if (blockedKey) {
      throw httpError(422, `這個 project 的環境變數有 ${blockedKey}，claude 會改用它指定的憑證，不能固定帳號`);
    }
    const accounts = this.claudeAccounts;
    if (!accounts) throw httpError(503, 'cswap 無法使用');
    // cswap list 用的是 ClaudeAccounts 的 env（正式環境就是 process.env）
    const serverErr = serverConfigDirPinError(accounts.env ?? process.env);
    if (serverErr) throw httpError(422, serverErr);
    let list = given && typeof given === 'object' ? given : null;
    if (!list) {
      try { list = await accounts.get({ refresh: true }); } catch { list = null; }
    }
    if (!list?.available) throw httpError(503, list?.error || 'cswap 無法使用');
    const bin = this._cswapBin();
    if (!bin.path) throw httpError(503, bin.error || 'cswap 無法使用');
    const acc = Array.isArray(list.accounts) ? list.accounts.find(a => a?.number === n) : null;
    if (!acc) throw httpError(404, `找不到帳號 #${n}`);
    if (acc.status === 'api_key') throw httpError(422, `#${n} 是 API key 帳號，cswap 不支援固定（session 模式）`);
    return { mode: 'pinned', number: n, isolated: list.active_number !== n, cswapPath: bin.path };
  }

  // 跟帳號清單同一支 cswap（ClaudeAccounts.cswapBin）；沒有這個方法的替身才自己找
  _cswapBin() {
    const accounts = this.claudeAccounts;
    if (typeof accounts?.cswapBin === 'function') return accounts.cswapBin();
    const bin = resolveBin('cswap', accounts?.env ?? process.env);
    return { path: bin.path, error: bin.path ? null : '找不到 cswap，安裝後即可切換帳號' };
  }

  // 舊 session 的帳號選擇（restart / respawn 沿用）
  _choiceOf(s) {
    return s.account_mode === 'pinned' && Number.isInteger(s.account_number)
      ? { mode: 'pinned', number: s.account_number }
      : DEFAULT_ACCOUNT;
  }

  async _launch({ profile, cwd, account }, { cols, rows, resumeId = null } = {}) {
    if (this._shuttingDown) throw httpError(503, 'server 正在關機，稍後再開 session');
    const id = randomUUID();
    const pinned = account.mode === 'pinned';

    const safeEnv = Object.fromEntries(
      SAFE_ENV_KEYS
        .map(k => [k, process.env[k]])
        .filter(([, v]) => typeof v === 'string')
    );
    const env = {
      ...safeEnv,
      ...sanitizeProfileEnv(profile.env),
      CODD_TERMINAL_ID: id,
      TERM: 'xterm-256color',
    };
    // 固定帳號：CLAUDE_CONFIG_DIR 交給 cswap（session 模式由它自己設；同帳號快速路徑用預設的 ~/.claude）
    if (pinned) delete env.CLAUDE_CONFIG_DIR;

    const size = {
      cols: clampDim(cols, COLS_MIN, COLS_MAX, DEFAULT_COLS),
      rows: clampDim(rows, ROWS_MIN, ROWS_MAX, DEFAULT_ROWS),
    };
    // 互動式 claude 才發 artifact MCP 的 token + 設定檔（token 只在設定檔裡，不進 env、不進 record）。
    // 發不出來（例如磁碟問題）就照舊開 session，只是沒有 artifact 工具
    let mcpConfigPath = null;
    let settingsPath = null;
    if (this.mcp && isInteractiveClaude(profile.command)) {
      try {
        mcpConfigPath = this.mcp.issue(id).configPath;
      } catch (e) {
        console.error('[terminal] artifact MCP config not issued:', e?.code || e?.message);
      }
      // 自動允許 artifact 工具的權限設定檔（CODD_ARTIFACTS_AUTO_ALLOW=0 時回 null）。寫不出來就照舊，只是每次要按同意
      if (mcpConfigPath && typeof this.mcp.ensureSettings === 'function') {
        try {
          settingsPath = this.mcp.ensureSettings();
        } catch (e) {
          console.error('[terminal] artifact MCP settings not written:', e?.code || e?.message);
        }
      }
    }
    let spawnCmd;
    try {
      spawnCmd = buildSpawnCommand(profile.command, id, {
        mcpConfigPath,
        settingsPath,
        resumeId,
        pin: pinned ? { cswapPath: account.cswapPath, number: account.number, isolated: account.isolated } : null,
      });
    } catch (e) {
      if (mcpConfigPath) this._revokeMcp(id);
      throw e;
    }

    const logPath = join(this.logDir, `${id}.log`);
    const spawnReq = {
      id, file: this.shell, args: ['-i', '-c', spawnCmd.command],
      name: 'xterm-256color', cols: size.cols, rows: size.rows, cwd, env, logPath,
    };

    // encoding: null → onData 回 Buffer，整條路（log / ring / SSE base64）
    // 都不做 string 解碼，避免 multi-byte UTF-8（box drawing、emoji、ellipsis 等）
    // 被截 byte。xterm.js 端自己會做 UTF-8 + ANSI escape 的跨 chunk 拼接。
    // holder 起不來（同步失敗）就退回 in-process，session 照樣開，只是 server 重啟時會中斷
    let handle;
    try {
      handle = this.backend.spawn(spawnReq);
    } catch (e) {
      if (this.backend !== this.localBackend) {
        console.error('[terminal] pty holder unavailable, falling back to in-process PTY:', e?.code || e?.message);
        try {
          handle = this.localBackend.spawn(spawnReq);
        } catch (e2) {
          if (mcpConfigPath) this._revokeMcp(id);
          throw e2;
        }
      } else {
        if (mcpConfigPath) this._revokeMcp(id);
        throw e;
      }
    }

    // holder 自己寫 log（server 不在的時候也要寫）；in-process 的由這裡寫
    const logStream = handle.writesLog ? null : this._openLog(logPath);

    const record = this._baseRecord({
      id,
      profile_id: profile.id,
      profile_name: profile.name,
      command: profile.command,
      cwd,
      pid: Number.isInteger(handle.pid) ? handle.pid : null,
      status: 'running',
      started_at: new Date().toISOString(),
      // 新開的接在列表最後，既有 session 的位置（和 Alt+數字）不會跟著位移
      order: this._nextOrder(),
      cols: size.cols,
      rows: size.rows,
      claude_session_id: spawnCmd.claude_session_id,
      // 標記色：開的時候繼承 project（launch profile）的預設色，之後可以各自改（setColor）
      color: sanitizeColor(profile.color),
      // Claude 帳號：'default' = 跟著預設登入（側欄切換時跟著換）；'pinned' = 固定 #account_number（cswap run）。
      // account_isolated：開的時候 #N 不是預設帳號 → cswap session 模式（獨立登入）；false = 跑在預設登入上。
      // API 只露出 _toJson 的 account
      account_mode: pinned ? 'pinned' : 'default',
      account_number: pinned ? account.number : null,
      account_isolated: pinned && account.isolated === true,
      backend: handle.persistent ? 'holder' : 'local',
      // 有沒有掛上 artifact MCP（只記布林；token / 設定檔路徑不放 record）
      _mcp: spawnCmd.mcp,
      // 這個 PTY 實際的 CLAUDE_CONFIG_DIR（profile env 可以換掉）：只給 artifact 通知查 session registry 用，不進 API。
      // 固定且 isolated 時由 cswap 決定（session 目錄），這裡不知道，靠 hook 回報的 config_dir
      _claude_config_dir: pinned && account.isolated ? null : expandConfigDir(env.CLAUDE_CONFIG_DIR),
    });
    record._pty = handle;
    record._logStream = logStream;
    record._exitPromise = new Promise(r => { record._resolveExit = r; });
    if (handle.persistent) record._spawnReq = spawnReq;

    this._wire(record, handle);
    this.sessions.set(id, record);
    this.store?.insert(this._persistFields(record));
    return this._toJson(record);
  }

  // record 的共同欄位（新開、從 DB 還原、接回 holder 都用這個）
  _baseRecord(fields) {
    const emitter = new EventEmitter();
    emitter.setMaxListeners(50); // 允許多個 SSE client 同時訂閱
    return {
      id: null,
      profile_id: null,
      profile_name: null,
      command: '',
      cwd: '',
      pid: null,
      status: 'exited',
      started_at: null,
      exited_at: null,
      exit_code: null,
      restart_count: 0,
      removed: false,
      order: 0,
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      controller_client_id: null,
      claude_session_id: null,
      last_reported_session_id: null,
      // restart() / 接續後指向接手的新 session id（resolveLive 沿這條鏈找還活著的那個）
      replaced_by: null,
      color: null,
      account_mode: 'default',
      account_number: null,
      account_isolated: false,
      // local = PTY 在這個 server 行程裡；holder = 由 PTY holder 行程持有（server 重啟不會斷）
      backend: 'local',
      // 因為 server 停止 / 崩潰 / holder 不見而結束
      interrupted_at: null,
      interrupt_reason: null,
      resume_attempts: 0,
      // 使用者按了 KILL / 移除：之後結束不算「中斷」
      _killRequested: false,
      _mcp: false,
      _claude_config_dir: null,
      // 呼叫端給的欄位蓋過上面的預設值（下面的是每個 record 一定要新建的執行期狀態，不能被蓋）
      ...fields,
      log_path: join(this.logDir, `${fields.id}.log`),
      output_ring: [],
      _ring_bytes: 0,
      // true = ring 還沒從 log 檔讀回來（從 DB 還原的已結束 session、或結束很久被清掉 ring 的）
      _ringLazy: false,
      _pty: null,
      _logStream: null,
      _emitter: emitter,
      _exitPromise: Promise.resolve(),
      _resolveExit: null,
      _killing: false,
      _sizeTimer: null,
      _ringTimer: null,
      // holder 還沒開好 PTY 之前留著 spawn 參數（含 env，只在記憶體）：holder 起不來時改用 in-process 重開
      _spawnReq: null,
    };
  }

  _openLog(logPath) {
    let stream;
    try {
      stream = createWriteStream(logPath, { flags: 'a' });
    } catch (e) {
      console.error('[terminal] session log not opened:', e?.code || e?.message);
      return null;
    }
    // 沒接 'error' 的話，硬碟滿（ENOSPC）或目錄被刪會變成 uncaught exception
    stream.on('error', (e) => {
      if (!stream._coddReported) console.error('[terminal] session log write failed:', e?.code || e?.message);
      stream._coddReported = true;
    });
    return stream;
  }

  // 把 PTY handle 的事件接到 record：log、ring、SSE、結束處理
  _wire(record, handle) {
    handle.onData(chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const logStream = record._logStream;
      if (logStream && !logStream.destroyed) logStream.write(buf);
      this._pushRing(record, buf);
      record._emitter.emit('data', buf);
    });
    handle.onExit((payload) => this._onPtyExit(record, payload || {}));
    // holder 的 PTY 開好之後才知道 pid
    handle.on?.('pid', (pid) => {
      if (!Number.isInteger(pid)) return;
      record.pid = pid;
      record._spawnReq = null;
      this.store?.update(record.id, { pid });
    });
    // 跟 holder 斷線太久、中間掉了輸出：讓前端重新連線、整個重播
    handle.on?.('resync', () => record._emitter.emit('resync'));
  }

  _pushRing(record, buf) {
    if (record._ringLazy) this._ensureRing(record);
    const ring = record.output_ring;
    ring.push(buf);
    record._ring_bytes += buf.length;
    // 至少留最新一個 chunk，其餘從最舊的開始丟
    let drop = 0;
    while (ring.length - drop > 1
      && (ring.length - drop > RING_MAX || record._ring_bytes > RING_MAX_BYTES)) {
      record._ring_bytes -= ring[drop].length;
      drop++;
    }
    if (drop) ring.splice(0, drop);
  }

  _onPtyExit(record, { exitCode, signal, lost, beforeSpawn, pendingInput, terminated } = {}) {
    if (record.status === 'exited' && !record._pty) return;
    // holder 起不來、而且還沒叫它開 PTY：改用 in-process 開同一個指令（同一個 id、同一份 MCP 設定），使用者不會察覺。
    // 用現在的尺寸（等待期間可能 resize 過），等待期間打的字補寫進去
    if (lost && beforeSpawn && record._spawnReq && !record._killRequested && !this._shuttingDown) {
      const req = { ...record._spawnReq, cols: record.cols, rows: record.rows };
      record._spawnReq = null;
      try {
        const local = this.localBackend.spawn(req);
        console.error(`[terminal] pty holder failed (${lost}); session ${record.id} started in-process instead`);
        record._pty = local;
        record.backend = 'local';
        record.pid = Number.isInteger(local.pid) ? local.pid : null;
        record._logStream = this._openLog(record.log_path);
        this._wire(record, local);
        this.store?.update(record.id, { backend: 'local', pid: record.pid });
        for (const buf of pendingInput || []) {
          try { local.write(buf); } catch {}
        }
        return;
      } catch (e) {
        console.error('[terminal] in-process fallback failed:', e?.code || e?.message);
      }
    }
    record._spawnReq = null;
    const now = new Date().toISOString();
    record.status = 'exited';
    record.exited_at = now;
    if (lost) {
      // holder 不見了（被殺、重開機）或根本沒起來
      record.exit_code = lost === 'holder_lost' ? null : lost;
      if (lost === 'holder_lost' && !record._killRequested) {
        record.interrupted_at = now;
        record.interrupt_reason = 'holder_lost';
      }
    } else {
      record.exit_code = signal ? `signal:${signal}` : (exitCode ?? null);
      // holder 被要求結束（登出、關機時系統送的 SIGTERM）而結束：算中斷，之後可以接續
      if (terminated && !record._killRequested) {
        record.interrupted_at = now;
        record.interrupt_reason = 'holder_lost';
      }
      // server 關機（或崩潰後的收尾）時順手收掉的 in-process session：算中斷，重啟後可以接續
      if (this._shuttingDown && record.backend === 'local' && !record._killRequested) {
        record.interrupted_at = now;
        record.interrupt_reason = this._shutdownReason;
      }
    }
    const handle = record._pty;
    record._pty = null;
    try { record._logStream?.end(); } catch {}
    record._logStream = null;
    if (record._mcp) this._revokeMcp(record.id);
    if (record._sizeTimer) { clearTimeout(record._sizeTimer); record._sizeTimer = null; }
    record._emitter.emit('exit', { exitCode, signal });
    record._resolveExit?.({ exitCode, signal });
    this.store?.update(record.id, {
      status: 'exited', exited_at: record.exited_at, exit_code: record.exit_code == null ? null : String(record.exit_code),
      interrupted_at: record.interrupted_at, interrupt_reason: record.interrupt_reason,
      cols: record.cols, rows: record.rows,
    });
    // holder 等這個確認才結束（server 停機期間結束的，下次接回時對完帳也會送）
    try { handle?.ackExit?.(); } catch {}
    // /clear 之後的 session id 記進 DB：hook 檔被清掉時，接續還找得到對話
    if (this.reportedSessionId && this.store) {
      const p = Promise.resolve()
        .then(() => this.reportedSessionId(record.id))
        .then((sid) => {
          if (typeof sid === 'string' && UUID_RE.test(sid) && sid !== record.last_reported_session_id) {
            record.last_reported_session_id = sid;
            this.store?.update(record.id, { last_reported_session_id: sid });
          }
        })
        .catch(() => {})
        .finally(() => this._pendingWrites.delete(p));
      // 關機時要等它寫完再關 DB
      this._pendingWrites.add(p);
    }
    this._scheduleRingRelease(record);
  }

  // 結束一陣子、沒人在看的 session 把 ring 放掉（要看時再從 log 檔讀回來）
  _scheduleRingRelease(record) {
    if (record._ringTimer) clearTimeout(record._ringTimer);
    record._ringTimer = setTimeout(() => {
      record._ringTimer = null;
      if (record.status !== 'exited') return;
      if (record._emitter.listenerCount('data') > 0) return this._scheduleRingRelease(record);
      record.output_ring = [];
      record._ring_bytes = 0;
      record._ringLazy = true;
      return undefined;
    }, EXITED_RING_KEEP_MS);
    record._ringTimer.unref?.();
  }

  // ring 還沒讀回來就從 log 檔尾端讀（最多 RING_MAX_BYTES）。開頭對齊到第一個換行或 ESC，避免從半個字元 / 半個控制序列開始
  _ensureRing(record) {
    if (!record._ringLazy) return;
    record._ringLazy = false;
    record.output_ring = [];
    record._ring_bytes = 0;
    let fd;
    try { fd = openSync(record.log_path, 'r'); } catch { return; }
    try {
      const size = fstatSync(fd).size;
      const len = Math.min(size, RING_MAX_BYTES);
      if (len <= 0) return;
      const start = size - len;
      const buf = Buffer.alloc(len);
      let got = 0;
      while (got < len) {
        const n = readSync(fd, buf, got, len - got, start + got);
        if (!n) break;
        got += n;
      }
      let off = 0;
      if (start > 0) {
        const lim = Math.min(got, 65536);
        let i = 0;
        while (i < lim && buf[i] !== 0x0a && buf[i] !== 0x1b) i++;
        if (i < lim) off = buf[i] === 0x0a ? i + 1 : i;
        else while (off < got && (buf[off] & 0xc0) === 0x80) off++;
      }
      for (let i = off; i < got; i += LOG_TAIL_CHUNK) {
        const piece = Buffer.from(buf.subarray(i, Math.min(got, i + LOG_TAIL_CHUNK)));
        record.output_ring.push(piece);
        record._ring_bytes += piece.length;
      }
    } catch (e) {
      console.error('[terminal] session log tail read failed:', e?.code || e?.message);
    } finally {
      try { closeSync(fd); } catch {}
    }
    // 讀回來的 ring 一樣過一陣子沒人看就放掉
    if (record.status === 'exited') this._scheduleRingRelease(record);
  }

  // DB 欄位（session-store 的 FIELD_MAP 用的名字）
  _persistFields(s) {
    return {
      id: s.id,
      profile_id: s.profile_id,
      profile_name: s.profile_name,
      command: s.command,
      cwd: s.cwd,
      status: s.status,
      backend: s.backend,
      pid: s.pid,
      started_at: s.started_at,
      exited_at: s.exited_at,
      exit_code: s.exit_code == null ? null : String(s.exit_code),
      interrupted_at: s.interrupted_at,
      interrupt_reason: s.interrupt_reason,
      kill_requested: s._killRequested,
      restart_count: s.restart_count,
      removed: s.removed,
      order: s.order,
      cols: s.cols,
      rows: s.rows,
      color: s.color,
      claude_session_id: s.claude_session_id,
      last_reported_session_id: s.last_reported_session_id,
      claude_config_dir: s._claude_config_dir,
      replaced_by: s.replaced_by,
      account_mode: s.account_mode,
      account_number: s.account_number,
      account_isolated: s.account_isolated,
      mcp: s._mcp,
      resume_attempts: s.resume_attempts,
    };
  }

  // DB 的列 → record（還沒接 PTY）
  _recordFromRow(row, extra = {}) {
    return this._baseRecord({
      id: row.id,
      profile_id: row.profile_id,
      profile_name: row.profile_name,
      command: row.command,
      cwd: row.cwd,
      pid: Number.isInteger(row.pid) ? row.pid : null,
      status: row.status === 'running' ? 'running' : 'exited',
      started_at: row.started_at,
      exited_at: row.exited_at,
      // DB 存成文字：數字的轉回數字，跟執行中結束的 session 回傳的型別一致
      exit_code: typeof row.exit_code === 'string' && /^-?\d+$/.test(row.exit_code) ? Number(row.exit_code) : row.exit_code,
      restart_count: row.restart_count || 0,
      removed: !!row.removed,
      order: Number.isInteger(row.sort_order) ? row.sort_order : 0,
      cols: Number.isInteger(row.cols) ? row.cols : DEFAULT_COLS,
      rows: Number.isInteger(row.rows) ? row.rows : DEFAULT_ROWS,
      claude_session_id: row.claude_session_id,
      last_reported_session_id: row.last_reported_session_id,
      replaced_by: row.replaced_by,
      color: sanitizeColor(row.color),
      account_mode: row.account_mode === 'pinned' ? 'pinned' : 'default',
      account_number: Number.isInteger(row.account_number) ? row.account_number : null,
      account_isolated: !!row.account_isolated,
      backend: row.backend === 'holder' ? 'holder' : 'local',
      interrupted_at: row.interrupted_at,
      interrupt_reason: row.interrupt_reason,
      resume_attempts: row.resume_attempts || 0,
      _killRequested: !!row.kill_requested,
      _mcp: !!row.mcp,
      _claude_config_dir: row.claude_config_dir || null,
      ...extra,
    });
  }

  // ---------- server 重啟後的還原 ----------

  // 啟動時（listen 之前）呼叫一次：
  // 1. 接手同一個 data_dir 裡、owner server 已經不在的 session 列
  // 2. 還標著 running 的：holder 持有的 → 接回來（同一個 id 繼續跑）；確定接不回來或 in-process 的 → 已結束 + 中斷
  // 3. 中斷的、最近結束的（和它們被取代前的舊 id）放回列表（ring 等要看時才從 log 讀）
  // adoptMcp(id)：接回來的 session 有掛 artifact MCP 時，讓 McpTokens 從設定檔認回它的 token
  // → { adopted（接回、還在跑的）, interrupted }
  async restore({ adoptMcp = null } = {}) {
    if (!this.store) return { adopted: 0, interrupted: 0 };
    this.store.claimOrphans();
    let adopted = 0;
    let interrupted = 0;
    const running = this.store.ownedRunning();
    await Promise.all(running.map(async (row) => {
      if (this.sessions.has(row.id)) return;
      if (row.backend === 'holder' && this.adoptBackend) {
        const ok = await this._tryAdopt(row, adoptMcp);
        if (ok === 'running') { adopted++; return; }
        if (ok === 'exited') {
          if (this.sessions.get(row.id)?.interrupted_at) interrupted++;
          return;
        }
        // holder 不在了，而且從來沒回報過 PTY 的 pid：PTY 根本沒開起來，沒有對話可以接續
        if (ok === 'never' || !Number.isInteger(row.pid)) {
          // 開 session 開到一半 server 就掛了：PTY 從來沒開起來，沒有對話可以接續
          const now = new Date().toISOString();
          this.store.update(row.id, { status: 'exited', exited_at: now, exit_code: 'holder_start_failed' });
          return;
        }
      }
      // PTY 已經不在了（in-process 的跟著上一個 server 結束；holder 的確定連不上）
      const now = new Date().toISOString();
      const fields = { status: 'exited', exited_at: now, exit_code: null };
      if (!row.kill_requested) {
        fields.interrupted_at = now;
        fields.interrupt_reason = row.backend === 'holder' ? 'holder_lost'
          : (row.interrupt_reason === 'crash' || row.interrupt_reason === 'shutdown' ? row.interrupt_reason : 'crash');
        interrupted++;
      }
      // /clear 之後的 session id：上一個 server 沒來得及記（被 kill -9），趁 hook 檔還在補進 DB
      if (this.reportedSessionId) {
        try {
          const sid = await this.reportedSessionId(row.id);
          if (typeof sid === 'string' && UUID_RE.test(sid)) fields.last_reported_session_id = sid;
        } catch { /* 沒有就算了 */ }
      }
      this.store.update(row.id, fields);
    }));
    // 先刪掉保留期以前的，再放回列表
    this.store.prune(this.retentionDays);
    const ended = this.store.ownedEnded({
      retentionDays: this.retentionDays,
      endedDays: Math.min(7, this.retentionDays),
    });
    for (const row of ended) {
      if (this.sessions.has(row.id)) continue;
      const rec = this._recordFromRow(row, { status: 'exited' });
      rec._ringLazy = true;
      this.sessions.set(row.id, rec);
    }
    // 被重開 / 接續之前的舊 id（一層）：開著舊 id 的分頁看得到 replaced_by，會自己跟到新的
    for (const row of this.store.ownedPredecessors([...this.sessions.keys()])) {
      if (this.sessions.has(row.id) || row.status === 'running') continue;
      const rec = this._recordFromRow(row, { status: 'exited' });
      rec._ringLazy = true;
      this.sessions.set(row.id, rec);
    }
    return { adopted, interrupted };
  }

  // 接回 holder：→ 'running' | 'exited'（接回了，但 PTY 在 server 停機期間已經結束）| 'never'（holder 還沒開 PTY）
  //   | null（確定不在 / 一直接不上）
  async _tryAdopt(row, adoptMcp) {
    let mcpTouched = false;
    const giveUp = () => {
      // 放棄了才撤銷 MCP token（會刪設定檔）；重試期間不能刪，不然重試成功的 session 也沒有 artifact 工具
      if (mcpTouched) this._revokeMcp(row.id);
      return null;
    };
    for (let attempt = 0; attempt <= ADOPT_RETRIES; attempt++) {
      if (attempt) await sleep(ADOPT_RETRY_GAP_MS);
      let got = null;
      try { got = await this.adoptBackend.adopt(row.id); } catch { got = { uncertain: true }; }
      if (!got) return giveUp();
      if (got.neverStarted) { giveUp(); return 'never'; }
      if (got.uncertain) continue;
      const live = got.info?.state === 'running';
      // 先認回 MCP token 再接資料：接回的那一刻 claude 可能正好在呼叫 artifact 工具。
      // 之後才發現 PTY 已經結束的，結束處理會照常撤銷
      let mcpLost = false;
      if (row.mcp && adoptMcp && live) {
        let mcpAdopted = false;
        try { mcpAdopted = !!adoptMcp(row.id); } catch { mcpAdopted = false; }
        if (mcpAdopted) mcpTouched = true;
        else {
          mcpLost = true;
          console.error(`[terminal] artifact MCP token for ${row.id} not recovered; artifact tools in that session will fail`);
        }
      }
      try {
        await this._adoptHolder(row, got);
        // token 認不回來：當成沒掛 artifact 工具（通知不再往這個 session 打字，叫它用一個用不了的工具）
        const rec = this.sessions.get(row.id);
        if (mcpLost && rec) {
          rec._mcp = false;
          this.store?.update(row.id, { mcp: false });
        }
        return this.sessions.get(row.id)?.status === 'running' ? 'running' : 'exited';
      } catch (e) {
        console.error('[terminal] adopt pty holder failed:', e?.message || e);
        const rec = this.sessions.get(row.id);
        if (rec && rec._pty === got.handle) this.sessions.delete(row.id);
        try { got.handle._dispose?.(); } catch {}
      }
    }
    // 連得上卻一直接不起來：當成不在（holder 其實還活著的話，接續時的舊行程檢查會擋住重複的 claude）
    console.error(`[terminal] pty holder for ${row.id} did not respond; marking the session interrupted`);
    return giveUp();
  }

  async _adoptHolder(row, { handle, info }) {
    const record = this._recordFromRow(row, { status: 'running' });
    if (Number.isInteger(info.pid)) record.pid = info.pid;
    if (Number.isInteger(info.cols) && info.cols > 0) record.cols = info.cols;
    if (Number.isInteger(info.rows) && info.rows > 0) record.rows = info.rows;
    record._pty = handle;
    record._exitPromise = new Promise(r => { record._resolveExit = r; });
    this._wire(record, handle);
    // 先放進列表（attach 補資料的期間 PTY 可能就結束了，結束處理要找得到它）
    this.sessions.set(row.id, record);
    await handle.attach(0);
    this.store?.update(row.id, { pid: record.pid, cols: record.cols, rows: record.rows });
  }

  // 關機（index.js 的 shutdown）。reason：'shutdown'（正常重啟）| 'crash'（uncaughtException 之後的收尾）
  // - holder 持有的 session：斷線就好，繼續跑，下一個 server 接回來
  // - in-process 的：先在 DB 標中斷原因，再 SIGTERM → SIGKILL（跟以前一樣），重啟後可以接續
  async shutdown({ reason = 'shutdown' } = {}) {
    this._shuttingDown = true;
    this._shutdownReason = reason === 'crash' ? 'crash' : 'shutdown';
    this.store?.markShutdown(this._shutdownReason);
    const tasks = [];
    for (const s of this.sessions.values()) {
      if (s.status !== 'running' || !s._pty) continue;
      if (s._pty.persistent) {
        try { s._pty.detach(); } catch {}
        continue;
      }
      tasks.push(this.kill(s.id, { requested: false }));
    }
    await Promise.all(tasks);
    // 結束時非同步寫 DB 的（/clear 之後的 session id）：等一下再讓呼叫端關 DB
    if (this._pendingWrites.size) {
      await Promise.race([Promise.allSettled([...this._pendingWrites]), sleep(1000)]);
    }
  }

  // 刪掉保留期以前的 session 列、沒有對應列的舊 log 檔、沒人在聽的 holder socket
  prune() {
    if (!this.store) return;
    this.store.prune(this.retentionDays);
    const keep = this.store.allIds();
    const cutoff = Date.now() - this.retentionDays * 86400_000;
    let names = [];
    try { names = readdirSync(this.logDir); } catch { names = []; }
    for (const n of names) {
      const m = /^([0-9a-f-]{36})\.log$/i.exec(n);
      if (!m || keep.has(m[1]) || this.sessions.has(m[1])) continue;
      const p = join(this.logDir, n);
      try { if (statSync(p).mtimeMs < cutoff) unlinkSync(p); } catch {}
    }
    const liveIds = new Set([...this.sessions.values()].filter(s => s.status === 'running').map(s => s.id));
    Promise.resolve(this.adoptBackend?.cleanup?.({ retentionDays: this.retentionDays, liveIds }))
      .catch(() => {});
  }

  // ---------- 結束 / 重開 / 接續 ----------

  // requested：使用者要求的（KILL / 移除 / 重開）→ 之後結束不算中斷；server 關機順手收掉的傳 false
  async kill(id, { requested = true } = {}) {
    const s = this.sessions.get(id);
    if (!s) return null;
    if (s.status !== 'running' || !s._pty) return this._toJson(s);
    if (requested && !s._killRequested) {
      s._killRequested = true;
      // 先寫 DB 再送訊號：送到一半 server 崩潰，重啟後也不會把它當成中斷
      this.store?.update(id, { kill_requested: true });
    }

    // 已經在收尾就接著等同一個 exitPromise，不要重發訊號
    if (!s._killing) {
      s._killing = true;
      try { s._pty.kill('SIGTERM'); } catch {}
    }

    // 階段 1：等 graceful exit
    await this._waitExitOrTimeout(s, KILL_TERM_TIMEOUT_MS);

    // 階段 2：還活著就升級成 SIGKILL，再給一點時間讓 kernel reap
    if (s.status === 'running' && s._pty) {
      try { s._pty.kill('SIGKILL'); } catch {}
      await this._waitExitOrTimeout(s, KILL_FORCE_TIMEOUT_MS);
    }
    return this._toJson(s);
  }

  _waitExitOrTimeout(s, ms) {
    let to;
    const timer = new Promise(r => { to = setTimeout(r, ms); });
    return Promise.race([s._exitPromise, timer]).finally(() => clearTimeout(to));
  }

  // soft-delete：從預設列表移除（保留在 Map 供 filter 顯示）。
  // 若還在跑就先 kill 乾淨，避免出現「隱藏但仍在跑」的殭屍 session。
  async remove(id) {
    const s = this.sessions.get(id);
    if (!s) return null;
    if (s.status === 'running') await this.kill(id);
    s.removed = true;
    this.store?.update(id, { removed: true });
    return this._toJson(s);
  }

  _assertNotShuttingDown() {
    if (this._shuttingDown) throw httpError(503, 'server 正在關機，稍後再試');
  }

  // 同一個 session 的重開 / 接續不能同時跑
  async _withLock(id, fn) {
    if (this._locks.has(id)) throw codedError(409, 'busy', '這個 session 正在重開或接續，稍後再試');
    this._locks.add(id);
    try {
      return await fn();
    } finally {
      this._locks.delete(id);
    }
  }

  // 重開：沿用舊 session 的帳號選擇（固定 #N 還是固定 #N，isolated 重新判斷），對話不續接（開新的）。
  // 先驗證（project 還在、帳號還能固定）再 kill：驗證失敗就 throw，舊 session 不動
  async restart(id) {
    const s = this.sessions.get(id);
    if (!s) return this._missing(id);
    return this._withLock(id, async () => {
      this._assertNotReplaced(s);
      const choice = this._choiceOf(s);
      // 切換流程會自己重開受影響的固定 session：這段時間手動重開會多開出一個重複的
      this._assertNotSwitching(choice);
      const plan = await this._prepare(s.profile_id, choice);
      this._assertNotSwitching(choice);
      this._assertNotReplaced(s);
      // 關機中不要先把舊的殺掉（holder 的 session 本來活得過關機），新的又開不出來
      this._assertNotShuttingDown();
      if (s.status === 'running') await this.kill(id);
      return this._replace(s, plan);
    });
  }

  // 切換流程 kill 之前先確認這個 session 重開得起來（project 還在、cwd 還在、帳號還能固定）。不行就 throw，
  // 呼叫端就不關它（重開不了的 session 被關掉就回不來了）。accounts：切換前的帳號清單
  async checkRespawn(id, { accounts = null } = {}) {
    const s = this.sessions.get(id);
    if (!s) throw httpError(404, '找不到 session');
    this._assertRespawnable(s);
    await this._prepare(s.profile_id, this._choiceOf(s), { accounts });
  }

  // 列表裡沒有的 id：server 重啟後沒放回列表的舊 id（已經被重開 / 接續過）→ 409 replaced（指到鏈上最新的），其他 → null（404）
  _missing(id) {
    let row = this.store?.get(id);
    if (!row || row.data_dir !== this.store.dataDir || !row.replaced_by) return null;
    let latest = row.replaced_by;
    for (let hops = 0; hops < 20; hops++) {
      const next = this.sessions.get(latest)?.replaced_by ?? this.store.get(latest)?.replaced_by ?? null;
      if (!next) break;
      latest = next;
    }
    throw codedError(409, 'replaced', 'session 已經被重開或接續過了', { replaced_by: latest });
  }

  _assertNotReplaced(s) {
    if (s.replaced_by) {
      throw codedError(409, 'replaced', 'session 已經被重開或接續過了', { replaced_by: s.replaced_by });
    }
  }

  _assertRespawnable(s) {
    if (s.removed) throw codedError(409, 'removed', 'session 已經移除，不重開');
    this._assertNotReplaced(s);
  }

  // 給帳號切換流程用（ClaudeSwitchCoordinator）：把已結束的 session 用同一個 project / 帳號選擇再開起來，
  // 位置、標記色、尺寸沿用，舊的 replaced_by 指到新的。resume 時接續原本的對話（transcript 存在才接，
  // 還沒講過話就開新對話）。accounts：切換後的帳號清單（切換流程給，不再查 cswap list）。
  // 回傳：null = session 不存在；還在跑、已移除、已經被重開過 throw 409
  async respawn(id, { resume = true, accounts = null } = {}) {
    const s = this.sessions.get(id);
    if (!s) return null;
    return this._withLock(id, async () => {
      if (s.status === 'running') throw codedError(409, 'running', 'session 還在執行，不能重開接續');
      this._assertRespawnable(s);
      const plan = await this._prepare(s.profile_id, this._choiceOf(s), { accounts });
      // 等的期間被移除或被重開了：不要再開一個
      this._assertRespawnable(s);
      // transcript 要看新 PTY 實際的 cwd（claude 只在自己 cwd 對應的 projects/ 資料夾找對話）
      const resumeId = resume ? await this._resumableSessionId(s, plan.cwd) : null;
      this._assertRespawnable(s);
      const fresh = await this._replace(s, plan, { resumeId });
      if (resumeId && fresh?.claude_session_id === resumeId) this._notifyResumed(s.id, fresh.id);
      return fresh;
    });
  }

  // 接續中斷（或已結束）的 session：用 --resume 在新的 PTY 接回原本的對話。
  // terminateOld：舊的 claude 行程還在（孤兒）時，先結束它再接續（不然兩個行程會寫同一份對話紀錄）。
  // accounts：一次接很多個時共用的帳號清單
  async resume(id, { terminateOld = false, accounts = null } = {}) {
    const s = this.sessions.get(id);
    if (!s) return this._missing(id);
    return this._withLock(id, async () => {
      if (s.status === 'running') throw codedError(409, 'running', 'session 還在執行，不需要接續');
      this._assertRespawnable(s);
      if (!isResumableCommand(s.command)) {
        throw codedError(422, 'not_resumable', '這個 session 不是可以接續的互動式 claude（或指令帶了 prompt），請用 RESTART 重新執行');
      }
      const choice = this._choiceOf(s);
      this._assertNotSwitching(choice);
      const plan = await this._prepare(s.profile_id, choice, { accounts });
      if (!isResumableCommand(plan.profile.command)) {
        throw codedError(422, 'not_resumable', 'project 的指令已經不是可以接續的互動式 claude，請用 RESTART 重新執行');
      }
      this._assertRespawnable(s);
      // 先找 session 自己的 cwd（project 的 cwd 可能改過），再找 project 現在的 cwd
      const target = await this._resumeTarget(s, [s.cwd, plan.cwd]);
      if (!target) throw codedError(422, 'no_transcript', '找不到這段對話的紀錄，請用 RESTART 開新對話');
      if (target.cwd !== plan.cwd && !existsSync(target.cwd)) {
        throw codedError(422, 'no_transcript', `原本的工作目錄不見了：${target.cwd}`);
      }
      // 舊的 claude 行程還活著（server 被 kill -9 時沒收到 hangup 的孤兒）：不能兩個一起寫同一份對話
      const old = this._oldProcess(s);
      if (old) {
        if (!terminateOld) {
          throw codedError(409, 'old_process_alive', `舊的 claude 行程（pid ${old}）還在執行`, { pid: old });
        }
        if (!(await this._terminateProcess(old))) {
          throw codedError(409, 'old_process_alive', `舊的 claude 行程（pid ${old}）結束不了`, { pid: old });
        }
      }
      // 這段對話在別的 claude 行程裡開著（例如自己在 Terminal.app 跑了 claude --resume）：不是我們的行程，不幫忙關
      if (this.sessionInUse) {
        let pids = [];
        try { pids = await this.sessionInUse(s.id, target.sid); } catch { pids = []; }
        if (Number.isInteger(pids)) pids = [pids];
        const other = (Array.isArray(pids) ? pids : [])
          .find(p => Number.isInteger(p) && p !== s.pid && pidAlive(p) && looksLikeClaude(processCommand(p)));
        if (other) {
          throw codedError(409, 'session_in_use', `這段對話正在另一個 claude 行程（pid ${other}）裡開著，先在那邊結束它`, { pid: other });
        }
      }
      this._assertNotSwitching(choice);
      this._assertRespawnable(s);
      // 關機中開不出新的 session：不要先記接續次數（不然下次會被當成崩潰迴圈）
      this._assertNotShuttingDown();
      s.resume_attempts = (s.resume_attempts || 0) + 1;
      this.store?.bumpResumeAttempts(s.id);
      // 接續出來的新 session 帶著接續次數：它很快又中斷的話（崩潰迴圈），自動接續就不會再碰它
      const fresh = await this._replace(s, { ...plan, cwd: target.cwd }, { resumeId: target.sid, resumeAttempts: s.resume_attempts });
      if (fresh?.claude_session_id === target.sid) this._notifyResumed(s.id, fresh.id);
      return fresh;
    });
  }

  // 依序接續所有中斷的 session（不同時開，免得 CPU / 記憶體尖峰）。auto：server 啟動時的自動接續，條件更嚴：
  // 24 小時內中斷的；接續出來的 session 要先跑滿 10 分鐘才中斷才再自動接（不然就是崩潰迴圈，留給人決定）；
  // 舊行程還在的不處理（old_process_alive，留給人決定）
  async resumeInterrupted({ auto = false } = {}) {
    const now = Date.now();
    // → null = 可以自動接；否則是不接的原因
    const autoSkip = (s) => {
      const at = Date.parse(s.interrupted_at);
      if (!Number.isFinite(at) || now - at >= AUTO_RESUME_MAX_AGE_MS) return 'too_old';
      if ((s.resume_attempts || 0) === 0) return null;
      // 正常重啟（部署、kickstart）中斷的不算崩潰迴圈
      if (s.interrupt_reason === 'shutdown') return null;
      const started = Date.parse(s.started_at || '');
      return Number.isFinite(started) && at - started >= AUTO_RESUME_MIN_RUN_MS ? null : 'crash_loop';
    };
    const skipped = [];
    const cands = [...this.sessions.values()]
      .filter(s => s.status === 'exited' && s.interrupted_at && !s.replaced_by && !s.removed && isResumableCommand(s.command))
      .filter((s) => {
        if (!auto) return true;
        const why = autoSkip(s);
        if (why) skipped.push({ id: s.id, reason: why });
        return !why;
      })
      .sort((a, b) => a.order - b.order);
    let accounts = null;
    if (cands.some(s => s.account_mode === 'pinned') && this.claudeAccounts) {
      try { accounts = await this.claudeAccounts.get({ refresh: true }); } catch { accounts = null; }
    }
    const restarted = [];
    for (const [i, s] of cands.entries()) {
      if (auto && i > 0) await sleep(AUTO_RESUME_GAP_MS);
      if (this._shuttingDown) break;
      try {
        const fresh = await this.resume(s.id, { accounts });
        restarted.push({ from: s.id, to: fresh?.id ?? null, error: fresh ? null : '找不到 session', code: null });
      } catch (e) {
        restarted.push({ from: s.id, to: null, error: String(e?.message || e), code: e?.publicCode ?? null });
      }
    }
    return auto ? { restarted, skipped } : { restarted };
  }

  _notifyResumed(oldId, newId) {
    try { this.onResumed?.(oldId, newId); } catch (e) {
      console.error('[terminal] onResumed failed:', e?.message || e);
    }
  }

  // 要接續的 Claude session id 與要用的 cwd。hook / statusline 有回報（/clear、/resume 之後會跟 record 的不同）就只看回報的：
  // 它還沒有 transcript（/clear 之後還沒講話）就不接，不退回 record 那個（那是使用者清掉的對話）。
  // hook 檔不見時用 DB 記的 last_reported_session_id；都沒有才看 record 的 claude_session_id。
  // transcript 不存在的不算（--resume 一個不存在的對話 claude 會直接結束）
  async _resumeTarget(s, cwds) {
    let reported = null;
    if (this.reportedSessionId) {
      try {
        const r = await this.reportedSessionId(s.id);
        if (typeof r === 'string' && UUID_RE.test(r)) reported = r;
      } catch { /* 讀不到回報就只看 record */ }
    }
    if (!reported && typeof s.last_reported_session_id === 'string' && UUID_RE.test(s.last_reported_session_id)) {
      reported = s.last_reported_session_id;
    }
    const recorded = typeof s.claude_session_id === 'string' && UUID_RE.test(s.claude_session_id)
      ? s.claude_session_id
      : null;
    const sid = reported ?? recorded;
    if (!sid || !this.hasTranscript) return null;
    const seen = new Set();
    for (const cwd of cwds) {
      if (typeof cwd !== 'string' || !cwd || seen.has(cwd)) continue;
      seen.add(cwd);
      try {
        if (await this.hasTranscript(cwd, sid)) return { sid, cwd };
      } catch { /* 換下一個 */ }
    }
    return null;
  }

  async _resumableSessionId(s, cwd) {
    return (await this._resumeTarget(s, [cwd]))?.sid ?? null;
  }

  // 已結束的 session，它的 claude 行程是不是其實還活著（pid 還在、開始時間對得上，不是被重用的 pid）。
  // 查不到開始時間時，命令列看起來是 claude 才算（前端會問使用者要不要結束它，不會直接殺）
  _oldProcess(s) {
    if (s.status === 'running' || s._pty) return null;
    const pid = s.pid;
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || !pidAlive(pid)) return null;
    const same = sameProcess(pid, Date.parse(s.started_at || ''), PID_START_TOLERANCE_MS);
    if (same === false) return null;
    if (same === null && !looksLikeClaude(processCommand(pid))) return null;
    return pid;
  }

  // 結束舊的 claude 行程（連同它的行程群組：pid 是 PTY 的 session leader）。→ true = 已經不在了
  async _terminateProcess(pid) {
    const signal = (sig) => {
      try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch {} }
    };
    const waitGone = async (ms) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (!pidAlive(pid)) return true;
        await sleep(100);
      }
      return !pidAlive(pid);
    };
    signal('SIGTERM');
    if (await waitGone(KILL_TERM_TIMEOUT_MS)) return true;
    signal('SIGKILL');
    return waitGone(KILL_FORCE_TIMEOUT_MS);
  }

  async _replace(s, plan, { resumeId = null, resumeAttempts = 0 } = {}) {
    // 沿用舊 PTY 的尺寸，避免新 session 先以預設 120×30 畫一輪再被 resize
    const fresh = await this._launch(plan, { cols: s.cols, rows: s.rows, resumeId });
    const freshRec = this.sessions.get(fresh.id);
    freshRec.restart_count = (s.restart_count || 0) + 1;
    freshRec.resume_attempts = resumeAttempts;
    // 重開的 session 留在原本的位置，標記色也沿用舊的（包括「已清掉顏色」的 null，不重新繼承 project 色）
    freshRec.order = s.order;
    freshRec.color = sanitizeColor(s.color);
    s.replaced_by = fresh.id;
    this.store?.replace(s.id, this._persistFields(freshRec));
    return this._toJson(freshRec);
  }

  // 帳號切換選「只切換」時：固定 #from 但跑在預設登入上的 session，切換後實際上已跟著預設走，改標成預設。
  // 回傳：null = session 不存在
  followDefaultAccount(id) {
    const s = this.sessions.get(id);
    if (!s) return null;
    s.account_mode = 'default';
    s.account_number = null;
    s.account_isolated = false;
    this.store?.update(id, { account_mode: 'default', account_number: null, account_isolated: false });
    return this._toJson(s);
  }

  // 鏈上的一個節點：列表裡的 record，或只在 DB 裡的舊列（server 重啟前 restart / 接續留下的舊 id）
  _chainNode(id) {
    const s = this.sessions.get(id);
    if (s) return s;
    const row = this.store?.get(id);
    if (!row || row.data_dir !== this.store.dataDir) return null;
    return { id: row.id, status: 'exited', _pty: null, _mcp: !!row.mcp, replaced_by: row.replaced_by || null };
  }

  // 沿著 restart / 接續留下的 replaced_by 找到還在跑的那個 session（最多走 20 層）；找不到回 null。
  // requireMcp：給 artifact 通知用（會往 PTY 打字）。鏈上每一個（含最後活著的那個）都要是掛了 artifact MCP 的
  // 互動式 claude，否則回 null：restart 會用 profile「現在」的指令重開，可能已經改成 bash / codex，不能往裡面打字。
  // 這時回傳值另外帶內部欄位 _claude_config_dir（給 insights 找 session registry；不會出現在 API）
  resolveLive(id, { requireMcp = false } = {}) {
    if (typeof id !== 'string' || !id) return null;
    let cur = this._chainNode(id);
    for (let hops = 0; cur && hops <= 20; hops++) {
      if (requireMcp && cur._mcp !== true) return null;
      if (cur.status === 'running' && cur._pty) {
        if (!requireMcp) return this._toJson(cur);
        return { ...this._toJson(cur), _claude_config_dir: cur._claude_config_dir ?? null };
      }
      if (!cur.replaced_by) return null;
      cur = this._chainNode(cur.replaced_by);
    }
    return null;
  }

  _revokeMcp(id) {
    try { this.mcp?.revoke(id); } catch (e) {
      console.error('[terminal] artifact MCP revoke failed:', e?.code || e?.message);
    }
  }

  // 標記色：color = palette key 或 null（清除）。不合法的值 throw（err.status = 400），不會默默清掉顏色。
  // 回傳：null = session 不存在
  setColor(id, color) {
    const next = parseColor(color);
    const s = this.sessions.get(id);
    if (!s) return null;
    s.color = next;
    this.store?.update(id, { color: next });
    return this._toJson(s);
  }

  // 多台裝置看同一個 PTY 時，PTY 尺寸跟著「最後操作的那台」走（controller_client_id）。
  // 回傳：null = session 不存在；已結束則原樣回傳不動。
  resize(id, cols, rows, clientId = null) {
    const s = this.sessions.get(id);
    if (!s) return null;
    if (s.status !== 'running' || !s._pty) return this._toJson(s);

    const nextCols = clampDim(cols, COLS_MIN, COLS_MAX, s.cols);
    const nextRows = clampDim(rows, ROWS_MIN, ROWS_MAX, s.rows);
    const nextClient = clientId ?? null;
    const sizeChanged = nextCols !== s.cols || nextRows !== s.rows;
    // 同尺寸同 controller 就不重送：前端每次互動都會 claim，避免無謂的 SIGWINCH 讓 TUI 重畫
    if (!sizeChanged && nextClient === s.controller_client_id) return this._toJson(s);

    if (sizeChanged) {
      try { s._pty.resize(nextCols, nextRows); } catch {}
      this._persistSizeSoon(s);
    }
    s.cols = nextCols;
    s.rows = nextRows;
    s.controller_client_id = nextClient;
    s._emitter.emit('resize', { cols: nextCols, rows: nextRows, client_id: nextClient });
    return this._toJson(s);
  }

  _persistSizeSoon(s) {
    if (!this.store) return;
    if (s._sizeTimer) clearTimeout(s._sizeTimer);
    s._sizeTimer = setTimeout(() => {
      s._sizeTimer = null;
      this.store?.update(s.id, { cols: s.cols, rows: s.rows });
    }, SIZE_PERSIST_DELAY_MS);
    s._sizeTimer.unref?.();
  }

  // SSE / WebSocket 用：訂閱 PTY data + exit + resize 事件。回傳 unsubscribe 函式。
  // 若 session 不存在回傳 null（caller 應該回 404）。
  // 若 session 已 exited，仍可訂閱（但只會收到 exit 事件，不會有 data） — caller 通常先 flush ring buffer 已足夠。
  // onResync：跟 PTY holder 斷線時中間掉了輸出，caller 應該斷開讓 client 重新連線（重新拿完整的 ring）
  subscribe(id, { onData, onExit, onResize, onResync } = {}) {
    const s = this.sessions.get(id);
    if (!s) return null;
    if (onData) s._emitter.on('data', onData);
    if (onExit) s._emitter.on('exit', onExit);
    if (onResize) s._emitter.on('resize', onResize);
    if (onResync) s._emitter.on('resync', onResync);
    return () => {
      if (onData) s._emitter.off('data', onData);
      if (onExit) s._emitter.off('exit', onExit);
      if (onResize) s._emitter.off('resize', onResize);
      if (onResync) s._emitter.off('resync', onResync);
    };
  }

  // SSE catch-up 用：拿全部 ring 內容，回 Buffer 直接 base64 不解碼
  logFull(id) {
    const s = this.sessions.get(id);
    if (!s) return null;
    this._ensureRing(s);
    return Buffer.concat(s.output_ring);
  }

  // 結束所有 session（包括 holder 持有的）。正常關機不用這個（用 shutdown()，holder 的會留著）
  async killAll() {
    const tasks = [];
    for (const s of this.sessions.values()) {
      if (s.status === 'running' && s._pty) {
        tasks.push(this.kill(s.id));
      }
    }
    await Promise.all(tasks);
  }

  // 白名單輸出：內部欄位（_emitter / _exitPromise / log_path / _mcp 等）不外流到 API；
  // artifact MCP 的 token 與設定檔路徑本來就不在 record 裡
  _toJson(s) {
    const ended = s.status === 'exited';
    const interrupted = ended && !!s.interrupted_at;
    return {
      id: s.id,
      profile_id: s.profile_id,
      profile_name: s.profile_name,
      command: s.command,
      cwd: s.cwd,
      pid: s.pid,
      status: s.status,
      started_at: s.started_at,
      exited_at: s.exited_at,
      exit_code: s.exit_code,
      restart_count: s.restart_count,
      removed: s.removed,
      order: s.order,
      cols: s.cols,
      rows: s.rows,
      controller_client_id: s.controller_client_id,
      claude_session_id: s.claude_session_id,
      color: sanitizeColor(s.color),
      // 互動式 claude 才有帳號可言；不放 email
      account: isInteractiveClaude(s.command)
        ? {
            mode: s.account_mode === 'pinned' ? 'pinned' : 'default',
            number: s.account_mode === 'pinned' ? s.account_number : null,
            isolated: s.account_mode === 'pinned' && s.account_isolated === true,
          }
        : null,
      output_lines: s.output_ring.length,
      // server 重啟後的還原 / 接續
      interrupted,
      interrupt_reason: interrupted ? (s.interrupt_reason || 'crash') : null,
      resumable: ended && !s.removed && !s.replaced_by && isResumableCommand(s.command)
        && ((typeof s.claude_session_id === 'string' && UUID_RE.test(s.claude_session_id))
          || (typeof s.last_reported_session_id === 'string' && UUID_RE.test(s.last_reported_session_id))),
      replaced_by: s.replaced_by ?? null,
      // PTY 由 holder 持有（server 重啟不會斷）：只對還在跑的有意義
      persistent: s.status === 'running' && s.backend === 'holder',
    };
  }
}
