// web/session-panel.mjs — dsh web 「会话管理」面板的后端路由（REQ-P1b + P2 升级）
//
// 在 DSH web 侧挂出 /api-session/* 的 HTTP 路由，供前端 client.js 通过
// fetch() 调用。两条数据源并存：
//
//   * dsh 原生会话（左侧列表来源）：通过 ctx.get('sessionPersistence') 读 sp.list()
//     / sp.readFrom(id, 0) / sp.inspect(id)——左侧侧栏可见、可 dsh 接续、可共享工具
//     + preset + 自动压缩。导入走 ctx.get('agents').create(...) 优先，回退 sp.create
//     + sp.append（旧路径，工具不可见、不会自动压缩）；最终 warmProjection 让侧栏
//     不打开即显示标题/模型。
//   * dsh-acp 私有归档（~/.dsh-acp）：保留旧 API（list / export / archive / move /
//     obsidian-list / obsidian-import）。前端「DSH 原生会话」视图同时调用 dsh 原生
//     数据源，原有「会话」视图保留 ~/.dsh-acp 列表以维持管理能力（导出/归档/移动）。
//
// webServer 是可选 host 服务且晚挂载——apply 时 ctx.get('webServer') 仍为空，
// 必须经 ctx.inject(['webServer'], ...) 在服务可用时再注册路由；headless /
// 无 Web 的 profile（CI 冒烟、CLI-only 场景）回调永不执行，ACP adapter 与
// manage CLI 路径不受影响，插件不因缺服务抛错激活失败。
//
// 契约（与 dsh-chat-import 的 /api-import/* 一致）：
//   POST /api-session/list            body:{filter?:'active'|'archived'|'all', cwd?:string}
//                                   -> { ok:true, sessions:[{sessionId,title,cwd,archived,summary,updatedAt}] }
//   POST /api-session/export          body:{sessionId, format?:'acp'|'claude'|'markdown'}
//                                   -> { ok:true, text, sessionId, format }
//   POST /api-session/archive         body:{sessionId, archived:boolean}
//                                   -> { ok:true, session }
//   POST /api-session/delete          body:{sessionId, mode:'trash'|'restore'|'permDel'}
//                                   -> { ok:true, session } | { ok:true, deleted:true, sessionId }
//                                      仅 dsh-acp 私有归档范围；trash/restore 无损，permDel 真删
//   POST /api-session/move            body:{sessionId, cwd}
//                                   -> { ok:true, session }
//
//   GET  /api-session/events          （SSE，W2-a 跨界面会话同步）
//                                   -> text/event-stream：
//                                      event: ready     data:{ok:true,mode:"sse"}
//                                      event: session   data:{kind,sessionId,type,seq,...}
//                                      event: fallback  data:{mode:"polling",reason}（订阅不可用）
//                                      订阅源 = ctx.on('session/event', (session,event)=>)；
//                                      不可用（无 ctx.on / 抛错 / 未返回注销器）时发 fallback 帧
//                                      并结束，前端 EventSource 收到后切轮询（lib/client.js）。
//
//   POST /api-session/dsh-list        body:{}
//                                   -> { ok:true, sessions:[{sessionId,title,cwd,updatedAt,...}] }
//                                      调 sp.list()，与 dsh 主进程侧栏同源。
//   POST /api-session/dsh-read        body:{sessionId, fromSeq?:number}
//                                   -> { ok:true, sessionId, meta, events }
//                                      调 sp.readFrom(id, fromSeq||0)，供面板预览 /
//                                      dsh 接续展示。
//   POST /api-session/obsidian-list   body:{}
//                                   -> { ok:true, sessions:[...] }
//   POST /api-session/obsidian-import body:{path}
//                                   -> { ok:true, sessionId, title, imported, userTurns, cwd, native, via }
//                                      写入 dsh 原生会话（agents.create 优先，回退 sp.create+append）
//                                   / { ok:false, error }
//
// 设计要点：
//  * ctx 通过闭包持有（handler 内 ctx.get('sessionPersistence') / ctx.get('agents') /
//    ctx.get('workspaceRegistry') / ctx.get('sessionProjectionCache') 延迟取，host
//    服务晚挂载时也能稳健工作——即便 service 在路由注册后才发布，handler 触发时已就绪）。
//  * DSH 原生路由（dsh-list/dsh-read/obsidian-import）回退到原 ~/.dsh-acp 路径：
//    ctx.get('sessionPersistence') 返回 undefined → 返回 {ok:false, error:'...'}，
//    前端按用户场景降级（旧面板仍可用）。
//  * 不向 webServer 注册新服务，只复用现有 P1a 逻辑与 dsh 原生 host 服务——保持前端
//    可以独立升级而不影响 manage CLI / ACP 路径。
//  * 只依赖 @deepseek-ai/dsh-client-locale 不在本后端：locale 是前端服务。

import {
  listManagedSessions,
  exportSession,
  archiveSession,
  trashSession,
  manageMoveSession,
} from "../session-manage.mjs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { deleteSession, dshHome } from "../archive-store.mjs";
import {
  discoverObsidianSessions,
  importObsidianSession,
  importObsidianSessionAsDsh,
  markObsidianImported,
} from "./obsidian-import.mjs";

/** 读请求 body 的 JSON（空 body 按 {}；畸形 JSON 由路由 catch 兜底）。 */
async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(String(chunk));
  return JSON.parse(chunks.join("") || "{}");
}

/** 统一错误响应：始终 200 + {ok:false, error}（与 /api-import/* 一致，便于前端 readJson 兜底）。 */
function sendError(res, statusCode, message) {
  res.writeHead(statusCode, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: false, error: String(message) }));
}

/** dsh 原生 list 响应字段归一。
 *  0.1.5 `sp.list()` 返回 `{header, revision, eventCount, sizeBytes}`（SessionPersistenceSnapshot）
 *  —— 先取 .header；0.1.2 直接返回 header 数组（{id,title,cwd,...}）。两者都归一成同一形状。 */
function summarizeDshHeader(h) {
  if (!h || typeof h !== "object") return null;
  const src = h && typeof h === "object" && h.header && typeof h.header === "object"
    ? h.header
    : h;
  const sessionId = src.id || src.sessionId;
  if (!sessionId) return null;
  return {
    sessionId,
    id: sessionId,
    title: typeof src.title === "string" ? src.title : "",
    cwd: typeof src.cwd === "string" ? src.cwd : "",
    archived: src.archived === true,
    updatedAt: typeof src.updatedAt === "number" ? src.updatedAt
      : (typeof src.updated === "number" ? src.updated : Date.now()),
    source: typeof src.source === "string" ? src.source : "",
    // 透传会话总结概要（dsh 原生压缩/摘要若提供，则直接用于前端「会话」列表展示）
    ...(typeof src.summary === "string" && src.summary ? { summary: src.summary } : {}),
    // 透传任意额外字段（model / agentPreset / 等）便于面板展示
    ...(src.model ? { model: src.model } : {}),
    ...(src.agentPreset ? { agentPreset: src.agentPreset } : {}),
    ...(src.parentSessionId ? { parentSessionId: src.parentSessionId } : {}),
    // 0.1.5 snapshot 附带：事件数 / 字节数 / 修订 token（面板可显示大小）
    ...(typeof h?.eventCount === "number" ? { eventCount: h.eventCount } : {}),
    ...(typeof h?.sizeBytes === "number" ? { sizeBytes: h.sizeBytes } : {}),
  };
}

// ── /api-session/dsh-list 性能护栏（2026-12-01 真机）──────────────────────
// 原实现对**每个** dsh 会话都 sp.open()+read() 折叠完整事件日志来取 turns/summary/title。
// 会话日志是 zstd 压缩（session.v4.jsonl.zstd），逐个解压极贵：真机 1103 个会话 /
// 153MB 时该路由 >10 分钟不返回 → 侧栏面板永远停在「加载中…」。
// 现在分两路取数：
//   * 标题 → 读 dsh 自己的投影缓存（`<DSH_HOME>/storages/session_projcache/sessions`，
//     单文件小 JSON），不再解压事件日志；路径随 `DSH_HOME` 走（D8），读取改异步并发
//     预取（D13），单次请求不再同步阻塞事件循环数百毫秒；
//   * turns/summary（需完整事件日志）→ 加**时间预算 + 条数上限**双闸，超限即返回
//     header-only 记录（这两个字段本就只是可选展示，缺失不影响列表 / 打开 / 复制 ID）。
const DSH_LIST_DETAIL_BUDGET_MS = Number(process.env.DSH_ACP_DLIST_DETAIL_BUDGET_MS) || 3000;
const DSH_LIST_DETAIL_MAX = Number(process.env.DSH_ACP_DLIST_DETAIL_MAX) || 150;
const DSH_PROJ_TITLE_TTL_MS = 30_000;
/** 投影缓存预取的并发上限（D13）：一次性并发 32 个 readFile，避免 840+ 文件逐个串行拖长耗时，也避免无上限打开文件。 */
const DSH_PROJ_PREFETCH_CONCURRENCY = 32;
const _UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const _projTitleMemo = new Map();

/** 诊断日志开关：`DSH_ACP_VERBOSE=1` 时把「投影缓存降级」打到 stderr（绝不写 stdout——
 *  ACP 通道独占 stdout）。不设时保持完全静默，行为与旧版一致。 */
function panelVerboseEnabled() {
  return process.env.DSH_ACP_VERBOSE === "1";
}
function panelLog(...args) {
  if (!panelVerboseEnabled()) return;
  try { console.error("[dsh-acp panel]", ...args); } catch { /* 日志失败不影响面板 */ }
}

/** 投影缓存目录。**必须随 `DSH_HOME` 走**（多 profile / 隔离测试的常见做法）：
 *  路径口径复用 archive-store 的 `dshHome()`，不在本文件重写一份。
 *  写成函数而不是模块级常量：测试/宿主在 import 之后才设 `DSH_HOME` 也能生效。 */
export function projectedSessionMetaDir() {
  return join(dshHome(), "storages", "session_projcache", "sessions");
}

/** 从会话 ID 中抽 uuid（投影缓存文件名是 `session-<uuid>.json`）；非 uuid 返回 ""。 */
function projectedUuid(sessionId) {
  const m = _UUID_RE.exec(String(sessionId || ""));
  return m ? m[0].toLowerCase() : "";
}

/** 「缓存目录不存在」这个降级**每个目录每个 TTL 窗口只打一行**：否则每次刷新都刷屏。 */
const _dirMissingLoggedAt = new Map();
function logMissingCacheDirOnce(dir) {
  if (!panelVerboseEnabled()) return;
  const now = Date.now();
  const last = _dirMissingLoggedAt.get(dir) || 0;
  if (now - last < DSH_PROJ_TITLE_TTL_MS) return;
  _dirMissingLoggedAt.set(dir, now);
  panelLog(`投影缓存目录不存在（DSH_HOME 下无 session_projcache）：${dir} —— ` +
    `本次列表的标题/最近提问时间将降级为空；若用了自定义 DSH_HOME，请确认 dsh 也跑在同一 DSH_HOME 下`);
}

/** 读单个投影缓存文件（D13：异步，不阻塞事件循环）。任何失败都返回空元数据，不抛。
 *  「文件不存在」= 该会话还没有投影缓存（新会话常见，属正常，不报）；
 *  「文件在但字段缺失 / 坏 JSON / 读失败」= 解析降级，交给调用方在 VERBOSE 下报——
 *  否则这类降级永远静默。返回 `issue` 供预取周期汇总，避免 843 个文件刷 191 行。 */
async function readProjectedMetaFile(dir, uuid) {
  const meta = { title: "", lastPromptAt: 0 };
  const file = join(dir, `session-${uuid}.json`);
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return { meta, issue: null, file };
    return { meta, issue: `读取失败：${file}（${(err && err.message) || err}）`, file };
  }
  let rec;
  try {
    rec = JSON.parse(raw)?.record || {};
  } catch (err) {
    return { meta, issue: `JSON 损坏：${file}（${(err && err.message) || err}）`, file };
  }
  const rows = rec.rows || {};
  const title = rows.title?.val;
  const lpa = rows.sessionListMetadata?.val?.lastPromptAt;
  const created = rec.identity?.createdAt;
  if (typeof title === "string" && title) meta.title = title;
  if (typeof lpa === "number" && lpa > 0) meta.lastPromptAt = lpa;
  else if (typeof created === "number" && created > 0) meta.lastPromptAt = created;
  const issue = (!meta.title && !meta.lastPromptAt)
    ? `字段缺失：${file}（title / lastPromptAt / identity.createdAt 都取不到）`
    : null;
  return { meta, issue, file };
}

/** 并发预取一批会话的投影缓存元数据（并发上限 32），结果写入 30s TTL 记忆表。
 *  D13 的修法：原实现是在 `for (const h of headers)` 里逐条 `readFileSync`——本机 843 个
 *  文件 / 30 MB 时一次冷读阻塞事件循环约 300ms，30s TTL 到点后周期性重演。
 *  现在改成「先并发异步预取，再在循环里同步查表」：调用方的同步使用方式不变。 */
export async function prefetchProjectedSessionMeta(sessionIds) {
  const dir = projectedSessionMetaDir();
  const now = Date.now();
  const targets = [];
  const seen = new Set();
  for (const id of Array.isArray(sessionIds) ? sessionIds : []) {
    const uuid = projectedUuid(id);
    if (!uuid || seen.has(uuid)) continue;
    seen.add(uuid);
    const hit = _projTitleMemo.get(uuid);
    // 记忆命中要求**同一目录**：DSH_HOME 变了不能拿旧 DSH_HOME 的缓存顶替。
    if (hit && hit.dir === dir && (now - hit.t) < DSH_PROJ_TITLE_TTL_MS) continue;
    targets.push(uuid);
  }
  if (!targets.length) return;
  // 目录本身是否存在，与「文件在但字段缺失」是两类降级，分开报。
  try {
    const st = await stat(dir);
    if (!st.isDirectory()) logMissingCacheDirOnce(dir);
  } catch {
    logMissingCacheDirOnce(dir);
  }
  let next = 0;
  const issues = [];
  const worker = async () => {
    while (next < targets.length) {
      const uuid = targets[next++];
      const { meta, issue } = await readProjectedMetaFile(dir, uuid);
      if (issue) issues.push(issue);
      _projTitleMemo.set(uuid, { v: meta, t: Date.now(), dir });
    }
  };
  const workers = Math.min(DSH_PROJ_PREFETCH_CONCURRENCY, targets.length);
  await Promise.all(Array.from({ length: workers }, worker));
  // 「有该会话但字段缺失 / 坏 JSON」类降级：逐条报前 5 条 + 一行汇总（真机 843 个文件里
  // 191 个没有标题，逐条报会刷屏；但一行都不报会让降级永远静默）。
  if (issues.length) {
    for (const line of issues.slice(0, 5)) panelLog(`投影缓存降级：${line} —— 该会话的标题/排序将降级`);
    if (issues.length > 5) panelLog(`投影缓存降级：另有 ${issues.length - 5} 个会话同类降级（本次共 ${issues.length} 个）`);
  }
}

/** 同步查表：返回预取好的元数据（未预取 / 已过期 → 空元数据）。
 *  调用方在 `for` 循环里逐条用，保持原同步语义；预取由 {@link prefetchProjectedSessionMeta} 负责。 */
export function readProjectedSessionMeta(sessionId) {
  const uuid = projectedUuid(sessionId);
  if (!uuid) return { title: "", lastPromptAt: 0 };
  const hit = _projTitleMemo.get(uuid);
  if (!hit) return { title: "", lastPromptAt: 0 };
  if (hit.dir !== projectedSessionMetaDir()) return { title: "", lastPromptAt: 0 };
  if ((Date.now() - hit.t) >= DSH_PROJ_TITLE_TTL_MS) return { title: "", lastPromptAt: 0 };
  return hit.v;
}

/** 读 dsh 原生会话的「对话轮数 + 概要」，用于「会话」合并列表展示（有则显、无则占位）。
 *  轮数 = 事件中 turn/start 数量；概要 = header.summary（压缩摘要）或首条 user 消息前 40 字。
 *  读取失败返回空字段，不阻塞列表。 */
async function summarizeDshSessionDetail(sp, sessionId) {
  const detail = { turns: 0, summary: "", title: "" };
  try {
    if (typeof sp.open !== "function") return detail;
    const handle = await sp.open(sessionId, "read");
    try {
      const r = await handle.read(0);
      const events = (r && Array.isArray(r.events)) ? r.events : [];
      // 标题：sp.list() 的 header 没有 title 字段（header schema 仅含
      // version/id/createdAt/cwd/parentSession/isSeeded/origin/delegationDepth/agentPreset），
      // 标题通过 session/title 事件折叠得到。dsh 自身的 left sidebar 走
      // sessionProjectionCache.cachedSnapshot(含 values.title)；我们的 /dsh-list 是直接
      // 落盘快照，没拿投影——所以手工 fold 一份，从尾部向前取最后一个 session/title。
      let lastTitleEvent = null;
      for (const e of events) {
        if (!e || typeof e !== "object") continue;
        if (e.type === "turn/start") detail.turns++;
        if (!detail.summary && e.type === "user/message") {
          const c = e.data && Array.isArray(e.data.content) ? e.data.content : [];
          detail.summary = c
            .map((b) => (b && b.text) || "").join(" ").replace(/\s+/g, " ").trim().slice(0, 40);
        }
        if (e.type === "session/title" && e.data && typeof e.data.title === "string") {
          lastTitleEvent = e; // 不立即覆盖：保留最后一个（findLast 等价）
        }
      }
      if (lastTitleEvent) detail.title = lastTitleEvent.data.title;
      const hdr = handle.header || {};
      if (!detail.summary && typeof hdr.summary === "string" && hdr.summary) {
        detail.summary = hdr.summary.slice(0, 80);
      }
    } finally {
      if (typeof handle?.close === "function") await handle.close();
    }
  } catch { /* 读取失败：保留空字段 */ }
  return detail;
}

// ─── W2-a：跨界面会话同步的事件广播（SSE）────────────────────────────────
//
// 决策点「跨界面刷新 B」＝ 订阅 `ctx.on('session/event')` + HTTP 路由分发。
//
// 上游实测口径（dsh 0.2.2-rc.3）：
//   * `session/event` 的载荷是 `(session, event)`，`session` 为 `@deepseek-ai/dsh-session`
//     的 Session 实例（`session.id` / `session.header` 可用），`event` 是已提交的事件
//     （`{type,seq,data,...}`）。它由 SessionStore 在**每次 commit 后逐事件**同步分发
//     （dsh-session/lib/index.js `commit()` → invokeContainedSessionObservers）。
//   * 因此这里只做**转发**：不解释业务语义、不裁剪字段（unknown 字段原样透传），
//     前端拿到的帧形状变了也只是多一个未知字段，不会断。
//   * `ctx.on()` 返回注销器；拿不到注销器视为「订阅不可用」，发 fallback 帧后断开，
//     让前端切轮询。这样「订阅不可用」不会静默变成「永远收不到更新」。
//
// 广播池（listeners）挂在模块级：`registerSessionPanelRoutes` 在 host 上可能被调用
// 两次（H2f 合并门 + webServer 兜底门），而**订阅只能建一次**（重复订阅会让每个事件
// 被推两遍）。池子是进程内的，天然跨路由实例共享。

/** 活跃 SSE 连接集合（每个元素 = 一个连接的最小写接口）。 */
const eventStreams = new Set();

/** 进程内唯一的 `session/event` 订阅（幂等；重复调用返回同一份）。 */
let sessionEventSubscription = null;

/** 最近一次广播的载荷摘要，供路由自检 / 测试断言（不进 HTTP 响应）。 */
let lastBroadcast = null;

/** 一条连接一次广播最多等多久；超时丢弃该帧，绝不阻塞上游 commit。 */
const BROADCAST_WRITE_TIMEOUT_MS = 2000;
/** SSE 心跳间隔：防止中间层（代理 / 浏览器）把空闲连接判死。 */
const SSE_HEARTBEAT_MS = 25000;
/** 单条连接待发队列上限；超了说明该客户端已死或极慢，直接断开释放资源。 */
const SSE_MAX_BUFFERED_FRAMES = 512;

/** 把 `(session, event)` 归一成一个可 JSON 化的转发帧（宽容解析）。 */
export function normalizeSessionEventFrame(session, event) {
  const sessionId = (session && (session.id || session.sessionId))
    || (session && session.header && session.header.id)
    || (event && event.sessionId)
    || "";
  const type = event && typeof event.type === "string" ? event.type : "";
  const seq = event && Number.isFinite(event.seq) ? event.seq : undefined;
  // kind：让前端不必自己解析事件名——新建 / 删除 / 其他。删除类事件在上游没有
  // 单独的事件类型（`session/disposed` 是 ctx 级事件，不走 session/event），
  // 故这里只做「能确定的」归类，其余一律 unknown（前端表现为「有变化，刷新」）。
  const kind = /^session\/(created|start)$/.test(type) ? "created"
    : /^session\/(deleted|removed)$/.test(type) ? "deleted"
    : "event";
  return {
    kind,
    sessionId,
    type,
    seq,
    // 事件本体原样透传（unknown 字段保留），前端按需读取；不做二次深拷贝以外的裁剪。
    event: event ?? null,
    // 会话头（若有）：标题 / cwd 变化时前端可直接更新行而不必再拉全表。
    header: (session && session.header) ? {
      id: session.header.id,
      cwd: session.header.cwd,
      agentPreset: session.header.agentPreset,
      parentSession: session.header.parentSession,
    } : undefined,
    at: Date.now(),
  };
}

/** 向所有活跃连接广播一帧。写失败/超时只影响该连接，异常一律吞掉。 */
function broadcastSessionEvent(frame) {
  lastBroadcast = frame;
  if (!eventStreams.size) return;
  for (const stream of [...eventStreams]) {
    try {
      stream.send("session", frame);
    } catch { /* 单连接失败不影响其它连接 */ }
  }
}

/**
 * 建立一次 `session/event` 订阅（进程内幂等）。
 * @returns {{ ok:true, off:Function } | { ok:false, reason:string }}
 */
export function subscribeSessionEvents(ctx) {
  if (!ctx || typeof ctx.on !== "function") {
    return { ok: false, reason: "ctx.on 不可用（宿主未提供事件总线）" };
  }
  if (sessionEventSubscription && sessionEventSubscription.ok) return sessionEventSubscription;
  let off = null;
  try {
    off = ctx.on("session/event", (session, event) => {
      let frame;
      try {
        frame = normalizeSessionEventFrame(session, event);
      } catch (e) {
        // 归一化失败也发一帧「有变化」，前端据此刷新——绝不静默丢事件。
        frame = { kind: "event", sessionId: "", type: "", event: null, error: String((e && e.message) || e), at: Date.now() };
      }
      broadcastSessionEvent(frame);
    });
  } catch (e) {
    return { ok: false, reason: `ctx.on('session/event') 抛错：${(e && e.message) || e}` };
  }
  if (typeof off !== "function") {
    return { ok: false, reason: "ctx.on('session/event') 未返回注销器" };
  }
  sessionEventSubscription = { ok: true, off };
  return sessionEventSubscription;
}

/** 当前订阅状态（测试 / 自检用）。 */
export function sessionEventSubscriptionStatus() {
  return sessionEventSubscription && sessionEventSubscription.ok
    ? { ok: true, streams: eventStreams.size, lastBroadcast }
    : { ok: false, reason: sessionEventSubscription?.reason ?? "尚未订阅", streams: eventStreams.size };
}

/** SSE 帧编码（id 省略：本通道不做断线重放，前端以「收到即刷新」为准）。 */
function sseFrame(eventName, payload) {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/**
 * 写一帧并等待 socket 缓冲回落。返回 false 表示该连接已不可用（应清理）。
 *
 * 用 `drain` 事件而不是裸 `write` 的返回值：`write()===false` 只表示「超过
 * highWaterMark」，不代表失败；但一直等不到 drain 就是死连接，故加超时。
 */
function writeWithTimeout(res, text) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), BROADCAST_WRITE_TIMEOUT_MS);
    if (typeof timer.unref === "function") timer.unref();
    try {
      const flushed = res.write(text);
      if (flushed === false && typeof res.once === "function") {
        res.once("drain", () => done(true));
        res.once("close", () => done(false));
        res.once("error", () => done(false));
      } else {
        done(true);
      }
    } catch {
      done(false);
    }
  });
}

/** 注册 P1b 面板路由到 dsh webServer。ctx 是 apply 的外层 ctx（handler 闭包用它访问
 * host 服务；webServer 经 ctx.inject 延迟挂载，handler 触发时 host 服务应已就绪）。 */
export function registerSessionPanelRoutes(ctx, ws) {
  // ─── 旧路径：dsh-acp 私有归档 ~/.dsh-acp（list / export / archive / move）───

  // 列出会话（支持 filter active/archived/all，cwd 可选）。
  ws.register({
    kind: "exact",
    path: "/api-session/list",
    handler: async (req, res) => {
      try {
        const body = await readBody(req);
        const filter = ["active", "archived", "trashed", "all"].includes(body.filter) ? body.filter : "active";
        const cwd = typeof body.cwd === "string" && body.cwd ? body.cwd : undefined;
        const sessions = listManagedSessions(filter, cwd);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, sessions, filter }));
      } catch (err) {
        sendError(res, 500, (err && err.message) || err);
      }
    },
  });

  // 导出单个会话（text 字段，前端按 format 决定如何展示/下载）。
  ws.register({
    kind: "exact",
    path: "/api-session/export",
    handler: async (req, res) => {
      try {
        const body = await readBody(req);
        const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
        if (!sessionId) {
          sendError(res, 400, "sessionId 必填");
          return;
        }
        const format = ["acp", "claude", "markdown"].includes(body.format) ? body.format : "acp";
        const text = exportSession(sessionId, { format });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, sessionId, format, text }));
      } catch (err) {
        sendError(res, 500, (err && err.message) || err);
      }
    },
  });

  // 切换归档标志（archived:true=归档；false=取消归档）。
  ws.register({
    kind: "exact",
    path: "/api-session/archive",
    handler: async (req, res) => {
      try {
        const body = await readBody(req);
        const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
        if (!sessionId) {
          sendError(res, 400, "sessionId 必填");
          return;
        }
        if (typeof body.archived !== "boolean") {
          sendError(res, 400, "archived 必填（true/false）");
          return;
        }
        const session = archiveSession(sessionId, body.archived);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, session }));
      } catch (err) {
        sendError(res, 500, (err && err.message) || err);
      }
    },
  });

  // 软删/恢复/永久删除（trashed:true=进回收站，false=从回收站恢复；mode=permDel 真删不可逆）
  // 范围：仅 dsh-acp 私有归档（~/.dsh-acp/sessions/<cwd>/<archive>/）。dsh native session
  // 删除走 ctx.sessionPersistence，步骤 5 评估 native API 后再扩展。
  // body:{ sessionId, mode:'trash'|'restore'|'permDel' }
  // 返回：{ ok:true, session }（trash/restore）/ { ok:true, deleted:true }（permDel）
  ws.register({
    kind: "exact",
    path: "/api-session/delete",
    handler: async (req, res) => {
      try {
        const body = await readBody(req);
        const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
        if (!sessionId) { sendError(res, 400, "sessionId 必填"); return; }
        const mode = body.mode;
        if (mode !== "trash" && mode !== "restore" && mode !== "permDel") {
          sendError(res, 400, "mode 必填，且必须是 trash | restore | permDel 之一");
          return;
        }
        if (mode === "permDel") {
          // 真删：archive-store.deleteSession 已清理 dsh-acp-archives + sessions 两 root
          deleteSession(sessionId);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, deleted: true, sessionId }));
          return;
        }
        // trash / restore → 软删旗标切换（无损）
        const session = trashSession(sessionId, mode === "trash");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, session }));
      } catch (err) {
        sendError(res, 500, (err && err.message) || err);
      }
    },
  });

  // 移动会话到新的 cwd（同时迁移磁盘 archive 目录，由 archive-store.moveSession 完成）。
  ws.register({
    kind: "exact",
    path: "/api-session/move",
    handler: async (req, res) => {
      try {
        const body = await readBody(req);
        const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
        const cwd = typeof body.cwd === "string" ? body.cwd : "";
        if (!sessionId || !cwd) {
          sendError(res, 400, "sessionId 与 cwd 必填");
          return;
        }
        const session = manageMoveSession(sessionId, cwd);
        if (!session) {
          sendError(res, 404, `session ${sessionId} 未找到`);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, session }));
      } catch (err) {
        sendError(res, 500, (err && err.message) || err);
      }
    },
  });

  // ─── 新路径：dsh 原生会话（与左侧侧栏同源；sp.list / sp.readFrom / agents.create）───

  // 列出 dsh 原生会话（sp.list() 返 [{id,title,cwd,updatedAt,...}]）。前端用于
  // 「DSH 原生会话」视图——和左侧侧栏完全一致的数据源，可 dsh 接续。
  ws.register({
    kind: "exact",
    path: "/api-session/dsh-list",
    handler: async (req, res) => {
      try {
        await readBody(req);
        const sp = ctx.get?.("sessionPersistence");
        if (!sp || typeof sp.list !== "function") {
          sendError(res, 503, "dsh 原生 sessionPersistence 服务不可用（profile 无 web 宿主或未挂载）");
          return;
        }
        const headers = await sp.list();
        // D13：先并发异步预取投影缓存（上限 32），再在下面的同步循环里查表——
        // 循环里逐条 `readFileSync` 会在 840+ 文件时阻塞事件循环约 300ms。
        await prefetchProjectedSessionMeta(
          (Array.isArray(headers) ? headers : [])
            .map((h) => summarizeDshHeader(h)?.sessionId)
            .filter(Boolean),
        );
        const sessions = [];
        for (const h of (Array.isArray(headers) ? headers : [])) {
          const rec = summarizeDshHeader(h);
          if (!rec) continue;
          const src = (h && typeof h === "object" && h.header && typeof h.header === "object") ? h.header : h;
          // 标题 + 真实时间：优先 header；header 没有则读投影缓存（毫秒级，全量可接受）。
          // ⚠️ dsh 0.2.2-rc.5 的 sp.list() 多数 header **不带** updatedAt，而
          // summarizeDshHeader 会回退成 `Date.now()`——那会让所有老会话显示
          // 「更新时间=现在」，排序也会把老会话顶到最前。这里按
          //   updatedAt/updated → 投影缓存 lastPromptAt → header.createdAt
          // 依次取「最可信的真实时间」；一个都拿不到就置 0（排到最后），
          // 绝不虚构「现在」。口径与 dsh 左侧侧栏一致（它也按最近提问排序）。
          const meta = readProjectedSessionMeta(rec.sessionId);
          if (!rec.title && meta.title) rec.title = meta.title;
          let t = 0;
          if (typeof src?.updatedAt === "number") t = src.updatedAt;
          if (typeof src?.updated === "number") t = Math.max(t, src.updated);
          if (meta.lastPromptAt) t = Math.max(t, meta.lastPromptAt);
          if (!t && typeof src?.createdAt === "number") t = src.createdAt;
          rec.updatedAt = t;
          sessions.push(rec);
        }
        // 最近优先（面板与左侧侧栏同序），同时保证下面的「详细补全预算」花在最新会话上。
        sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        // turns/summary：需折叠完整事件日志（zstd 解压），受时间预算 + 条数上限双闸约束；
        // 超限的会话返回 header-only 记录（字段可选，不影响列表 / 打开 / 复制 ID）。
        const detailStart = Date.now();
        let detailUsed = 0;
        for (const rec of sessions) {
          const withinBudget =
            detailUsed < DSH_LIST_DETAIL_MAX &&
            (Date.now() - detailStart) < DSH_LIST_DETAIL_BUDGET_MS;
          if (!withinBudget) break;
          detailUsed++;
          try {
            const detail = await summarizeDshSessionDetail(sp, rec.sessionId);
            if (detail && typeof detail.turns === "number") rec.turns = detail.turns;
            if (detail && detail.summary && !rec.summary) rec.summary = detail.summary;
            if (detail && typeof detail.title === "string" && detail.title && !rec.title) {
              rec.title = detail.title;
            }
          } catch { /* 忽略 */ }
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, sessions }));
      } catch (err) {
        sendError(res, 500, (err && err.message) || err);
      }
    },
  });

  // 读 dsh 原生会话内容（供 dsh 接续/预览）。
  // 0.1.5：sp.open(id,'read') → handle.read(offset)（返回 {events, eventState}）
  // 0.1.2：sp.readFrom(id, fromSeq)（返回 {meta, events}）——兼容保留。
  ws.register({
    kind: "exact",
    path: "/api-session/dsh-read",
    handler: async (req, res) => {
      try {
        const body = await readBody(req);
        const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
        if (!sessionId) {
          sendError(res, 400, "sessionId 必填");
          return;
        }
        const fromSeq = Number.isFinite(body.fromSeq) ? Math.max(0, Math.trunc(body.fromSeq)) : 0;
        const sp = ctx.get?.("sessionPersistence");
        if (!sp) {
          sendError(res, 503, "dsh 原生 sessionPersistence 服务不可用");
          return;
        }
        let meta = null;
        let events = [];
        if (typeof sp.open === "function" && typeof sp.list === "function") {
          // 0.1.5 路径：open read handle → handle.read
          const handle = await sp.open(sessionId, "read");
          try {
            const r = await handle.read(fromSeq);
            events = (r && Array.isArray(r.events)) ? r.events : [];
            meta = handle.header || null;
          } finally {
            if (typeof handle?.close === "function") await handle.close();
          }
        } else if (typeof sp.readFrom === "function") {
          // 0.1.2 路径（兼容）
          const data = await sp.readFrom(sessionId, fromSeq);
          meta = (data && data.meta) || null;
          events = (data && data.events) || (Array.isArray(data) ? data : []);
        } else {
          sendError(res, 503, "sessionPersistence 缺少 open/readFrom 能力");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, sessionId, fromSeq, meta, events }));
      } catch (err) {
        sendError(res, 500, (err && err.message) || err);
      }
    },
  });

  // 发现 Obsidian Agent Client 会话（一键导入的候选列表）。
  // body: {} -> { ok, sessions:[{sessionId, agentId, title, messages, vault, imported}] }
  ws.register({
    kind: "exact",
    path: "/api-session/obsidian-list",
    handler: async (req, res) => {
      try {
        await readBody(req);
        const sessions = discoverObsidianSessions();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, sessions }));
      } catch (err) {
        sendError(res, 500, (err && err.message) || err);
      }
    },
  });

  // ─── W2-a：跨界面会话同步 SSE ──────────────────────────────────────────
  //
  // GET /api-session/events。返回 text/event-stream，内部订阅 dsh 的
  // `session/event`；任一界面（dsh web 主进程 / ACP adapter 写入的会话）产生
  // 事件时，另一端据此刷新列表。
  //
  // 降级契约（验收④「订阅不可用时回退轮询且无报错」）：
  //   订阅不可用 ⇒ 先发一帧 `event: fallback`（含 reason）再正常结束响应。
  //   EventSource 在响应结束时会自动重连，前端**必须**在收到 fallback 后主动
  //   `close()` 并切轮询，否则会陷入「重连 → fallback → 重连」的空转。
  ws.register({
    kind: "exact",
    path: "/api-session/events",
    handler: async (req, res) => {
      const sub = subscribeSessionEvents(ctx);
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "connection": "keep-alive",
        "x-accel-buffering": "no",
      });
      if (!sub.ok) {
        res.write(sseFrame("fallback", { mode: "polling", reason: sub.reason }));
        res.end();
        return;
      }
      res.write(sseFrame("ready", { ok: true, mode: "sse" }));

      // 每连接一个有界队列：广播是同步入口（上游 commit 期间），不能在那里
      // 直接写 socket（背压会把宿主写阻塞）。队列 + 单飞异步排空。
      const queue = [];
      let draining = false;
      let closed = false;
      const stream = {
        send(_event, payload) {
          if (closed) return;
          if (queue.length >= SSE_MAX_BUFFERED_FRAMES) {
            // 慢客户端：断开而不是无限堆积（前端会重连/降级，不会丢服务端状态）。
            cleanup();
            return;
          }
          queue.push(payload);
          void drain();
        },
      };
      const drain = async () => {
        if (draining || closed) return;
        draining = true;
        try {
          while (queue.length && !closed) {
            const payload = queue.shift();
            const ok = await writeWithTimeout(res, sseFrame("session", payload));
            if (!ok) { cleanup(); return; }
          }
        } finally {
          draining = false;
        }
      };
      const heartbeat = setInterval(() => {
        if (closed) return;
        // 注释行心跳：不是事件帧，EventSource 不会派发给业务回调。
        try { res.write(": ping\n\n"); } catch { cleanup(); }
      }, SSE_HEARTBEAT_MS);
      // 定时器不该吊住进程（node --test / headless 退出不能被它卡住）。
      if (typeof heartbeat.unref === "function") heartbeat.unref();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        queue.length = 0;
        eventStreams.delete(stream);
        clearInterval(heartbeat);
        try { res.end(); } catch { /* 已断开 */ }
      };

      eventStreams.add(stream);
      req.on?.("close", cleanup);
      req.on?.("error", cleanup);
      res.on?.("close", cleanup);
      res.on?.("error", cleanup);
    },
  });

  // 一键导入一个 Obsidian Agent Client 会话 → 写入 dsh 原生会话存储（左侧可见）。
  // body: { path } -> { ok, sessionId, title, imported, userTurns, cwd, native, via }
  //                / { ok:false, error }
  ws.register({
    kind: "exact",
    path: "/api-session/obsidian-import",
    handler: async (req, res) => {
      try {
        const body = await readBody(req);
        const p = typeof body.path === "string" && body.path ? body.path : "";
        if (!p) { sendError(res, 400, "path 必填"); return; }
        const sp = ctx.get?.("sessionPersistence");
        const agents = ctx.get?.("agents");
        if (!sp && !agents) {
          sendError(res, 503, "dsh 原生 sessionPersistence / agents 服务均不可用，无法写入原生会话（请确认当前 profile 含 web 宿主）");
          return;
        }
        const r = await importObsidianSessionAsDsh(ctx, p);
        // 成功写入 dsh 原生后标记该 Obsidian 会话已导入（修复「导入后仍显示未导入 / 按钮无反应」）
        markObsidianImported(p, r.sessionId);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, ...r }));
      } catch (err) {
        sendError(res, 500, (err && err.message) || err);
      }
    },
  });
}