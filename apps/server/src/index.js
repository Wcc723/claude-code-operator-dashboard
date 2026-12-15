import { config as dotenvConfig } from 'dotenv';
import express from 'express';
import cookieParser from 'cookie-parser';
import { existsSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname_boot = dirname(fileURLToPath(import.meta.url));
dotenvConfig({ path: resolve(__dirname_boot, '../../../.env') });

import { openDb } from './db/index.js';
import { ChannelReader } from './services/channel-reader.js';
import { KanbanRepo } from './services/kanban-repo.js';
import { AuthGate } from './services/auth-gate.js';
import { LaunchProfileRepo } from './services/launch-profile-repo.js';
import { TerminalManager } from './services/terminal-manager.js';
import { SessionStore } from './services/session-store.js';
import { HolderPtyBackend } from './services/pty-backend.js';
import { SessionInsights } from './services/session-insights.js';
import { resolveStatusDir } from './services/status-paths.js';
import { SystemSampler } from './services/system-stats.js';
import { ClaudeAccounts } from './services/claude-accounts.js';
import { ClaudeSwitchCoordinator } from './services/claude-switch.js';
import { CodexAccounts } from './services/codex-accounts.js';
import { McpTokens } from './services/mcp-tokens.js';
import { ArtifactRepo } from './services/artifact-repo.js';
import { ArtifactNotifier } from './services/artifact-notifier.js';

import { authRouter } from './routes/auth.js';
import { skillsRouter } from './routes/skills.js';
import { agentsRouter } from './routes/agents.js';
import { tasksRouter } from './routes/tasks.js';
import { memoryRouter } from './routes/memory.js';
import { kanbanRouter } from './routes/kanban.js';
import { identityRouter } from './routes/identity.js';
import { statusRouter } from './routes/status.js';
import { launchProfilesRouter } from './routes/launch-profiles.js';
import { sessionsRouter } from './routes/sessions.js';
import { systemRouter } from './routes/system.js';
import { setupRouter } from './routes/setup.js';
import { accountsRouter } from './routes/accounts.js';
import { artifactsRouter } from './routes/artifacts.js';
import { mcpRouter } from './routes/mcp.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? '127.0.0.1';
const isProd = process.env.NODE_ENV === 'production';

const dbPath = process.env.KANBAN_DB_PATH ?? resolve(__dirname, '../data/kanban.db');
const db = openDb(dbPath);
// session log 與 artifact MCP 設定檔的目錄；CODD_DATA_DIR 給測試用（DB 位置仍看 KANBAN_DB_PATH）
const dataDir = process.env.CODD_DATA_DIR ? resolve(process.env.CODD_DATA_DIR) : resolve(__dirname, '../data');

// 對外網址（artifact 連結用）：CODD_PUBLIC_URL > https://TUNNEL_HOSTNAME > 本機
const publicUrl = (process.env.CODD_PUBLIC_URL
  || (process.env.TUNNEL_HOSTNAME ? `https://${process.env.TUNNEL_HOSTNAME}` : `http://localhost:${PORT}`)
).replace(/\/+$/, '');

// CODD 開的 Claude session 自動掛上 artifact MCP（CODD_ARTIFACTS_MCP=0 關掉，spawn 行為跟以前完全一樣）。
// 建不起來（例如 data 目錄不能寫）就只是沒有 artifact 工具，server 照常啟動
let mcpTokens = null;
if (process.env.CODD_ARTIFACTS_MCP !== '0') {
  try {
    // CODD_ARTIFACTS_AUTO_ALLOW=0：不帶 --settings，artifact 工具照 Claude Code 的權限設定問使用者
    mcpTokens = new McpTokens({ dataDir, port: PORT, host: HOST, autoAllow: process.env.CODD_ARTIFACTS_AUTO_ALLOW !== '0' });
    // 舊設定檔的清理（cleanupStale）等 session 還原完再做：holder 持有、活過重啟的 session 還要用它們的設定檔
    // 自動允許 mcp__codd-artifacts 的權限設定檔（固定內容、不含 token；spawn 時也會再確認一次）
    try { mcpTokens.ensureSettings(); } catch (e) {
      console.error('[codd-server] artifact MCP settings not written:', e?.code || e?.message);
    }
    // host token（<dataDir>/mcp-host-token，0600）：給不是 CODD 開的 Claude session 手動掛 MCP 用。
    // 啟動時就建好，文件才能直接叫人 `cat` 它；刪掉檔案 = 撤銷，下次啟動換新的
    mcpTokens.hostToken();
  } catch (e) {
    console.error('[codd-server] artifact MCP disabled:', e?.code || e?.message);
    mcpTokens = null;
  }
}

const reader = new ChannelReader(process.env.CHANNEL_PATH);
const repo = new KanbanRepo(db);
const profileRepo = new LaunchProfileRepo(db);
const statusDir = resolveStatusDir();
const insights = new SessionInsights({ statusDir });
// 帳號切換：Claude 走 cswap、Codex 走 codex app-server + 本機帳號庫（CSWAP_BIN / CODEX_BIN / CODEX_HOME / CODD_CODEX_VAULT）
const claudeAccounts = new ClaudeAccounts();
const codexAccounts = new CodexAccounts();
const artifactMaxBytes = Number(process.env.CODD_ARTIFACT_MAX_BYTES);
const artifactRepo = new ArtifactRepo(db, {
  maxContentBytes: Number.isFinite(artifactMaxBytes) && artifactMaxBytes > 0 ? artifactMaxBytes : undefined,
});

// session 寫進 SQLite：server 重啟後還原列表、中斷的可以接續（--resume）。
// 同一個 DB 有好幾個 server（dev、試跑、常駐）時，各自只管自己 data 目錄、自己開的 session
const retentionDays = Number(process.env.CODD_SESSION_RETENTION_DAYS) > 0 ? Number(process.env.CODD_SESSION_RETENTION_DAYS) : 14;
const sessionStore = new SessionStore(db, { dataDir });
// PTY holder：每個 session 一個獨立行程持有 PTY，server 崩潰 / 重啟時 claude 照常跑（CODD_PTY_HOLDER=0 改回 in-process）。
// 接回既有 holder 一律做（就算這次關掉了 holder，之前開的照樣接得回來）
let holderBackend = null;
try {
  holderBackend = new HolderPtyBackend({ dataDir });
} catch (e) {
  console.error('[codd-server] pty holder unavailable:', e?.code || e?.message);
}
const useHolder = process.env.CODD_PTY_HOLDER !== '0' && holderBackend !== null;

const terminal = new TerminalManager({
  profiles: profileRepo,
  logDir: join(dataDir, 'sessions'),
  mcp: mcpTokens,
  // 固定帳號的 session（cswap run）要查帳號清單；重開接續對話前確認 transcript 在不在
  claudeAccounts,
  hasTranscript: (cwd, claudeSessionId) => insights.hasTranscript(cwd, claudeSessionId),
  reportedSessionId: (terminalId) => insights.reportedSessionId(terminalId),
  sessionInUse: (terminalId, claudeSessionId) => insights.sessionInUse(terminalId, claudeSessionId),
  store: sessionStore,
  backend: useHolder ? holderBackend : null,
  adoptBackend: holderBackend,
  retentionDays,
  // 接續（同一段對話）之後，舊 session 建立的 artifact 交給新 session
  onResumed: (oldId, newId) => artifactRepo.reassignOrigin(oldId, newId),
});
// listen 之前先把上一個 server 留下的 session 還原好：holder 的接回來（同一個 id），其他的標成中斷。
// 先還原再 listen，前端重連時才不會拿到 404 而放棄
let restored = { adopted: 0, interrupted: 0 };
try {
  restored = await terminal.restore({ adoptMcp: (id) => mcpTokens?.adopt(id) ?? false });
} catch (e) {
  // 還原失敗不擋啟動：列表少了舊的 session，新的照常能開
  console.error('[codd-server] session restore failed:', e?.stack || e?.message || e);
}
// 另一個還活著的 server（共用 data 目錄）發出去的 MCP 設定檔不刪
try { mcpTokens?.cleanupStale({ keep: (id) => sessionStore.isForeignLive(id) }); } catch (e) {
  console.error('[codd-server] artifact MCP cleanup failed:', e?.code || e?.message);
}
sessionStore.startHeartbeat();
try { terminal.prune(); } catch (e) { console.error('[codd-server] session prune failed:', e?.message); }
const pruneTimer = setInterval(() => {
  try { terminal.prune(); } catch (e) { console.error('[codd-server] session prune failed:', e?.message); }
}, 24 * 3600 * 1000);
pruneTimer.unref();

// 切換預設帳號時顧到固定帳號的 session（受影響時先問、再重開或只切換）
const claudeSwitch = new ClaudeSwitchCoordinator({ claude: claudeAccounts, terminal });
// 通知只在 session 明確閒置（hook / registry 回報 idle）時打進終端機；CODD_ARTIFACT_NOTIFY_UNKNOWN=1 才在狀態不明時也送
const notifier = new ArtifactNotifier({
  terminal, insights, repo: artifactRepo,
  notifyOnUnknown: process.env.CODD_ARTIFACT_NOTIFY_UNKNOWN === '1',
});
// 上次沒送出的通知：listen 之後（自動接續的話等接續完）再對帳，見 app.listen 的 callback
const autoResume = process.env.CODD_AUTO_RESUME === '1';
// 別人的 session：另一個還活著的 server 在管，或屬於別的 data 目錄（只有那個目錄的 server 接得回來）。它們的通知不動
function foreignSession(id) {
  const row = sessionStore.get(id);
  return !!row && (row.data_dir !== sessionStore.dataDir || sessionStore.isForeignLive(id));
}
function reconcileNotifications({ expire }) {
  try { notifier.reconcilePending({ isForeign: foreignSession, expire }); } catch (e) {
    console.error('[codd-server] artifact notify reconcile failed:', e?.message);
  }
}
const sampler = new SystemSampler({ terminal });
const authGate = new AuthGate({
  clientId: process.env.GOOGLE_CLIENT_ID,
  allowedEmail: process.env.ALLOWED_EMAIL,
  sessionSecret: process.env.SESSION_SECRET,
  db,
  ttlDays: Number(process.env.SESSION_TTL_DAYS ?? 7),
  isProd,
});

const app = express();
app.disable('x-powered-by');
// /api/mcp 有自己的 body parser（上限比較大，artifact HTML 可能好幾 MB）
const jsonParser = express.json({ limit: '2mb' });
app.use((req, res, next) => {
  if (req.path === '/api/mcp' || req.path.startsWith('/api/mcp/')) return next();
  jsonParser(req, res, next);
});
app.use(cookieParser());

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      // cloudflareinsights：Cloudflare 對所有 zone 強制注入的 Web Analytics beacon；
      // 免費方案無法從 dashboard 完全停用，直接在 CSP 放行避免 console 噪音
      "script-src 'self' https://accounts.google.com https://static.cloudflareinsights.com",
      // 'self'：artifact 在同源的 sandbox iframe 裡顯示（/api/artifacts/:id/v/:n/frame/:frameId）
      "frame-src 'self' https://accounts.google.com",
      "connect-src 'self' https://accounts.google.com https://cloudflareinsights.com",
      "img-src 'self' data:",
      "style-src 'self' 'unsafe-inline' https://accounts.google.com https://fonts.googleapis.com",
      "font-src 'self' data: https://fonts.gstatic.com",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "object-src 'none'",
      "form-action 'self'",
    ].join('; ')
  );
  next();
});

app.get('/api/health', (req, res) => res.json({ ok: true }));
app.use('/api/auth', authRouter(authGate));

const protect = authGate.middleware();
app.use('/api/skills', protect, skillsRouter(reader));
app.use('/api/agents', protect, agentsRouter(reader));
app.use('/api/tasks', protect, tasksRouter(reader));
app.use('/api/memory', protect, memoryRouter(reader));
app.use('/api/kanban', protect, kanbanRouter(repo));
app.use('/api/identity', protect, identityRouter(reader));
app.use('/api/status', protect, statusRouter(terminal, insights));
app.use('/api/launch-profiles', protect, launchProfilesRouter(profileRepo));
app.use('/api/terminal/sessions', protect, sessionsRouter(terminal, insights));
app.use('/api/system', protect, systemRouter(sampler, insights));
app.use('/api/setup', protect, setupRouter({ statusDir, repoRoot: resolve(__dirname, '../../..') }));
app.use('/api/accounts', protect, accountsRouter({ claude: claudeAccounts, codex: codexAccounts, claudeSwitch }));
app.use('/api/artifacts', protect, artifactsRouter({ repo: artifactRepo, notifier, terminal, insights }));
// MCP 不經過 protect（Claude Code 沒有登入 cookie）：用 per-session bearer token，且只接受本機直連
if (mcpTokens) app.use('/api/mcp', mcpRouter({ tokens: mcpTokens, repo: artifactRepo, terminal, insights, publicUrl }));

if (isProd) {
  const distPath = resolve(__dirname, '../../web/dist');
  if (existsSync(distPath)) {
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'not found' });
      res.sendFile(join(distPath, 'index.html'));
    });
  }
}

app.use((err, req, res, next) => {
  const status = err.status ?? 500;
  if (isProd) {
    console.error('[error]', err.message);
  } else {
    console.error('[error]', err);
  }
  // 4xx 是 user-induced（CONFLICT / NOT_FOUND / validation），訊息對 user 有用
  // 5xx 在 prod 一律遮罩，避免洩漏絕對路徑 / SQL column 名 / internal 字串
  const body = (isProd && status >= 500)
    ? { error: 'internal error' }
    : { error: err.message ?? 'internal error' };
  res.status(status).json(body);
});

let listening = false;
const server = app.listen(PORT, HOST, () => {
  listening = true;
  console.log(`[codd-server] listening on http://${HOST}:${PORT}`);
  console.log(`[codd-server] channel: ${reader.root}`);
  console.log(`[codd-server] db: ${resolve(dbPath)}`);
  console.log(`[codd-server] status dir: ${statusDir}`);
  console.log(`[codd-server] artifacts: ${publicUrl}/artifacts（MCP ${mcpTokens ? 'on' : 'off'}）`);
  console.log(`[codd-server] sessions: PTY holder ${useHolder ? 'on' : 'off'}; restored ${restored.adopted} running, ${restored.interrupted} interrupted`);
  // 上次沒送出的通知：活著的 session（holder 接回的）重新排隊
  reconcileNotifications({ expire: !autoResume });
  // 自動接續（預設關）：一個接一個開真正的 claude（固定帳號的會跑 cswap run），所以要明確打開。
  // 包括上次正常關機時標成中斷的（這次啟動不一定有新的中斷）
  if (autoResume) {
    terminal.resumeInterrupted({ auto: true })
      .then(({ restarted, skipped = [] }) => {
        const ok = restarted.filter(r => r.to).length;
        if (restarted.length) console.log(`[codd-server] auto-resume: ${ok}/${restarted.length} resumed`);
        for (const r of restarted) if (!r.to) console.log(`[codd-server] auto-resume failed ${r.from}: ${r.code || ''} ${r.error || ''}`);
        // too_old：中斷超過 24 小時；crash_loop：接續出來的 session 跑不到 10 分鐘又中斷（留給人決定）
        for (const k of skipped) console.log(`[codd-server] auto-resume skipped ${k.id}: ${k.reason}`);
      })
      .catch((e) => console.error('[codd-server] auto-resume failed:', e?.message))
      // 接續出來的 session 也接得到它們的通知（resolveLive 沿 replaced_by 找到新的）；還是找不到的才改 no_session
      .finally(() => reconcileNotifications({ expire: true }));
  }
});
// listen 失敗（EADDRINUSE 之類）：記下原因後結束，交給 launchd 重試（沒接 'error' 會變成 uncaught exception）。
// 開始服務之後的 server 錯誤只記下來
server.on('error', (e) => {
  if (listening) {
    console.error(`[codd-server] http server error: ${e?.code || ''} ${e?.message || e}`);
    return;
  }
  console.error(`[codd-server] listen failed: ${e?.code || ''} ${e?.message || e}`);
  shutdown('listen-error', 1);
});

// 讓 keep-alive 連線立刻收到 FIN 而不是等到 idle，避免 port 卡 TIME_WAIT
server.keepAliveTimeout = 1000;
server.headersTimeout = 2000;

let shuttingDown = false;
// reason：'shutdown'（正常重啟）| 'crash'（uncaughtException）。in-process 的 session 會標成這個中斷原因
async function shutdown(signal, exitCode = 0, reason = 'shutdown') {
  if (shuttingDown) {
    // 收尾途中又出事：不再等
    if (exitCode) process.exit(exitCode);
    return;
  }
  shuttingDown = true;
  console.log(`\n[codd-server] ${signal} received, shutting down…`);

  // 0. Hard timeout 兜底：12s（足以涵蓋 PTY SIGTERM 5s + SIGKILL 2s + 緩衝）
  setTimeout(() => {
    console.error('[codd-server] forced exit (shutdown timeout)');
    process.exit(1);
  }, 12000).unref();

  sampler.stop();
  // 還在等 session 閒置的 artifact 通知不再送（DB 留 pending，下次啟動對帳：session 還活著就重新排隊）
  notifier.stop();
  // cswap / codex app-server 子行程：codex 探測用的暫存 CODEX_HOME 裡有 token，要等它清完（stop 自己最多等 4 s）
  claudeAccounts.stop();
  const accountsStopped = codexAccounts.stop().catch(() => {});

  // 1. HTTP server：停接新連線、強制斷現有 keep-alive；同時 await 真的關閉
  if (typeof server.closeAllConnections === 'function') {
    server.closeAllConnections();
  }
  const httpClosed = new Promise(r => server.close(() => r()));

  // 2. PTY：holder 持有的 session 只斷線（繼續跑，下一個 server 接回來）；
  //    in-process 的先在 DB 標「因關機中斷」，再 SIGTERM → 5s graceful → SIGKILL → 2s reap，await 全部死乾淨
  let killErr;
  try {
    await terminal.shutdown({ reason });
    console.log('[codd-server] in-process PTY children terminated; PTY holders detached');
  } catch (e) {
    killErr = e;
  }
  // 標成已停止：下一個 server 啟動時立刻接手這些 session
  sessionStore.stop();

  // 3. 等 HTTP 完全關掉再關 DB（PTY 在 onExit 會 logStream.end()，先讓它寫完）
  await httpClosed;
  await accountsStopped;
  try { db.close(); } catch {}

  if (killErr) console.error('[codd-server] shutdown error', killErr);
  console.log('[codd-server] closed cleanly');
  process.exit(exitCode);
}

process.on('SIGINT', () => { shutdown('SIGINT'); });
process.on('SIGTERM', () => { shutdown('SIGTERM'); });
process.on('SIGHUP', () => { shutdown('SIGHUP'); });
// 沒接住的 promise rejection：記下來，不結束（Node 預設會直接結束 process）
process.on('unhandledRejection', (e) => {
  console.error('[codd-server] unhandledRejection:', e?.stack || e?.message || e);
});
// 沒接住的例外：process 的狀態已經不可信，記下來後走正常的關機流程（holder 的 session 留著，
// in-process 的標成中斷），結束碼 1 交給 launchd 重啟
process.on('uncaughtException', (e) => {
  console.error('[codd-server] uncaughtException:', e?.stack || e?.message || e);
  shutdown('uncaughtException', 1, 'crash');
});

export { db, reader, repo, authGate };
