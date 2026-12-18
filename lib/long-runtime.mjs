// lib/long-runtime.mjs — In-process long-running ACP adapter for P2.
//
// Architecture (P2 roadmap):
//   - dsh-acp runs IN-PROCESS inside dsh (via the cordis plugin index.mjs),
//     sharing dsh's cordis ctx so we can directly call ctx.llm.stream(),
//     ctx.on('agent/pre-step'), ctx.on('approval/request'), etc.
//   - Each prompt turn subscribes to LLM stream chunks and translates them to
//     ACP sessionUpdate notifications (agent_message_chunk / agent_thought_chunk /
//     tool_call_update / usage_update / ...).
//   - Permission gating: 4 modes (default/acceptEdits/dontAsk/bypassPermissions)
//     delegated to lib/permission-gate.mjs.
//
// Lifecycle:
//   P1.0 (skeleton) — init() throws placeholder; spawn fallback handles turns.
//   P1.5 (this commit) — init() succeeds; prompt() wires ctx.llm.stream() to
//                        the LLMStreamBridge and emits sessionUpdates over
//                        the ACP client. Permission gate + approval/request
//                        bridge still pending (P2.0).
//   P2.0 — 4-mode PermissionGate + agent/pre-step + approval/request wiring.
//   P2.5 — per-session temperature/reasoningEffort in ctx.llm.stream options.

import { LLMStreamBridge } from "./llm-event-bridge.mjs";
import { PermissionGate } from "./permission-gate.mjs";

// Constant for the ACP request_permission method. Centralized so a future
// SDK rename is a one-line change.
const ACP_METHOD_REQUEST_PERMISSION = "session/request_permission";

/**
 * @typedef {Object} LongRuntimeInitOptions
 * @property {object} cordisCtx - dsh's cordis context (or a compatible mock).
 *           Must expose `.llm.stream(options)` returning an async iterable of
 *           dsh StreamChunks, and `.on(event, listener)` for later P2.0 hooks.
 * @property {object} acpClient - ACP SDK client surface. Must expose
 *           `.notify(method, params)` for sessionUpdate pushes.
 * @property {object} [permissionConfig] - from resolvePermissionConfig(). P2.0
 *           will consume this; P1.5 only stores it for forward compatibility.
 * @property {string} [cwd] - working directory (used for archive metadata).
 * @property {string} [model] - default model id when sessionConfig omits one.
 * @property {boolean} [registerAgentHooks] - default true. Set false when the
 *           official ACP bridge is active. Rationale (T5, 2026-11-15): cordis
 *           waterfall hooks are registered on an APP-WIDE list shared by every
 *           plugin in the host process, so a legacy listener is never
 *           "inert". This legacy approval listener speaks the OLD
 *           `(event, reply)` reply-API and never calls `next()`, so it would
 *           sit in the host's own approval chain (including Web-GUI sessions)
 *           and shadow whoever answers after it. In official mode apply() owns
 *           the chain, so the legacy pair must not be installed.
 *           NOTE this is defense-in-depth, NOT the T5 fix: the live-host hang
 *           was reproduced with this flag already `false` and was caused by a
 *           host bundle's forwarding listener (see acp-official-router.mjs).
 */

/**
 * @typedef {Object} PromptParams
 * @property {string} sessionId
 * @property {string|object|object[]} prompt - raw ACP prompt (text or blocks).
 * @property {AbortSignal} [signal] - cancellation signal; honored between chunks.
 * @property {object} [sessionConfig] - per-session overrides:
 *   { model?: string, temperature?: number, reasoningEffort?: string,
 *     messages?: Message[] }
 */

/**
 * @typedef {Object} SessionConfig
 * @property {string} [model]
 * @property {number} [temperature]
 * @property {string} [reasoningEffort]
 * @property {Array<object>} [messages] - prior conversation history
 */

/**
 * Long-running ACP adapter.
 *
 * Lifecycle:
 *   const rt = new LongRuntime();
 *   await rt.init({ cordisCtx, acpClient, ... });
 *   const result = await rt.prompt(params);  // per turn
 *   await rt.dispose();                       // on session close / adapter exit
 */
export class LongRuntime {
  constructor() {
    /** @type {object|null} */
    this.cordisCtx = null;
    /** @type {object|null} */
    this.acpClient = null;
    /** @type {object|null} */
    this.permissionConfig = null;
    /** @type {string|null} */
    this.cwd = null;
    /** @type {string|null} */
    this.defaultModel = null;
    this._initialized = false;
    this._agentListeners = []; // [{ event, listener }] for P2.0 cleanup
    /**
     * Per-turn AbortController created on each prompt() so the
     * approvalListener can race gate.resolve against the same cancellation
     * signal that the upstream proxy uses. Phase B aligns with the official
     * claude-agent-acp `raceWithAbort` primitive (no wall-clock timeout).
     *
     * @type {AbortController|null}
     */
    this._activeAbortController = null;
  }

  /**
   * Initialize the long runtime with the dsh cordis ctx and ACP client.
   *
   * P1.5: stores references and validates ctx.llm.stream exists.
   * P2.0: also wires agent/pre-step (push tool_call_update pending) +
   *       approval/request (delegate to PermissionGate) listeners on the
   *       cordis ctx, so tool execution becomes visible + gated in ACP.
   *
   * @param {LongRuntimeInitOptions} opts
   */
  async init(opts) {
    if (process.env.DSH_ACP_P1_1_PROBE === "1") {
      const c = opts?.cordisCtx;
      const sg = (k) => {
        try { const v = c?.get?.(k); return v === undefined ? "undefined" : v === null ? "null" : typeof v; }
        catch (e) { return "ERR:" + (e?.message ?? e); }
      };
      const sk = () => {
        try { return c && typeof c === "object" ? Object.keys(c).slice(0, 40) : null; }
        catch (e) { return ["ERR:" + (e?.message ?? e)]; }
      };
      const report = {
        ts: new Date().toISOString(),
        "ctx.get('agentLoop')": sg("agentLoop"),
        "ctx.get('agents')": sg("agents"),
        "ctx.get('sessions')": sg("sessions"),
        "ctx.get('llm')": sg("llm"),
        "ctx.get('tools')": sg("tools"),
        "ctx.get('systemPrompt')": sg("systemPrompt"),
        "ctx.get('sessionProjections')": sg("sessionProjections"),
        "ctx.get('acp')": sg("acp"),
        "ctx.get('logger')": sg("logger"),
        keys: sk(),
      };
      process.stderr.write("[P1-1-PROBE] " + JSON.stringify(report) + "\n");
      try {
        const al = c?.get?.("agentLoop");
        if (al) {
          process.stderr.write("[P1-1-PROBE] agentLoop ctor=" + (al.constructor?.name ?? "?") + "\n");
          process.stderr.write("[P1-1-PROBE] agentLoop.create fn=" + typeof al.create + " createAgent fn=" + typeof al.createAgent + " resume fn=" + typeof al.resume + "\n");
        }
      } catch (e) {
        process.stderr.write("[P1-1-PROBE] agentLoop deep-probe ERR=" + (e?.message ?? e) + "\n");
      }
    }
    if (process.env.DSH_ACP_P1_1_PROBE === "1") {
      const g = (k) => { try { return opts?.cordisCtx?.get?.(k, false); } catch (e) { return null; } };
      const fib = (() => {
        try { const f = opts?.cordisCtx?.fiber; return f ? { uid: String(f.uid ?? "null"), state: f.state } : "no-fiber"; }
        catch (e) { return "ERR:" + (e?.message ?? e); }
      })();
      const probe = (svc) => {
        if (!svc || typeof svc !== "object") return { type: typeof svc };
        return {
          ctor: svc.constructor?.name ?? "?",
          hasStream: typeof svc.stream,
          hasCreate: typeof svc.create,
          hasCreateAgent: typeof svc.createAgent,
          hasResume: typeof svc.resume,
          keys: Object.keys(svc).slice(0, 8),
        };
      };
      process.stderr.write("[P1-1-PROBE-STRICT-FALSE] " + JSON.stringify({
        ts: new Date().toISOString(),
        "ctx.fiber": fib,
        "llm": probe(g("llm")),
        "agentLoop": probe(g("agentLoop")),
        "agents": probe(g("agents")),
        "sessions": probe(g("sessions")),
        "tools": probe(g("tools")),
        "systemPrompt": probe(g("systemPrompt")),
        "sessionProjections": probe(g("sessionProjections")),
      }) + "\n");
    }
    if (!opts || !opts.cordisCtx) {
      throw new Error("LongRuntime.init: cordisCtx is required");
    }
    if (!opts.acpClient) {
      throw new Error("LongRuntime.init: acpClient is required");
    }
    // Validate ctx.llm.stream exists so we fail fast with a clear message
    // rather than deep inside the first prompt turn.
    //
    // Note (2026-09-17 P3.0 e2e): `ctx.llm` property access throws
    //   "cannot get property \"llm\" without inject" when dsh-acp's frame does
    //   not declare `llm` in its `inject` array (index.mjs exports inject=[]).
    //   cordis's `ctx.get("llm")` performs a runtime service lookup that does
    //   NOT enforce the inject-declaration guard (returns undefined when the
    //   service is absent), matching the lazy-lookup idiom used across this
    //   project (session-panel.mjs:299, index.mjs:139). Fall back to direct
    //   property access for non-cordis test hosts (plain object ctx).
    const llm =
      opts.cordisCtx.get?.("llm") ??
      opts.cordisCtx.llm;
    if (!llm || typeof llm.stream !== "function") {
      throw new Error(
        "LongRuntime.init: cordisCtx.llm.stream() not available — " +
          "host contract drift (inScope floor: dsh 0.1.6-alpha.1+, see engines.dsh) " +
          "or not loaded inside a dsh process.",
      );
    }

    this.cordisCtx = opts.cordisCtx;
    this.llm = llm;
    this.acpClient = opts.acpClient;
    // Phase B: drop the 5-minute wall-clock default. PermissionGate now
    // races the requester against an AbortSignal (no auto-time-out). The
    // caller still passes editTools so service aliases stay consistent.
    this.permissionConfig = opts.permissionConfig ?? {
      mode: "default",
      editTools: ["Edit", "Write", "MultiEdit", "NotebookEdit"],
    };
    this.cwd = opts.cwd ?? null;
    this.defaultModel = opts.model ?? null;
    this.gate = new PermissionGate(this.permissionConfig);
    this._initialized = true;

    // P2.0 step 2: subscribe to agent/pre-step + approval/request events so
    // tool execution becomes visible + gated. Both listeners are stored in
    // _agentListeners so dispose() can detach cleanly.
    //
    // T5 (0.5.0): `registerAgentHooks: false` in OFFICIAL mode. cordis
    // waterfall hooks live on an app-wide list, so these legacy listeners are
    // NOT isolated to our own sessions: `approvalListener` below speaks the old
    // `(event, reply)` reply-API and never calls `next()`, which would shadow
    // every later answerer in the host's chain. See the option's JSDoc for the
    // full rationale and for why this is defense-in-depth rather than the fix.
    // Default (undefined) keeps the legacy behaviour unchanged.
    if (opts?.registerAgentHooks !== false) {
      this._registerAgentHooks();
    } else {
      this._hooksSkippedForOfficialBridge = true;
    }
  }

  /**
   * Register agent/pre-step + approval/request listeners on the cordis ctx.
   * Tool calls become observable (pending → in_progress → completed via the
   * chunk-mapper) and approval decisions are delegated to PermissionGate.
   */
  _registerAgentHooks() {
    if (!this.cordisCtx || typeof this.cordisCtx.on !== "function") return;

    // pre-step fires before each tool call. We push a "pending" tool_call_update
    // so Obsidian's UI can show the tool queued before it runs.
    //
    // This is a cordis `waterfall` listener (NOT a side-effect hook). The dsh
    // agent-loop dispatcher (dsh-agent-loop/lib/index.js:911) does:
    //   const decision = await this.dispatch.waterfall("agent/pre-step", args, fallback)
    //   if (decision.kind === "reject") return decision
    // In cordis 4.x, the listener signature is `(...args, next)` and `next()`
    // runs the next listener (or the fallback that returns `{ kind: "enter",
    // messages }`). The listener MUST return next()'s result; returning
    // undefined breaks the chain → `decision` is undefined → the
    // `decision.kind` access throws "Cannot read properties of undefined
    // (reading 'kind')". See memory dsh-legacy-prestep-conflicts-with-apply.
    const preStepListener = async (event, next) => {
      try {
        const update = this._buildPendingToolUpdate(event);
        if (update) await this._notifyUpdate(event?.sessionId ?? null, update);
      } catch {
        /* best-effort */
      }
      return next?.() ?? { kind: "enter", messages: event?.messages ?? [] };
    };
    this.cordisCtx.on("agent/pre-step", preStepListener);
    this._agentListeners.push({ event: "agent/pre-step", listener: preStepListener });

    // approval/request is dsh's hook for "may I run this tool?". We resolve
    // via PermissionGate and reply allow/deny to the listener.
    const approvalListener = async (event, reply) => {
      try {
        const decision = await this.gate.resolve(
          {
            toolName: event?.toolName ?? event?.name ?? "unknown",
            args: event?.args ?? event?.input,
            reason: event?.reason,
          },
          event?.toolCallId ?? event?.id ?? "tc-unknown",
          // Wrap acpRequester so PermissionGate can call request_permission.
          this._buildAcpRequester(),
          // Phase B: race against the active turn's abort signal. If the
          // upstream proxy / turn / session cancels, gate.resolve rejects
          // with AbortError instead of hanging until 5min → deny.
          this._activeAbortController?.signal,
        );
        if (decision.outcome === "deny") {
          reply?.reject?.(decision.reason ?? "permission denied");
        } else {
          reply?.accept?.();
        }
      } catch (err) {
        // AbortError propagation: reject the dsh approval with the same
        // semantic so dsh stops the in-progress tool instead of stalling.
        if (err && err.name === "AbortError") {
          reply?.reject?.(err.message ?? "aborted");
          return;
        }
        reply?.reject?.(err?.message ?? String(err));
      }
    };
    this.cordisCtx.on("approval/request", approvalListener);
    this._agentListeners.push({ event: "approval/request", listener: approvalListener });
  }

  /**
   * Build a "pending" tool_call_update from a dsh pre-step event. Returns
   * null when the event doesn't carry enough info to surface one.
   */
  _buildPendingToolUpdate(event) {
    const toolCallId = event?.toolCallId ?? event?.id;
    const toolName = event?.toolName ?? event?.name;
    if (!toolCallId || !toolName) return null;
    return {
      sessionUpdate: "tool_call_update",
      toolCallId,
      title: toolName,
      status: "pending",
    };
  }

  /**
   * Build a PermissionGate-compatible acpRequester that calls the ACP
   * client's request_permission JSON-RPC method. The current session id is
   * captured per-call via the active prompt turn (passed in via sessionId).
   * Falls back to a no-op if no client is wired.
   */
  _buildAcpRequester() {
    return {
      request: async (toolCallId, title, options) => {
        const live = this._liveAcpClient;
        if (!live || typeof live.request !== "function") return "deny";
        try {
          const res = await live.request(ACP_METHOD_REQUEST_PERMISSION, {
            sessionId: this._activeSessionId ?? "",
            toolCallId,
            title,
            options,
          });
          // ACP returns { outcome: { outcome: "selected" | "cancelled", optionId?: string } }
          // Map optionId back to our gate vocabulary EXACTLY (P0-1, 2026-10-14):
          // the ids are now declared in permission-gate.mjs, so match precisely
          // instead of guessing by prefix.
          const opt = res?.outcome?.optionId ?? "";
          if (opt === "allow-once") return "allow_once";
          if (opt === "allow-always") return "allow_always";
          if (opt === "reject") return "reject_once";
          if (res?.outcome?.outcome === "cancelled") return "reject_once";
          return "deny";
        } catch {
          return "deny";
        }
      },
    };
  }

  /**
   * Run one ACP prompt turn.
   *
   * Flow:
   *   1. Extract text from params.prompt
   *   2. Build GenerateOptions from sessionConfig + defaultModel + history
   *   3. ctx.llm.stream(options) → async iterable of StreamChunks
   *   4. LLMStreamBridge.pump(stream) emits sessionUpdates via acpClient
   *   5. Return { stopReason, usage, text? } to the ACP server
   *
   * @param {PromptParams} params
   * @returns {Promise<{
   *   stopReason: "end_turn"|"max_tokens"|"max_turn_requests"|"refusal"|"cancelled",
   *   usage?: object,
   *   text?: string
   * }>}
   */
  async prompt(params) {
    this._requireInitialized();

    const promptText = extractPromptText(params.prompt);
    const sessionConfig = params.sessionConfig ?? {};
    // Phase B: own AbortController per turn. The caller-provided signal (if
    // any) triggers ours, and the approvalListener can race gate.resolve
    // against this._activeAbortController.signal so a turn cancel propagates
    // all the way into the pending permission request.
    this._activeAbortController = new AbortController();
    const linkAbort = (e) => this._activeAbortController.abort(e?.reason);
    if (params.signal) {
      if (params.signal.aborted) {
        this._activeAbortController.abort(params.signal.reason);
      } else {
        params.signal.addEventListener("abort", linkAbort, { once: true });
      }
    }
    const options = buildStreamOptions({
      promptText,
      sessionConfig,
      defaultModel: this.defaultModel,
      history: sessionConfig.messages ?? [],
      cwd: this.cwd,
    });

    // Inject ToolSchema[] so the LLM can produce tool_call events. Without
    // options.tools, the upstream dsh wire sees no tool definitions and the
    // turn ends with stopReason=end_turn (no tool_call ever emitted) — the
    // hop 0 blocker. collectToolSchemas is best-effort and returns [] on
    // any failure, so this assignment only fires when at least one tool is
    // available — preserving the prior empty-tools behavior for headless
    // / unit-test contexts that don't expose systemPrompt/tools.
    //
    // A3 (2026-10-13): this path has NO tool executor — it calls
    // ctx.llm.stream() exactly once and never runs a tool or re-prompts with
    // the result. Exposing tool schemas therefore lets the model REQUEST a
    // tool (finishReason=tool-calls) and then end with zero visible text
    // (verified via [A3-DIAG]). Gate it behind DSH_ACP_LONG_TOOLS (default
    // OFF) so the default proxy/long path does not tempt the model into
    // unexecutable tool calls. Enable only if a real executor is wired in.
    const toolsEnabled = String(process.env.DSH_ACP_LONG_TOOLS ?? "").trim().toLowerCase();
    const tools = toolsEnabled === "1" || toolsEnabled === "true" || toolsEnabled === "on"
      ? await collectToolSchemas(this.cordisCtx)
      : [];
    if (tools.length > 0) {
      options.tools = tools;
    }
    // D4 (卡 -98): hand the per-turn signal to the LLM request. dsh-llm
    // declares `signal?: AbortSignal` on LlmRequest (types.d.ts:299) and its
    // adapters must honour it, so this is what actually stops token
    // generation on session/cancel — aborting `_activeAbortController` alone
    // only released the permission wait (line 290). Always our own controller,
    // never params.signal directly, so the finally-block teardown below stays
    // the single owner of its lifecycle.
    options.signal = this._activeAbortController.signal;

    // Bridge: owns one MapperState + lifecycle. Each turn gets its own
    // bridge so concurrent turns (future) wouldn't share state.
    const updates = [];
    // Accumulate text per messageId so a legacy caller (or the dsh web route)
    // can render the final answer without re-reading session state. Keyed by
    // messageId so reasoning + text blocks don't clobber each other.
    const textByMessage = new Map();
    // Make the active sessionId + live acp client reachable to the
    // permission-gate's acpRequester (built once at init). When the prompt
    // handler in dsh-acp.mjs swaps rt.acpClient per turn, it sets this too.
    this._activeSessionId = params.sessionId;
    const bridge = new LLMStreamBridge({
      // P2-3 (R142): tell the mapper which model this stream runs so
      // usage_update.size resolves a real context-window ceiling instead of 0.
      // `options` already carries the resolved {provider, model} from
      // buildStreamOptions(); passing it through is pure plumbing.
      target: { provider: options.provider, model: options.model },
      // t38 错误可见：把流错误落到 stderr 并留存，避免上游失败被静默吞掉
      // （NO_ADAPTER / provider 错配过去只表现为 cancelled 而无原因）。
      onError: (err) => {
        this._lastStreamError = err;
        try {
          process.stderr.write(`[dsh-acp] llm stream error: ${err && err.message ? err.message : String(err)}\n`);
        } catch { /* best-effort */ }
      },
      onUpdate: async (update) => {
        // Push to the ACP client as a sessionUpdate notification.
        await this._notifyUpdate(params.sessionId, update);
        updates.push(update);
        if (update.sessionUpdate === "agent_message_chunk" && update.content?.text) {
          // P3.1 C1 fix: ACCUMULATE instead of overwrite. Previously this
          // was a no-op overwrite (both branches did set() with the same
          // value), which meant the finalText only ever held the LAST
          // chunk's text. With incremental deltas the LAST chunk is a
          // single delta, not the cumulative text — so finalText was
          // truncated to one delta's worth of chars. After C1 fix, the
          // chunk-mapper skips the redundant block-end snapshot when
          // deltas have already streamed (deltasSent=true), so this
          // accumulator builds the canonical text from the deltas alone.
          // The accumulator is also robust if the snapshot path is taken
          // (single-frame producers without deltas): existing="" + snapshot
          // = snapshot, same finalText as before.
          textByMessage.set(
            update.messageId,
            (textByMessage.get(update.messageId) ?? "") + update.content.text,
          );
        }
      },
    });

    // Kick off the stream. ctx.llm.stream is an AsyncIterable — Bridge.pump
    // iterates it and accumulates the result. Use the llm reference resolved
    // in init() (which tolerates non-injected cordis ctx via ctx.get("llm")).
    let result;
    try {
      const stream = this.llm.stream(options);
      result = await bridge.pump(stream);
    } catch (err) {
      // If ctx.llm.stream itself throws synchronously (e.g. provider lookup
      // failed before the first pull), the bridge never sees the stream.
      // Surface this to the caller as a cancelled turn — the spawn fallback
      // (or higher-level error handling) decides how to escalate.
      return {
        stopReason: "cancelled",
        text: `[long-runtime] stream failed: ${err?.message ?? String(err)}`,
      };
    } finally {
      // Phase B: tear down the per-turn abort signal + listener regardless of
      // outcome. A late abort after the turn resolves must not leak into the
      // next prompt's wait, and the listener must be detached to avoid the
      // EventEmitter holding a stale closure.
      try {
        if (params.signal) params.signal.removeEventListener("abort", linkAbort);
      } catch {
        /* best-effort */
      }
      this._activeAbortController = null;
    }

    // Final text = concatenation of all messageId buckets in insertion order.
    // For single-message streams (most turns) this collapses to the full text.
    const finalText = Array.from(textByMessage.values()).join("");
    return {
      stopReason: result.stopReason,
      usage: result.usage ?? undefined,
      text: finalText || undefined,
      // errvis(t42): 透传 LLMStreamBridge._buildResult() 填的字段。
      // ⚠️ 这里是「中间透传层」——历史上只挑 3 个字段重建对象，导致上游新加的
      // error/errorCode/finishReason 在此被静默丢弃，下游 gateway 的转发条件
      // 永不触发（Windows 回归 Step 4「仍静默」的真正根因）。
      // 用条件 spread：正常 end_turn 路径**不引入新 key**，保持逐字节兼容。
      ...(result.error !== undefined ? { error: result.error } : {}),
      ...(result.errorCode !== undefined ? { errorCode: result.errorCode } : {}),
      // T43-F1: only pass finishReason when it carries a failure —
    // normal end_turn must not leak a {kind:'stop'} placeholder downstream.
    ...(result.finishReason?.failure ? { finishReason: result.finishReason } : {}),
    };
  }

  /** Release resources held by this runtime (event subscriptions, timers). */
  async dispose() {
    // Tear down any agent/* listeners registered during init (P2.0).
    if (this.cordisCtx && typeof this.cordisCtx.off === "function") {
      for (const { event, listener } of this._agentListeners) {
        try {
          this.cordisCtx.off(event, listener);
        } catch {
          /* best-effort cleanup */
        }
      }
    }
    this._agentListeners = [];
    // Phase B: abort any in-flight permission wait so dispose doesn't hang on
    // a gate.resolve that's awaiting an unresponsive client.
    try {
      this._activeAbortController?.abort?.("LongRuntime disposed");
    } catch {
      /* best-effort */
    }
    this._activeAbortController = null;
    this.gate?.clearCache?.();
    this.gate = null;
    this._activeSessionId = null;
    this._liveAcpClient = null;
    this.cordisCtx = null;
    this.acpClient = null;
    this.permissionConfig = null;
    this.cwd = null;
    this.defaultModel = null;
    this._initialized = false;
  }

  // --- internals -----------------------------------------------------------

  _requireInitialized() {
    if (!this._initialized) {
      throw new Error("LongRuntime.prompt: not initialized — call init() first");
    }
  }

  /**
   * Send one sessionUpdate to the ACP client. Wraps client.notify so the
   * rest of the file only knows the abstract "send an update" verb.
   *
   * 0.3.6: resolves the client as `_liveAcpClient ?? acpClient` — same outlet
   * priority as request() / _buildAcpRequester() below. Reading `acpClient`
   * only was the 0.3.4/0.3.5 regression (see the long note in the body).
   *
   * @param {string} sessionId
   * @param {object} update - ACP sessionUpdate payload (already shaped by
   *                         chunk-mapper).
   */
  async _notifyUpdate(sessionId, update) {
    // 0.3.6 hotfix — 0.3.4/0.3.5 regression introduced by commit 9462c8e.
    // index.mjs pre-initializes this singleton at boot ([H1] long-mode
    // pre-init, and startLong()) with `acpClient: { notify: async () => {} }`
    // — a no-op stub, used because init() must run before the cordis services
    // are available. Because that pre-init sets `_initialized`, the HTTP
    // gateway's ensureLongRuntime() early-returns (lib/http-gateway.mjs) and
    // never installs its bridge-backed client. Reading `this.acpClient` here
    // therefore dropped EVERY sessionUpdate on the proxy/long path — the
    // default path of the Obsidian plugin — so the panel rendered an empty
    // answer with no error (0 frames of session/update, only `result`).
    // request() / _buildAcpRequester() already route through _liveAcpClient
    // (the gateway swaps in a per-turn client for the duration of each
    // prompt); this aligns the notify outlet with them.
    const client = this._liveAcpClient ?? this.acpClient;
    if (!client || typeof client.notify !== "function") {
      return; // no client → drop on the floor (test/dev convenience)
    }
    try {
      await client.notify("session/update", { sessionId, update });
    } catch {
      // Notify errors must not kill the stream — the next chunk may still
      // succeed. P3.0 will add structured error logging.
    }
  }
}

// --- module-level helpers --------------------------------------------------

/**
 * Extract prompt text from ACP's polymorphic prompt payload.
 *
 * Mirrors dsh-acp.mjs::extractPromptText so long mode behaves the same as
 * spawn mode for the same input.
 *
 * @param {string|object|object[]} prompt
 * @returns {string}
 */
export function extractPromptText(prompt) {
  if (typeof prompt === "string") return prompt;
  if (Array.isArray(prompt)) {
    return prompt
      .map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : ""))
      .join("\n");
  }
  if (prompt && Array.isArray(prompt.content)) {
    return prompt.content
      .map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : ""))
      .join("\n");
  }
  return String(prompt ?? "");
}

/**
 * Collect ToolSchema[] from the cordis ctx so ctx.llm.stream() can emit
 * GenerateOptions.tools. Without this, the LLM never sees tool definitions
 * and never produces tool_call events — the "hop 0 blocker" symptom.
 *
 * Mirrors dsh-agent-loop's wire (verified against dsh 0.2.1-alpha.1 —
 * lib/index.js:907 for the assemble call, :1273 for the tools spread):
 *   const assembly = await loopCtx.systemPrompt.assemble(...)
 *   ...header.tools !== void 0 ? { tools: header.tools } : {}
 *
 * Strategy (best-effort, never throws):
 *   1. Preferred: ctx.systemPrompt.assemble({}) → asm.tools
 *      Applies dsh's canonical tool ordering + scope rules. This is what
 *      agent-loop uses, so dsh-acp stays consistent with the upstream wire.
 *   2. Fallback: ctx.tools.wireSchemas(undefined) → { schemas }
 *      When systemPrompt service is unavailable (older dsh, stripped boot,
 *      or tests) but the ToolRuntime is registered, fall through.
 *   3. Empty array on any failure (service absent, scope mismatch, throw).
 *      The prompt still runs without tools — same behavior as before this
 *      fix. We log a warning via ctx.logger (if present) and return [].
 *
 * @param {object} ctx - cordis ctx (or any object exposing get(name) lazy
 *                       lookup, or plain service properties for tests).
 * @returns {Promise<Array<{name:string, description:string,
 *           parameters:object, deferLoading?:true}>>}
 */
export async function collectToolSchemas(ctx) {
  // Exported for unit tests at test/long-runtime-tools-injection.test.mjs
  // so the hop 0 blocker fix can be asserted without spinning up a full
  // cordis ctx. Production callers invoke it via prompt()'s call site.
  if (!ctx) return [];
  // Lazy lookup that doesn't enforce cordis's inject-declaration guard
  // (matches the init() resolution at lib/long-runtime.mjs:120 and the
  // index.mjs:139 lazy-lookup idiom).
  const get = (name) =>
    typeof ctx.get === "function" ? ctx.get(name) : ctx[name];
  try {
    const sp = get("systemPrompt");
    if (sp && typeof sp.assemble === "function") {
      const asm = await sp.assemble({});
      if (Array.isArray(asm?.tools) && asm.tools.length > 0) {
        return asm.tools;
      }
    }
    const tools = get("tools");
    if (tools && typeof tools.wireSchemas === "function") {
      const { schemas } = tools.wireSchemas(undefined) ?? {};
      if (Array.isArray(schemas) && schemas.length > 0) {
        return schemas;
      }
    }
    return [];
  } catch (err) {
    try {
      ctx.logger?.warn?.(
        "[dsh-acp] collectToolSchemas failed:",
        err?.message ?? String(err),
      );
    } catch {
      /* best-effort logger */
    }
    return [];
  }
}

/**
 * Build the GenerateOptions object that ctx.llm.stream() expects.
 *
 * @param {Object} input
 * @param {string} input.promptText
 * @param {SessionConfig} input.sessionConfig
 * @param {string|null} input.defaultModel
 * @param {Array<object>} input.history
 * @param {string|null} input.cwd
 * @returns {object} GenerateOptions
 */
export function buildStreamOptions(input) {
  const { promptText, sessionConfig, defaultModel, history } = input;
  // Test 5: a model id that is empty / null / whitespace-only is treated as
  // "not supplied" so defaultModel is used for BOTH provider and model.
  const rawModel =
    typeof sessionConfig.model === "string" ? sessionConfig.model.trim() : sessionConfig.model;
  const rawDefault = typeof defaultModel === "string" ? defaultModel.trim() : defaultModel;
  // [H3c-1 修法 3] 纵深防御：即便 init 路径未 seed defaultModel，prompt 时
  // 仍兜底到 DSH_ACP_DEFAULT_MODEL env 与硬编码 HARDCODED（与
  // lib/http-gateway.mjs:475 HTTP_GATEWAY_HARDCODED_MODEL 同源；long-runtime
  // 不 import http-gateway 避免循环依赖）。
  const model =
    rawModel ||
    rawDefault ||
    process.env.DSH_ACP_DEFAULT_MODEL ||
    "jl-token/DeepSeek-V4-Flash";
  if (!model) {
    throw new Error(
      "LongRuntime.prompt: no model configured. Set sessionConfig.model or " +
        "runtime.defaultModel (e.g. from session_config_options).",
    );
  }
  // Tests 1-4,6,7,8: resolve (provider, bareModel). Provider priority is
  //   1. explicit sessionConfig.provider
  //   2. the provider part of the effective model id ("provider/model")
  //   3. the provider part of defaultModel
  //   4. THROW — never invent the literal "default" (that is what produced
  //      NO_ADAPTER: no adapter registered for provider "default").
  const { provider, model: bareModel } = resolveProviderAndModel({
    model,
    explicitProvider: sessionConfig.provider,
    defaultModel: rawDefault,
  });

  const messages = [];
  if (Array.isArray(history)) messages.push(...history.map(normalizeMessage));
  messages.push({ role: "user", content: [{ type: "text", text: promptText }] });

  /** @type {object} */
  const options = {
    provider,
    model: bareModel,
    messages,
  };
  if (typeof sessionConfig.temperature === "number") {
    options.temperature = sessionConfig.temperature;
  }
  if (sessionConfig.reasoningEffort) {
    options.reasoningEffort = sessionConfig.reasoningEffort;
  }
  return options;
}

/**
 * Normalize a single message into dsh's expected shape.
 *
 * Why this exists (2026-09-17 P3.0 e2e): dsh's LlmRuntime calls
 * `content.some(...)` on the user message content, which requires `content`
 * to be an array of typed parts (`[{ type, text }]` etc.). Passing
 * `content: "plain string"` (the previous shape) produced a terminal
 * `content.some is not a function` error chunk that the bridge mapped to
 * `stopReason: "cancelled"` — Obsidian saw nothing.
 *
 * Rules:
 *   - `content` already an array → leave as-is (preserve any image/audio parts).
 *   - `content` a string → wrap as `[{ type: "text", text: content }]`.
 *   - `content` null/undefined/missing → empty parts array (dsh treats as
 *     tool-result etc.; we don't synthesise text).
 *   - `role` and other top-level fields pass through unchanged.
 *
 * @param {object} m
 * @returns {object}
 */
function normalizeMessage(m) {
  if (!m || typeof m !== "object") return { role: "user", content: [] };
  const { role, content, ...rest } = m;
  let normalized;
  if (Array.isArray(content)) normalized = content;
  else if (typeof content === "string")
    normalized = [{ type: "text", text: content }];
  else normalized = [];
  return { ...rest, role: role ?? "user", content: normalized };
}

/**
 * Split a model id into `{ provider, model }` at the FIRST "/", treating a
 * leading or trailing slash (no provider/model material on both sides) as a
 * malformed / bare id rather than a split.
 *
 * dsh convention: "provider/model" → first segment is the provider.
 * Bare ids (no "/", or a malformed "/x" / "x/") yield `provider: null` so the
 * caller can fall through to another source instead of inventing a provider.
 *
 * @param {string} id
 * @returns {{provider: string|null, model: string}}
 */
function splitProviderModel(id) {
  const slash = id.indexOf("/");
  if (slash > 0 && slash < id.length - 1) {
    return { provider: id.slice(0, slash), model: id.slice(slash + 1) };
  }
  return { provider: null, model: id };
}

/**
 * Resolve `{ provider, model }` for ctx.llm.stream(). See buildStreamOptions.
 *
 * Priority:
 *   1. `explicitProvider` (sessionConfig.provider) — wins outright.
 *   2. the provider part of `model` ("provider/model").
 *   3. the provider part of `defaultModel`.
 *   4. throw a readable error — the adapter MUST NOT hand a fabricated
 *      "default" provider to dsh (that is the NO_ADAPTER root cause).
 *
 * `model` is always returned bare (provider prefix stripped when present).
 *
 * @param {{model: string, explicitProvider?: string, defaultModel?: string|null}} input
 * @returns {{provider: string, model: string}}
 */
function resolveProviderAndModel({ model, explicitProvider, defaultModel }) {
  const split = splitProviderModel(model);
  const provider = explicitProvider || split.provider || splitProviderModel(defaultModel ?? "").provider;
  if (!provider) {
    throw new Error(
      `LongRuntime.prompt: cannot determine a provider for model "${model}". ` +
        `Pass a "provider/model" id, set sessionConfig.provider, or configure ` +
        `agent-default-model for the profile. ` +
        `(the adapter refuses to fabricate a placeholder provider — dsh would ` +
        `answer NO_ADAPTER)`,
    );
  }
  // If the effective model carried the provider prefix, strip it; otherwise
  // keep the id as-is (it was already bare).
  const bareModel = split.provider ? split.model : model;
  return { provider, model: bareModel };
}

/** Singleton accessor — at most one LongRuntime per process. */
let _singleton = null;

/**
 * Get (or lazily create) the process-wide LongRuntime instance.
 *
 * @returns {LongRuntime}
 */
export function getLongRuntime() {
  if (!_singleton) _singleton = new LongRuntime();
  return _singleton;
}

/** Reset the singleton (used by tests / dispose flows). */
export function resetLongRuntime() {
  _singleton = null;
}
