// test/r152-projcache-dsh-home.test.mjs — 卡 `obsidian-dsh-acp-100` / 需求 R152
// 「投影缓存 DSH_HOME 对齐 + dsh-list 同步读优化（D8+D13）」
//
// 覆盖验收：
//   D8-1 路径不再自己拼 `homedir()/.dsh`，而是复用 archive-store 的 `dshHome()`；
//   D8-2 行为判据：`DSH_HOME` 变化 ⇒ 解析出的目录随之变化；
//   D8-3 两类降级（缓存目录不存在 / 有该会话但字段缺失）在 `DSH_ACP_VERBOSE=1` 下各打一行；
//   D8-4 自定义 `DSH_HOME` 下经真实 `/api-session/dsh-list` 路由能拿到标题与最近提问时间；
//   D13  `prefetchProjectedSessionMeta` 异步预取后，路由里的同步 `for` 循环查表仍能取到值
//        （调用方同步语义不变）。
//
// 隔离（硬性）：所有用例把 `DSH_HOME` 指向 mkdtemp 临时目录，**绝不触碰真实 ~/.dsh**。

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
  projectedSessionMetaDir,
  prefetchProjectedSessionMeta,
  readProjectedSessionMeta,
  registerSessionPanelRoutes,
} = await import("../web/session-panel.mjs");

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const UUID_C = "33333333-3333-4333-8333-333333333333";

let savedDshHome;
let savedStoreDir;
let savedVerbose;
let home;

/** 在临时 DSH_HOME 下写一个投影缓存文件。`rows` 为空对象 ⇒ 模拟「文件在但字段缺失」。 */
function writeProjCache(dshHomeDir, uuid, record) {
  const dir = join(dshHomeDir, "storages", "session_projcache", "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `session-${uuid}.json`), JSON.stringify({ version: 1, record }), "utf8");
  return dir;
}

const FULL_RECORD = {
  identity: { createdAt: 1_700_000_000_000 },
  rows: {
    title: { ver: 1, seq: 3, val: "投影缓存里的标题" },
    sessionListMetadata: { ver: 1, seq: 3, val: { blank: false, lastPromptAt: 1_800_000_000_000 } },
  },
};

/** 捕获 console.error（VERBOSE 日志走 stderr），返回 { lines, restore }。 */
function captureStderr() {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => { lines.push(a.map((x) => String(x)).join(" ")); };
  return { lines, restore: () => { console.error = orig; } };
}

beforeEach(() => {
  savedDshHome = process.env.DSH_HOME;
  savedStoreDir = process.env.DSH_ACP_STORE_DIR;
  savedVerbose = process.env.DSH_ACP_VERBOSE;
  home = mkdtempSync(join(tmpdir(), "r152-dsh-"));
  process.env.DSH_HOME = home;
  process.env.DSH_ACP_STORE_DIR = mkdtempSync(join(tmpdir(), "r152-store-"));
  delete process.env.DSH_ACP_VERBOSE;
});

afterEach(() => {
  const restore = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  restore("DSH_HOME", savedDshHome);
  restore("DSH_ACP_STORE_DIR", savedStoreDir);
  restore("DSH_ACP_VERBOSE", savedVerbose);
  try { rmSync(home, { recursive: true, force: true }); } catch { /* 清理失败不影响判定 */ }
});

test("D8-1/2：投影缓存目录随 DSH_HOME 变化（复用 dshHome，不自己拼 homedir）", () => {
  assert.equal(
    projectedSessionMetaDir(),
    join(home, "storages", "session_projcache", "sessions"),
  );
  const other = mkdtempSync(join(tmpdir(), "r152-other-"));
  try {
    process.env.DSH_HOME = other;
    assert.equal(
      projectedSessionMetaDir(),
      join(other, "storages", "session_projcache", "sessions"),
      "DSH_HOME 变了，目录必须跟着变",
    );
  } finally {
    process.env.DSH_HOME = home;
    rmSync(other, { recursive: true, force: true });
  }
  delete process.env.DSH_HOME;
  assert.ok(
    projectedSessionMetaDir().endsWith(join("storages", "session_projcache", "sessions")),
    "未设 DSH_HOME 时回落到默认根",
  );
  assert.ok(projectedSessionMetaDir().includes(".dsh"), "默认根仍是 <home>/.dsh");
});

test("D8-4：自定义 DSH_HOME 下预取能读出标题与最近提问时间；非 uuid 返回空", async () => {
  writeProjCache(home, UUID_A, FULL_RECORD);
  await prefetchProjectedSessionMeta([UUID_A, "not-a-uuid"]);
  const meta = readProjectedSessionMeta(UUID_A);
  assert.equal(meta.title, "投影缓存里的标题");
  assert.equal(meta.lastPromptAt, 1_800_000_000_000);
  assert.deepEqual(readProjectedSessionMeta("not-a-uuid"), { title: "", lastPromptAt: 0 });
  assert.deepEqual(readProjectedSessionMeta(UUID_B), { title: "", lastPromptAt: 0 },
    "没有缓存文件的会话返回空元数据，不抛");
});

test("D8-4：换 DSH_HOME 后不得复用旧 DSH_HOME 的记忆值", async () => {
  writeProjCache(home, UUID_B, FULL_RECORD);
  await prefetchProjectedSessionMeta([UUID_B]);
  assert.equal(readProjectedSessionMeta(UUID_B).title, "投影缓存里的标题");
  const other = mkdtempSync(join(tmpdir(), "r152-other-"));
  try {
    process.env.DSH_HOME = other;
    assert.deepEqual(readProjectedSessionMeta(UUID_B), { title: "", lastPromptAt: 0 },
      "新 DSH_HOME 下没有该会话的缓存 ⇒ 空，而不是拿旧根的值");
    writeProjCache(other, UUID_B, { rows: { title: { val: "另一个根的标题" } } });
    await prefetchProjectedSessionMeta([UUID_B]);
    assert.equal(readProjectedSessionMeta(UUID_B).title, "另一个根的标题");
  } finally {
    process.env.DSH_HOME = home;
    rmSync(other, { recursive: true, force: true });
  }
});

test("D8-3：VERBOSE 下「目录不存在」与「字段缺失」各打一行，且目录类降级去重", async () => {
  process.env.DSH_ACP_VERBOSE = "1";
  const cap = captureStderr();
  try {
    // ① 目录不存在：临时 DSH_HOME 下还没建 storages/session_projcache
    await prefetchProjectedSessionMeta([UUID_C]);
    const dirLines = cap.lines.filter((l) => l.includes("投影缓存目录不存在"));
    assert.equal(dirLines.length, 1, "目录不存在必须打一行");
    assert.match(dirLines[0], /DSH_HOME/);
    // 同一 TTL 窗口内再来一次：去重，不刷屏
    await prefetchProjectedSessionMeta([UUID_A]);
    assert.equal(cap.lines.filter((l) => l.includes("投影缓存目录不存在")).length, 1,
      "同一目录的「目录不存在」在 TTL 内只打一次");
    // ② 有该会话但字段缺失（rows 里没有 title / lastPromptAt / identity.createdAt）
    // 用新 uuid：上面查过的 UUID_C 已被负结果记忆（30s TTL，语义与旧版一致）。
    const uuidD = "44444444-4444-4444-8444-444444444444";
    cap.lines.length = 0;
    writeProjCache(home, uuidD, { rows: { turnBoundary: { val: 1 } } });
    await prefetchProjectedSessionMeta([uuidD]);
    const missLines = cap.lines.filter((l) => l.includes("字段缺失"));
    assert.equal(missLines.length, 1, "字段缺失必须打一行（不是纯静默 catch）");
    // ③ 坏 JSON 也要有一行
    cap.lines.length = 0;
    const dir = join(home, "storages", "session_projcache", "sessions");
    writeFileSync(join(dir, `session-${UUID_B}.json`), "{not json", "utf8");
    await prefetchProjectedSessionMeta([UUID_B]);
    assert.equal(cap.lines.filter((l) => l.includes("JSON 损坏")).length, 1);
    assert.deepEqual(readProjectedSessionMeta(UUID_B), { title: "", lastPromptAt: 0 });
  } finally {
    cap.restore();
  }
});

test("D8-3：多个同类降级只报前 5 条 + 一行汇总（不刷屏，但不静默）", async () => {
  process.env.DSH_ACP_VERBOSE = "1";
  const ids = [];
  for (let i = 0; i < 9; i++) {
    const uuid = `5555555${i}-5555-4555-8555-55555555555${i}`;
    writeProjCache(home, uuid, { rows: { turnBoundary: { val: i } } });
    ids.push(uuid);
  }
  const cap = captureStderr();
  try {
    await prefetchProjectedSessionMeta(ids);
  } finally {
    cap.restore();
  }
  const miss = cap.lines.filter((l) => l.includes("字段缺失"));
  assert.equal(miss.length, 5, "逐条报最多 5 行");
  const summary = cap.lines.filter((l) => l.includes("另有 4 个会话同类降级"));
  assert.equal(summary.length, 1, "超出部分必须有一行汇总");
});

test("D8-3：未设 VERBOSE 时降级完全静默（行为与旧版一致）", async () => {
  const cap = captureStderr();
  try {
    await prefetchProjectedSessionMeta([UUID_A]);
    assert.deepEqual(cap.lines, []);
  } finally {
    cap.restore();
  }
});

/** 造一个只实现 register 的最小 ws，拿回 handler 表。 */
function fakeWs() {
  const routes = new Map();
  return {
    routes,
    register({ path, handler }) { routes.set(path, handler); },
  };
}

/** 调 handler：req 是 body 的可迭代流，res 收集 status / JSON。 */
async function callRoute(handler, body) {
  const req = (async function* () { yield JSON.stringify(body ?? {}); })();
  const res = {
    statusCode: 0,
    payload: "",
    writeHead(code) { this.statusCode = code; },
    end(text) { this.payload = text; },
  };
  await handler(req, res);
  return { status: res.statusCode, json: JSON.parse(res.payload || "{}") };
}

test("D8+D13 路由级：/api-session/dsh-list 用自定义 DSH_HOME 的投影缓存补标题与排序时间", async () => {
  writeProjCache(home, UUID_A, FULL_RECORD);                 // 有完整缓存
  writeProjCache(home, UUID_B, { rows: { title: { val: null } } }); // 有会话但字段缺失
  const ws = fakeWs();
  const sp = {
    async list() {
      return [
        { id: UUID_A, cwd: "/tmp/a" },   // 无 title / 无 updatedAt
        { id: UUID_B, cwd: "/tmp/b" },
      ];
    },
  };
  registerSessionPanelRoutes({ get: (n) => (n === "sessionPersistence" ? sp : undefined) }, ws);
  const { status, json } = await callRoute(ws.routes.get("/api-session/dsh-list"), {});
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  const byId = new Map(json.sessions.map((s) => [s.sessionId, s]));
  assert.equal(byId.get(UUID_A).title, "投影缓存里的标题", "自定义 DSH_HOME 下标题必须读得到");
  assert.equal(byId.get(UUID_A).updatedAt, 1_800_000_000_000, "排序时间取自 lastPromptAt");
  assert.equal(byId.get(UUID_B).title, "", "字段缺失的会话保持空标题，不虚构");
  // 最近优先：A（lastPromptAt）必须排在 B（无时间 ⇒ 0）之前
  assert.deepEqual(json.sessions.map((s) => s.sessionId), [UUID_A, UUID_B]);
});
