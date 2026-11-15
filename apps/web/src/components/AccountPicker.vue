<script setup>
// 開新 session 用哪個 Claude 帳號：一排 chip，「預設」+ 每個可以固定的帳號（cswap 的 OAuth 帳號）。
// 選擇存在這台裝置（lib/session-account-pref.js），+ NEW 選單與 PROJECTS 頁看到、改到的是同一份。
// Claude 帳號清單不能用、或可以固定的帳號少於 2 個：不顯示 chip（選擇視為預設）；
// 這時如果記住的是固定 #N，只留一行說明「會用預設開」，不悄悄略過。
// 只顯示 alias 或遮罩過的 email，完整 email 連 title 都不放。
// 鍵盤：radiogroup 慣例，Tab 進到選中的那一個，←/→ 移動並選取（同 ColorPicker）。
import { computed, nextTick, onMounted, onUnmounted, ref, useId } from 'vue';
import { useAccountsStore } from '../stores/accounts.js';
import {
  accountPrefNotice, accountShortName, effectiveAccount, isDefaultLogin, newSessionAccountPref, pinnableAccounts,
  setNewSessionAccount,
} from '../lib/session-account-pref.js';

const props = defineProps({
  label: { type: String, default: 'CLAUDE 帳號' },
});

const accounts = useAccountsStore();
const uid = useId();
const root = ref(null);

const payload = computed(() => accounts.claude.payload);
const list = computed(() => pinnableAccounts(payload.value));
const shown = computed(() => list.value.length >= 2);
const selected = computed(() => effectiveAccount(newSessionAccountPref(), payload.value));
// 記住的固定帳號現在用不了（清單讀不到、帳號不在了…）：說一聲會用預設開
const notice = computed(() => accountPrefNotice(newSessionAccountPref(), payload.value));

const options = computed(() => [
  { key: 'default', tag: '', name: '預設', current: false },
  ...list.value.map((a) => ({
    key: a.number,
    tag: `#${a.number}`,
    name: accountShortName(a),
    current: isDefaultLogin(a, payload.value),
  })),
]);
const selectedIndex = computed(() => {
  const i = options.value.findIndex((o) => o.key === selected.value);
  return i < 0 ? 0 : i;
});

const hint = computed(() => {
  const o = options.value[selectedIndex.value];
  if (!o || o.key === 'default') return '跟著側欄切換的帳號走';
  if (o.current) return `${o.tag} 現在是預設帳號：之後切到別的帳號時，CODD 會問你要不要把它重開成獨立登入`;
  return '獨立登入，切換帳號不影響；對話紀錄共用';
});

function optionLabel(o) {
  if (o.key === 'default') return '預設：跟著側欄切換的帳號走';
  return `固定 ${[o.tag, o.name].filter(Boolean).join(' ')}${o.current ? '（預設中）' : ''}`;
}

function pick(key) {
  if (key === selected.value) return;
  setNewSessionAccount(key);
}

function onKeydown(e) {
  const delta = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (!delta) return;
  e.preventDefault();
  const n = options.value.length;
  const i = (selectedIndex.value + delta + n) % n;
  pick(options.value[i].key);
  nextTick(() => root.value?.querySelectorAll('[role="radio"]')[i]?.focus());
}

// 帳號清單由側欄的用量面板輪詢；這裡也掛一份（reference count），單獨出現時一樣拿得到資料
onMounted(() => accounts.start());
onUnmounted(() => accounts.stop());
</script>

<template>
  <div v-if="shown" class="acct-pick">
    <div :id="`${uid}-label`" class="ak-label">{{ label }}</div>
    <div
      ref="root"
      class="ak-chips"
      role="radiogroup"
      :aria-labelledby="`${uid}-label`"
      :aria-describedby="`${uid}-hint`"
      @keydown="onKeydown"
    >
      <button
        v-for="(o, i) in options"
        :key="o.key"
        type="button"
        class="ak-chip"
        :class="{ on: i === selectedIndex, def: o.key === 'default' }"
        role="radio"
        :aria-checked="i === selectedIndex"
        :aria-label="optionLabel(o)"
        :tabindex="i === selectedIndex ? 0 : -1"
        @click="pick(o.key)"
      >
        <span v-if="o.tag" class="ak-num">{{ o.tag }}</span>
        <span v-if="o.name" class="ak-name">{{ o.name }}</span>
        <span v-if="o.current" class="ak-cur">預設中</span>
      </button>
    </div>
    <p :id="`${uid}-hint`" class="ak-hint">{{ hint }}</p>
    <p v-if="notice" class="ak-notice">{{ notice }}</p>
  </div>
  <p v-else-if="notice" class="acct-pick ak-notice solo" role="status">{{ notice }}</p>
</template>

<style scoped>
.acct-pick {
  min-width: 0;
  font-family: var(--mono);
  text-transform: none;
}
.ak-label {
  margin-bottom: 6px;
  font-size: 10.5px;
  letter-spacing: 0.2em;
  color: var(--dim);
}
.ak-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

/* chip：不要全域 button 的 [ ]、大寫與發光 */
.ak-chip {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  max-width: 100%;
  min-width: 0;
  min-height: 28px;
  padding: 3px 9px;
  border: 1px solid var(--line-bright);
  font-size: 12.5px;
  letter-spacing: 0.02em;
  text-transform: none;
  color: var(--bone);
  white-space: nowrap;
}
.ak-chip::before,
.ak-chip::after { content: none; }
.ak-chip:hover {
  border-color: var(--amber-dim);
  color: var(--cream);
  box-shadow: none;
}
.ak-chip.on {
  border-color: var(--amber);
  background: rgba(255, 184, 74, 0.12);
  color: var(--cream);
  box-shadow: inset 0 0 8px var(--amber-glow);
}
.ak-chip:focus-visible {
  outline: 1px solid var(--amber);
  outline-offset: 2px;
}
.ak-num {
  flex: none;
  color: var(--amber-dim);
  font-variant-numeric: tabular-nums;
}
.ak-chip.on .ak-num { color: var(--amber); }
.ak-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ak-chip.def .ak-name { color: inherit; }
.ak-cur {
  flex: none;
  padding: 0 4px;
  border: 1px solid var(--line-bright);
  font-family: var(--cjk);
  font-size: 10px;
  letter-spacing: 0.06em;
  color: var(--dimmer);
}
.ak-chip.on .ak-cur {
  border-color: var(--amber-dim);
  color: var(--amber-dim);
}

.ak-notice {
  margin: 4px 0 0;
  font-family: var(--cjk);
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--amber-dim);
  overflow-wrap: anywhere;
}
.ak-notice.solo { margin: 0; }

.ak-hint {
  margin: 6px 0 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--dimmer);
  overflow-wrap: anywhere;
}

/* 觸控：chip 至少 40px 高，間距大一點免得點錯 */
@media (pointer: coarse) {
  .ak-chips { gap: 8px; }
  .ak-chip {
    min-height: 40px;
    align-items: center;
    padding: 0 12px;
    font-size: 13.5px;
  }
}
</style>
