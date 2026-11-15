import pty from '@homebridge/node-pty-prebuilt-multiarch';
import { randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync, existsSync } from 'node:fs';
import { resolve, join, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { EventEmitter } from 'node:events';
import { parseColor, sanitizeColor } from './colors.js';
import { resolveBin } from './bin-resolve.js';
import { httpError } from './accounts-common.js';
import { parseAccountNumber, serverConfigDirPinError } from './claude-accounts.js';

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
  constructor({
    profiles, logDir, shell = process.env.SHELL || '/bin/zsh', mcp = null,
    claudeAccounts = null, hasTranscript = null, reportedSessionId = null,
  }) {
    this.profiles = profiles;
    this.logDir = resolve(logDir);
    this.shell = shell;
    this.mcp = mcp || null;
    this.claudeAccounts = claudeAccounts || null;
    this.hasTranscript = typeof hasTranscript === 'function' ? hasTranscript : null;
    this.reportedSessionId = typeof reportedSessionId === 'function' ? reportedSessionId : null;
    // ClaudeSwitchCoordinator 正在切換預設帳號（計數）：這段時間不接受新的固定帳號 session（見 _assertNotSwitching）
    this._accountSwitching = 0;
    this.sessions = new Map();
    mkdirSync(this.logDir, { recursive: true });

    // 同步保險：process 'exit' 是同步事件，event loop 已停，無法 await。
    // 這裡只是「人都要走了還是禮貌敲一下」，讓還活著的 PTY 收到 SIGTERM。
    // 真正等子進程死乾淨的邏輯在 index.js 的 shutdown() 裡 await killAll()。
    process.on('exit', () => {
      for (const s of this.sessions.values()) {
        if (s.status === 'running' && s._pty) {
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

  // 側欄拖曳排序：ids 依新順序排最前面，沒列到的（例如已停止的）維持原本相對順序接在後面。
  // 順序只放記憶體，跟 PTY 同生命週期（server 重啟後 session 本來就都不在了）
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
    s._pty.write(bytes);
    return true;
  }

  // 給 JSON /log API 用：取最後 N 個 chunk、concat 後 decode 成 utf8 string
  // 注意：lines 參數是「最近 N 個 PTY chunk」，不是真正的「行數」（歷史遺留命名）
  logTail(id, lines = 200) {
    const s = this.sessions.get(id);
    if (!s) return null;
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
      throw httpError(409, '正在切換 Claude 帳號，等切換完成再開固定帳號的 session');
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
    const logStream = createWriteStream(logPath, { flags: 'a' });

    // encoding: null → onData 回 Buffer，整條路（log / ring / SSE base64）
    // 都不做 string 解碼，避免 multi-byte UTF-8（box drawing、emoji、ellipsis 等）
    // 被截 byte。xterm.js 端自己會做 UTF-8 + ANSI escape 的跨 chunk 拼接。
    let ptyProcess;
    try {
      ptyProcess = pty.spawn(
        this.shell,
        ['-i', '-c', spawnCmd.command],
        { name: 'xterm-256color', cols: size.cols, rows: size.rows, cwd, env, encoding: null }
      );
    } catch (e) {
      if (mcpConfigPath) this._revokeMcp(id);
      try { logStream.end(); } catch {}
      throw e;
    }

    const emitter = new EventEmitter();
    emitter.setMaxListeners(50); // 允許多個 SSE client 同時訂閱

    // 讓 kill() 可以 await PTY 真的死掉
    let resolveExit;
    const exitPromise = new Promise(r => { resolveExit = r; });

    const record = {
      id,
      profile_id: profile.id,
      profile_name: profile.name,
      command: profile.command,
      cwd,
      pid: ptyProcess.pid,
      status: 'running',
      started_at: new Date().toISOString(),
      exited_at: null,
      exit_code: null,
      restart_count: 0,
      removed: false,
      // 新開的接在列表最後，既有 session 的位置（和 Alt+數字）不會跟著位移
      order: this._nextOrder(),
      cols: size.cols,
      rows: size.rows,
      controller_client_id: null,
      claude_session_id: spawnCmd.claude_session_id,
      // restart() 後指向接手的新 session id（resolveLive 沿這條鏈找還活著的那個）
      replaced_by: null,
      // 標記色：開的時候繼承 project（launch profile）的預設色，之後可以各自改（setColor）
      color: sanitizeColor(profile.color),
      // Claude 帳號：'default' = 跟著預設登入（側欄切換時跟著換）；'pinned' = 固定 #account_number（cswap run）。
      // account_isolated：開的時候 #N 不是預設帳號 → cswap session 模式（獨立登入）；false = 跑在預設登入上。
      // 跟 PTY 同生命週期，不進 DB；API 只露出 _toJson 的 account
      account_mode: pinned ? 'pinned' : 'default',
      account_number: pinned ? account.number : null,
      account_isolated: pinned && account.isolated === true,
      log_path: logPath,
      output_ring: [],
      _ring_bytes: 0,
      _pty: ptyProcess,
      _logStream: logStream,
      _emitter: emitter,
      _exitPromise: exitPromise,
      _killing: false,
      // 有沒有掛上 artifact MCP（只記布林；token / 設定檔路徑不放 record）
      _mcp: spawnCmd.mcp,
      // 這個 PTY 實際的 CLAUDE_CONFIG_DIR（profile env 可以換掉）：只給 artifact 通知查 session registry 用，不進 API。
      // 固定且 isolated 時由 cswap 決定（session 目錄），這裡不知道，靠 hook 回報的 config_dir
      _claude_config_dir: pinned && account.isolated ? null : expandConfigDir(env.CLAUDE_CONFIG_DIR),
    };

    ptyProcess.onData(chunk => {
      // chunk 此處保證是 Buffer（spawn 時 encoding: null）
      logStream.write(chunk);
      const ring = record.output_ring;
      ring.push(chunk);
      record._ring_bytes += chunk.length;
      // 至少留最新一個 chunk，其餘從最舊的開始丟
      let drop = 0;
      while (ring.length - drop > 1
        && (ring.length - drop > RING_MAX || record._ring_bytes > RING_MAX_BYTES)) {
        record._ring_bytes -= ring[drop].length;
        drop++;
      }
      if (drop) ring.splice(0, drop);
      emitter.emit('data', chunk);
    });

    ptyProcess.onExit(({ exitCode, signal }) => {
      record.status = 'exited';
      record.exited_at = new Date().toISOString();
      record.exit_code = signal ? `signal:${signal}` : exitCode;
      record._pty = null;
      try { logStream.end(); } catch {}
      if (record._mcp) this._revokeMcp(id);
      emitter.emit('exit', { exitCode, signal });
      resolveExit({ exitCode, signal });
    });

    this.sessions.set(id, record);
    return this._toJson(record);
  }

  async kill(id) {
    const s = this.sessions.get(id);
    if (!s) return null;
    if (s.status !== 'running' || !s._pty) return this._toJson(s);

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
    return this._toJson(s);
  }

  // 重開：沿用舊 session 的帳號選擇（固定 #N 還是固定 #N，isolated 重新判斷），對話不續接（開新的）。
  // 先驗證（project 還在、帳號還能固定）再 kill：驗證失敗就 throw，舊 session 不動
  async restart(id) {
    const s = this.sessions.get(id);
    if (!s) return null;
    const choice = this._choiceOf(s);
    // 切換流程會自己重開受影響的固定 session：這段時間手動重開會多開出一個重複的
    this._assertNotSwitching(choice);
    const plan = await this._prepare(s.profile_id, choice);
    this._assertNotSwitching(choice);
    if (s.status === 'running') await this.kill(id);
    return this._replace(s, plan);
  }

  // 切換流程 kill 之前先確認這個 session 重開得起來（project 還在、cwd 還在、帳號還能固定）。不行就 throw，
  // 呼叫端就不關它（重開不了的 session 被關掉就回不來了）。accounts：切換前的帳號清單
  async checkRespawn(id, { accounts = null } = {}) {
    const s = this.sessions.get(id);
    if (!s) throw httpError(404, '找不到 session');
    this._assertRespawnable(s);
    await this._prepare(s.profile_id, this._choiceOf(s), { accounts });
  }

  _assertRespawnable(s) {
    if (s.removed) throw httpError(409, 'session 已經移除，不重開');
    if (s.replaced_by) throw httpError(409, 'session 已經被重開過了');
  }

  // 給帳號切換流程用（ClaudeSwitchCoordinator）：把已結束的 session 用同一個 project / 帳號選擇再開起來，
  // 位置、標記色、尺寸沿用，舊的 replaced_by 指到新的。resume 時接續原本的對話（transcript 存在才接，
  // 還沒講過話就開新對話）。accounts：切換後的帳號清單（切換流程給，不再查 cswap list）。
  // 回傳：null = session 不存在；還在跑、已移除、已經被重開過 throw 409
  async respawn(id, { resume = true, accounts = null } = {}) {
    const s = this.sessions.get(id);
    if (!s) return null;
    if (s.status === 'running') throw httpError(409, 'session 還在執行，不能重開接續');
    this._assertRespawnable(s);
    const plan = await this._prepare(s.profile_id, this._choiceOf(s), { accounts });
    // 等的期間被移除或被重開了：不要再開一個
    this._assertRespawnable(s);
    // transcript 要看新 PTY 實際的 cwd（claude 只在自己 cwd 對應的 projects/ 資料夾找對話）
    const resumeId = resume ? await this._resumableSessionId(s, plan.cwd) : null;
    this._assertRespawnable(s);
    return this._replace(s, plan, { resumeId });
  }

  // 能 --resume 的 Claude session id。hook / statusline 有回報（/clear、/resume 之後會跟 record 的不同）就只看回報的：
  // 它還沒有 transcript（/clear 之後還沒講話）就開新對話，不退回 record 那個（那是使用者清掉的對話）。
  // 沒有回報才看 record 的 claude_session_id。transcript 不存在的不算（--resume 一個不存在的對話 claude 會直接結束）
  async _resumableSessionId(s, cwd) {
    let reported = null;
    if (this.reportedSessionId) {
      try {
        const r = await this.reportedSessionId(s.id);
        if (typeof r === 'string' && UUID_RE.test(r)) reported = r;
      } catch { /* 讀不到回報就只看 record */ }
    }
    const recorded = typeof s.claude_session_id === 'string' && UUID_RE.test(s.claude_session_id)
      ? s.claude_session_id
      : null;
    const sid = reported ?? recorded;
    if (!sid || !this.hasTranscript) return null;
    try {
      return (await this.hasTranscript(cwd, sid)) ? sid : null;
    } catch {
      return null;
    }
  }

  async _replace(s, plan, { resumeId = null } = {}) {
    // 沿用舊 PTY 的尺寸，避免新 session 先以預設 120×30 畫一輪再被 resize
    const fresh = await this._launch(plan, { cols: s.cols, rows: s.rows, resumeId });
    const freshRec = this.sessions.get(fresh.id);
    freshRec.restart_count = (s.restart_count || 0) + 1;
    // 重開的 session 留在原本的位置，標記色也沿用舊的（包括「已清掉顏色」的 null，不重新繼承 project 色）
    freshRec.order = s.order;
    freshRec.color = sanitizeColor(s.color);
    s.replaced_by = fresh.id;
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
    return this._toJson(s);
  }

  // 沿著 restart 留下的 replaced_by 找到還在跑的那個 session（最多走 20 層）；找不到回 null。
  // requireMcp：給 artifact 通知用（會往 PTY 打字）。鏈上每一個（含最後活著的那個）都要是掛了 artifact MCP 的
  // 互動式 claude，否則回 null：restart 會用 profile「現在」的指令重開，可能已經改成 bash / codex，不能往裡面打字。
  // 這時回傳值另外帶內部欄位 _claude_config_dir（給 insights 找 session registry；不會出現在 API）
  resolveLive(id, { requireMcp = false } = {}) {
    if (typeof id !== 'string' || !id) return null;
    let cur = this.sessions.get(id);
    for (let hops = 0; cur && hops <= 20; hops++) {
      if (requireMcp && cur._mcp !== true) return null;
      if (cur.status === 'running' && cur._pty) {
        if (!requireMcp) return this._toJson(cur);
        return { ...this._toJson(cur), _claude_config_dir: cur._claude_config_dir ?? null };
      }
      if (!cur.replaced_by) return null;
      cur = this.sessions.get(cur.replaced_by);
    }
    return null;
  }

  _revokeMcp(id) {
    try { this.mcp?.revoke(id); } catch (e) {
      console.error('[terminal] artifact MCP revoke failed:', e?.code || e?.message);
    }
  }

  // 標記色：color = palette key 或 null（清除）。不合法的值 throw（err.status = 400），不會默默清掉顏色。
  // 跟 order 一樣只放記憶體（server 重啟後 session 本來就都不在了）。回傳：null = session 不存在
  setColor(id, color) {
    const next = parseColor(color);
    const s = this.sessions.get(id);
    if (!s) return null;
    s.color = next;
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
    }
    s.cols = nextCols;
    s.rows = nextRows;
    s.controller_client_id = nextClient;
    s._emitter.emit('resize', { cols: nextCols, rows: nextRows, client_id: nextClient });
    return this._toJson(s);
  }

  // SSE / WebSocket 用：訂閱 PTY data + exit + resize 事件。回傳 unsubscribe 函式。
  // 若 session 不存在回傳 null（caller 應該回 404）。
  // 若 session 已 exited，仍可訂閱（但只會收到 exit 事件，不會有 data） — caller 通常先 flush ring buffer 已足夠。
  subscribe(id, { onData, onExit, onResize } = {}) {
    const s = this.sessions.get(id);
    if (!s) return null;
    if (onData) s._emitter.on('data', onData);
    if (onExit) s._emitter.on('exit', onExit);
    if (onResize) s._emitter.on('resize', onResize);
    return () => {
      if (onData) s._emitter.off('data', onData);
      if (onExit) s._emitter.off('exit', onExit);
      if (onResize) s._emitter.off('resize', onResize);
    };
  }

  // SSE catch-up 用：拿全部 ring 內容，回 Buffer 直接 base64 不解碼
  logFull(id) {
    const s = this.sessions.get(id);
    if (!s) return null;
    return Buffer.concat(s.output_ring);
  }

  // 等所有 PTY 真的死掉才 resolve（並行送訊號，整體最久 = 單一 PTY 的 5s+2s）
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
    };
  }
}
