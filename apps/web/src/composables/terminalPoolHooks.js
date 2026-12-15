// terminalPool 帶著 xterm，只有 session 頁會載入。store、側欄要它做事時經過這裡：
// pool 載入時自己登記；還沒載入 = 這個分頁沒有任何終端機，什麼都不用做（也不會為了這個把 xterm 拉進來）
let hooks = null;

export function registerTerminalPool(h) {
  hooks = h;
}

// 讓出終端機 pool 的位置（session 已經被重開 / 接續，舊的 xterm 不會再用到）
export function releaseTerminals(ids) {
  if (!hooks) return;
  for (const id of ids) hooks.release(id);
}

// server 重新連上了：退避中或已經放棄的 stream 立刻重接，不用等最長 30 秒的重試
export function reconnectTerminals() {
  hooks?.reconnectAll();
}
