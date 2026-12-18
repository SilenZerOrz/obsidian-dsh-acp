// test/cwd-validator.test.mjs — Phase 3 #3 (2026-09-25).
//
// Two layers of coverage:
//
//   1. Pure-function tests over `lib/cwd-validator.mjs::validateCwd` /
//      `throwIfInvalidCwd`. No fs I/O beyond the temp dir, no dsh imports.
//      Verifies the tagged-union + throwing-wrapper contract that BOTH
//      `dsh-acp.mjs::validateCwdParam` (protocol layer) and
//      `lib/acp-official-router.mjs::ensureSession` rely on.
//
//   2. Router integration: boot the Spike fixture (stub LlmAdapter) and assert
//      that `router.prompt({ cwd: <bad> })` throws BEFORE apply()'s session/new
//      runs — so the failure surfaces at the protocol boundary with
//      `code = "INVALID_CWD"` instead of an opaque spawn error from runDsh().
//
// This file is intentionally env-gated-friendly (no real LLM), so it runs in
// CI without a key. The only gate is `node:test` self-import resolution;
// nothing async / network.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  validateCwd,
  throwIfInvalidCwd,
  canonicalizeCwd,
  cwdEquals,
  cwdLookupCandidates,
} from "../lib/cwd-validator.mjs";
import { createOfficialAcpRouter } from "../lib/acp-official-router.mjs";
import { StubLlmAdapter, STUB_PROVIDER, STUB_MODEL } from "./fixtures/spike-llm-stub.mjs";
import { bootSpikeContext } from "./fixtures/spike-bootstrap.mjs";

// ---- Pure-function tests --------------------------------------------------

test("validateCwd: undefined/null/empty → ok with cwd=undefined (fall back)", () => {
  for (const v of [undefined, null, ""]) {
    const r = validateCwd(v);
    assert.equal(r.ok, true, `expected ok for ${JSON.stringify(v)}`);
    assert.equal(r.cwd, undefined);
  }
});

test("validateCwd: relative path → not_absolute", () => {
  const r = validateCwd("relative/path");
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "INVALID_CWD");
  assert.equal(r.error.reason, "not_absolute");
  assert.equal(r.error.cwd, "relative/path");
});

test("validateCwd: non-string (number/object) → not_absolute with JSON-stringified cwd", () => {
  const num = validateCwd(42);
  assert.equal(num.ok, false);
  assert.equal(num.error.reason, "not_absolute");
  assert.equal(num.error.cwd, "42", "number coerces to '42'");

  const obj = validateCwd({ x: 1 });
  assert.equal(obj.ok, false);
  assert.equal(obj.error.reason, "not_absolute");
  assert.match(obj.error.cwd, /^\{.*\}$/, "object coerces to JSON");
});

test("validateCwd: absolute path to nonexistent dir → enoent", () => {
  const r = validateCwd("/this/path/does/not/exist/at/all");
  assert.equal(r.ok, false);
  assert.equal(r.error.reason, "enoent");
  assert.equal(r.error.code, "INVALID_CWD");
});

test("validateCwd: absolute path to an existing FILE → not_directory", () => {
  // Use a known-existing FILE: /etc/hosts (macOS / Linux)
  const r = validateCwd("/etc/hosts");
  assert.equal(r.ok, false);
  assert.equal(r.error.reason, "not_directory");
});

test("validateCwd: absolute path to an existing directory → ok with cwd set", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-acp-cwd-validator-"));
  try {
    const r = validateCwd(dir);
    assert.equal(r.ok, true);
    assert.equal(r.cwd, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("throwIfInvalidCwd: ok case returns the cwd (or undefined)", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-acp-cwd-validator-throw-"));
  try {
    assert.equal(throwIfInvalidCwd(dir), dir);
    assert.equal(throwIfInvalidCwd(undefined), undefined);
    assert.equal(throwIfInvalidCwd(null), undefined);
    assert.equal(throwIfInvalidCwd(""), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("throwIfInvalidCwd: invalid case throws Error with code=INVALID_CWD and preserves error payload", () => {
  let caught;
  try {
    throwIfInvalidCwd("relative/path", "session/new");
  } catch (e) {
    caught = e;
  }
  assert.ok(caught, "expected throw");
  assert.equal(caught.code, "INVALID_CWD");
  assert.equal(caught.error?.reason, "not_absolute");
  assert.match(caught.message, /session\/new/, "message should include opName");
});

// ---- C6 (卡 -105 / R157): 规范化后相等 ------------------------------------

/**
 * Build a small tree: `<tmp>/project/sub/` plus a symlink `<tmp>/link` → `<tmp>/project`.
 * Every path is realpath'd by the caller where needed; macOS `tmpdir()` is a
 * `/var` symlink, so each spelling assertion compares against `canonicalizeCwd`.
 */
function makeCwdTree() {
  // realpath the root first: on macOS `tmpdir()` is `/var/...`, a symlink to
  // `/private/var/...`, so an un-canonicalized root would make "written via
  // the real path, queried via a symlink" untestable (the alias sits ABOVE the
  // symlink under test).
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dsh-acp-c6-")));
  const project = join(root, "project");
  const sub = join(project, "sub");
  const link = join(root, "link");
  mkdirSync(sub, { recursive: true });
  try { symlinkSync(project, link, "dir"); } catch { /* symlink may be unavailable */ }
  return { root, project, sub, link, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("C6 canonicalizeCwd: `..`, trailing slash and symlink all collapse to one path", () => {
  const t = makeCwdTree();
  try {
    const canonical = canonicalizeCwd(t.project);
    // macOS: tmpdir() lives under the `/var` symlink, so the realpath is
    // `/private/var/...`. Compare against realpathSync.native, not resolve().
    assert.equal(canonical, realpathSync.native(t.project),
      "an existing dir canonicalizes to its realpath");
    // `..` spelling: <project>/sub/.. === <project>
    assert.equal(canonicalizeCwd(`${t.sub}/..`), canonical, "`..` must normalize");
    // trailing slash spelling
    assert.equal(canonicalizeCwd(`${t.project}/`), canonical, "trailing slash must normalize");
    // symlinked spelling
    assert.equal(canonicalizeCwd(t.link), canonical, "a symlink must resolve to its target");
  } finally {
    t.cleanup();
  }
});

test("C6 canonicalizeCwd: nonexistent path falls back to path.resolve (never throws)", () => {
  const missing = `${tmpdir()}/dsh-acp-c6-does-not-exist/deeper/..`;
  let out;
  assert.doesNotThrow(() => { out = canonicalizeCwd(missing); }, "realpath failure must be swallowed");
  assert.equal(out, resolve(missing), "fallback must be the lexical resolve() form");
  assert.equal(canonicalizeCwd("relative/thing"), resolve("relative/thing"),
    "relative input is resolved (the validator still rejects it separately)");
  assert.equal(canonicalizeCwd(undefined), undefined);
  assert.equal(canonicalizeCwd(""), undefined);
  assert.equal(canonicalizeCwd(42), undefined);
});

test("C6 cwdEquals: equivalent spellings compare equal; different dirs do not", () => {
  const t = makeCwdTree();
  try {
    assert.equal(cwdEquals(t.project, `${t.project}/`), true, "trailing slash");
    assert.equal(cwdEquals(t.project, `${t.sub}/..`), true, "`..` spelling");
    assert.equal(cwdEquals(t.project, t.link), true, "symlink vs target");
    assert.equal(cwdEquals(t.project, t.sub), false, "different directories stay different");
    assert.equal(cwdEquals(undefined, undefined), true, "literal undefined === undefined");
    assert.equal(cwdEquals(undefined, t.project), false);
    assert.equal(cwdEquals(null, t.project), false);
    // Missing paths still compare lexically (moveSession relies on this).
    const missing = join(t.root, "not-created-yet");
    assert.equal(cwdEquals(missing, `${missing}/`), true, "missing dir + trailing slash");
    assert.equal(cwdEquals(missing, `${missing}/../not-created-yet`), true, "missing dir + `..`");
  } finally {
    t.cleanup();
  }
});

test("C6 cwdLookupCandidates: covers every spelling, keeps the raw one first, never throws", () => {
  const t = makeCwdTree();
  try {
    const variants = cwdLookupCandidates(`${t.sub}/..`);
    assert.ok(variants.length >= 2, `expected multiple spellings, got ${JSON.stringify(variants)}`);
    assert.equal(variants[0], `${t.sub}/..`, "the raw spelling is preserved first (verbatim lookup)");
    assert.ok(variants.includes(canonicalizeCwd(t.project)), "the canonical spelling is included");
    assert.ok(variants.includes(resolve(t.project)), "the lexical resolve() spelling is included");
    assert.ok(variants.includes(`${resolve(t.project)}/`), "the trailing-slash spelling is included");
    assert.equal(new Set(variants).size, variants.length, "candidates must be unique");
    // Root needs no trailing-slash variant (`//` is still `/`).
    assert.ok(!cwdLookupCandidates("/").includes("//"));
    assert.deepEqual(cwdLookupCandidates(undefined), []);
    assert.deepEqual(cwdLookupCandidates(""), []);
    assert.deepEqual(cwdLookupCandidates(7), []);
  } finally {
    t.cleanup();
  }
});

test("C6 validateCwd: still returns the VERBATIM cwd (naming rule must not move)", () => {
  // Explicit regression guard: normalizing is for comparison only. If this
  // starts returning the canonical path, archive directory names
  // (nativeProjectKey/encodeWorkspace) would move for existing sessions.
  const t = makeCwdTree();
  try {
    const spelling = `${t.project}/`;
    const res = validateCwd(spelling);
    assert.equal(res.ok, true);
    assert.equal(res.cwd, spelling, "validateCwd must keep the caller's spelling");
    assert.equal(validateCwd(`${t.sub}/..`).cwd, `${t.sub}/..`,
      "a `..` spelling must survive validateCwd unchanged");
  } finally {
    t.cleanup();
  }
});

// ---- Router integration tests --------------------------------------------

let bootHandle;
let ctx;

before(async () => {
  bootHandle = await bootSpikeContext();
  ctx = bootHandle.ctx;
  ctx.llm.registerAdapter([STUB_PROVIDER], new StubLlmAdapter());
});

after(async () => {
  await bootHandle?.dispose();
});

test("official router rejects bad cwd BEFORE apply() session/new", async () => {
  const router = createOfficialAcpRouter(ctx, { provider: STUB_PROVIDER, model: STUB_MODEL });
  try {
    let caught;
    try {
      await router.prompt("client-bad-cwd", {
        cwd: "relative/cwd/path",
        prompt: [{ type: "text", text: "should not reach llm" }],
      });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught, "expected ensureSession to throw");
    assert.equal(caught.code, "INVALID_CWD");
    assert.equal(caught.error?.reason, "not_absolute");
    // Mapping must NOT have been created — the throw happens before session/new.
    assert.equal(router.getApplyId("client-bad-cwd"), undefined,
      "clientId must NOT be mapped when cwd validation rejects");
    assert.equal(router.sessionCount(), 0);
  } finally {
    router.close();
  }
});

test("official router rejects nonexistent absolute cwd BEFORE apply() session/new", async () => {
  const router = createOfficialAcpRouter(ctx, { provider: STUB_PROVIDER, model: STUB_MODEL });
  try {
    let caught;
    try {
      await router.prompt("client-missing-cwd", {
        cwd: "/this/abs/path/definitely/does/not/exist/xyz",
        prompt: [{ type: "text", text: "should not reach llm" }],
      });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught, "expected ensureSession to throw");
    assert.equal(caught.code, "INVALID_CWD");
    assert.equal(caught.error?.reason, "enoent");
    assert.equal(router.sessionCount(), 0);
  } finally {
    router.close();
  }
});

test("official router rejects file path (not directory) BEFORE apply() session/new", async () => {
  // Create a temp file (not a directory).
  const tmp = mkdtempSync(join(tmpdir(), "dsh-acp-cwd-notdir-"));
  const filePath = join(tmp, "not-a-dir.txt");
  writeFileSync(filePath, "x");
  try {
    const router = createOfficialAcpRouter(ctx, { provider: STUB_PROVIDER, model: STUB_MODEL });
    try {
      let caught;
      try {
        await router.prompt("client-file-as-cwd", {
          cwd: filePath,
          prompt: [{ type: "text", text: "should not reach llm" }],
        });
      } catch (e) {
        caught = e;
      }
      assert.ok(caught, "expected ensureSession to throw");
      assert.equal(caught.code, "INVALID_CWD");
      assert.equal(caught.error?.reason, "not_directory");
      assert.equal(router.sessionCount(), 0);
    } finally {
      router.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("official router accepts undefined cwd (falls back to process.cwd()) and runs prompt", async () => {
  const router = createOfficialAcpRouter(ctx, { provider: STUB_PROVIDER, model: STUB_MODEL });
  try {
    const result = await router.prompt("client-ok-undef-cwd", {
      // no cwd at all → fall back to process.cwd()
      prompt: [{ type: "text", text: "echo hello" }],
    });
    assert.ok(result.stopReason, `expected stopReason: ${JSON.stringify(result)}`);
    assert.ok(router.getApplyId("client-ok-undef-cwd"));
  } finally {
    router.close();
  }
});

test("official router accepts an existing absolute cwd and runs prompt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-acp-cwd-ok-"));
  try {
    const router = createOfficialAcpRouter(ctx, { provider: STUB_PROVIDER, model: STUB_MODEL });
    try {
      const result = await router.prompt("client-ok-abs-cwd", {
        cwd: dir,
        prompt: [{ type: "text", text: "echo hello" }],
      });
      assert.ok(result.stopReason, `expected stopReason: ${JSON.stringify(result)}`);
      assert.ok(router.getApplyId("client-ok-abs-cwd"));
    } finally {
      router.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- C6: archive-store / session-manage cwd lookups ----------------------
//
// The user-visible half of C6: a session archived under one cwd spelling must
// be found when the query uses another (`..`, trailing slash, symlink), and a
// "move" to an equivalent spelling must be a no-op instead of relocating the
// archive into a second project directory.
//
// Isolation: DSH_HOME + DSH_ACP_STORE_DIR point at a mkdtemp; the real
// ~/.dsh / ~/.dsh-acp are never touched. archive-store reads both env vars
// lazily (storeRoot()/dshHome()), so importing it once per test is safe.

async function withIsolatedStore(fn) {
  const home = mkdtempSync(join(tmpdir(), "dsh-acp-c6-store-"));
  const saved = {
    DSH_HOME: process.env.DSH_HOME,
    DSH_ACP_STORE_DIR: process.env.DSH_ACP_STORE_DIR,
    DSH_ACP_ARCHIVE_IN_MAIN: process.env.DSH_ACP_ARCHIVE_IN_MAIN,
  };
  process.env.DSH_HOME = home;
  process.env.DSH_ACP_STORE_DIR = join(home, "store");
  delete process.env.DSH_ACP_ARCHIVE_IN_MAIN; // native root (default)
  try {
    const archiveStore = await import("../archive-store.mjs");
    const sessionManage = await import("../session-manage.mjs");
    await fn({ home, archiveStore, sessionManage });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(home, { recursive: true, force: true });
  }
}

/** Write a native-root archive whose project directory uses `writtenCwd` verbatim. */
function seedArchive(archiveStore, writtenCwd, id) {
  const dir = archiveStore.archiveDir(writtenCwd, id);
  mkdirSync(dir, { recursive: true });
  const header = {
    type: "session", version: 4, id, createdAt: Date.now(),
    cwd: writtenCwd, isSeeded: false, delegationDepth: 0, agentPreset: "standard",
  };
  writeFileSync(
    join(dir, "session.v4.jsonl.zstd"),
    archiveStore.compressZstdFrame(`${JSON.stringify(header)}\n`),
  );
  return dir;
}

test("C6 archive-store: 普通写法的归档在 `..` / 尾斜杠 / 软链查询下都命中", async () => {
  // 验收口径（t4 报告 C6）：三种输入命中同一记录。
  // 写侧命名规则不变 ⇒ 「记录自己的写法」永远是权威；这里从普通写法出发，
  // 断言另外三种**查询**写法都能到达同一项目目录。
  const t = makeCwdTree();
  try {
    await withIsolatedStore(async ({ archiveStore }) => {
      const rec = archiveStore.createSession({ cwd: t.project, title: "C6 Scan" });
      archiveStore.recordMessage(rec.id, "user", "hello");
      const logPath = archiveStore.archiveLogPath(t.project, rec.archive);
      assert.ok(existsSync(logPath), "setup: archive must exist under the record's own spelling");

      const plainDir = archiveStore.archiveWorkspaceDir(t.project);
      for (const [label, query] of [
        ["`..`", `${t.sub}/..`],
        ["trailing slash", `${t.project}/`],
        ["symlink", t.link],
      ]) {
        // 查询派生出的某个候选目录必须就是写侧真正用的那个目录。
        const hit = cwdLookupCandidates(query)
          .map((c) => archiveStore.archiveWorkspaceDir(c))
          .includes(plainDir);
        assert.ok(hit, `scanArchives(${label}) 必须覆盖写侧目录 ${plainDir}`);
      }

      // 反方向（归档只在磁盘、索引里没有）同样要能扫到 —— 这才是
      // scanArchives 的真正职责（索引外的会话由磁盘发现）。
      seedArchive(archiveStore, t.project, "session-c6-scan");
      for (const [label, query] of [
        ["plain", t.project],
        ["`..`", `${t.sub}/..`],
        ["trailing slash", `${t.project}/`],
        ["symlink", t.link],
      ]) {
        const ids = archiveStore.scanArchives(query).map((s) => s.id);
        assert.ok(ids.includes("session-c6-scan"),
          `scanArchives(${label}) must discover the disk-only archive; got ${JSON.stringify(ids)}`);
      }
    });
  } finally {
    t.cleanup();
  }
});

test("C6 archive-store: 归档写在『带尾斜杠』的写法下，用普通写法也能扫到", async () => {
  // 写侧的键按字面 cwd；cwdLookupCandidates 会补出 `…/` 变体，故反方向也可达。
  const t = makeCwdTree();
  try {
    await withIsolatedStore(async ({ archiveStore }) => {
      seedArchive(archiveStore, `${t.project}/`, "session-c6-slash");
      for (const [label, query] of [
        ["plain", t.project],
        ["trailing slash", `${t.project}/`],
        ["`..`", `${t.sub}/..`],
      ]) {
        const ids = archiveStore.scanArchives(query).map((s) => s.id);
        assert.ok(ids.includes("session-c6-slash"),
          `scanArchives(${label}) must find the trailing-slash archive; got ${JSON.stringify(ids)}`);
      }
      // 写侧命名规则未改：`/proj` 与 `/proj/` 仍是两个目录名。
      assert.equal(
        new Set([archiveStore.archiveWorkspaceDir(t.project), archiveStore.archiveWorkspaceDir(`${t.project}/`)]).size,
        2,
        "project dir naming must stay verbatim (no rename of historical archives)",
      );
    });
  } finally {
    t.cleanup();
  }
});

test("C6 archive-store: scanArchives finds an archive written through a symlink when queried through it", async () => {
  // Asymmetry is inherent: a project dir named after a symlink spelling cannot
  // be reverse-derived from the target path (that would require enumerating
  // every symlink on the filesystem). What IS required — and what the card
  // asks for — is that the spelling the session was created with keeps
  // resolving, and that a canonical spelling reaches it when the write used
  // the canonical path.
  const t = makeCwdTree();
  try {
    await withIsolatedStore(async ({ archiveStore }) => {
      seedArchive(archiveStore, t.link, "session-c6-link");
      const viaLink = archiveStore.scanArchives(t.link).map((s) => s.id);
      assert.ok(viaLink.includes("session-c6-link"),
        `scanArchives(symlink) must find the symlink-written archive; got ${JSON.stringify(viaLink)}`);

      // And the reverse direction: written via the real path, queried via a
      // symlink — this is the acceptance case "软链" and it must hit.
      seedArchive(archiveStore, t.project, "session-c6-real");
      const viaLinkReal = archiveStore.scanArchives(t.link).map((s) => s.id);
      assert.ok(viaLinkReal.includes("session-c6-real"),
        `scanArchives(symlink) must also find the real-path archive; got ${JSON.stringify(viaLinkReal)}`);
    });
  } finally {
    t.cleanup();
  }
});

test("C6 archive-store: moveSession to an equivalent spelling is a no-op (no relocation, no cwd rewrite)", async () => {
  await withIsolatedStore(async ({ home, archiveStore }) => {
    const cwd = join(home, "project");
    mkdirSync(cwd, { recursive: true });
    const rec = archiveStore.createSession({ cwd, title: "C6 Move" });
    archiveStore.recordMessage(rec.id, "user", "hello");
    const before = archiveStore.archiveDir(cwd, rec.archive);
    const beforeFiles = archiveStore.archiveLogPath(cwd, rec.archive);

    for (const equivalent of [`${cwd}/`, `${cwd}/sub/..`]) {
      const moved = archiveStore.moveSession(rec.id, equivalent);
      assert.ok(moved, `moveSession(${equivalent}) must return the record`);
      assert.equal(moved.cwd, cwd, "an equivalent spelling must not rewrite rec.cwd");
      assert.ok(existsSync(before), "the original archive dir must stay in place");
      assert.equal(archiveStore.archiveLogPath(moved.cwd, moved.archive), beforeFiles,
        "the archive log must not move");
    }

    // A genuinely different cwd still moves (the guard did not disable moves).
    const other = join(home, "other-project");
    mkdirSync(other, { recursive: true });
    const moved = archiveStore.moveSession(rec.id, other);
    assert.equal(moved.cwd, other, "a real move still updates cwd");
    assert.ok(existsSync(archiveStore.archiveDir(other, rec.archive)), "a real move still relocates");
  });
});

test("C6 archive-store: deleteSession removes the archive under the other spelling (no resurrection)", async () => {
  await withIsolatedStore(async ({ home, archiveStore }) => {
    const root = realpathSync.native(mkdtempSync(join(home, "c6-del-")));
    const project = join(root, "project");
    mkdirSync(project, { recursive: true });

    // Session record holds the plain spelling; the archive dir was written with
    // a trailing slash (what an earlier `…/` request would have produced).
    const written = `${project}/`;
    const rec = archiveStore.createSession({ cwd: written, title: "C6 Delete" });
    archiveStore.recordMessage(rec.id, "user", "will be deleted");
    const altDir = archiveStore.archiveDir(written, rec.archive);
    assert.ok(existsSync(altDir), "setup: archive must exist before delete");

    archiveStore.deleteSession(rec.id);

    assert.equal(archiveStore.getSession(rec.id), undefined, "index record must be gone");
    assert.ok(!existsSync(altDir), "the archive under the equivalent spelling must be removed too");
    assert.equal(archiveStore.scanArchives(project).length, 0,
      "the deleted session must not re-surface through any spelling");
    assert.equal(archiveStore.scanArchives(written).length, 0,
      "…including the spelling it was written with");
  });
});

test("C6 session-manage: listManagedSessions cwd filter matches equivalent spellings", async () => {
  const t = makeCwdTree();
  try {
    await withIsolatedStore(async ({ archiveStore, sessionManage }) => {
      const rec = archiveStore.createSession({ cwd: t.project, title: "C6 List" });
      archiveStore.updateSessionMeta(rec.id, { archived: true });

      for (const [label, query] of [
        ["plain", t.project],
        ["`..`", `${t.sub}/..`],
        ["trailing slash", `${t.project}/`],
        ["symlink", t.link],
      ]) {
        const rows = sessionManage.listManagedSessions("archived", query);
        assert.ok(rows.some((r) => r.sessionId === rec.id),
          `listManagedSessions(archived, ${label}) must include the session; got ${JSON.stringify(rows.map((r) => r.sessionId))}`);
      }
      // A different workspace still filters it out.
      const other = sessionManage.listManagedSessions("archived", join(t.root, "elsewhere"));
      assert.equal(other.length, 0, "a different cwd must not match");
    });
  } finally {
    t.cleanup();
  }
});

// Silence the unused-import linter for mkdirSync (left intentionally for
// symmetry with other test files that need to set up nested paths later).
void mkdirSync;