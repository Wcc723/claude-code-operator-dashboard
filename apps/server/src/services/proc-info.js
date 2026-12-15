import { execFileSync } from 'node:child_process';

// 查本機行程的小工具（session 還原 / 接續時判斷舊行程還在不在、是不是同一個行程）。
// 用的是 macOS 固定路徑的 /bin/ps（不是使用者自己裝的 CLI，所以不經 bin-resolve），LC_ALL=C + 最小 PATH。
// 開始時間用 etime（已經跑了多久）換算，不用 lstart：lstart 是本地時間字串，server 帶的 TZ 跟系統不同時會算錯好幾個小時

const PS = '/bin/ps';
const PS_ENV = { LC_ALL: 'C', PATH: '/bin:/usr/bin' };
const PS_TIMEOUT_MS = 2000;

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM：行程在，只是不是我們的
    return e?.code === 'EPERM';
  }
}

function ps(field, pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    return execFileSync(PS, ['-o', `${field}=`, '-p', String(pid)], {
      env: PS_ENV, timeout: PS_TIMEOUT_MS, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

// ps 的 etime：[[dd-]hh:]mm:ss → 秒；格式不對回 null
export function parseEtime(s) {
  const m = /^(?:(\d+)-)?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/.exec(String(s ?? '').trim());
  if (!m) return null;
  const [, d, h, mi, se] = m;
  return (Number(d || 0) * 86400) + (Number(h || 0) * 3600) + (Number(mi) * 60) + Number(se);
}

// 行程的開始時間（epoch ms，精度約 1 秒）；查不到回 null
export function processStartMs(pid) {
  const out = ps('etime', pid);
  const sec = out ? parseEtime(out) : null;
  return sec === null ? null : Date.now() - sec * 1000;
}

export function processCommand(pid) {
  return ps('command', pid) ?? '';
}

// 命令列看起來是 claude（或 cswap 帶起來的 claude）：執行檔或參數裡有一個剛好叫 claude 的路徑段，
// 或 Claude Code 原生版的 claude/versions/<版本> 路徑。不認 Claude.app、~/.claude 之類只是包含 claude 字樣的
export function looksLikeClaude(command) {
  const c = String(command ?? '');
  return /(^|[\/\s])claude(\s|$)/.test(c) || /\/claude\/versions\//.test(c) || /(^|[\/\s])cswap(\s|$)/.test(c);
}

// pid 還活著，而且開始時間跟 expectedMs 差不到 toleranceMs（排除 pid 被別的行程重用）。
// 查不到開始時間時回 null（不確定）
export function sameProcess(pid, expectedMs, toleranceMs) {
  if (!pidAlive(pid)) return false;
  if (!Number.isFinite(expectedMs)) return null;
  const started = processStartMs(pid);
  if (started === null) return null;
  return Math.abs(started - expectedMs) <= toleranceMs;
}
