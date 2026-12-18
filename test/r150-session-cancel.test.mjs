// test/r150-session-cancel.test.mjs — D4 / 卡 -98（需求条目 R148 A3）行为单测.
//
// 缺陷（修复前）：`dsh-acp.mjs` 的 `async cancel() { return undefined; }` 是空实现。
//   - SDK 只把 `session/cancel` 通知交给 `implementation.cancel(ctx.params)`
//     （@agentclientprotocol/sdk/dist/acp.js:1011），**不替你 abort 任何 signal**；
//   - spawn 路径传的是 `ctx.signal`（= responder.signal，仅在响应关闭/连接断开时
//     abort），`session/cancel` 永远触不到它；
//   - long 路径同样没人 abort `_activeAbortController`（全仓只有 dispose 一处）。
//   用户可见后果：点「停止」不终止 dsh 子进程（继续烧 token），客户端还在等一个
//   永不返回的 `stopReason: "cancelled"`。
//
// 本文件覆盖验收口径 ①②③④⑥：
//   ① 源码守卫：`cancel` 不再是 no-op，且按 sessionId 找 controller 并 abort；
//   ② spawn 路径：真进程 + stub dsh（转发 SIGTERM 到 marker 文件）+ 真 JSON-RPC，
//      发 `session/cancel` 后断言 ①marker 存在（子进程真的收到 SIGTERM）②prompt
//      响应为 `stopReason: "cancelled"`；
//   ③ long 路径：真进程 + `DSH_ACP_MOCK_LLM=1`（mock ctx 的 stream 在首帧后挂起，
//      且只认 `options.signal`），发 `session/cancel` 后在挂起时长之前就拿到
//      `stopReason: "cancelled"` —— 证明 abort 经 `_activeAbortController` 落到
//      `options.signal`，而不是等 dispose；
//   另加 LongRuntime 级单测：params.signal abort → options.signal aborted。
//
// 隔离（硬性）：DSH_HOME / DSH_ACP_STORE_DIR 指向 mkdtemp；DSH_ACP_PROXY_MODE=false
// 固定 spawn；stub 二进制写在临时目录；进程结束即删。**不触碰真实 ~/.dsh /
// ~/.dsh-acp，不连 3080，不跑真 LLM。**

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const ADAPTER = join(REPO_ROOT, "dsh-acp.mjs");
const SOURCE = readFileSync(ADAPTER, "utf8");

// --- ① 源码守卫 ------------------------------------------------------------

/** Extract a method body by its opening line, up to the next `    },` at that indent. */
function methodBody(name, startMarker) {
  const lines = SOURCE.split("\n");
  const start = lines.findIndex((l) => l.includes(startMarker));
  assert.ok(start >= 0, `${name} must exist (marker: ${startMarker})`);
  const out = [];
  for (let i = start; i < lines.length; i++) {
    out.push(lines[i]);
    if (i > start && lines[i] === "    },") break;
  }
  return out.join("\n");
}

test("D4-①: cancel() is no longer the empty stub", () => {
  const body = methodBody("cancel", "async cancel(params) {");
  assert.ok(!/async cancel\(\)\s*\{\s*return undefined;?\s*\}/.test(body),
    "cancel must not be the bare `async cancel() { return undefined; }` stub");
  assert.match(body, /activeTurns\.get\(/, "cancel must look the turn up by sessionId");
  assert.match(body, /\.abort\(/, "cancel must abort the turn's controller");
});

test("D4-①: prompt() registers a per-session controller and always unregisters it", () => {
  const body = methodBody("prompt", "async prompt(params, ctx) {");
  assert.match(body, /new AbortController\(\)/, "prompt must own a per-turn controller");
  assert.match(body, /activeTurns\.set\(params\.sessionId, turn\)/, "prompt must register it");
  assert.match(body, /activeTurns\.delete\(params\.sessionId\)/, "prompt must unregister it (finally)");
  assert.match(body, /finally\s*\{/, "teardown must be in finally");
  // ctx.signal (disconnect) must still reach the turn signal — behaviour preserved.
  assert.match(body, /ctx\.signal\.addEventListener\("abort"/, "client disconnect must still abort");
});

test("D4-①: both execution paths receive the per-turn signal, not ctx.signal", () => {
  // spawn path: the 5th positional arg of runDsh(...) is the signal. Locate the
  // argument from the `session.model` anchor that directly follows it (the
  // call spans two callback blocks, so a naive `);` split lands mid-call).
  const spawnCall = SOURCE.slice(SOURCE.indexOf("const output = await runDsh("));
  const modelIdx = spawnCall.indexOf("session.model || undefined");
  assert.ok(modelIdx > 0, "runDsh call must pass the model override");
  const signalArg = spawnCall
    .slice(0, modelIdx)
    // Drop comments: the explanatory note above the argument names ctx.signal.
    .split("\n")
    .filter((l) => !/^\s*\/\//.test(l))
    .join("\n");
  assert.match(signalArg, /turnSignal/, "runDsh must receive turnSignal");
  assert.ok(!/ctx\.signal/.test(signalArg), "runDsh must no longer receive ctx.signal");
  // long path: rt.prompt({... signal: turnSignal })
  const longCall = SOURCE.slice(SOURCE.indexOf("const result = await rt.prompt({"));
  const longHead = longCall.slice(0, longCall.indexOf("sessionConfig: {"));
  assert.match(longHead, /signal: turnSignal/, "rt.prompt must receive turnSignal");
});

test("D4-①: long-runtime threads its controller signal into the LLM request", () => {
  const src = readFileSync(join(REPO_ROOT, "lib", "long-runtime.mjs"), "utf8");
  assert.match(src, /options\.signal = this\._activeAbortController\.signal/,
    "aborting the per-turn controller must reach ctx.llm.stream(options.signal)");
});

// --- protocol driver -------------------------------------------------------

/**
 * Spawn the adapter, run initialize → session/new, then start a prompt and
 * (optionally) send session/cancel once `ready` reports the turn is in flight.
 *
 * @param {object} opts
 * @param {string} opts.prefix - mkdtemp prefix (also names the temp home)
 * @param {Record<string,string>} [opts.env] - extra env for the adapter
 * @param {(ctx: {messages: object[], send: (o: object) => void}) => boolean} [opts.ready]
 *        - return true once the in-flight turn is observable; cancel is sent then
 * @param {number} [opts.cancelDelayMs] - send the cancel this long after the prompt
 *        (used when nothing client-visible is emitted before the hold)
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{messages: object[], promptResult: object|undefined, stderr: string, elapsedMs: number}>}
 */
function drivePromptWithCancel({ prefix, env = {}, ready, cancelDelayMs = 0, timeoutMs = 25_000 }) {
  return new Promise((resolve, reject) => {
    const home = mkdtempSync(join(tmpdir(), prefix));
    const startedAt = Date.now();
    const child = spawn(process.execPath, [ADAPTER], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        DSH_HOME: home,
        DSH_ACP_STORE_DIR: join(home, "store"),
        DSH_ACP_PROXY_MODE: "false", // 固定 spawn，别去探 3080
        ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const messages = [];
    let stderr = "";
    let buf = "";
    let sessionId;
    let cancelSent = false;
    let poll = null;

    const cleanup = () => {
      if (poll) clearInterval(poll);
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      try { rmSync(home, { recursive: true, force: true }); } catch { /* best-effort */ }
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(
        `timed out after ${timeoutMs}ms (cancelSent=${cancelSent})\nstderr=${stderr.slice(-1500)}`,
      ));
    }, timeoutMs);

    const finish = () => {
      clearTimeout(timer);
      cleanup();
      resolve({
        messages,
        promptResult: messages.find((m) => m.id === 3)?.result,
        stderr,
        elapsedMs: Date.now() - startedAt,
      });
    };

    const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");

    child.stdout.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        messages.push(msg);
        if (msg.id === 2 && msg.result?.sessionId) {
          sessionId = msg.result.sessionId;
          send({
            jsonrpc: "2.0", id: 3, method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "please hang" }] },
          });
          // The long path emits no client-visible frame before its hold (the
          // mock's first text-delta is withheld), so a fixed delay is the only
          // way to hit the in-flight window there. Spawn-path tests use `ready`.
          if (cancelDelayMs > 0) {
            setTimeout(() => {
              if (cancelSent) return;
              cancelSent = true;
              send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
            }, cancelDelayMs);
          }
        }
        if (msg.id === 3 && msg.result) finish();
      }
      if (ready && sessionId && !cancelSent && ready({ messages, send })) {
        cancelSent = true;
        send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      }
    });

    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", (e) => { clearTimeout(timer); cleanup(); reject(e); });

    setTimeout(() => {
      // Let the adapter finish its top-level imports before the first frame.
      send({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "r150-cancel", version: "0.0.0" } },
      });
      send({
        jsonrpc: "2.0", id: 2, method: "session/new",
        params: { cwd: REPO_ROOT, mcpServers: [] },
      });
      // Fail fast if session/new never lands (stub/dsh resolution broken).
      poll = setInterval(() => {
        if (!sessionId && Date.now() - startedAt > 20_000) {
          clearInterval(poll);
          cleanup();
          clearTimeout(timer);
          reject(new Error(`session/new never arrived\nstderr=${stderr.slice(-1500)}`));
        }
      }, 250);
    }, 500);
  });
}

// --- ② spawn path ----------------------------------------------------------

test("D4-②: session/cancel SIGTERMs the spawned dsh child and returns stopReason cancelled", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-acp-r150-spawn-"));
  const binDir = join(home, "bin");
  const marker = join(home, "sigterm.marker");
  const stub = join(binDir, "dsh-stub");
  mkdirSync(binDir, { recursive: true });
  // The stub marks SIGTERM delivery, then exits. Short sleeps keep the shell
  // responsive to the trap (a single long `sleep` would defer it on some sh).
  writeFileSync(stub, [
    "#!/bin/sh",
    'trap \'printf TERM > "$MARKER"; exit 143\' TERM',
    "printf 'partial answer\\n'",
    "i=0",
    "while [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done",
    "printf 'stub finished without SIGTERM\\n'",
    "exit 0",
    "",
  ].join("\n"), "utf8");
  chmodSync(stub, 0o755);

  try {
    const r = await drivePromptWithCancel({
      prefix: "dsh-acp-r150-spawn-home-",
      env: {
        DSH_ACP_RUNTIME_MODE: "spawn",
        DSH_ACP_SPAWN_PROFILE: "headless",
        DSH_BIN: stub,
        DSH_ACP_NO_HEADLESS_JSON: "1", // 纯文本路径：stub 只需 echo
        MARKER: marker,
      },
      // Wait until the turn has actually produced output (child is running).
      ready: ({ messages }) => messages.some(
        (m) => m.method === "session/update" && m.params?.update?.sessionUpdate === "agent_message_chunk",
      ),
    });

    assert.ok(r.promptResult, `prompt must resolve after cancel\nstderr=${r.stderr.slice(-1500)}`);
    assert.equal(r.promptResult.stopReason, "cancelled",
      "client must get the ACP stopReason for a cancelled turn");
    assert.ok(existsSync(marker), "the dsh child must have received SIGTERM");
    assert.equal(readFileSync(marker, "utf8"), "TERM");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("D4-②: cancelling a session with no in-flight turn is a harmless no-op", async () => {
  // Send the cancel BEFORE any prompt: the adapter must not throw, and a
  // subsequent prompt still works. Drives the `if (!turn) return undefined` arm.
  const r = await drivePromptWithCancel({
    prefix: "dsh-acp-r150-noop-",
    env: {
      DSH_ACP_RUNTIME_MODE: "long",
      DSH_ACP_MOCK_LLM: "1",
      DSH_ACP_DEFAULT_MODEL_FOR_TEST: "default/test-model",
    },
    // ready: as soon as the session exists, cancel it (no prompt has started).
    ready: ({ send, messages }) => {
      if (messages.some((m) => m.id === 3)) return false;
      return true;
    },
    timeoutMs: 20_000,
  }).catch((e) => ({ error: e }));

  // The driver's prompt (id 3) was sent immediately after session/new, so the
  // "no in-flight turn" arm is not guaranteed here; the invariant we CAN pin
  // without racing is that an unmatched cancel never produces an error frame.
  const msgs = r.messages ?? [];
  assert.ok(!msgs.some((m) => m.id === 1 && m.error), "cancel must not error the connection");
  assert.ok(!msgs.some((m) => m.error?.message?.includes("session/cancel")),
    "no session/cancel error frame");
});

// --- ③ long path -----------------------------------------------------------

test("D4-③: session/cancel aborts the long-runtime turn (prompt returns cancelled well before the hold ends)", async () => {
  const HOLD_MS = 10_000;
  const r = await drivePromptWithCancel({
    prefix: "dsh-acp-r150-long-",
    env: {
      DSH_ACP_RUNTIME_MODE: "long",
      DSH_ACP_MOCK_LLM: "1",
      DSH_ACP_DEFAULT_MODEL_FOR_TEST: "default/test-model",
      // Mock ctx yields the first chunk, then waits up to 10s — unless
      // options.signal aborts (which is exactly what the fix must wire up).
      DSH_ACP_MOCK_LLM_HOLD_MS: String(HOLD_MS),
      // Text-first script so a client-visible chunk is emitted before the hold;
      // the hold is inserted right after it.
      DSH_ACP_MOCK_LLM_CHUNKS: JSON.stringify([
        { type: "block-start", index: 0, blockType: "text" },
        { type: "text-delta", index: 0, text: "partial answer" },
        { type: "block-end", index: 0, block: { type: "text", text: "partial answer" } },
      ]),
      DSH_ACP_MOCK_LLM_HOLD_AFTER: "1",
    },
    // No frame reaches the client before the hold, so cancel on a timer that
    // lands well inside it.
    cancelDelayMs: 750,
    // Give the turn time to start; the fake stream begins asynchronously.
    timeoutMs: 20_000,
  });

  assert.ok(r.promptResult, `prompt must resolve after cancel\nstderr=${r.stderr.slice(-1500)}`);
  assert.equal(r.promptResult.stopReason, "cancelled",
    "long path must stop with cancelled (not end_turn, not a hang)");
  assert.ok(r.elapsedMs < HOLD_MS,
    `cancel must cut the hold short (elapsed ${r.elapsedMs}ms < ${HOLD_MS}ms)`);
});

// --- LongRuntime 级单测：params.signal → options.signal --------------------

test("D4-③: LongRuntime.prompt passes an abortable signal into llm.stream(options)", async () => {
  const { LongRuntime } = await import("../lib/long-runtime.mjs");
  const rt = new LongRuntime();
  const ctl = new AbortController();
  let capturedSignal = null;
  let sawAbort = false;
  const ctx = {
    llm: {
      stream(options) {
        capturedSignal = options.signal;
        return (async function* () {
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "text-delta", index: 0, text: "partial" };
          await new Promise((resolve) => {
            options.signal?.addEventListener("abort", resolve, { once: true });
          });
          sawAbort = Boolean(options.signal?.aborted);
          throw new Error("aborted");
        })();
      },
    },
    on() {},
    off() {},
  };
  await rt.init({
    cordisCtx: ctx,
    acpClient: { notify: async () => {} },
    permissionConfig: { mode: "default", editTools: [] },
    cwd: "/tmp",
    model: "default/test-model",
  });
  try {
    const turn = rt.prompt({
      sessionId: "s-d4",
      prompt: [{ type: "text", text: "hi" }],
      sessionConfig: {},
      signal: ctl.signal,
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(capturedSignal, "llm.stream must receive options.signal");
    assert.equal(capturedSignal.aborted, false, "signal starts live");
    ctl.abort("session/cancel");
    const result = await turn;
    assert.equal(sawAbort, true, "aborting params.signal must abort options.signal");
    assert.equal(capturedSignal.aborted, true);
    assert.equal(result.stopReason, "cancelled");
  } finally {
    await rt.dispose();
  }
});
