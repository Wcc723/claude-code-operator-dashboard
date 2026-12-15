// session 換 id 的共用流程：重開 / 接續之後，正在看的分頁跟著換到接手的 session。
// 帳號切換（AccountsPopover）、「全部接續」（側欄）、各處的「接續」按鈕都用這裡。
import { ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useSessionsStore } from '../stores/sessions.js';
import { releaseTerminals } from './terminalPoolHooks.js';

// 接續失敗的說明以 server 的 error 為主（本來就是繁中，還帶 pid、工作目錄這些細節）；
// server 沒給訊息時（例如 proxy 回 502）才用這裡的
const RESUME_FALLBACK = {
  running: 'session 還在跑，不用接續',
  busy: '另一個接續 / 重開正在進行，稍後再試一次',
  switching: '正在切換 Claude 帳號，切換完成後再按一次',
  old_process_alive: '舊的 claude 行程還在跑',
  session_in_use: '這段對話在別的 claude 行程裡開著（不是 CODD 開的，沒辦法幫你結束），先關掉那邊再接續',
  not_resumable: '這個 session 不能接續（不是互動式 claude，或指令帶了 prompt）',
  no_transcript: '找不到這段對話的紀錄',
};

// server 的訊息沒講下一步時補一句。all = 「全部接續」的結果（各筆要點進去處理）
function nextStep(code, msg, all) {
  switch (code) {
    case 'no_transcript':
    case 'not_resumable':
      // 對話接不回來了，只剩開新對話一條路
      if (msg.includes('RESTART')) return '';
      return all ? '點進去改用 RESTART 開新對話' : '可以改用 RESTART 開新對話';
    case 'old_process_alive':
      // 全部接續不會幫忙結束舊行程；單獨接續時會先問，這裡出現代表「結束不了」
      return all
        ? '點進去單獨按「接續」，會問要不要結束它'
        : '可以自己結束那個行程後再接續一次，或改用 RESTART 開新對話';
    default:
      return '';
  }
}

// code + server 的 error → 給人看的一句（沒有東西可說時回 ''）
export function resumeFailText(code, message, { all = false } = {}) {
  const msg = (typeof message === 'string' && message.trim()) || RESUME_FALLBACK[code] || '';
  if (!msg) return '';
  const next = nextStep(code, msg, all);
  return next ? `${msg}（${next}）` : msg;
}

export function resumeErrorText(e) {
  return `接續失敗：${resumeFailText(e?.body?.code, e?.body?.error) || e?.message || 'failed'}`;
}

// 中斷原因（server 停止 / 崩潰而結束）的說明：側欄、ALL SESSIONS、首頁、session 頁共用
const INTERRUPT_TEXT = {
  crash: 'server 異常結束，session 中斷',
  shutdown: 'server 重新啟動，session 中斷',
  holder_lost: '持有 PTY 的 holder 行程不見了（可能重開過機），session 中斷',
};
export function interruptText(s) {
  return INTERRUPT_TEXT[s?.interrupt_reason] ?? 'server 停止，session 中斷';
}

export function useSessionNav() {
  const route = useRoute();
  const router = useRouter();
  const sessions = useSessionsStore();

  const currentId = () => (route.name === 'session' ? String(route.params.id) : null);
  const currentPath = () => route.fullPath;

  // 換到接手的 session：正在看舊的就 replace（上一頁不會回到已被取代的那個）；
  // 還在發起時的頁面（origin = 當時的 route.fullPath）就 push；請求期間已經換到別頁了就不拉走。
  // 舊的一律讓出終端機 pool。回傳有沒有換頁
  async function goReplaced(fromId, toId, { origin = null } = {}) {
    if (!toId || toId === fromId) return false;
    const path = `/sessions/${toId}`;
    let moved = false;
    if (currentId() === fromId) {
      await router.replace(path).catch(() => {});
      moved = true;
    } else if (origin == null || route.fullPath === origin) {
      await router.push(path).catch(() => {});
      moved = true;
    }
    releaseTerminals([fromId]);
    return moved;
  }

  // 重開 / 接續後（list = [{ from, to }]，to 是 null = 那個失敗）：強制更新 session 列表；
  // 正在看的 session 被換掉了 → 換到新的 id，舊的讓出終端機 pool。
  // 只有這個分頁、而且正在看 from 時才換頁；其他分頁靠 SessionDetail 的 replaced_by watcher 跟過去。
  // 回傳正在看的那一筆 { from, to }（沒有就 null）
  async function followRestarted(list, { refresh = true } = {}) {
    if (refresh) await sessions.refresh({ force: true });
    const moved = (Array.isArray(list) ? list : []).filter((x) => x && typeof x.from === 'string' && typeof x.to === 'string' && x.to);
    if (!moved.length) return null;
    const cur = currentId();
    const hit = cur ? moved.find((x) => x.from === cur) ?? null : null;
    if (hit) await router.replace(`/sessions/${hit.to}`).catch(() => {});
    releaseTerminals(moved.map((x) => x.from));
    return hit;
  }

  return { currentId, currentPath, goReplaced, followRestarted };
}

// 「接續對話」按鈕（側欄、首頁、ALL SESSIONS、session 頁）：
// - 成功：換到新的 session（見 goReplaced；請求期間換到別頁就不拉走），session 頁顯示「已接回對話」提示
// - 409 replaced：已經被接續或重開過 → 換到接手的那個（同上）
// - 409 old_process_alive（第一次）：舊的 claude 行程還在跑 → ask = { id, pid }，畫面上問要不要結束它再接續
//   （同意就 resume(id, { terminateOld: true })）；已經帶了 terminateOld 還是這個 code = 結束不了 → 當成錯誤
// - 其他：error = { id, text }
// 同一個 useResume 一次只接續一個（resumingId）
export function useResume() {
  const sessions = useSessionsStore();
  const nav = useSessionNav();
  const resumingId = ref(null);
  const ask = ref(null);
  const error = ref(null);

  async function resume(id, { terminateOld = false } = {}) {
    if (resumingId.value || !id) return null;
    resumingId.value = id;
    error.value = null;
    ask.value = null;
    const origin = nav.currentPath();
    const interrupted = !!sessions.byId(id)?.interrupted;
    try {
      const fresh = await sessions.resume(id, { terminateOld });
      if (!fresh?.id) return null;
      sessions.noteResumed(fresh.id, interrupted);
      await nav.goReplaced(id, fresh.id, { origin });
      return fresh;
    } catch (e) {
      const b = e?.body ?? {};
      if (e?.status === 409 && b.code === 'replaced' && typeof b.replaced_by === 'string' && b.replaced_by) {
        await sessions.refresh({ force: true });
        await nav.goReplaced(id, sessions.latestId(b.replaced_by), { origin });
        return null;
      }
      if (e?.status === 409 && b.code === 'old_process_alive' && !terminateOld) {
        const pid = Number(b.pid);
        ask.value = { id, pid: Number.isInteger(pid) && pid > 0 ? pid : null };
        return null;
      }
      error.value = { id, text: resumeErrorText(e) };
      return null;
    } finally {
      resumingId.value = null;
    }
  }

  function cancelAsk() {
    ask.value = null;
  }

  return { resumingId, ask, error, resume, cancelAsk };
}
