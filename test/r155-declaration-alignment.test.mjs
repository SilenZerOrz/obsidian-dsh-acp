// test/r155-declaration-alignment.test.mjs — B1（R155）：声明层对齐 peer / engines / zod / locale（C1+C2+C4+C5）
//
// 本文件只钉「声明」与「声明与判定器的一致性」，不测业务逻辑：
//   ① peerDependencies["@deepseek-ai/dsh-acp"] 上界包含 0.3.0-rc.2，并保留 0.2.2-rc.5 锚点；
//   ② engines.node 与宿主 @deepseek-ai/dsh@0.3.0-rc.2 的 `^24.22.3 || >=26.13.1` 一致；
//   ③ zod peer 放宽到 `^3.25.76 || ^4.6.6`，且 doctor 的 Node/peer 判定器能吃 `||` 与 `^`；
//   ④ @deepseek-ai/dsh-client-locale 在 peerDependencies 里有显式可选范围（禁裸名）；
//   ⑤ doctor.mjs 里的 peer 常量与 package.json 逐字一致（防止两处漂移）；
//   ⑥ package-lock.json 根条目镜像同一组声明（npm ci 的 canonical lock）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { DSH_ACP_PEER_RANGE, MIN_NODE_RANGE, MIN_NODE_VERSION, satisfiesRange } from "../doctor.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const PKG = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
const LOCK = JSON.parse(readFileSync(join(REPO, "package-lock.json"), "utf8"));
const LOCK_ROOT = LOCK.packages[""];

/** npm caret 展开后的上界（供断言用）：0.x 的 ^ 只放行同 minor 线。 */
test("R155-①: dsh-acp peer 上界含 0.3.0-rc.2，且 0.2.2-rc.5 不被挤掉", () => {
  const range = PKG.peerDependencies["@deepseek-ai/dsh-acp"];
  assert.equal(range, DSH_ACP_PEER_RANGE, "doctor 常量必须与 package.json 逐字一致");
  // npm 侧是裸 semver（不含 includePrerelease）：预发布版本要由显式锚点纳入。
  assert.match(range, /<0\.4\.0-0/, "上界必须是 <0.4.0-0（0.4.0 起是新契约，未验证）");
  assert.match(range, />=0\.3\.0-0/, "0.3.0 线必须有显式下界锚点，否则 npm 对 0.3.0-rc.2 判 false");
  assert.match(range, />=0\.2\.2-rc\.5/, "0.2.2-rc.5（本机 profile 实装版）必须是显式锚点");
  // doctor 侧是「含预发布」口径（与宿主 plugin-compatibility 一致）。
  for (const v of ["0.2.2-rc.5", "0.3.0-alpha.1", "0.3.0-rc.1", "0.3.0-rc.2", "0.3.0"]) {
    assert.equal(satisfiesRange(v, range), true, `${v} 应判为区间内`);
  }
  for (const v of ["0.1.5-rc.3", "0.4.0-0", "0.4.0", "1.0.0"]) {
    assert.equal(satisfiesRange(v, range), false, `${v} 应判为区间外`);
  }
});

test("R155-②: engines.node 对齐宿主 ^24.22.3 || >=26.13.1", () => {
  assert.equal(PKG.engines?.node, "^24.22.3 || >=26.13.1");
  assert.equal(MIN_NODE_RANGE, PKG.engines.node, "doctor 常量必须与 package.json 逐字一致");
  assert.equal(MIN_NODE_VERSION, "24.22.3", "提示文案用的下界");
  // 本机 Node 24.21.0 必须在区间外（否则「升级前先升 Node」这条前置会被静默放行）。
  assert.equal(satisfiesRange("24.21.0", PKG.engines.node), false, "本机 24.21.0 不达标");
  assert.equal(satisfiesRange("24.22.3", PKG.engines.node), true, "App 自带 24.22.3 达标");
  assert.equal(satisfiesRange("26.13.1", PKG.engines.node), true, "|| 第二支");
  assert.equal(satisfiesRange("25.0.0", PKG.engines.node), false, "24 与 26 之间是空档");
  // 旧声明 `>=22.13` 会把 22.x/23.x 放进来 —— 宿主 0.3.x 已不支持。
  assert.equal(satisfiesRange("22.13.0", PKG.engines.node), false);
});

test("R155-③: zod peer 放宽到 ^3.25.76 || ^4.6.6（宿主 dsh-acp 0.3.0-rc.2 带 zod 4.6.6）", () => {
  assert.equal(PKG.peerDependencies?.zod, "^3.25.76 || ^4.6.6");
  assert.equal(satisfiesRange("4.6.6", PKG.peerDependencies.zod), true, "zod 4.6.6 在区间内");
  assert.equal(satisfiesRange("3.25.76", PKG.peerDependencies.zod), true, "旧 zod 3.25.76 仍在支持面");
  assert.equal(satisfiesRange("4.0.0", PKG.peerDependencies.zod), false, "4.0.0 未经验证，不放行");
  assert.equal(satisfiesRange("5.0.0", PKG.peerDependencies.zod), false);
});

test("R155-④: dsh-client-locale 有显式可选 peer 范围（不再裸名）", () => {
  const range = PKG.peerDependencies["@deepseek-ai/dsh-client-locale"];
  assert.ok(typeof range === "string" && range.length > 0,
    "locale 只在 dsh.client.inject 与 peerDependenciesMeta 里出现 = 裸名：装机会去解析 dist-tags.latest(=0.0.1-rc.1)");
  assert.equal(PKG.peerDependenciesMeta?.["@deepseek-ai/dsh-client-locale"]?.optional, true,
    "locale 是可选服务，必须保持 optional");
  assert.equal(satisfiesRange("0.2.2-rc.5", range), true, "本机 profile 实装版");
  assert.equal(satisfiesRange("0.3.0-rc.2", range), true, "目标版");
  assert.equal(satisfiesRange("0.0.1-rc.1", range), false, "latest 标签的 4 个月前版本不在区间内");
  assert.equal(satisfiesRange("0.4.0-0", range), false, "上界排他");
});

test("R155-⑤: 既有的 peerDependenciesMeta 条目一个都没被删", () => {
  const meta = PKG.peerDependenciesMeta ?? {};
  for (const k of ["@deepseek-ai/dsh-acp", "dsh-better-sidebar", "@deepseek-ai/dsh-client-locale",
                   "@deepseek-ai/dsh-client-ui-workspace", "react"]) {
    assert.equal(meta[k]?.optional, true, `${k} 的 optional 声明必须保留`);
  }
});

test("R155-⑥: package-lock 根条目镜像 peer / engines（npm ci 的 canonical lock）", () => {
  assert.equal(LOCK_ROOT.engines?.node, PKG.engines.node);
  assert.equal(LOCK_ROOT.engines?.dsh, PKG.engines.dsh);
  for (const name of ["@deepseek-ai/cordis", "@deepseek-ai/dsh-acp",
                      "@deepseek-ai/dsh-client-locale", "react", "zod"]) {
    assert.equal(LOCK_ROOT.peerDependencies?.[name], PKG.peerDependencies[name],
      `lock root 的 peer ${name} 必须与 package.json 一致`);
  }
  assert.equal(String(LOCK_ROOT.peerDependenciesMeta?.["@deepseek-ai/dsh-client-locale"]?.optional), "true");
});

test("R155-⑦: version 已由发版卡裁决并 bump 到 0.4.3（断言随发版同步）", () => {
  // 原硬边界是「未裁决前不许自行改」；0.4.3 已裁决，bump 由发版提交执行，
  // 本断言随之更新，仍用于钉住「版本号只在发版卡改动」这条纪律。
  assert.equal(PKG.version, "0.4.3", "版本号只在发版卡改动；改了 0.4.3 就同步这里");
});

test("R155-⑧: zod4-only 环境不误报 ZOD_MISSING（doctor 判定与版本无关）", async () => {
  // 实测事实：checkZodMissing 只判 `node_modules/zod` 目录是否存在，从不读版本，
  // 因此把 peer 放宽到 ^4.6.6 后它天然不会在 zod 4 上报错。本用例把这件事钉住：
  // 夹具里只放一个 zod 4.6.6（目录存在、package.json 只写版本），判定必须 pass。
  const { createContext, runChecks } = await import("../lib/selfcheck/audit.mjs");
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "r155-"));
  try {
    const adapter = join(root, "adapter");
    mkdirSync(join(adapter, "node_modules", "zod"), { recursive: true });
    writeFileSync(join(adapter, "node_modules", "zod", "package.json"),
      JSON.stringify({ name: "zod", version: "4.6.6" }));
    mkdirSync(join(root, "dsh", "profiles", "headless", "node_modules"), { recursive: true });
    const ctx = createContext({
      env: { DSH_HOME: join(root, "dsh"), DSH_ACP_ADAPTER_PATH: adapter },
      fast: true,
    });
    const { checks } = await runChecks(ctx);
    const zod = checks.find((c) => c.id === "ZOD_MISSING");
    assert.equal(zod?.status, "pass", "zod 4.6.6 已存在时不得判 ZOD_MISSING");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
