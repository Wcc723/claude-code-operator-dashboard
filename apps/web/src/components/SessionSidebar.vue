<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import draggable from 'vuedraggable';
import { useSessionsStore, sessionState, STATE_META } from '../stores/sessions.js';
import { useAccountsStore } from '../stores/accounts.js';
import { colorHex, colorMeta } from '../colors.js';
import { sessionAccountInfo } from '../lib/session-account-pref.js';
import { interruptText, resumeFailText, useResume, useSessionNav } from '../composables/sessionResume.js';
import ColorPicker from './ColorPicker.vue';

const STOPPED_LIMIT = 12;
// claude 開起來超過這麼久還沒有任何 hook 回報，才提示（SessionStart 正常幾秒內就會到）
const NO_HOOK_AFTER_SEC = 20;

const store = useSessionsStore();
const accounts = useAccountsStore();
const route = useRoute();
const router = useRouter();

const currentId = computed(() => (route.name === 'session' ? String(route.params.id) : null));

// 1 秒 tick 只為了「在此狀態多久」的秒數；分鐘以上的顯示其實 5 秒刷一次就夠
const now = ref(Date.now());
let clock = null;

const stoppedOpen = ref(readStoppedOpen());
function readStoppedOpen() {
  try { return localStorage.getItem('codd.stoppedOpen') === '1'; } catch { return false; }
}

// 正在看的 session 已結束（剛 KILL、或從 ALL SESSIONS 點進來）：STOPPED 暫時展開讓它的列看得到（不寫回偏好）
const currentStopped = computed(() => (currentId.value ? store.stopped.find((s) => s.id === currentId.value) ?? null : null));
const forceOpen = ref(false);
watch(() => currentStopped.value?.id ?? null, (id) => { forceOpen.value = !!id; }, { immediate: true });
// 有 session 中斷（server 重啟 / 崩潰）：同樣暫時展開，讓「接續」按鈕看得到。
// 使用者手動收起後就不再自己打開，直到又有新的 session 中斷
const interruptOpen = ref(false);
watch(
  () => store.interruptedSessions.map((s) => s.id).join(','),
  (key, prev) => {
    const ids = key ? key.split(',') : [];
    const before = new Set(prev ? prev.split(',') : []);
    if (ids.some((id) => !before.has(id))) interruptOpen.value = true;
    else if (!ids.length) interruptOpen.value = false;
  },
  { immediate: true },
);
const stoppedVisible = computed(() => stoppedOpen.value || forceOpen.value || interruptOpen.value);

function toggleStopped() {
  stoppedOpen.value = !stoppedVisible.value;
  forceOpen.value = false;
  interruptOpen.value = false;
  try { localStorage.setItem('codd.stoppedOpen', stoppedOpen.value ? '1' : '0'); } catch {}
}

const stoppedShown = computed(() => {
  const list = store.stopped.slice(0, STOPPED_LIMIT);
  const cur = currentStopped.value;
  if (cur && !list.includes(cur)) list.push(cur);
  return list;
});
const stoppedMore = computed(() => Math.max(0, store.stopped.length - stoppedShown.value.length));

function secsSince(iso) {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.floor((now.value - t) / 1000));
}

function fmtDur(sec) {
  if (sec == null) return '';
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d${String(h % 24).padStart(2, '0')}h`;
}

function fmtClock(iso) {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const today = new Date(now.value);
  if (d.toDateString() === today.toDateString()) return hm;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

// 保留尾巴：~/Github/a/b/c → ~/…/b/c（最後兩層最能辨識專案）
function shortPath(s) {
  const p = s.cwd_short || s.cwd || '';
  const parts = p.split('/');
  const head = parts[0] === '' ? '' : parts[0];
  if (parts.length <= 4) return p;
  return `${head}/…/${parts.slice(-2).join('/')}`;
}

function titleOf(s) {
  return s.title || s.profile_name || s.id.slice(0, 8);
}

function stateOf(s) {
  return sessionState(s);
}

function inStateFor(s) {
  return fmtDur(secsSince(s.activity?.since));
}

function uptimeOf(s) {
  return fmtDur(secsSince(s.started_at));
}

function isClaudeCmd(s) {
  return Boolean(s.claude_session_id) || /^\s*(\S*\/)?claude(\s|$)/.test(s.command || '');
}

// hook_seen === false（舊版 server 是 undefined，不提示）
function noHook(s) {
  if (s.status !== 'running' || s.hook_seen !== false || !isClaudeCmd(s)) return false;
  const up = secsSince(s.started_at);
  return up != null && up >= NO_HOOK_AFTER_SEC;
}
const NO_HOOK_TITLE = '沒收到這個 session 的 hook 回報，標題、狀態和最近 prompt 不會更新。'
  + '可能是 hook 安裝前就開的（重開即可），或 hook 沒裝在 claude 讀的設定檔（到 SETUP 檢查）';

// Claude 帳號：固定的 session 在標題旁加小標 #N；預設的不加（hover 卡片裡才寫）
function acctOf(s) {
  return sessionAccountInfo(s?.account, accounts.claude.payload);
}
function pinTag(s) {
  const a = acctOf(s);
  return a?.pinned ? (a.tag || '固定') : '';
}

function reasonText(s) {
  const r = s.activity?.reason;
  return r ? { permission: '權限確認', question: '回答問題', plan: '確認計畫' }[r] ?? r : '';
}


async function removeStopped(s) {
  try {
    await store.remove(s.id);
    if (currentId.value === s.id) router.replace('/');
  } catch (e) {
    store.error = e.message;
  }
}

// ───── 中斷 / 接續 ─────
function interruptTitle(s) {
  return interruptText(s);
}

// 列表連不上 server、但手上還有舊資料：一條低調的提示（完全沒資料時下面的 empty err 會顯示錯誤）
const offlineShown = computed(() => store.offline && store.items.length > 0);

const nav = useSessionNav();
const { resumingId, ask: resumeAsk, error: resumeErr, resume, cancelAsk } = useResume();
const resumingAll = ref(false);
const resumeBusy = computed(() => resumingAll.value || !!resumingId.value);

// 接續的結果（失敗、部分失敗）：跟標記色的錯誤一樣放在標題下面，一陣子後自己消失
const resumeFlash = ref('');
let resumeFlashTimer = null;
function flashResume(text) {
  resumeFlash.value = text;
  clearTimeout(resumeFlashTimer);
  resumeFlashTimer = setTimeout(() => { resumeFlash.value = ''; }, 10000);
}
watch(resumeErr, (v) => { if (v?.text) flashResume(v.text); });

// 成功會換到新的 session（換頁時 App 會關掉手機的 drawer）；要確認時留在側欄
function resumeStopped(s, opts) {
  if (resumeBusy.value) return;
  resumeFlash.value = '';
  return resume(s.id, opts);
}

// 失敗的那幾筆：「標題：原因（下一步）」，同樣的原因只列一次，最多列兩種
function resumeAllFailText(failed) {
  const lines = [];
  for (const x of failed) {
    const s = typeof x?.from === 'string' ? store.byId(x.from) : null;
    const why = resumeFailText(x?.code, x?.error, { all: true }) || '原因不明';
    const line = s ? `${titleOf(s)}：${why}` : why;
    if (!lines.includes(line)) lines.push(line);
  }
  const shown = lines.slice(0, 2).join('；');
  return lines.length > 2 ? `${shown}；…` : shown;
}

// 全部接續：server 依序開；正在看的那個換到新的 id（同帳號切換後的重開）。
// 請求可能要好幾秒，期間輪詢可能已經讓 session 頁跟到新的 id（replaced_by watcher），
// 所以「正在看哪一個」要在送出前記下來，「已接回對話」提示才不會漏掉
async function resumeAllInterrupted() {
  if (resumeBusy.value) return;
  resumingAll.value = true;
  resumeFlash.value = '';
  cancelAsk();
  const viewing = nav.currentId();
  try {
    const list = await store.resumeAll();
    const mine = viewing ? list.find((x) => x?.from === viewing && typeof x.to === 'string' && x.to) : null;
    if (mine) store.noteResumed(mine.to, true);
    await nav.followRestarted(list, { refresh: false });
    // replaced = 已經被別處（另一台裝置、自動接續）接手；busy = 正在別處接續中：都不算失敗
    const failed = list.filter((x) => !x?.to && x?.code !== 'replaced' && x?.code !== 'busy');
    if (failed.length) flashResume(`${failed.length} 個沒接續成功：${resumeAllFailText(failed)}`);
  } catch (e) {
    flashResume(`全部接續失敗：${e.message}`);
  } finally {
    resumingAll.value = false;
  }
}

function onRowClick() {
  store.setDrawer(false);
}

// ───── 拖曳排序 ─────
// 桌機：整列都能拖（移動超過 4px 才算拖，單純點擊照常切換）；觸控：只能從左側把手拖，避免跟捲動搶手勢
const coarse = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
const dragging = ref(false);
// 放開滑鼠時瀏覽器會補一個 click 給游標下的連結（通常就是剛拖的那列），要擋掉免得拖完就跳頁。
// vuedraggable 的 start / end 都延到 nextTick 才發，click 可能比 end 早到：拖曳期間一律擋，結束後再多擋一下
let dragActive = false;
let dragEndedAt = 0;
const CLICK_GUARD_MS = 300;

function onDragStart() {
  dragActive = true;
  dragging.value = true;
  hidePop();
  closeColorMenu();
}

function onDragEnd() {
  dragActive = false;
  dragEndedAt = Date.now();
  dragging.value = false;
}

function swallowClickAfterDrag(e) {
  if (!dragActive && Date.now() - dragEndedAt > CLICK_GUARD_MS) return;
  e.preventDefault();
  e.stopPropagation();
}

function onReorder(list) {
  store.reorder(list.map((s) => s.id));
}

// 鍵盤：Alt+Shift+↑/↓ 移動目前聚焦的那列
async function moveBy(s, delta) {
  const ids = store.active.map((x) => x.id);
  const from = ids.indexOf(s.id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= ids.length) return;
  ids.splice(to, 0, ...ids.splice(from, 1));
  const done = store.reorder(ids);
  await nextTick();
  // keyed 列表重排會搬動 DOM 節點，焦點會掉，補回去
  document.querySelector(`.srow[data-sid="${s.id}"]`)?.focus();
  await done;
}

// ───── hover popover（只在有滑鼠的裝置；觸控裝置沒有 hover） ─────
const canHover = typeof window !== 'undefined'
  && window.matchMedia?.('(hover: hover) and (pointer: fine)').matches;
const pop = ref(null);           // { id, top, left }
const popEl = ref(null);
let popTimer = null;

const popSession = computed(() => (pop.value ? store.byId(pop.value.id) : null));
// 位置要跟著拖曳 / 鍵盤移動即時更新（Alt+n 的 n）
const popIdx = computed(() => (pop.value ? store.active.findIndex((x) => x.id === pop.value.id) : -1));

function showPop(e, s) {
  // 標記色選單開著時不跳 hover 卡片（兩個都在側欄右邊，會疊在一起）
  if (!canHover || dragging.value || colorMenu.value) return;
  clearTimeout(popTimer);
  const el = e.currentTarget;
  popTimer = setTimeout(async () => {
    const r = el.getBoundingClientRect();
    pop.value = { id: s.id, top: r.top, left: r.right + 10 };
    await nextTick();
    const box = popEl.value?.getBoundingClientRect();
    if (box && pop.value && box.bottom > window.innerHeight - 8) {
      pop.value = { ...pop.value, top: Math.max(8, window.innerHeight - 8 - box.height) };
    }
  }, pop.value ? 60 : 380);
}

function hidePop() {
  clearTimeout(popTimer);
  popTimer = null;
  pop.value = null;
}

// 鍵盤 Tab 到列上也看得到 popover（滑鼠點擊造成的 focus 不算）
function onRowFocus(e, s) {
  if (e.currentTarget.matches?.(':focus-visible')) showPop(e, s);
  else hidePop();
}

// ───── 標記色 ─────
// 色條畫在列的左緣內側（不佔用狀態用的 border-left：current / WAITING 的 amber 邊線語意不變）。
// 入口是列尾的色塊按鈕：桌機 hover / 鍵盤 focus 時出現，觸控常駐。按鈕是 <li> 裡跟連結並列的兄弟元素
// （<a> 裡不能放按鈕），也被 draggable 的 filter 排除，所以點它不會切換 session、也不會開始拖曳。
// hover popover 是 pointer-events: none 的 tooltip，放不了可以點的東西，所以另開一個小浮層（role=dialog）。
function tagHex(s) {
  return colorHex(s?.color);
}

function colorLabel(s) {
  const m = colorMeta(s?.color);
  return m ? `${m.label}色` : '未標色';
}

const colorMenu = ref(null);     // { id, top, left }
const colorMenuEl = ref(null);
const colorMenuSession = computed(() => (colorMenu.value ? store.byId(colorMenu.value.id) : null));
let colorTrigger = null;          // 開啟選單的按鈕：關閉時把焦點還給它
const colorErr = ref('');
let colorErrTimer = null;

async function openColorMenu(e, s) {
  const trigger = e.currentTarget;
  if (colorMenu.value?.id === s.id) {
    closeColorMenu(true);
    return;
  }
  hidePop();
  colorTrigger = trigger;
  const r = trigger.getBoundingClientRect();
  colorMenu.value = { id: s.id, top: r.top, left: r.right + 8 };
  await nextTick();
  placeColorMenu();
  // 焦點移到目前選中的色塊（radiogroup 的 roving tabindex），←/→ 直接換色
  colorMenuEl.value?.querySelector('[role="radio"][tabindex="0"]')?.focus({ preventScroll: true });
}

// 桌機：放在側欄右邊、對齊這一列（同 hover 卡片）；放不下（手機 drawer）就放按鈕下方（再不行放上方）
function placeColorMenu() {
  const m = colorMenu.value;
  const el = colorMenuEl.value;
  if (!m || !el || !colorTrigger?.isConnected) return;
  const pad = 8;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const box = el.getBoundingClientRect();
  const btn = colorTrigger.getBoundingClientRect();
  const row = colorTrigger.closest('li')?.getBoundingClientRect() ?? btn;
  let left;
  let top;
  if (row.right + 10 + box.width <= vw - pad) {
    left = row.right + 10;
    top = row.top;
  } else {
    left = btn.right - box.width;
    top = btn.bottom + 6;
    if (top + box.height > vh - pad) top = btn.top - 6 - box.height;
  }
  left = Math.min(Math.max(pad, left), vw - pad - box.width);
  top = Math.min(Math.max(pad, top), vh - pad - box.height);
  colorMenu.value = { ...m, top, left };
}

function closeColorMenu(restoreFocus = false) {
  if (!colorMenu.value) return;
  colorMenu.value = null;
  const t = colorTrigger;
  colorTrigger = null;
  if (restoreFocus && t?.isConnected) t.focus({ preventScroll: true });
}

async function pickColor(id, color) {
  colorErr.value = '';
  clearTimeout(colorErrTimer);
  try {
    await store.setColor(id, color);
  } catch (e) {
    // store 已經把顏色還原了；這裡只負責讓人知道沒存到
    colorErr.value = `標記色沒存到：${e.message}`;
    colorErrTimer = setTimeout(() => { colorErr.value = ''; }, 6000);
  }
}

// 點色塊（或在色塊上按 Enter / Space）= 選好了，關掉；←/→ 只換色不關
function onColorMenuClick(e) {
  if (e.target.closest?.('[role="radio"]')) closeColorMenu(true);
}

// 浮層 teleport 到 body 最後面，Tab 出去會跑到網址列：Tab / Shift+Tab 一律關掉並回到按鈕（模板裡處理）。
// 其他方式讓焦點離開浮層也關。relatedTarget 是 null 的不算：Safari 點按鈕不會給按鈕焦點，
// 點色塊時原本有焦點的色塊會先 blur（relatedTarget = null），這時關掉會把正要點的色塊拆掉
function onColorMenuFocusOut(e) {
  if (e.relatedTarget && !colorMenuEl.value?.contains(e.relatedTarget)) closeColorMenu(false);
}

function onDocPointerDown(e) {
  if (!colorMenu.value) return;
  if (colorMenuEl.value?.contains(e.target) || colorTrigger?.contains(e.target)) return; // 按鈕自己的 click 會切換
  closeColorMenu(false);
}

function onAnyScroll(e) {
  hidePop();
  // 浮層是 fixed 定位，側欄一捲就對不齊了
  if (colorMenu.value && !colorMenuEl.value?.contains(e.target)) closeColorMenu(false);
}

function onResize() {
  closeColorMenu(false);
}

// 選單開著時那個 session 不見了（被別台裝置移除）：關掉，不要留一個空的浮層狀態
watch(() => !!colorMenu.value && !colorMenuSession.value, (gone) => { if (gone) closeColorMenu(false); });

watch(() => route.fullPath, () => {
  hidePop();
  closeColorMenu(false);
});

onMounted(() => {
  clock = setInterval(() => { now.value = Date.now(); }, 1000);
  window.addEventListener('scroll', onAnyScroll, true);
  window.addEventListener('resize', onResize);
  document.addEventListener('pointerdown', onDocPointerDown, true);
});
onUnmounted(() => {
  clearInterval(clock);
  clearTimeout(colorErrTimer);
  clearTimeout(resumeFlashTimer);
  window.removeEventListener('scroll', onAnyScroll, true);
  window.removeEventListener('resize', onResize);
  document.removeEventListener('pointerdown', onDocPointerDown, true);
  hidePop();
  closeColorMenu(false);
});
</script>

<template>
  <section class="sessions" aria-label="Sessions">
    <header class="sec-head">
      <span class="sec-label">SESSIONS</span>
      <span class="sec-count">{{ store.active.length }}</span>
      <span class="spacer" />
      <span v-if="store.waitingCount" class="sec-waiting" :title="`${store.waitingCount} 個 session 在等你`">
        ◆ {{ store.waitingCount }}
      </span>
      <RouterLink
        to="/sessions"
        class="all-link"
        aria-label="all sessions"
        title="全部 session 列表（含已停止、已移除的）"
        @click="onRowClick"
      >all ›</RouterLink>
    </header>
    <p v-if="colorErr" class="flash" role="alert">// {{ colorErr }}</p>
    <p v-if="offlineShown" class="offline" role="status">連不上 server，重新連線中…</p>
    <div v-if="store.loaded && store.resumableInterruptedCount" class="intr-bar" role="group" aria-label="中斷的 session">
      <span class="intr-text">⚠ {{ store.resumableInterruptedCount }} 個 session 中斷</span>
      <span class="sep" aria-hidden="true">·</span>
      <button
        type="button"
        class="intr-btn"
        :disabled="resumeBusy"
        title="用 claude --resume 依序接回這些 session 的對話"
        @click="resumeAllInterrupted"
      >{{ resumingAll ? '接續中…' : '全部接續' }}</button>
    </div>
    <p v-if="resumeFlash" class="flash" role="alert">// {{ resumeFlash }}</p>

    <div v-if="!store.loaded" class="skeleton" aria-hidden="true">
      <div v-for="n in 3" :key="n" class="sk-row">
        <span class="sk-bar w70" />
        <span class="sk-bar w45" />
      </div>
    </div>

    <template v-else>
      <p v-if="store.error && !store.items.length" class="empty err">// {{ store.error }}</p>
      <p v-else-if="!store.active.length" class="empty">
        // 沒有執行中的 session<br />
        <span class="dimmer">按上方 + NEW 開一個</span>
      </p>

      <draggable
        v-else
        tag="ul"
        class="rows"
        :class="{ 'is-dragging': dragging }"
        role="list"
        :model-value="store.active"
        item-key="id"
        :animation="150"
        :force-fallback="true"
        :fallback-tolerance="4"
        :handle="coarse ? '.grip' : null"
        filter=".cbtn"
        :prevent-on-filter="false"
        ghost-class="drag-ghost"
        chosen-class="drag-chosen"
        drag-class="drag-float"
        @start="onDragStart"
        @end="onDragEnd"
        @update:model-value="onReorder"
      >
        <template #item="{ element: s }">
          <li class="active-item" :class="{ tagged: !!tagHex(s) }" @click.capture="swallowClickAfterDrag">
            <span v-if="tagHex(s)" class="cbar" :style="{ '--tag': tagHex(s) }" aria-hidden="true" />
            <span class="grip" aria-hidden="true" title="拖曳調整順序">⠿</span>
            <RouterLink
              :to="`/sessions/${s.id}`"
              class="srow"
              :class="[`st-${stateOf(s)}`, { current: currentId === s.id }]"
              :data-sid="s.id"
              :aria-current="currentId === s.id ? 'page' : undefined"
              :aria-keyshortcuts="'Alt+Shift+ArrowUp Alt+Shift+ArrowDown'"
              draggable="false"
              @click="onRowClick"
              @mouseenter="showPop($event, s)"
              @mouseleave="hidePop"
              @focus="onRowFocus($event, s)"
              @blur="hidePop"
              @keydown.alt.shift.up.prevent="moveBy(s, -1)"
              @keydown.alt.shift.down.prevent="moveBy(s, 1)"
            >
              <span class="line1">
                <span class="lamp" aria-hidden="true">{{ STATE_META[stateOf(s)].glyph }}</span>
                <span class="title">{{ titleOf(s) }}</span>
                <span v-if="pinTag(s)" class="pin" aria-hidden="true">{{ pinTag(s) }}</span>
                <span class="state" :aria-hidden="stateOf(s) === 'unknown' ? 'true' : undefined">{{ STATE_META[stateOf(s)].label }}</span>
                <span v-if="stateOf(s) === 'unknown'" class="sr-only">UNKNOWN</span>
              </span>
              <span v-if="pinTag(s)" class="sr-only">{{ acctOf(s).label }}（{{ acctOf(s).login }}）</span>
              <span v-if="s.color" class="sr-only">標記：{{ colorLabel(s) }}</span>
              <span v-if="s.last_prompt" class="sr-only">最近 prompt：{{ s.last_prompt }}</span>
              <span class="line2">
                <span class="cwd"><span dir="ltr">{{ shortPath(s) }}</span></span>
                <span class="times">
                  <span v-if="noHook(s)" class="no-hook" :title="NO_HOOK_TITLE">⚠ NO HOOK</span>
                  <span v-if="noHook(s)" class="sep">·</span>
                  <span v-if="inStateFor(s)" class="t-state">{{ inStateFor(s) }}</span>
                  <span v-if="inStateFor(s)" class="sep">·</span>
                  <span class="t-up">{{ uptimeOf(s) }}</span>
                </span>
              </span>
              <span v-if="noHook(s)" class="sr-only">{{ NO_HOOK_TITLE }}</span>
            </RouterLink>
            <button
              type="button"
              class="cbtn"
              :class="{ open: colorMenu?.id === s.id }"
              :style="tagHex(s) ? { '--tag': tagHex(s) } : null"
              :title="`標記色：${colorLabel(s)}`"
              :aria-label="`${titleOf(s)} 的標記色（${colorLabel(s)}）`"
              aria-haspopup="dialog"
              :aria-expanded="colorMenu?.id === s.id"
              @click="openColorMenu($event, s)"
            ><span class="cdot" :class="{ none: !tagHex(s) }" aria-hidden="true" /></button>
          </li>
        </template>
      </draggable>

      <div v-if="store.stopped.length" class="stopped">
        <button class="toggle" type="button" :aria-expanded="stoppedVisible" @click="toggleStopped">
          <span class="caret" :class="{ open: stoppedVisible }">▸</span>
          STOPPED <span class="dimmer">({{ store.stopped.length }})</span>
        </button>
        <ul v-if="stoppedVisible" class="rows" role="list">
          <template v-for="s in stoppedShown" :key="s.id">
            <li class="stopped-item">
              <span v-if="tagHex(s)" class="cbar" :style="{ '--tag': tagHex(s) }" aria-hidden="true" />
              <RouterLink
                :to="`/sessions/${s.id}`"
                class="srow st-ended has-rm"
                :class="{ current: currentId === s.id, intr: s.interrupted && !s.replaced_by, 'has-rs': s.resumable }"
                :aria-current="currentId === s.id ? 'page' : undefined"
                @click="onRowClick"
              >
                <span class="line1">
                  <span class="lamp" aria-hidden="true">✕</span>
                  <span class="title">{{ titleOf(s) }}</span>
                  <span v-if="pinTag(s)" class="pin" aria-hidden="true">{{ pinTag(s) }}</span>
                  <span v-if="s.interrupted && !s.replaced_by" class="intr-tag" :title="interruptTitle(s)">中斷</span>
                </span>
                <span v-if="s.interrupted && !s.replaced_by" class="sr-only">（{{ interruptTitle(s) }}）</span>
                <span v-if="pinTag(s)" class="sr-only">{{ acctOf(s).label }}</span>
                <span v-if="s.color" class="sr-only">標記：{{ colorLabel(s) }}</span>
                <span class="line2">
                  <span class="cwd"><span dir="ltr">{{ shortPath(s) }}</span></span>
                  <span class="times"><span class="t-up">{{ fmtClock(s.exited_at) }}</span></span>
                </span>
              </RouterLink>
              <button
                v-if="s.resumable"
                class="rs"
                type="button"
                title="接續對話（用 claude --resume 接回同一段對話）"
                :aria-label="`接續 ${titleOf(s)} 的對話`"
                :disabled="resumeBusy"
                @click="resumeStopped(s)"
              >{{ resumingId === s.id ? '…' : '接續' }}</button>
              <button
                class="rm"
                type="button"
                title="從列表移除"
                :aria-label="`移除 ${titleOf(s)}`"
                :disabled="resumeBusy"
                @click="removeStopped(s)"
              >✕</button>
            </li>
            <!-- 舊的 claude 行程還在跑（409 old_process_alive）：在這列下面確認 -->
            <!-- li 保留 listitem 的語意，group 放在裡面那層 -->
            <li v-if="resumeAsk?.id === s.id" class="ask-item">
              <div class="ask-box" role="group" :aria-label="`接續 ${titleOf(s)}：舊的 claude 行程還在跑`">
                <span class="ask-q" role="alert">舊的 claude 行程<template v-if="resumeAsk.pid">（pid {{ resumeAsk.pid }}）</template>還在跑，要結束它再接續嗎？</span>
                <span class="ask-actions">
                  <button
                    type="button"
                    class="ask-btn go"
                    :disabled="resumeBusy"
                    @click="resumeStopped(s, { terminateOld: true })"
                  >{{ resumingId === s.id ? '接續中…' : '結束並接續' }}</button>
                  <button type="button" class="ask-btn" :disabled="resumeBusy" @click="cancelAsk">取消</button>
                </span>
              </div>
            </li>
          </template>
          <li v-if="stoppedMore" class="more">
            <RouterLink to="/sessions" @click="onRowClick">+{{ stoppedMore }} more → ALL SESSIONS</RouterLink>
          </li>
        </ul>
      </div>
    </template>

    <Teleport to="body">
      <div
        v-if="pop && popSession"
        ref="popEl"
        class="sess-pop"
        :class="`st-${stateOf(popSession)}`"
        :style="{ top: `${pop.top}px`, left: `${pop.left}px` }"
        role="tooltip"
      >
        <div class="pop-state">
          <span class="lamp">{{ STATE_META[stateOf(popSession)].glyph }}</span>
          {{ STATE_META[stateOf(popSession)].label }}
          <template v-if="reasonText(popSession)"> · {{ reasonText(popSession) }}</template>
          <template v-if="inStateFor(popSession)"> · {{ inStateFor(popSession) }}</template>
        </div>
        <div class="pop-title">{{ titleOf(popSession) }}</div>
        <div v-if="popSession.last_prompt" class="pop-prompt">
          <span class="k">最近 prompt：</span>{{ popSession.last_prompt }}
        </div>
        <div v-else-if="noHook(popSession)" class="pop-warn">⚠ {{ NO_HOOK_TITLE }}</div>
        <div class="pop-path">{{ popSession.cwd || popSession.cwd_short }}</div>
        <div v-if="acctOf(popSession)" class="pop-acct" :class="{ pinned: acctOf(popSession).pinned }">
          {{ acctOf(popSession).label }} · {{ acctOf(popSession).login }}
        </div>
        <div class="pop-meta">
          <span v-if="popSession.profile_name">{{ popSession.profile_name }}</span>
          <span v-if="popSession.activity?.last_tool">tool {{ popSession.activity.last_tool }}</span>
          <span v-if="popSession.context_left_pct != null">ctx {{ Math.round(popSession.context_left_pct) }}%</span>
          <span>up {{ uptimeOf(popSession) }}</span>
          <span v-if="popIdx >= 0 && popIdx < 9" class="kbd">Alt+{{ popIdx + 1 }}</span>
        </div>
        <div class="pop-hint">拖曳或 Alt+Shift+↑↓ 調整順序</div>
      </div>

      <div
        v-if="colorMenu && colorMenuSession"
        ref="colorMenuEl"
        class="color-menu"
        role="dialog"
        :aria-label="`${titleOf(colorMenuSession)} 的標記色`"
        :style="{ top: `${colorMenu.top}px`, left: `${colorMenu.left}px` }"
        @keydown.esc.stop.prevent="closeColorMenu(true)"
        @keydown.tab.prevent="closeColorMenu(true)"
        @focusout="onColorMenuFocusOut"
        @click="onColorMenuClick"
      >
        <div class="cm-head">
          <span class="cm-label">標記色</span>
          <span class="cm-title">{{ titleOf(colorMenuSession) }}</span>
        </div>
        <ColorPicker
          :model-value="colorMenuSession.color ?? null"
          :label="`${titleOf(colorMenuSession)} 的標記色`"
          @change="pickColor(colorMenuSession.id, $event)"
        />
        <div v-if="!coarse" class="cm-hint">←/→ 換色 · Enter 確定 · Esc 關閉</div>
      </div>
    </Teleport>
  </section>
</template>

<style scoped>
.sessions {
  --st-color: var(--bone);
  display: flex;
  flex-direction: column;
}

.sec-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 0 4px 8px;
  font-size: 11.5px;
  letter-spacing: 0.18em;
  color: var(--dim);
}
.sec-count {
  color: var(--amber-dim);
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.04em;
}
.sec-waiting {
  color: #000;
  background: var(--amber);
  padding: 0 6px;
  font-size: 11px;
  letter-spacing: 0.06em;
  font-variant-numeric: tabular-nums;
  box-shadow: 0 0 10px var(--amber-glow);
}
.spacer { flex: 1; }
/* 取代原本 WORKSPACE 裡的 ALL SESSIONS；負 margin 撐大點擊區但不撐高標題列 */
.all-link {
  flex: none;
  padding: 6px 2px;
  margin: -6px 0;
  border-bottom: none;
  font-size: 11px;
  letter-spacing: 0.08em;
  color: var(--dim);
  white-space: nowrap;
}
.all-link:hover,
.all-link.router-link-exact-active { color: var(--amber); }
.all-link:focus-visible { outline: 1px solid var(--amber-dim); outline-offset: 0; }
.flash {
  margin: -2px 4px 8px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--danger);
}
/* 列表連不上 server：低調的一行，恢復後消失 */
.offline {
  margin: -2px 4px 8px;
  font-family: var(--cjk);
  font-size: 12px;
  line-height: 1.5;
  color: var(--dim);
}
.offline::before {
  content: '○ ';
  color: var(--amber-dim);
  animation: lamp-pulse 1.6s ease-in-out infinite;
}
@media (prefers-reduced-motion: reduce) {
  .offline::before { animation: none; }
}
/* 有 session 中斷：一條「N 個 session 中斷 · 全部接續」 */
.intr-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 6px;
  margin: -2px 0 8px;
  padding: 4px 6px 4px 8px;
  border: 1px dashed var(--amber-dim);
  font-size: 12px;
  line-height: 1.5;
}
.intr-text {
  font-family: var(--cjk);
  color: var(--amber);
}
.intr-btn {
  padding: 1px 6px;
  font-size: 11.5px;
  letter-spacing: 0.06em;
  text-transform: none;
  color: var(--amber);
  border-color: var(--amber-dim);
  white-space: nowrap;
}
.intr-btn:hover {
  background: var(--amber);
  color: #000;
}
.intr-btn:hover::before,
.intr-btn:hover::after { color: #000; }

.rows {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

/* ───── 拖曳排序 ───── */
.active-item { position: relative; }
.grip {
  position: absolute;
  z-index: 1;
  top: 0;
  bottom: 0;
  left: 0;
  width: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  line-height: 1;
  color: var(--dim);
  opacity: 0;
  pointer-events: none;
  user-select: none;
  transition: opacity 90ms;
}
@media (hover: hover) {
  .active-item:hover .grip { opacity: 0.7; }
  .rows.is-dragging .active-item:hover .grip { opacity: 0; }
}
/* 原位置留一個虛線框，表示放下去會落在哪 */
.drag-ghost > .srow {
  background: var(--bg-soft);
  border: 1px dashed var(--amber-dim);
  border-left-width: 2px;
}
.drag-ghost > .srow > *,
.drag-ghost > .grip,
.drag-ghost > .cbar,
.drag-ghost > .cbtn { visibility: hidden; }
/* 跟著游標 / 手指走的那份 */
.drag-float {
  opacity: 0.95 !important;
  background: var(--bg-lift);
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.6), 0 0 0 1px var(--line-bright);
}
.drag-float .grip { opacity: 0.9; }
.rows.is-dragging .srow { cursor: grabbing; }
.active-item > .srow { -webkit-user-select: none; user-select: none; }

/* ───── Row ───── */
.srow {
  --st-color: var(--bone);
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 7px 8px 7px 10px;
  color: var(--bone);
  border: none;
  border-left: 2px solid transparent;
  text-decoration: none;
  position: relative;
  transition: background 90ms, border-color 90ms;
  min-height: 44px;
  justify-content: center;
}
.srow:hover {
  color: var(--bone);
  background: var(--bg-soft);
  border-left-color: var(--line-bright);
}
.srow:focus-visible {
  outline: 1px solid var(--amber-dim);
  outline-offset: -1px;
}
.srow.current {
  background: var(--bg-lift);
  border-left-color: var(--amber);
}
.srow.current .title { color: var(--cream); }

.line1,
.line2 {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.lamp {
  flex: 0 0 12px;
  width: 12px;
  text-align: center;
  font-size: 11px;
  line-height: 1;
  color: var(--st-color);
}
.title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
  line-height: 1.45;
  color: var(--bone);
  letter-spacing: 0.01em;
}
.pin {
  flex: none;
  align-self: center;
  max-width: 6ch;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 0 3px;
  border: 1px solid var(--line-bright);
  font-size: 10px;
  line-height: 1.4;
  letter-spacing: 0.02em;
  font-variant-numeric: tabular-nums;
  color: var(--amber-dim);
}
.srow.st-ended .pin { color: var(--dimmer); }
/* 中斷（server 重啟 / 崩潰）：跟一般結束分開，燈號與小標用 amber 系 */
.srow.st-ended.intr { --st-color: var(--amber-dim); }
.intr-tag {
  flex: none;
  align-self: center;
  padding: 0 3px;
  border: 1px solid var(--amber-dim);
  font-family: var(--cjk);
  font-size: 10px;
  line-height: 1.4;
  letter-spacing: 0.04em;
  color: var(--amber-dim);
}
.state {
  flex: none;
  font-size: 10px;
  line-height: 1.5;
  letter-spacing: 0.14em;
  color: var(--st-color);
  padding: 0 4px;
  border: 1px solid transparent;
}

.line2 {
  padding-left: 20px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--dimmer);
}
/* RTL 容器讓溢出從左邊截掉，路徑尾巴（專案名）永遠看得到；內層 dir=ltr 保持字元順序 */
.cwd {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  direction: rtl;
  text-align: left;
  color: var(--dim);
}
.times {
  flex: none;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  letter-spacing: 0;
}
.t-state { color: var(--st-color); }
.sep { color: var(--dimmer); margin: 0 3px; }
.t-up { color: var(--dimmer); }
.no-hook {
  color: var(--amber-dim);
  letter-spacing: 0.06em;
  font-size: 10.5px;
}

/* ───── State colours ───── */
.st-waiting { --st-color: var(--amber); }
.st-busy { --st-color: var(--success); }
.st-idle { --st-color: var(--cyan); }
.st-unknown { --st-color: var(--bone); }
.st-ended { --st-color: var(--dimmer); }

.st-busy .lamp { text-shadow: 0 0 6px rgba(124, 255, 154, 0.55); }
.st-idle .t-state { color: var(--dim); }
.st-unknown .lamp { opacity: 0.6; }

.srow.st-waiting {
  background: linear-gradient(90deg, rgba(255, 184, 74, 0.09) 0%, rgba(255, 184, 74, 0.02) 100%);
  border-left-color: var(--amber);
}
.srow.st-waiting:hover { background: rgba(255, 184, 74, 0.13); }
.srow.st-waiting.current { background: rgba(255, 184, 74, 0.16); }
.srow.st-waiting .title { color: var(--cream); }
.srow.st-waiting .lamp {
  font-size: 12px;
  animation: lamp-pulse 1.1s ease-in-out infinite;
}
.srow.st-waiting .state {
  color: #000;
  background: var(--amber);
  border-color: var(--amber);
  font-weight: 700;
  box-shadow: 0 0 8px var(--amber-glow);
}

.srow.st-ended .title { color: var(--dim); }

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
.srow.st-ended .lamp { font-size: 10px; }

@keyframes lamp-pulse {
  0%, 100% { opacity: 1; text-shadow: 0 0 10px var(--amber), 0 0 2px var(--amber); }
  50% { opacity: 0.3; text-shadow: none; }
}
@media (prefers-reduced-motion: reduce) {
  .srow.st-waiting .lamp { animation: none; }
}

/* ───── Stopped ───── */
.stopped { margin-top: 10px; }
.toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  border: none;
  padding: 6px 4px;
  font-size: 11.5px;
  letter-spacing: 0.18em;
  color: var(--dim);
  text-align: left;
  min-height: 32px;
}
.toggle::before,
.toggle::after,
.rm::before,
.rm::after { content: none; }
.toggle:hover {
  color: var(--cream);
  box-shadow: none;
}
.caret {
  display: inline-block;
  transition: transform 120ms;
  color: var(--dimmer);
}
.caret.open { transform: rotate(90deg); }

.stopped-item { position: relative; }
.srow.has-rm { padding-right: 36px; }
.srow.has-rm.has-rs { padding-right: 80px; }
.rm {
  position: absolute;
  top: 50%;
  right: 4px;
  transform: translateY(-50%);
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid transparent;
  font-size: 12px;
  color: var(--dimmer);
  letter-spacing: 0;
  opacity: 0.55;
}
.stopped-item:hover .rm,
.rm:focus-visible { opacity: 1; }
.rm:hover {
  color: var(--danger);
  border-color: var(--danger);
  box-shadow: none;
}
/* 接續：跟 ✕ 移除並排（列的兄弟元素，點了不會切換 session） */
.rs {
  position: absolute;
  top: 50%;
  right: 34px;
  transform: translateY(-50%);
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--line-bright);
  font-family: var(--cjk);
  font-size: 11.5px;
  letter-spacing: 0.04em;
  text-transform: none;
  color: var(--amber-dim);
  opacity: 0.85;
}
.rs::before,
.rs::after { content: none; }
.stopped-item:hover .rs,
.rs:focus-visible { opacity: 1; }
.rs:hover {
  color: var(--amber);
  border-color: var(--amber-dim);
  box-shadow: none;
}
.rs:disabled { opacity: 0.4; }
/* 接續進行中：列 hover 時也維持停用的樣子（.stopped-item:hover 會把 opacity 拉回 1） */
.stopped-item .rs:disabled,
.stopped-item .rm:disabled { opacity: 0.4; }
/* 舊的 claude 還在跑：在那一列下面確認 */
.ask-item { margin: 0 0 4px 20px; }
.ask-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 0 6px 10px;
  border-left: 2px solid var(--amber-dim);
}
.ask-q {
  font-family: var(--cjk);
  font-size: 12px;
  line-height: 1.5;
  color: var(--amber);
  overflow-wrap: anywhere;
}
.ask-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.ask-btn {
  padding: 1px 6px;
  font-size: 11.5px;
  letter-spacing: 0.06em;
  text-transform: none;
  color: var(--bone);
  white-space: nowrap;
}
.ask-btn.go {
  color: var(--danger);
  border-color: var(--danger);
}
.ask-btn.go:hover {
  background: var(--danger);
  color: #000;
}
.ask-btn.go:hover::before,
.ask-btn.go:hover::after { color: #000; }
.more { padding: 6px 4px 2px 30px; font-size: 12px; }
.more a { border-bottom: none; color: var(--dim); letter-spacing: 0.06em; }
.more a:hover { color: var(--amber); }

/* ───── 標記色 ───── */
/* 色條在 2px 狀態邊線（current / WAITING 的 amber）右邊，兩者並存、互不覆蓋；
   放在 .grip 前面，桌機 hover 時把手的點點疊在色條上 */
.cbar {
  position: absolute;
  z-index: 1;
  top: 6px;
  bottom: 6px;
  left: 3px;
  width: 3px;
  border-radius: 2px;
  background: var(--tag);
  pointer-events: none;
}
.stopped-item .cbar { opacity: 0.5; }

/* 桌機：hover / 鍵盤 focus 到這列才出現，蓋在第二行右邊的時間上（hover 卡片裡也有時間） */
.cbtn {
  position: absolute;
  z-index: 2;
  right: 4px;
  bottom: 5px;
  width: 24px;
  height: 20px;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--line-bright);
  background: var(--bg-lift);
  letter-spacing: 0;
  opacity: 0;
  transition: opacity 90ms;
}
.cbtn::before,
.cbtn::after { content: none; }
/* :focus-visible 而不是 :focus-within：滑鼠點進 session 後連結會留著焦點，不該一直露出按鈕 */
.active-item:hover .cbtn,
.active-item:has(:focus-visible) .cbtn,
.cbtn.open { opacity: 1; }
.rows.is-dragging .active-item .cbtn { opacity: 0; }
.cbtn:hover {
  border-color: var(--amber-dim);
  box-shadow: none;
}
.cbtn:focus-visible {
  opacity: 1;
  outline: 1px solid var(--amber);
  outline-offset: 1px;
}
.cdot {
  display: block;
  width: 10px;
  height: 10px;
  border-radius: 2px;
  background: var(--tag);
}
.cdot.none {
  background: transparent;
  border: 1px dashed var(--dimmer);
}

.color-menu {
  position: fixed;
  z-index: 210;
  /* 寬度不能跟著 left 縮：一開始先放在按鈕右邊量尺寸，靠右時會被擠窄、量到錯的寬度 */
  width: max-content;
  max-width: calc(100vw - 16px);
  padding: 10px 12px;
  background: var(--bg-soft);
  border: 1px solid var(--line-bright);
  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.7), 0 0 0 1px rgba(0, 0, 0, 0.6);
  animation: pop-in 120ms ease-out;
}
.cm-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  margin-bottom: 8px;
}
.cm-label {
  flex: none;
  font-size: 10.5px;
  letter-spacing: 0.14em;
  color: var(--dim);
}
.cm-title {
  min-width: 0;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--bone);
}
.cm-hint {
  margin-top: 8px;
  font-size: 10.5px;
  color: var(--dimmer);
  letter-spacing: 0.04em;
}
@media (hover: none) {
  .cbtn { opacity: 0.85; }
}
@media (prefers-reduced-motion: reduce) {
  .cbtn { transition: none; }
  .color-menu { animation: none; }
}

/* ───── Empty / skeleton ───── */
.empty {
  margin: 4px 4px 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--dim);
}
.empty.err { color: var(--danger); }
.dimmer { color: var(--dimmer); }

.sk-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 10px 10px 30px;
}
.sk-bar {
  display: block;
  height: 9px;
  background: linear-gradient(90deg, var(--bg-lift) 0%, var(--line-bright) 50%, var(--bg-lift) 100%);
  background-size: 200% 100%;
  animation: shimmer 1.4s linear infinite;
}
.sk-bar.w70 { width: 70%; }
.sk-bar.w45 { width: 45%; opacity: 0.6; }
@keyframes shimmer {
  from { background-position: 200% 0; }
  to { background-position: -200% 0; }
}

/* ───── Touch: 至少 40px 高的點擊區 ───── */
@media (pointer: coarse) {
  .srow { min-height: 52px; }
  /* 觸控只能從把手拖：把手常駐、夠寬，並且不讓瀏覽器把這個手勢當捲動 */
  .grip {
    width: 30px;
    font-size: 15px;
    opacity: 0.55;
    pointer-events: auto;
    touch-action: none;
    -webkit-touch-callout: none;
  }
  .active-item > .srow { padding-left: 32px; padding-right: 44px; }
  /* 觸控：色塊按鈕常駐在列尾，40px 點擊區；列尾這塊不再是進入 session 的連結 */
  .cbtn {
    top: 50%;
    bottom: auto;
    right: 2px;
    width: 40px;
    height: 40px;
    transform: translateY(-50%);
    border-color: transparent;
    background: transparent;
    opacity: 0.85;
  }
  .cdot { width: 14px; height: 14px; }
  .all-link { padding: 10px 4px; margin: -10px 0; font-size: 12px; }
  .toggle { min-height: 40px; }
  .rm { width: 40px; height: 40px; opacity: 0.8; }
  .srow.has-rm { padding-right: 48px; }
  .rs { right: 46px; height: 40px; padding: 0 10px; }
  .srow.has-rm.has-rs { padding-right: 104px; }
  .intr-btn,
  .ask-btn { min-height: 40px; padding: 0 10px; }
}

/* ───── Popover（teleport 到 body，scoped 仍適用） ───── */
.sess-pop {
  position: fixed;
  z-index: 200;
  width: 340px;
  max-width: calc(100vw - 300px);
  padding: 10px 12px 9px;
  background: var(--bg-soft);
  border: 1px solid var(--line-bright);
  border-left: 2px solid var(--st-color);
  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.7), 0 0 0 1px rgba(0, 0, 0, 0.6);
  font-size: 13px;
  line-height: 1.55;
  color: var(--bone);
  pointer-events: none;
  animation: pop-in 120ms ease-out;
}
.pop-state {
  font-size: 10.5px;
  letter-spacing: 0.14em;
  color: var(--st-color);
  margin-bottom: 4px;
}
.pop-state .lamp { display: inline; font-size: 10px; margin-right: 2px; }
.pop-title {
  color: var(--cream);
  font-size: 14px;
  word-break: break-word;
}
.pop-prompt {
  margin-top: 8px;
  padding: 6px 8px;
  background: var(--bg);
  border: 1px dashed var(--line-bright);
  color: var(--bone);
  white-space: pre-wrap;
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 8;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.pop-prompt .k { color: var(--amber-dim); }
.pop-warn {
  margin-top: 8px;
  padding: 6px 8px;
  border: 1px dashed var(--amber-dim);
  color: var(--amber);
  font-size: 12px;
  line-height: 1.5;
}
.pop-hint {
  margin-top: 6px;
  font-size: 10.5px;
  color: var(--dimmer);
  letter-spacing: 0.04em;
}
.pop-path {
  margin-top: 8px;
  font-size: 12px;
  color: var(--dim);
  word-break: break-all;
}
.pop-acct {
  margin-top: 4px;
  font-size: 12px;
  color: var(--dim);
  overflow-wrap: anywhere;
}
.pop-acct.pinned { color: var(--amber-dim); }
.pop-meta {
  margin-top: 6px;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  font-size: 11px;
  color: var(--dimmer);
  letter-spacing: 0.04em;
  font-variant-numeric: tabular-nums;
}
.pop-meta .kbd {
  margin-left: auto;
  color: var(--dim);
  border: 1px solid var(--line-bright);
  padding: 0 5px;
}
@keyframes pop-in {
  from { opacity: 0; transform: translateX(-3px); }
  to { opacity: 1; transform: translateX(0); }
}
</style>
