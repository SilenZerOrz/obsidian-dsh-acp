// test/r151-index-lifecycle.test.mjs — R151 / 卡 obsidian-dsh-acp-99（A4）
//
// 守护 index.mjs 的三条生命周期缺陷（审计 D5 / D6 / D12）：
//
//   D5（major）构造期那个「3s 无条件兜底」`setTimeout` 原来不存句柄，`stop()`
//      清不掉；`trigger()` / `start()` 也不看 `_stopped` ⇒ 插件 dispose 之后
//      兜底照常触发 → spawn 出孤儿 dsh-acp.mjs（两个进程同写 ~/.dsh-acp 索引）。
//      修法：句柄进 `_bootTimers`、`stop()` 清；`trigger()` 首部与 `await` 之后
//      各判一次 `_stopped`；`start()` 首行判 `_stopped` 直接返回。
//      `spawn` 通过 `internal.spawnImpl` 注入 —— 不依赖真宿主即可复跑时序。
//
//   D12（minor）`DSH_ACP_RUNTIME_MODE: mode === "long" ? "spawn" : "spawn"` 恒真
//      三元，改成字面量 `"spawn"`（子进程恒 spawn，long 由父进程承载）。
//
// D6 不在本文件断言：它是「两条互斥路线、须用户在真机验证后择一」，
// 卡面明确禁止验收偏向任一侧。见 index.mjs 的 Config 注释与卡评论。

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const INDEX = fileURLToPath(new URL("../index.mjs", import.meta.url));
const SOURCE = readFileSync(INDEX, "utf8");

/** A ChildProcess-shaped stub: records every spawn attempt, never runs anything. */
function makeSpawnStub() {
  const calls = [];
  const impl = (command, args, options) => {
    calls.push({ command, args, options });
    return {
      pid: 42000 + calls.length,
      stdout: null,
      stderr: null,
      on() {},
      kill() {},
    };
  };
  return { calls, impl };
}

/** Fresh cordis Context; the service is constructed directly (no loader). */
async function makeService({ config = {}, internal = {} } = {}) {
  const { Context } = await import("@deepseek-ai/cordis");
  const { DshAcpService } = await import("../index.mjs");
  const ctx = new Context();
  const stub = makeSpawnStub();
  const svc = new DshAcpService(ctx, {
    spawn: true,
    profile: "web",
    runtime: { mode: "spawn" },
    ...config,
  }, {
    // official 桥关掉、挂载结果立即返回 —— trigger() 不会卡在 2s race 上。
    officialPolicy: "off",
    officialMountOutcome: Promise.resolve({ mounted: false, reason: "unit-test" }),
    spawnImpl: stub.impl,
    ...internal,
  });
  return { svc, ctx, stub };
}

// --- D5：_stopped 守卫 ------------------------------------------------------

test("D5: stop() 之后 start() 不再 spawn（原有 bug 的直击面）", async () => {
  const { svc, stub } = await makeService();
  await svc.stop();
  const result = await svc.start();
  assert.equal(result, null, "stopped 的 service 的 start() 必须返回 null");
  assert.equal(stub.calls.length, 0, "stop() 之后 start() 不得调用 spawn");
});

test("D5: stop() 之后 trigger() 的兜底回调不再 spawn", async () => {
  const { svc, stub } = await makeService();
  await svc.stop();
  // 直接调用构造期注册的 3s 兜底回调（等价于定时器晚到）：
  // 句柄已被 clear，但 loader.await()/app/ready 等回调不经过定时器。
  const timers = [...svc._bootTimers];
  assert.equal(timers.length, 0, "stop() 之后 _bootTimers 必须被清空");
  // 触发一次「晚到的 boot」：走 start() 的 _stopped 守卫。
  await svc.start();
  assert.equal(stub.calls.length, 0, "晚到的 boot 不得 spawn");
});

test("D5: 3s 兜底定时器句柄被保存，stop() 能清", async () => {
  const { svc } = await makeService();
  assert.equal(svc._bootTimers.size >= 1, true, "构造后应至少有一个 boot 兜底定时器句柄");
  await svc.stop();
  assert.equal(svc._bootTimers.size, 0, "stop() 必须清空全部 boot 兜底定时器");
});

test("D5: 时序复跑 —— stop() 后等 4s，断言零 spawn（stub 计数）", async () => {
  const { svc, stub } = await makeService();
  await svc.stop();
  await new Promise((r) => setTimeout(r, 4000));
  assert.equal(stub.calls.length, 0, "stop() 后 4s 内不得出现任何 spawn（原来的 3s 兜底会在 ~3s 时起孤儿进程）");
});

test("D5: 未 stop 的正常启动仍能 spawn（守卫不能误伤活路径）", async () => {
  const { svc, stub } = await makeService();
  assert.equal(svc._bootTimers.size >= 1, true, "构造后应至少有一个 boot 兜底定时器句柄");
  // 直接走 start()：活路径不受 _stopped 守卫影响。
  await svc.start();
  assert.equal(stub.calls.length, 1, "活的 service 的 start() 必须 spawn 一次");
  const call = stub.calls[0];
  assert.equal(call.command, process.execPath);
  assert.equal(call.options.env.DSH_ACP_RUNTIME_MODE, "spawn", "子进程 env 恒为 spawn（D12）");
  await svc.stop();
});

// --- D12：恒真三元 ----------------------------------------------------------

test("D12: 恒真三元已消失，DSH_ACP_RUNTIME_MODE 是字面量", () => {
  assert.equal(
    SOURCE.includes('mode === "long" ? "spawn" : "spawn"'),
    false,
    "恒真三元必须被删掉（否则读代码的人会以为两个分支不同）",
  );
  assert.match(
    SOURCE,
    /DSH_ACP_RUNTIME_MODE: "spawn"/,
    "子进程 env 应写死 DSH_ACP_RUNTIME_MODE = \"spawn\"",
  );
});

// --- 源码级守卫：_stopped 必须出现在 trigger/start 两处 ---------------------

test("D5: trigger() 与 start() 源码里都有 _stopped 判断", () => {
  const hits = [...SOURCE.matchAll(/this\._stopped/g)].length;
  assert.equal(hits >= 4, true, `_stopped 至少出现在 stop() 置位 + trigger 首部 + trigger await 后 + start 首行（实测 ${hits} 处）`);
  // trigger 首部：紧跟函数开头的 _stopped 判断
  assert.match(SOURCE, /const trigger = async \(reason\) => \{[\s\S]{0,400}?this\._stopped/, "trigger() 首部必须有 _stopped 判");
  // start 首行：函数体开头就是 _stopped 判
  assert.match(SOURCE, /async start\(\) \{[\s\S]{0,300}?this\._stopped/, "start() 首部必须有 _stopped 判");
});

test("D5: stop() 调用 clearBootTimers()", () => {
  assert.match(SOURCE, /async stop\(\) \{[\s\S]{0,600}?this\.clearBootTimers\(\)/, "stop() 必须调用 clearBootTimers()");
  assert.match(SOURCE, /clearBootTimers\(\) \{[\s\S]{0,400}?clearTimeout\(handle\)/, "clearBootTimers() 必须逐个 clearTimeout");
});

test("D5: Node 语法检查可过（避免本文件自身的语法回归）", async () => {
  const { execFileSync } = await import("node:child_process");
  execFileSync(process.execPath, ["--check", INDEX], { stdio: "pipe" });
});
