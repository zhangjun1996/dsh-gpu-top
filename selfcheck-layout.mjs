/**
 * dsh-gpu-top 布局自检（无头 Edge 实测，离线，零 npm 依赖）。
 *
 * 跑法：node selfcheck-layout.mjs      （退出码：有 FAIL 则 1，否则 0）
 * item() / PASS / FAIL / SKIP 计数与退出码风格照抄 selfcheck.mjs 与 selfcheck-client.mjs。
 *
 * 流程：
 *   1) 装载 lib/client.js：假 window.__ModuleLoader__ + 假 document/localStorage（照 selfcheck-client.mjs），
 *      apply(假 ctx) 后从 fakeDocument.styles[0].textContent 拿到注入 CSS（injectedCss），
 *      并从 exports.__internals 拿 GpuPanel / zh 字典 / 格式化工具。
 *   2) 真实 React（react-dom/server.renderToStaticMarkup）静态渲染 GpuPanel。GpuPanel 只渲染 -body 片段，
 *      所以外面按 CSS 结构补面板根 div.dsh-gpu-top（inline 100vw×100vh）。连同注入 CSS 拼成独立页面
 *      写到仓库 tmp/layout-fixture.html。
 *   3) 起无头 Microsoft Edge（--window-size=1735,1010，照用户实拍尺寸）+ 随机端口 12000–13000，
 *      全局 fetch 轮询 /json/version 就绪 → /json/new?url=file://… → 全局 WebSocket 连页面 target →
 *      Page.enable → Page.navigate → 等 Page.loadEventFired → Runtime.evaluate 一次取回全部几何度量
 *      （每张 -card 的 className/rect/scrollWidth/clientWidth、系统卡内最后子元素 rect、
 *       每张带表卡的 -procs 矩形、全部 th 矩形、每列首 td 矩形、结束列 th/td 矩形、面板矩形）。
 *   4) 再 Emulation.setDeviceMetricsOverride 收成 700×900 复量一遍（窄档）。
 *   5) 断言 L1…L8，收尾杀 Edge（进程组 SIGKILL）；tmp/edge-layout-profile 留着不提交。
 *
 * 夹具口径（和 selfcheck-client.mjs 的快照有意不同，理由在这里）：
 *   骨架沿用它的 4×RTX 4090 + config，再加 system 段（CPU 卡 / 内存卡），照用户实拍「两张卡各 6 行进程表」
 *   给 GPU0 / GPU1 各 6 行进程。热卡：GPU0 显存 22400/24564 MiB = 91.2% ≥ 90% → tone("mem")=hot →
 *   卡内进度条与数值都是红色（statusOf() 也判 bad，状态点红；但状态点在 ControlBar，GpuPanel 不渲染，
 *   所以这里验的是卡内的 hot 红色仪表）。
 *   有意差别：GPU2 / GPU3 也给了 2 行 / 3 行进程，让四张显卡卡都挂 -card-hasproc。
 *   原因：1735px 面板里若只有两张带表卡，六张卡（2×200 基宽系统卡 + 2×320 带表 + 2×200 精简）
 *   基宽合计 1440 + 5×8 间距 = 1480 ≤ 1719，全挤在同一 flex 行里摊完，带表卡只有 359.83px——
 *   「宽卡六列均摊、短列被撑开、数值表头与右对齐数值错位」这个病根本没有载体（L4/L5/L6 咬不到东西）。
 *   四张卡都带表后基宽合计 1720 > 1719，最后一张换行成 1719px 宽卡，短列撑开与表头错位才会真实出现。
 *   宽卡档位的存在条件（给改代码的人口径，实测得来）：六张卡基宽合计 2×200 + 4×320 = 1680，加 5×8 间距 = 1720；
 *   面板内宽 = 视口宽 − 16（-body 左右各 8 内边距）。视口 ≤1735 → 1720 > 内宽 → 换行 → 落单那张被
 *   flex-grow 撑成整行满宽（实测内宽 1711 → 卡宽 1711）；视口 ≥1736 → 六张挤一行摊完，带表卡只有约 360px，
 *   「宽卡」（≥500 / ≥600）这一档根本不存在。所以 @container (min-width:500px) 那档只在换行后的满宽卡
 *   或超宽面板里生效，只在六卡一行时改等于没改。
 *   另注：--window-size=1735,1010 在 headless=new 下视口实测 1727×932（窗口装饰占掉 8×78），断言按实测视口跑。
 *
 *   2027-01-02 用户改判（gpu-cap_0102，实拍后定的「更均衡并排」口径）：卡片上限宽 560px——带进程表的卡不许
 *   被 flex-grow 撑成 ~850px 那种超宽卡；换行规则（基宽 200 / 带表 320）不动；末行右侧允许留白——
 *   0.8.1 那条「同一行的卡自动长满、不留整块空白」的定案当场作废。本文件据此两处跟进：
 *   ① 新增 L9「无超宽卡」：宽档（1727×932）任何 -card 实测宽 ≤561（含 1px 容差）；
 *   ② L4 的「宽卡」口径从「最宽 ≥600」降到「最宽 ≥440」——限宽生效后最宽带表卡只会 ≤560，
 *     ≥600 的门槛永远取不到样本（断言会空咬），≥440 仍能取到真正的宽卡样本。
 *     上面那句「（≥500 / ≥600）」按这个口径读作「≥500（进程名放宽档）/ ≥440（L4 宽卡样本门槛）」。
 *
 * SKIP 策略（对齐 selfcheck-client.mjs）：解析不到真实 react / react-dom/server、
 * 没有全局 WebSocket/fetch、或找不到 Edge 可执行文件时，相关项标 SKIP 并以退出码 0 结束，
 * 绝不把没跑过的东西伪造成 PASS。L8 是注入 CSS 的字符串检查，不依赖浏览器，照旧会判。
 */

import { createRequire } from "node:module";
import { readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const clientPath = path.join(here, "lib", "client.js");
const tmpDir = path.join(here, "tmp");
const fixturePath = path.join(tmpDir, "layout-fixture.html");
const edgeProfileDir = path.join(tmpDir, "edge-layout-profile");
const EDGE_BIN = process.env.LAYOUT_EDGE_BIN || "/usr/bin/microsoft-edge";
const VIEW_WIDE = { w: 1735, h: 1010 };
const VIEW_NARROW = { w: 700, h: 900 };

// React 只从真实安装里解析（首选 lead 指定的 pnpm 目录），解析不到就 SKIP。
const REACT_SEARCH_PATHS = [
  "/home/zhangjun/Documents/deepseek-harness/default-workspace/fork-clone-0351/node_modules/.pnpm/react-dom@18.2.0_react@18.2.0/node_modules",
  "/home/zhangjun/.dsh/profiles/web/node_modules",
  here,
  path.join(here, "node_modules"),
  "/home/zhangjun/.nvm/versions/node/v24.22.1/lib/node_modules/@deepseek-ai/dsh/node_modules"
];

let passCount = 0;
let failCount = 0;
let skipCount = 0;
const SKIP = Symbol("skip");

/** 记录一项断言的结果。 */
function item(name, fn) {
  try {
    const result = fn();
    if (result === SKIP) {
      skipCount++;
      console.log("SKIP  " + name);
      return;
    }
    if (result === true) {
      passCount++;
      console.log("PASS  " + name);
      return;
    }
    failCount++;
    console.log("FAIL  " + name + (typeof result === "string" ? " — " + result : ""));
  } catch (error) {
    failCount++;
    console.log("FAIL  " + name + " — " + (error && error.message ? error.message : String(error)));
  }
}

/** 断言辅助：不成立就抛，交给 item 记成 FAIL。 */
function assert(condition, message) {
  if (!condition) throw new Error(message || "断言不成立");
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error((message || "值不符") + "：期望 " + JSON.stringify(expected) + "，实际 " + JSON.stringify(actual));
  }
}

const num2 = (v) => Math.round(Number(v) * 100) / 100;
const fmt = (v) => (v == null || !Number.isFinite(Number(v)) ? "—" : num2(v).toFixed(2));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- 1. React 解析

console.log("== 1. React 解析 ==");

const localRequire = createRequire(path.join(here, "selfcheck-layout.mjs"));
let reactImpl = null;
let reactSource = "";
let reactDomServer = null;
let reactDomSource = "";
for (const dir of REACT_SEARCH_PATHS) {
  if (!reactImpl) {
    try {
      const resolved = localRequire.resolve("react", { paths: [dir] });
      reactImpl = localRequire(resolved);
      reactSource = resolved;
    } catch (error) {
      /* 这个路径没有 react，换下一个 */
    }
  }
  if (!reactDomServer || !reactDomServer.renderToStaticMarkup) {
    try {
      const resolved = localRequire.resolve("react-dom/server", { paths: [dir] });
      reactDomServer = localRequire(resolved);
      reactDomSource = resolved;
    } catch (error) {
      /* 这个路径没有 react-dom/server */
    }
  }
}
console.log("  react: " + (reactImpl ? reactSource : "未解析到 → 渲染与实测项 SKIP"));
console.log("  react-dom/server: " + (reactDomServer?.renderToStaticMarkup ? reactDomSource : "未解析到 → 渲染与实测项 SKIP"));
const reactReady = !!(reactImpl && reactDomServer && reactDomServer.renderToStaticMarkup);

// ---------------------------------------------------------------- 2. 装载 bundle，拿注入 CSS 与 internals

console.log("== 2. bundle 装载（假 loader / 假 document，照 selfcheck-client.mjs） ==");

const fakeDocument = {
  baseURI: "https://example.com/proxy/3080/",
  styles: [],
  createElement(tag) {
    const self = {
      tag,
      attrs: {},
      textContent: "",
      setAttribute(key, value) {
        self.attrs[key] = value;
      },
      remove() {
        self.removed = true;
        fakeDocument.styles = fakeDocument.styles.filter((s) => s !== self);
      }
    };
    return self;
  },
  querySelector() {
    return null;
  },
  get head() {
    return {
      appendChild(el) {
        fakeDocument.styles.push(el);
      }
    };
  }
};

const fakeLocalStorage = {
  map: new Map(),
  getItem(key) {
    return fakeLocalStorage.map.has(key) ? fakeLocalStorage.map.get(key) : null;
  },
  setItem(key, value) {
    fakeLocalStorage.map.set(key, String(value));
  },
  removeItem(key) {
    fakeLocalStorage.map.delete(key);
  }
};

/** 最小假宿主 ctx：只喂 apply() 要用的座位（照 selfcheck-client.mjs 的 makeFakeCtx 精简）。 */
function makeFakeCtx(activeLocale) {
  const effects = [];
  const listeners = {};
  const runEffect = (fn, label) => {
    const disposer = fn();
    effects.push({ label, disposer });
    return () => {
      if (typeof disposer === "function") disposer();
    };
  };
  const ctx = {
    effect: runEffect,
    inject(deps) {
      void deps; // 可选依赖（betterSidebar）没提供，apply 应整段跳过
      return () => {};
    },
    slots: {
      inject(name, cb) {
        cb();
        return () => {};
      },
      register(definition, component) {
        return { definition, component };
      }
    },
    sidebarRightTabs: {
      register() {
        return () => {};
      }
    },
    locale: {
      getSnapshot: () => ({ active: activeLocale, locales: [{ id: activeLocale, label: activeLocale }], revision: 1 })
    },
    on(event, listener) {
      (listeners[event] = listeners[event] || []).push(listener);
      return () => {
        listeners[event] = (listeners[event] || []).filter((fn) => fn !== listener);
      };
    }
  };
  return { ctx, effects };
}

let exportsObj = null;
let internals = null;
let injectedCss = "";
let loadError = "";

item("执行 bundle 并拿到 exports", () => {
  const src = readFileSync(clientPath, "utf8");
  let loaded = null;
  const windowShim = {
    __ModuleLoader__: {
      load(def) {
        loaded = def;
      }
    }
  };
  const run = new Function("window", "document", "localStorage", "fetch", src);
  run(windowShim, fakeDocument, fakeLocalStorage, () => Promise.reject(new Error("自检不发请求")));
  assert(loaded != null, "没有调用 window.__ModuleLoader__.load");
  assertEqual(loaded.id, "dsh-gpu-top", "load 的 id");
  exportsObj = loaded.factory((name) => {
    if (name === "react") return reactImpl || {};
    throw new Error("不该 require 别的模块：" + name);
  });
  assert(exportsObj && typeof exportsObj === "object", "exports 不是对象");
  internals = exportsObj.__internals;
  assert(internals && typeof internals === "object", "缺 __internals");
  assert(typeof internals.GpuPanel === "function", "缺 __internals.GpuPanel");
  return true;
});

item("apply(假 ctx) 注入页签样式，拿到 injectedCss", () => {
  assert(exportsObj && typeof exportsObj.apply === "function", "apply 缺失");
  const fake = makeFakeCtx("zh-CN");
  assertEqual(exportsObj.apply(fake.ctx), undefined, "apply 返回值");
  assert(fakeDocument.styles.length >= 1, "没有注入 style");
  const tag = fakeDocument.styles[0];
  assertEqual(tag.attrs["data-plugin"], "dsh-gpu-top", "data-plugin");
  injectedCss = String(tag.textContent || "");
  assert(injectedCss.includes(".dsh-gpu-top"), "注入 CSS 里没有 .dsh-gpu-top 规则");
  for (const e of fake.effects) if (typeof e.disposer === "function") e.disposer();
  return true;
});

if (!internals || !injectedCss) loadError = "bundle 装载或注入 CSS 没成";

const makeT = (lang) => (key, params) => {
  const dict = lang === "en" ? internals.en : internals.zh;
  let text = dict && dict[key] != null ? dict[key] : internals.en && internals.en[key] != null ? internals.en[key] : key;
  if (params) text = String(text).replace(/\{(\w+)\}/g, (m, name) => (params[name] == null ? m : String(params[name])));
  return text;
};

// ---------------------------------------------------------------- 3. 快照夹具（沿用 selfcheck-client 的骨架 + system）

/** 一行进程（字段名照冻结契约）。 */
function proc(pid, user, name, memMiB, uptimeS, rssMiB, cmdline) {
  return { pid, user, name, cmdline: cmdline == null ? "/usr/bin/" + name : cmdline, rssMiB, uptimeS, memMiB };
}

// 用户实拍里两张卡各 6 行进程表：GPU0（热卡）、GPU1 各给 6 行；GPU2/GPU3 给少量行（见文件头「夹具口径」）。
const procsCard0 = [
  proc(4158389, "zhangjun", "python", 9210, 3192, 3904, "/home/zhangjun/.venv/bin/python experiments/train.py --run a"),
  proc(4158401, "zhangjun", "python", 4310, 3102, 1810, "/home/zhangjun/.venv/bin/python experiments/train.py --run b"),
  proc(4158412, "zhangjun", "torchrun", 3120, 3060, 1420, "/home/zhangjun/.venv/bin/torchrun --nproc_per_node=2 train.py"),
  proc(4158433, "root", "dcgm-exporter", 1180, 276000, 512, "/usr/bin/dcgm-exporter -f /etc/dcgm/default-counters.csv"),
  proc(4158451, "zhangjun", "tensorboard", 940, 8123, 760, "/home/zhangjun/.venv/bin/tensorboard --logdir runs"),
  proc(4158471, "zhangjun", "jupyter-lab", 540, 61233, 980, "/home/zhangjun/.venv/bin/jupyter-lab --no-browser")
];
const procsCard1 = [
  proc(4159021, "root", "deepscale-train", 8600, 4210, 5120, "/opt/deepscale/bin/deepscale-train --config /etc/deepscale/a.yml"),
  proc(4159044, "root", "deepscale-train", 5200, 4180, 4096, "/opt/deepscale/bin/deepscale-train --config /etc/deepscale/b.yml"),
  proc(4159077, "liyun", "vllm", 3900, 9120, 2200, "/usr/local/bin/vllm serve qwen2.5-32b --max-model-len 8192"),
  proc(4159102, "liyun", "python", 1500, 9100, 1210, "/usr/local/bin/python tools/eval_harness.py --split dev"),
  proc(4159133, "zhangjun", "nsys", 620, 320, 410, "/opt/nvidia/nsight-systems/bin/nsys profile --duration=30 python probe.py"),
  proc(4159155, "zhangjun", "nvidia-smi", 40, 12, 12, "/usr/bin/nvidia-smi --query-gpu=utilization.gpu --format=csv")
];
const procsCard2 = [
  proc(4160311, "zhangjun", "python", 2100, 1210, 1500, "/home/zhangjun/.venv/bin/python tools/quantize.py --bits 4"),
  proc(4160322, "zhangjun", "python", 700, 1180, 640, "/home/zhangjun/.venv/bin/python tools/tokenize_shard.py --shard 3")
];
const procsCard3 = [
  proc(4161002, "wuyi", "blender", 5100, 15120, 3300, "/opt/blender/4.3/blender -b scene.blend -f 1"),
  proc(4161018, "wuyi", "python", 1900, 15090, 1100, "/opt/blender/4.3/python -m compositor.run --gpu 3"),
  proc(4161034, "zhangjun", "ffmpeg", 320, 640, 240, "/usr/bin/ffmpeg -hwaccel cuda -i in.mp4 out.mp4")
];

const snapshot = {
  ok: true,
  backend: "nvidia-smi",
  driver: "580.126.09",
  cuda: "13.0",
  ts: 1700000000000,
  gpus: [
    {
      index: 0,
      name: "NVIDIA GeForce RTX 4090",
      uuid: "GPU-0000",
      utilPct: 97,
      memUtilPct: 94,
      memUsedMiB: 22400, // 22400/24564 = 91.2% ≥ 90% → 热卡（mem tone = hot → 条/数值红，状态点 bad）
      memFreeMiB: 2164,
      memTotalMiB: 24564,
      tempC: 88,
      memTempC: 91,
      powerW: 421.5,
      powerLimitW: 450,
      fanPct: 72,
      clockSm: 2100,
      clockMaxSm: 3105,
      pstate: "P0",
      processes: procsCard0
    },
    {
      index: 1,
      name: "NVIDIA GeForce RTX 4090",
      uuid: "GPU-0001",
      utilPct: 88,
      memUtilPct: 86,
      memUsedMiB: 21000,
      memFreeMiB: 3564,
      memTotalMiB: 24564,
      tempC: 81,
      memTempC: 84,
      powerW: 388.2,
      powerLimitW: 450,
      fanPct: 68,
      clockSm: 1980,
      clockMaxSm: 3105,
      pstate: "P0",
      processes: procsCard1
    },
    {
      index: 2,
      name: "NVIDIA GeForce RTX 4090",
      uuid: "GPU-0002",
      utilPct: 41,
      memUtilPct: 20,
      memUsedMiB: 4820,
      memFreeMiB: 19744,
      memTotalMiB: 24564,
      tempC: 63,
      memTempC: null,
      powerW: 196.4,
      powerLimitW: 450,
      fanPct: 45,
      clockSm: 2520,
      clockMaxSm: 3105,
      pstate: "P2",
      processes: procsCard2
    },
    {
      index: 3,
      name: "NVIDIA GeForce RTX 4090",
      uuid: "GPU-0003",
      utilPct: 55,
      memUtilPct: 30,
      memUsedMiB: 7400,
      memFreeMiB: 17164,
      memTotalMiB: 24564,
      tempC: 69,
      memTempC: null,
      powerW: 244.8,
      powerLimitW: 450,
      fanPct: 51,
      clockSm: 2400,
      clockMaxSm: 3105,
      pstate: "P2",
      processes: procsCard3
    }
  ],
  config: { pollMs: 1000, showProcesses: true, allowKill: true, maxProcesses: 30 }
};

// 系统段：字段照冻结契约，量级照用户本机（内存约九成，热档）。
const system = {
  cpuPct: 42.6,
  cpuCores: 32,
  load1: 6.4,
  load5: 5.1,
  load15: 4.2,
  memTotalMiB: 64306,
  memUsedMiB: 57820,
  memAvailMiB: 6486,
  uptimeS: 276000,
  bootAtMs: null,
  user: "zhangjun",
  platform: "linux",
  arch: "x86_64",
  hostname: "workstation"
};

const panelProps = {
  snapshot: { ...snapshot, system },
  prefs: { pollMs: 1000, paused: false, sort: "index", showProcesses: true },
  history: {
    "#0": { util: [40, 62, 88, 97], mem: [70, 84, 90, 91], temp: [66, 79, 85, 88], power: [220, 330, 400, 421] },
    "#1": { util: [30, 55, 74, 88], mem: [60, 72, 80, 86], temp: [60, 70, 76, 81], power: [180, 280, 350, 388] },
    "#2": { util: [10, 20, 33, 41], mem: [12, 15, 18, 20], temp: [50, 55, 60, 63], power: [90, 130, 170, 196] },
    "#3": { util: [15, 25, 40, 55], mem: [18, 22, 27, 30], temp: [52, 58, 64, 69], power: [110, 160, 205, 244] },
    "sys:cpu": { cpu: [12, 24, 33, 42] }
  },
  t: makeT("zh"),
  onKillRequest: () => {},
  killState: {},
  lang: "zh-CN"
};

/** 独立页面：注入 CSS + 面板根（GpuPanel 只出 -body 片段，这里按 CSS 结构补 div.dsh-gpu-top）。 */
const existsSyncSafe = (p) => {
  try {
    return statSync(p).isFile();
  } catch (error) {
    return false;
  }
};

const htmlOf = (markup) =>
  [
    "<!doctype html>",
    '<html lang="zh-CN"><head><meta charset="utf-8">',
    "<title>dsh-gpu-top 布局夹具</title>",
    // 外壳：根容器 100vw × 100vh，页面不出滚动条（视口宽就是面板宽）
    "<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#ffffff}</style>",
    "<style>",
    injectedCss,
    "</style>",
    // 可选：LAYOUT_CSS_PATCH=<补丁 css 路径> 把补丁追加到最后（只影响 tmp/ 里的夹具，绝不动 lib/client.js）。
    // 用途：验证「断言在计划修复落地后会转绿」，不是自检的常规路径。
    ...(process.env.LAYOUT_CSS_PATCH && existsSyncSafe(process.env.LAYOUT_CSS_PATCH)
      ? ['<style data-preview-patch="' + process.env.LAYOUT_CSS_PATCH + '">', readFileSync(process.env.LAYOUT_CSS_PATCH, "utf8"), "</style>"]
      : []),
    "</head><body>",
    '<div class="dsh-gpu-top" id="panel" style="width:100vw;height:100vh">',
    markup,
    "</div>",
     "</body></html>"
   ].join("\n");

// ---------------------------------------------------------------- 4. 页内度量脚本（toString 后送进浏览器，必须自包含）

function measureInPage() {
  const NS = "dsh-gpu-top";
  const r2 = (v) => Math.round(Number(v) * 100) / 100;
  const boxOf = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r2(r.x), y: r2(r.y), w: r2(r.width), h: r2(r.height), right: r2(r.right), bottom: r2(r.bottom) };
  };
  const isHidden = (el) => {
    if (!el) return true;
    const cs = getComputedStyle(el);
    return cs.display === "none" || cs.visibility === "hidden" || el.offsetParent === null;
  };
  /** 量单元格里第一段非空白文字的墨迹右缘：表头左对齐 vs 数值右对齐的错位只有在文字上才看得出来。 */
  const inkRight = (el) => {
    if (!el) return null;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
    let node = walker.nextNode();
    while (node && !String(node.nodeValue).trim()) node = walker.nextNode();
    if (!node) return null;
    const raw = String(node.nodeValue);
    let start = raw.search(/\S/);
    if (start < 0) start = 0;
    let end = raw.length;
    while (end > start && /\s/.test(raw.charAt(end - 1))) end--;
    if (end <= start) return null;
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    const rects = range.getClientRects();
    if (!rects.length) return null;
    let right = -Infinity;
    for (let i = 0; i < rects.length; i++) right = Math.max(right, rects[i].right);
    return r2(right);
  };
  const cellOf = (el) => ({
    text: (el.textContent || "").trim(),
    cls: el.className || "",
    box: boxOf(el),
    inkRight: inkRight(el),
    hidden: isHidden(el)
  });
  const cards = Array.prototype.map.call(document.querySelectorAll("." + NS + "-card"), (card) => {
    const out = {
      cls: card.className,
      sys: card.classList.contains(NS + "-sys"),
      hasProc: card.classList.contains(NS + "-card-hasproc"),
      box: boxOf(card),
      scrollWidth: card.scrollWidth,
      clientWidth: card.clientWidth,
      lastChildCls: card.lastElementChild ? card.lastElementChild.className : "",
      lastChild: boxOf(card.lastElementChild)
    };
    const procs = card.querySelector("." + NS + "-procs");
    if (procs) {
      const table = procs.querySelector("table");
      const headRow = table ? table.querySelector("thead tr") : null;
      const ths = headRow ? Array.prototype.map.call(headRow.children, cellOf) : [];
      let firstRow = null;
      if (table && headRow) {
        const rows = Array.prototype.filter.call(table.querySelectorAll("tbody tr"), (tr) => tr.children.length === ths.length);
        if (rows.length) firstRow = Array.prototype.map.call(rows[0].children, cellOf);
      }
      out.procs = {
        box: boxOf(procs),
        scrollWidth: procs.scrollWidth,
        clientWidth: procs.clientWidth,
        columns: ths.length,
        ths: ths,
        firstRow: firstRow,
        killTh: ths.length ? ths[ths.length - 1] : null,
        killTd: firstRow && firstRow.length ? firstRow[firstRow.length - 1] : null
      };
    }
    return out;
  });
  return {
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    devicePixelRatio: window.devicePixelRatio,
    panel: boxOf(document.querySelector("." + NS)),
    body: boxOf(document.querySelector("." + NS + "-body")),
    cards: cards
  };
}

// ---------------------------------------------------------------- 5. CDP（全局 fetch + 全局 WebSocket，不装 ws）

async function httpJson(url, method) {
  const res = await fetch(url, { method: method || "GET" });
  const text = await res.text();
  if (!res.ok) throw new Error(url + " → HTTP " + res.status + " " + text.slice(0, 160));
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(url + " 返回不是 JSON：" + text.slice(0, 160));
  }
}

function makeCdp(ws) {
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  ws.addEventListener("message", (event) => {
    let msg = null;
    try {
      msg = JSON.parse(String(event.data));
    } catch (error) {
      return;
    }
    if (msg && msg.id != null && pending.has(msg.id)) {
      const slot = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) slot.reject(new Error((msg.method || "?") + " CDP 错误：" + JSON.stringify(msg.error).slice(0, 300)));
      else slot.resolve(msg.result);
      return;
    }
    if (msg && msg.method && listeners.has(msg.method)) {
      for (const fn of listeners.get(msg.method)) fn(msg.params);
    }
  });
  const send = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  const once = (eventMethod, timeoutMs) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(eventMethod);
        reject(new Error("等 " + eventMethod + " 超时 " + (timeoutMs || 8000) + "ms"));
      }, timeoutMs || 8000);
      const fn = (params) => {
        clearTimeout(timer);
        listeners.delete(eventMethod);
        resolve(params);
      };
      listeners.set(eventMethod, [fn]);
    });
  return { send, once };
}

function connectWs(url, label) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener("open", () => resolve(ws));
    ws.addEventListener("error", () => reject(new Error("连 " + label + " WebSocket 失败")));
  });
}

/** 起 Edge → 打开夹具 → 量宽档 → 收窄视口复量窄档 → 杀 Edge。返回 { wide, narrow, browser }。 */
async function runBrowser() {
  mkdirSync(tmpDir, { recursive: true });
  const port = 12000 + Math.floor(Math.random() * 1001); // 随机端口 12000–13000
  const args = [
    "--headless=new",
    "--no-first-run",
    "--disable-gpu",
    "--remote-allow-origins=*",
    "--remote-debugging-port=" + port,
    "--user-data-dir=" + edgeProfileDir,
    "--window-size=" + VIEW_WIDE.w + "," + VIEW_WIDE.h,
    "about:blank"
  ];
  // detached：Edge 自成进程组，收尾按进程组杀，不留孤儿子进程。
  const child = spawn(EDGE_BIN, args, { detached: true, stdio: "ignore" });
  const killAll = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      /* 进程组已不在 */
    }
    try {
      child.kill("SIGKILL");
    } catch (error) {
      /* 同上 */
    }
  };
  try {
    let version = null;
    for (let i = 0; i < 60 && !version; i++) {
      try {
        version = await httpJson("http://127.0.0.1:" + port + "/json/version");
      } catch (error) {
        await sleep(250);
      }
    }
    if (!version) throw new Error("Edge 调试端口 " + port + " 起不来（/json/version 拿不到）");
    const browser = [version["Browser"], version.browser, version["User-Agent"]].filter((v) => typeof v === "string" && v).join(" / ");

    const fileUrl = "file://" + fixturePath;
    let target = null;
    for (const method of ["PUT", "GET"]) {
      try {
        target = await httpJson("http://127.0.0.1:" + port + "/json/new?url=" + encodeURIComponent(fileUrl), method);
        break;
      } catch (error) {
        /* 新版只吃 PUT，另一种留着兜底 */
      }
    }
    if (!target || !target.webSocketDebuggerUrl) {
      const list = await httpJson("http://127.0.0.1:" + port + "/json/list");
      target = (Array.isArray(list) ? list : []).find((t) => t && t.type === "page" && t.webSocketDebuggerUrl);
    }
    if (!target || !target.webSocketDebuggerUrl) throw new Error("拿不到页面 target 的 webSocketDebuggerUrl");

    const ws = await connectWs(target.webSocketDebuggerUrl, "页面");
    const cdp = makeCdp(ws);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    const loadWait = cdp.once("Page.loadEventFired", 15000);
    await cdp.send("Page.navigate", { url: fileUrl });
    try {
      await loadWait;
    } catch (error) {
      /* 页面小，可能在挂监听前就 load 完了；下面用 readyState + 卡块数兜底 */
    }
    let ready = "";
    for (let i = 0; i < 30; i++) {
      const probe = await cdp.send("Runtime.evaluate", {
        expression: "document.readyState + '|' + document.querySelectorAll('.dsh-gpu-top-card').length",
        returnByValue: true
      });
      ready = String((probe && probe.result && probe.result.value) || "");
      if (ready.startsWith("complete") && Number(ready.split("|")[1]) > 0) break;
      await sleep(150);
    }
    if (!ready.startsWith("complete")) throw new Error("页面没就绪：" + ready);

    const measure = async () => {
      const result = await cdp.send("Runtime.evaluate", {
        expression: "(" + measureInPage.toString() + ")()",
        returnByValue: true,
        awaitPromise: false
      });
      if (result && result.exceptionDetails) throw new Error("页内度量抛错：" + JSON.stringify(result.exceptionDetails).slice(0, 400));
      if (!result || !result.result || result.result.value == null) throw new Error("页内度量没返回值：" + JSON.stringify(result).slice(0, 300));
      return result.result.value;
    };

    const wide = await measure();
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: VIEW_NARROW.w, height: VIEW_NARROW.h, deviceScaleFactor: 1, mobile: false });
    await sleep(300); // 等一帧让容器查询生效
    const narrow = await measure();
    await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    ws.close();
    return { wide, narrow, browser };
  } finally {
    killAll();
  }
}

// ---------------------------------------------------------------- 6. 度量结果的小工具

/** 按顶边 y 把卡分成「同一 flex 行」的组。 */
function rowsOf(cards) {
  const sorted = (cards || []).slice().sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  const groups = [];
  for (const card of sorted) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(card.box.y - last.y) <= 2) {
      last.cards.push(card);
    } else {
      groups.push({ y: card.box.y, cards: [card] });
    }
  }
  return groups;
}

const procsCards = (data) => (data.cards || []).filter((c) => c.procs);
const widestProcs = (data) => procsCards(data).slice().sort((a, b) => b.box.w - a.box.w)[0] || null;
const narrowestProcs = (data) => procsCards(data).slice().sort((a, b) => a.box.w - b.box.w)[0] || null;
const COL = { pid: 0, user: 1, mem: 2, name: 3, time: 4, kill: 5 };

function cellAt(card, which) {
  const i = COL[which];
  if (!card || !card.procs) return { th: null, td: null };
  return { th: card.procs.ths[i] || null, td: card.procs.firstRow ? card.procs.firstRow[i] || null : null };
}
const boxW = (cell) => (cell && cell.box ? cell.box.w : null);
const inkDelta = (cell) => (cell && cell.th && cell.td && cell.th.inkRight != null && cell.td.inkRight != null ? cell.th.inkRight - cell.td.inkRight : null);

// ---------------------------------------------------------------- 7. 主流程：渲染 → 落页面 → 实测 → 断言

async function main() {
  let markup = "";
  let measurements = null;
  let runError = "";

  if (!reactReady) {
    console.log("  没解析到真实 react / react-dom/server → 渲染与实测（L1…L7）标 SKIP");
  } else {
    item("renderToStaticMarkup(GpuPanel) 产出完整 HTML", () => {
      markup = reactDomServer.renderToStaticMarkup(reactImpl.createElement(internals.GpuPanel, panelProps));
      assert(typeof markup === "string" && markup.length > 0, "渲染结果为空");
      // 精确匹配类名串：别把 -cardhead / -cardname / -cardidx / -cardstate 数进来（照 selfcheck-client 拆写法）。
      // 现在每张卡都带修饰类：系统卡是 "-card -sys"，带表卡是 "-card -card-hasproc"，没有裸 "-card" 了。
      const bareCards = (String(markup).match(/class="dsh-gpu-top-card"/g) || []).length;
      const procCards = (String(markup).match(/class="dsh-gpu-top-card dsh-gpu-top-card-hasproc"/g) || []).length;
      const sysCards = (String(markup).match(/class="dsh-gpu-top-card dsh-gpu-top-sys"/g) || []).length;
      assertEqual(bareCards, 0, "裸 -card 卡数（本夹具每张卡都带修饰类）");
      assertEqual(sysCards, 2, "系统卡个数");
      assertEqual(procCards, 4, "带进程表修饰卡个数");
      assertEqual(bareCards + procCards + sysCards, 6, "卡块总数（2 系统卡 + 4 显卡卡）");
      assertEqual((String(markup).match(/class="dsh-gpu-top-procs"/g) || []).length, 4, "进程表块个数");
      assert(/-meterfill[^"]*-hot/.test(String(markup)), "没有 hot 态进度条（夹具里的卡没热起来，状态点也就不会红）");
      assertEqual((String(markup).match(/class="dsh-gpu-top-table"/g) || []).length, 4, "进程表个数");
      return true;
    });
    item("夹具页面写到 tmp/layout-fixture.html", () => {
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(fixturePath, htmlOf(markup), "utf8");
      if (process.env.LAYOUT_CSS_PATCH) {
        console.log("  注意：夹具追加了预览补丁 " + process.env.LAYOUT_CSS_PATCH + "（只为验证断言会转绿，不是代码修复）");
      }
      return true;
    });
    if (typeof WebSocket !== "function" || typeof fetch !== "function") {
      console.log("  运行时（Node " + process.version + "）没有全局 WebSocket / fetch → 实测（L1…L7）标 SKIP");
      runError = "没有全局 WebSocket / fetch";
    } else {
      if (!existsSyncSafe(EDGE_BIN)) {
        console.log("  找不到 " + EDGE_BIN + " → 实测（L1…L7）标 SKIP");
        runError = "没有 Edge 可执行文件 " + EDGE_BIN;
      } else {
        try {
          measurements = await runBrowser();
        } catch (error) {
          runError = error && error.message ? error.message : String(error);
        }
      }
    }
  }

  const wide = measurements ? measurements.wide : null;
  const narrow = measurements ? measurements.narrow : null;
  const needBrowser = () => (measurements ? true : SKIP);

  console.log("== 4. 断言 L1…L7（需无头 Edge 实测） ==");
  if (runError) console.log("  实测未跑：" + runError);
  if (measurements) {
    console.log("  浏览器：" + measurements.browser);
    console.log("  宽档 视口 " + wide.innerWidth + "×" + wide.innerHeight + "，面板宽 " + fmt(wide.panel?.w) + "，卡数 " + wide.cards.length);
    console.log("  窄档 视口 " + narrow.innerWidth + "×" + narrow.innerHeight + "，面板宽 " + fmt(narrow.panel?.w) + "，卡数 " + narrow.cards.length);
  }

  item("L1 同一行卡顶边对齐（行内 y 差 ≤1）", () => {
    if (needBrowser() === SKIP) return SKIP;
    for (const row of rowsOf(wide.cards)) {
      const ys = row.cards.map((c) => c.box.y);
      const spread = Math.max(...ys) - Math.min(...ys);
      assert(spread <= 1, "行 y=" + fmt(Math.min(...ys)) + " 内 " + row.cards.length + " 张卡顶边差 " + fmt(spread) + "px（" + row.cards.map((c) => fmt(c.box.y)).join(", ") + "）");
    }
    return true;
  });

  item("L2 系统卡不被纵向拉伸（高 ≤ 行内最高 −40，卡内尾部留白 ≤12）", () => {
    if (needBrowser() === SKIP) return SKIP;
    const seen = [];
    let checked = 0;
    for (const row of rowsOf(wide.cards)) {
      const rowMaxH = Math.max(...row.cards.map((c) => c.box.h));
      for (const sys of row.cards.filter((c) => c.sys)) {
        if (!sys.lastChild) continue;
        const tailGap = sys.box.bottom - sys.lastChild.bottom;
        const naturalH = sys.box.h - tailGap; // 不被拉伸时卡应有的高度
        seen.push("系统卡高 " + fmt(sys.box.h) + "（净高 " + fmt(naturalH) + "，尾部留白 " + fmt(tailGap) + "）vs 行内最高 " + fmt(rowMaxH));
        if (!row.cards.some((c) => c.procs)) continue; // 同行没有带表卡，不参与
        if (rowMaxH < naturalH + 40) continue; // 同行没有「明显更高」的卡，不参与
        checked++;
        assert(sys.box.h <= rowMaxH - 40, "系统卡被拉满行高：" + seen.join("；"));
        assert(tailGap <= 12, "卡内尾部留白 " + fmt(tailGap) + "px > 12（卡底 " + fmt(sys.box.bottom) + "，末子元素「" + sys.lastChildCls + "」底 " + fmt(sys.lastChild.bottom) + "）");
      }
    }
    assert(checked > 0, "没有「系统卡 + 明显更高的带表卡」同行场景，断言没咬住：" + (seen.join("；") || "没有系统卡"));
    return true;
  });

  item("L3 每张卡 scrollWidth ≤ clientWidth+1（卡内不横向溢出）", () => {
    if (needBrowser() === SKIP) return SKIP;
    const bad = wide.cards.filter((c) => c.scrollWidth > c.clientWidth + 1);
    assert(bad.length === 0, "溢出卡：" + bad.map((c) => c.cls + " scroll " + c.scrollWidth + " > client " + c.clientWidth).join("；"));
    return true;
  });

  item("L4 宽卡列紧凑（最宽≥440 带表卡：PID 格 ≤80、用户格 ≤110）", () => {
    if (needBrowser() === SKIP) return SKIP;
    const card = widestProcs(wide);
    assert(card != null, "没有任何带进程表的卡");
    // 门槛 440（2027-01-02 起）：卡片限宽 560 之后，最宽的带表卡只会 ≤560，旧门槛 ≥600 永远取不到样本、
    // 这条断言就成了空咬；440 既能保证拿到的还是真正的「宽卡」（短列会被撑开、表头会错位），
    // 又不会因为限宽本身而失败。
    assert(card.box.w >= 440, "最宽带表卡只有 " + fmt(card.box.w) + "px，宽卡档位不存在（.cards 弹性口径要查，断言没咬住）");
    const pid = cellAt(card, "pid");
    const user = cellAt(card, "user");
    assert(pid.td, "宽卡里取不到 PID 列首个格子");
    assert(user.td, "宽卡里取不到用户列首个格子");
    assert(boxW(pid.td) <= 80, "PID 列格宽 " + fmt(boxW(pid.td)) + "px > 80（短列被撑开）");
    assert(boxW(user.td) <= 110, "用户列格宽 " + fmt(boxW(user.td)) + "px > 110（短列被撑开）");
    return true;
  });

  item("L5 数值表头对齐（PID/显存/运行时长：th 文字右缘与同列首 td 文字右缘差 ≤2）", () => {
    if (needBrowser() === SKIP) return SKIP;
    const details = [];
    let checked = 0;
    for (const card of procsCards(wide)) {
      for (const which of ["pid", "mem", "time"]) {
        const cell = cellAt(card, which);
        if (!cell.th || !cell.td || cell.th.hidden || cell.td.hidden) continue;
        if (cell.th.inkRight == null || cell.td.inkRight == null) continue;
        checked++;
        const diff = Math.abs(cell.th.inkRight - cell.td.inkRight);
        details.push("卡宽 " + fmt(card.box.w) + "/" + which + " Δ" + fmt(diff));
        assert(diff <= 2, which + " 列文字错位 " + fmt(diff) + "px（表头「" + cell.th.text + "」右缘 " + fmt(cell.th.inkRight) + "，格子「" + cell.td.text + "」右缘 " + fmt(cell.td.inkRight) + "，列宽 " + fmt(boxW(cell.td)) + "）；已量：" + details.join("；"));
      }
    }
    assert(checked > 0, "没有可量的数值列（列全被藏了？）");
    return true;
  });

  item("L6 结束列贴右（宽卡 kill 列 td 右缘 ≥ procs 右缘 −4）", () => {
    if (needBrowser() === SKIP) return SKIP;
    const card = widestProcs(wide);
    assert(card != null, "没有带表卡");
    const kill = cellAt(card, "kill");
    assert(kill.td, "取不到 kill 列格子");
    const procsRight = card.procs.box.right;
    const tdRight = kill.td.box.right;
    assert(tdRight >= procsRight - 4, "结束列 td 右缘 " + fmt(tdRight) + "，procs 右缘 " + fmt(procsRight) + "，差 " + fmt(procsRight - tdRight) + "px");
    return true;
  });

  item("L7 窄档（700×900）：≤360 的带表卡藏 -col-time 列、「用户」列仍可见", () => {
    if (needBrowser() === SKIP) return SKIP;
    const list = procsCards(narrow);
    assert(list.length > 0, "窄档没有带表卡");
    const target = narrowestProcs(narrow);
    assert(target.box.w <= 360, "最窄带表卡 " + fmt(target.box.w) + "px，没落进 ≤360 的窄档（断言没咬住）");
    let checked = 0;
    for (const card of list.filter((c) => c.box.w <= 360)) {
      const time = cellAt(card, "time");
      for (const cell of [time.th, time.td]) {
        if (!cell) continue;
        checked++;
        assert(cell.hidden, "窄卡（卡宽 " + fmt(card.box.w) + "）里 -col-time 格子还可见：「" + cell.text + "」宽 " + fmt(boxW(cell)));
      }
      const user = cellAt(card, "user");
      for (const cell of [user.th, user.td]) {
        if (!cell) continue;
        assert(!cell.hidden, "窄卡（卡宽 " + fmt(card.box.w) + "）里「用户」列格子被藏了");
        assert(boxW(cell) > 0, "窄卡里「用户」列格子宽度为 0");
      }
    }
    assert(checked > 0, "窄档没量到 -col-time 格子");
    return true;
  });

  item("L9 无超宽卡（宽档：任何 -card 实测宽 ≤561，含 1px 容差）", () => {
    if (needBrowser() === SKIP) return SKIP;
    // 2027-01-02 用户定案：卡片上限宽 560px，带进程表的卡不许被撑成 ~850px 超宽卡（末行右侧允许留白）。
    // 这一条只按实测宽度判，不看 CSS 写法——真出现超宽卡才算红，所以 lib/client.js 没限宽时它必须红（改前反证）。
    const sorted = wide.cards.slice().sort((a, b) => b.box.w - a.box.w);
    const over = sorted.filter((c) => c.box.w > 561);
    assert(
      over.length === 0,
      "超过 560px 上限（+1 容差）的卡有 " + over.length + " 张：" +
        over.map((c) => (c.sys ? "系统卡" : c.hasProc ? "带表卡" : "精简卡") + " " + fmt(c.box.w)).join("；") +
        "（宽档全部卡宽 " + sorted.map((c) => fmt(c.box.w)).join(" / ") + "）"
    );
    return true;
  });

  console.log("== 5. 关键实测数字（宽档实测视口 " + (wide ? wide.innerWidth + "×" + wide.innerHeight : "未测") + "，Edge 启动参数 --window-size=" + VIEW_WIDE.w + "," + VIEW_WIDE.h + "） ==");
  if (!measurements) {
    console.log("  （实测未跑，无数字）");
  } else {
    console.log("  面板宽 " + fmt(wide.panel?.w) + "，-body 宽 " + fmt(wide.body?.w) + "；窄档面板宽 " + fmt(narrow.panel?.w));
    for (const row of rowsOf(wide.cards)) {
      const rowMaxH = Math.max(...row.cards.map((c) => c.box.h));
      console.log(
        "  行顶 y=" + fmt(Math.min(...row.cards.map((c) => c.box.y))) + " 共 " + row.cards.length + " 张，最高卡高 " + fmt(rowMaxH) + "：" +
          row.cards.map((c) => (c.sys ? "系统卡" : c.procs ? "带表卡" : "精简卡") + " " + fmt(c.box.w) + "×" + fmt(c.box.h)).join(" | ")
      );
      // 每行右侧留白：末行不再填满（限宽 560 后允许留白），这里把「本行最右卡缘」与「-body 内容右缘」都打出来。
      // -body 的 box 含左右各 8 内边距，所以内容右缘 = body 右缘 − 8（CSS：-body{padding:6px 8px 10px}）。
      if (wide.body) {
        const rowRight = Math.max(...row.cards.map((c) => c.box.right));
        const contentRight = wide.body.right - 8;
        console.log(
          "    本行左缘 " + fmt(Math.min(...row.cards.map((c) => c.box.x))) + "，最右卡缘 " + fmt(rowRight) +
          "，-body 内容右缘 " + fmt(contentRight) + "（=body 右缘 " + fmt(wide.body.right) + " − 8 内边距），本行右侧留白 " + fmt(contentRight - rowRight)
        );
      }
    }
    for (const sys of wide.cards.filter((c) => c.sys)) {
      console.log("  系统卡末子元素「" + sys.lastChildCls + "」：卡高 " + fmt(sys.box.h) + "，卡底 " + fmt(sys.box.bottom) + "，末子元素底 " + fmt(sys.lastChild?.bottom) + "，尾部留白 " + fmt(sys.lastChild ? sys.box.bottom - sys.lastChild.bottom : null));
    }
    for (const card of procsCards(wide)) {
      console.log(
        "  带表卡 " + fmt(card.box.w) + "×" + fmt(card.box.h) + " procs " + fmt(card.procs.box.w) + "（scrollW " + card.procs.scrollWidth + " / clientW " + card.procs.clientWidth + "）" +
          " 列格宽：PID " + fmt(boxW(cellAt(card, "pid").td)) + "，用户 " + fmt(boxW(cellAt(card, "user").td)) + "，显存 " + fmt(boxW(cellAt(card, "mem").td)) +
          "，进程名 " + fmt(boxW(cellAt(card, "name").td)) + "，时长 " + fmt(boxW(cellAt(card, "time").td)) + "，kill " + fmt(boxW(cellAt(card, "kill").td))
      );
      console.log(
        "    表头↔格子文字右缘差：PID " + fmt(inkDelta(cellAt(card, "pid"))) + "，显存 " + fmt(inkDelta(cellAt(card, "mem"))) + "，时长 " + fmt(inkDelta(cellAt(card, "time"))) +
          "；kill td 右缘 " + fmt(cellAt(card, "kill").td?.box?.right) + " vs procs 右缘 " + fmt(card.procs.box.right)
      );
    }
    console.log(
      "  窄档带表卡宽 " + procsCards(narrow).map((c) => fmt(c.box.w)).join(" / ") +
        "；-col-time 可见 " + procsCards(narrow).map((c) => (cellAt(c, "time").td ? String(!cellAt(c, "time").td.hidden) : "n/a")).join("/") +
        "；用户列可见 " + procsCards(narrow).map((c) => String(!cellAt(c, "user").td.hidden)).join("/")
    );
  }
}

// ---------------------------------------------------------------- 8. L8：注入 CSS 字面检查（不依赖浏览器）

console.log("== 3. 注入 CSS 字面检查（不依赖浏览器） ==");
item("L8 注入 CSS 里 -card 规则不含 overflow", () => {
  if (!injectedCss) return SKIP;
  const rules = injectedCss.match(/\.dsh-gpu-top-card\{[^}]*\}/g) || [];
  assert(rules.length >= 1, "找不到 .dsh-gpu-top-card{...} 规则");
  for (const rule of rules) {
    assert(!/overflow/.test(rule), "-card 规则里出现 overflow：" + rule);
  }
  return true;
});

// ---------------------------------------------------------------- 9. 收尾

await main();

console.log("----");
console.log("PASS " + passCount + "  FAIL " + failCount + "  SKIP " + skipCount);
process.exitCode = failCount > 0 ? 1 : 0;
