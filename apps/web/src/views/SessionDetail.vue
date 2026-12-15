<script setup>
import { ref, shallowRef, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue';
import { useRouter, RouterLink } from 'vue-router';
import { api } from '../api.js';
import { useSessionsStore } from '../stores/sessions.js';
import { useAccountsStore } from '../stores/accounts.js';
import * as pool from '../composables/terminalPool.js';
import TerminalPane from '../components/TerminalPane.vue';
import KeyBar from '../components/KeyBar.vue';
import Composer from '../components/Composer.vue';
import ColorPicker from '../components/ColorPicker.vue';
import TerminalLinkSheet from '../components/TerminalLinkSheet.vue';
import { colorHex, colorMeta } from '../colors.js';
import { sessionAccountInfo } from '../lib/session-account-pref.js';
import { interruptText as interruptReasonText, useResume, useSessionNav } from '../composables/sessionResume.js';

const props = defineProps({ id: { type: String, required: true } });
const router = useRouter();
const store = useSessionsStore();
const accounts = useAccountsStore();

const COMPOSER_KEY = 'codd.composer';
// Claude Code 收到「文字 + \r」同一包時會把 \r 當成貼上內容；Enter 要隔一小段時間另外送
const SUBMIT_DELAY_MS = 60;

const STATE_META = {
  waiting: { icon: '◆', label: 'WAITING' },
  busy: { icon: '●', label: 'BUSY' },
  idle: { icon: '○', label: 'IDLE' },
  unknown: { icon: '●', label: '—' },
  ended: { icon: '✕', label: 'EXITED' },
};
const REASON_LABEL = { permission: 'PERMISSION', question: 'QUESTION', plan: 'PLAN' };
// 「已接回對話」提示顯示多久
const RESUMED_NOTICE_MS = 60000;

const coarse = pool.isCoarsePointer();

function sessionState(s) {
  if (!s) return 'unknown';
  if (s.status && s.status !== 'running') return 'ended';
  const st = s.activity?.state;
  return st && st in STATE_META ? st : 'unknown';
}

const session = computed(() => store.byId(props.id));
// TerminalPane 回報的 { id, state }；只採用目前這個 session 的
const termInfo = shallowRef(null);
const termState = computed(() => (termInfo.value?.id === props.id ? termInfo.value.state : null));
const exited = computed(() => session.value?.status === 'exited' || !!termState.value?.exited);
const state = computed(() => (exited.value ? 'ended' : sessionState(session.value)));
const meta = computed(() => STATE_META[state.value] ?? STATE_META.unknown);

const title = computed(() =>
  session.value?.title || session.value?.profile_name || `session ${props.id.slice(0, 8)}`);
const lastPrompt = computed(() => session.value?.last_prompt || '');

// 路徑太長時保留最後兩層（專案資料夾才是辨識重點），完整路徑在 popover；手機一律用短版
function shortenPath(c, max) {
  if (c.length <= max) return c;
  const segs = c.split('/').filter(Boolean);
  if (segs.length <= 3) return c;
  return `${c.startsWith('~') ? '~' : ''}/…/${segs.slice(-2).join('/')}`;
}
const cwdLabel = computed(() => shortenPath(session.value?.cwd_short || '', 60));
const cwdTail = computed(() => shortenPath(session.value?.cwd_short || '', 24));

// ───── 時間顯示 ─────
const now = ref(Date.now());
let clock = null;

function ms(iso) {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : null;
}

function fmtDur(delta) {
  if (delta == null || delta < 0) return '';
  const s = Math.floor(delta / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${String(m % 60).padStart(2, '0')}m`;
  const d = Math.floor(h / 24);
  return `${d}d${h % 24}h`;
}

const chipText = computed(() => {
  const s = session.value;
  const parts = [`${meta.value.icon} ${meta.value.label}`];
  if (state.value === 'waiting' && REASON_LABEL[s?.activity?.reason]) parts.push(REASON_LABEL[s.activity.reason]);
  const since = state.value === 'ended' ? ms(s?.exited_at) : ms(s?.activity?.since);
  if (since != null) parts.push(fmtDur(now.value - since));
  return parts.join(' · ');
});

const uptime = computed(() => {
  const s = session.value;
  const start = ms(s?.started_at);
  if (start == null) return '';
  const end = exited.value ? (ms(s?.exited_at) ?? now.value) : now.value;
  return `${exited.value ? 'RAN' : 'UP'} ${fmtDur(end - start)}`;
});

// Claude 帳號：固定 #N alias / 預設；account 是 null（不是互動式 claude）就不顯示。alias 從帳號清單查，只顯示 alias 或遮罩過的 email
const acct = computed(() => sessionAccountInfo(session.value?.account, accounts.claude.payload));

const ctxPct = computed(() => {
  const v = session.value?.context_left_pct;
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null;
});

// ───── 中斷 / 接續 ─────
// 中斷 = server 停止 / 崩潰而結束（status 仍是 exited，狀態燈照樣是 ended）
const interruptText = computed(() => {
  const s = session.value;
  if (!exited.value || !s?.interrupted) return '';
  return interruptReasonText(s);
});
// 已經被重開 / 接續過：接手的 session（沿著 replaced_by 找到最新的）
const replacedTo = computed(() => {
  const to = session.value?.replaced_by;
  return typeof to === 'string' && to ? store.latestId(to) : null;
});
const canResume = computed(() => exited.value && session.value?.resumable === true && !replacedTo.value && !session.value?.removed);
// 中斷的：「接續對話」是主要按鈕；自己結束的（/exit…）維持 RESTART 為主，接續放旁邊
const resumeFirst = computed(() => canResume.value && !!interruptText.value);

const exitCode = computed(() => session.value?.exit_code ?? termState.value?.exitInfo?.exitCode ?? null);
// server 被訊號終止時存成 'signal:15'
const exitText = computed(() => {
  const c = exitCode.value;
  if (c == null) return '';
  const sig = typeof c === 'string' && /^signal:(.+)$/.exec(c);
  return sig ? `signal ${sig[1]}` : `code ${c}`;
});

// ───── 最近 prompt popover（桌面 hover、觸控點一下） ─────
const promptOpen = ref(false);
function identEnter() { if (!coarse) promptOpen.value = true; }
function identLeave() { if (!coarse) promptOpen.value = false; }
function identTap() { if (coarse) promptOpen.value = !promptOpen.value; }
// 鍵盤：標題是可 focus 的按鈕，Tab 進來（focus-visible）就打開、Enter / Space 切換、離開就關
function titleFocus(e) { if (!coarse && e.target.matches?.(':focus-visible')) promptOpen.value = true; }
function titleBlur() { if (!coarse) promptOpen.value = false; }
function titleActivate(e) {
  // 觸控交給 .ident 的 identTap；滑鼠點擊時 hover 已經開著，只處理鍵盤觸發的 click（detail = 0）
  if (coarse || e.detail !== 0) return;
  promptOpen.value = !promptOpen.value;
}

// ───── 字級 / 專注模式 / composer ─────
const fontSize = computed(() => pool.termPrefs.fontSize);
function fontStep(delta) { pool.setFontSize(fontSize.value + delta); }

function loadComposerPref() {
  try {
    const v = localStorage.getItem(COMPOSER_KEY);
    if (v === '1') return true;
    if (v === '0') return false;
  } catch {}
  return coarse;
}
const composerOn = ref(loadComposerPref());
function toggleComposer() {
  composerOn.value = !composerOn.value;
  try { localStorage.setItem(COMPOSER_KEY, composerOn.value ? '1' : '0'); } catch {}
}
// 觸控裝置沒有實體 Esc / 方向鍵：KeyBar 永遠在；桌面跟著 composer 一起開關
const showKeyBar = computed(() => !exited.value && (composerOn.value || coarse));
const showComposer = computed(() => !exited.value && composerOn.value);

// ───── 標記色（頁首色塊 → ColorPicker） ─────
// 放在 .ident 外面：.ident 的 hover 會開「最近 prompt」popover，兩個浮層會疊在一起。
// 手機版 .line1 整行隱藏（標題在 App 的 top bar），色塊不跟著藏，所以獨立成一個 flex item
const tagHex = computed(() => colorHex(session.value?.color));
const tagLabel = computed(() => {
  const m = colorMeta(session.value?.color);
  return m ? `${m.label}色` : '未標色';
});
const colorOpen = ref(false);
const colorWrapRef = ref(null);
const colorBtnRef = ref(null);

async function toggleColor() {
  if (colorOpen.value) {
    closeColor(true);
    return;
  }
  menuOpen.value = false;
  colorOpen.value = true;
  await nextTick();
  colorWrapRef.value?.querySelector('[role="radio"][tabindex="0"]')?.focus({ preventScroll: true });
}

function closeColor(restoreFocus = false) {
  if (!colorOpen.value) return;
  colorOpen.value = false;
  if (restoreFocus) colorBtnRef.value?.focus({ preventScroll: true });
}

async function pickColor(color) {
  const id = props.id;
  actionError.value = '';
  try {
    await store.setColor(id, color);
  } catch (e) {
    // store 已經還原顏色；只提示沒存到
    if (props.id === id) actionError.value = `標記色沒存到：${e?.message || 'failed'}`;
  }
}

// 點色塊（或在色塊上按 Enter / Space）= 選好了；←/→ 只換色不關
function onColorPopClick(e) {
  if (e.target.closest?.('[role="radio"]')) closeColor(true);
}

// Tab 離開才關；relatedTarget = null（Safari 點按鈕不給焦點）不算，交給 pointerdown 判斷
function onColorFocusOut(e) {
  if (e.relatedTarget && !colorWrapRef.value?.contains(e.relatedTarget)) closeColor(false);
}

// ───── 連結清單（終端機捲動紀錄 + 畫面裡的網址；點不到連結時的保底）─────
const linksOpen = ref(false);
const linkItems = shallowRef([]);
const linksAnchor = ref(null);
const linksBtnRef = ref(null);

// 窄螢幕（< 900px）頁首放不下「連結」按鈕，改放在 ⋯ 選單裡：用畫面上看得到的那一個當錨點 / 還焦點
function linksOpener() {
  const btn = linksBtnRef.value;
  if (btn && btn.offsetParent !== null) return btn;
  return menuBtnRef.value || null;
}

function toggleLinks() {
  if (linksOpen.value) {
    closeLinks('toggle');
    return;
  }
  menuOpen.value = false;
  promptOpen.value = false;
  closeColor(false);
  // 開的當下掃一次（不是即時更新的清單）
  linkItems.value = pool.listLinks(props.id);
  const r = linksOpener()?.getBoundingClientRect();
  linksAnchor.value = r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom } : null;
  linksOpen.value = true;
}

function closeLinks(reason) {
  if (!linksOpen.value) return;
  linksOpen.value = false;
  // 桌面：焦點回到「連結」按鈕（或 ⋯）；點了別的地方就不搶。觸控不動焦點（免得跳鍵盤）
  if (!coarse && reason !== 'outside' && reason !== 'switch') linksOpener()?.focus({ preventScroll: true });
}

// ───── ⋯ menu ─────
const menuOpen = ref(false);
const menuRef = ref(null);
const menuBtnRef = ref(null);
function onDocPointerDown(e) {
  if (menuOpen.value && menuRef.value && !menuRef.value.contains(e.target)) menuOpen.value = false;
  if (promptOpen.value && coarse && !e.target.closest?.('.ident')) promptOpen.value = false;
  if (colorOpen.value && colorWrapRef.value && !colorWrapRef.value.contains(e.target)) closeColor(false);
}
function onDocKeydown(e) {
  if (e.key === 'Escape' && menuOpen.value) menuOpen.value = false;
  if (e.key === 'Escape' && promptOpen.value) promptOpen.value = false;
  // 焦點在色塊浮層裡才還給按鈕；在終端機裡按 Esc 不要把焦點搶走
  if (e.key === 'Escape' && colorOpen.value) closeColor(!!colorWrapRef.value?.contains(document.activeElement));
}

// ───── 動作 ─────
// 進行中的動作（重開 / KILL / REMOVE / 開 Terminal.app）以 session id 記：這個元件換 session 時不會重建，
// 在 A 按了重開後切到 C，C 的按鈕和 replaced_by watcher 不受 A 影響
const pendingActions = ref(new Map());
const busyAction = computed(() => pendingActions.value.get(props.id) ?? '');
const actionError = ref('');
const nav = useSessionNav();
const { resumingId, ask: resumeAsk, error: resumeErr, resume: resumeSession, cancelAsk } = useResume();
const busy = computed(() => !!busyAction.value || resumingId.value === props.id);
// useResume 一次只接續一個：別的 session 的接續還沒回來時，這裡的接續按鈕先停用（不然按了沒反應）
const resumeLocked = computed(() => busy.value || !!resumingId.value);
// 接續的錯誤 / 「舊的 claude 還在跑」只顯示在發生的那個 session 上
const shownError = computed(() => actionError.value || (resumeErr.value?.id === props.id ? resumeErr.value.text : ''));
const askHere = computed(() => (resumeAsk.value?.id === props.id ? resumeAsk.value : null));

async function run(name, fn) {
  const id = props.id;
  if (busy.value) return;
  pendingActions.value.set(id, name);
  actionError.value = '';
  menuOpen.value = false;
  try {
    await fn(id);
  } catch (e) {
    // 已經換到別的 session：錯誤不要顯示在那一頁
    if (props.id === id) actionError.value = e?.message || `${name} failed`;
  } finally {
    pendingActions.value.delete(id);
  }
}

function restart() {
  return run('restart', async (oldId) => {
    const origin = nav.currentPath();
    cancelAsk();
    let fresh;
    try {
      fresh = await store.restart(oldId);
    } catch (e) {
      const b = e?.body ?? {};
      // 已經被別的分頁 / 裝置重開或接續過：換到接手的那個
      if (e?.status === 409 && b.code === 'replaced' && typeof b.replaced_by === 'string' && b.replaced_by) {
        await store.refresh({ force: true });
        await nav.goReplaced(oldId, store.latestId(b.replaced_by), { origin });
        return;
      }
      if (e?.status === 409 && b.code === 'busy') throw new Error('另一個接續 / 重開正在進行，稍後再試一次');
      throw e;
    }
    if (!fresh?.id) return;
    // 還在看舊的才換頁；請求期間切到別的 session 就不拉回來。舊的已經結束：goReplaced 會讓出 pool 的位置
    await nav.goReplaced(oldId, fresh.id, { origin });
  });
}

// 接續對話：成功就換到新的 session（router.replace + 讓出舊的 pool 位置，見 useResume）
function resume(opts) {
  if (resumeLocked.value) return;
  actionError.value = '';
  menuOpen.value = false;
  return resumeSession(props.id, opts);
}

// 已經被重開 / 接續過：主要動作是到接手的那個（RESTART 一定會被 server 擋下來，409 replaced）
function goSuccessor() {
  if (replacedTo.value) router.push(`/sessions/${replacedTo.value}`).catch(() => {});
}

// 舊的 claude 行程還在跑：使用者同意結束它，帶 terminateOld 再送一次
function resumeTerminateOld() {
  return resume({ terminateOld: true });
}

const resumeNotice = computed(() => {
  const r = store.lastResumed;
  if (!r || r.id !== props.id || now.value - r.at > RESUMED_NOTICE_MS) return '';
  return r.interrupted
    ? '已接回對話。若 Claude 沒有接著做被中斷的事，跟它說一聲「繼續」。'
    : '已接回對話。';
});

function kill() {
  if (!confirm('Kill this session?')) return;
  return run('kill', () => store.kill(props.id));
}

function remove() {
  if (!confirm('Remove this session?\n（仍在執行的話會先終止）')) return;
  return run('remove', async (id) => {
    await store.remove(id);
    if (props.id === id) await router.replace('/');
    pool.release(id);
  });
}

function openDesktop() {
  const takeover = confirm(
    '在桌面開啟 Terminal.app 後，是否同時終止 web session？\n\n' +
    '[ 確定 ] = 接管：桌面 Terminal 跑、kill 掉 web session、回到首頁\n' +
    '[ 取消 ] = 保留：兩邊都跑（背景同進程繼續、桌面也有一個）'
  );
  return run('open', async (id) => {
    await api.openSessionDesktop(id);
    if (takeover) {
      try { await store.kill(id); } catch {}
      if (props.id === id) await router.replace('/');
    }
  });
}

// ───── 輸入 ─────
function claim() {
  pool.claim(props.id);
}

function onKey(seq) {
  claim();
  pool.sendKey(props.id, seq).catch((e) => console.warn('[keybar] send failed:', e.message));
}

async function sendComposer(text) {
  const id = props.id;
  pool.claim(id);
  if (text) {
    // 多行用 bracketed paste 包起來，TUI 才會當成一段貼上而不是每行都送出；
    // 換行比照 xterm 自己的貼上轉成 CR
    const body = text.includes('\n') ? `\x1b[200~${text.replace(/\r?\n/g, '\r')}\x1b[201~` : text;
    await pool.sendText(id, body);
    await new Promise((r) => setTimeout(r, SUBMIT_DELAY_MS));
  }
  await pool.sendText(id, '\r');
}

function onTermState(info) {
  termInfo.value = info;
}

// ───── session 不存在 ─────
const missing = ref(false);
let checkedFor = null;
watch(
  [() => props.id, () => store.loaded, () => !!session.value, () => !store.error],
  async ([id, loaded, found, ok]) => {
    if (found) { missing.value = false; return; }
    // 列表抓失敗（網路 / 401）時 items 不可信：等下一次成功再判斷
    if (!loaded || !ok) return;
    // 剛 spawn / restart 完列表可能還沒更新：強制重抓一次再下結論
    if (checkedFor !== id) {
      checkedFor = id;
      await store.refresh({ force: true });
    }
    if (props.id === id && !store.error && !store.byId(id)) {
      missing.value = true;
      pool.release(id);
    }
  },
  { immediate: true },
);

// stream 收到 exit 時馬上刷新列表，不用等下一輪 poll
watch(() => termState.value?.exited, (v) => { if (v) store.refresh({ force: true }); });

// 接手的 session 是不是接回了同一段對話（claude --resume），而不是 RESTART 開的新對話：
// server 開新對話時帶 --session-id <自己的 id>（claude_session_id === id），接續時帶 --resume <原本的對話 id>
function continuesConversation(s) {
  return typeof s?.claude_session_id === 'string' && !!s.claude_session_id && s.claude_session_id !== s.id;
}

// 正在看的 session 被接續 / 重開了（別的分頁、別台裝置、側欄的「全部接續」、或 server 開機時自動接續）：跟到接手的那個。
// 只在「看著的時候 replaced_by 從沒有變成有」才跟；點進一個本來就已被取代的舊 session 不強制跳走
// （列表還沒載入時是 undefined，不算「沒有」）
watch(
  [() => props.id, () => (session.value ? (session.value.replaced_by ?? null) : undefined)],
  async ([id, to], [prevId, prevTo]) => {
    if (!to || id !== prevId || prevTo !== null) return;
    // 這個元件自己在重開 / 接續這個 session：那邊會換頁
    if (busy.value) return;
    const wasInterrupted = !!session.value?.interrupted;
    let next = store.latestId(to);
    if (!store.byId(next)) {
      // 列表還沒有接手的那個：強制重抓一次
      await store.refresh({ force: true });
      if (props.id !== id) return;
      next = store.latestId(to);
      if (!store.byId(next)) return; // 接手的也不在了（可能被移除）：留在這裡
    }
    if (props.id !== id || next === id) return;
    // 中斷的 session 被接回對話（自動接續、全部接續）：一樣提示「跟它說一聲『繼續』」
    if (wasInterrupted && next === to && continuesConversation(store.byId(next))) store.noteResumed(next, true);
    await router.replace(`/sessions/${next}`).catch(() => {});
    pool.release(id);
  },
);

watch(() => props.id, () => {
  menuOpen.value = false;
  promptOpen.value = false;
  colorOpen.value = false;
  closeLinks('switch');
  actionError.value = '';
  // 換了 session：上一個的接續錯誤 / 確認不再相關（接續成功換頁時這兩個本來就是空的）
  resumeErr.value = null;
  cancelAsk();
});

function dismissResumeNotice() {
  store.clearResumed();
}

// 這頁整頁都是終端機：關掉根元素的 overscroll（下拉重新整理），
// 在頁首、KeyBar 附近往下拖也不會重新整理；離開這頁就還原成瀏覽器預設
const NO_PULL_CLASS = 'codd-no-pull';

onMounted(() => {
  document.documentElement.classList.add(NO_PULL_CLASS);
  if (!store.loaded) store.refresh();
  clock = setInterval(() => { now.value = Date.now(); }, 1000);
  document.addEventListener('pointerdown', onDocPointerDown, true);
  document.addEventListener('keydown', onDocKeydown);
});

onBeforeUnmount(() => {
  document.documentElement.classList.remove(NO_PULL_CLASS);
  clearInterval(clock);
  clock = null;
  document.removeEventListener('pointerdown', onDocPointerDown, true);
  document.removeEventListener('keydown', onDocKeydown);
});
</script>

<template>
  <div class="sd">
    <div v-if="missing" class="missing">
      <p class="notice">找不到 session <code>{{ id.slice(0, 8) }}</code>（可能已移除，或 server 重新啟動過）。</p>
      <RouterLink to="/">← 回首頁</RouterLink>
    </div>

    <template v-else>
      <header class="head">
        <div ref="colorWrapRef" class="tag-wrap">
          <button
            ref="colorBtnRef"
            type="button"
            class="tag-btn"
            :style="tagHex ? { '--tag': tagHex } : null"
            :title="`標記色：${tagLabel}`"
            :aria-label="`標記色（${tagLabel}）`"
            aria-haspopup="dialog"
            :aria-expanded="colorOpen"
            :disabled="!session"
            @click="toggleColor"
          ><span class="tag-dot" :class="{ none: !tagHex }" aria-hidden="true" /></button>
          <div
            v-if="colorOpen && session"
            class="tag-pop"
            role="dialog"
            aria-label="這個 session 的標記色"
            @click="onColorPopClick"
            @focusout="onColorFocusOut"
          >
            <div class="tag-pop-label">標記色</div>
            <ColorPicker
              :model-value="session.color ?? null"
              label="這個 session 的標記色"
              @change="pickColor"
            />
          </div>
        </div>
        <div
          class="ident"
          @mouseenter="identEnter"
          @mouseleave="identLeave"
          @click="identTap"
        >
          <div class="line1">
            <span class="lamp" :class="`st-${state}`" aria-hidden="true">{{ meta.icon }}</span>
            <h2 class="title">
              <button
                type="button"
                class="title-btn"
                :aria-expanded="promptOpen"
                :aria-describedby="lastPrompt ? 'sd-last-prompt-sr' : undefined"
                @focus="titleFocus"
                @blur="titleBlur"
                @click="titleActivate"
              >{{ title }}</button>
            </h2>
            <span class="chip" :class="`st-${state}`" :title="chipText">{{ chipText }}</span>
          </div>
          <span v-if="lastPrompt" id="sd-last-prompt-sr" class="sr-only">最近 prompt：{{ lastPrompt }}</span>
          <div class="line2">
            <span v-if="cwdLabel" class="cwd cwd-long">{{ cwdLabel }}</span>
            <span v-if="cwdTail" class="cwd cwd-tail"><span dir="ltr">{{ cwdTail }}</span></span>
            <span v-if="uptime" class="dot up">{{ uptime }}</span>
            <span
              v-if="session?.persistent && !exited"
              class="dot keep"
              title="PTY 由獨立的行程持有：server 重新啟動也不會中斷"
            >持久</span>
            <span v-if="ctxPct != null" class="dot" :class="{ low: ctxPct < 20 }">CTX {{ ctxPct }}%</span>
            <span
              v-if="acct"
              class="dot acct"
              :class="{ pinned: acct.pinned }"
              :title="acct.title"
            ><span class="acct-long">{{ acct.label }}</span><span v-if="acct.pinned" class="acct-short">{{ acct.tag || '固定' }}</span><span class="sr-only">（{{ acct.login }}）</span></span>
          </div>
          <div v-if="promptOpen && (lastPrompt || coarse)" class="popover" role="tooltip">
            <div class="pop-title">{{ title }}</div>
            <div class="pop-label">最近 PROMPT</div>
            <div class="pop-body">{{ lastPrompt || '（尚無紀錄）' }}</div>
            <div v-if="session?.cwd" class="pop-path">{{ session.cwd }}</div>
            <div v-if="acct" class="pop-acct">CLAUDE 帳號：{{ acct.label }} · {{ acct.login }}</div>
          </div>
        </div>

        <div class="actions">
          <button type="button" class="icon-btn" title="字小一點" :disabled="fontSize <= pool.FONT_MIN" @click="fontStep(-1)">A−</button>
          <span class="fs" :title="`字級 ${fontSize}px`">{{ fontSize }}</span>
          <button type="button" class="icon-btn" title="字大一點" :disabled="fontSize >= pool.FONT_MAX" @click="fontStep(1)">A+</button>
          <button
            type="button"
            class="icon-btn glyph only-desktop"
            :class="{ on: store.focusMode }"
            :title="store.focusMode ? '顯示側欄' : '專注模式（隱藏側欄）'"
            :aria-pressed="store.focusMode"
            @click="store.toggleFocusMode()"
          >⤢</button>
          <button
            ref="linksBtnRef"
            type="button"
            class="icon-btn links-btn"
            :class="{ on: linksOpen }"
            title="終端機裡的連結（開啟 / 複製）"
            aria-haspopup="dialog"
            :aria-expanded="linksOpen"
            @click="toggleLinks"
          >連結</button>
          <button
            type="button"
            class="icon-btn glyph"
            :class="{ on: composerOn }"
            title="輸入框 / 按鍵列"
            :aria-pressed="composerOn"
            @click="toggleComposer"
          >⌨</button>
          <div ref="menuRef" class="menu-wrap">
            <button
              ref="menuBtnRef"
              type="button"
              class="icon-btn"
              title="更多動作"
              aria-haspopup="menu"
              :aria-expanded="menuOpen"
              @click="menuOpen = !menuOpen"
            >⋯</button>
            <div v-if="menuOpen" class="menu" role="menu">
              <!-- 窄螢幕（< 900px）：頁首放不下「連結」按鈕，放這裡 -->
              <button type="button" role="menuitem" class="links-item" aria-haspopup="dialog" @click="toggleLinks">⧉ 連結（開啟 / 複製）</button>
              <button type="button" role="menuitem" :disabled="busy" title="在 macOS 桌面另開一個 Terminal.app 跑同樣命令" @click="openDesktop">↗ OPEN IN TERMINAL.APP</button>
              <button
                v-if="canResume"
                type="button"
                role="menuitem"
                :disabled="resumeLocked"
                title="用 claude --resume 接回同一段對話"
                @click="resume()"
              >↻ 接續對話</button>
              <button v-if="replacedTo" type="button" role="menuitem" @click="goSuccessor">→ 前往接手的 session</button>
              <button v-else type="button" role="menuitem" :disabled="busy" @click="restart">↻ RESTART<template v-if="canResume">（開新對話）</template></button>
              <button type="button" role="menuitem" class="m-danger" :disabled="busy || exited" @click="kill">■ KILL</button>
              <button type="button" role="menuitem" class="m-danger" :disabled="busy || session?.removed" @click="remove">✕ REMOVE</button>
            </div>
          </div>
        </div>
      </header>

      <p v-if="shownError" class="error action-error">{{ shownError }}</p>
      <p v-if="resumeNotice" class="resume-notice" role="status">
        <span class="rn-text">↻ {{ resumeNotice }}</span>
        <button type="button" class="rn-close" aria-label="關閉提示" title="關閉提示" @click="dismissResumeNotice">✕</button>
      </p>

      <TerminalPane
        :session-id="id"
        :client-id="store.clientId"
        :exited="exited"
        @state="onTermState"
      />

      <div v-if="exited" class="exit-banner" :class="{ interrupted: !!interruptText }">
        <span class="exit-text">
          <template v-if="interruptText">⚠ {{ interruptText }}</template>
          <template v-else>✕ SESSION EXITED<template v-if="exitText"> · {{ exitText }}</template></template>
          <template v-if="session?.removed"> · REMOVED</template>
        </span>
        <span v-if="replacedTo" class="replaced-note">已由新的 session 接手</span>
        <span class="spacer" />
        <!-- 已經被重開 / 接續過：主要動作是到接手的那個（這裡再按 RESTART 一定會被擋） -->
        <template v-if="replacedTo">
          <button type="button" class="primary" @click="goSuccessor">前往接手的 session →</button>
          <button v-if="!session?.removed" type="button" class="danger" :disabled="busy" @click="remove">REMOVE</button>
        </template>
        <!-- 舊的 claude 行程還在跑（409 old_process_alive）：畫面內確認，不用 window.confirm -->
        <div v-else-if="askHere" class="resume-ask" role="group" aria-label="舊的 claude 行程還在跑">
          <span class="ask-q" role="alert">舊的 claude 行程<template v-if="askHere.pid">（pid {{ askHere.pid }}）</template>還在跑，要結束它再接續嗎？</span>
          <button type="button" class="danger" :disabled="busy" @click="resumeTerminateOld">{{ resumingId === id ? '接續中…' : '結束並接續' }}</button>
          <button type="button" :disabled="busy" @click="cancelAsk">取消</button>
        </div>
        <template v-else>
          <button
            v-if="resumeFirst"
            type="button"
            class="primary"
            :disabled="resumeLocked"
            title="用 claude --resume 接回同一段對話"
            @click="resume()"
          >{{ resumingId === id ? '↻ 接續中…' : '↻ 接續對話' }}</button>
          <button
            type="button"
            :class="{ primary: !resumeFirst }"
            :disabled="busy"
            :title="canResume ? '開一個新的 claude（新的對話）' : undefined"
            @click="restart"
          >↻ RESTART<template v-if="canResume">（開新對話）</template></button>
          <button
            v-if="canResume && !resumeFirst"
            type="button"
            :disabled="resumeLocked"
            title="用 claude --resume 接回同一段對話"
            @click="resume()"
          >{{ resumingId === id ? '↻ 接續中…' : '↻ 接續對話' }}</button>
          <button v-if="!session?.removed" type="button" class="danger" :disabled="busy" @click="remove">REMOVE</button>
        </template>
      </div>

      <TerminalLinkSheet
        v-if="linksOpen"
        mode="list"
        :items="linkItems"
        :variant="coarse ? 'sheet' : 'popover'"
        :anchor="linksAnchor"
        align="end"
        :ignore="linksBtnRef"
        @close="closeLinks"
      />

      <div v-if="showKeyBar || showComposer" class="bottom">
        <KeyBar v-if="showKeyBar" @key="onKey" />
        <Composer v-if="showComposer" :session-id="id" :send="sendComposer" @interact="claim" />
      </div>
    </template>
  </div>
</template>

<style scoped>
.sd {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  overflow: hidden;
}

/* ───── header ───── */
.head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 12px 8px 16px;
  border-bottom: 1px solid var(--line-bright);
  background: var(--bg-soft);
  position: relative;
  z-index: 5;
}
.ident {
  position: relative;
  flex: 1;
  min-width: 0;
  cursor: default;
}
.line1 {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  /* 平板寬度時標題（至少 8ch）+ chip 可能比 .ident 還寬：裁在這裡，不要畫到右邊的按鈕上。
     .ident 本身不能 overflow: hidden（最近 prompt 的 popover 掛在它下面）；padding / 負 margin 留空間給燈號的光暈 */
  overflow: hidden;
  padding: 4px;
  margin: -4px;
}
.title {
  margin: 0;
  /* chip 縮成 … 之前標題至少留幾個字，不會整個消失 */
  min-width: 8ch;
  flex: 0 1 auto;
  font-family: var(--display), var(--cjk);
  font-size: 19px;
  line-height: 1.3;
  letter-spacing: 0.02em;
  color: var(--amber);
  text-shadow: 0 0 10px var(--amber-glow);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.title-btn {
  all: unset;
  display: block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: default;
}
.title-btn::before,
.title-btn::after { content: none; }
.title-btn:focus-visible { outline: 1px solid var(--amber-dim); outline-offset: 2px; }
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
.lamp {
  flex: none;
  font-size: 14px;
  line-height: 1;
}
.chip {
  /* 平板寬度放不下時 chip 自己縮成 …，不能擠到右邊的按鈕底下 */
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
  letter-spacing: 0.1em;
  padding: 1px 8px;
  border: 1px solid currentColor;
  white-space: nowrap;
}
.st-waiting { color: var(--amber); }
.lamp.st-waiting { animation: pulse 1.1s ease-in-out infinite; text-shadow: 0 0 8px var(--amber-glow); }
.chip.st-waiting { background: rgba(255, 184, 74, 0.12); }
.st-busy { color: var(--success); }
.st-idle { color: var(--cyan); }
.st-unknown { color: var(--bone); }
.st-ended { color: var(--dimmer); }
@keyframes pulse {
  50% { opacity: 0.35; }
}

.line2 {
  display: flex;
  align-items: center;
  gap: 0;
  min-width: 0;
  margin-top: 2px;
  font-size: 13px;
  color: var(--dim);
  letter-spacing: 0.04em;
  white-space: nowrap;
}
.cwd {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cwd-tail { display: none; }
.dot { flex: none; }
.dot::before {
  content: '·';
  margin: 0 8px;
  color: var(--dimmer);
}
.line2 > .dot:first-child::before { display: none; }
.low { color: var(--danger); }
/* PTY 由獨立行程持有：低調標示，hover 看說明 */
.keep {
  font-family: var(--cjk);
  font-size: 12px;
  color: var(--dimmer);
  cursor: help;
}
/* Claude 帳號：固定的用 amber 系，預設的維持暗色；桌面寫完整（固定 #N alias），手機只留 #N */
.acct {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 0 1 auto;
}
.acct.pinned { color: var(--amber-dim); }
.acct-short { display: none; }

.popover {
  position: absolute;
  top: calc(100% + 8px);
  left: 0;
  z-index: 20;
  width: max-content;
  max-width: min(560px, calc(100vw - 32px));
  padding: 12px 14px;
  background: var(--bg-lift);
  border: 1px solid var(--amber-dim);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.6), 0 0 18px var(--amber-glow);
  font-size: 14px;
  line-height: 1.55;
  white-space: normal;
}
.pop-title {
  color: var(--amber);
  font-family: var(--display), var(--cjk);
  margin-bottom: 8px;
  word-break: break-word;
}
.pop-label {
  font-size: 11.5px;
  letter-spacing: 0.18em;
  color: var(--dim);
}
.pop-body {
  color: var(--cream);
  font-family: var(--mono), var(--cjk);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 40vh;
  overflow: auto;
}
.pop-path {
  margin-top: 8px;
  font-size: 12.5px;
  color: var(--dimmer);
  word-break: break-all;
}
.pop-acct {
  margin-top: 4px;
  font-size: 12.5px;
  color: var(--dim);
  overflow-wrap: anywhere;
}
/* 桌面是 hover 開的：滑鼠往下移到終端機時穿過 popover，點擊 / 選取要落在 xterm 上（同側欄的 popover） */
@media (hover: hover) and (pointer: fine) {
  .popover { pointer-events: none; }
  .pop-body { max-height: 30vh; }
}

/* ───── 標記色 ───── */
.tag-wrap {
  position: relative;
  flex: none;
  /* 跟右邊的狀態燈靠近一點（.head 的 gap 是 12px） */
  margin-right: -4px;
}
.tag-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 28px;
  min-width: 0;
  padding: 0;
  border: 1px solid transparent;
  letter-spacing: 0;
}
.tag-btn::before,
.tag-btn::after { content: none; }
.tag-btn:hover {
  border-color: var(--line-bright);
  box-shadow: none;
}
.tag-btn:focus-visible { outline: 1px solid var(--amber); outline-offset: 1px; }
.tag-btn[aria-expanded='true'] { border-color: var(--amber-dim); }
/* 圓角方塊，不用圓點：跟狀態燈（● ◆ ○）的形狀分開 */
.tag-dot {
  display: block;
  width: 12px;
  height: 12px;
  border-radius: 3px;
  background: var(--tag);
}
.tag-dot.none {
  background: transparent;
  border: 1px dashed var(--dimmer);
}
.tag-pop {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 30;
  padding: 10px 12px;
  background: var(--bg-lift);
  border: 1px solid var(--line-bright);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.6);
  width: max-content;
  max-width: calc(100vw - 24px);
}
.tag-pop-label {
  margin-bottom: 8px;
  font-size: 11px;
  letter-spacing: 0.16em;
  color: var(--dim);
}
@media (pointer: coarse) {
  .tag-btn { width: 36px; height: 40px; }
  .tag-dot { width: 14px; height: 14px; }
}

/* ───── actions ───── */
.actions {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
}
.icon-btn {
  min-width: 38px;
  min-height: 36px;
  padding: 0 8px;
  font-size: 15px;
  letter-spacing: 0;
  text-transform: none;
  color: var(--bone);
}
.icon-btn::before,
.icon-btn::after { content: none; }
.icon-btn.glyph { font-size: 19px; line-height: 1; }
.icon-btn.on {
  color: var(--amber);
  border-color: var(--amber-dim);
  box-shadow: inset 0 0 8px var(--amber-glow);
}
@media (pointer: coarse) {
  .icon-btn { min-width: 40px; min-height: 40px; }
}
.links-item { display: none; }
/* 頁首放不下：手機會擠掉路徑、平板寬度（側欄開著）會擠掉狀態 chip。改放進 ⋯ 選單 */
@media (max-width: 899px) {
  .links-btn { display: none; }
  .menu .links-item { display: block; }
}
.links-btn {
  font-family: var(--cjk);
  font-size: 13.5px;
  letter-spacing: 0.04em;
  padding: 0 8px;
}
.fs {
  min-width: 22px;
  text-align: center;
  font-size: 12px;
  color: var(--dimmer);
}
.menu-wrap { position: relative; }
.menu {
  position: absolute;
  right: 0;
  top: calc(100% + 6px);
  z-index: 30;
  min-width: 250px;
  display: flex;
  flex-direction: column;
  padding: 6px;
  gap: 4px;
  background: var(--bg-lift);
  border: 1px solid var(--line-bright);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.6);
}
.menu button {
  text-align: left;
  white-space: nowrap;
  font-size: 14px;
  min-height: 40px;
  border-color: transparent;
}
.menu button::before,
.menu button::after { content: none; }
.menu button:hover { border-color: var(--amber); }
.menu .m-danger { color: var(--danger); }
.menu .m-danger:hover { border-color: var(--danger); color: var(--danger); box-shadow: none; }

.action-error {
  flex: none;
  margin: 0;
  padding: 6px 16px;
  border-bottom: 1px solid var(--line);
}

/* 接續成功的提示：低調、可以關掉（一分鐘後自己消失） */
.resume-notice {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0;
  padding: 4px 8px 4px 16px;
  border-bottom: 1px solid var(--line);
  background: var(--bg-soft);
  font-family: var(--cjk);
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--bone);
}
.rn-text { flex: 1; min-width: 0; }
.rn-close {
  flex: none;
  width: 32px;
  height: 28px;
  padding: 0;
  border-color: transparent;
  font-size: 12px;
  letter-spacing: 0;
  color: var(--dimmer);
}
.rn-close::before,
.rn-close::after { content: none; }
.rn-close:hover { color: var(--amber); border-color: var(--line-bright); box-shadow: none; }
@media (pointer: coarse) {
  .rn-close { width: 40px; height: 40px; }
}

/* ───── exited banner ───── */
.exit-banner {
  flex: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 16px calc(10px + env(safe-area-inset-bottom, 0px));
  border-top: 1px solid var(--line-bright);
  background: var(--bg-soft);
}
.exit-text {
  color: var(--dim);
  font-size: 14px;
  letter-spacing: 0.12em;
}
.exit-banner.interrupted .exit-text {
  color: var(--amber-dim);
  letter-spacing: 0.06em;
}
.replaced-note {
  font-family: var(--cjk);
  font-size: 13px;
  letter-spacing: 0.04em;
  color: var(--dim);
}
.spacer { flex: 1; }
.resume-ask {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
}
.ask-q {
  font-family: var(--cjk);
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--amber);
  overflow-wrap: anywhere;
}

.bottom {
  flex: none;
  display: flex;
  flex-direction: column;
}

.missing {
  padding: 28px 36px;
}

@media (max-width: 767px) {
  /* 手機版的標題與狀態已經在 App 的 top bar：這裡只留路徑 / 時間 + 動作 */
  .line1 { display: none; }
  .head { padding: 4px 6px 4px 10px; gap: 6px; }
  .tag-wrap { margin: 0 0 0 -6px; }
  .line2 { margin-top: 0; font-size: 12.5px; }
  .ident { cursor: pointer; }
  .only-desktop { display: none; }
  .icon-btn { min-width: 40px; min-height: 40px; padding: 0 6px; }
  .fs { display: none; }
  /* 窄螢幕讓位給路徑 */
  .up { display: none; }
  .keep { display: none; }
  .cwd-long { display: none; }
  /* 空間不夠時從左邊截掉，保留最後一層資料夾（同側欄的 RTL 作法；內層 dir=ltr 保持字元順序） */
  .cwd-tail { display: inline; direction: rtl; text-align: left; }
  /* 帳號：固定的只留 #N（完整的在點標頭開的浮層裡），預設的不佔位置 */
  .acct { flex: none; }
  .acct:not(.pinned) { display: none; }
  .acct-long { display: none; }
  .acct-short { display: inline; }
  .missing { padding: 20px 16px; }
}
</style>
