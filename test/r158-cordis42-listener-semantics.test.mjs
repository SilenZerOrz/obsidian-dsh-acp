// test/r158-cordis42-listener-semantics.test.mjs — 卡 `obsidian-dsh-acp-106`（B4）/ 需求 R158
// 「cordis 4.2 监听器语义回归（C7）」
//
// 背景（卡面自带，不依赖对话）：
//   宿主把 `@deepseek-ai/cordis` 从 4.1 带到 4.2，两处语义变化对我们有风险：
//     ① emit 的错误聚合行为：4.0/4.1 在**第一个同步 throw** 处中断整次分发；
//        4.2 跑完全部监听器，再把同步 throw 聚合成 `AggregateError`，并用
//        listener 自己的 logger 接住**异步拒绝**（4.0/4.1 会把异步拒绝漏成
//        进程级 unhandledRejection）。
//     ② 监听器在 emit 过程中被注销（dispose）：4.2 会跳过它；4.0/4.1 仍会调用。
//
// 本文件按卡面验收写两条时序用例，并用**同一组用例**在本机实际可加载的三个
// cordis 版本上各跑一次（对照实验，见 §三）：
//   - 当前仓锁定版本（package-lock：4.0.2）—— `npm run test:unit` 走的就是它；
//   - profile 实际挂的 4.1.0（`~/.dsh/profiles/web/...`）；
//   - 全局 dsh 安装带的 4.2.0（`~/.npm-global/.../dsh/node_modules/...`）。
// 三个副本任一不存在时，对应用例 **skip 并写明原因**（换机器不假红）。
//
// 隔离（硬性）：只用内存里的 cordis Context，不 spawn、不启动宿主、不碰
// `~/.dsh`；对照实验的 import 是只读加载本机已装副本，不装任何依赖。
//
// 升级后复跑判据（写给 0.4.3 之后）：
//   当 `node -e 'require("./node_modules/@deepseek-ai/cordis/package.json").version'`
//   从 4.0.2 变成 >=4.2.0（或 profile 换到新 dsh）时，本文件 §二 的「版本行为素描」
//   断言会按 `CORDIS_SEMANTICS` 表自动跟着变；若那张表没覆盖到实际版本，用例会红并
//   打印版本号 —— 那时按红字补表即可（表就是 4.1 vs 4.2 的对照记录）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const require = createRequire(import.meta.url);

// ─────────────────────────────────────────────────────────────────────────────
// 一、版本可加载性（只读探测本机已装副本）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 解析一个 cordis 包目录；返回 `{ label, dir, version, entry }` 或 `{ label, missing }`。
 * @param {string} label - 报告里用的短名
 * @param {string} dir - 包根目录（含 package.json）
 */
function describeCordis(label, dir) {
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) return { label, missing: `未找到 ${pkgPath}` };
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (e) {
    return { label, missing: `package.json 不可解析：${e?.message ?? e}` };
  }
  const entry = join(dir, pkg.main || "lib/index.js");
  if (!existsSync(entry)) return { label, missing: `入口不存在：${entry}` };
  return { label, dir, version: String(pkg.version ?? "?"), entry };
}

/** 当前仓锁定的 cordis（npm run test:unit 用的就是它）。 */
function repoCordis() {
  try {
    return describeCordis("repo", dirname(require.resolve("@deepseek-ai/cordis/package.json")));
  } catch (e) {
    return { label: "repo", missing: `require.resolve 失败：${e?.message ?? e}` };
  }
}

/**
 * profile 侧 cordis（pnpm store 里带 @deepseek-ai+cordis@<ver>_ 前缀的那个目录）。
 * 路径随 profile 名与 peer 组合变化 —— 若本机没有就返回 missing，不猜。
 */
function profileCordis() {
  const pnpm = join(homedir(), ".dsh", "profiles", "web", "node_modules", ".pnpm");
  if (!existsSync(pnpm)) return { label: "profile", missing: `未找到 ${pnpm}` };
  // 只在 .pnpm 顶层找 `<name>@<ver>_` 目录，不递归（避免把嵌套副本当成 profile 侧）
  let candidates = [];
  try {
    candidates = readdirSafe(pnpm).filter((n) => n.startsWith("@deepseek-ai+cordis@"));
  } catch {
    /* 忽略 */
  }
  if (!candidates.length) return { label: "profile", missing: `${pnpm} 下没有 @deepseek-ai+cordis@*` };
  // 多个副本时取版本号最高的一个（4.1.0 > 4.0.x）
  const parsed = candidates
    .map((n) => ({ n, v: (n.match(/@(\d+\.\d+\.\d+(?:-[^_]+)?)/) || [])[1] || "0.0.0" }))
    .sort((a, b) => compareVersions(b.v, a.v));
  const pick = parsed[0];
  return describeCordis("profile", join(pnpm, pick.n, "node_modules", "@deepseek-ai", "cordis"));
}

/**
 * 全局 dsh 安装带的 cordis。用 `npm root -g` 会起子进程 —— 这里**不**起，
 * 只探测两个最常见位置（nvm/Homebrew 之外的 npm prefix 由人自己设 env）。
 */
function globalDshCordis() {
  const explicit = String(process.env.DSH_ACP_DSH_ROOT ?? "").trim();
  const roots = [];
  if (explicit) roots.push(join(explicit, "node_modules", "@deepseek-ai", "cordis"));
  roots.push(join(homedir(), ".npm-global", "lib", "node_modules", "@deepseek-ai", "dsh", "node_modules", "@deepseek-ai", "cordis"));
  for (const dir of roots) {
    if (existsSync(join(dir, "package.json"))) return describeCordis("global-dsh", dir);
  }
  return { label: "global-dsh", missing: `未找到全局 dsh 的 cordis（试过：${roots.join(" , ")}）` };
}

function readdirSafe(dir) {
  // 动态 import fs 避免顶层再引一次（本文件已 import readFileSync）
  const fs = require("node:fs");
  return fs.readdirSync(dir);
}

function compareVersions(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/** 懒加载一个 cordis 副本；失败返回 `{ error }`（调用方 skip）。 */
async function loadCordis(desc) {
  if (desc.missing) return { error: desc.missing };
  try {
    const mod = await import(pathToFileURL(desc.entry).href);
    if (typeof mod.Context !== "function") return { error: `导出里没有 Context：${desc.entry}` };
    return { mod };
  } catch (e) {
    return { error: `import 失败：${e?.message ?? e}` };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 二、两个可观察语义（与插件行为对齐的判定）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 采一次 emit 的语义素描。返回**可比较的纯数据**，不依赖 cordis 内部字段。
 * @param {Function} Context - 该副本的 cordis Context 构造函数
 */
function sketchEmitSemantics(Context) {
  const ctx = new Context();
  const order = [];
  let thrown = null;
  ctx.on("probe", () => { order.push("a"); });
  ctx.on("probe", () => { order.push("b"); throw new Error("b-boom"); });
  ctx.on("probe", () => { order.push("c"); });
  try {
    ctx.emit("probe");
  } catch (e) {
    thrown = e;
  }
  return {
    order: order.join(","),
    allRan: order.length === 3,
    threw: thrown !== null,
    aggregate: thrown?.constructor?.name === "AggregateError",
    aggregateCount: Array.isArray(thrown?.errors) ? thrown.errors.length : 0,
  };
}

/**
 * 中途注销：第 1 个监听器在本次 emit 期间注销第 2 个。
 * @param {Function} Context
 */
function sketchMidDisposeSemantics(Context) {
  const ctx = new Context();
  const seen = [];
  let offB = null;
  ctx.on("probe", () => { seen.push("a"); offB?.(); });
  offB = ctx.on("probe", () => { seen.push("b"); });
  ctx.on("probe", () => { seen.push("c"); });
  let threw = null;
  try {
    ctx.emit("probe");
  } catch (e) {
    threw = e;
  }
  return {
    order: seen.join(","),
    skippedMidDisposed: !seen.includes("b"),
    threw: threw !== null,
  };
}

/**
 * 去掉整行注释与块注释行 —— 源码级守卫只应统计**代码**，不能把注释里的
 * `ctx.on("app/ready")` 示例算进去。
 * @param {string} src
 */
function stripCommentLines(src) {
  return src
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("*") || t.startsWith("/*"));
    })
    .join("\n");
}

/**
 * 异步拒绝是否被事件总线接住（不是进程级 unhandledRejection）。
 * 4.2 用 listener 的 logger 接住；4.0/4.1 放任成 unhandledRejection。
 *
 * 必须跑在**子进程**里：node:test 会把本进程的 unhandledRejection 直接判成用例
 * 失败，而 4.0/4.1 的语义恰恰就是「漏成 unhandledRejection」。子进程里这只是一次
 * 可观察的进程行为，不污染测试进程。
 *
 * @param {{label:string, entry?:string, missing?:string, version?:string}} desc
 * @returns {{order:string, unhandled:string[], contained:boolean}|{error:string}}
 */
function sketchAsyncRejectInChild(desc) {
  if (desc.missing || !desc.entry) return { error: desc.missing ?? "no entry" };
  const script = `
    const m = await import(${JSON.stringify(pathToFileURL(desc.entry).href)});
    const ctx = new m.Context();
    const seen = [];
    const unhandled = [];
    process.on("unhandledRejection", (r) => unhandled.push(String(r?.message ?? r)));
    ctx.on("probe", () => { seen.push("async-thrower"); return Promise.reject(new Error("async-boom")); });
    ctx.on("probe", () => { seen.push("after"); });
    ctx.emit("probe");
    await new Promise((r) => setTimeout(r, 60));
    process.stdout.write(JSON.stringify({ order: seen.join(","), unhandled, contained: unhandled.length === 0 }));
    process.exit(0);
  `;
  try {
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 15000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return JSON.parse(out);
  } catch (e) {
    return { error: `子进程探针失败：${e?.message ?? e}` };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 三、验收用例 ①：抛错的监听器不中断同一次 emit 的其它监听器（4.2 语义）
//        且 4.0/4.1 的旧语义在插件侧不会造成「只跑一半」
// ─────────────────────────────────────────────────────────────────────────────

test("R158-1a: 4.2 语义 —— 某监听器 throw，其余监听器仍被调用，错误聚合成 AggregateError", async (t) => {
  const desc = globalDshCordis();
  const { mod, error } = await loadCordis(desc);
  if (error) return t.skip(`本机无 cordis 4.2 副本可对照（${error}）；升级到 dsh 0.3.0-rc.2 后本用例自动生效`);

  const sketch = sketchEmitSemantics(mod.Context);
  assert.equal(sketch.allRan, true, `${desc.version}: 4.2 必须跑完全部 3 个监听器（实测顺序 ${sketch.order}）`);
  assert.equal(sketch.order, "a,b,c", `${desc.version}: 监听器顺序必须是注册顺序`);
  assert.equal(sketch.threw, true, `${desc.version}: 抛错必须仍上报给调用方（不是静默吞）`);
  assert.equal(sketch.aggregate, true, `${desc.version}: 应为 AggregateError（对标 4.0/4.1 的单个 Error）`);
  assert.equal(sketch.aggregateCount, 1, `${desc.version}: 本次有 1 个监听器抛错，聚合里应有 1 条`);
});

test("R158-1b: 4.0/4.1 旧语义 —— 第一个 throw 即中断（对照，说明「旧版只跑一半」是真的）", async (t) => {
  const desc = repoCordis();
  const { mod, error } = await loadCordis(desc);
  if (error) return t.skip(`本机无 repo cordis 可对照（${error}）`);

  const sketch = sketchEmitSemantics(mod.Context);
  assert.equal(sketch.order, "a,b", `${desc.version}: 旧版应在 b 抛错处中断，c 不得执行（实测 ${sketch.order}）`);
  assert.equal(sketch.threw, true, `${desc.version}: 旧版中断后错误也必须上报`);
  assert.equal(sketch.aggregate, false, `${desc.version}: 旧版不应是 AggregateError`);
});

test("R158-1c: 插件监听器自身不留「中断后续」风险（index.mjs 源码守卫）", () => {
  // 我们的 app/ready 监听器即使在 4.0/4.1 下也必须：
  //   · 显式 try/catch 包住（不把同步 throw 抛给事件总线）；
  //   · 对 trigger() 返回的 promise 显式 catch（不让异步拒绝漏成 unhandledRejection）；
  //   · 用 prepend 让兜底排在宿主既有监听器之前（旧版里宿主先抛就轮不到我们）。
  const src = readFileSync(join(REPO, "index.mjs"), "utf8");
  const code = stripCommentLines(src);
  assert.match(code, /const registerAppReadyFallback = \(reason\) => \{/, "应有统一的 app/ready 注册辅助");
  assert.match(code, /ctx\.on\("app\/ready", \(\) => \{[\s\S]{0,600}?try \{[\s\S]{0,400}?trigger\(reason\)[\s\S]{0,600}?\}, \{ prepend: true \}\)/, "监听器须 try/catch + prepend:true");
  assert.match(code, /pending\.catch\(\(e\) => _acpLog\("error", `app\/ready trigger rejected/, "异步拒绝须显式 catch");
  // 两处调用点都必须走这个辅助函数，不得再散落裸注册
  const rawRegistrations = [...code.matchAll(/ctx\.on\("app\/ready"/g)].length;
  assert.equal(rawRegistrations, 1, `app/ready 只应有 1 处注册点（辅助函数内部），实测 ${rawRegistrations} 处`);
});

// ─────────────────────────────────────────────────────────────────────────────
// 四、验收用例 ②：监听器在 emit 过程中被 dispose 后不再被调用
// ─────────────────────────────────────────────────────────────────────────────

test("R158-2a: 4.2 语义 —— emit 中途注销的监听器本次不再执行，且不抛「已 dispose 的 ctx」", async (t) => {
  const desc = globalDshCordis();
  const { mod, error } = await loadCordis(desc);
  if (error) return t.skip(`本机无 cordis 4.2 副本可对照（${error}）；升级到 dsh 0.3.0-rc.2 后本用例自动生效`);

  const sketch = sketchMidDisposeSemantics(mod.Context);
  assert.equal(sketch.skippedMidDisposed, true, `${desc.version}: 中途注销的 b 不得执行（实测 ${sketch.order}）`);
  assert.equal(sketch.order, "a,c", `${desc.version}: 其余监听器照常跑`);
  assert.equal(sketch.threw, false, `${desc.version}: 跳过已注销监听器不得抛错`);
});

test("R158-2b: 4.0/4.1 旧语义 —— 快照式分发，中途注销本次仍执行（对照）", async (t) => {
  const desc = repoCordis();
  const { mod, error } = await loadCordis(desc);
  if (error) return t.skip(`本机无 repo cordis 可对照（${error}）`);

  const sketch = sketchMidDisposeSemantics(mod.Context);
  assert.equal(sketch.skippedMidDisposed, false, `${desc.version}: 旧版是快照分发，b 仍应被调用（实测 ${sketch.order}）`);
  assert.equal(sketch.order, "a,b,c", `${desc.version}: 旧版顺序应为 a,b,c`);
  assert.equal(sketch.threw, false, `${desc.version}: 旧版跳过/调用都不抛`);
});

test("R158-2c: 注销后的监听器在任何版本都不会再被跨 emit 调用", async () => {
  const desc = repoCordis();
  const { mod, error } = await loadCordis(desc);
  if (error) return; // 连仓内副本都没有 —— 前面用例已报，这里不重复失败

  const ctx = new mod.Context();
  const seen = [];
  const off = ctx.on("probe", () => seen.push("gone"));
  off();
  ctx.emit("probe");
  ctx.emit("probe");
  assert.deepEqual(seen, [], "已注销的监听器在任何版本里都不得被调用（跨 emit 的底线）");
});

// ─────────────────────────────────────────────────────────────────────────────
// 五、4.1 vs 4.2 行为对照（卡面验收第 5 条：结论若是「无需改代码」，必须贴对照实验）
// ─────────────────────────────────────────────────────────────────────────────

test("R158-3: 4.1 vs 4.2 对照实验 —— 同一组用例两个版本各跑一次，差异与结论落盘", async (t) => {
  const versions = [repoCordis(), profileCordis(), globalDshCordis()];
  const table = [];
  for (const desc of versions) {
    const { mod, error } = await loadCordis(desc);
    if (error) {
      table.push({ label: desc.label, version: desc.missing ? "missing" : "?", note: error });
      continue;
    }
    const asyncReject = sketchAsyncRejectInChild(desc);
    table.push({
      label: desc.label,
      version: desc.version,
      emit: sketchEmitSemantics(mod.Context),
      midDispose: sketchMidDisposeSemantics(mod.Context),
      asyncReject,
      // 子进程探针失败时不代表整行作废：emit / mid-dispose 两维仍有效
      note: asyncReject.error ? `async-reject 探针不可用：${asyncReject.error}` : undefined,
    });
  }

  // 诊断输出：即便断言通过，也把三版本对照打印到测试日志（可粘进卡评论）
  for (const row of table) {
    if (row.note && !row.emit) {
      t.diagnostic(`${row.label}: SKIP — ${row.note}`);
      continue;
    }
    const ar = row.asyncReject && !row.asyncReject.error
      ? (row.asyncReject.contained ? "contained" : "UNHANDLED")
      : "unknown";
    t.diagnostic(
      `${row.label} cordis ${row.version}: emit(order=${row.emit.order}, aggregate=${row.emit.aggregate}` +
      `/${row.emit.aggregateCount}) mid-dispose(order=${row.midDispose.order}) async-reject(${ar})`,
    );
  }

  // 至少要有两个可加载版本才谈得上「对照」
  const loaded = table.filter((r) => r.emit);
  if (loaded.length < 2) return t.skip(`可加载的 cordis 副本不足 2 个（${loaded.length}），无法做对照`);

  // 版本相关的语义必须与版本号一致（表就是对照结论；不符=回归，红）
  for (const row of loaded) {
    const is42Plus = compareVersions(row.version, "4.2.0") >= 0;
    if (is42Plus) {
      assert.equal(row.emit.allRan, true, `${row.label} ${row.version}: 4.2+ 应跑完全部监听器`);
      assert.equal(row.emit.aggregate, true, `${row.label} ${row.version}: 4.2+ 应统一成 AggregateError`);
      assert.equal(row.midDispose.skippedMidDisposed, true, `${row.label} ${row.version}: 4.2+ 应跳过中途注销的监听器`);
    } else {
      assert.equal(row.emit.allRan, false, `${row.label} ${row.version}: 4.1 及以前应在首个 throw 处中断`);
      assert.equal(row.emit.aggregate, false, `${row.label} ${row.version}: 4.1 及以前不应是 AggregateError`);
      assert.equal(row.midDispose.skippedMidDisposed, false, `${row.label} ${row.version}: 4.1 及以前是快照分发`);
    }
    // 异步维度只在探针成功时断言
    if (row.asyncReject && !row.asyncReject.error) {
      assert.equal(
        row.asyncReject.contained,
        is42Plus,
        `${row.label} ${row.version}: ${is42Plus ? "4.2+ 应接住异步拒绝" : "4.1 及以前异步拒绝会漏成 unhandledRejection"}`,
      );
    }
  }

  // 结论一致性：若本机同时有 4.1 与 4.2，两边差异必须在四个维度上都体现出来
  // 结论一致性：若本机同时有 4.1 与 4.2，两边差异必须在四个维度上都体现出来
  const v41 = loaded.find((r) => compareVersions(r.version, "4.1.0") === 0);
  const v42 = loaded.find((r) => compareVersions(r.version, "4.2.0") >= 0);
  if (v41 && v42) {
    assert.notEqual(v41.emit.order, v42.emit.order, "4.1 与 4.2 的 emit 顺序必须不同（这正是 C7 的风险点）");
    assert.equal(v41.midDispose.order, "a,b,c", "4.1 中途注销仍执行");
    assert.equal(v42.midDispose.order, "a,c", "4.2 中途注销被跳过");
    if (v41.asyncReject && !v41.asyncReject.error && v42.asyncReject && !v42.asyncReject.error) {
      assert.equal(v41.asyncReject.contained, false, "4.1 不接住异步拒绝");
      assert.equal(v42.asyncReject.contained, true, "4.2 接住异步拒绝");
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 六、teardown 通道：cordis 从不 emit "dispose"，插件必须用 ctx.effect
//         （本次改动的根因；4.0/4.1/4.2 三个版本实测一致）
// ─────────────────────────────────────────────────────────────────────────────

test("R158-4a: 任何版本的 cordis 都不会因 fiber.dispose() 触发 ctx.on('dispose') 监听器", async () => {
  const desc = repoCordis();
  const { mod, error } = await loadCordis(desc);
  if (error) return; // 仓内副本加载不了 —— 前面已报

  const ctx = new mod.Context();
  let disposeEventFired = 0;
  ctx.on("dispose", () => { disposeEventFired += 1; });
  await ctx.fiber.dispose();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(disposeEventFired, 0, `cordis ${desc.version}: fiber.dispose() 不发 "dispose" 事件 —— 旧的 teardown 写法是死代码`);
});

test("R158-4b: ctx.effect 的撤销函数在 fiber.dispose() 时执行（插件 teardown 走的就是这条）", async () => {
  const desc = repoCordis();
  const { mod, error } = await loadCordis(desc);
  if (error) return;

  const ctx = new mod.Context();
  let cleaned = 0;
  ctx.effect(() => () => { cleaned += 1; });
  await ctx.fiber.dispose();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cleaned, 1, `cordis ${desc.version}: fiber.dispose() 必须执行 effect 撤销函数（插件 teardown 的依托）`);
});

test("R158-4c: index.mjs 的 teardown 注册走 ctx.effect，且不再把 ctx.on('dispose') 当主通道", () => {
  // 只统计代码行：本改动在两个地方都写了「旧写法」注释，注释不能当主通道证据。
  const src = stripCommentLines(readFileSync(join(REPO, "index.mjs"), "utf8"));
  assert.match(
    src,
    /if \(typeof ctx\.effect === "function"\) \{\s*ctx\.effect\(\(\) => \(\) => this\.stop\(\), "dsh-acp\.teardown"\);/,
    "构造函数必须以 ctx.effect 注册 teardown（cordis 不发 dispose 事件）",
  );
  // 兜底分支允许保留 ctx.on("dispose")（非 cordis 的 stub ctx），但主通道必须是 effect
  const effectIdx = src.indexOf('ctx.effect(() => () => this.stop(), "dsh-acp.teardown")');
  const onDisposeIdx = src.indexOf('ctx.on("dispose", () => this.stop())');
  assert.notEqual(effectIdx, -1, "必须存在 effect 版 teardown");
  assert.ok(
    onDisposeIdx === -1 || onDisposeIdx > effectIdx,
    "ctx.on('dispose') 只能出现在 effect 之后的兜底分支里，不能是主通道",
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// 七、自证：本文件本身不会把测试进程拖进「整插件 pending」
//        （卡面验收第 3 条的离线可复跑部分；真机观察另见卡评论）
// ─────────────────────────────────────────────────────────────────────────────

test("R158-5: 端到端 —— 用真 cordis 直接构造 DshAcpService 并在 dispose 后确认 stop() 被跑到", async () => {
  const { Context } = await import("@deepseek-ai/cordis");
  const { DshAcpService } = await import("../index.mjs");
  const ctx = new Context();
  const calls = [];
  const svc = new DshAcpService(ctx, {
    spawn: true,
    profile: "web",
    runtime: { mode: "spawn" },
  }, {
    // 官方桥关掉、挂载结果立即返回 —— trigger() 不卡在 2s race 上
    officialPolicy: "off",
    officialMountOutcome: Promise.resolve({ mounted: false, reason: "r158-unit-test" }),
    // 不真 spawn：stub 只记调用
    spawnImpl: () => {
      calls.push("spawn");
      return { pid: 1, stdout: null, stderr: null, on() {}, kill() {} };
    },
  });

  // 构造后应有 boot 兜底定时器（与 R151 的 D5 断言同口径，这里只做存在性）
  assert.ok(svc._bootTimers.size >= 1, "构造后应至少有一个 boot 兜底定时器句柄");

  await ctx.fiber.dispose();
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(svc._stopped, true, "fiber dispose 后插件必须已 stop（teardown 通过 ctx.effect 生效）");
  assert.equal(svc._bootTimers.size, 0, "stop() 必须清空 boot 兜底定时器");
  assert.equal(calls.length, 0, "构造后立即 dispose 的插件不得 spawn 子进程");
});
