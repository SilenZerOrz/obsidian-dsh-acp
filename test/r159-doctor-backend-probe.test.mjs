// test/r159-doctor-backend-probe.test.mjs — R159 / C9（卡 `-107`）：
// doctor 增加「会话后端不是 JSONL」探测。
//
// 覆盖：
//   1) detectSessionBackend 的四种判定（jsonl / sqlite 物证 / sqlite 配置 / 未知）；
//   2) 私根模式（DSH_ACP_ARCHIVE_IN_MAIN=0）→ skip，不误报；
//   3) **零副作用**：探测前后临时 DSH_HOME 的文件清单（大小 + mtime）逐项相同，
//      且不产生 `-wal` / `-shm` / 新目录；
//   4) 端到端：`node doctor.mjs doctor` 在 SQLite fixture 上打印
//      `ARCHIVE_UNSUPPORTED_BACKEND`，在 JSONL fixture 上打印 `ARCHIVE_BACKEND_JSONL`
//      —— 即「两次运行的原始输出对照」可自动复跑。
//
// 隔离（硬性）：全部落在 mkdtemp 临时目录；DSH_HOME / DSH_ACP_STORE_DIR 指向它，
// DSH_ACP_GC=off 关闭 vault 扫描。**绝不触碰真实 ~/.dsh 与 ~/.dsh-acp。**

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import {
  detectSessionBackend, SESSION_BACKEND,
  ARCHIVE_BACKEND_JSONL, ARCHIVE_BACKEND_UNSUPPORTED,
  ARCHIVE_BACKEND_UNVERIFIED, ARCHIVE_BACKEND_NOT_APPLICABLE,
} from "../archive-store.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DOCTOR = join(HERE, "..", "doctor.mjs");

/** 建一个临时 DSH_HOME；`layout` 决定造哪种后端。 */
function fixture(layout) {
  const home = mkdtempSync(join(tmpdir(), "r159-dsh-"));
  const root = join(home, "sessions");
  mkdirSync(root, { recursive: true });
  if (layout === "jsonl") {
    const dir = join(root, "--proj--", "session-abc");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "session.v4.jsonl.zstd"), "not-really-zstd-but-filename-is-what-matters");
  } else if (layout === "sqlite-marker") {
    const seg = join(root, ".segments");
    mkdirSync(seg, { recursive: true });
    writeFileSync(join(seg, "sessions.sqlite"), "SQLite format 3\u0000");
  } else if (layout === "sqlite-config") {
    const prof = join(home, "profiles", "web");
    mkdirSync(prof, { recursive: true });
    writeFileSync(join(prof, "cordis.patch.yml"), [
      "- id: session-persistence-jsonl",
      "  disabled: true",
      "- insert:",
      "    - id: session-persistence-sqlite",
      "      name: '@deepseek-ai/dsh-session-persistence-sqlite'",
      "      config:",
      "        root: !!js dshHomePath('sessions')",
      "",
    ].join("\n"));
  } else if (layout === "sqlite-config-disabled") {
    const prof = join(home, "profiles", "web");
    mkdirSync(prof, { recursive: true });
    writeFileSync(join(prof, "cordis.patch.yml"), [
      "- id: session-persistence-sqlite",
      "  name: '@deepseek-ai/dsh-session-persistence-sqlite'",
      "  disabled: true",
      "",
    ].join("\n"));
  }
  return { home, root, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

/** 递归快照：相对路径 → `${size}:${mtimeMs}`（用于证明探测零副作用）。 */
function snapshot(dir) {
  const out = {};
  const walk = (abs, rel) => {
    let entries;
    try { entries = readdirSync(abs); } catch { return; }
    for (const name of entries) {
      const childAbs = join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      let st;
      try { st = statSync(childAbs); } catch { continue; }
      out[childRel] = `${st.size}:${st.mtimeMs}`;
      if (st.isDirectory()) walk(childAbs, childRel);
    }
  };
  walk(dir, "");
  return out;
}

test("R159-1 JSONL fixture：判 jsonl / pass，证据是会话日志文件", () => {
  const f = fixture("jsonl");
  try {
    const r = detectSessionBackend({ dshHome: f.home });
    assert.equal(r.backend, SESSION_BACKEND.JSONL);
    assert.equal(r.code, ARCHIVE_BACKEND_JSONL);
    assert.equal(r.status, "pass");
    assert.equal(r.applies, true);
    assert.match(r.evidence, /session\.v4\.jsonl\.zstd$/);
  } finally { f.cleanup(); }
});

test("R159-2 SQLite 物证（.segments/sessions.sqlite）：判 sqlite / fail + 稳定码", () => {
  const f = fixture("sqlite-marker");
  try {
    const r = detectSessionBackend({ dshHome: f.home });
    assert.equal(r.backend, SESSION_BACKEND.SQLITE);
    assert.equal(r.code, ARCHIVE_BACKEND_UNSUPPORTED);
    assert.equal(r.status, "fail");
    assert.match(r.evidence, /\.segments[\\/]sessions\.sqlite$/);
  } finally { f.cleanup(); }
});

test("R159-3 profile 启用 sqlite provider：即使磁盘还全是 JSONL 也要提前报警", () => {
  const f = fixture("sqlite-config");
  try {
    // 同时放一个 JSONL 会话，证明「配置优先于磁盘物证」。
    const dir = join(f.root, "--proj--", "session-abc");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "session.v4.jsonl.zstd"), "x");
    const r = detectSessionBackend({ dshHome: f.home });
    assert.equal(r.backend, SESSION_BACKEND.SQLITE);
    assert.equal(r.code, ARCHIVE_BACKEND_UNSUPPORTED);
    assert.match(r.evidence, /cordis\.patch\.yml$/);
  } finally { f.cleanup(); }
});

test("R159-4 profile 里 sqlite provider 是 disabled: true：不算命中", () => {
  const f = fixture("sqlite-config-disabled");
  try {
    const r = detectSessionBackend({ dshHome: f.home });
    assert.notEqual(r.backend, SESSION_BACKEND.SQLITE, "禁用的 provider 不得被当成启用");
    assert.equal(r.code, ARCHIVE_BACKEND_UNVERIFIED);
  } finally { f.cleanup(); }
});

test("R159-5 空 sessions 目录：判「未知」不判「正常」", () => {
  const f = fixture("empty");
  try {
    const r = detectSessionBackend({ dshHome: f.home });
    assert.equal(r.backend, SESSION_BACKEND.UNKNOWN);
    assert.equal(r.code, ARCHIVE_BACKEND_UNVERIFIED);
    assert.equal(r.status, "unknown");
    assert.notEqual(r.status, "pass", "取证不到时绝不能给 pass");
  } finally { f.cleanup(); }
});

test("R159-6 sessions 目录不存在：判「未知」，不抛", () => {
  const home = mkdtempSync(join(tmpdir(), "r159-missing-"));
  try {
    const r = detectSessionBackend({ dshHome: home });
    assert.equal(r.backend, SESSION_BACKEND.UNKNOWN);
    assert.equal(r.code, ARCHIVE_BACKEND_UNVERIFIED);
    assert.equal(r.evidence, null);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("R159-7 私根模式（DSH_ACP_ARCHIVE_IN_MAIN=0）：skip，不误报", () => {
  const f = fixture("sqlite-marker");
  try {
    const r = detectSessionBackend({ dshHome: f.home, env: { DSH_ACP_ARCHIVE_IN_MAIN: "0" } });
    assert.equal(r.code, ARCHIVE_BACKEND_NOT_APPLICABLE);
    assert.equal(r.status, "skip");
    assert.equal(r.applies, false);
    // 后端类型本身仍然如实报告，只是「不适用」而非「报警」。
    assert.equal(r.backend, SESSION_BACKEND.SQLITE);
  } finally { f.cleanup(); }
});

test("R159-8 零副作用：探测前后临时 DSH_HOME 的文件清单逐项相同（含 SQLite 场景）", () => {
  for (const layout of ["jsonl", "sqlite-marker", "sqlite-config", "empty"]) {
    const f = fixture(layout);
    try {
      const before = snapshot(f.home);
      detectSessionBackend({ dshHome: f.home });
      detectSessionBackend({ dshHome: f.home, env: { DSH_ACP_ARCHIVE_IN_MAIN: "0" } });
      const after = snapshot(f.home);
      assert.deepEqual(after, before, `[${layout}] 探测不得创建/修改/删除任何文件（含 -wal/-shm）`);
      assert.equal(
        Object.keys(after).some((p) => /-(wal|shm)$/.test(p)), false,
        `[${layout}] 不得打开数据库产生 WAL/SHM 伙伴文件`,
      );
    } finally { f.cleanup(); }
  }
});

test("R159-10 无关 profile 里装了 sqlite provider：不误报（只看 headless/web + DSH_PROFILE）", () => {
  const f = fixture("empty");
  try {
    const prof = join(f.home, "profiles", "desktop");
    mkdirSync(prof, { recursive: true });
    writeFileSync(join(prof, "cordis.patch.yml"), [
      "- id: session-persistence-sqlite",
      "  name: '@deepseek-ai/dsh-session-persistence-sqlite'",
      "",
    ].join("\n"));
    const r = detectSessionBackend({ dshHome: f.home, env: {} });
    assert.equal(r.backend, SESSION_BACKEND.UNKNOWN, "无关 profile 不足以判定宿主后端");

    // 但如果 DSH_PROFILE 明确指向 desktop，就该命中。
    const r2 = detectSessionBackend({ dshHome: f.home, env: { DSH_PROFILE: "desktop" } });
    assert.equal(r2.backend, SESSION_BACKEND.SQLITE);
    assert.equal(r2.code, ARCHIVE_BACKEND_UNSUPPORTED);
  } finally { f.cleanup(); }
});

/** 子进程跑 doctor（入口是 doctor.mjs，避免 dsh-acp.mjs 的 self-check 噪声）。 */
function runDoctor(dshHome) {
  const env = {
    ...process.env,
    DSH_HOME: dshHome,
    DSH_ACP_STORE_DIR: join(dshHome, "store"),
    DSH_ACP_GC: "off",
    // 让 diagnoseDsh 跳过 headless profile 检查，隔离出「后端」这一个变量。
    DSH_PROFILE: "web",
  };
  const r = spawnSync(process.execPath, [DOCTOR, "doctor"], {
    encoding: "utf8", timeout: 60000, env,
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

test("R159-9 端到端对照：SQLite 环境报 ARCHIVE_UNSUPPORTED_BACKEND，JSONL 环境报 ARCHIVE_BACKEND_JSONL", () => {
  const bad = fixture("sqlite-marker");
  const good = fixture("jsonl");
  try {
    const a = runDoctor(bad.home);
    const b = runDoctor(good.home);

    assert.match(a.out, /ARCHIVE_UNSUPPORTED_BACKEND/, `SQLite 环境必须给出稳定码；实际输出：\n${a.out}`);
    assert.match(a.out, /归档 \/ 回收站 \/ 导出将不可用/, "必须有一行人话解释影响面");
    assert.doesNotMatch(a.out, /ARCHIVE_BACKEND_JSONL/, "SQLite 环境不得同时给绿灯");
    assert.doesNotMatch(a.out, /体检通过/, "SQLite 环境不得出现「体检通过」假绿灯");
    assert.equal(a.status, 1, "后端不支持时退出码必须非 0");

    assert.match(b.out, /ARCHIVE_BACKEND_JSONL/, `JSONL 环境必须 pass；实际输出：\n${b.out}`);
    assert.doesNotMatch(b.out, /ARCHIVE_UNSUPPORTED_BACKEND/, "JSONL 环境不得误报");
    assert.equal(b.status, 0, `JSONL 环境必须退出 0；实际输出：\n${b.out}`);
  } finally {
    bad.cleanup();
    good.cleanup();
  }
});
