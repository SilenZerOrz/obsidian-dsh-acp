// dsh-acp — cordis plugin entry.
//
// Registers the `dsh.acp` service and manages the standalone dsh-acp ACP
// adapter process (dsh-acp.mjs) as a child of the DeepSeek Harness context.
//
// The adapter's ACP *server binary* stays standalone (`bin: dsh-acp`, see
// dsh-acp.mjs) so a GUI ACP client (Obsidian Agent Client) can spawn it
// directly. This plugin provides the complementary "harness-managed" path:
// it exposes a `dsh.acp` service to other DSH plugins and keeps the adapter
// process running (forwards env, restarts on crash, disposes on teardown).
//
// Enabled via `dsh plugin --profile <name> add dsh-acp` (see cordis.patch.yml),
// which inserts the entry defined here into the profile's plugin tree.
//
// P1b: 在 web profile 下注入 /api-session/* 路由（前端面板 lib/client.js
// 经 fetch 调后端，复用 P1a 的 session-manage.mjs / archive-store.mjs）。
// webServer 是可选 host 服务且晚挂载——apply 期 ctx.get('webServer') 仍为空，
// 必须经 ctx.inject(['webServer'], ...) 在服务可用时再注册路由；headless /
// 无 Web 的 profile（CI 冒烟、CLI-only 场景）回调永不执行，ACP adapter 与
// manage CLI 路径不受影响，插件不因缺服务抛错激活失败。
//
// P2 升级：路由同时读 / 写 dsh 原生会话（sp.list / sp.readFrom / agents.create），
// 让左侧侧栏能看见 Obsidian 导入的会话、可 dsh 接续、共享工具 + preset + 自动压缩。
// sessionPersistence / agents / workspaceRegistry / sessionProjectionCache / agentPresets
// / llm / agentDefaultModel 都是可选 host 服务——handler 闭包内通过 ctx.get(...) 延迟
// 读取；任一缺失时原生路由返回 503（旧 ~/.dsh-acp 路由仍可用），不阻塞 ACP adapter /
// manage CLI。注册入口把 ctx 一并传给 registerSessionPanelRoutes（handler 需访问 host
// 服务），与 dsh-chat-import 同样的晚挂载策略。

// 2026-09-17 S6 fix：cordis logger 在某些 profile 不接 stdout（只有内部 buffer），
// 实测 dsh-cost-meter 用 console.log 才能看见 [dsh-cost-meter] 已加载。
// 给 dsh-acp 加 console.log 双写兜底，避免排查时以为 plugin 没加载 / runtime 没生效。
//
// D11（0.4.3 A6）：双写文件**不再无条件**落到一个固定的全局可写目录。
//   - 开关：`DSH_ACP_DEBUG=1`（未设 = 不写文件；`0/false/no/off` 等同关闭）。
//   - 路径：`<DSH_ACP_LOG_DIR>/dsh-acp-debug.log`，未设 `DSH_ACP_LOG_DIR` 时
//     落在 `<DSH_HOME>/logs/`（`DSH_HOME` 未设 = `~/.dsh`）。
//   - 轮转：复用 dsh-acp.mjs 的口径 —— `DSH_ACP_LOG_MAX_BYTES`（默认 5MB）/
//     `DSH_ACP_LOG_KEEP`（默认 2），超限后 `.1 .2 …` 滚动，永不无限增长。
//   - 打开时带 `O_NOFOLLOW`（平台支持时）：拒绝跟随符号链接，避免被预置链接
//     诱导写任意文件。目录以 0600 文件创建，仅本用户可读。
// 兼容说明：仍要看旧固定路径的运维，可显式 `DSH_ACP_DEBUG=1 DSH_ACP_LOG_DIR=/tmp`；
// 默认不再产生任何全局可写路径下的文件。
import { closeSync, constants as fsConstants, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const DEBUG_TRUTHY = /^(1|true|yes|on)$/i;
const _debugEnabled = DEBUG_TRUTHY.test(String(process.env.DSH_ACP_DEBUG ?? "").trim());
const _debugLogDir = (() => {
	const explicit = String(process.env.DSH_ACP_LOG_DIR ?? "").trim();
	if (explicit) return explicit;
	const dshHome = String(process.env.DSH_HOME ?? "").trim() || join(homedir(), ".dsh");
	return join(dshHome, "logs");
})();
const _debugLogPath = _debugEnabled ? join(_debugLogDir, "dsh-acp-debug.log") : null;
const _debugLogMaxBytes = (() => {
	const n = Number(process.env.DSH_ACP_LOG_MAX_BYTES);
	return Number.isFinite(n) && n > 0 ? n : 5 * 1024 * 1024;
})();
const _debugLogKeep = (() => {
	const n = Number(process.env.DSH_ACP_LOG_KEEP);
	return Number.isInteger(n) && n >= 0 ? n : 2;
})();

/** 超限轮转：`.1 .2 …` 逐位后移，超过 KEEP 的丢弃（与 dsh-acp.mjs 同口径）。 */
function _rotateDebugLog() {
	let size = 0;
	try { size = statSync(_debugLogPath).size; } catch { return; } // 尚无文件
	if (size < _debugLogMaxBytes) return;
	for (let i = _debugLogKeep; i >= 1; i--) {
		try { renameSync(`${_debugLogPath}.${i}`, `${_debugLogPath}.${i + 1}`); } catch { /* 空位 */ }
	}
	try { renameSync(_debugLogPath, `${_debugLogPath}.1`); } catch {}
	try { rmSync(`${_debugLogPath}.${_debugLogKeep + 1}`, { force: true }); } catch {}
}

/**
 * 追加一行到调试日志（仅在 `DSH_ACP_DEBUG=1` 时生效）。
 * `O_NOFOLLOW` 在支持的平台拒绝符号链接；文件以 0600 创建。
 */
function _appendDebugLog(text) {
	if (!_debugLogPath) return;
	try {
		mkdirSync(_debugLogDir, { recursive: true, mode: 0o700 });
		_rotateDebugLog();
		const flags = fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0);
		const fd = openSync(_debugLogPath, flags, 0o600);
		try { writeSync(fd, text); } finally { closeSync(fd); }
	} catch { /* 诊断写入永远不得影响主流程 */ }
}

const _acpLog = (level, msg) => {
	const line = `[dsh-acp] ${msg}`;
	// eslint-disable-next-line no-console
	if (level === "error") console.error(line);
	else if (level === "warn") console.warn(line);
	else console.log(line);
	// S6 debug：写到独立文件，绕过任何 stdout 屏蔽问题（D11：受开关控制 + 轮转）
	_appendDebugLog(`${new Date().toISOString()} [${level}] ${line}\n`);
};
// 模块顶层自检：apply() 都不跑，至少知道 module 被 require 了
_acpLog("info", "module TOP-LEVEL loaded (file=index.mjs pid=" + process.pid + " ppid=" + process.ppid + ")");

// 2026-09-17 S6 回滚：删 EMERGENCY-1/2/3 sync spawn 块（48-103 行）。
// 选项 D 已确认 = Obsidian 端独立 spawn `node dsh-acp.mjs`，完全绕开 dsh web
// 加载 index.mjs 这一段 cordis fiber 死锁区。Obsidian Agent Client 配置 custom
// agent = `node /path/to/dsh-acp.mjs` 即可（v0.2.x 原始设计），不再依赖 dsh web
// 加载 index.mjs / DshAcpService 构造函数内的任何 ctx.on("app/ready") / setTimeout
// 兜底。S6 详细根因与方案对比见踩坑经验 obsidian-dsh-acp-S6-cordis-event-lifecycle踩坑.md。

import { Service } from "@deepseek-ai/cordis";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import z from "@deepseek-ai/schemastery";
import { registerSessionPanelRoutes } from "./web/session-panel.mjs";
import { registerHttpGateway, resolveHttpGatewayDefaultModel } from "./lib/http-gateway.mjs";
import { createOfficialAcpRouter } from "./lib/acp-official-router.mjs";
import { probeOfficialBridge } from "./lib/official-acp-bridge.mjs";
import { officialBridgePolicy, resolveOfficialBridge, officialBridgeLogLine, resolveOfficialActive } from "./lib/official-bridge-policy.mjs";
import { resolveRuntimeConfig, resolvePermissionConfig } from "./lib/runtime-switch.mjs";
import { hasP2Apis, probeHostApiSurface, hostApiSurfaceSummary } from "./lib/version-detect.mjs";

/**
 * Manages the dsh-acp ACP adapter subprocess for the harness and exposes the
 * `dsh.acp` service so other plugins can interact with it.
 */
export class DshAcpService extends Service {
	/** The spawned adapter ChildProcess (null until started). */
	process = null;

	/**
	 * @param ctx - cordis context this service is mounted on.
	 * @param config - plugin config.
	 */
	constructor(ctx, config = {}, internal = {}) {
		super(ctx, "dsh.acp");
		this.config = config;
		this._stopped = false;
		this._backoffMs = 0;
		this._restartTimer = null;
		this._longRt = null;
		this._longReady = false; // [H1 / G1b-5] long runtime 就绪标志（跨作用域，供 trigger 闸）
		// D5：boot 兜底定时器的句柄（3s 无条件兜底 + 5s 老路径兜底 + 轮询 interval）。
		// stop() 必须逐个 clear —— 否则 dispose 之后它们仍会调 trigger() → start() → spawn。
		this._bootTimers = new Set();
		this._bootTimer = null; // 3s 无条件兜底句柄（_bootTimers 里的主定时器，便于直接查看）
		// D5：spawn 的注入缝（默认 node:child_process::spawn）。单测用 stub 计数，
		// 不依赖真宿主就能复跑「stop() 后不再 spawn」的时序。
		this._spawnImpl = internal.spawnImpl ?? spawn;
		// U3（2026-11-03）：官方桥启用策略与「挂载结果」在 apply() 里于构造前解析好，
		// 经 internal 注入 —— trigger() 定义在类作用域、看不到 apply() 的局部变量，
		// 若直接引用 apply() 的 const 会在 boot 触发时抛 ReferenceError（node --check 查不出）。
		// 独立实例化（无 internal）时回退：按 env 解析策略、挂载结果视为「未挂载」。
		this._officialPolicy = internal.officialPolicy ?? officialBridgePolicy(process.env);
		this._officialMountOutcome = internal.officialMountOutcome
			?? Promise.resolve({ mounted: false, reason: "standalone instance (no mount outcome)" });

		// headless profile MUST stay spawn — long mode requires cordis ctx,
		// which the cordis plugin already has, but a headless profile is meant
		// for stateless CLI usage where spawning is the only safe default.
		if (config.profile === "headless" && config.runtime?.mode === "long") {
			ctx.logger?.warn?.("[dsh-acp] runtime.mode='long' is incompatible with profile='headless'; forcing 'spawn'");
			config = { ...config, runtime: { ...(config.runtime || {}), mode: "spawn" } };
			this.config = config;
		}

		if (config.spawn !== false) {
			// Start the adapter once the harness app is ready.
			//
			// 2026-09-17 S6 fix: dsh 0.1.6-alpha.1 removed the `app/ready` cordis
			// event (the web app no longer emits it — readiness is signalled by
			// `loader.await()` resolving + connection+webServer services present,
			// see @deepseek-ai/dsh-web-app/lib/index.js:213-216). We must await
			// loader.await() ourselves instead of relying on ctx.on("app/ready").
			//
			// Implementation: 多次重试 `ctx.get("loader")`（cordis service lookup
			// 在 plugin apply 时不一定就绪），拿到后 await()。失败 fallback
			// 老路径 app/ready + 5s setTimeout 兜底，确保 0.1.5-rc.x 也 work。
			let _bootTriggered = false;
			const trigger = async (reason) => {
				// D5：dispose/stop 之后到达的兜底触发一律作废。定时器句柄虽已在
				// stop() 里清理，但 loader.await() / app/ready 等回调不经过定时器，
				// 它们同样可能晚于 dispose 触发 —— 这里是最后一道闸。
				if (this._stopped) {
					_acpLog("info", `boot trigger ignored after stop（trigger=${reason}）`);
					return;
				}
				if (_bootTriggered) return;
				// [H1 / G1b-5] long 已就绪则跳过整条 spawn 兜底（不 spawn、不与 long 双起）。
				if (this._longReady) {
					_bootTriggered = true;
					_acpLog("info", `[H1] long 已就绪，跳过 spawn 兜底（trigger=${reason}）`);
					return;
				}
				_bootTriggered = true;
				_acpLog("info", `boot trigger: ${reason} — resolving runtime mode`);
				const env = { ...process.env, DSH_IN_CORDIS: "1" };
				if (config.runtime?.mode) env.DSH_ACP_RUNTIME_MODE = config.runtime.mode;
				// U3（2026-11-03）：官方桥是否生效，以「挂载点的实测结果」为准 ——
				// 两者必须互斥（legacy long 的 agent/pre-step 会打爆 apply() 的中间件链）。
				//   · env=1（显式）→ 直接 spawn（保留旧语义，不等挂载结果）
				//   · auto        → 等挂载结果（最长 2s；超时按「未挂载」处理 → legacy long）
				let mountOutcome = null;
				if (this._officialPolicy === "auto") {
					mountOutcome = await Promise.race([
						this._officialMountOutcome,
						new Promise((r) => setTimeout(() => r({ mounted: false, reason: "mount outcome timeout (2s)" }), 2000)),
					]);
					_acpLog("info", `[U3] official mount outcome: mounted=${mountOutcome?.mounted === true} (${mountOutcome?.reason ?? "n/a"})`);
				}
				const officialActive = resolveOfficialActive(this._officialPolicy, mountOutcome);
				const rtConfig = resolveRuntimeConfig(env, { officialActive });
				const useLong = rtConfig.mode === "long";
				const msg = `effective runtime mode = ${rtConfig.mode} (P2 APIs available: ${hasP2Apis()}; spawnFallback: ${rtConfig.spawnFallback})`;
				_acpLog("info", msg);
				this.ctx?.logger?.info?.(`[dsh-acp] ${msg}`);
				// a1-audit G2: surface silent long-runtime API drift. Never throws,
				// never blocks boot — missing markers are reported, not enforced.
				try {
					const api = probeHostApiSurface(this.ctx);
					if (api.missing.length > 0) {
						const drift = `host API surface drift — missing: ${api.missing.join(", ")} (long-runtime tool wiring may degrade silently)`;
						_acpLog("warn", drift);
						this.ctx?.logger?.warn?.(`[dsh-acp] ${drift}`);
					} else {
						_acpLog("info", hostApiSurfaceSummary(this.ctx));
					}
				} catch {
					// probe is diagnostic only; never let it affect boot
				}
				// T5 (0.5.0): when the official bridge is active, apply() OWNS the ctx
				// (it mounts its own agent/pre-step + approval/request listeners). The
				// legacy long-runtime's listeners would then compete for the SAME
				// events, and its approval/request listener swallows the approval
				// dispatch: the bridging never reaches the official ACP path, so
				// `session/request_permission` is never sent and the turn hangs at
				// `approval/asked` (no `approval/decided`) — verified on the live host
				// 2026-11-15. Skip the legacy hooks in official mode; the official
				// bridge translates `approval/request` into `session/request_permission`
				// itself (dsh-acp/lib/index.js:1093).
				// D5：await 官方桥挂载结果最长 2s，期间可能已 dispose —— 再判一次。
				if (this._stopped) {
					_acpLog("info", `boot aborted after stop (trigger=${reason})`);
					return;
				}
				const boot = useLong ? this.startLong({ registerAgentHooks: !officialActive }) : this.start();
				boot
					.then((rt) => {
						_acpLog("info", `boot resolved: useLong=${useLong} rt=${rt ? rt.constructor.name : "null"}`);
					})
					.catch((err) => {
						const errMsg = `startLong() failed (${err && err.message ? err.message : String(err)}); falling back to spawn`;
						_acpLog("error", `boot REJECTED: ${err && err.stack ? err.stack : String(err)}`);
						if (useLong && rtConfig.spawnFallback) {
							_acpLog("warn", errMsg);
							this.ctx?.logger?.warn?.(`[dsh-acp] ${errMsg}`);
							return this.start().catch((e2) => {
								_acpLog("error", `start() spawn fallback ALSO failed: ${e2 && e2.message ? e2.message : String(e2)}`);
								throw e2;
							});
						}
						_acpLog("error", String(err));
						this.ctx?.logger?.error?.(String(err));
					});
			};

			// R158（C7 / cordis 4.2）：app/ready 兜底监听器的注册与护栏。
			//   4.0/4.1 的 `emit()` 在**第一个同步 throw** 处中断整次分发；4.2 改成
			//   「跑完全部监听器，再把同步 throw 聚合成 AggregateError」。两种语义下
			//   本插件都应满足同一组性质：
			//     ① 自己的监听器同步不抛、也不把异步拒绝漏成 unhandledRejection
			//        （4.2 会把返回的 promise 拒绝记进 listener 的 logger；4.0/4.1 不会，
			//         直接变成进程级 unhandledRejection）—— 所以这里显式 catch。
			//     ② `prepend: true`：让兜底先于宿主既有 app/ready 监听器执行。
			//        4.2 无论如何都会跑到我们；4.0/4.1 里若宿主的监听器先抛，整次
			//        emit 就断了，我们的 boot 触发权会丢 —— prepend 是旧版唯一的保证。
			//        trigger 自身幂等（`_bootTriggered`），提前执行不会改变语义。
			const registerAppReadyFallback = (reason) => {
				ctx.on("app/ready", () => {
					try {
						const pending = trigger(reason);
						if (pending && typeof pending.then === "function") {
							pending.catch((e) => _acpLog("error", `app/ready trigger rejected: ${e?.message ?? String(e)}`));
						}
					} catch (e) {
						// 4.2 会聚合；4.0/4.1 会中断他人 —— 两种都不该由我们引起。
						_acpLog("error", `app/ready listener threw: ${e?.message ?? String(e)}`);
					}
				}, { prepend: true });
			};

			const tryLoaderAwait = (attempt = 0) => {
				const loader = ctx.get?.("loader");
				if (loader && typeof loader.await === "function") {
					_acpLog("info", `loader service found (attempt ${attempt}); calling await()`);
					loader
						.await()
						.then(() => trigger("loader.await() resolved"))
						.catch((e) => _acpLog("error", `loader.await() rejected: ${e?.message ?? String(e)}`));
					return true;
				}
				return false;
			};

			// 优先：用 inject 等 loader service
			if (typeof ctx.inject === "function") {
				ctx.inject(["loader"], (loaderCtx) => {
					_acpLog("info", `ctx.inject([loader]) fired (loader=${loaderCtx?.loader?.constructor?.name})`);
					if (!tryLoaderAwait(0)) {
						_acpLog("warn", "loader service still missing after inject; falling back to polling + setTimeout");
						// 兜底：轮询 + 老路径
						let polls = 0;
						const poll = setInterval(() => {
							// D5：stop() 已清掉的 interval 若还跑到这里（竞态），直接退出。
							if (this._stopped) { clearInterval(poll); return; }
							polls += 1;
							if (tryLoaderAwait(polls)) { clearInterval(poll); this._bootTimers.delete(poll); }
							else if (polls > 20) { clearInterval(poll); this._bootTimers.delete(poll); _acpLog("warn", "polling exhausted after 20 tries; using setTimeout fallback"); }
						}, 250);
						this.trackBootTimer(poll);
						registerAppReadyFallback("legacy app/ready event");
						this.trackBootTimer(setTimeout(() => trigger("setTimeout 5s hard fallback"), 5000));
					}
				});
			} else {
				// 无 inject — 老路径
				registerAppReadyFallback("legacy app/ready event (no inject)");
				this.trackBootTimer(setTimeout(() => trigger("setTimeout 5s (no inject)"), 5000));
			}

			// S6 fix 兜底：3s setTimeout 总是触发，不依赖任何 event / service 是否 ready。
			// dsh 0.1.6-alpha.1 + cordis-plugin-loader 时序不确定（ctx.inject 回调可能
			// 永远不触发），但 dsh web 整体 boot 后 3s 内一定可以 spawn 子进程。
			// S4 测试验证：在 dsh web 起来后 3s 触发 trigger，能成功 spawn dsh-acp.mjs。
			// D5：句柄进 _bootTimers，stop() 会清掉（原来是裸 setTimeout，清不了）。
			this._bootTimer = this.trackBootTimer(
				setTimeout(() => trigger("setTimeout 3s unconditional fallback"), 3000),
			);
		}

		// Tie adapter shutdown to the owning fiber's disposal.
		//
		// R158（C7 / cordis 4.2）：原来这里是 `ctx.on("dispose", () => this.stop())`，
		// 但 cordis **从不 emit `"dispose"` 事件**（4.0.2 / 4.1.0 / 4.2.0 实测一致：
		// `fiber.dispose()` 只发 `internal/status`）。也就是说那条监听器在三个版本上
		// 都不会被调用 —— `stop()` 实际只靠别处/人工调用。上游 `@deepseek-ai/dsh-acp`
		// 的 teardown 用的是 `ctx.effect()`（`lib/index.js:1328`），这里对齐它：
		//   · 注册即「本 fiber 拥有」，fiber unload 时按后进先出执行撤销函数；
		//   · 4.2 起 emit 聚合错误的改变与「中途注销」时序都碰不到 effect 链；
		//   · `stop()` 幂等（`_stopped` 置位 + `?.` 守卫），重复触发无害。
		// 兼容：cordis 之外的 stub ctx（单测里偶有）没有 effect 时退回旧写法，
		// 但那只是尽力而为 —— 真宿主一律走 effect。
		if (typeof ctx.effect === "function") {
			ctx.effect(() => () => this.stop(), "dsh-acp.teardown");
		} else {
			ctx.on("dispose", () => this.stop());
		}
	}

	/** Absolute path to the standalone ACP adapter (dsh-acp.mjs). */
	adapterPath() {
		if (this.config.adapterPath) return this.config.adapterPath;
		return fileURLToPath(new URL("dsh-acp.mjs", import.meta.url));
	}

	/**
	 * Spawn the dsh-acp adapter as a child of this harness process.
	 * Returns the ChildProcess, or the existing one if already running.
	 *
	 * P2 long-mode: when `runtime.mode === "long"` the cordis plugin hosts the
	 * long-runtime IN-PROCESS (no child spawn) so it can access dsh's cordis
	 * ctx directly. For long mode, the caller should use `startLong()` instead.
	 */
	async start() {
		// D5：dispose/stop 之后绝不再 spawn。原来只判 `this.process`，而 stop()
		// 已把它置 null ⇒ 兜底定时器晚到时会真的起一个孤儿适配器。
		if (this._stopped) {
			_acpLog("warn", "start() ignored: service already stopped (no spawn)");
			return null;
		}
		if (this.process) return this.process;
		// A scheduled restart that hasn't fired yet is superseded by a manual start.
		this.clearRestartTimer();
		this.abortController?.abort();
		this.abortController = new AbortController();

		const dshBin =
			process.env.DSH_BIN ??
			process.env.DSH_ACP_DSH ??
			(process.env.DSH_HOME ? `${process.env.DSH_HOME}/bin/dsh` : undefined) ??
			"dsh";

		const child = this._spawnImpl(process.execPath, [this.adapterPath()], {
			stdio: ["pipe", "pipe", "pipe"],
			env: {
				...process.env,
				DSH_BIN: dshBin,
				DSH_PROFILE: this.config.profile ?? process.env.DSH_PROFILE ?? "headless",
				// 子进程恒定 spawn：走到 start() 就是「要起子进程」这条路，long 由
				// 父进程承载（startLong()），不靠 env 转述。子进程读
				// DSH_ACP_RUNTIME_MODE（lib/runtime-switch.mjs），这里写成字面量。
				DSH_ACP_RUNTIME_MODE: "spawn",
				DSH_ACP_SPAWN_FALLBACK: this.config.runtime?.spawnFallback === false ? "false" : "true",
				DSH_ACP_PERMISSION_MODE: this.config.permission?.mode ?? "default",
				// Phase B: timeoutMs is deprecated — only forward when the
				// operator has explicitly set one (mostly for backward
				// diagnostic visibility). The new PermissionGate ignores it.
				...(this.config.permission?.timeoutMs !== undefined
					? { DSH_ACP_PERMISSION_TIMEOUT_MS: String(this.config.permission.timeoutMs) }
					: {}),
				DSH_ACP_PERMISSION_EDIT_TOOLS: (this.config.permission?.editTools ?? ["Edit", "Write", "MultiEdit", "NotebookEdit"]).join(","),
				DSH_ACP_PERMISSION_ENABLE_ROOT_BYPASS: this.config.permission?.enableRootBypass === true ? "true" : "false",
				...this.config.env,
			},
			signal: this.abortController.signal,
		});

		child.stdout?.on("data", (d) => this.ctx?.logger?.info?.(d.toString().trimEnd()));
		child.stderr?.on("data", (d) => this.ctx?.logger?.warn?.(d.toString().trimEnd()));

		child.on("exit", (code, signal) => {
			const aborted = this.abortController?.signal.aborted ?? false;
			this.process = null;
			this.abortController = null;
			if (aborted || this._stopped) return; // intentional shutdown
			this.ctx?.logger?.warn?.(`dsh-acp adapter exited unexpectedly (code=${code} signal=${signal}); restarting`);
			this.scheduleRestart();
		});

		this.process = child;
		// It got back up: give the next crash a fresh, low backoff delay.
		this._backoffMs = BACKOFF_MIN;
		this.ctx?.logger?.info?.(`dsh-acp adapter started (pid=${child.pid})`);
		return child;
	}

	/**
	 * P2 long mode: host long-runtime IN-PROCESS so it can directly access
	 * the harness's cordis ctx (ctx.llm / ctx.agents / ctx.sessionPersistence).
	 * No child spawn, no IPC. P1.0: throws a placeholder error from the
	 * long-runtime's init(); P1.5 will wire ctx.llm.stream and agent events.
	 *
	 * Returns the singleton LongRuntime instance on success.
	 */
	async startLong(opts = {}) {
		if (this._longRt) return this._longRt;
		const { getLongRuntime } = await import("./lib/long-runtime.mjs");
		const rt = getLongRuntime();
		await rt.init({
			cordisCtx: this.ctx,
			acpClient: { notify: async () => {} }, // [P1-1] temporary stub for long mode boot
			permissionConfig: resolvePermissionConfig(),
			cwd: process.cwd(),
			model: resolveHttpGatewayDefaultModel(), // [H3c-1] seed defaultModel 兜底（修法 1）
			// T5: official mode leaves the ctx to apply() — see the call site.
			registerAgentHooks: opts?.registerAgentHooks !== false,
		});
		this._longRt = rt;
		return rt;
	}

	/** Schedule a restart with exponential backoff to avoid a crash loop (REQ-05). */
	scheduleRestart() {
		if (this._stopped) return;
		// First crash: wait BACKOFF_MIN; double each retry up to BACKOFF_MAX.
		const delay = this._backoffMs || BACKOFF_MIN;
		this._backoffMs = Math.min(delay * 2, BACKOFF_MAX);
		this.ctx?.logger?.info?.(`dsh-acp adapter restart in ${delay}ms`);
		this._restartTimer = setTimeout(() => {
			this._restartTimer = null;
			if (this._stopped) return;
			this.start().catch((err) => this.ctx?.logger?.error?.(String(err)));
		}, delay);
	}

	clearRestartTimer() {
		if (this._restartTimer) {
			clearTimeout(this._restartTimer);
			this._restartTimer = null;
		}
	}

	/**
	 * D5：把已调度的 boot 兜底定时器登记进 `_bootTimers`，返回原句柄。
	 * 保持调用点仍是直白的 `setTimeout(() => trigger(...), N)`，只多一层句柄登记 ——
	 * 这样 grep 定时器调用点不会因为修复而失明。已触发的句柄再 clear 一次无害。
	 * @param {any} handle - setTimeout / setInterval 的返回值
	 */
	trackBootTimer(handle) {
		this._bootTimers.add(handle);
		return handle;
	}

	/** D5：清理全部尚未触发的 boot 兜底定时器。 */
	clearBootTimers() {
		for (const handle of this._bootTimers) {
			clearTimeout(handle);
			clearInterval(handle);
		}
		this._bootTimers.clear();
		this._bootTimer = null; // 3s 主兜底句柄同步失效
	}

	/** Stop the adapter if it is running. */
	async stop() {
		this._stopped = true;
		this.clearRestartTimer();
		// D5：3s/5s 兜底与轮询 interval 都在这里清 —— 否则 dispose 后它们仍会
		// trigger() → spawn 出孤儿 dsh-acp.mjs（两个进程同时写 ~/.dsh-acp 索引）。
		this.clearBootTimers();
		this.abortController?.abort();
		if (this.process) {
			this.process.kill("SIGTERM");
			this.process = null;
		}
		if (this._longRt) {
			try { await this._longRt.dispose(); } catch { /* ignore */ }
			this._longRt = null;
		}
	}

	/** Dispose: stop the adapter before the owning fiber is torn down. */
	async dispose() {
		await this.stop();
	}
}

// Backoff window for crash-restart (REQ-05).
const BACKOFF_MIN = 250;
const BACKOFF_MAX = 30000;

/** Plugin identity and integrated config schema. */
export const name = "dsh-acp";
// 2026-09-17 S6: dsh-cost-meter 等参考实现都用空 inject + apply() 里 ctx.inject()。
// 真正的 "我依赖 loader service" 声明在 apply() 里通过 ctx.inject(["loader"], ...) 做。
export const inject = [];

/** Config: `{ spawn?, adapterPath?, profile?, env?, runtime?, permission?, enableWebPanel? }`.
 * 用 @deepseek-ai/schemastery 的 z.object，cordis 才能识别 `~standard`，
 * 否则手写 plain object 会让 resolveConfig 访问 Config["~standard"]（undefined）
 * 触发 "Cannot read properties of undefined (reading 'validate')"。
 *
 * P2 additions:
 *   - `runtime.mode` — "long" (in-process) or "spawn" (child dsh-acp.mjs). Default "spawn"
 *     to keep the current behavior; long mode is opt-in via Config or env.
 *   - `runtime.spawnFallback` — if true (default), long init failure falls back to spawn.
 *   - `permission.{mode,editTools,enableRootBypass}` — 4-mode permission gate; consumed by
 *     both the cordis plugin (long) and the spawned adapter (env-mirrored). The legacy
 *     `permission.timeoutMs` is now optional and ignored (see the Phase B
 *     permission-linkage notes in the project's local dev docs).
 */
export const Config = z.object({
	spawn: z.boolean().default(true),
	adapterPath: z.string().default(""),
	profile: z.string().default("headless"),
	env: z.dict(z.any()).default({}),
	// P1b 面板：是否向 dsh web 注册 /api-session/* 路由。
	// v0.2.3 起 **默认开启**（恢复 npm 发布版含 dsh web UI 面板：lib/client.js + 后端
	// 路由 /api-session/*）。v0.2.1 曾拆分隐藏 UI 表面（后端保留），仅作测试版分支；
	// v0.2.3 整合 #28 归档删除 + #30 subTab 合并 + #22 FE-1 模型供应商切换——UI 必含。
	// 仍可通过 `enableWebPanel: false` 显式关闭。headless / CI 无 webServer 时默认
	// 行为不变（ctx.inject 回调不触发，路由不挂）。
	enableWebPanel: z.boolean().default(true),
	// P2 long-runtime config. NOTE: schemastery 用 `z.const(value)` 表达字面量
	// （没有 z.enum / z.literal），`z.union([z.const(...), ...])` 表达枚举。
	// 错误用例会抛 "z.enum is not a function" / "z.literal is not a function"。
	runtime: z.object({
		mode: z.union([z.const("long"), z.const("spawn")]).default("spawn"),
		spawnFallback: z.boolean().default(true),
	}).default({}),
	// P2 permission gate config. 同上 schemastery 用 z.union([z.const(...), ...])。
	permission: z.object({
		mode: z.union([
			z.const("default"),
			z.const("acceptEdits"),
			z.const("dontAsk"),
			z.const("bypassPermissions"),
		]).default("default"),
		// Phase B: timeoutMs is deprecated — kept as optional for backward
		// compat with existing config files but no longer consumed by
		// PermissionGate. The gate now races against an AbortSignal.
		// NOTE: schemastery marks optional via `.required(false)` (not zod's
		// `.optional()`). See memory `dsh-schemastery-not-zod`.
		timeoutMs: z.number().required(false),
		editTools: z.array(z.string()).default(["Edit", "Write", "MultiEdit", "NotebookEdit"]),
		// Phase B: when true, bypassPermissions is honored even when
		// process.geteuid() === 0 (mirrors official IS_SANDBOX=1). Defaults
		// to false to match the official "non-root only" default.
		enableRootBypass: z.boolean().default(false),
	}).default({}),
});

/**
 * Loader entry: mount the service on the plugin's context.
 * @param ctx - context the loader handed this plugin.
 * @param config - loader-provided config.
 */
export function apply(ctx, config) {
	// Register the service (constructor calls super(ctx, 'dsh.acp')).
	// Lifecycle cleanup lives entirely in the constructor's fiber effect
	// (`ctx.effect(() => () => this.stop(), "dsh-acp.teardown")`, R158) — no
	// separate listener here, so dispose ordering can never null t.process
	// before stop() can SIGTERM it (REQ-06). Do NOT reintroduce
	// `ctx.on("dispose", ...)`: cordis never emits that event.
	_acpLog("info", `plugin loaded (config=${JSON.stringify({ profile: config.profile, enableWebPanel: config.enableWebPanel, runtime: config.runtime, permission: config.permission })})`);

	// 2026-09-17 S6 回滚：恢复 `new DshAcpService(ctx, config)` 正常路径。
	// 选项 D 已确认 = Obsidian 端独立 spawn dsh-acp.mjs（见上注释 + 踩坑 doc），
	// 不再需要 apply() 兜底同步 spawn。下游 web 面板路由 (ctx.inject(["webServer"]))
	// 仍依赖 ctx，所以 svc 必须真是 DshAcpService 实例（不能是 stub），让 dispose
	// 与 web 路由 hook 正常工作。
	// U3（2026-11-03）：官方桥启用策略必须在**构造 svc 之前**解析 —— trigger() 与
	// 挂载门都依赖它，且 trigger 定义在类作用域（看不到 apply() 的局部 const）。
	//   off   → 不挂载（走 legacy long）
	//   on    → 强制挂载（env=1，旧语义）
	//   auto  → 进入挂载门后用探针判定；不可用则**响亮降级**到 legacy long
	// `_officialMountOutcome` 把「实际是否挂上」告诉 boot trigger，使 runtime 与挂载互斥。
	const _officialPolicy = officialBridgePolicy(process.env);
	let _settleOfficialMount;
	const _officialMountOutcome = new Promise((resolve) => { _settleOfficialMount = resolve; });
	const settleOfficialMount = (outcome) => {
		try { _settleOfficialMount(outcome); } catch { /* best-effort */ }
	};
	if (_officialPolicy === "off") {
		settleOfficialMount({ mounted: false, reason: "env 显式关闭（=0）" });
	}

	const svc = new DshAcpService(ctx, config, {
		officialPolicy: _officialPolicy,
		officialMountOutcome: _officialMountOutcome,
	});

	// [H1 / G1b-4] long 启动改造：apply 同步期注册 inject，等 6 服务到齐。
	// F3b 失败点是在 setTimeout 里调 ctx.inject（ctx 已 dispose）——这里在 apply
	// 返回前注册，回调由 cordis 在服务到齐时触发，svcCtx 为活 ctx（G1b-3/4 实测
	// llm=object / stream=function）。成功后置 svc._longReady → trigger 闸跳过 spawn。
	const longDeps = ["agents", "sessions", "llm", "tools", "systemPrompt", "sessionProjections"];
	if (typeof ctx.inject === "function") {
		ctx.inject(longDeps, async (svcCtx) => {
			if (svc._longReady) return;                       // 幂等守卫：只启动一次
			const llm = svcCtx?.get?.("llm") ?? svcCtx?.llm;
			const streamType = typeof llm?.stream;
			process.stderr.write(`[H1] inject fire, llm=${typeof llm}, stream=${streamType}\n`);
			if (!llm || streamType !== "function") {
				process.stderr.write("[H1] llm 无 stream，跳过 long 启动（保留 spawn 兜底）\n");
				return;
			}
			try {
				const { getLongRuntime } = await import("./lib/long-runtime.mjs");
				const rt = getLongRuntime();
				await rt.init({
					cordisCtx: svcCtx,
					acpClient: { notify: async () => {} }, // [P1-1] temporary stub for long mode boot
					permissionConfig: resolvePermissionConfig(),
					cwd: process.cwd(),
					model: resolveHttpGatewayDefaultModel(), // [H3c-1] seed defaultModel 兜底（修法 1）
				});
				svc._longRt = rt;
				svc._longReady = true;
				process.stderr.write("[H1] long runtime 启动成功（spawn 兜底将被跳过）\n");
			} catch (e) {
				svc._longReady = false;
				process.stderr.write("[H1] long runtime 启动失败: " + (e?.message ?? e) + "\n");
			}
		});
	}

	// P1b web 面板路由：仅当 enableWebPanel=true 时挂载 /api-session/*（默认开）。
	// webServer 是可选 host 服务且晚挂载——apply 时 ctx.get('webServer') 仍为空，
	// 用 ctx.inject(['webServer'], ...) 在服务可用时再注册路由：headless / CI 冒烟
	//（无 webServer）时回调永不执行，ACP adapter 与 manage CLI 照常可用，apply
	// 不因缺服务失败（与 dsh-chat-import 同样的晚挂载策略）。P2：把 ctx 一并传给
	// registerSessionPanelRoutes，让原生路由（dsh-list / dsh-read / obsidian-import）
	// 通过 ctx.get('sessionPersistence' | 'agents' | ...) 访问 host 服务。
	// G2-1: 官方桥挂载点脱离 webServer 门。
	// 上游 apply() 在 mount 时即需要 ctx 携带 required 服务（llm/sessionPersistence/
	// agents/sessions；logger 为 cordis 内置 accessor）——与 webServer 无关。
	// 故用独立 inject 门（deps 不含 logger —— 它是内置 mixin，inject 永不 fire），
	// 在 apply 同步期注册、服务到齐即挂载官方桥；svcCtx 即为该 inject 回调的活 ctx。
	if (_officialPolicy !== "off" && typeof ctx.inject === "function") {
		// [H2f] 合并门：deps 加 webServer，使官方桥挂载与 HTTP gateway 注册共用同一个 svcCtx。
		// 原两门分离（H2c 门 + webServer 门）导致 handleSessionPrompt 拿到的是外层插件 ctx
		// （缺 4 服务）+ officialEnabled:false → 永不走官方桥（H2f-pre3 定性）。
		ctx.inject(["agents", "sessions", "llm", "sessionPersistence", "webServer"], async (svcCtx) => {
			// [H2f] 同步首段：先建 router（其内部同步调上游 apply → 建 6×ctx.on effect）。
			// 必须在**任何 await 之前**执行——否则 await 期间 cordis 把该 inject 子 fiber
			// 置 INACTIVE，apply 建 effect 时抛 "cannot create effect on inactive context"（F3b 同族）。
			let router = null;
			// U3 真机实测更正（2026-11-03 02:00）：曾在此加「legacy long 已就绪则跳过挂载」的
			// 互斥保护（提前 return）——真机证明它是**回归**：本 host 上 legacy long 的 inject
			// 门（6 deps）总先于官方桥门（+sessionPersistence/webServer）就绪，于是每次都跳过
			// 挂载并连带跳过下面的 registerHttpGateway → /acp/proxy/* 全部 404。
			// 且 U3 前的既有可用配置本就是「两者并存」（官方桥负责 prompt 路由，legacy long
			// 只是被 init 过），说明 runtime-switch 注释里担心的 agent/pre-step 链冲突在
			// dsh 0.2.6-dev 上并未发生。故此处**不再提前 return**：挂载与否只由 policy + 探针
			// 决定，HTTP gateway 无论如何都要注册（officialEnabled = mounted）。
			// （若将来真出现 pre-step 冲突，正确修法是让 longDeps inject 让位于官方桥，而不是
			//   在这里跳过 gateway 注册。）
			try {
				router = createOfficialAcpRouter(svcCtx, {}); // 内部调 apply(svcCtx, {stream})，同步建 effect
				svc._officialRouter = router;
				_acpLog("info", "[dsh-acp] [H2f] official bridge MOUNTED (router ready, effects registered)");
			} catch (e) {
				_acpLog("warn", "[dsh-acp] [H2f] createOfficialAcpRouter failed: " + (e?.message ?? e));
			}

			// [H2f] 同步注册 HTTP gateway —— 用同一 svcCtx（含 4 服务 + webServer），officialEnabled:true。
			// 这样 handleSessionPrompt 的 official.getRouter()/probe 都基于能解析服务的 svcCtx。
			// U3 auto 判定：探针为准（importable && servicesReady）。env=1 时跳过判定。
			let probe = null;
			try {
				probe = await probeOfficialBridge(svcCtx);
			} catch (e) {
				_acpLog("warn", "[dsh-acp] [H2f] probe failed: " + (e?.message ?? e));
			}
			if (probe) {
				_acpLog("info", "[dsh-acp] [H2f] probe: " + JSON.stringify({
					importable: probe.importable, servicesReady: probe.servicesReady,
					missing: probe.missingServices, advisory: probe.advisoryServices,
					applySignature: probe.applySignature, error: probe.error,
				}));
			}
			const decision = _officialPolicy === "on"
				? resolveOfficialBridge({ mode: "on" })
				: resolveOfficialBridge({ mode: "auto", probe });
			const mounted = router !== null && decision.active;
			if (!mounted) {
				// 「响亮降级」：绝不静默 —— 一行可 grep 的 warn，说明为什么走 legacy。
				_acpLog("warn", officialBridgeLogLine({ ...decision, active: false }));
			} else {
				_acpLog("info", officialBridgeLogLine({ ...decision, active: true }));
			}
			settleOfficialMount({ mounted, reason: decision.reason });

			if (svcCtx && svcCtx.webServer && typeof svcCtx.webServer.register === "function") {
				try {
					if (config.enableWebPanel !== false) registerSessionPanelRoutes(svcCtx, svcCtx.webServer);
					await registerHttpGateway(svcCtx, svcCtx.webServer, { officialEnabled: mounted });
					_acpLog("info", `[dsh-acp] HTTP gateway registered (officialEnabled: ${mounted})`);
				} catch (e) {
					_acpLog("warn", "[dsh-acp] [H2f] registerHttpGateway failed: " + (e?.message ?? e));
				}
			} else {
				_acpLog("warn", "[dsh-acp] [H2f] webServer unavailable in svcCtx; HTTP gateway not registered");
			}
		});
	} else if (config.enableWebPanel !== false && typeof ctx.inject === "function") {
		settleOfficialMount({ mounted: false, reason: `official 门未进入（policy=${_officialPolicy}, ctx.inject=${typeof ctx.inject === "function"})` });
		// [H2f] legacy fallback：官方桥未启用时，仍挂 web 面板路由 + /acp/proxy/*（legacy long 路由）。
		ctx.inject(["webServer"], async (webCtx) => {
			if (webCtx && webCtx.webServer && typeof webCtx.webServer.register === "function") {
				registerSessionPanelRoutes(ctx, webCtx.webServer);
				ctx?.logger?.info?.("[dsh-acp] web 面板路由已注册: /api-session/{list,export,archive,move,dsh-list,dsh-read,obsidian-list,obsidian-import}");
				await registerHttpGateway(ctx, webCtx.webServer, { officialEnabled: false });
				ctx?.logger?.info?.("[dsh-acp] HTTP gateway 路由已注册（legacy）: /acp/proxy/{probe,session/prompt}");
			}
		});
	}

	return svc;
}

export default {
	name,
	inject,
	Config,
	apply,
};
