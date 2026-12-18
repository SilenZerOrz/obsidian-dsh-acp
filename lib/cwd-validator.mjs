// lib/cwd-validator.mjs — pure cwd validation shared by the protocol layer
// (dsh-acp.mjs session/new|load|fork) and the official bridge router
// (lib/acp-official-router.mjs ensureSession).
//
// Why a shared module:
//   Bug C (2026-09-19, #63) introduced `validateCwdParam` in dsh-acp.mjs to
//   reject stale savedSession cwd paths at the protocol boundary. The official
//   bridge router (Phase 2 first cut) reads `process.cwd()` verbatim, so the
//   same stale-cwd failure mode is reachable via `DSH_ACP_USE_OFFICIAL_BRIDGE=1`
//   — just one bug in two places. Extracting the validator prevents drift and
//   keeps the failure wording identical.
//
// What this module does NOT do:
//   - Throw the ACP SDK `RequestError`. The router path doesn't speak the
//     `@agentclientprotocol/sdk` JSON-RPC envelope, so we throw a plain `Error`
//     with `code = "INVALID_CWD"` instead. dsh-acp.mjs wraps this for protocol
//     surfaces that DO need `RequestError`.
//   - Touch any global state. The validator is a pure function over its inputs
//     plus a filesystem stat.

import { statSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

/**
 * Canonicalize a cwd into a form suitable for **comparison only**.
 *
 * C6 (卡 -105 / R157): the same directory can arrive spelled three ways —
 * `a/../b`, `b/` (trailing slash), or through a symlink — and every caller that
 * compared cwd strings literally treated them as different directories. The
 * upstream `@deepseek-ai/dsh-acp@0.3.0-rc.2` normalizes through `ctx.get("fs")`
 * before comparing, so dsh and this adapter disagreed about which session
 * belongs to which workspace.
 *
 * The fix is ONE function, defined here and called from every comparison point
 * (`cwdEquals` / `cwdLookupCandidates` below, and from `archive-store.mjs`,
 * `session-manage.mjs`, `dsh-acp.mjs`). Never re-implement it at a call site.
 *
 * Rules:
 *   - `path.resolve()` first: collapses `.` / `..`, strips trailing separators,
 *     and makes a relative input absolute (the validator still rejects relative
 *     cwds; this is defensive for comparison callers).
 *   - then `realpathSync.native()` (fallback `realpathSync`): resolves symlinks
 *     and, on macOS, the `/var` → `/private/var` alias.
 *   - if realpath fails (path missing / permission), **fall back to the
 *     resolved path** — never throw. `session/new` must keep working for a
 *     directory the user is about to create, and a comparison helper has no
 *     business failing a request.
 *
 * ⚠️ This is NOT the value written into session records or archive directory
 * names. The on-disk naming rule (`nativeProjectKey` / `encodeWorkspace`) is
 * deliberately unchanged so historical archives are not renamed — see
 * `archive-store.mjs` `archiveWorkspaceDir()`.
 *
 * @param {unknown} cwd
 * @returns {string|undefined} canonical path, or undefined for a non-string /
 *   empty input.
 */
export function canonicalizeCwd(cwd) {
  if (typeof cwd !== "string" || cwd.length === 0) return undefined;
  const resolved = resolve(cwd);
  try {
    return typeof realpathSync.native === "function"
      ? realpathSync.native(resolved)
      : realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * True when two cwd spellings denote the same directory.
 *
 * Literal equality short-circuits (and covers `undefined === undefined`); every
 * other case goes through {@link canonicalizeCwd} so `..` / trailing-slash /
 * symlink variants compare equal. A missing path still compares its lexical
 * form (realpath fallback), which keeps callers like `moveSession` a no-op for
 * `cwd` vs `cwd/` even when the directory has not been created yet.
 *
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function cwdEquals(a, b) {
  if (a === b) return true;
  const ca = canonicalizeCwd(a);
  const cb = canonicalizeCwd(b);
  if (ca === undefined || cb === undefined) return false;
  return ca === cb;
}

/**
 * The distinct spellings under which an on-disk **project directory** for
 * `cwd` may exist, most-faithful first.
 *
 * Why this exists: `archive-store.mjs` names the project directory from the
 * *verbatim* cwd (`nativeProjectKey` / `encodeWorkspace`), and the card that
 * fixed C6 forbids changing that rule (it would rename historical archives).
 * So a lookup can NOT simply canonicalize — it must consider the canonical
 * spelling as well as the one the archive may have been written with.
 *
 * Covered variants, in this order:
 *   - `cwd` itself (an archive written with this exact spelling);
 *   - `path.resolve(cwd)` — drops a trailing separator and applies `..`/`.`
 *     lexically. This is what makes `/a/b/sub/..` and `/a/b/` reach `/a/b`;
 *   - `canonicalizeCwd(cwd)` — additionally resolves symlinks, so a query
 *     through a link reaches an archive written via the real path;
 *   - the resolve/canonical spellings re-spelled with one trailing separator,
 *     which is how a query reaches an archive written as `…/b/`.
 *
 * Directional guarantee (be honest about this): every one of these is derived
 * from the QUERY. A project directory whose name came from a literal `..`
 * spelling (e.g. `--a-b-sub-..--`) can only be reached by that same literal
 * spelling — reverse-deriving it from `/a/b` would require enumerating
 * arbitrary lexical variants. Archives written with a trailing slash or via a
 * symlinked real path ARE reachable from the plain spelling; archives written
 * with `..` are not. In practice the write side stores `process.cwd()`-style
 * spellings, so this asymmetry is confined to hand-edited records.
 *
 * Returns `[]` for a non-string / empty input (never throws), so callers can
 * loop without pre-validating.
 *
 * @param {unknown} cwd
 * @returns {string[]} unique spelling candidates.
 */
export function cwdLookupCandidates(cwd) {
  if (typeof cwd !== "string" || cwd.length === 0) return [];
  const out = [];
  const push = (value) => {
    if (typeof value !== "string" || value.length === 0) return;
    if (!out.includes(value)) out.push(value);
  };
  // The raw spelling is kept verbatim (a trailing separator survives), resolve()
  // drops it, canonicalizeCwd() additionally resolves symlinks. Validation via
  // `statSync` is deliberately absent — a lookup for a not-yet-existing
  // directory must not throw.
  const spellings = [cwd, resolve(cwd), canonicalizeCwd(cwd)];
  for (const value of spellings) push(value);
  for (const value of spellings) {
    // `/` + `/` is still `/` and both map to the same project key, so the FS
    // root needs no trailing-slash variant.
    if (value !== "/" && !value.endsWith("/")) push(`${value}/`);
  }
  return out;
}

/**
 * @typedef {object} CwdValidationError
 * @property {"INVALID_CWD"} code
 * @property {string} message
 * @property {string} reason - one of: "missing" | "not_absolute" | "enoent" |
 *           "not_directory" | "not_accessible"
 * @property {string} cwd
 */

/**
 * Validate a cwd path supplied to ACP session/new|load|fork (or any equivalent
 * official-bridge entrypoint).
 *
 * @param {unknown} cwd
 * @param {string} [opName="session"] - human-readable op name for error context
 *   (e.g. "session/new" or "ensureSession"). Defaults to "session" so the
 *   shared module has zero dependency on the protocol layer.
 * @returns {{ ok: true, cwd: string|undefined }} ok=true with cwd=undefined
 *   means "no cwd supplied, fall back to process.cwd()". ok=true with cwd set
 *   means "use this cwd verbatim".
 *
 * C6 (卡 -105 / R157): the returned cwd stays **verbatim** on purpose. It is
 * persisted into the session record and feeds the archive directory naming rule
 * (`nativeProjectKey`); canonicalizing it here would silently rename historical
 * archives. Normalization is for comparison only — callers comparing cwds must
 * use {@link cwdEquals} / {@link canonicalizeCwd}, never `===`.
 *
 * Note: returns a tagged union, NOT throwing. The protocol layer translates
 * `{ ok: false }` into a `RequestError`; the official bridge router translates
 * it into a thrown plain `Error` with `.code = "INVALID_CWD"`. See
 * `throwIfInvalid()` below for the throwing wrapper the router uses.
 */
export function validateCwd(cwd, opName = "session") {
  if (cwd === undefined || cwd === null || cwd === "") {
    return { ok: true, cwd: undefined };
  }
  if (typeof cwd !== "string" || !isAbsolute(cwd)) {
    return {
      ok: false,
      error: {
        code: "INVALID_CWD",
        reason: "not_absolute",
        cwd: typeof cwd === "string" ? cwd : JSON.stringify(cwd),
        message: `${opName}: cwd must be an absolute path (got ${
          typeof cwd === "string" ? JSON.stringify(cwd) : String(cwd)
        })`,
      },
    };
  }
  let st;
  try {
    st = statSync(cwd);
  } catch (e) {
    if (e.code === "ENOENT") {
      return {
        ok: false,
        error: {
          code: "INVALID_CWD",
          reason: "enoent",
          cwd,
          message: `${opName}: cwd does not exist: ${cwd}`,
        },
      };
    }
    return {
      ok: false,
      error: {
        code: "INVALID_CWD",
        reason: "not_accessible",
        cwd,
        message: `${opName}: cwd not accessible (${e.code ?? e.message}): ${cwd}`,
      },
    };
  }
  if (!st.isDirectory()) {
    return {
      ok: false,
      error: {
        code: "INVALID_CWD",
        reason: "not_directory",
        cwd,
        message: `${opName}: cwd is not a directory: ${cwd}`,
      },
    };
  }
  return { ok: true, cwd };
}

/**
 * Throwing wrapper for callers that prefer exceptions (e.g. the official bridge
 * router). Preserves the `{ code, reason, cwd }` shape on `.error` so a caller
 * can still discriminate without parsing the message string.
 *
 * @param {unknown} cwd
 * @param {string} [opName]
 * @returns {string|undefined} the validated cwd, or undefined to fall back.
 * @throws {Error} with `.code = "INVALID_CWD"` and `.error = CwdValidationError`
 */
export function throwIfInvalidCwd(cwd, opName) {
  const res = validateCwd(cwd, opName);
  if (res.ok) return res.cwd;
  const err = new Error(res.error.message);
  err.code = res.error.code;
  err.error = res.error;
  err.cwd = res.error.cwd;
  throw err;
}