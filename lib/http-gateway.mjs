// lib/http-gateway.mjs — P3.0 dsh web HTTP gateway.
//
// Phase D (2026-09-18): stranded-Promise fix. AbortSignals now thread through
// SseWriter.emitRequest, makePerPromptAcpClient, handleServerRequest and
// forwardPromptViaHttp so a turn / session cancel releases every pending
// permission request back to its caller with an AbortError. Previously the
// pending Promise in `_pendingRequests` would sit forever after the outer
// 10-minute fetch abort (proxy-mode.mjs::PROMPT_TIMEOUT_MS) — the server
// side had no way to learn the client disconnected.
//
// 为什么需要这个模块(2026-09-17):
//   dsh-acp 的 P2 long-runtime 必须跑在 dsh web 进程内(in-process),以访问
//   ctx.llm.stream / ctx.on('agent/pre-step') / ctx.on('approval/request')。
//   但 Obsidian Agent Client 只支持 stdio spawn,Obsidian 端 spawn 出来的
//   dsh-acp.mjs 是独立进程,拿不到 dsh web 的 cordis ctx。
//
//   解法:让 dsh web (index.mjs) 暴露 HTTP 端点,dsh-acp.mjs 当作 thin proxy
//   把 stdio JSON-RPC 转发到 HTTP。这样 Obsidian 看到的是同一个 stdio server,
//   而 long-runtime 在 dsh web 进程内真实运行。
//
// 设计:
//   - 在 webServer 上 register 2 个端点:
//       GET  /acp/proxy/probe           → 健康检查(JSON)
//       POST /acp/proxy/session/prompt  → SSE 流:接受 prompt,
//                         调 long-runtime.prompt(),把每个 sessionUpdate
//                         通过 SSE 推送,最后写 result event,关闭流
//   - 其他 ACP capability (initialize / session/new / session/list 等) 仍
//     由 dsh-acp.mjs 独立处理(无 cordis ctx 也能走 — 走 spawn 路径或
//     in-memory session state)
//   - acpClient.notify 通过 InProcessEmitter 推到 SSE writer
//
// commit 2 范围:只实现 probe + session/prompt,commit 3 (dsh-acp.mjs proxy 端)
// 才接 init/new/list capability 转发。

import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { makeAbortError } from "./abort-utils.mjs";
import { PACKAGE_VERSION } from "./package-version.mjs";
import { createOfficialAcpRouter } from "./acp-official-router.mjs";
import { createUpdateTranslator } from "./acp-tool-translation.mjs";
import { probeOfficialBridge } from "./official-acp-bridge.mjs";
import { splitModel } from "./split-model.mjs";
import { officialBridgePolicy, resolveOfficialBridge, officialBridgeLogLine, OFFICIAL_BRIDGE_ENV } from "./official-bridge-policy.mjs";

/**
 * Official-bridge mount signal (Phase 2 first cut).
 *
 * DECOUPLED from the probe: `DSH_ACP_USE_OFFICIAL_BRIDGE=1` now only governs
 * whether the gateway MOUNTS apply() and routes prompts through it. The
 * capability probe (probeOfficialBridge) stays a separate diagnostic that is
 * logged, never a mount gate — otherwise "BRIDGE=1 but probe says no-ability"
 * becomes an un-debuggable contradiction.
 *
 * @returns {boolean} true → route prompts through the official apply() path.
 */
export function officialBridgeEnabled(env = process.env) {
  return env.DSH_ACP_USE_OFFICIAL_BRIDGE === "1";
}

/**
 * Optional official-path mount overrides (env), for running apply() against a
 * specific provider/model. Falls back to the gateway default model so a fresh
 * apply() session can run a turn without an explicit model override.
 *
 * @param {object} env
 */
function resolveOfficialMountConfig(env = process.env) {
  const cfg = {};
  if (env.DSH_ACP_OFFICIAL_PROVIDER) cfg.provider = env.DSH_ACP_OFFICIAL_PROVIDER;
  if (env.DSH_ACP_OFFICIAL_MODEL) cfg.model = env.DSH_ACP_OFFICIAL_MODEL;
  // G2 follow-up (2026-11-02): apply() takes provider and model as SEPARATE
  // AgentOptions fields (`agentOptions(config)` in @deepseek-ai/dsh-acp builds
  // `{provider, model}`), while resolveHttpGatewayDefaultModel() returns the
  // combined `"provider/model"` string. Passing the combined string as `model`
  // left provider unset and every turn died with
  //   `agent "<id>" has no provider/model: set AgentOptions.provider and
  //    AgentOptions.model or supply both via the agent/request waterfall`
  // (observed 2026-11-02 against dsh 0.2.1-rc.5). Split it so the mount always
  // carries both halves.
  if (cfg.model === undefined || cfg.provider === undefined) {
    const { provider, model } = splitModel(resolveHttpGatewayDefaultModel(env));
    if (cfg.provider === undefined && provider) cfg.provider = provider;
    if (cfg.model === undefined && model) cfg.model = model;
  }
  return cfg;
}

/**
 * P3.0 HTTP gateway 版本号 — 单一真源：package.json 的 `version`
 * （R145 / 卡 -75：此前硬编码 "0.2.6-dev"，与 package.json 0.4.0 漂移，
 * 而 probe 的 version 字段对客户端可见）。见 lib/package-version.mjs。
 * dsh-acp.mjs proxy 探测时用 version 字段判断 server 兼容性。
 */
export const HTTP_GATEWAY_VERSION = PACKAGE_VERSION;

/**
 * 单连接 SSE writer — 包装 Node http.ServerResponse 为 SSE 友好 stream。
 * 调用方负责 end() / destroy()。每个新 prompt 都创建一个新 writer。
 */
export class SseWriter {
  /**
   * @param {import("node:http").ServerResponse} res
   */
  constructor(res) {
    this.res = res;
    this.closed = false;
    /**
     * Per-writer pending-request registry. acpClient.request() emits an SSE
     * "request" event with a correlationId and waits for a matching resolve
     * via handlePermissionResponse(). Keyed by correlationId so concurrent
     * permission prompts (rare but possible) don't collide.
     *
     * @type {Map<string, { resolve: (v: any) => void, reject: (e: Error) => void, method: string }>}
     */
    this._pendingRequests = new Map();
  }

  /**
   * 写一条 SSE event。如果 res 已经关闭则 silently 忽略。
   * @param {string} event
   * @param {object} data
   */
  emit(event, data) {
    if (this.closed) return;
    try {
      this.res.write(`event: ${event}\n`);
      this.res.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch {
      /* ignore — connection probably dropped */
      this.closed = true;
    }
  }

  /**
   * Register a pending client request (long-runtime → ACP client). Emits an
   * SSE "request" event carrying correlationId/method/params, and returns a
   * Promise that resolves when handlePermissionResponse() looks up the same
   * correlationId and resolves it.
   *
   * Phase D (2026-09-18): optional `signal` aborts the pending Promise with
   * an AbortError and removes it from `_pendingRequests`. Without this, a
   * turn-cancel that races with an in-flight permission prompt leaves the
   * entry stranded in the map — even after the outer SSE response closes —
   * and long-runtime's awaited Promise sits forever. Pair with abortOnSignal
   * in proxy-mode.mjs::handleServerRequest for the matching client side.
   *
   * @param {string} method - JSON-RPC method name (e.g. "session/request_permission")
   * @param {object} params
   * @param {AbortSignal} [signal] - cancellation source; aborting rejects the
   *           returned Promise with an AbortError and deletes the entry.
   * @returns {Promise<any>}
   */
  emitRequest(method, params, signal) {
    if (this.closed) {
      return Promise.reject(new Error("SSE writer closed; cannot send request"));
    }
    const correlationId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, method };
      this._pendingRequests.set(correlationId, entry);
      const onAbort = () => {
        // Phase D: release the pending Promise so the caller's race can
        // settle. The Promise has already been removed from the map so a
        // late-arriving permission-response POST will 404 (the
        // handlePermissionResponse code handles that gracefully).
        this._pendingRequests.delete(correlationId);
        reject(makeAbortError(signal?.reason));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        // Wrap resolve/reject so we always clean up the listener on settle.
        const cleanup = () => signal.removeEventListener("abort", onAbort);
        const wrappedResolve = (v) => { cleanup(); resolve(v); };
        const wrappedReject = (e) => { cleanup(); reject(e); };
        this._pendingRequests.set(correlationId, {
          resolve: wrappedResolve,
          reject: wrappedReject,
          method,
        });
      }
      try {
        this.emit("request", { correlationId, method, params });
      } catch (err) {
        this._pendingRequests.delete(correlationId);
        if (signal) signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    });
  }

  /**
   * Resolve a pending request registered via emitRequest(). Called by
   * handlePermissionResponse() when the proxy client POSTs back the
   * Obsidian Agent Client's reply.
   *
   * @param {string} correlationId
   * @param {{ ok: true, result: any } | { ok: false, error: string }} reply
   * @returns {boolean} true if a pending request was found and resolved
   */
  resolveRequest(correlationId, reply) {
    const entry = this._pendingRequests.get(correlationId);
    if (!entry) return false;
    this._pendingRequests.delete(correlationId);
    if (reply?.ok) entry.resolve(reply.result);
    else entry.reject(new Error(reply?.error ?? "permission request failed"));
    return true;
  }

  /**
   * Reject all pending requests (e.g. when the SSE connection closes).
   * Prevents stuck Promises when the client disconnects mid-permission-prompt.
   */
  rejectAllPending(reason) {
    for (const [, entry] of this._pendingRequests) {
      try {
        entry.reject(new Error(reason));
      } catch {
        /* ignore */
      }
    }
    this._pendingRequests.clear();
  }

  /** 关闭 SSE 流(写一条 end marker 后 end res)。 */
  close() {
    if (this.closed) return;
    this.closed = true;
    // Reject any pending permission requests so the gate doesn't hang forever.
    this.rejectAllPending("SSE writer closed");
    try {
      this.res.end();
    } catch {
      /* ignore */
    }
  }
}

/**
 * Read JSON body from an HTTP request. Mirrors the pattern used by
 * web/session-panel.mjs — limit body to 8 MB to avoid DoS.
 *
 * @param {import("node:http").IncomingMessage} req
 * @returns {Promise<object>}
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const MAX = 8 * 1024 * 1024;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error(`invalid JSON body: ${e?.message ?? e}`));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Create the in-process bridge between long-runtime.acpClient.notify(...) and
 * the active SSE writer(s). The emitter is stored on the gateway singleton so
 * long-runtime.init({ acpClient }) can use it directly.
 *
 * Behavior:
 *   - Each SSE connection registers a writer via attachWriter() BEFORE
 *     triggering a long-runtime turn, then detaches via detachWriter() after
 *     the turn resolves.
 *   - Multiple writers are supported (one per concurrent prompt), each gets
 *     every notify call (filtering by sessionId is the long-runtime's job —
 *     or future v2 can route by sessionId).
 *   - writersBySessionId indexes the same writers by sessionId so
 *     handlePermissionResponse() can route a permission-reply POST back to
 *     the correct writer.
 *
 * @returns {{ emitter: EventEmitter, attachWriter: function, detachWriter: function,
 *             findWriterBySession: function(string): (object|undefined) }}
 */
export function createNotifyBridge() {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(64); // allow many concurrent prompts
  const writers = new Set();
  /** @type {Map<string, Set<object>>} sessionId → writers bound to that session */
  const writersBySessionId = new Map();

  emitter.on("notify", (method, params) => {
    for (const w of writers) {
      w.emit("sessionUpdate", { method, params });
    }
  });

  return {
    emitter,
    attachWriter(writer, sessionId) {
      writers.add(writer);
      if (typeof sessionId === "string" && sessionId) {
        let set = writersBySessionId.get(sessionId);
        if (!set) {
          set = new Set();
          writersBySessionId.set(sessionId, set);
        }
        set.add(writer);
        writer._boundSessionId = sessionId;
      }
    },
    detachWriter(writer) {
      writers.delete(writer);
      const sid = writer._boundSessionId;
      if (sid) {
        const set = writersBySessionId.get(sid);
        if (set) {
          set.delete(writer);
          if (set.size === 0) writersBySessionId.delete(sid);
        }
        writer._boundSessionId = null;
      }
    },
    /**
     * Find the first active writer bound to a given sessionId. Used by
     * handlePermissionResponse() to route a reply POST back to the right
     * SSE writer. Returns undefined when no active writer for that session
     * (e.g. prompt already ended) — caller should respond 404.
     *
     * @param {string} sessionId
     * @returns {object|undefined}
     */
    findWriterBySession(sessionId) {
      if (typeof sessionId !== "string" || !sessionId) return undefined;
      const set = writersBySessionId.get(sessionId);
      if (!set || set.size === 0) return undefined;
      // First one is fine: concurrent prompts on the same session are rare and
      // a correlationId lookup (resolveRequest) is what disambiguates.
      return set.values().next().value;
    },
  };
}

/**
 * Construct the acpClient object that long-runtime.init() expects.
 * notify(method, params) routes through the in-process emitter. request(method,
 * params) emits an SSE "request" event on the captured writer and waits for
 * the proxy client to POST a reply to /acp/proxy/permission-response.
 *
 * Why per-writer (not per-bridge) (2026-09-18 P3.0 tool-call fix):
 *   long-runtime is shared across prompts (singleton), so the acpClient
 *   passed to init() is created once. But request() must reach the SPECIFIC
 *   writer that owns the originating turn — permission replies can't fan out
 *   to all writers, only the originating one. The fix: build the per-prompt
 *   acpClient INSIDE handleSessionPrompt (closure over that turn's writer)
 *   and inject it into long-runtime via a one-shot setter (see the prompt
 *   handler for the swap pattern). The bridge-level makeNotifyAcpClient is
 *   kept for notify-only callers and shared with spawn-mode callers.
 *
 * @param {ReturnType<typeof createNotifyBridge>} bridge
 */
export function makeNotifyAcpClient(bridge) {
  return {
    async notify(method, params) {
      bridge.emitter.emit("notify", method, params);
    },
    // Default request() throws — the per-writer closure below overrides this
    // for HTTP/SSE proxy turns via long-runtime's _liveAcpClient swap pattern.
    async request(_method, _params) {
      throw new Error(
        "http-gateway: request() not wired for this acpClient — use per-writer client or spawn mode",
      );
    },
  };
}

/**
 * Build a per-prompt acpClient bound to ONE specific SSE writer. The writer
 * is captured in closure so long-runtime.request() routes the SSE "request"
 * event to the correct connection (concurrent prompts on different sessions
 * stay isolated) and the reply POST from the proxy client can resolve the
 * matching pending Promise.
 *
 * Phase D (2026-09-18): accepts an optional `signal` and threads it through
 * to every `request()` call so a turn cancel propagates all the way into the
 * pending permission request and releases long-runtime's awaited Promise.
 *
 * Callers (handleSessionPrompt) inject this client into long-runtime via
 * `runtime._liveAcpClient = client` for the duration of the turn, then
 * restore the previous value in finally.
 *
 * @param {SseWriter} writer - the SSE writer for this turn
 * @param {AbortSignal} [signal] - per-turn cancellation; aborts every
 *           pending permission request issued through this client.
 * @returns {{ notify: function, request: function, _signal: AbortSignal }}
 */
export function makePerPromptAcpClient(writer, signal) {
  const client = {
    // Expose the bound writer for debugging + tests (bidirectional routing).
    _writer: writer,
    _signal: signal ?? null,
    async notify(method, params) {
      writer.emit("sessionUpdate", { method, params });
    },
    async request(method, params) {
      return writer.emitRequest(method, params, signal);
    },
  };
  return client;
}

/**
 * Set common SSE response headers (Content-Type, Cache-Control, X-Accel-Buffering).
 * Must be called BEFORE first res.write().
 *
 * @param {import("node:http").ServerResponse} res
 */
function setSseHeaders(res) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    "connection": "keep-alive",
    "x-accel-buffering": "no",
  });
}

/**
 * Probe endpoint — GET /acp/proxy/probe.
 *
 * Response: { ok, version, mode, longReady }
 *   - ok: always true (or 500 if long-runtime not initialized)
 *   - version: HTTP_GATEWAY_VERSION
 *   - mode: "long" when long-runtime initialized, else "spawn" hint
 *   - longReady: boolean — whether getLongRuntime()._initialized
 */
async function handleProbe(_req, res, ctx) {
  let longReady = false;
  try {
    const { getLongRuntime } = await import("./long-runtime.mjs");
    longReady = getLongRuntime()._initialized === true;
  } catch {
    /* long-runtime not available (no P2 subpackages) */
  }
  // Phase 1 (migration plan): static probe of the official bridge. This does
  // NOT mount `apply()` — just verifies the package imports and the cordis ctx
  // has every service `apply()` reaches for. Phase 2 will route prompts here.
  let official = null;
  try {
    const { probeOfficialBridge } = await import("./official-acp-bridge.mjs");
    official = await probeOfficialBridge(ctx);
  } catch (e) {
    official = { error: `probe threw: ${e?.message ?? String(e)}` };
  }
  // U3 (2026-11-03): surface the *policy* decision next to the raw probe so an
  // operator can tell WHY the official path is (not) taken without reading logs.
  const policyMode = officialBridgePolicy(process.env);
  const policyDecision = resolveOfficialBridge({ mode: policyMode, probe: official });
  const body = {
    ok: true,
    version: HTTP_GATEWAY_VERSION,
    mode: longReady ? "long" : "spawn-hint",
    longReady,
    officialPolicy: {
      mode: policyMode,
      active: policyDecision.active,
      reason: policyDecision.reason,
      env: OFFICIAL_BRIDGE_ENV,
    },
    official,
  };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * Resolve the default model that the HTTP gateway seeds into long-runtime
 * on first lazy init.
 *
 * Order (matches dsh-acp.mjs FE-1 pickCurrentModel fallback so the two entry
 * paths agree on the same default):
 *   1. process.env.DSH_ACP_DEFAULT_MODEL (explicit user override)
 *   2. "jl-token/DeepSeek-V4-Flash" — matches dsh-acp.mjs's
 *      DEFAULT_PROVIDER + FALLBACK_MODELS[0] (what the dropdown defaults to
 *      when no provider catalog is available).
 *
 * Exported for unit testing; ensureLongRuntime() calls this internally.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @returns {string}
 */
export const HTTP_GATEWAY_HARDCODED_MODEL = "jl-token/DeepSeek-V4-Flash";

/** t38: 取 `agent-default-model` 条目块的 config.provider / config.model（regex，零依赖）。 */
function parseAgentDefaultModel(text) {
  const m = /^[ \t]*-\s*id:\s*agent-default-model\s*$([\s\S]*?)(?=^[ \t]*-\s*id:\s*\S|\Z)/m.exec(text);
  if (!m) return null;
  const blk = m[1];
  const p = /^[ \t]+provider:\s*(\S+)\s*$/m.exec(blk);
  const mo = /^[ \t]+model:\s*(.+?)\s*$/m.exec(blk);
  if (!p || !mo) return null;
  return { provider: p[1], model: mo[1].replace(/^['"]|['"]$/g, "") };
}

/** t38: 取 `providers:` 下第一个 provider 名 + 其第一个模型 id（regex，零依赖）。 */
function parseFirstProvider(text) {
  const m = /^[ \t]*providers:\s*$([\s\S]*)/m.exec(text);
  if (!m) return null;
  const lines = m[1].split("\n");
  let baseIndent = null, prov = null, provIndent = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    const indent = line.match(/^[ \t]*/)[0].length;
    if (baseIndent === null) { baseIndent = indent; }
    if (indent < baseIndent) break;               // 出了 providers 块
    const nameM = /^[ \t]*([A-Za-z0-9_.-]+):\s*$/.exec(line);
    if (!prov && indent === baseIndent && nameM) { prov = nameM[1]; provIndent = indent; continue; }
    if (prov) {
      if (indent <= provIndent) break;            // 到了下一个 provider
      const idM = /^[ \t]*-\s*id:\s*(.+?)\s*$/.exec(line);
      if (idM) return { provider: prov, model: idM[1].replace(/^['"]|['"]$/g, "") };
    }
  }
  return null;
}

/**
 * t38: 从 profile 的 cordis.patch.yml 解析默认 provider/model（三级兜底的第 2 级）。
 *
 * 取值顺序（有意偏离「只取 providers 首个」，理由见下）：
 *   1) 优先 `- id: agent-default-model` 的 config.provider/model —— 这是 dsh 自己
 *      声明的默认，语义最贴切；
 *   2) 缺失时回退到 `providers:` 下第一个 provider + 其第一个模型；
 *   3) 仍无 → null。
 *
 * ⚠️ 为什么优先 1)：一个 profile 常注册**多个** provider（本机 web profile 有
 * deepseeklocal / jl-token / minimax-cn）。若只「取第一个」会拿到 deepseeklocal，
 * 而宿主真实默认是 jl-token → 会**以另一个错名重现同一个 NO_ADAPTER 静默错配**。
 * 优先读 dsh 自声明的默认可避免之，且在它缺失时**严格退化**为「取第一个」。
 *
 * 永不抛：任何失败（文件缺失/不可读/解析不出）都返回 null。
 * @returns {{provider:string, model:string}|null}
 */
export function readProfileDefaultModel(opts = {}) {
  try {
    const env = opts.env ?? process.env;
    const dshHome = opts.dshHome ?? env.DSH_HOME ?? join(homedir(), ".dsh");
    const profile = opts.profile ?? env.DSH_PROFILE ?? "web";
    const file = opts.file ?? join(dshHome, "profiles", profile, "cordis.patch.yml");
    // strip UTF-8 BOM —— 与 doctor.mjs 的 readTextSafe 同源问题
    const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const adm = parseAgentDefaultModel(text);
    if (adm && adm.provider && adm.model) return adm;
    const first = parseFirstProvider(text);
    if (first && first.provider && first.model) return first;
    return null;
  } catch {
    return null;
  }
}

/**
 * t38: 网关默认模型四级兜底。
 *   1) env.DSH_ACP_DEFAULT_MODEL
 *   2) readProfileDefaultModel(env)   ← 权威（agent-default-model）
 *   3) env.DSH_ACP_FALLBACK_MODEL
 *   4) 硬编码 + stderr WARN（点明 NO_ADAPTER 风险）
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @param {{warn?:Function}&object} [opts] 可注入 warn（测试用）
 * @returns {string}
 */
export function resolveHttpGatewayDefaultModel(env = process.env, opts = {}) {
  if (env.DSH_ACP_DEFAULT_MODEL) return env.DSH_ACP_DEFAULT_MODEL;
  const fromProfile = readProfileDefaultModel({ ...opts, env });
  if (fromProfile) return `${fromProfile.provider}/${fromProfile.model}`;
  if (env.DSH_ACP_FALLBACK_MODEL) return env.DSH_ACP_FALLBACK_MODEL;
  const warn = opts.warn ?? ((msg) => process.stderr.write(msg + "\n"));
  const dshHome = env.DSH_HOME ?? join(homedir(), ".dsh");
  const profile = env.DSH_PROFILE ?? "web";
  warn(
    `[dsh-acp][WARN] 无法从 profile 解析默认 provider/model，回退硬编码 ${HTTP_GATEWAY_HARDCODED_MODEL} —— ` +
    `若该 provider 名未在 profile 注册，将出现 NO_ADAPTER 且表现为静默 cancelled。` +
    `请设置 DSH_ACP_DEFAULT_MODEL，或检查 ${join(dshHome, "profiles", profile, "cordis.patch.yml")}`,
  );
  return HTTP_GATEWAY_HARDCODED_MODEL;
}

/**
 * Lazy-initialize long-runtime if not yet ready. Throws if P2 unavailable.
 *
 * Seeds defaultModel via resolveHttpGatewayDefaultModel() so a freshly created
 * ACP session (which has no `model` set until the client emits
 * setSessionConfigOption) can still run a turn.
 *
 * @param {object} ctx - dsh cordis context
 * @param {ReturnType<typeof createNotifyBridge>} bridge
 * @returns {Promise<object>} the LongRuntime instance
 */
async function ensureLongRuntime(ctx, bridge) {
  const { getLongRuntime } = await import("./long-runtime.mjs");
  const rt = getLongRuntime();
  if (rt._initialized) {
    // 0.3.6 hotfix (defense in depth) — the singleton may already be
    // initialized by index.mjs's [H1] long-mode pre-init (or startLong()),
    // which passes `acpClient: { notify: async () => {} }` — a boot-time
    // no-op stub (init() has to run before the cordis services exist). That
    // stub is what long-runtime read on every notify, dropping all
    // sessionUpdates on the proxy path (0.3.4/0.3.5 regression, commit
    // 9462c8e). long-runtime._notifyUpdate() now prefers _liveAcpClient, and
    // here we additionally re-point the fallback slot at a real client so
    // anything notified outside a per-turn window still reaches a writer.
    const live = rt._liveAcpClient;
    if (live && typeof live.notify === "function") {
      // A live per-turn client exists (rare on this code path today, but
      // possible when a warm-up/probe races a running turn) → mirror it.
      if (rt.acpClient !== live) rt.acpClient = live;
    } else if (
      !rt.acpClient ||
      typeof rt.acpClient.notify !== "function" ||
      typeof rt.acpClient.request !== "function"
    ) {
      // Notify-only clients can't serve this gateway's permission requests
      // either, so taking ownership is safe: the boot stub (notify-only
      // no-op) is exactly the shape we replace here. Real clients —
      // makeNotifyAcpClient() and makePerPromptAcpClient() — always carry
      // request().
      rt.acpClient = makeNotifyAcpClient(bridge);
    }
    return rt;
  }

  const { resolvePermissionConfig } = await import("./runtime-switch.mjs");
  // P3.0 follow-up (2026-09-17): ensureLongRuntime must seed long-runtime's
  // defaultModel so a freshly created ACP session (which has no `model` set
  // until the client emits setSessionConfigOption) can still run a turn.
  // Without this, every proxy-mode turn fails with
  //   "LongRuntime.prompt: no model configured"  (real-machine repro below).
  await rt.init({
    cordisCtx: ctx,
    acpClient: makeNotifyAcpClient(bridge),
    permissionConfig: resolvePermissionConfig(),
    cwd: process.cwd(),
    model: resolveHttpGatewayDefaultModel(),
  });
  return rt;
}

/**
 * Prompt endpoint — POST /acp/proxy/session/prompt (SSE stream).
 *
 * Body: { sessionId: string, prompt: string|object|object[], model?: string,
 *         temperature?: number, reasoningEffort?: string }
 *
 * SSE events:
 *   - "sessionUpdate"   → ACP sessionUpdate payload (agent_message_chunk /
 *                         agent_thought_chunk / tool_call_update / etc.)
 *   - "request"         → outbound client request needing a reply
 *                         (correlationId, method, params) — proxy client
 *                         forwards via onRequest() then POSTs back to
 *                         /acp/proxy/permission-response.
 *   - "result"          → final { stopReason, usage } object
 *   - "error"           → { message } (turn failed; res closes after)
 */
async function handleSessionPrompt(req, res, ctx, bridge, official = null) {
  setSseHeaders(res);

  // Read body BEFORE writing first SSE event (can't change status after).
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    res.write(`event: error\ndata: ${JSON.stringify({ message: e?.message ?? String(e) })}\n\n`);
    res.end();
    return;
  }

  const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
  if (!sessionId) {
    res.write(`event: error\ndata: ${JSON.stringify({ message: "sessionId required" })}\n\n`);
    res.end();
    return;
  }

  // Phase 2 first cut — OFFICIAL path (DSH_ACP_USE_OFFICIAL_BRIDGE=1).
  // Deliberately NO auto-fallback to legacy when official is usable: if
  // apply() mount/prompt fails the client sees an error, never a
  // silently-legacy "success". Rollback is the explicit env switch + restart.
  //
  // BUT: when official is ENABLED via env but UNUSABLE (servicesReady=false),
  // we log a one-shot stderr warning AND silently fall back to legacy so the
  // client still gets real output. The warning tells the operator WHY official
  // was skipped — otherwise they'd see model responses and assume official was
  // working. See registerHttpGateway() comment for the dsh 0.1.6-alpha.x
  // root cause.
  if (official?.usable) {
    await handleOfficialSessionPrompt(req, res, ctx, bridge, official, body, sessionId);
    return;
  }
  if (official?.enabled && !official?.servicesReady) {
    // Idempotent one-shot per process: dedupe by missingServices signature.
    const missing = official.missingServices ?? [];
    const detail = missing.length > 0
      ? `missing services [${missing.join(",")}]`
      : `services not ready (probe: ${official.probe?.error ?? "unknown"})`;
    const sig = missing.join(",") || `<error:${official.probe?.error ?? "unknown"}>`;
    if (!official._warnedSig || official._warnedSig !== sig) {
      official._warnedSig = sig;
      process.stderr.write(
        `[dsh-acp] WARNING: official bridge opted-in via env but ${detail}. ` +
        `Falling back to legacy long-runtime. This usually means dsh web profile ` +
        `lacks @deepseek-ai/dsh-llm / dsh-session / dsh-agent packages, or ` +
        `dsh-llm typert codec is incomplete. See ` +
        `docs/实施计划/0.3.0-rc.1-known-gaps.md §八 for the E2E finding.\n`,
      );
    }
  }

  // Long-runtime init may fail (no P2 subpackages / ctx not ready) — surface
  // the error as SSE error event and let dsh-acp.mjs fallback to spawn mode.
  let rt;
  try {
    rt = await ensureLongRuntime(ctx, bridge);
  } catch (e) {
    res.write(`event: error\ndata: ${JSON.stringify({ message: `long-runtime init failed: ${e?.message ?? String(e)}` })}\n\n`);
    res.end();
    return;
  }

  // Attach this SSE writer so acpClient.notify() events flow into the stream.
  // Pass sessionId so handlePermissionResponse can route replies back to the
  // originating writer.
  const writer = new SseWriter(res);
  bridge.attachWriter(writer, sessionId);

  // Phase D (2026-09-18): own a per-turn AbortController so a client
  // disconnect (req "aborted") releases the pending permission Promise. We
  // also forward into long-runtime via _activeAbortController (set by
  // LongRuntime.prompt) so PermissionGate can race gate.resolve against the
  // same signal.
  const turnAbort = new AbortController();
  const onReqAborted = () => turnAbort.abort(req.aborted ? "client disconnected" : undefined);
  req.on("aborted", onReqAborted);
  if (req.aborted) onReqAborted();

  // Inject a per-prompt acpClient into long-runtime so its request() calls
  // route through THIS writer (not the shared bridge-level notify-only client
  // passed during init()). The runtime singleton survives across prompts, so
  // we must restore the previous client in finally.
  const previousLiveClient = rt._liveAcpClient;
  rt._liveAcpClient = makePerPromptAcpClient(writer, turnAbort.signal);

  try {
    const result = await rt.prompt({
      sessionId,
      prompt: body.prompt,
      sessionConfig: {
        model: typeof body.model === "string" ? body.model : undefined,
        temperature: typeof body.temperature === "number" ? body.temperature : undefined,
        reasoningEffort: typeof body.reasoningEffort === "string" ? body.reasoningEffort : undefined,
        // t44 多轮记忆（第 3 层）：把客户端带来的 per-session history 透传给
        // long-runtime。字段名固定为 `messages`（与 long-runtime:311 读取处一致，
        // 条目形状 {role, content} —— 由 long-runtime 的 normalizeMessage 归一）。
        ...(Array.isArray(body.messages) && body.messages.length > 0 ? { messages: body.messages } : {}),
      },
      signal: turnAbort.signal,
    });
    // errvis: prefer result.error (filled by LLMStreamBridge._buildResult
    // when finishReason.kind === "error" / "aborted" with a failure), then
    // finishReason.failure.message, then the t38 cancelled-with-text path.
    // When we have a message we emit BOTH an "error" SSE event (so clients
    // listening on the legacy channel see it) AND `result.error` (and
    // optional `errorCode`) on the result frame. On the success path none of
    // the branches match and nothing is added — output unchanged.
    const errMsg = (typeof result.error === "string" && result.error)
      ? result.error
      : (result.finishReason && result.finishReason.failure
          && typeof result.finishReason.failure.message === "string"
          && result.finishReason.failure.message)
          ? result.finishReason.failure.message
          : (result.stopReason === "cancelled" && typeof result.text === "string" && result.text)
            ? result.text
            : null;
    const errFields = errMsg
      ? { error: errMsg, ...(result.errorCode ? { errorCode: result.errorCode } : {}) }
      : {};
    if (errMsg) {
      writer.emit("error", { message: errMsg, ...(result.errorCode ? { code: result.errorCode } : {}) });
    }
    writer.emit("result", {
      stopReason: result.stopReason,
      usage: result.usage ?? { totalTokens: 0, inputTokens: 0, outputTokens: 0 },
      ...errFields,
    });
  } catch (e) {
    writer.emit("error", { message: e?.message ?? String(e) });
    // Phase D (D3): if we caught a turn failure (provider lookup, stream
    // crash, etc.) AND there are still permission requests pending on this
    // writer, release them with the same error so long-runtime's await
    // unblocks instead of hanging on a never-arriving reply.
    if (writer._pendingRequests && writer._pendingRequests.size > 0) {
      writer.rejectAllPending(`session failed: ${e?.message ?? String(e)}`);
    }
  } finally {
    // Phase D: abort any still-pending requests so the close path below
    // doesn't have to wait for them to settle on their own.
    try { turnAbort.abort("session ended"); } catch { /* best-effort */ }
    rt._liveAcpClient = previousLiveClient;
    bridge.detachWriter(writer);
    writer.close();
    req.removeListener("aborted", onReqAborted);
  }
}

/**
 * Phase 2 first cut — single client session through the official apply() path.
 *
 * NO auto-fallback: on any apply() mount/prompt failure we emit an SSE error
 * and close. The legacy path is NOT consulted. This makes an official-mode
 * regression loud (client sees an error) instead of silently serving legacy —
 * the failure mode the user explicitly ruled out.
 *
 * sessionId semantics: the HTTP layer's `sessionId` is a client-owned LABEL.
 * apply() self-generates a UUID and ignores caller-provided ids, so the router
 * translates label -> apply-UUID internally. Notifications (which carry the
 * apply-UUID) are routed back to THIS writer via the router's per-prompt
 * notifier (single-session, non-concurrent for this first cut).
 *
 * @param {import("node:http").ServerResponse} res
 * @param {object} ctx - dsh cordis context.
 * @param {ReturnType<typeof createNotifyBridge>} bridge
 * @param {{ enabled: boolean, getRouter: () => Promise<object> }} official
 * @param {object} body - parsed POST body (sessionId, prompt, model, ...).
 * @param {string} sessionId - client session label.
 */
async function handleOfficialSessionPrompt(req, res, ctx, bridge, official, body, sessionId) {
  const writer = new SseWriter(res);
  bridge.attachWriter(writer, sessionId);

  const turnAbort = new AbortController();
  const onReqAborted = () => turnAbort.abort(req.aborted ? "client disconnected" : undefined);
  req.on("aborted", onReqAborted);
  if (req.aborted) onReqAborted();

  // H-b 修法 B (2026-10-16): per-turn warn latch. 上游（router）已经做了
  // applyId → client label 翻译；这里是出口防线 —— 假如翻译漏接，告警一次。
  let warnedSessionIdMismatch = false;

  let router;
  try {
    router = await official.getRouter(); // lazy mount; THROWS on failure (no fallback)
  } catch (e) {
    writer.emit("error", { message: `official bridge mount failed: ${e?.message ?? String(e)}` });
    try { turnAbort.abort("mount failed"); } catch {}
    bridge.detachWriter(writer);
    writer.close();
    req.removeListener("aborted", onReqAborted);
    return;
  }

  // #95 Session A: PER-SESSION tool translator. apply() emits OFFICIAL tool
  // frames (tool_call start + tool_call_update finish w/ empty content:[]); the
  // legacy SSE clients downstream digest the LEGACY shape (tool_call_update
  // in_progress + completed w/ rawInput). translate() maps the tool frames and
  // passes message/thought/usage through VERBATIM. A fresh instance is created
  // per prompt call (owns its rawInputByToolCall Map) and discarded here — never
  // cached at session level, so a reused toolCallId across turns can't poison it.
  const translator = createUpdateTranslator();

  try {
    const result = await router.prompt(sessionId, {
      prompt: body.prompt,
      model: typeof body.model === "string" ? body.model : undefined,
      // Forward apply()'s session/update notifications to this SSE writer as
      // { method:"session/update", params } — the legacy envelope (verified in
      // official-bridge-alignment.test). Only the tool frames are translated;
      // every other frame passes through untouched.
      onUpdate: (params) => {
        const { update } = params ?? {};
        for (const out of translator.translate(update)) {
          // H-b 修法 B (2026-10-16): 出口防线 — 断言 sessionId = 本次请求的
          // client label。如果不等于（说明上游没翻译，或修法 A 漏接），改写为
          // sessionId（请求 id）并 warn 一次（同一请求/同一原因只告警 1 次，
          // 避免 SSE 流被警告刷屏）。
          let sid = params?.sessionId;
          if (sid !== sessionId) {
            if (!warnedSessionIdMismatch) {
              process.stderr.write(
                `[dsh-acp warn] http-gateway.handleOfficialSessionPrompt: SSE frame ` +
                `sessionId=${JSON.stringify(sid)} ≠ request sessionId=${JSON.stringify(sessionId)}; ` +
                `rewriting (one-time warn per turn). This indicates upstream did not ` +
                `translate apply() UUID → client label.\n`,
              );
              warnedSessionIdMismatch = true;
            }
            sid = sessionId;
          }
          writer.emit("sessionUpdate", {
            method: "session/update",
            params: { sessionId: sid, update: out },
          });
        }
      },
      signal: turnAbort.signal,
      // T5 (0.5.0, 项 2 装配处): route SERVER-initiated requests (typically
      // session/request_permission) to this turn's SSE writer, then answer the
      // upstream request with whatever the client replies. Reuses the same
      // SseWriter.emitRequest path the legacy runtime already relies on
      // (see makePerPromptAcpClient above + handleServerRequest in proxy-mode).
      onRequest: async (method, params, ctl) => {
        const sig = ctl?.signal ?? turnAbort.signal;
        return writer.emitRequest(method, params, sig);
      },
    });
    // errvis: prefer result.error (filled by LLMStreamBridge._buildResult
    // when finishReason.kind === "error" / "aborted" with a failure), then
    // finishReason.failure.message, then the t38 cancelled-with-text path.
    // When we have a message we emit BOTH an "error" SSE event (so clients
    // listening on the legacy channel see it) AND `result.error` (and
    // optional `errorCode`) on the result frame. On the success path none of
    // the branches match and nothing is added — output unchanged.
    const errMsg = (typeof result.error === "string" && result.error)
      ? result.error
      : (result.finishReason && result.finishReason.failure
          && typeof result.finishReason.failure.message === "string"
          && result.finishReason.failure.message)
          ? result.finishReason.failure.message
          : (result.stopReason === "cancelled" && typeof result.text === "string" && result.text)
            ? result.text
            : null;
    const errFields = errMsg
      ? { error: errMsg, ...(result.errorCode ? { errorCode: result.errorCode } : {}) }
      : {};
    if (errMsg) {
      writer.emit("error", { message: errMsg, ...(result.errorCode ? { code: result.errorCode } : {}) });
    }
    writer.emit("result", {
      stopReason: result.stopReason,
      usage: result.usage ?? { totalTokens: 0, inputTokens: 0, outputTokens: 0 },
      ...errFields,
    });
  } catch (e) {
    // GE-2 (2026-11-15, P0 取证可见性): surface the WHOLE upstream error.
    //
    // Before this, the SSE payload was `{ message }` and nothing else: when the
    // SDK took its non-RequestError fallback the wire error is
    // `{code:-32603, message:"Internal error", data:{details:"<real reason>"}}`,
    // so the one field that carries the diagnosis (`data`) was dropped on the
    // floor and the host logged nothing at all.
    //
    // Null-safety matters here: `code`/`data` are attached ONLY when present, so
    // the payload never contains `data: undefined` (which JSON.stringify would
    // silently drop anyway) and never the string "undefined".
    const errPayload = { message: e?.message ?? String(e) };
    if (e?.code !== undefined && e?.code !== null) errPayload.code = e.code;
    if (e?.data !== undefined) errPayload.data = e.data;
    // `event: error` + single-line `data: <JSON>` framing is unchanged.
    writer.emit("error", errPayload);

    // Same data, one line, on stderr so the host log (/tmp/dsh-web.log) has it
    // even when no SSE client is attached. Capped at 2000 chars: an upstream
    // `data` can carry a whole stack or a large payload, and a log line that
    // long is useless in a terminal.
    try {
      const dataText = e?.data === undefined
        ? String(e?.data)
        : JSON.stringify(e.data);
      const capped = typeof dataText === "string" && dataText.length > 2000
        ? `${dataText.slice(0, 2000)}…(truncated)`
        : dataText;
      process.stderr.write(
        `[dsh-acp errvis] code=${e?.code ?? "none"} message=${JSON.stringify(e?.message ?? String(e))} data=${capped}\n`,
      );
    } catch { /* stderr gone — nothing left to report to */ }
  } finally {
    try { turnAbort.abort("session ended"); } catch { /* best-effort */ }
    bridge.detachWriter(writer);
    writer.close();
    req.removeListener("aborted", onReqAborted);
  }
}

/**
 * Permission-response endpoint — POST /acp/proxy/permission-response.
 *
 * The proxy client (dsh-acp.mjs) calls this AFTER receiving an SSE "request"
 * event, asking the user via ctx.client.request(method, params), and getting
 * back a result. We find the originating writer by sessionId, look up the
 * pending Promise by correlationId, and resolve/reject it.
 *
 * Body: { sessionId: string, correlationId: string,
 *         ok: true, result: any } | { ok: false, error: string }
 *
 * Response (JSON):
 *   - { ok: true } when a pending request was found and resolved
 *   - { ok: false, error } when no active writer / unknown correlationId /
 *     writer already closed (200 either way — caller treats as best-effort)
 */
async function handlePermissionResponse(req, res, _ctx, bridge) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: `invalid body: ${e?.message ?? String(e)}` }));
    return;
  }

  const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
  const correlationId = typeof body.correlationId === "string" ? body.correlationId : "";
  if (!sessionId || !correlationId) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "sessionId and correlationId required" }));
    return;
  }

  const writer = bridge.findWriterBySession(sessionId);
  if (!writer) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "no active writer for session (prompt may have ended)" }));
    return;
  }

  const reply = body.ok === true
    ? { ok: true, result: body.result }
    : { ok: false, error: typeof body.error === "string" ? body.error : "permission request failed" };
  const resolved = writer.resolveRequest(correlationId, reply);

  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: resolved, error: resolved ? undefined : "unknown correlationId (may have timed out)" }));
}

/**
 * Register the HTTP gateway on a dsh web webServer instance.
 *
 * @param {object} ctx - dsh cordis context (for long-runtime + logger)
 * @param {object} ws - webServer service (must expose .register())
 * @param {object} [options]
 * @param {boolean} [options.enablePrompt=true] - register /acp/proxy/session/prompt
 * @returns {ReturnType<typeof createNotifyBridge>} the in-process bridge (caller
 *           may keep it for advanced use; long-runtime uses it internally via
 *           ensureLongRuntime())
 */
export async function registerHttpGateway(ctx, ws, options = {}) {
  const enablePrompt = options.enablePrompt !== false;
  const bridge = createNotifyBridge();

  // Phase 2 first cut: build the official-router handle (lazy mount) ONCE if
  // the env switch is on. `getRouter()` is idempotent. Decoupled from the
  // probe: this env only governs MOUNT; probe is a separate diagnostic (logged).
  // `options.officialEnabled` / `options.officialMountConfig` let tests inject
  // provider/model (e.g. the stub LLM) without polluting process env.
  const officialEnabled = options.officialEnabled ?? officialBridgeEnabled();
  let officialRouter = null;
  // #0.3.0-rc.1 fallback (2026-09-22 E2E finding): when official bridge is
  // opted in via env but the dsh cordis ctx is missing services (llm /
  // sessionPersistence / agents / sessions — common under dsh 0.1.6-alpha.x
  // web profile), apply() returns no frames and the client sees a silent empty
  // SSE stream. We must NOT silently route prompts through that broken path.
  // Below we eagerly probe to learn `servicesReady`; handleSessionPrompt uses
  // `official.usable` (effective "enabled && servicesReady") to decide the
  // route. When the user enabled the env but services are missing we emit a
  // one-shot stderr warning AND fall back to the legacy long-runtime path so
  // the client sees real model output instead of an empty stream.
  let officialProbe = null;
  if (officialEnabled) {
    try {
      // NOTE: probe runs ONCE at registerHttpGateway time. If dsh ever supports
      // lazy service injection (services registered after this mount), the
      // cached servicesReady would stay false and official would never route.
      // Known limitation — do not auto-re-probe per request (expensive).
      officialProbe = await probeOfficialBridge(ctx);
    } catch (e) {
      officialProbe = { servicesReady: false, error: `probe threw: ${e?.message ?? String(e)}` };
    }
  }
  // U3: one greppable line per boot telling which path was taken and why.
  try {
    const policyMode = officialBridgePolicy(process.env);
    ctx?.logger?.info?.(officialBridgeLogLine(
      resolveOfficialBridge({ mode: options.officialEnabled === undefined ? policyMode : (officialEnabled ? "on" : "off"), probe: officialProbe }),
    ));
  } catch { /* logging is best-effort */ }

  const official = {
    enabled: officialEnabled,
    servicesReady: officialProbe?.servicesReady ?? false,
    missingServices: officialProbe?.missingServices ?? [],
    // Probe result, attached so handleSessionPrompt's "enabled && services not
    // ready" fallback warning branch can read .error across the function-scope
    // boundary (the local `officialProbe` is NOT visible inside handleSessionPrompt).
    probe: officialProbe,
    // NOTE: getter uses `this` — destructuring `const { usable } = official`
    // would break the binding. No current callers destructure it; keep access
    // via `official.usable`.
    get usable() {
      return this.enabled && this.servicesReady;
    },
    async getRouter() {
      if (officialRouter === null) {
        officialRouter = createOfficialAcpRouter(ctx, options.officialMountConfig ?? resolveOfficialMountConfig());
      }
      return officialRouter;
    },
  };
  if (officialEnabled) {
    try {
      // 打印**真实**策略与 env 原值（勿写死 =1：未设 env 时为 auto，写死会误导
      // 「被显式强开」的判断，见 2026-12-01 真机验收登记）。
      const _mode = officialBridgePolicy(process.env);
      const _raw = process.env?.[OFFICIAL_BRIDGE_ENV];
      const _rawTxt = typeof _raw === "string" && _raw.trim() !== "" ? _raw.trim() : "<unset>";
      process.stderr.write(`[dsh-acp] official bridge ENABLED (policy=${_mode}, ${OFFICIAL_BRIDGE_ENV}=${_rawTxt}); /acp/proxy/session/prompt routes via apply()\n`);
    } catch { /* best-effort log */ }
  }

  // Probe is always on — used by dsh-acp.mjs to detect "long mode available".
  ws.register({
    kind: "exact",
    path: "/acp/proxy/probe",
    handler: async (req, res) => handleProbe(req, res, ctx),
  });

  if (enablePrompt) {
    ws.register({
      kind: "exact",
      path: "/acp/proxy/session/prompt",
      handler: async (req, res) => handleSessionPrompt(req, res, ctx, bridge, official),
    });
    // Permission reply endpoint — proxy client POSTs the Obsidian Agent Client's
    // response here after receiving an SSE "request" event. Routes by
    // sessionId + correlationId back to the originating writer's pending
    // Promise (see SseWriter.emitRequest / resolveRequest).
    ws.register({
      kind: "exact",
      path: "/acp/proxy/permission-response",
      handler: async (req, res) => handlePermissionResponse(req, res, ctx, bridge),
    });
  }

  // M0.2 WARM-UP (2026-09-18): fire-and-forget ensureLongRuntime so the probe
  // endpoint returns longReady=true on first request. Without this, dsh web
  // cold cache shows longReady=false and obsidian's first prompt takes the
  // spawn-hint fallback path (slower; user reports first-prompt lag).
  //
  // Failure semantics: warm-up is non-fatal — handleSessionPrompt's own
  // ensureLongRuntime() call will retry on the first real prompt. We bound
  // the warm-up to 5s so a slow cordis ctx init can't hang registerHttpGateway
  // (which itself is called from ctx.inject(["webServer"], ...) and must
  // return promptly to avoid blocking plugin apply).
  //
  // Phase 2 first cut — SKIP the legacy warm-up in official mode. The legacy
  // LongRuntime.init() installs an `agent/pre-step` listener (and an
  // `approval/request` listener) on the SHARED cordis ctx. apply() mounts its
  // OWN `agent/pre-step` listener on the same ctx; when the legacy listener is
  // present (it neither calls `next()` nor returns a value, so it collapses the
  // pre-step middleware chain), every apply() turn dies with "Cannot read
  // properties of undefined (reading 'kind')" at dsh-agent's `decision.kind`.
  // In official mode long-runtime is never used, so its hooks must not be
  // installed onto a ctx that apply() owns. (Verified empirically: installing a
  // no-op `agent/pre-step` listener alone reproduces the failure; the
  // `approval/request` listener alone does not.)
  if (enablePrompt && !officialEnabled) {
    const warmUp = ensureLongRuntime(ctx, bridge);
    const warmUpTimer = setTimeout(() => {
      try {
        process.stderr.write(
          "[dsh-acp] long-runtime warm-up still pending after 5s (continuing; lazy init will retry on first prompt)\n",
        );
      } catch {}
    }, 5000);
    warmUpTimer.unref?.();
    warmUp
      .then(() => {
        clearTimeout(warmUpTimer);
      })
      .catch((e) => {
        clearTimeout(warmUpTimer);
        try {
          process.stderr.write(
            `[dsh-acp] long-runtime warm-up failed (lazy init will retry on first prompt): ${e?.message ?? e}\n`,
          );
        } catch {}
      });
  }

  return bridge;
}
