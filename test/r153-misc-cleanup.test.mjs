// test/r153-misc-cleanup.test.mjs — 卡 `obsidian-dsh-acp-101`（A6）/ 需求 R153
// 「杂项清理：废弃开关文案 / 迁移脚本幂等 / 诊断日志路径（D9+D10+D11）」
//
// 覆盖验收：
//   D9  1) `README.md` / `README.zh-CN.md` 的 env 表里 `DSH_ACP_PERMISSION_TIMEOUT_MS`
//          那行不再宣称「审批自动拒绝超时」，而是写明已废弃 + 保留原因；
//   D10 2) `scripts/migrate-archive-to-dsh-native.mjs`：目标存在 ⇒ 比对**解压明文**；
//          一致 → `action:"skip"` / `reason:"identical"`；不一致 → `action:"diff"`
//          且**不覆盖**；
//       3) 可复跑用例：`--apply` → `truncate` 目标 → 再 `--apply` ⇒ 第二次必须
//          落 `diff` 而不是 `skip`；
//   D11 4) `index.mjs` 的调试双写受 `DSH_ACP_DEBUG=1` 控制、路径走
//          `DSH_ACP_LOG_DIR`（默认 `<DSH_HOME>/logs`）、有大小上限与轮转；
//       5) 源码里不再出现固定 `/tmp/dsh-acp-debug.log`。
//
// 隔离（硬性）：所有子进程的 `DSH_HOME` 都指向 mkdtemp 临时目录，
// **绝不触碰真实 ~/.dsh**；临时目录在每个用例结束时删除。

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, openSync, ftruncateSync, closeSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const MIGRATE = join(REPO, "scripts", "migrate-archive-to-dsh-native.mjs");
const INDEX = join(REPO, "index.mjs");

/** archive-store 的纯函数（compressZstdFrame 无副作用）；顶层 await 一次性取。 */
const archiveStoreModule = await import("../archive-store.mjs");

const tempDirs = [];
function makeTemp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// D9 —— 废弃开关文案
// ─────────────────────────────────────────────────────────────────────────────

test("D9: README 的 DSH_ACP_PERMISSION_TIMEOUT_MS 行写明已废弃，不再宣称自动拒绝", () => {
  const rows = [
    { file: "README.md", banned: /auto-reject/i, required: /deprecated/i },
    { file: "README.zh-CN.md", banned: /自动拒绝/, required: /已废弃/ },
  ];
  for (const { file, banned, required } of rows) {
    const text = readFileSync(join(REPO, file), "utf8");
    const line = text.split("\n").find((l) => l.includes("DSH_ACP_PERMISSION_TIMEOUT_MS"));
    assert.ok(line, `${file} 的 env 表里应保留这一行（老配置仍需可查）`);
    assert.equal(banned.test(line), false, `${file} 不得再写「自动拒绝」语义：${line}`);
    assert.match(line, required, `${file} 必须写明已废弃：${line}`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// D10 —— 迁移脚本幂等契约（比对明文）
// ─────────────────────────────────────────────────────────────────────────────

/** 造一个旧私有根里的假归档（v0 头 + 未压缩 jsonl）。 */
function seedLegacyArchive(home, id, cwd) {
  const projectDir = `--${String(cwd).replace(/^\/+/, "").replace(/[^A-Za-z0-9]/g, "-")}--`;
  const dir = join(home, "dsh-acp-archives", projectDir, id);
  mkdirSync(dir, { recursive: true });
  const header = {
    type: "session", version: 0, id, createdAt: Date.now(), cwd,
    parentSession: null, seedLength: 0, delegationDepth: 0, agentPreset: "standard",
  };
  const ev = { type: "agent/inbox/spliced", time: Date.now(), data: { target: "next-turn", start: 0, inserted: [] }, seq: 0 };
  writeFileSync(join(dir, "session.jsonl"), `${JSON.stringify(header)}\n${JSON.stringify(ev)}\n`);
  return dir;
}

/** 在独立临时 DSH_HOME 里跑迁移工具，返回解析后的 JSON。 */
function runMigrate(home, args = ["--apply"]) {
  const out = execFileSync(process.execPath, [MIGRATE, "--json", ...args], {
    env: { ...process.env, DSH_HOME: home },
    encoding: "utf8",
  });
  return JSON.parse(out);
}

/** 把文件截断到一半（模拟上次 `--apply` 被打断 / 目标被截断）。 */
function truncateToHalf(file) {
  const size = readFileSync(file).length;
  const half = Math.max(1, Math.floor(size / 2));
  writeFileSync(file, readFileSync(file).subarray(0, half));
  // 用真实的 truncate 语义再确认一次（有些平台 writeFileSync 不会缩短文件）。
  const fd = openSync(file, "r+");
  try { ftruncateSync(fd, half); } finally { closeSync(fd); }
  return half;
}

test("D10: 第二次 --apply 目标内容一致 ⇒ skip 且 reason=identical", () => {
  const home = makeTemp("r153-mig-idem-");
  seedLegacyArchive(home, "session-r153-idem", "/tmp/r153-idem");

  const first = runMigrate(home);
  assert.equal(first.applied.length, 1, "第一次应写入 1 个");
  assert.equal(first.counts.toDiff, 0, "第一次不应有 diff");

  const second = runMigrate(home);
  assert.equal(second.applied.length, 0, "第二次不得重复写");
  assert.equal(second.counts.toSkip, 1, "第二次应 skip");
  assert.equal(second.counts.toDiff, 0, "内容一致时不得报 diff");
  assert.equal(second.plan[0].action, "skip");
  assert.equal(second.plan[0].reason, "identical", `reason 应为 identical，实际: ${second.plan[0].reason}`);
});

test("D10: 目标被截断后再 --apply ⇒ diff（不是 skip），且不覆盖", () => {
  const home = makeTemp("r153-mig-diff-");
  seedLegacyArchive(home, "session-r153-diff", "/tmp/r153-diff");

  const first = runMigrate(home);
  assert.equal(first.applied.length, 1, "第一次应写入 1 个");
  const target = first.plan[0].target;
  assert.ok(existsSync(target), `目标应存在: ${target}`);
  const fullBytes = readFileSync(target);

  const half = truncateToHalf(target);
  const tornBytes = readFileSync(target);
  assert.equal(tornBytes.length, half, "截断后的目标应只有半截");
  assert.ok(tornBytes.length < fullBytes.length, "半截文件必须短于完整文件");

  const second = runMigrate(home);
  assert.equal(second.plan[0].action, "diff", `半截目标必须落 diff，实际 action=${second.plan[0].action}`);
  assert.equal(second.counts.toDiff, 1, "diff 计数应为 1");
  assert.equal(second.counts.toSkip, 0, "半截目标绝不能被当成 skip");
  assert.equal(second.applied.length, 0, "diff 状态下不得自动覆盖");
  // 关键断言：目标仍是半截（没有被静默重写）。
  assert.equal(readFileSync(target).length, half, "diff 状态目标必须原样保留（未覆盖）");
});

test("D10: 目标存在但内容来自旧写侧（不同内容）⇒ diff，且目标字节不变", () => {
  const home = makeTemp("r153-mig-oldwrite-");
  seedLegacyArchive(home, "session-r153-old", "/tmp/r153-old");
  const seed = runMigrate(home);
  const target = seed.plan[0].target;

  // 用一段「合法但不同」的 zstd 内容覆盖：模拟旧写侧产出的目标。
  writeFileSync(target, archiveStoreModule.compressZstdFrame('{"type":"session","version":4,"id":"session-r153-old"}\n'));
  const before = readFileSync(target);

  const second = runMigrate(home);
  assert.equal(second.plan[0].action, "diff", "内容不一致必须落 diff");
  assert.equal(second.applied.length, 0, "不得覆盖");
  assert.ok(readFileSync(target).equals(before), "目标字节必须原样保留");
});

// ─────────────────────────────────────────────────────────────────────────────
// D11 —— 诊断日志路径
// ─────────────────────────────────────────────────────────────────────────────

/** 在一个子进程里 import index.mjs（顶层会打一行），返回期间产生的文件列表。 */
function runIndexImport(home, extraEnv = {}) {
  execFileSync(
    process.execPath,
    ["-e", 'import("./index.mjs").then(() => setTimeout(() => process.exit(0), 150))'],
    {
      cwd: REPO,
      env: { ...process.env, DSH_HOME: home, DSH_ACP_DEBUG: "", DSH_ACP_LOG_DIR: "", ...extraEnv },
      stdio: "ignore",
      timeout: 120000,
    },
  );
}

test("D11: 源码不再出现固定 /tmp/dsh-acp-debug.log", () => {
  const source = readFileSync(INDEX, "utf8");
  assert.equal(source.includes("/tmp/dsh-acp-debug.log"), false, "固定 /tmp 路径必须消失");
  assert.match(source, /DSH_ACP_DEBUG/, "调试开关必须存在");
  assert.match(source, /DSH_ACP_LOG_MAX_BYTES/, "必须复用大小上限口径");
  assert.match(source, /DSH_ACP_LOG_KEEP/, "必须复用保留份数口径");
});

test("D11: 未设 DSH_ACP_DEBUG ⇒ 不写任何调试日志文件", () => {
  const home = makeTemp("r153-log-off-");
  runIndexImport(home);
  const files = existsSync(home) ? readdirSync(home, { recursive: true }).filter((f) => String(f).includes("dsh-acp-debug")) : [];
  assert.deepEqual(files, [], `默认配置下不得写调试日志，实际: ${JSON.stringify(files)}`);
});

test("D11: DSH_ACP_DEBUG=1 ⇒ 写到 <DSH_HOME>/logs/dsh-acp-debug.log（0600）", () => {
  const home = makeTemp("r153-log-on-");
  runIndexImport(home, { DSH_ACP_DEBUG: "1" });
  const logFile = join(home, "logs", "dsh-acp-debug.log");
  assert.ok(existsSync(logFile), `应写到 ${logFile}`);
  const text = readFileSync(logFile, "utf8");
  assert.match(text, /module TOP-LEVEL loaded/, "日志应包含模块加载行");
  const mode = statSync(logFile).mode & 0o777;
  assert.equal(mode, 0o600, `日志文件应为 0600，实际: ${mode.toString(8)}`);
});

test("D11: DSH_ACP_LOG_DIR 覆盖目录", () => {
  const home = makeTemp("r153-log-dir-");
  const custom = join(home, "custom-logs");
  mkdirSync(custom, { recursive: true });
  runIndexImport(home, { DSH_ACP_DEBUG: "1", DSH_ACP_LOG_DIR: custom });
  assert.ok(existsSync(join(custom, "dsh-acp-debug.log")), "应写到 DSH_ACP_LOG_DIR");
  assert.equal(existsSync(join(home, "logs", "dsh-acp-debug.log")), false, "不应同时写默认目录");
});

test("D11: 超限轮转 —— 只保留 DSH_ACP_LOG_KEEP 份，主文件被滚动", () => {
  const home = makeTemp("r153-log-rotate-");
  const env = { DSH_ACP_DEBUG: "1", DSH_ACP_LOG_MAX_BYTES: "64", DSH_ACP_LOG_KEEP: "2" };
  // 每次 import 至少写 1 行（~100B > 64B 上限）⇒ 每轮都会先把旧文件滚走。
  for (let i = 0; i < 4; i++) runIndexImport(home, env);
  const files = readdirSync(join(home, "logs")).sort();
  assert.deepEqual(
    files,
    ["dsh-acp-debug.log", "dsh-acp-debug.log.1", "dsh-acp-debug.log.2"],
    `应恰好保留主文件 + KEEP 份轮转，实际: ${JSON.stringify(files)}`,
  );
});
