// 開新 session 用哪個 Claude 帳號：只存在這台裝置（localStorage），手機跟電腦可以各自設定。
// + NEW 選單與 PROJECTS 頁共用同一份（AccountPicker 改的就是這裡）。
//  - 'default'：預設，用預設登入（~/.claude），側欄切換帳號時跟著換
//  - 整數 N：固定 #N，server 用 `cswap run N --share-history` 開，切換預設帳號不影響它；對話紀錄共用
// 記住的帳號後來不在清單裡、或已經不能固定（API key 帳號、cswap 不能用），一律當成預設，不會開到別的帳號；
// 這時 AccountPicker 會寫一行說明（accountPrefNotice），不會悄悄略過。帳號清單還沒載入時照記住的編號送，由 server 檢查。
// 畫面只顯示 alias 或遮罩過的 email（email_masked），完整 email 不從這裡拿。
import { ref } from 'vue';

const KEY = 'codd.newSessionAccount';
const MAX_NUMBER = 9999;

/** localStorage 的字串 / 呼叫端給的值 → 'default' 或 1..9999 的整數 */
export function parseAccountPref(raw) {
  if (typeof raw === 'number') return Number.isInteger(raw) && raw >= 1 && raw <= MAX_NUMBER ? raw : 'default';
  if (typeof raw !== 'string') return 'default';
  const s = raw.trim();
  if (!/^\d{1,4}$/.test(s)) return 'default';
  const n = Number(s);
  return n >= 1 && n <= MAX_NUMBER ? n : 'default';
}

function load() {
  try {
    return parseAccountPref(localStorage.getItem(KEY));
  } catch {
    return 'default';
  }
}

const pref = ref(load());

// 另一個分頁改了選擇，這裡跟著換
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === KEY || e.key === null) pref.value = load();
  });
}

/** 這台裝置記住的選擇（還沒對過帳號清單；實際要送的值用 effectiveAccount） */
export function newSessionAccountPref() {
  return pref.value;
}

export function setNewSessionAccount(value) {
  const next = parseAccountPref(value);
  pref.value = next;
  try { localStorage.setItem(KEY, String(next)); } catch {}
}

/**
 * 可以固定的帳號：cswap 可用時，清單裡不是 API key 的帳號（cswap 的 session 模式只支援 OAuth 登入）。
 * server 回 pin_error（例如 server 自己的 CLAUDE_CONFIG_DIR 設定不支援固定）時一個都沒有
 */
export function pinnableAccounts(payload) {
  if (payload?.available !== true || !Array.isArray(payload.accounts) || payload.pin_error) return [];
  return payload.accounts.filter((a) => Number.isInteger(a?.number)
    && a.number >= 1 && a.number <= MAX_NUMBER
    && a.status !== 'api_key');
}

/** 帳號選擇器要不要出現：可以固定的帳號少於 2 個就沒得選（選擇一律視為預設） */
export function canPickAccount(payload) {
  return pinnableAccounts(payload).length >= 2;
}

/**
 * 記住的選擇對上目前的帳號清單 → 實際要用的：'default' 或帳號編號。
 * 清單還沒載入（payload 是 null）時照記住的編號送：交給 server 檢查（帳號不在、cswap 不能用會回錯誤），
 * 不要在使用者看不到的時候默默改成預設
 */
export function effectiveAccount(prefValue, payload) {
  if (prefValue === 'default' || !Number.isInteger(prefValue)) return 'default';
  if (payload == null) return prefValue;
  const list = pinnableAccounts(payload);
  if (list.length < 2) return 'default';
  return list.some((a) => a.number === prefValue) ? prefValue : 'default';
}

/**
 * 記住了固定 #N，但現在用不了、會用預設開：給使用者看的一行說明（用得了、或沒記固定帳號回 ''）。
 * 帳號清單還沒載入不算（照記住的送）
 */
export function accountPrefNotice(prefValue, payload) {
  if (!Number.isInteger(prefValue) || payload == null) return '';
  const tag = `#${prefValue}`;
  if (payload.available !== true) return `帳號清單暫時讀不到，新 session 先用預設帳號開（記住的 ${tag} 沒有清掉）`;
  if (payload.pin_error) return `新 session 用預設帳號開：${payload.pin_error}`;
  const list = pinnableAccounts(payload);
  if (!list.some((a) => a.number === prefValue)) return `記住的 ${tag} 已經不能固定（不在清單裡或是 API key 帳號），新 session 用預設帳號開`;
  if (list.length < 2) return `可以固定的帳號不到 2 個，新 session 用預設帳號開（記住的 ${tag} 沒有清掉）`;
  return '';
}

/** 這個帳號是不是目前的預設登入（側欄切換的那一個） */
export function isDefaultLogin(acct, payload) {
  if (!acct) return false;
  return acct.active === true || (payload?.active_number != null && acct.number === payload.active_number);
}

export function findAccount(payload, number) {
  if (!Number.isInteger(number) || !Array.isArray(payload?.accounts)) return null;
  return payload.accounts.find((a) => a?.number === number) ?? null;
}

/** 帳號在畫面上的名字：alias → 遮罩過的 email；都沒有就空字串（呼叫端只顯示 #N） */
export function accountShortName(acct) {
  if (!acct) return '';
  for (const s of [acct.alias, acct.email_masked]) {
    if (typeof s === 'string' && s.trim()) return s.trim();
  }
  return '';
}

// 跟 server 的 terminal-manager.js isInteractiveClaude 同一套規則：只有這種指令能固定帳號
const CLAUDE_CMD_RE = /^\s*claude(\s*$|\s+['"-])/;
const SHELL_CONTROL_RE = /[;&|<>`\n\r#]|\$\(/;
// 跟 server 的 _resolveAccount 一樣：project env 有這些就不能固定（claude 會改用它們指定的設定資料夾或憑證）
const PIN_BLOCKED_ENV_KEYS = [
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
];

/**
 * 這個 project 能不能用固定帳號開：指令是互動式 claude、而且 env 沒有自己指定 CLAUDE_CONFIG_DIR 或憑證。
 * 不能的（例如 bash、claude -p 接管線）一律用預設開，不送固定帳號給 server（server 會回 422）。
 */
export function profileCanPin(profile) {
  const cmd = String(profile?.command ?? '');
  if (!CLAUDE_CMD_RE.test(cmd) || SHELL_CONTROL_RE.test(cmd) || cmd.trimEnd().endsWith('\\')) return false;
  const env = profile?.env;
  if (!env || typeof env !== 'object') return true;
  // server 只認字串值（其他型別會被濾掉）
  return !PIN_BLOCKED_ENV_KEYS.some((k) => Object.prototype.hasOwnProperty.call(env, k) && typeof env[k] === 'string');
}

/** 用這個 project 開 session 時要送給 server 的 account：'default' 或帳號編號 */
export function accountForProfile(profile, prefValue, payload) {
  const acct = effectiveAccount(prefValue, payload);
  return acct !== 'default' && profileCanPin(profile) ? acct : 'default';
}

/**
 * session JSON 的 account（{ mode, number, isolated } | null）→ 畫面要的文字。
 * null（不是互動式 claude 的 session）回 null，呼叫端不顯示。
 *  - tag：側欄小標（固定才有，'#N'）
 *  - label：標頭用（'固定 #N alias' / '預設'）
 *  - login：'獨立登入' / '目前用預設登入'
 *  - title：滑鼠移上去的說明
 */
export function sessionAccountInfo(account, payload) {
  if (!account || typeof account !== 'object') return null;
  if (account.mode === 'pinned') {
    const n = Number.isInteger(account.number) ? account.number : null;
    const tag = n != null ? `#${n}` : '';
    const name = accountShortName(findAccount(payload, n));
    const who = [tag, name].filter(Boolean).join(' ');
    const isolated = account.isolated === true;
    return {
      pinned: true,
      number: n,
      isolated,
      tag,
      label: who ? `固定 ${who}` : '固定',
      login: isolated ? '獨立登入' : '目前用預設登入',
      title: isolated
        ? `固定 ${who}：獨立登入，切換預設帳號不影響這個 session；對話紀錄共用`
        : `固定 ${who}：目前用預設登入（開的時候 ${tag || '這個帳號'} 是預設帳號）。切到別的帳號時，CODD 會先問你要不要把它重開成獨立登入`,
    };
  }
  return {
    pinned: false,
    number: null,
    isolated: false,
    tag: '',
    label: '預設',
    login: '目前用預設登入',
    title: '預設：目前用預設登入，跟著側欄切換的帳號走（執行中的要重開才會換帳號）',
  };
}
