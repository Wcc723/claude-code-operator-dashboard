async function request(path, options = {}) {
  const res = await fetch(`/api${path}`, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
    ...options,
  });
  if (!res.ok) {
    // 登入過期 / 被撤銷：通知 App 登出（不在這裡 import store / router，避免循環依賴）
    if (res.status === 401 && !path.startsWith('/auth/')) {
      window.dispatchEvent(new CustomEvent('codd:unauthorized'));
    }
    const body = await res.json().catch(() => ({}));
    const err = new Error(body.error ?? `HTTP ${res.status}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  if (res.status === 204) return null;
  return res.json();
}

function partsList(parts) {
  return Array.isArray(parts) ? parts.join(',') : String(parts ?? '');
}

export const api = {
  // auth
  loginWithGoogle: (credential) => request('/auth/google', { method: 'POST', body: JSON.stringify({ credential }) }),
  logout: () => request('/auth/logout', { method: 'POST' }),
  me: () => request('/auth/me'),

  // skills
  listSkills: () => request('/skills'),
  getSkillSchema: () => request('/skills/_schema'),
  getSkill: (slug) => request(`/skills/${slug}`),
  saveSkill: (slug, body) => request(`/skills/${slug}`, { method: 'PUT', body: JSON.stringify(body) }),
  listSkillFiles: (slug) => request(`/skills/${slug}/files`),
  getSkillFile: (slug, path) => request(`/skills/${slug}/file?path=${encodeURIComponent(path)}`),

  // agents
  listAgents: () => request('/agents'),
  getAgentSchema: () => request('/agents/_schema'),
  getAgent: (slug) => request(`/agents/${slug}`),
  saveAgent: (slug, body) => request(`/agents/${slug}`, { method: 'PUT', body: JSON.stringify(body) }),

  // tasks
  listTasks: () => request('/tasks'),
  getTask: (slug) => request(`/tasks/${slug}`),
  saveTask: (slug, body) => request(`/tasks/${slug}`, { method: 'PUT', body: JSON.stringify(body) }),

  // memory
  listMemory: () => request('/memory'),
  getMemory: (date) => request(`/memory/${date}`),

  // status
  getStatus: () => request('/status'),

  // launch profiles（UI 上叫 Projects；profile 物件多一個 color 欄位）
  listProfiles: () => request('/launch-profiles'),
  getProfile: (id) => request(`/launch-profiles/${id}`),
  createProfile: (data) => request('/launch-profiles', { method: 'POST', body: JSON.stringify(data) }),
  updateProfile: (id, data) => request(`/launch-profiles/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteProfile: (id) => request(`/launch-profiles/${id}`, { method: 'DELETE' }),

  // terminal sessions
  listSessions: () => request('/terminal/sessions'),
  getSession: (id) => request(`/terminal/sessions/${id}`),
  getSessionLog: (id, tail = 200) => request(`/terminal/sessions/${id}/log?tail=${tail}`),
  // account：'default'（預設登入，跟著側欄切換的帳號）或帳號編號（固定 #N）；不帶 = 預設
  spawnSession: (profile_id, size, account) => request('/terminal/sessions', {
    method: 'POST',
    body: JSON.stringify({
      profile_id,
      ...(size ? { cols: size.cols, rows: size.rows } : {}),
      ...(account != null ? { account } : {}),
    }),
  }),
  resizeSession: (id, { cols, rows, client_id }) => request(`/terminal/sessions/${id}/resize`, {
    method: 'POST',
    body: JSON.stringify({ cols, rows, client_id }),
  }),
  reorderSessions: (ids) => request('/terminal/sessions/order', { method: 'PUT', body: JSON.stringify({ ids }) }),
  killSession: (id) => request(`/terminal/sessions/${id}/kill`, { method: 'POST' }),
  removeSession: (id) => request(`/terminal/sessions/${id}`, { method: 'DELETE' }),
  restartSession: (id) => request(`/terminal/sessions/${id}/restart`, { method: 'POST' }),
  // 接續對話（claude --resume 開一個新的 PTY 接回同一段對話）：成功回傳新的 session（id 跟舊的不同）。
  // 失敗時 err.status + err.body.code：409 replaced（body.replaced_by）、409 old_process_alive（body.pid，
  // 使用者同意後帶 terminateOld: true 再送一次）、409 busy / switching / session_in_use、422 not_resumable / no_transcript
  resumeSession: (id, { terminateOld = false } = {}) => request(`/terminal/sessions/${id}/resume`, {
    method: 'POST',
    body: JSON.stringify(terminateOld ? { terminate_old: true } : {}),
  }),
  // 一次接續所有「中斷且可接續」的 session → { restarted: [{ from, to, error, code }] }（to = null 是那個失敗）
  resumeInterrupted: () => request('/terminal/sessions/resume-interrupted', { method: 'POST' }),
  openSessionDesktop: (id) => request(`/terminal/sessions/${id}/open-desktop`, { method: 'POST' }),
  sendSessionInput: (id, base64) => request(`/terminal/sessions/${id}/input`, {
    method: 'POST',
    body: JSON.stringify({ data: base64 }),
  }),
  // 標記色：color = palette key（見 colors.js）或 null（清除）
  setSessionColor: (id, color) => request(`/terminal/sessions/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ color }),
  }),

  // system / device status（含 statusline 回報的目前帳號用量；沒有 cswap 時的退路）
  getSystem: () => request('/system'),

  // 帳號與用量：Claude（cswap）與 Codex（codex app-server + 本機帳號庫）
  getClaudeAccounts: ({ refresh = false } = {}) => request(`/accounts/claude${refresh ? '?refresh=1' : ''}`),
  // sessions：有固定帳號的 session 會受影響時怎麼處理（'restart' 重開並接續對話 | 'keep' 只切換）。
  // 不帶時 server 遇到受影響的 session 回 409 { code: 'pinned_sessions', from, to, affected }，什麼都不做。
  // confirm：使用者看過的 409 內容 { from, affected: [{ id, effect }] }；server 重算的不一樣就再回 409（changed: true）
  switchClaudeAccount: (number, sessions, confirm) => request('/accounts/claude/switch', {
    method: 'POST',
    body: JSON.stringify(sessions ? { number, sessions, ...(confirm ? { confirm } : {}) } : { number }),
  }),
  getCodexAccounts: ({ refresh = false } = {}) => request(`/accounts/codex${refresh ? '?refresh=1' : ''}`),
  saveCodexAccount: (label) => request('/accounts/codex/save-current', {
    method: 'POST',
    body: JSON.stringify({ label: label ?? null }),
  }),
  switchCodexAccount: (id) => request('/accounts/codex/switch', {
    method: 'POST',
    body: JSON.stringify({ id }),
  }),
  renameCodexAccount: (id, label) => request(`/accounts/codex/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ label }),
  }),
  removeCodexAccount: (id) => request(`/accounts/codex/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // setup / onboarding（user-level ~/.claude/settings.json hooks + statusLine）
  getSetup: () => request('/setup'),
  planSetup: (parts) => request(`/setup/plan?parts=${encodeURIComponent(partsList(parts))}`),
  applySetup: (parts) => request('/setup/apply', { method: 'POST', body: JSON.stringify({ parts }) }),
  uninstallSetup: (parts) => request('/setup/uninstall', { method: 'POST', body: JSON.stringify({ parts }) }),

  // identity
  listIdentity: () => request('/identity'),
  getIdentity: (name) => request(`/identity/${encodeURIComponent(name)}`),
  saveIdentity: (name, body) => request(`/identity/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify(body) }),

  // artifacts（CODD 自己托管的 HTML / 畫布；SPA 只拿 metadata 與 iframe src，不拿原始 HTML）
  listArtifacts: ({ session, limit } = {}) => {
    const q = new URLSearchParams();
    if (session) q.set('session', session);
    if (limit) q.set('limit', String(limit));
    const qs = q.toString();
    return request(`/artifacts${qs ? `?${qs}` : ''}`);
  },
  getArtifact: (id, { version } = {}) =>
    request(`/artifacts/${encodeURIComponent(id)}${version ? `?v=${encodeURIComponent(version)}` : ''}`),
  // 某一版的草稿與已讀狀態（unread_payload = Claude 還沒讀過的內容；切到新版本前重新問，頁面載入時的狀態已經過期）
  getArtifactDraft: (id, version) =>
    request(`/artifacts/${encodeURIComponent(id)}/draft${version ? `?v=${encodeURIComponent(version)}` : ''}`),
  // 草稿 PUT 的 body（ArtifactView 要先量大小決定能不能用 keepalive，所以獨立出來）。
  // base：上次 GET / PUT 拿到的 draft_updated_at（沒有草稿時是 null）；server 存的不一樣 → 409 draft_conflict。undefined = 不檢查
  artifactDraftBody: (version, payload, base) =>
    JSON.stringify(base === undefined ? { version, payload } : { version, payload, base_updated_at: base }),
  // keepalive：關分頁 / 切到背景時用，讓請求在頁面卸載後仍送得出去（瀏覽器限制 body ≤ 64 KiB，呼叫端自己量）
  // baseReadAt：算這份內容時看到的 draft_read_at；Claude 之後又讀過 → 409 draft_conflict（標已讀不會改 base 比對的時間）
  saveArtifactDraft: (id, version, payload, { keepalive = false, base, baseReadAt, body } = {}) =>
    request(`/artifacts/${encodeURIComponent(id)}/draft`, {
      method: 'PUT',
      body: body ?? (baseReadAt === undefined
        ? api.artifactDraftBody(version, payload, base)
        : JSON.stringify({ version, payload, base_updated_at: base, base_read_at: baseReadAt })),
      ...(keepalive ? { keepalive: true } : {}),
    }),
  submitArtifact: (id, { version, payload, notify = true, base }) => request(`/artifacts/${encodeURIComponent(id)}/submissions`, {
    method: 'POST',
    body: JSON.stringify(base === undefined ? { version, payload, notify } : { version, payload, notify, base_updated_at: base }),
  }),
  // 把 artifact 交給另一個還在跑、掛了 artifact 工具的 Claude session（之後由它改版、收提交通知）
  setArtifactOrigin: (id, terminalId) => request(`/artifacts/${encodeURIComponent(id)}/origin`, {
    method: 'PUT',
    body: JSON.stringify({ terminal_id: terminalId }),
  }),
  listArtifactSubmissions: (id) => request(`/artifacts/${encodeURIComponent(id)}/submissions`),
  renameArtifact: (id, title) => request(`/artifacts/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ title }),
  }),
  deleteArtifact: (id) => request(`/artifacts/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // kanban
  listColumns: () => request('/kanban/columns'),
  listCards: () => request('/kanban/cards'),
  createCard: (data) => request('/kanban/cards', { method: 'POST', body: JSON.stringify(data) }),
  updateCard: (id, data) => request(`/kanban/cards/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteCard: (id) => request(`/kanban/cards/${id}`, { method: 'DELETE' }),
};
