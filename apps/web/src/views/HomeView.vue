<script setup>
// 首頁：有 session 在跑就直接進最近開的那個；沒有才顯示 LAUNCH 面板。
// LAUNCH 用哪個 Claude 帳號開（預設 / 固定 #N）跟 + NEW 選單、PROJECTS 頁共用同一份選擇（AccountPicker，記在這台裝置）。
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { api } from '../api.js';
import { useSessionsStore } from '../stores/sessions.js';
import { useAccountsStore } from '../stores/accounts.js';
import SetupGuide from '../components/SetupGuide.vue';
import AccountPicker from '../components/AccountPicker.vue';
import { interruptText, useResume, useSessionNav } from '../composables/sessionResume.js';
import {
  accountForProfile, effectiveAccount, newSessionAccountPref, profileCanPin,
} from '../lib/session-account-pref.js';

const store = useSessionsStore();
const accounts = useAccountsStore();
const router = useRouter();

// 目前選的帳號（記住的帳號已經不在清單裡 = 預設）；選了固定帳號但這個 project 不能固定：會用預設開
const chosenAccount = computed(() => effectiveAccount(newSessionAccountPref(), accounts.claude.payload));
function fallsBackToDefault(p) {
  return chosenAccount.value !== 'default' && !profileCanPin(p);
}

const decided = ref(false);
const redirecting = ref(false);
const setup = ref(null);
const spawningId = ref(null);
const error = ref(null);

const recentStopped = computed(() => store.stopped.slice(0, 3));

// 接續對話：成功就換到新的 session；舊的 claude 還在跑時在那一列下面確認
const nav = useSessionNav();
const { resumingId, ask: resumeAsk, error: resumeErr, resume, cancelAsk } = useResume();
const busy = computed(() => !!spawningId.value || !!resumingId.value);
const shownError = computed(() => error.value || resumeErr.value?.text || '');

function resumeRow(s, opts) {
  if (busy.value) return;
  error.value = null;
  return resume(s.id, opts);
}

function ts(iso) {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : 0;
}

async function loadSetup() {
  try {
    setup.value = await api.getSetup();
  } catch {
    setup.value = null;
  }
}

// 首頁只是入口：有 session 在跑就直接進最近開的那個；沒有才顯示啟動面板。
// 第一次抓失敗（手機剛醒、網路不穩）時 items 是空的，不能據此下結論，等下一次成功的 poll
watch([() => store.loaded, () => store.error], ([loaded, err]) => {
  if (!loaded || err || decided.value) return;
  decided.value = true;
  const target = [...store.active].sort((a, b) => ts(b.started_at) - ts(a.started_at))[0];
  if (target) {
    redirecting.value = true;
    router.replace(`/sessions/${target.id}`);
    return;
  }
  loadSetup();
}, { immediate: true });

onMounted(() => {
  if (!store.profiles.length) store.loadProfiles();
});

async function launch(p) {
  if (busy.value) return;
  spawningId.value = p.id;
  error.value = null;
  try {
    const s = await store.spawn(p.id, undefined, accountForProfile(p, newSessionAccountPref(), accounts.claude.payload));
    router.push(`/sessions/${s.id}`);
  } catch (e) {
    error.value = e.message;
  } finally {
    spawningId.value = null;
  }
}

// RESTART：成功換到新的 session（請求期間離開首頁就不拉走）。
// 已經被別處重開 / 接續過（409 replaced）：同 session 頁，換到接手的那個
async function restart(s) {
  if (busy.value) return;
  spawningId.value = s.id;
  error.value = null;
  cancelAsk();
  resumeErr.value = null;
  const origin = nav.currentPath();
  try {
    const fresh = await store.restart(s.id);
    if (fresh?.id) await nav.goReplaced(s.id, fresh.id, { origin });
  } catch (e) {
    const b = e?.body ?? {};
    if (e?.status === 409 && b.code === 'replaced' && typeof b.replaced_by === 'string' && b.replaced_by) {
      await store.refresh({ force: true });
      await nav.goReplaced(s.id, store.latestId(b.replaced_by), { origin });
    } else if (e?.status === 409 && b.code === 'busy') {
      error.value = 'RESTART 失敗：另一個接續 / 重開正在進行，稍後再試一次';
    } else {
      error.value = `RESTART 失敗：${e?.message || 'failed'}`;
    }
  } finally {
    spawningId.value = null;
  }
}

function fmtWhen(iso) {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
</script>

<template>
  <div class="home">
    <p v-if="!decided || redirecting" class="notice">
      // loading …<template v-if="store.error && !redirecting">（{{ store.error }}，稍後自動重試）</template>
    </p>

    <template v-else>
      <h2>FANCY/CODD</h2>
      <p class="section-meta">NO ACTIVE SESSION · 選一個 project 開始</p>
      <p v-if="shownError" class="error">{{ shownError }}</p>

      <section class="card launch">
        <h3>LAUNCH</h3>
        <!-- 可以固定的 Claude 帳號少於 2 個時不顯示（一律用預設開） -->
        <AccountPicker v-if="store.profiles.length" class="acct-row" />
        <p v-if="!store.profiles.length" class="notice">
          // 還沒有 project — <RouterLink to="/projects">到 PROJECTS 建立一個 →</RouterLink>
        </p>
        <div v-else class="profiles">
          <button
            v-for="p in store.profiles"
            :key="p.id"
            type="button"
            class="profile"
            :disabled="busy"
            @click="launch(p)"
          >
            <span class="p-name">
              <span class="p-arrow">{{ spawningId === p.id ? '…' : '▸' }}</span>{{ p.name }}
            </span>
            <span class="p-cwd">{{ p.cwd }}</span>
            <span class="p-cmd">$ {{ p.command }}</span>
            <span v-if="fallsBackToDefault(p)" class="p-acct">這個 project 不能固定帳號，會用預設開</span>
          </button>
        </div>
      </section>

      <section v-if="recentStopped.length" class="card recent">
        <h3>RECENTLY STOPPED</h3>
        <div v-for="s in recentStopped" :key="s.id" class="r-row">
          <RouterLink :to="`/sessions/${s.id}`" class="r-title">{{ s.title || s.profile_name }}</RouterLink>
          <span v-if="s.interrupted && !s.replaced_by" class="r-intr" :title="interruptText(s)">中斷</span>
          <span class="r-meta">{{ s.cwd_short || s.cwd }} · {{ fmtWhen(s.exited_at) }}</span>
          <button
            v-if="s.resumable"
            type="button"
            :disabled="busy"
            title="用 claude --resume 接回同一段對話"
            @click="resumeRow(s)"
          >{{ resumingId === s.id ? '↻ 接續中…' : '↻ 接續' }}</button>
          <!-- 已經被重開 / 接續過的不能再 RESTART（server 會擋）：點標題進去會看到接手的 session -->
          <button
            v-if="!s.replaced_by"
            type="button"
            :disabled="busy"
            :title="s.resumable ? '開一個新的 claude（新的對話）' : undefined"
            @click="restart(s)"
          >↻ RESTART</button>
          <!-- 舊的 claude 行程還在跑（409 old_process_alive）：畫面內確認 -->
          <div v-if="resumeAsk?.id === s.id" class="r-ask" role="group" aria-label="舊的 claude 行程還在跑">
            <span class="r-ask-q" role="alert">舊的 claude 行程<template v-if="resumeAsk.pid">（pid {{ resumeAsk.pid }}）</template>還在跑，要結束它再接續嗎？</span>
            <button type="button" class="danger" :disabled="busy" @click="resumeRow(s, { terminateOld: true })">結束並接續</button>
            <button type="button" :disabled="busy" @click="cancelAsk">取消</button>
          </div>
        </div>
      </section>

      <div v-if="setup && setup.complete === false" class="setup-wrap">
        <SetupGuide />
      </div>
    </template>
  </div>
</template>

<style scoped>
.home {
  max-width: 920px;
}

.launch { margin-top: 18px; }
.profiles {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 10px;
}
.profile {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 2px;
  min-width: 0;
  padding: 12px 14px;
  text-align: left;
  text-transform: none;
  letter-spacing: 0.01em;
  background: var(--bg);
  border-color: var(--line-bright);
}
.profile::before,
.profile::after { content: none; }
.profile:hover {
  background: var(--bg-lift);
  color: var(--cream);
}
.p-name {
  font-size: 16px;
  color: var(--cream);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.profile:hover .p-name { color: var(--amber); }
.p-arrow {
  display: inline-block;
  width: 18px;
  color: var(--amber-dim);
}
.p-cwd,
.p-cmd {
  padding-left: 18px;
  font-size: 12.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.p-cwd { color: var(--dim); }
.p-cmd { color: var(--dimmer); }
.p-acct {
  padding-left: 18px;
  font-family: var(--cjk);
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--amber-dim);
}
.acct-row { margin: 0 0 12px; }

.recent { margin-top: 22px; }
.setup-wrap { margin-top: 30px; }
.r-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 0;
  border-bottom: 1px dashed var(--line);
  flex-wrap: wrap;
}
.r-row:last-child { border-bottom: none; }
.r-title {
  color: var(--bone);
  border-bottom: none;
  font-size: 15px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}
.r-title:hover { color: var(--amber); }
.r-meta {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  color: var(--dimmer);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.r-row button { font-size: 12.5px; padding: 4px 10px; }
.r-intr {
  flex: none;
  padding: 0 4px;
  border: 1px solid var(--amber-dim);
  font-family: var(--cjk);
  font-size: 11px;
  line-height: 1.5;
  color: var(--amber-dim);
}
.r-ask {
  flex: 1 1 100%;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
  padding-left: 10px;
  border-left: 2px solid var(--amber-dim);
}
.r-ask-q {
  font-family: var(--cjk);
  font-size: 13px;
  line-height: 1.5;
  color: var(--amber);
}
</style>
