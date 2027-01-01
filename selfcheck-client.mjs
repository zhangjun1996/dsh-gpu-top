/**
 * dsh-gpu-top 客户端半自检（离线，不装依赖）。
 *
 * 跑法：node selfcheck-client.mjs
 * 步骤：语法 → 用假 window.__ModuleLoader__ 执行 bundle → 契约断言 → 假 ctx 注册断言
 *       → 渲染断言 → 纯函数断言。任何一项 FAIL 就以退出码 1 结束。
 *
 * React 只从真实安装里解析（首选 /home/zhangjun/.dsh/profiles/web/node_modules）。
 * 解析不到时：真正的 renderToStaticMarkup 项标 SKIP，绝不伪造成 PASS；
 * 另有一组 MINI 项用脚本自带的极简渲染器跑结构断言，输出里明确标注是 MINI，
 * 它验证的是组件树本身（组件是我方代码），不是 React 的行为。
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const clientPath = path.join(here, "lib", "client.js");
const REACT_SEARCH_PATHS = [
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

function includes(haystack, needle, message) {
  if (!String(haystack).includes(needle)) throw new Error((message || "输出缺少") + " " + JSON.stringify(needle));
}

function countOf(haystack, needle) {
  return String(haystack).split(needle).length - 1;
}

// ---------------------------------------------------------------- 1. 语法

console.log("== 1. 语法 ==");
item("node --check lib/client.js", () => {
  const run = spawnSync(process.execPath, ["--check", clientPath], { encoding: "utf8" });
  assert(run.status === 0, "node --check 失败：" + String(run.stderr || run.stdout).trim());
  return true;
});

// ---------------------------------------------------------------- 环境替身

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

// ---------------------------------------------------------------- 2. 加载 bundle

console.log("== 2. bundle 装载 ==");

const localRequire = createRequire(path.join(here, "selfcheck-client.mjs"));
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
  try {
    const resolved = localRequire.resolve("react-dom/server", { paths: [dir] });
    reactDomServer = localRequire(resolved);
    reactDomSource = resolved;
  } catch (error) {
    /* 没有 react-dom/server */
  }
}

/** 极简 createElement + hooks 替身：只在真实 react 缺失时注入，让注册断言可跑。 */
function makeMiniReact() {
  const noop = () => {};
  return {
    createElement(type, config, ...children) {
      const props = {};
      if (config) {
        for (const key of Object.keys(config)) {
          if (key !== "key" && key !== "ref") props[key] = config[key];
        }
      }
      const kids = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true);
      if (kids.length) props.children = props.children == null ? kids : [].concat(props.children, kids);
      return { $$mini: true, type, props, key: config && config.key != null ? config.key : null };
    },
    useState(init) {
      return [typeof init === "function" ? init() : init, noop];
    },
    useRef(init) {
      return { current: init === undefined ? null : init };
    },
    useMemo(fn) {
      return fn();
    },
    useCallback(fn) {
      return fn;
    },
    useEffect: noop,
    useLayoutEffect: noop
  };
}

const usingMiniReact = !reactImpl || !reactDomServer?.renderToStaticMarkup;
const injectedReact = usingMiniReact ? makeMiniReact() : reactImpl;
const renderElement = element => usingMiniReact ? miniRender(element) : reactDomServer.renderToStaticMarkup(element);
console.log(
  "  react: " +
    (usingMiniReact
      ? "未安装 → 注入 MINI 替身（只用于注册断言与 MINI 渲染项）"
      : "真实实现 " + reactSource)
);
console.log("  react-dom/server: " + (reactDomServer ? "真实实现 " + reactDomSource : "未安装（渲染项将标 SKIP）"));

let loaded = null;
const requiredNames = [];
item("执行 bundle 并拿到 factory", () => {
  const src = readFileSync(clientPath, "utf8");
  const windowShim = {
    __ModuleLoader__: {
      load(def) {
        loaded = def;
      }
    }
  };
  // 以参数注入 window / document / localStorage / fetch，保持与主 realm 同一世界。
  const run = new Function("window", "document", "localStorage", "fetch", src);
  run(windowShim, fakeDocument, fakeLocalStorage, () => Promise.reject(new Error("自检不发请求")));
  assert(loaded != null, "没有调用 window.__ModuleLoader__.load");
  assertEqual(loaded.id, "dsh-gpu-top", "load 的 id");
  assertEqual(typeof loaded.factory, "function", "factory 类型");
  return true;
});

let exportsObj = null;
item("factory(require) 产出 exports", () => {
  assert(loaded != null, "bundle 未装载");
  exportsObj = loaded.factory((name) => {
    requiredNames.push(name);
    if (name === "react") return injectedReact;
    throw new Error("不该 require 别的模块：" + name);
  });
  assert(exportsObj && typeof exportsObj === "object", "exports 不是对象");
  return true;
});

item("只 require(\"react\")", () => {
  const bad = requiredNames.filter((n) => n !== "react");
  assert(bad.length === 0, "多 require 了 " + bad.join(", "));
  return true;
});

// ---------------------------------------------------------------- 3. 导出契约

console.log("== 3. 导出契约 ==");
item("exports.name === \"dsh-gpu-top\"", () => {
  assert(exportsObj != null, "exports 缺失");
  assertEqual(exportsObj.name, "dsh-gpu-top");
  return true;
});
item("exports.inject 含 slots / sidebarRightTabs / sidebarRight / locale", () => {
  const inject = exportsObj && exportsObj.inject;
  assert(Array.isArray(inject), "inject 不是数组");
  for (const want of ["slots", "sidebarRightTabs", "sidebarRight", "locale"]) includes(JSON.stringify(inject), '"' + want + '"', "inject 缺 " + want);
  // 反向：better-sidebar 走可选 ctx.inject，不许混进硬依赖清单（没装它的宿主会起不来）
  assert(inject.indexOf("betterSidebar") < 0, "exports.inject 里出现了可选依赖 betterSidebar");
  return true;
});
item("每会话自动打开接线：用 mounted + openTabIn，slot inject 接收 sessionId", () => {
  const src = readFileSync(clientPath, "utf8");
  assert(src.includes("ctx.sidebarRight.mounted.subscribe"), "缺 sidebarRight.mounted 订阅");
  assert(src.includes('ctx.sidebarRight.openTabIn(sessionId, "gpu-top")'), "缺按 sessionId 打开页签");
  assert(src.includes("inject: (sessionId) => ({ ctx, sessionId"), "slot inject 没把 sessionId 传入组件");
  assert(src.includes('NS + ":auto-open"'), "缺自动打开开关存储键");
  return true;
});
item("exports.apply 是函数", () => {
  assertEqual(typeof exportsObj.apply, "function");
  return true;
});
item("exports.__internals 齐备（仅供自检）", () => {
  const internals = exportsObj.__internals;
  assert(internals && typeof internals === "object", "缺 __internals");
  for (const key of ["GpuPanel", "GpuTabBody", "GpuBottomTab", "shouldPoll", "routeUrl", "tone", "fmtGb", "fmtW", "fmtPct", "mergePrefs", "zh", "en"]) {
    assert(internals[key] != null, "缺 __internals." + key);
  }
  return true;
});

// ---------------------------------------------------------------- 4. 假 ctx 注册

console.log("== 4. 页签注册（假 ctx） ==");

/**
 * 假宿主 ctx。
 * @param activeLocale - 假 locale 快照里的活动语言。
 * @param options - { providers }：provider 名 → 值。ctx.inject 按宿主规则办：
 *   依赖全部有 provider 才激活回调；缺任何一个就永不回调。
 *   「有 key 但值是 undefined」= provider 在场但取出来是空（验 get 回空的场景）。
 */
function makeFakeCtx(activeLocale, options) {
  const providers = (options && options.providers) || null;
  const effects = [];
  const listeners = {};
  const types = [];
  const slotRegs = [];
  const injectCalls = [];
  const runEffect = (fn, label) => {
    const disposer = fn();
    effects.push({ label, disposer });
    return () => {
      if (typeof disposer === "function") disposer();
    };
  };
  const ctx = {
    effect: runEffect,
    inject(deps, cb) {
      injectCalls.push(Array.isArray(deps) ? deps.slice() : deps);
      const allPresent = Array.isArray(deps) && providers != null && deps.every((d) => Object.prototype.hasOwnProperty.call(providers, d));
      if (!allPresent) return () => {};
      cb({
        get: (name) => providers[name],
        effect: runEffect
      });
      return () => {};
    },
    slots: {
      inject(name, cb) {
        const reg = cb();
        slotRegs.push({ name, reg });
        return () => {};
      },
      register(definition, component) {
        return { definition, component };
      }
    },
    sidebarRightTabs: {
      register(def) {
        types.push(def);
        return () => {};
      }
    },
    ...(providers && providers.sidebarRight ? { sidebarRight: providers.sidebarRight } : {}),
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
  return { ctx, effects, listeners, types, slotRegs, injectCalls };
}

const fake = makeFakeCtx("zh-CN");
let applyReturn;
item("apply(假 ctx) 返回 undefined（否则 cordis 判 Invalid effect）", () => {
  assert(exportsObj && typeof exportsObj.apply === "function", "apply 缺失");
  applyReturn = exportsObj.apply(fake.ctx);
  assertEqual(applyReturn, undefined, "apply 返回值");
  return true;
});
let injectedCss = "";
item("注册了页签样式 <style data-plugin>", () => {
  assert(fakeDocument.styles.length >= 1, "没有注入 style");
  const tag = fakeDocument.styles[0];
  assertEqual(tag.attrs["data-plugin"], "dsh-gpu-top", "data-plugin");
  includes(tag.textContent, ".dsh-gpu-top", "样式内容");
  includes(tag.textContent, "--dsw-alias", "样式没用主题变量");
  injectedCss = tag.textContent;
  return true;
});
item("页签定义：id / kind / priority / keepMounted", () => {
  assert(fake.types.length === 1, "register 调用次数 " + fake.types.length);
  const def = fake.types[0];
  assertEqual(def.id, "dsh-gpu-top", "id");
  assertEqual(def.kind, "gpu-top", "kind");
  assertEqual(def.priority, "extension", "priority");
  assertEqual(def.keepMounted, true, "keepMounted");
  assertEqual(typeof def.title, "function", "title 应为 thunk");
  assertEqual(def.title(), "GPU 监控", "中文 locale 下的 title");
  return true;
});
item("每个对话第一次自动打开：同一 session 只开一次，切到新 session 再开，关闭总开关后不再开", () => {
  const oldOpen = fakeLocalStorage.getItem("dsh-gpu-top:auto-open");
  const oldDone = fakeLocalStorage.getItem("dsh-gpu-top:opened-sessions");
  let localCtx = null;
  try {
    fakeLocalStorage.setItem("dsh-gpu-top:auto-open", "true");
    fakeLocalStorage.removeItem("dsh-gpu-top:opened-sessions");
    let current = "session-a";
    let listener = null;
    const opened = [];
    const sidebarRight = {
      mounted: {
        getSnapshot: () => current,
        subscribe(fn) { listener = fn; return () => { listener = null; }; }
      },
      openTabIn(sessionId, kind) { opened.push([sessionId, kind]); }
    };
    localCtx = makeFakeCtx("zh-CN", { providers: { sidebarRight } });
    exportsObj.apply(localCtx.ctx);
    listener?.();
    listener?.();
    current = "session-b";
    listener?.();
    assertEqual(JSON.stringify(opened), JSON.stringify([["session-a", "gpu-top"], ["session-b", "gpu-top"]]), "重复打开或 session 没隔离");
    fakeLocalStorage.setItem("dsh-gpu-top:auto-open", "false");
    current = "session-c";
    listener?.();
    assertEqual(opened.length, 2, "关闭开关后仍自动打开");
    return true;
  } finally {
    for (const effect of localCtx?.effects ?? []) {
      try { if (typeof effect.disposer === "function") effect.disposer(); } catch (error) { /* 自检清理不影响结果 */ }
    }
    if (oldOpen == null) fakeLocalStorage.removeItem("dsh-gpu-top:auto-open"); else fakeLocalStorage.setItem("dsh-gpu-top:auto-open", oldOpen);
    if (oldDone == null) fakeLocalStorage.removeItem("dsh-gpu-top:opened-sessions"); else fakeLocalStorage.setItem("dsh-gpu-top:opened-sessions", oldDone);
  }
});
item("guide[0]：order 40 / title 非空 / icon 是函数", () => {
  const def = fake.types[0];
  assert(Array.isArray(def.guide) && def.guide.length === 1, "guide 结构");
  const entry = def.guide[0];
  assertEqual(entry.order, 40, "guide order");
  assertEqual(typeof entry.title, "function", "guide title 应为 thunk");
  const text = entry.title();
  assert(typeof text === "string" && text.length > 0, "guide title 返回空");
  assert(typeof entry.description === "function" && entry.description().length > 0, "guide description");
  assertEqual(typeof entry.icon, "function", "icon");
  return true;
});
item("slot 注册：name 与 key 都对，key === 页签 id", () => {
  assert(fake.slotRegs.length === 1, "slots.inject 调用次数 " + fake.slotRegs.length);
  assertEqual(fake.slotRegs[0].name, "sidebar.right.pane.tab", "slot 名");
  const reg = fake.slotRegs[0].reg;
  assert(reg && reg.definition, "register 没有回传定义");
  assertEqual(reg.definition.name, "sidebar.right.pane.tab", "definition.name");
  assertEqual(reg.definition.key, "dsh-gpu-top", "definition.key");
  assertEqual(typeof reg.component, "function", "页签组件");
  assertEqual(typeof reg.definition.inject, "function", "definition.inject");
  return true;
});
item("没有注册 sidebar.right.pane.tab.title", () => {
  const bad = fake.slotRegs.filter((r) => r.name === "sidebar.right.pane.tab.title");
  assertEqual(bad.length, 0, "不该注册 title 座位");
  return true;
});
item("没装 better-sidebar：ctx.inject 不激活，也不注册底栏页签，官方注册不受影响", () => {
  assert(fake.injectCalls.some((d) => Array.isArray(d) && d.indexOf("betterSidebar") >= 0), "没有通过 ctx.inject 声明 betterSidebar 可选依赖");
  assertEqual(fake.effects.some((e) => String(e.label).includes(": bottom tab")), false, "没装 better-sidebar 却注册了底栏页签");
  assertEqual(fake.types.length, 1, "官方页签类型注册数变了");
  assertEqual(fake.slotRegs.length, 1, "官方页签体注册数变了");
  return true;
});
item("订阅 locale/change，且析构后不再回调", () => {
  const subs = fake.listeners["locale/change"] || [];
  assert(subs.length >= 1, "没有订阅 locale/change");
  // 语言切换后注册定义里的 title 应变成英文（thunk 每次重读，不需要重注册）
  const def = fake.types[0];
  fake.ctx.locale.getSnapshot = () => ({ active: "en-US", locales: [], revision: 2 });
  for (const fn of subs) fn({ active: "en-US" });
  assertEqual(def.title(), "GPU Monitor", "切到英文后的 title");
  for (const e of fake.effects) {
    if (typeof e.disposer === "function") e.disposer();
  }
  assertEqual((fake.listeners["locale/change"] || []).length, 0, "effect 析构没断订阅");
  return true;
});
item("effect 析构移除 style 标签", () => {
  assert(fakeDocument.styles.length === 0, "style 未被移除，剩余 " + fakeDocument.styles.length);
  return true;
});
item("effect 标签齐全（type / body / locale / stylesheet）", () => {
  const labels = fake.effects.map((e) => e.label).join(",");
  for (const want of [": type", ": body", ": locale", ": stylesheet"]) includes(labels, want, "缺 effect 标签 " + want);
  return true;
});

// ---- better-sidebar 底栏注册（正反） --------------------------------------

item("装了 better-sidebar：registerTab 恰好调用一次，描述符字段齐全", () => {
  const registered = [];
  const service = {
    registerTab(def) {
      registered.push(def);
      return () => {};
    }
  };
  const fakeBs = makeFakeCtx("zh-CN", { providers: { betterSidebar: service } });
  try {
    assertEqual(exportsObj.apply(fakeBs.ctx), undefined, "apply 返回值");
    assertEqual(registered.length, 1, "registerTab 调用次数");
    const d = registered[0];
    assertEqual(d.id, "dsh-gpu-top", "底栏页签 id");
    assertEqual(d.bottomOnly, true, "bottomOnly 必须为 true（不许往官方右列镜像）");
    assertEqual(d.single, true, "single");
    assert(typeof d.order === "number" && Number.isFinite(d.order), "order 应为有限数字，实际 " + JSON.stringify(d.order));
    assertEqual(typeof d.title, "function", "title 应为 thunk");
    assertEqual(d.title(), "GPU 监控", "中文 locale 下的底栏 title");
    assertEqual(typeof d.icon, "function", "icon 应为函数");
    const iconEl = d.icon(16);
    assert(iconEl != null && typeof iconEl === "object", "icon(16) 没返回元素");
    assertEqual(typeof d.component, "function", "component 应为函数");
    assertEqual(d.component, exportsObj.__internals.GpuBottomTab, "component 不是 __internals.GpuBottomTab");
    assertEqual(fakeBs.types.length, 1, "官方页签类型注册缺失");
    assertEqual(fakeBs.slotRegs.length, 1, "官方页签体注册缺失");
    assert(fakeBs.effects.some((e) => String(e.label).includes(": bottom tab")), "缺底栏页签的 effect 登记");
    return true;
  } finally {
    for (const e of fakeBs.effects) if (typeof e.disposer === "function") e.disposer();
  }
});
item("反例：better-sidebar 服务取出来是空 → 不抛错、不注册底栏，官方页签照常", () => {
  const fakeNone = makeFakeCtx("zh-CN", { providers: { betterSidebar: undefined } });
  try {
    assertEqual(exportsObj.apply(fakeNone.ctx), undefined, "apply 应正常返回");
    assertEqual(fakeNone.injectCalls.length, 1, "ctx.inject 调用次数");
    assertEqual(fakeNone.effects.some((e) => String(e.label).includes(": bottom tab")), false, "服务为空却注册了底栏 effect");
    assertEqual(fakeNone.types.length, 1, "官方页签类型注册缺失");
    assertEqual(fakeNone.slotRegs.length, 1, "官方页签体注册缺失");
    return true;
  } finally {
    for (const e of fakeNone.effects) if (typeof e.disposer === "function") e.disposer();
  }
});
item("反例：registerTab 抛错（重复 id / 版本不支持）→ 插件不崩、一次性提醒、官方页签仍在", () => {
  let calls = 0;
  const fakeThrow = makeFakeCtx("zh-CN", {
    providers: {
      betterSidebar: {
        registerTab() {
          calls++;
          throw new Error("duplicate tab id: dsh-gpu-top");
        }
      }
    }
  });
  const realWarn = console.warn;
  const warns = [];
  console.warn = (...args) => {
    warns.push(args.map(String).join(" "));
  };
  try {
    assertEqual(exportsObj.apply(fakeThrow.ctx), undefined, "registerTab 抛错后 apply 仍应正常返回");
    assertEqual(calls, 1, "registerTab 调用次数");
    assertEqual(warns.filter((w) => w.includes("dsh-gpu-top")).length, 1, "一次性提醒条数应为 1，实际 " + JSON.stringify(warns));
    assertEqual(fakeThrow.types.length, 1, "官方页签类型注册缺失");
    assertEqual(fakeThrow.slotRegs.length, 1, "官方页签体注册缺失");
    return true;
  } finally {
    console.warn = realWarn;
    for (const e of fakeThrow.effects) if (typeof e.disposer === "function") e.disposer();
  }
});
item("反例：老宿主没有 ctx.inject → 底栏注册整段跳过，官方页签照常，不抛错", () => {
  const fakeOld = makeFakeCtx("zh-CN");
  delete fakeOld.ctx.inject;
  try {
    assertEqual(exportsObj.apply(fakeOld.ctx), undefined, "apply 应正常返回");
    assertEqual(fakeOld.effects.some((e) => String(e.label).includes(": bottom tab")), false, "老宿主上却尝试了底栏注册");
    assertEqual(fakeOld.types.length, 1, "官方页签类型注册缺失");
    assertEqual(fakeOld.slotRegs.length, 1, "官方页签体注册缺失");
    return true;
  } finally {
    for (const e of fakeOld.effects) if (typeof e.disposer === "function") e.disposer();
  }
});

// ---------------------------------------------------------------- 5. 渲染断言

console.log("== 5. 渲染 ==");

const internals = exportsObj.__internals;
const zhT = internals.zh;
const enT = internals.en;
const makeT = (lang) => (key, params) => {
  const dict = lang === "en" ? enT : zhT;
  let text = dict[key] != null ? dict[key] : enT[key] != null ? enT[key] : key;
  if (params) text = String(text).replace(/\{(\w+)\}/g, (m, name) => (params[name] == null ? m : String(params[name])));
  return text;
};

const LONG_NAME = "distributed-training-worker-supercalifragilistic";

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
      utilPct: 8,
      memUtilPct: 3,
      memUsedMiB: 16835,
      memFreeMiB: 7247,
      memTotalMiB: 24564,
      tempC: 58,
      memTempC: null,
      powerW: 158.97,
      powerLimitW: 450,
      fanPct: 50,
      clockSm: 2745,
      clockMaxSm: 3105,
      pstate: "P2",
      processes: [
        {
          pid: 4158389,
          user: "zhangjun",
          name: "python",
          cmdline: "/home/zhangjun/.venv/bin/python experiments/train.py --run a",
          rssMiB: 3904,
          uptimeS: 3192,
          memMiB: 16801
        }
      ]
    },
    {
      index: 1,
      name: "NVIDIA GeForce RTX 4090",
      uuid: "GPU-0001",
      utilPct: 97,
      memUtilPct: 88,
      memUsedMiB: 22000,
      memFreeMiB: 2564,
      memTotalMiB: 24564,
      tempC: 88,
      memTempC: 91,
      powerW: 421.5,
      powerLimitW: 450,
      fanPct: null,
      clockSm: 1200,
      clockMaxSm: 3105,
      pstate: "P0",
      processes: [
        { pid: 111, user: "root", name: LONG_NAME, cmdline: "/opt/bin/" + LONG_NAME + " --config x", rssMiB: 1000, uptimeS: 60, memMiB: 9000 },
        { pid: 222, user: null, name: "torchrun", cmdline: null, rssMiB: 500, uptimeS: 7325, memMiB: 13000 }
      ]
    },
    {
      index: 2,
      name: "NVIDIA GeForce RTX 4090",
      uuid: "GPU-0002",
      utilPct: 0,
      memUtilPct: 0,
      memUsedMiB: 0,
      memFreeMiB: 24564,
      memTotalMiB: 24564,
      tempC: 31,
      memTempC: null,
      powerW: 12.4,
      powerLimitW: 450,
      fanPct: 0,
      clockSm: 210,
      clockMaxSm: 3105,
      pstate: "P8",
      processes: []
    },
    {
      index: 3,
      name: "NVIDIA GeForce RTX 4090",
      uuid: "GPU-0003",
      utilPct: null,
      memUtilPct: null,
      memUsedMiB: null,
      memFreeMiB: null,
      memTotalMiB: 24564,
      tempC: null,
      memTempC: null,
      powerW: null,
      powerLimitW: null,
      fanPct: null,
      clockSm: null,
      clockMaxSm: null,
      pstate: null,
      processes: []
    }
  ],
  config: { pollMs: 1000, showProcesses: true, allowKill: true, maxProcesses: 30 }
};

const failedSnapshot = { ok: false, backend: "nvidia-smi", reason: "nvidia-smi: command not found", ts: 1700000001000 };

/** 自带极简渲染器：只跑组件树（组件是我方代码），不用 React。 */
function miniRender(node) {
  if (node == null || node === false || node === true) return "";
  if (Array.isArray(node)) return node.map(miniRender).join("");
  if (typeof node === "string" || typeof node === "number") return escapeHtml(String(node));
  if (!node.$$mini) return "";
  const props = node.props || {};
  if (typeof node.type === "function") return miniRender(node.type(props));
  const attrs = [];
  for (const key of Object.keys(props)) {
    const value = props[key];
    if (key === "children" || value == null || value === false || typeof value === "function") continue;
    if (key === "className") {
      attrs.push('class="' + escapeHtml(String(value)) + '"');
      continue;
    }
    if (key === "style") {
      attrs.push('style="' + escapeHtml(Object.keys(value).map((k) => k + ":" + value[k]).join(";")) + '"');
      continue;
    }
    if (typeof value === "boolean") {
      if (value) attrs.push(key);
      continue;
    }
    attrs.push(key + '="' + escapeHtml(String(value)) + '"');
  }
  const open = "<" + node.type + (attrs.length ? " " + attrs.join(" ") : "");
  const voids = ["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"];
  if (voids.indexOf(node.type) >= 0) return open + ">";
  return open + ">" + miniRender(props.children) + "</" + node.type + ">";
}
function escapeHtml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const panelProps = {
  snapshot,
  prefs: { pollMs: 1000, paused: false, sort: "index", showProcesses: true },
  history: { "#0": { util: [1, 2, 3], mem: [50, 51], temp: [50, 55], power: [100, 120] } },
  t: makeT("zh"),
  onKillRequest: () => {},
  killState: {}
};

/** 从静态标记里抠出所有 button（属性顺序不敏感），返回 { attrs, text } 列表。 */
function buttonsOf(markup) {
  const out = [];
  const re = /<button\b([^>]*)>([\s\S]*?)<\/button>/g;
  let match;
  while ((match = re.exec(String(markup)))) {
    out.push({ attrs: match[1], text: match[2].replace(/<[^>]*>/g, "") });
  }
  return out;
}

/** 结束按钮（class 含 -btn-kill）的个数。 */
function killButtons(markup) {
  return buttonsOf(markup).filter((b) => b.attrs.includes("-btn-kill"));
}

/** 一组渲染断言：real=真实 React 的 renderToStaticMarkup，mini=自带渲染器。 */
function renderAssertions(render, label) {
  const t = makeT("zh");
  const markup = render(internals.GpuPanel, panelProps);
  assert(typeof markup === "string" && markup.length > 0, label + "：渲染结果为空");
  // 0.8.1 改动＋理由：带进程表的卡挂 -card-hasproc 修饰类，裸 -card" 精确匹配不再等于全部卡数。
  // 这里用内联字面量（不用 cardsOf：本项在 SYS_NS 常量初始化之前执行，会踩 TDZ）。
  assertEqual(
    countOf(markup, 'class="dsh-gpu-top-card"') + countOf(markup, 'class="dsh-gpu-top-card dsh-gpu-top-card-hasproc"'),
    4,
    label + "：卡块数量（裸卡＋带进程表修饰卡合计）"
  );
  assertEqual(countOf(markup, 'class="dsh-gpu-top-cardname"'), 4, label + "：卡名个数");
  includes(markup, "RTX 4090", label + "：卡名");
  for (const pid of [4158389, 111, 222]) includes(markup, ">" + pid + "<", label + "：进程 PID " + pid);
  includes(markup, internals.fmtGb(16801), label + "：进程显存 GB");
  includes(markup, internals.fmtGb(9000), label + "：进程显存 GB");
  includes(markup, "16.44 / 23.99 GB", label + "：卡的 used/total 显存（GB）");
  includes(markup, "—", label + "：null 兜底破折号");
  includes(markup, "风扇 —", label + "：fanPct:null 显示为 —");
  // 正反两面都要验：allowKill:true 时 3 个进程应有 3 个结束按钮，文案取字典
  const kills = killButtons(markup);
  assertEqual(kills.length, 3, label + "：allowKill:true 时结束按钮个数");
  assert(kills.every((b) => b.text === t("kill")), label + "：结束按钮文案不是 " + JSON.stringify(t("kill")));
  assert(buttonsOf(markup).length >= 3, label + "：渲染树里没有任何 button");
  // 表头与列名
  for (const col of [t("colPid"), t("colUser"), t("colMem"), t("colName"), t("colUptime"), t("colKill")]) {
    includes(markup, col, label + "：表头 " + col);
  }
  // 进程按显存降序：13000 MiB 的行应排在 9000 MiB 之前
  assert(markup.indexOf(">222<") < markup.indexOf(">111<"), label + "：进程未按显存降序");
  // 进程名：优先宿主 name；超长截断，完整 cmdline 放进 title
  includes(markup, ">python<", label + "：进程名");
  includes(markup, ">torchrun<", label + "：cmdline 为 null 时仍显示 name");
  includes(markup, "experiments/train.py", label + "：title 里没有完整 cmdline");
  includes(markup, LONG_NAME.slice(0, 31) + "…", label + "：超长进程名未截断");
  // 反查（结构）：基础夹具没有 system 键 → 栅格里不许出现系统卡（系统卡组合类名必须 0 处）
  assertEqual(countOf(markup, 'class="dsh-gpu-top-card dsh-gpu-top-sys"'), 0, label + "：没有 system 键却渲染了系统卡");

  const failure = render(internals.GpuPanel, { ...panelProps, snapshot: failedSnapshot });
  includes(failure, failedSnapshot.reason, label + "：ok:false 未显示 reason");
  includes(failure, t("failed", { reason: "" }).split("{")[0], label + "：ok:false 缺失败提示");
  // 0.8.1：失败态反查两种卡类名都不许出现（裸卡与带进程表修饰卡）
  assert(
    countOf(failure, 'class="dsh-gpu-top-card"') + countOf(failure, 'class="dsh-gpu-top-card dsh-gpu-top-card-hasproc"') === 0,
    label + "：失败态仍渲染了卡块"
  );

  const loading = render(internals.GpuPanel, { ...panelProps, snapshot: null });
  includes(loading, t("loading"), label + "：空态文案");

  // maxProcesses 折叠 + allowKill:false 不渲染结束按钮
  const trimmed = {
    ...snapshot,
    gpus: [snapshot.gpus[1]],
    config: { pollMs: 1000, showProcesses: true, allowKill: false, maxProcesses: 1 }
  };
  const cut = render(internals.GpuPanel, { ...panelProps, snapshot: trimmed });
  includes(cut, t("more", { n: 1 }), label + "：超出 maxProcesses 未折叠");
  // 反面对照：allowKill:false 必须一个结束按钮都没有（class 含 -btn-kill）
  assertEqual(killButtons(cut).length, 0, label + "：allowKill:false 仍渲染了结束按钮");
  return markup;
}

let realMarkup = null;
item("renderToStaticMarkup(GpuPanel) 全量断言（真实 React）", () => {
  if (!reactImpl || !reactDomServer || typeof reactDomServer.renderToStaticMarkup !== "function") return SKIP;
  realMarkup = renderAssertions((Component, props) => reactDomServer.renderToStaticMarkup(reactImpl.createElement(Component, props)), "REAL");
  return true;
});
item("MINI 渲染 GpuPanel 结构断言（自带渲染器，非 React）", () => {
  if (!usingMiniReact) return SKIP;
  renderAssertions((Component, props) => miniRender(injectedReact.createElement(Component, props)), "MINI");
  return true;
});
item("渲染 GpuTabBody 控制条", () => {
  const info = {
    tab: { id: "t1", kind: "gpu-top", visible: false, signal: new AbortController().signal, actions: {}, navigation: { address: "", params: undefined, revision: 0 } },
    panel: { id: "p1", isFloating: false },
    sidebar: { expanded: true, fullscreen: false }
  };
  const markup = renderElement(
    injectedReact.createElement(internals.GpuTabBody, {
      useTabInfo: () => info,
      ctx: { locale: { getSnapshot: () => ({ active: "zh-CN" }) }, on: () => () => {} }
    })
  );
  const t = makeT("zh");
  includes(markup, t("title"), "MINI 控制条：标题");
  includes(markup, t("pause"), "MINI 控制条：暂停按钮");
  includes(markup, t("driver"), "MINI 控制条：驱动信息");
  assertEqual(countOf(markup, "<select"), 3, "MINI 控制条：排序、刷新间隔和主机三个下拉");
  assert(markup.includes("value=\"500\"") && markup.includes("value=\"10000\""), "MINI 控制条：刷新间隔选项");
  return true;
});
item("样式只用 --dsw-*/--ds-* 变量且都带静态兜底色", () => {
  const src = readFileSync(clientPath, "utf8");
  const varRe = /var\((--[a-z0-9-]+)(,|\))/g;
  let match;
  let total = 0;
  let missingFallback = 0;
  const seen = new Set();
  while ((match = varRe.exec(src))) {
    total++;
    assert(/^--(dsw|ds)-/.test(match[1]), "用了非主题变量 " + match[1]);
    seen.add(match[1]);
    if (match[2] !== ",") missingFallback++;
  }
  assert(total >= 20, "主题变量用得太多/太少：" + total);
  assertEqual(missingFallback, 0, "有 var() 缺兜底色");
  for (const token of ["--dsw-alias-label-primary", "--dsw-alias-bg-overlay", "--dsw-alias-border-l2", "--dsw-alias-brand-primary", "--ds-font-family-code"]) {
    assert(seen.has(token), "没用主题变量 " + token);
  }
  return true;
});
// 系统区假数据（字段名照冻结契约）：16794/64306 MiB → 16.4 / 62.8 GB；可用 41.2 GB。契约里已不含 swap 字段。
const systemOk = {
  cpuPct: 12.3,
  cpuCores: 16,
  load1: 1.2,
  load5: 0.9,
  load15: 0.8,
  memTotalMiB: 64306,
  memUsedMiB: 16794,
  memAvailMiB: 42188
};
const systemAllNull = {
  cpuPct: null,
  cpuCores: 0,
  load1: null,
  load5: null,
  load15: null,
  memTotalMiB: null,
  memUsedMiB: null,
  memAvailMiB: null
};
const sysSnapshot = { ...snapshot, system: systemOk };
const sysNullSnapshot = { ...snapshot, system: systemAllNull };
// 新增字段：已开机 / 开机时刻 / 用户 / 平台 / 架构 / 主机名
const systemMeta = { ...systemOk, uptimeS: 276000, bootAtMs: null, user: "zhangjun", platform: "linux", arch: "x86_64", hostname: "workstation" };
const sysMetaSnapshot = { ...snapshot, system: systemMeta };
// 只有老字段（没有上面这些新字段）——兼容老宿主快照
const systemLegacy = { ...systemOk };
const sysLegacySnapshot = { ...snapshot, system: systemLegacy };
// 更老的宿主：还带着已从契约里删掉的 swap 字段 → 界面不许再画「交换」
const systemOldSwap = { ...systemOk, swapTotalMiB: 8192, swapUsedMiB: 2150 };
const sysOldSwapSnapshot = { ...snapshot, system: systemOldSwap };
// Windows 形状：没有 loadavg，但有 CPU / 内存 / 开机时长 / 用户
const systemWin = {
  cpuPct: 37.5,
  cpuCores: 8,
  load1: null,
  load5: null,
  load15: null,
  memTotalMiB: 16384,
  memUsedMiB: 9216,
  memAvailMiB: 7168,
  uptimeS: 276000,
  bootAtMs: null,
  user: "zhangjun",
  platform: "win32",
  arch: "x64",
  hostname: "DESKTOP-01"
};
const sysWinSnapshot = { ...snapshot, system: systemWin };
const SYS_NS = "dsh-gpu-top";
// 0.8.0 平铺布局：系统卡与显卡卡同进 -cards 栅格，系统卡类名是 "dsh-gpu-top-card dsh-gpu-top-sys"；
// 旧裸横条（class 恰为 "dsh-gpu-top-sys"）不许再出现——精确类名保持 0 处。
const SYS_CARD_CLS = 'class="' + SYS_NS + '-card ' + SYS_NS + '-sys"';

/** 取 CPU 卡小字行（-sysmeta）里的文本；没有这一行返回 null。 */
function sysMetaOf(markup) {
  const m = String(markup).match(new RegExp('class="' + SYS_NS + '-sysmeta">([^<]*)<'));
  return m ? m[1] : null;
}

/** 取系统卡的 title（platform / arch 应该只出现在这里；两张系统卡都挂）。 */
function sysTitleOf(markup) {
  const m = String(markup).match(new RegExp('class="' + SYS_NS + '-card ' + SYS_NS + '-sys" title="([^"]*)"'));
  return m ? m[1] : null;
}

/**
 * 已开机时长 + 登录用户 + 平台/架构 的断言（正反成对）。
 */
function sysMetaAssertions(render, label) {
  const zh = makeT("zh");
  const en = makeT("en");

  // 正面：中文下「已开机 3 天 4 小时 · 运行账号 zhangjun」都要出现
  //（0.6.0 语义：这份夹具没有 users 字段 → 用户段回退成「运行账号 …」，不再是旧的「用户 …」）
  const zhMarkup = render(internals.GpuPanel, { ...panelProps, snapshot: sysMetaSnapshot, lang: "zh-CN" });
  const zhMeta = sysMetaOf(zhMarkup);
  assert(zhMeta != null, label + "：带 uptimeS/user 的快照没有渲染 -sysmeta 行");
  includes(zhMeta, zh("up", { t: "3 天 4 小时" }), label + "：缺「已开机 3 天 4 小时」");
  includes(zhMeta, zh("user", { name: "zhangjun" }), label + "：缺「运行账号 zhangjun」回退段");
  // 用户名只当文本渲染：整行小字内容是「核数 · 负载 · 已开机 … · 运行账号 …」，没被拼进 class / 属性
  //（0.8.0 改动＋理由：核数与负载从数值格内挪进小字行，期望串多出前两段——仍是逐字整行比对，没有弱化）
  assertEqual(zhMeta, zh("cores", { n: 16 }) + " · " + zh("load") + " 1.20 / 0.90 / 0.80 · " + zh("up", { t: "3 天 4 小时" }) + " · " + zh("user", { name: "zhangjun" }), label + "：CPU 卡小字内容或顺序不对");
  //（0.8.0 改动＋理由：内存卡也有自己的「可用 …」小字）-sysmeta 两张系统卡各一行，共 2（旧断言数 1）
  assertEqual(countOf(zhMarkup, 'class="' + SYS_NS + '-sysmeta"'), 2, label + "：-sysmeta 行数量不对（两张系统卡各一行）");
  // 用户名只当文本渲染：不许进 className / style / data-*。
  // title 是白名单：进程表「用户」列的悬停提示（lib/client.js 老行为），值与单元格里同一个，React 会转义，不是注入。
  assertEqual(countOf(String(sysSlice(zhMarkup)), "zhangjun"), 1, label + "：系统区里用户名出现次数不对（进程表用户列也有同名用户，所以只数系统区那一段）");
  assert(!/class="[^"]*zhangjun/.test(zhMarkup), label + "：用户名被拼进了 class");
  assert(!/style="[^"]*zhangjun/.test(zhMarkup), label + "：用户名被拼进了 style");
  assert(!/data-[a-z-]*="[^"]*zhangjun/.test(zhMarkup), label + "：用户名被拼进了 data-* 属性");
  assert(!/title="[^"]*zhangjun/.test(String(sysSlice(zhMarkup))), label + "：系统区自己的 title 里混进了用户名");

  // 英文：短式 up 3d 4h / run as zhangjun（users 缺失时的运行账号回退）
  const enMarkup = render(internals.GpuPanel, { ...panelProps, snapshot: sysMetaSnapshot, lang: "en-US", t: en });
  const enMeta = sysMetaOf(enMarkup);
  assert(enMeta != null, label + "：英文快照没有 -sysmeta 行");
  // 先查单位本地化：这条挂了就是「英文界面下开机时长还是中文单位」那个 bug
  assert(!/天|小时|分/.test(enMeta), label + "：英文界面下开机时长还是中文单位（" + enMeta + "）");
  includes(enMeta, "up 3d 4h", label + "：英文缺 up 3d 4h");
  includes(enMeta, "run as zhangjun", label + "：英文缺 run as zhangjun 回退段");
  // 成对：中文不许出现英文短式
  assert(/(\d+d \d+h)/.test(enMeta), label + "：英文短式（3d 4h）没生效");
  assert(!/(\d+d \d+h)/.test(zhMeta), label + "：中文界面混进了英文短式");

  // platform / arch 只进 title，不进版面
  const title = sysTitleOf(zhMarkup);
  assert(title != null, label + "：系统区没有 title 属性");
  includes(title, "linux x86_64", label + "：title 里没有 platform / arch");
  assert(!zhMeta.includes("linux") && !zhMeta.includes("x86_64"), label + "：platform / arch 占版面了");

  // 反面对照：user 缺失 / 空串 / 非字符串 → 用户段不出现，且不抛错；已开机段留着
  for (const badUser of [null, "", "   ", 12345, {}, undefined]) {
    const m = sysMetaOf(render(internals.GpuPanel, { ...panelProps, snapshot: { ...sysMetaSnapshot, system: { ...systemMeta, user: badUser } }, lang: "zh-CN" }));
    assert(m != null, label + "：user=" + JSON.stringify(badUser) + " 时整行小字都不见了");
    assert(!m.includes("用户") && !m.includes("zhangjun"), label + "：user=" + JSON.stringify(badUser) + " 仍显示用户段");
    includes(m, zh("up", { t: "3 天 4 小时" }), label + "：user 缺失时把已开机段也带走了");
  }
  //（0.8.0 改动＋理由：核数 / 负载也进小字 → 没有 uptimeS/user 的老快照小字不再整行消失，
  // 但也不许冒出已开机 / 用户段——旧断言「两个都没有 → 整行不画」改成按段内容核查，没有删断言）
  const noMeta = sysMetaOf(render(internals.GpuPanel, { ...panelProps, snapshot: sysLegacySnapshot, lang: "zh-CN" }));
  assert(noMeta != null, label + "：老 system（核数 / 负载可读）的小字整行不见了");
  includes(noMeta, zh("cores", { n: 16 }), label + "：老 system 小字缺核数段");
  includes(noMeta, zh("load"), label + "：老 system 小字缺负载段");
  assert(!noMeta.includes(zh("up").split(" ")[0]) && !noMeta.includes(zh("user").split(" ")[0]), label + "：老 system 没有 uptimeS/user 却冒出已开机 / 用户段");
  // 只有 user、没有 uptimeS → 小字里有核数 / 负载＋用户段，没有已开机段
  const onlyUser = sysMetaOf(render(internals.GpuPanel, { ...panelProps, snapshot: { ...sysMetaSnapshot, system: { ...systemMeta, uptimeS: null } }, lang: "zh-CN" }));
  assertEqual(onlyUser, zh("cores", { n: 16 }) + " · " + zh("load") + " 1.20 / 0.90 / 0.80 · " + zh("user", { name: "zhangjun" }), label + "：只有 user 时小字内容不对");
  assert(!onlyUser.includes(zh("up").split(" ")[0]), label + "：uptimeS:null 仍冒出已开机段");

  // Windows 形状：load* 为 null → 不出现「负载」，也不许把 null 当 0（契约里已无 swap 字段）
  const winMarkup = render(internals.GpuPanel, { ...panelProps, snapshot: sysWinSnapshot, lang: "zh-CN" });
  const winPart = sysSlice(winMarkup);
  assert(winPart != null, label + "：win32 形状的快照没画系统区");
  includes(winPart, ">37.5%<", label + "：win32 下 CPU 值没显示");
  includes(winPart, "9 / 16 GB", label + "：win32 下内存 used/total 不对");
  includes(winPart, "可用 7 GB", label + "：win32 下可用内存不对");
  includes(winPart, "8 核", label + "：win32 下核数不对");
  assert(!winPart.includes(zh("load")), label + "：win32（load 为 null）仍显示负载");
  assert(!winPart.includes("交换") && !/swap/i.test(winPart), label + "：win32 下出现了交换（契约里已删）");
  for (const zero of [/\b0\.00\b/, /负载 0/, />0</, />0\.0%</, /width:0%/]) {
    assert(!zero.test(winPart), label + "：win32 下把 null 当 0 显示了（匹配 " + zero + "）");
  }
  includes(String(sysTitleOf(winMarkup)), "win32 x64 DESKTOP-01", label + "：win32 的 title 缺 platform / arch / hostname");
  includes(sysMetaOf(winMarkup), "已开机 3 天 4 小时", label + "：win32 下没有已开机时长");
  // 成对正面：Linux 形状（load 有值）时「负载」必须在
  const linuxPart = sysSlice(render(internals.GpuPanel, { ...panelProps, snapshot: sysMetaSnapshot, lang: "zh-CN" }));
  includes(linuxPart, zh("load"), label + "：Linux 形状却不显示负载");
  includes(linuxPart, "负载 1.20 / 0.90 / 0.80", label + "：Linux 形状负载数值不对");

  // 旧字段回潮防线：快照里还带已删除的 swapTotalMiB / swapUsedMiB → 不许再出现「交换」，也不抛错
  const oldSwap = sysSlice(render(internals.GpuPanel, { ...panelProps, snapshot: sysOldSwapSnapshot, lang: "zh-CN" }));
  assert(oldSwap != null, label + "：带旧 swap 字段的快照没画系统区");
  assert(!oldSwap.includes("交换") && !/swap/i.test(oldSwap), label + "：已从契约删掉的 swap 字段又被画出来了");
  includes(oldSwap, "可用 41.2 GB", label + "：带旧 swap 字段时可用内存段丢了");

  // bootAtMs 反推护栏：坏值 / 未来时刻 / 超上限 → 整段不显示；正常时刻 → 正常显示
  const badBoot = sysMetaOf(render(internals.GpuPanel, { ...panelProps, snapshot: { ...sysMetaSnapshot, system: { ...systemMeta, uptimeS: null, bootAtMs: 1 } }, lang: "zh-CN" }));
  assert(badBoot != null, label + "：bootAtMs 是坏值时整行小字都不见了");
  assert(!badBoot.includes(zh("up").split(" ")[0]), label + "：bootAtMs=1（epoch 1ms）仍显示已开机（会算出荒谬天数）");
  includes(badBoot, zh("user", { name: "zhangjun" }), label + "：bootAtMs 坏值把用户段也带走了");
  // 多给一分钟余量，避免 Date.now() 抖动导致天数掉到边界
  const goodBoot = sysMetaOf(render(internals.GpuPanel, { ...panelProps, snapshot: { ...sysMetaSnapshot, system: { ...systemMeta, uptimeS: null, bootAtMs: Date.now() - (3 * 86400 + 60) * 1000 } }, lang: "zh-CN" }));
  includes(goodBoot, zh("up", { t: "3 天" }), label + "：bootAtMs 正常时刻应反推出已开机 3 天");
  const futureBoot = sysMetaOf(render(internals.GpuPanel, { ...panelProps, snapshot: { ...sysMetaSnapshot, system: { ...systemMeta, uptimeS: null, bootAtMs: Date.now() + 864000000 } }, lang: "zh-CN" }));
  assert(futureBoot != null && !futureBoot.includes(zh("up").split(" ")[0]), label + "：bootAtMs 在未来仍显示已开机");
  const hugeUptime = sysMetaOf(render(internals.GpuPanel, { ...panelProps, snapshot: { ...sysMetaSnapshot, system: { ...systemMeta, uptimeS: internals.MAX_UPTIME_S + 1, bootAtMs: null } }, lang: "zh-CN" }));
  assert(hugeUptime != null && !hugeUptime.includes(zh("up").split(" ")[0]), label + "：uptimeS 超上限仍显示已开机");

  // 老快照：有 system 但没有 uptimeS / user 这些新字段 → 不抛错、系统区照常、两段都不出现
  const legacyPart = sysSlice(render(internals.GpuPanel, { ...panelProps, snapshot: sysLegacySnapshot, lang: "zh-CN" }));
  assert(legacyPart != null, label + "：老 system 没画系统区");
  includes(legacyPart, ">CPU<", label + "：老 system 缺 CPU 行");
  includes(legacyPart, "16.4 / 62.8 GB", label + "：老 system 缺内存值");
  assert(!legacyPart.includes(zh("up").split(" ")[0]), label + "：老 system 出现了已开机段");
  assert(!legacyPart.includes(zh("user").split(" ")[0]), label + "：老 system 出现了用户段");
  assertEqual(sysTitleOf(render(internals.GpuPanel, { ...panelProps, snapshot: sysLegacySnapshot, lang: "zh-CN" })), zh("sysTitle"), label + "：没有 platform/arch/hostname 时 title 不该带括号");

  // 0.8.0（要求 4）：「已开机 · 在线 N 人」搬进 CPU 卡小字，且悬停明细必须仍能弹出——
  // -users span 必须还在 -sysmeta 层里（卡身与小字都不设 overflow 裁切，CSS 侧另有静态反查），
  // title 里必须带着来源 IP（10.85.35.13）与闲置（大约闲置）段。
  const usersMini = [{ user: "huangmingde", tty: "pts/3", from: "10.85.35.13", loginAtMs: null, idleS: 90000 }];
  const mUsers = render(internals.GpuPanel, { ...panelProps, snapshot: { ...snapshot, system: { ...systemMeta, users: usersMini, usersAtMs: null, usersTruncated: false } }, lang: "zh-CN" });
  const cardsU = cardsOf(mUsers);
  assert(cardsU.length === 6 && cardsU[0].sys && cardsU[1].sys, label + "：带在线名单时栅格前两张不是系统卡（名单没地方放）");
  includes(cardsU[0].text, zh("online", { n: 1, names: "huangmingde" }), label + "：CPU 卡小字缺「在线 1 人：huangmingde」");
  includes(cardsU[0].text, zh("up", { t: "3 天 4 小时" }), label + "：CPU 卡小字缺「已开机 3 天 4 小时」段");
  // 用 new RegExp(字符串) 写：正则里的引号是奇数对，字面量写法会被本文件的注释/字符串剥离器误吞（自检自检项会假报「没调用」）
  assert(new RegExp("class=\"dsh-gpu-top-sysmeta\">[^<]*<span class=\"dsh-gpu-top-users\" title=\"[^\"]*来自 10\\.85\\.35\\.13[^\"]*闲置 约").test(cardsU[0].text),
    label + "：在线名单的悬停明细不在 CPU 卡小字层里，或缺来源 IP / 闲置段");
  return true;
}

/** 取标记里系统卡那一段（第一张系统卡到下一张显卡卡为止），用于「这一段里有没有 X」的断言。
 *  0.8.0 改动＋理由：旧锚点是栅格外的 -sys 横条，横条已删；语义不变（还是取系统那一段），锚改成系统卡类名。 */
function sysSlice(markup) {
  const m = String(markup);
  const start = m.indexOf(SYS_CARD_CLS);
  if (start < 0) return null;
  const second = m.indexOf(SYS_CARD_CLS, start + SYS_CARD_CLS.length);
  if (second < 0) return null; // 两张系统卡必须都在
  // 0.8.1 改动＋理由：GPU 卡类名可能带 -card-hasproc 尾巴，旧锚 -card" 精确匹配会跳过头两张显卡卡、
  // 把系统区切片拉得过长。锚改成「下一张任意卡的类名开头」（-cardhead/-cards/-cardname 这些嵌套类名不算）。
  const re = new RegExp('class="' + SYS_NS + '-card[" ]', "g");
  re.lastIndex = second + SYS_CARD_CLS.length;
  const nx = re.exec(m);
  return nx ? m.slice(start, nx.index) : m.slice(start);
}

/** 栅格直接子卡的清单（结构断言用，按出现顺序）：{ sys, at, text }。
 *  只匹配精确的卡类名：-cardname / -cardhead / -cards 这类嵌套类名不会被误计。 */
function cardsOf(markup) {
  const m = String(markup);
  // 0.8.1：带进程表的卡挂 -card-hasproc 修饰类，正则把这个尾巴也认下来（系统卡不带）。
  const re = new RegExp('class="' + SYS_NS + '-card( ' + SYS_NS + '-sys)?( ' + SYS_NS + '-card-hasproc)?"', "g");
  const cards = [];
  let match;
  while ((match = re.exec(m))) cards.push({ sys: match[1] != null, hasProc: match[2] != null, at: match.index });
  for (let i = 0; i < cards.length; i++) {
    cards[i].text = m.slice(cards[i].at, i + 1 < cards.length ? cards[i + 1].at : m.length);
  }
  return cards;
}

/**
 * 系统区断言：CPU 总条 + 内存条，正反两侧都验（有 system 必须出现、没有必须不出现）。
 */
function systemAssertions(render, label) {
  const t = makeT("zh");
  const withSys = render(internals.GpuPanel, { ...panelProps, snapshot: sysSnapshot });
  const part = sysSlice(withSys);
  assert(part != null, label + "：带 system 的快照没有渲染系统卡（缺 -card -sys 卡）");
  includes(part, ">CPU<", label + "：缺 CPU 行标签");
  includes(part, ">" + t("sysMem") + "<", label + "：缺内存行标签");
  includes(part, ">12.3%<", label + "：CPU 值不是一位小数百分比");
  includes(part, "16.4 / 62.8 GB", label + "：内存 used/total 串不对");
  includes(part, "16 核 · 负载 1.20 / 0.90 / 0.80", label + "：CPU 小字（核数 + 负载）不对");
  includes(part, "可用 41.2 GB", label + "：内存小字（可用）不对");
  assert(!part.includes("交换") && !/swap/i.test(part), label + "：契约里已删的交换字段又出现了");
  // 系统卡两行：2 条曲线 + 2 条进度条轨道（meterfill 一条轨道上有两个同名前缀，数轨道本身）
  assertEqual(countOf(part, SYS_NS + "-spark"), 2, label + "：系统卡曲线个数");
  assertEqual(countOf(part, 'class="' + SYS_NS + '-meter"'), 2, label + "：系统卡进度条个数");
  // 0.8.0 结构断言（要求 3，替换旧「系统区在卡片区之前」的横条语义，理由：系统区不再是栅格外的兄弟横条，
  // CPU / 内存两张卡是 -cards 栅格的头两张子级）：栅格直接子卡必须 CPU 卡 → 内存卡 → 4 张显卡卡。
  const cardsSeq = cardsOf(withSys);
  assertEqual(cardsSeq.map((c) => (c.sys ? "sys" : "gpu")).join(","), "sys,sys,gpu,gpu,gpu,gpu", label + "：栅格子卡序列不对（应为 CPU 卡、内存卡、GPU0…）");
  const gridAt = String(withSys).indexOf('class="' + SYS_NS + '-cards"');
  assert(gridAt >= 0 && cardsSeq[0].at > gridAt && cardsSeq[1].at > gridAt, label + "：系统卡不在 -cards 栅格内（又被搬回栅格外当横条？）");
  includes(cardsSeq[0].text, ">CPU<", label + "：栅格第一张卡不是 CPU 卡");
  includes(cardsSeq[1].text, ">" + t("sysMem") + "<", label + "：栅格第二张卡不是内存卡");
  // 反查：不许再有裸 -sys 横条容器（class 恰为 "dsh-gpu-top-sys" 必须 0 处）
  assertEqual(countOf(withSys, 'class="' + SYS_NS + '-sys"'), 0, label + "：还在渲染栅格外的裸 -sys 横条");
  // 显卡卡片区仍然在（系统卡不是替代品）
  // 0.8.1：带进程表的显卡卡挂 -card-hasproc，裸 -card" 计数会漏——改成 cardsOf 结构计数（不含系统卡）。
  assertEqual(cardsOf(withSys).filter((c) => !c.sys).length, 4, label + "：加了系统卡后显卡卡块数变了");

  // 反面对照：完全没有 system 键的老快照必须照常渲染、且不出现系统卡
  const legacy = render(internals.GpuPanel, { ...panelProps, snapshot });
  assert(sysSlice(legacy) == null, label + "：没有 system 键却渲染了系统卡");
  assertEqual(cardsOf(legacy).map((c) => (c.sys ? "sys" : "gpu")).join(","), "gpu,gpu,gpu,gpu", label + "：没有 system 键却出现了系统卡");
  // 0.8.1：同上加卡计数口径（带进程表的卡挂 -card-hasproc）——老快照的兼容语义不变。
  assertEqual(cardsOf(legacy).length, 4, label + "：老快照卡块数不对（向后兼容破了）");

  // GPU 读取失败时也成对验：带 system → 错误文案 + 系统区都在；不带 → 只有错误文案
  const failedWithSys = render(internals.GpuPanel, { ...panelProps, snapshot: { ...failedSnapshot, system: systemOk } });
  includes(failedWithSys, failedSnapshot.reason, label + "：ok:false 带 system 时错误文案丢了");
  assert(sysSlice(failedWithSys) != null, label + "：ok:false 带 system 时没画系统区");
  includes(sysSlice(failedWithSys), "16.4 / 62.8 GB", label + "：ok:false 时系统区数值没画出来");
  // 0.8.1：反查两种卡类名合计（带进程表的卡挂 -card-hasproc 也不能漏网）
  assertEqual(
    cardsOf(failedWithSys).filter((c) => !c.sys).length,
    0,
    label + "：ok:false 仍画了 GPU 卡块"
  );
  const failedBare = render(internals.GpuPanel, { ...panelProps, snapshot: failedSnapshot });
  includes(failedBare, failedSnapshot.reason, label + "：ok:false 无 system 时错误文案丢了");
  assert(sysSlice(failedBare) == null, label + "：ok:false 无 system 却画了系统区");

  // 单个 load 缺失只省那一段，不整体丢掉
  const oneLoad = sysSlice(render(internals.GpuPanel, { ...panelProps, snapshot: { ...sysSnapshot, system: { ...systemOk, load5: null } } }));
  includes(oneLoad, "负载 1.20 / 0.80", label + "：缺 load5 时应只省那一段");

  // 全 null：不抛错、值是 —、条是 na 态（宽 0、类名 na、不.hot/.warm 上色）；坏快照下两张系统卡照旧都在（要求 6）
  const nullMarkup = render(internals.GpuPanel, { ...panelProps, snapshot: sysNullSnapshot });
  assertEqual(countOf(nullMarkup, SYS_CARD_CLS), 2, label + "：system 各字段全 null 的坏快照下两张系统卡没渲染齐");
  const nullPart = sysSlice(nullMarkup);
  assert(nullPart != null, label + "：system 全 null 时系统卡消失了");
  includes(nullPart, ">—<", label + "：CPU 全 null 未显示 —");
  includes(nullPart, "— / — GB", label + "：内存全 null 未显示 —");
  assertEqual(countOf(nullPart, SYS_NS + "-meterfill-na"), 2, label + "：全 null 时条类名不是 na");
  assertEqual(countOf(nullPart, 'style="width:0%"'), 2, label + "：全 null 时进度条宽度不是 0%");
  for (const bad of [SYS_NS + "-meterfill-hot", SYS_NS + "-meterfill-warm", SYS_NS + "-meterfill-ok", SYS_NS + "-val-hot", SYS_NS + "-val-warm"]) {
    assert(!nullPart.includes(bad), label + "：全 null 时系统区出现了 " + bad);
  }
  for (const bad of [t("load"), t("avail"), "核", "交换"]) {
    assert(!nullPart.includes(bad), label + "：全 null 时仍显示小字段 " + bad);
  }

  // 上色阈值（渲染层面成对验）
  const hot = sysSlice(render(internals.GpuPanel, { ...panelProps, snapshot: { ...sysSnapshot, system: { ...systemOk, cpuPct: 90 } } }));
  includes(hot, SYS_NS + "-meterfill-hot", label + "：CPU 90% 没按 hot 上色");
  includes(hot, SYS_NS + "-val-hot", label + "：CPU 90% 数值没按 hot 上色");
  const okSide = sysSlice(render(internals.GpuPanel, { ...panelProps, snapshot: { ...sysSnapshot, system: { ...systemOk, cpuPct: 10 } } }));
  includes(okSide, SYS_NS + "-meterfill-ok", label + "：CPU 10% 没按 ok 上色");
  assert(!okSide.includes(SYS_NS + "-meterfill-hot"), label + "：CPU 10% 却用了 hot");
  const warm = sysSlice(render(internals.GpuPanel, { ...panelProps, snapshot: { ...sysSnapshot, system: { ...systemOk, cpuPct: 70 } } }));
  includes(warm, SYS_NS + "-meterfill-warm", label + "：CPU 70% 没按 warm 上色");
  // 内存同理：90% 用 hot，10% 用 ok
  const memHot = sysSlice(render(internals.GpuPanel, { ...panelProps, snapshot: { ...sysSnapshot, system: { ...systemOk, memUsedMiB: Math.round(64306 * 0.9) } } }));
  assertEqual(countOf(memHot, SYS_NS + "-meterfill-hot"), 1, label + "：内存 90% 没按 hot 上色");
  const memOk = sysSlice(render(internals.GpuPanel, { ...panelProps, snapshot: { ...sysSnapshot, system: { ...systemOk, memUsedMiB: Math.round(64306 * 0.1) } } }));
  assert(!memOk.includes(SYS_NS + "-meterfill-hot"), label + "：内存 10% 却用了 hot");
  return true;
}

/**
 * 二次确认条断言：confirming 那一行原地变成「确定结束 …？ [结束] [强制] [取消]」，
 * 其余行仍是普通结束按钮；失败结果文案留在自己那一行里。
 */
function confirmAssertions(render, label) {
  const t = makeT("zh");
  const markup = render(internals.ProcessTable, {
    processes: snapshot.gpus[1].processes,
    limit: 30,
    t,
    killState: { 222: { phase: "failed", reason: "Operation not permitted" } },
    allowKill: true,
    confirmPid: 111,
    onRequest: () => {},
    onAsk: () => {},
    onCancel: () => {}
  });
  const btns = buttonsOf(markup);
  const texts = btns.map((b) => b.text);
  // 确认行 3 个按钮 + 未确认行 1 个按钮
  assertEqual(btns.length, 4, label + "：确认态按钮总数（期望 3 + 1）");
  for (const want of [t("kill"), t("killForce"), t("cancel")]) {
    assert(texts.indexOf(want) >= 0, label + "：确认条缺按钮 " + JSON.stringify(want));
  }
  includes(markup, "111", label + "：确认条没带 pid");
  // 强制/结束两个按钮都带 -btn-kill；取消不带
  assertEqual(killButtons(markup).length, 3, label + "：确认态里 -btn-kill 个数（期望 2 + 1）");
  // 已发出的结果文案留在自己那一行
  includes(markup, "Operation not permitted", label + "：kill 失败原因没显示");
  includes(markup, t("killFailed", { reason: "" }).split("{")[0], label + "：kill 失败前缀缺失");
  return true;
}

item("确认条断言（真实 React）", () => {
  if (!reactImpl || !reactDomServer || typeof reactDomServer.renderToStaticMarkup !== "function") return SKIP;
  return confirmAssertions((Component, props) => reactDomServer.renderToStaticMarkup(reactImpl.createElement(Component, props)), "REAL");
});
item("确认条断言（MINI 自带渲染器）", () => {
  return usingMiniReact
    ? confirmAssertions((Component, props) => miniRender(injectedReact.createElement(Component, props)), "MINI")
    : SKIP;
});

// -------------------------------------------------- props 位误用静态扫描

/**
 * 扫 h(标签, props位, ...children)：props 位必须是对象字面量或 null。
 * 传了元素会让 createElement 把子节点当 props 展开，按钮这类内容直接消失。
 */
function scanPropsSlot(src) {
  const hits = [];
  let i = 0;
  while ((i = src.indexOf("h(", i)) >= 0) {
    if (i > 0 && /[A-Za-z0-9_$.]/.test(src[i - 1])) {
      i += 2;
      continue;
    }
    let j = i + 2;
    let depth = 1;
    let brace = 0;
    const args = [""];
    while (j < src.length && depth > 0) {
      const c = src[j];
      if (c === "(") {
        depth++;
        if (depth > 1) args[args.length - 1] += c;
      } else if (c === ")") {
        depth--;
        if (depth > 0) args[args.length - 1] += c;
      } else if (c === "," && depth === 1 && brace === 0) {
        args.push("");
      } else {
        if (c === "{" || c === "[") brace++;
        else if (c === "}" || c === "]") brace--;
        args[args.length - 1] += c;
      }
      j++;
    }
    const slot = (args[1] || "").trim();
    if (!(slot.startsWith("{") || slot === "null")) {
      hits.push({
        line: src.slice(0, i).split("\n").length,
        tag: (args[0] || "").trim().slice(0, 30),
        slot: slot.replace(/\s+/g, " ").slice(0, 60)
      });
    }
    i = j;
  }
  return hits;
}

item("props 位扫描：先自测扫描器能抓到这类 bug", () => {
  const bad = 'function R(){ return h("td", cond ? h("button", { className: "x" }, "y") : null, h("span", null, "z")); }';
  const hits = scanPropsSlot(bad);
  assert(hits.length === 1, "扫描器自测失败：抓到 " + hits.length + " 处，应为 1 处");
  const good = 'function R(){ return h("td", null, cond ? h("button", { className: "x" }, "y") : null, h("span", null, "z")); }';
  assertEqual(scanPropsSlot(good).length, 0, "扫描器把正确写法误报了");
  return true;
});
item("props 位扫描：lib/client.js 全部调用合规", () => {
  const hits = scanPropsSlot(readFileSync(clientPath, "utf8"));
  assert(
    hits.length === 0,
    "可疑 " + hits.length + " 处：" + hits.map((hit) => "L" + hit.line + "(" + hit.tag + " -> props位=" + hit.slot + ")").join("; ")
  );
  return true;
});

item("系统区：CPU 总条 + 内存条（正反都验，真实 React）", () => {
  if (!reactImpl || !reactDomServer || typeof reactDomServer.renderToStaticMarkup !== "function") return SKIP;
  return systemAssertions((Component, props) => reactDomServer.renderToStaticMarkup(reactImpl.createElement(Component, props)), "REAL");
});
item("系统区：CPU 总条 + 内存条（正反都验，MINI 自带渲染器）", () => {
  return usingMiniReact
    ? systemAssertions((Component, props) => miniRender(injectedReact.createElement(Component, props)), "MINI")
    : SKIP;
});

item("系统区：已开机 + 用户 + 平台架构（正反都验，真实 React）", () => {
  if (!reactImpl || !reactDomServer || typeof reactDomServer.renderToStaticMarkup !== "function") return SKIP;
  return sysMetaAssertions((Component, props) => reactDomServer.renderToStaticMarkup(reactImpl.createElement(Component, props)), "REAL");
});
item("系统区：已开机 + 用户 + 平台架构（正反都验，MINI 自带渲染器）", () => {
  return usingMiniReact
    ? sysMetaAssertions((Component, props) => miniRender(injectedReact.createElement(Component, props)), "MINI")
    : SKIP;
});

// ------------------------------------------------ 登录名单（users / usersAtMs / usersTruncated）

// 登录时刻用本地时区构造，断言里按同一口径复算期望串（zh：12-22 21:56；en：Dec 22 21:56）。
const LOGIN_A = new Date(2026, 11, 21, 19, 29, 0).getTime();
const LOGIN_B = new Date(2026, 11, 22, 21, 56, 0).getTime();
const LOGIN_AT = new Date(2026, 11, 22, 22, 31, 5).getTime();
const pad2 = (x) => String(x).padStart(2, "0");
const expectLoginZh = (ts) => {
  const d = new Date(ts);
  return pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
};
const expectLoginEn = (ts) => {
  const d = new Date(ts);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" }) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
};
// 3 个账号 6 个会话；huangmingde 第一条 loginAtMs 为 null（不许冒出 1970），wangdongzhihan 一条闲置约 1 天。
const users3x6 = [
  { user: "zhangjun", tty: "pts/9", from: "10.85.35.13", loginAtMs: LOGIN_B, idleS: 1560 },
  { user: "wangdongzhihan", tty: "pts/6", from: "127.0.0.1", loginAtMs: LOGIN_A, idleS: 95000 },
  { user: "huangmingde", tty: "pts/13", from: ":pts/1:S.0", loginAtMs: null, idleS: 90000 },
  { user: "zhangjun", tty: "pts/11", from: "10.85.35.13", loginAtMs: LOGIN_B, idleS: 60 },
  { user: "wangdongzhihan", tty: "pts/7", from: "10.85.35.13", loginAtMs: LOGIN_A, idleS: 7200 },
  { user: "huangmingde", tty: "pts/14", from: "10.85.35.9", loginAtMs: LOGIN_A, idleS: null }
];
const systemUsers3 = { ...systemMeta, users: users3x6, usersAtMs: LOGIN_AT, usersTruncated: false };

/** 取 -users span 的行内文本 / 悬停 title；没有这个 span 返回 null。 */
function usersInlineOf(markup) {
  const m = String(markup).match(new RegExp('class="' + SYS_NS + '-users" title="[^"]*">([^<]*)<'));
  return m ? m[1] : null;
}
function usersTitleOf(markup) {
  const m = String(markup).match(new RegExp('class="' + SYS_NS + '-users" title="([^"]*)"'));
  return m ? m[1] : null;
}

/**
 * 「在线登录用户」断言（正反成对）：行内汇总＋悬停明细（3 账号 6 会话）、>4 账号收「等 N 人」、
 * 空数组「当前无人登录」、users 缺失/null 回退「运行账号」、四类字段缺失不出现空段、
 * usersTruncated 截断行、英文整段无中文残留、脏数据不抛错不含 undefined、usersAtMs 明细尾行。
 */
function sysUsersAssertions(render, label) {
  const zh = makeT("zh");
  const en = makeT("en");
  const snap = (system, lang) => {
    const t = String(lang).indexOf("zh") === 0 ? zh : en;
    return render(internals.GpuPanel, { ...panelProps, snapshot: { ...snapshot, system }, lang, t });
  };

  // 1) 正面：3 账号 6 会话 → 行内「在线 3 人」＋去重保序的三个名字；悬停 6 行明细＋「共 6 个会话」。
  const m1 = snap(systemUsers3, "zh-CN");
  const inline1 = usersInlineOf(m1);
  assert(inline1 != null, label + "：登录名单没有 -users span（行内汇总没渲染）");
  assertEqual(inline1, zh("online", { n: 3, names: "zhangjun、wangdongzhihan、huangmingde" }), label + "：行内汇总不对（应为「在线 3 人：三个去重名字」）");
  const title1 = usersTitleOf(m1);
  assert(title1 != null, label + "：登录名单没有悬停 title");
  const lines1 = String(title1).split("\n");
  assertEqual(lines1[0], zh("sessTotal", { n: 6 }), label + "：悬停第一行不是「共 6 个会话」");
  const details1 = lines1.filter((l) => /^[a-z][a-z0-9]* · /.test(l));
  assertEqual(details1.length, 6, label + "：悬停会话明细行数（期望 6）：" + JSON.stringify(details1));
  const zLine = details1.find((l) => l.startsWith("zhangjun · pts/9 ·"));
  assert(zLine != null, label + "：悬停缺 zhangjun · pts/9 明细");
  includes(zLine, zh("sessFrom", { v: "10.85.35.13" }), label + "：明细缺「来自 10.85.35.13」段");
  includes(zLine, zh("sessLogin", { v: expectLoginZh(LOGIN_B) }), label + "：明细登录段缺失或不是 12-22 21:56 这种本地化格式");
  includes(zLine, zh("sessIdle", { t: "26 分" }), label + "：明细缺「闲置 约26 分」段");
  const hLine = details1.find((l) => l.startsWith("huangmingde · pts/13 ·"));
  assert(hLine != null, label + "：悬停缺 huangmingde · pts/13 明细");
  assert(!hLine.includes("登录"), label + "：loginAtMs:null 的会话仍显示登录段（会冒出 1970）");
  assert(!title1.includes("1970"), label + "：悬停里出现 1970");
  includes(title1, "名单更新于", label + "：usersAtMs 有值却没「名单更新于」尾行");
  assert(/名单更新于\s*\S*\d{1,2}:\d{2}:\d{2}/.test(title1), label + "：「名单更新于」后面没有 hh:mm:ss 时刻");

  // 2) 6 个不同账号 6 会话：行内最多 4 个名字并出现「等 6 人」；悬停仍列全 6 行。
  const many = ["alice", "bob", "carol", "dave", "erin", "frank"].map((u) => ({ user: u, tty: "pts/2", from: null, loginAtMs: null, idleS: null }));
  const inline2 = usersInlineOf(snap({ ...systemMeta, users: many, usersAtMs: null, usersTruncated: false }, "zh-CN"));
  assert(inline2 != null, label + "：6 账号时行内没有 -users span");
  assertEqual(inline2, zh("onlineMore", { n: 6, names: "alice、bob、carol、dave" }), label + "：>4 账号的行内汇总不是「前 4 个名字…等 6 人」");
  for (const gone of ["erin", "frank"]) assert(!inline2.includes(gone), label + "：第 5/6 个名字（" + gone + "）没收成「等 N 人」");
  assert(many.filter((s) => inline2.includes(s.user)).length <= 4, label + "：行内名字个数超过 4");
  const details2 = String(usersTitleOf(snap({ ...systemMeta, users: many, usersAtMs: null, usersTruncated: false }, "zh-CN"))).split("\n").filter((l) => /^[a-z]+ · /.test(l));
  assertEqual(details2.length, 6, label + "：行内折叠后悬停明细不是 6 行（悬停要列全）");

  // 3) 空数组：拿到了但没人 → 「当前无人登录」，悬停不崩（没有 -users span）。
  const meta3 = sysMetaOf(snap({ ...systemMeta, users: [], usersAtMs: null, usersTruncated: false }, "zh-CN"));
  assert(meta3 != null, label + "：users:[] 把整行小字都弄没了");
  includes(meta3, zh("nobody"), label + "：users:[] 缺「当前无人登录」");
  assert(!meta3.includes("在线 0 人"), label + "：users:[] 显示「在线 0 人」");

  // 4) 反向（老宿主 / 非 Linux / 读不到）：users 缺失、users:null → 回退「运行账号 zhangjun」，行内不含 undefined / null 字样。
  for (const sys4 of [{ ...systemMeta }, { ...systemMeta, users: null }]) {
    const meta4 = sysMetaOf(snap(sys4, "zh-CN"));
    assert(meta4 != null, label + "：users 拿不到时整行小字都不见了");
    includes(meta4, zh("user", { name: "zhangjun" }), label + "：users=" + JSON.stringify(sys4.users) + " 没回退「运行账号 zhangjun」");
    assert(!meta4.includes("undefined") && !meta4.includes("null"), label + "：回退行含 undefined / null 字样（" + meta4 + "）");
  }

  // 5) 字段缺失组合：tty / from / loginAtMs / idleS 全 null → 明细就是光秃秃的账号名，没有空段、没有「 · · 」、没有 1970。
  const title5 = usersTitleOf(snap({ ...systemMeta, users: [{ user: "alice", tty: null, from: null, loginAtMs: null, idleS: null }], usersAtMs: null, usersTruncated: false }, "zh-CN"));
  assertEqual(title5, "alice", label + "：字段全缺失的会话明细仍有空段 / 多余行（" + title5 + "）");
  assert(!title5.includes("来自 ") && !title5.includes("闲置 约") && !title5.includes(" · · ") && !title5.includes("1970"), label + "：字段缺失仍出现空段（" + title5 + "）");

  // 6) usersTruncated:true → 悬停尾行追加「另有…会话未列出」。
  const title6 = usersTitleOf(snap({ ...systemMeta, users: users3x6.slice(0, 2), usersAtMs: LOGIN_AT, usersTruncated: true }, "zh-CN"));
  includes(title6, "会话未列出", label + "：usersTruncated:true 没追加「另有…会话未列出」行");
  assert(!usersTitleOf(snap({ ...systemMeta, users: users3x6.slice(0, 2), usersAtMs: LOGIN_AT, usersTruncated: false }, "zh-CN")).includes("会话未列出"), label + "：usersTruncated:false 却出现截断行");

  // 7) 英文界面：online 3 users / run as / no one logged in 都出现，行内＋悬停不残留中文。
  const enSnap = snap(systemUsers3, "en-US");
  const inline7 = String(usersInlineOf(enSnap));
  includes(inline7, "online 3 users: ", label + "：英文行内缺 online 3 users");
  includes(inline7, "wangdongzhihan", label + "：英文行内缺用户名");
  const title7 = String(usersTitleOf(enSnap));
  includes(title7, "6 sessions in total", label + "：英文悬停缺会话总数行");
  includes(title7, "from 10.85.35.13", label + "：英文悬停缺 from 段");
  includes(title7, "login " + expectLoginEn(LOGIN_B), label + "：英文悬停登录段不是 Dec 22 21:56 这种格式");
  includes(title7, "idle ~", label + "：英文悬停缺 idle ~ 段");
  assert(!/[\u4e00-\u9fff]/.test(inline7 + "\n" + title7), label + "：英文界面行内/悬停残留中文（" + inline7 + " | " + title7 + "）");
  includes(String(sysMetaOf(snap({ ...systemMeta, users: null }, "en-US"))), "run as zhangjun", label + "：英文回退缺 run as zhangjun");
  includes(String(sysMetaOf(snap({ ...systemMeta, users: [] }, "en-US"))), "no one logged in", label + "：英文空名单缺 no one logged in");

  // 8) 脏数据：users 不是数组（回退运行账号）；名字空串 / 非对象会话（回落无人登录）；
  //    超长名行内截断、悬停给全名；idleS 负数 / NaN 不出「闲置 约」空段 —— 全程不抛错、不含 undefined。
  for (const junk of ["not-an-array", {}, 42, true]) {
    const meta8 = sysMetaOf(snap({ ...systemMeta, users: junk, usersAtMs: null, usersTruncated: false }, "zh-CN"));
    assert(meta8 != null && meta8.includes(zh("user", { name: "zhangjun" })), label + "：users=" + JSON.stringify(junk) + "（不是数组）没回退运行账号");
    assert(meta8 != null && !meta8.includes("undefined"), label + "：users=" + JSON.stringify(junk) + " 行内出现 undefined");
  }
  const meta8b = sysMetaOf(snap({ ...systemMeta, users: [{ user: "" }, { user: "   " }, null, 7, []], usersAtMs: null, usersTruncated: false }, "zh-CN"));
  assert(meta8b != null && meta8b.includes(zh("nobody")), label + "：名字全空 / 会话不是对象时没落到「当前无人登录」");
  assert(meta8b != null && !meta8b.includes("undefined"), label + "：名字空串出现 undefined");
  const dirtyLong = "wangdongzhihan_extremely_long_account_name";
  const m8c = snap({
    ...systemMeta,
    users: [
      { user: dirtyLong, tty: null, from: null, loginAtMs: null, idleS: null },
      { user: "bob", tty: null, from: null, loginAtMs: null, idleS: -5 },
      { user: "carol", tty: null, from: null, loginAtMs: null, idleS: NaN },
      { user: "", tty: null, from: null, loginAtMs: null, idleS: null }
    ],
    usersAtMs: null,
    usersTruncated: false
  }, "zh-CN");
  const inline8 = String(usersInlineOf(m8c));
  includes(inline8, dirtyLong.slice(0, 16) + "…", label + "：超长账号名（>16 字符）行内没截断");
  assert(!inline8.includes(dirtyLong), label + "：超长账号名整名漏进行内");
  const title8 = String(usersTitleOf(m8c));
  includes(title8, dirtyLong, label + "：悬停应给超长账号名全名");
  assert(!title8.includes("闲置 约"), label + "：idleS 负数 / NaN 仍出现「闲置 约」空段");
  assert(!inline8.includes("undefined") && !title8.includes("undefined"), label + "：脏数据渲染出现 undefined");

  // 9) usersAtMs：有值 → 悬停尾行「名单更新于 hh:mm:ss」（第 1 项已查）；null → 该行不出现（第 5 项整串等于 alice 已查）。
  const title9 = usersTitleOf(snap({ ...systemMeta, users: users3x6.slice(0, 2), usersAtMs: null, usersTruncated: false }, "zh-CN"));
  assert(!title9.includes("名单更新于"), label + "：usersAtMs:null 仍追加「名单更新于」行");
  return true;
}

item("登录名单：行内汇总 + 悬停明细（正反都验，真实 React）", () => {
  if (!reactImpl || !reactDomServer || typeof reactDomServer.renderToStaticMarkup !== "function") return SKIP;
  return sysUsersAssertions((Component, props) => reactDomServer.renderToStaticMarkup(reactImpl.createElement(Component, props)), "REAL");
});
item("登录名单：行内汇总 + 悬停明细（正反都验，MINI 自带渲染器）", () => {
  return usingMiniReact
    ? sysUsersAssertions((Component, props) => miniRender(injectedReact.createElement(Component, props)), "MINI")
    : SKIP;
});

// ------------------------------------------------ 冻结契约字段名静态扫描

const SYSTEM_FIELDS = [
  "cpuPct",
  "cpuCores",
  "load1",
  "load5",
  "load15",
  "memTotalMiB",
  "memUsedMiB",
  "memAvailMiB",
  "uptimeS",
  "bootAtMs",
  "user",
  "platform",
  "arch",
  "hostname",
  "users",
  "usersAtMs",
  "usersTruncated"
];

/** 扫 sys.<字段>：只许出现冻结契约里的字段名（拼错会静默变 undefined，界面上全成 —）。 */
function scanSystemFields(src) {
  const allowed = new Set(SYSTEM_FIELDS.concat(["system"]));
  const hits = [];
  const re = /\bsys\.([A-Za-z0-9_]+)/g;
  let match;
  while ((match = re.exec(src))) {
    if (!allowed.has(match[1])) hits.push(match[1]);
  }
  return hits;
}

item("系统字段名扫描：先自测（拼错必须抓到、写对不误报）", () => {
  const bad = "function S(sys){ return sys.cpuPercent + sys.memTotal + sys.load1; }";
  assertEqual(scanSystemFields(bad).join(","), "cpuPercent,memTotal", "扫描器自测：没抓到拼错的字段名");
  const good = "function S(sys){ return sys.cpuPct + sys.memTotalMiB + sys.load1; }";
  assertEqual(scanSystemFields(good).length, 0, "扫描器自测：把正确写法误报了");
  return true;
});
item("系统字段名扫描：client.js 只用契约里的名字，" + SYSTEM_FIELDS.length + " 个字段也都读了", () => {
  // 只扫真代码：注释里提一句已删字段不算引用
  const code = stripCommentsAndStrings(readFileSync(clientPath, "utf8"));
  const hits = scanSystemFields(code);
  assert(hits.length === 0, "用了契约外的字段名：" + hits.join(", "));
  for (const field of SYSTEM_FIELDS) includes(code, "sys." + field, "客户端没读 system." + field);
  // 已从契约删掉的字段不许在客户端任何地方复活（不只是 sys. 形式）
  for (const dead of ["swapTotalMiB", "swapUsedMiB"]) {
    assert(!code.includes(dead), "契约已删的字段还留在客户端代码里：" + dead);
  }
  return true;
});
/** 从注入的 CSS 里取出某个 @… { … } 整块（按花括号配对，不靠行）；marker 是块起始的字面标记。 */
function atBlock(css, marker) {
  const at = String(css).indexOf(marker);
  if (at < 0) return null;
  const open = String(css).indexOf("{", at);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}") {
      depth--;
      if (depth === 0) return String(css).slice(at, i + 1);
    }
  }
  return null;
}
/** @container dshgp …（面板级命名容器）整块。 */
function containerBlock(css) {
  return atBlock(css, "@container dshgp");
}
/** @container (max-width: 280px)（卡片自身容器，卡内降级规则在这里；0.8.1 阈值随新行模板重算）整块。 */
function cardQueryBlock(css) {
  return atBlock(css, "@container (max-width: 280px)");
}
/** @container (min-width: 281px)（宽卡藏曲线行进度条的那一条）整块。 */
function wideQueryBlock(css) {
  return atBlock(css, "@container (min-width: 281px)");
}
/** 数 grid-template-columns 值的列数：先把 minmax(a,b) 这种括号段折成 ()，再按空白切分（别只匹配字符串）。 */
function countGridTracks(value) {
  const flat = String(value).replace(/\((?:[^()]|\([^()]*\))*\)/g, "()");
  return flat.trim().split(/\s+/).filter(Boolean).length;
}

// （0.8.0 改动＋理由：旧断言要求「面板窄 → 藏曲线、.cards 收单列」；现在降级按「卡片自身宽度」的容器查询做，
// 面板级规则里反而禁止把 .cards 钉成单列——449px 面板要两列并排。断言全部保留，只是换到卡片容器查询块上反查。）
// （0.8.1 改动＋理由：170px auto-fill 栅格会生成放得下的「空轨道」——用户实拍框 4 的右侧大空白根因；
// 换成 flex 换行＋卡基宽 200（有进程表 320），同行卡自动长满。旧「窄卡行模板首列 ≥24px」断言随新模板作废——
// 首列现在是 auto（按内容），改用「解析列数＝该行实际子元素数」这条更强的反查代替，意图（标签不被挤掉）保留。）
item("自适应宽度静态反查（0.8.1＋bar-always）：flex 换行不留空轨道、行模板列数＝子元素数、数值列不钉下限、进度条不许被任何规则藏掉", () => {
  assert(injectedCss.length > 0, "没拿到注入的 CSS 文本");
  const src = readFileSync(clientPath, "utf8");
  includes(injectedCss, "." + SYS_NS + "-sys{", "缺系统卡样式");
  includes(injectedCss, "." + SYS_NS + "-sysval{", "缺 -sysval 样式（数值换行兜底）");
  includes(injectedCss, "." + SYS_NS + "-meterfill-na{", "缺 na 态样式");
  includes(injectedCss, "." + SYS_NS + "-sysmeta{", "缺 -sysmeta 样式（已开机 / 在线名单那一行）");
  // D3：外层必须弹性换行；repeat(auto-fill/fit 是空轨道根，源码与注入 CSS 里都 0 处
  // 同行卡顶部对齐（align-items:flex-start）也在这一条字面里锁住：flex 默认 stretch 会把同行矮卡（系统卡）
  // 纵向拉成带进程表的高卡那样高，卡内下半截整块空白（无头实测留白 373.50px）。少了这个声明＝病又回来。
  assert(new RegExp("\\." + SYS_NS + "-cards\\{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-start\\}").test(injectedCss), ".cards 不是 display:flex;flex-wrap:wrap;gap:8px;align-items:flex-start");
  assertEqual((src.match(/repeat\(auto-/g) || []).length, 0, "源码里还留着 repeat(auto-fill/fit（空轨道根，必须断掉）");
  assertEqual((injectedCss.match(/repeat\(auto-/g) || []).length, 0, "注入 CSS 里还留着 repeat(auto-fill/fit");
  const cq = containerBlock(injectedCss);
  assert(cq != null, "没有 @container dshgp 规则（窄面板收 gap 6px 还在那）");
  // A：卡基宽 200（433 面板两列成立 200×2＋8 ≤433）、长满有上限 560 且不越面板；带进程表的卡基宽 320
  // （2027-01-02 定案只给卡加宽度上限，换行口径不动：.cards 仍 flex-wrap:wrap，基宽仍 200／带表 320，
  //   所以「末行允许右侧留白」是限宽的结果，不是把换行改成单列的结果——下面 flex/基宽三条就是锁这一半的。）
  assert(new RegExp("\\." + SYS_NS + "-card\\{[^}]*flex:1 1 200px").test(injectedCss), "-card 缺 flex:1 1 200px（弹性基宽）");
  assert(new RegExp("\\." + SYS_NS + "-card\\{[^}]*min-width:200px").test(injectedCss), "-card 缺 min-width:200px（433 面板两列的下限）");
  // 卡宽上限（2027-01-02 用户定案，「够宽时要更均衡地并排」）：字面锁 min(560px,100%)——560 是定案上限，
  // 100% 是老兜底（窄面板里卡不许越出容器）。旧锁「max-width:100%」按定案同步改掉：那条只要求不越容器、
  // 不限宽度，正是被改判的行为（实拍里带进程表的卡被摊成 ~850px 超宽卡，一行只并排两张）。
  assert(new RegExp("\\." + SYS_NS + "-card\\{[^}]*max-width:min\\(560px,100%\\)").test(injectedCss), "-card 缺 max-width:min(560px,100%)（2027-01-02 定案：上限 560，窄面板由 100% 兜住）");
  // 反查：-card 里 max-width 声明恰好一条，且必须逐字是定案写法（同一条规则里被自己覆盖、或回退成不带 560 的写法，都判红）
  const cardDecl = (injectedCss.match(new RegExp("\\." + SYS_NS + "-card\\{([^}]*)\\}")) || [null, ""])[1];
  const capDecls = String(cardDecl).split(";").filter((decl) => /^\s*max-width\s*:/.test(decl));
  assertEqual(capDecls.length, 1, "-card 里 max-width 声明不止一条（限宽口径会被自己覆盖）：" + capDecls.map((d) => d.trim()).join(" / "));
  assertEqual(String(capDecls[0] || "").trim(), "max-width:min(560px,100%)", "-card 的 max-width 不是定案写法 min(560px,100%)（560 上限或 100% 兜底被动过）");
  assert(new RegExp("\\." + SYS_NS + "-card\\{[^}]*container-type:inline-size").test(injectedCss), "-card 丢了 container-type:inline-size（卡自身容器查询的地基）");
  assert(new RegExp("\\." + SYS_NS + "-card-hasproc\\{flex:1 1 320px\\}").test(injectedCss), "缺带进程表卡的 -card-hasproc 基宽 320 规则");
  // B / D1：行模板列数按解析数＝该行实际子元素数（曲线行 4：标签/条/曲线/数值——bar-always 后条紧跟标签；
  // 精简行 3：标签/条/数值；窄卡查询藏曲线后两者都 3 列）。幻影列（列数 > 子元素数）必须断掉。
  const rowBase = injectedCss.match(new RegExp("\\." + SYS_NS + "-row\\{display:grid;grid-template-columns:([^;}]+)"));
  const nosBase = injectedCss.match(new RegExp("\\." + SYS_NS + "-row-nos\\{display:grid;grid-template-columns:([^;}]+)"));
  assert(rowBase != null && nosBase != null, "找不到 -row / -row-nos 的基础行模板");
  assertEqual(countGridTracks(rowBase[1]), 4, "基础 -row 列数（应 4＝曲线行子元素数：标签/条/曲线/数值；多一列＝幻影列白扔宽度）");
  assertEqual(countGridTracks(nosBase[1]), 3, "基础 -row-nos 列数（应 3＝精简行子元素数）");
  // 数值列（末列）必须保持按内容：谁把它改回固定宽（96px 那种钉死）就在这里红
  assert(/max-content$/.test(rowBase[1].trim()), "基础 -row 末列不是 max-content（数值列又被钉成固定宽度）");
  assert(/max-content$/.test(nosBase[1].trim()), "基础 -row-nos 末列不是 max-content（数值列又被钉成固定宽度）");
  const cardQ = cardQueryBlock(injectedCss);
  assert(cardQ != null, "没有卡片自身容器查询（@container (max-width: 280px)）");
  const rowQ = cardQ.match(new RegExp("\\." + SYS_NS + "-row\\{grid-template-columns:([^;}]+)"));
  const nosQ = cardQ.match(new RegExp("\\." + SYS_NS + "-row-nos\\{grid-template-columns:([^;}]+)"));
  assert(rowQ != null && nosQ != null, "窄卡查询里没有 -row / -row-nos 的行模板");
  assertEqual(countGridTracks(rowQ[1]), 3, "窄卡 -row 列数（藏曲线后 3 列）");
  assertEqual(countGridTracks(nosQ[1]), 3, "窄卡 -row-nos 列数");
  // D2：数值列不许再有固定下限：任何 grid-template-columns 声明里 minmax(96px / minmax(88px / 钉死前两列都 0 处
  for (const hay of [[src, "源码"], [injectedCss, "注入 CSS"]]) {
    const decls = hay[0].match(/grid-template-columns:[^;}"]+/g) || [];
    assert(decls.length >= 4, hay[1] + "里的行模板列定义少得可疑（正则没抓到？）");
    for (const d of decls) {
      assert(!/minmax\((96|88)px/.test(d), hay[1] + "行列定义里还有钉死的数值下限：" + d.trim());
      assert(!/40px\s+56px/.test(d), hay[1] + "行列定义里又钉死前两列：" + d.trim());
    }
  }
  // D2：标签与数值按内容宽；数值另有 max-width:100% 兜底（不截不断行也不撑破卡）
  assert(new RegExp("\\." + SYS_NS + "-label\\{[^}]*width:max-content").test(injectedCss), "-label 没有 width:max-content（标签列按内容）");
  assert(new RegExp("\\." + SYS_NS + "-val\\{[^}]*width:max-content").test(injectedCss), "-val 没有 width:max-content（数值列按内容）");
  assert(new RegExp("\\." + SYS_NS + "-val\\{[^}]*max-width:100%").test(injectedCss), "-val 没有 max-width:100% 兜底");
  for (const hay of [[src, "源码"], [injectedCss, "注入 CSS"]]) {
    assert(!new RegExp("\\." + SYS_NS + "-sysval\\{[^}]*min-width:7\\d+px").test(hay[0]), hay[1] + "里 -sysval 又钉出 min-width:7xpx");
  }
  // bar-always 翻转（0.8.2，理由：用户实拍反馈「非精简模式没有状态条了」，要求进度条任何模式任何宽度都在）——
  // 0.8.1 的「宽卡（>280px）藏条、只留曲线」整条作废：281 查询块不许再出现，全 CSS 里 meter display:none 必须恰好 0 处。
  // （旧断言「这条规则必须存在且恰好一处」按语义翻转成「必须 0 处」，不是删断言。）
  assertEqual(wideQueryBlock(injectedCss), null, "@container (min-width: 281px) 藏条块又回来了（0.8.2 用户定案：条常驻，曲线只是够宽时额外出现）");
  assertEqual((injectedCss.match(new RegExp("\\." + SYS_NS + "-meter\\{display:none\\}", "g")) || []).length, 0, "-meter{display:none} 又出现了（进度条不许被任何规则藏掉）");
  includes(cardQ, "." + SYS_NS + "-spark{display:none}", "窄卡没把迷你曲线让位出去（曲线让位、条留下）");
  assert(!cardQ.includes("-meter{display:none}"), "窄卡查询里藏了进度条（窄卡必须留条，不能只剩标签和数字）");
  // 窄卡条下限 28px：20(标签) + 28(条) + 118(最长常见数值 18ch) + 2×6(列距) + 18(卡边框内边距) = 196 ≤ 卡下限 200，留 4px
  assert(/minmax\(28px,1fr\)/.test(rowQ[1]) && /minmax\(28px,1fr\)/.test(nosQ[1]), "窄卡条下限不是 28px（280 阈值的算法要求 196≤200 不撑破卡）");
  includes(cardQ, "." + SYS_NS + "-label{font-size:", "窄卡没收小标签字号");
  includes(cardQ, "." + SYS_NS + "-sysval{", "窄卡规则里没收拢 -sysval");
  includes(cardQ, "." + SYS_NS + "-sysmeta{", "窄卡规则里没收拢 -sysmeta（已开机 / 在线名单那行要能换行）");
  // 守卫不变：面板级不许钉单列；系统卡不带旧 margin-bottom；系统卡与小字不设 overflow/contain（悬停明细不被裁）
  assert(!new RegExp("\\." + SYS_NS + "-cards\\{grid-template-columns:\\s*1fr").test(injectedCss), "还有把 .cards 钉成单列的规则（449px 面板要两列并排）");
  assert(!new RegExp("\\." + SYS_NS + "-sys\\{[^}]*margin-bottom").test(injectedCss), "系统卡还带旧横条时代的 margin-bottom");
  assert(!new RegExp("\\." + SYS_NS + "-sys\\{[^}]*(overflow|contain)\\s*:").test(injectedCss), "系统卡样式设了 overflow/contain，在线名单悬停明细会被裁");
  assert(!new RegExp("\\." + SYS_NS + "-sysmeta\\{[^}]*overflow\\s*:").test(injectedCss), "-sysmeta 设了 overflow，在线名单悬停明细会被裁");
  return true;
});

// （proc-overflow：带进程表的卡被六列表格 min-content 撑破——实测 269px 卡溢出 42px、205px 卡溢出 85px。
// 修法＝窄卡（≤360）藏「运行时长」列＋进程块兜底横滚。本条正反都查。）
item("进程表溢出兜底静态反查（proc-overflow）：窄卡藏时长列、宽卡不藏、-procs 可横滚、卡不许 overflow", () => {
  const src = readFileSync(clientPath, "utf8");
  const timeQ = atBlock(injectedCss, "@container (max-width: 360px)");
  assert(timeQ != null, "缺窄卡藏时长列的容器查询（@container (max-width: 360px)）");
  includes(timeQ, "." + SYS_NS + "-col-time{display:none}", "360 查询里没把时长列让位出去");
  // 宽卡查询不许藏时长列（bar-always 后 281 块已整体删除——不存在也算满足；若将来加回宽卡规则，仍不许带 -col-time）
  const wideQ = wideQueryBlock(injectedCss);
  assert(wideQ == null || !wideQ.includes("-col-time"), "宽卡查询里也藏了时长列（宽卡应当保留）");
  assertEqual((injectedCss.match(new RegExp("\\." + SYS_NS + "-col-time\\{display:none\\}", "g")) || []).length, 1, "-col-time{display:none} 不止一处（宽卡必须留时长列）");
  // 源码里的类名片段长这样："." + NS + "-procs{…}——所以源码侧按引号开头的片段找，注入 CSS 侧按完整类名找
  assert(new RegExp('"-procs\\{[^}]*overflow-x:auto').test(src), "源码里 -procs 没有 overflow-x:auto（长内容会把卡撑破）");
  assert(new RegExp("\\." + SYS_NS + "-procs\\{[^}]*overflow-x:auto").test(injectedCss), "注入 CSS 里 -procs 没有 overflow-x:auto");
  assertEqual((src.match(/"-card(-hasproc)?\{[^}]*overflow/g) || []).length, 0, "源码卡类名规则里出现了 overflow（会裁悬停 title / 确认条）");
  assertEqual((injectedCss.match(new RegExp("\\." + SYS_NS + "-card(-hasproc)?\\{[^}]*overflow", "g")) || []).length, 0, "注入 CSS 卡类名规则里出现了 overflow（会裁悬停 title / 确认条）");
  return true;
});

// （sticky-action：实测 269px 卡要横滚 5px、205px 卡要滚 51px 才够到「结束」按钮——卡不破但操作被滚走。
// 修法＝末列 sticky 常驻。本条正反成对：规则恰好一处＋背景不透明＋单格行排除，缺一红。）
item("操作列常驻静态反查（sticky-action）：末列 sticky＋不透明背景＋确认条/跨格行排除", () => {
  const re = new RegExp("\\." + SYS_NS + "-table th:last-child,\\." + SYS_NS + "-table td:last-child\\{([^}]*)\\}");
  const m = injectedCss.match(re);
  assert(m != null, "缺末列常驻规则（-table th:last-child,-table td:last-child{position:sticky;right:0;…}）");
  assert(/position:sticky/.test(m[1]) && /right:0/.test(m[1]), "常驻规则没写 position:sticky;right:0");
  assert(/background:/.test(m[1]) && !/background:\s*(transparent|none)/.test(m[1]), "常驻格背景缺失或透明（滚过去的内容会从按钮底下透出来）");
  assert(/box-shadow|border-left/.test(m[1]), "常驻格缺 1px 分隔（滚动时内容会从按钮边缘看穿）");
  // 恰好各一处：重复的 :last-child 规则＝行为不可预期，判红
  assertEqual((injectedCss.match(/th:last-child/g) || []).length, 1, "th:last-child 出现不止一处（常驻规则应恰好一条）");
  assertEqual((injectedCss.match(/td:last-child/g) || []).length, 1, "td:last-child 出现不止一处（常驻规则应恰好一条）");
  // 排除写法二选一（position:static 覆盖，或选择器 :not 排除）——确认条与跨格单格行都不许被 sticky 误伤
  assert(
    /-confirmtrow[^{]*\{[^}]*position:static/.test(injectedCss) || /:not\([^)]*confirmtrow/.test(injectedCss),
    "确认条那格没被排除在 sticky 之外（position:static 覆盖或选择器排除，二选一）"
  );
  assert(
    new RegExp("\\." + SYS_NS + "-sub[^{]*\\{[^}]*position:static").test(injectedCss) || /:not\([^)]*-sub/.test(injectedCss),
    "「更多 / 暂无进程」跨格行没被排除（sticky 会把整行格子推位）"
  );
  // 反向守卫：兜底横滚不许被这刀撤掉（长名字仍要能滚）
  assert(new RegExp("\\." + SYS_NS + "-procs\\{[^}]*overflow-x:auto").test(injectedCss), "-procs 的 overflow-x:auto 被撤了（长内容仍需要横滚兜底）");
  return true;
});

// ------------------------------------------ 5a2. 「用户」列不藏 + 精简显示（正反成对）

/**
 * 静态反查（0.8.0 随要求 2 翻转，理由：进程表列宽改成按内容自适应，0.7.0 那套钉死表格布局＋定宽列整套必须清零）：
 * - 「用户」列不许被任何规则藏掉：源码与注入 CSS 里 -col-user 后跟 display:none 必须 0 处（这条保持不动）；
 * - 钉死表格布局、定宽表头列、「用户」列定宽：源码与注入 CSS 里都必须 0 处；
 * - 长内容不许把表撑破：用户格 14ch、进程名 22ch＋省略号（0.8.0 起上限常驻，宽面板也要——
 *   旧断言「容器块之外不许出现 -user 规则」与新语义冲突，改并要求常驻）；窄卡（卡自身容器查询）再收紧到 10ch / 16ch；
 * - 数值列 nowrap、整表 width:100%（防「没藏列但横向溢出」）。
 */
function narrowUserColStaticAssertions(css, src) {
  const hideRe = /-col-user\s*\{[^}]*display\s*:\s*none/g;
  assertEqual((src.match(hideRe) || []).length, 0, "源码里「用户」列又被 display:none 藏掉了");
  assertEqual((css.match(hideRe) || []).length, 0, "注入 CSS 里「用户」列又被 display:none 藏掉了");
  assert(!/@media[^{]*\{[^}]*-col-user/.test(css), "@media 窄窗口规则里还残留 -col-user（老版本第二处藏列没删干净）");
  for (const pair of [["源码", src], ["注入 CSS", css]]) {
    assert(!/table-layout\s*:\s*fixed/.test(pair[1]), pair[0] + "里还留着钉死的表格布局（列宽应按内容自适应）");
    assert(!/th:nth-child\(\d+\)\s*\{\s*width:/.test(pair[1]), pair[0] + "里还留着定宽的表头列");
    assert(!/-col-user\{width:/.test(pair[1]), pair[0] + "里还留着「用户」列定宽");
  }
  assert(/\.dsh-gpu-top-user\{max-width:14ch;[^}]*overflow:hidden;[^}]*text-overflow:ellipsis/.test(css), "用户格没有 14ch 上限＋省略号（长用户名会把表撑破）");
  assert(/\.dsh-gpu-top-name\{max-width:22ch;[^}]*overflow:hidden;[^}]*text-overflow:ellipsis/.test(css), "进程名没有 22ch 上限＋省略号（长进程名会把表撑破）");
  const cardQ = cardQueryBlock(css);
  assert(cardQ != null, "没有卡片自身容器查询（@container (max-width: 280px)）");
  assert(/\.dsh-gpu-top-user\{max-width:10ch\}/.test(cardQ), "窄卡里用户上限没收紧到 10ch");
  assert(/\.dsh-gpu-top-name\{max-width:16ch\}/.test(cardQ), "窄卡里进程名上限没收紧到 16ch");
  assert(/\.dsh-gpu-top-num\{[^}]*white-space:nowrap/.test(css), "数值列没 nowrap（数字会折行）");
  assert(/\.dsh-gpu-top-table\{width:100%/.test(css), "进程表没铺满宽度（width:100%）");
  // 宽卡进程表紧凑（两条字面锁＋宽卡档进程名上限）：少任何一条，宽卡就会重新出现「数值表头与右对齐数字错位」
  // 或「六列均摊、短列被撑开」——无头实测改前：PID 列 289.34px、用户列 324.61px，表头↔数字错位 263.28px。
  includes(css, ".dsh-gpu-top-table th.dsh-gpu-top-num{text-align:right}", "数值列表头没右对齐（缺 th." + SYS_NS + "-num{text-align:right} 这条字面）");
  includes(css, ".dsh-gpu-top-table th.dsh-gpu-top-col-name{width:100%}", "进程名列没吸余量（缺 th." + SYS_NS + "-col-name{width:100%} 这条字面）");
  const wideNameQ = atBlock(css, "@container (min-width: 500px)");
  assert(wideNameQ != null, "缺宽卡进程名容器查询（@container (min-width: 500px)，写在 ≤360 之后、面板级 560 之前）");
  includes(wideNameQ, "." + SYS_NS + "-name{max-width:44ch}", "宽卡里进程名上限不是 44ch（宽卡有富余宽度，22ch 截得太短）");
  // 进程名仍在（只是缩短），不许把进程名列藏掉
  assert(!new RegExp("\\.dsh-gpu-top-name\\{[^}]*display\\s*:\\s*none").test(css), "进程名被 display:none 了");
  return true;
}

item("用户列静态反查：display:none 仍 0 处；定宽整套清零，ch 上限＋省略号常驻、窄卡再收紧", () => {
  assert(injectedCss.length > 0, "没拿到注入的 CSS 文本");
  return narrowUserColStaticAssertions(injectedCss, readFileSync(clientPath, "utf8"));
});

/**
 * 精简开关存储反查（要求 2）：默认 false；true 往返；脏值回落 false；
 * 老键 dsh-gpu-top:prefs 的既有数据照旧读出、写精简不写坏老结构；
 * 页签键与底栏键互不覆盖（各写一次后两个键都对）。
 */
function minimalStorageAssertions() {
  const tabKey = internals.MINIMAL_KEY_TAB;
  const bottomKey = internals.MINIMAL_KEY_BOTTOM;
  const oldKey = "dsh-gpu-top:prefs";
  assertEqual(tabKey, "dsh-gpu-top:minimal.tab", "页签精简键名（注释与自检按这个核对）");
  assertEqual(bottomKey, "dsh-gpu-top:minimal.bottom", "底栏精简键名");
  assert(tabKey !== bottomKey, "两个挂载位置共用同一个存储键（页签与底栏会互相覆盖）");
  const savedTab = fakeLocalStorage.getItem(tabKey);
  const savedBottom = fakeLocalStorage.getItem(bottomKey);
  const savedOld = fakeLocalStorage.getItem(oldKey);
  try {
    fakeLocalStorage.removeItem(tabKey);
    fakeLocalStorage.removeItem(bottomKey);
    // 默认关（详细视图）
    assertEqual(internals.loadMinimal(tabKey), false, "没存过时 loadMinimal 默认值");
    assertEqual(internals.loadPrefs(tabKey).minimal, false, "没存过时 loadPrefs().minimal 默认值");
    assertEqual(internals.mergePrefs(null).minimal, false, "mergePrefs(null).minimal 默认值");
    // 往返：写 true 再读回 true
    internals.saveMinimal(tabKey, true);
    assertEqual(fakeLocalStorage.getItem(tabKey), "true", "saveMinimal(true) 写入原文");
    assertEqual(internals.loadMinimal(tabKey), true, "true 往返");
    internals.saveMinimal(tabKey, false);
    assertEqual(fakeLocalStorage.getItem(tabKey), "false", "saveMinimal(false) 写入原文");
    assertEqual(internals.loadMinimal(tabKey), false, "false 往返");
    // 脏值一律回落 false，不抛错（"yes"/1/{}/null 是点名的四类）
    for (const junk of ["yes", 1, {}, null, "TRUE", "true ", ""]) {
      fakeLocalStorage.map.set(tabKey, junk);
      assertEqual(internals.loadMinimal(tabKey), false, "loadMinimal 脏值 " + String(junk));
      assertEqual(internals.loadPrefs(tabKey).minimal, false, "loadPrefs 脏 minimal 值 " + String(junk));
    }
    // 老键数据照旧读出（old-only 数据：只有老字段，外加一个未知键）
    fakeLocalStorage.map.set(oldKey, JSON.stringify({ pollMs: 2000, sort: "util", showProcesses: true, weird: "?" }));
    const got = internals.loadPrefs(tabKey);
    assertEqual(got.pollMs, 2000, "老键 pollMs 没照旧读出");
    assertEqual(got.sort, "util", "老键 sort 没照旧读出");
    assertEqual(got.showProcesses, true, "老键 showProcesses 没照旧读出");
    assertEqual(got.paused, false, "老键缺 paused 时应回落默认 false");
    // 写一次精简：老键结构不被写坏（仍只有老四字段，minimal 不进老键）
    fakeLocalStorage.map.set(tabKey, "true");
    internals.savePrefs({ pollMs: 2000, sort: "util", showProcesses: true, minimal: true }, tabKey);
    const back = JSON.parse(String(fakeLocalStorage.getItem(oldKey)));
    assertEqual(back.pollMs, 2000, "写精简后老键 pollMs 被改");
    assertEqual(back.sort, "util", "写精简后老键 sort 被改");
    assertEqual(back.showProcesses, true, "写精简后老键 showProcesses 被改写");
    assert(back.paused === false, "写精简后老键 paused 丢了默认");
    assert(!("minimal" in back), "minimal 被塞进老键（写坏老结构）");
    assertEqual(internals.loadMinimal(tabKey), true, "savePrefs 没把精简写到本挂载位置的键");
    // 老键里混进 minimal（脏数据）也不许冒充位置键
    fakeLocalStorage.map.set(oldKey, JSON.stringify({ pollMs: 1000, sort: "index", showProcesses: true, minimal: true }));
    fakeLocalStorage.map.set(tabKey, "false");
    assertEqual(internals.loadPrefs(tabKey).minimal, false, "老键里混进的 minimal 冒充了位置键");
    // 两个位置互不覆盖：各写一次后两个键都对；动一边不动另一边
    internals.saveMinimal(tabKey, true);
    internals.saveMinimal(bottomKey, true);
    assertEqual(fakeLocalStorage.getItem(tabKey), "true", "写底栏键时页签键被覆盖");
    assertEqual(fakeLocalStorage.getItem(bottomKey), "true", "底栏键没写对");
    internals.saveMinimal(tabKey, false);
    assertEqual(internals.loadMinimal(tabKey), false, "页签关精简失败");
    assertEqual(internals.loadMinimal(bottomKey), true, "页签侧写入把底栏那份改了");
    internals.savePrefs({ pollMs: 1000, sort: "index", showProcesses: true, minimal: true }, bottomKey);
    assertEqual(internals.loadMinimal(bottomKey), true, "savePrefs 走底栏键没写对");
    assertEqual(internals.loadMinimal(tabKey), false, "savePrefs(底栏) 把页签那份覆盖了");
    return true;
  } finally {
    if (savedTab == null) fakeLocalStorage.removeItem(tabKey); else fakeLocalStorage.map.set(tabKey, savedTab);
    if (savedBottom == null) fakeLocalStorage.removeItem(bottomKey); else fakeLocalStorage.map.set(bottomKey, savedBottom);
    if (savedOld == null) fakeLocalStorage.removeItem(oldKey); else fakeLocalStorage.map.set(oldKey, savedOld);
  }
}

item("精简存储：默认 false、true 往返、脏值回落、老键不写坏、页签/底栏互不覆盖", () => minimalStorageAssertions());

/**
 * 精简渲染成对反查（要求 4/5/6）：同一份快照下——
 * 正向（精简）：温度/功耗/显存标签与读数都不出现；卡里不留迷你曲线；进程表不出现（即便 showProcesses:true）；
 * 反向（详细）：这些全出现；两种模式下 CPU 条、内存条、「已开机 + 在线 N 人」都在；
 * 顶栏（ControlBar）：详细有驱动/CUDA/最后采样，精简三样都藏，「精简」开关本身两模式都在且能勾。
 */
function minimalRenderAssertions(render, label) {
  const t = makeT("zh");
  const sysUsers = { ...systemMeta, users: [{ user: "alice", tty: null, from: null, loginAtMs: null, idleS: null }], usersAtMs: null, usersTruncated: false };
  const snapS = { ...snapshot, system: sysUsers };
  const basePrefs = { pollMs: 1000, paused: false, sort: "index", showProcesses: true };
  const detail = render(internals.GpuPanel, { ...panelProps, snapshot: snapS, prefs: { ...basePrefs, minimal: false } });
  const lean = render(internals.GpuPanel, { ...panelProps, snapshot: snapS, prefs: { ...basePrefs, minimal: true } });
  assert(typeof detail === "string" && typeof lean === "string", label + "：渲染结果不是字符串");
  assert(detail !== lean, label + "：精简与详细渲染一模一样（开关没牙齿）");
  // 反向对照（详细）：温度/功耗/显存行、曲线、进程表全在
  includes(detail, ">" + t("temp") + "<", label + "：详细模式缺温度行标签");
  includes(detail, ">" + t("power") + "<", label + "：详细模式缺功耗行标签");
  includes(detail, ">" + t("mem") + "<", label + "：详细模式缺显存行标签");
  assertEqual(countOf(detail, SYS_NS + "-spark"), 18, label + "：详细模式迷你曲线个数（期望 4 卡 ×4 行 + 系统区 2 条）");
  assertEqual(countOf(detail, 'class="' + SYS_NS + '-table"'), 4, label + "：详细模式进程表个数");
  assertEqual(countOf(detail, SYS_NS + "-row-nos"), 0, label + "：详细模式出现了无曲线行布局");
  // 正向（精简）：三行标签与读数都不出现；进程表不出现（showProcesses 仍是 true）
  assert(!lean.includes(">" + t("temp") + "<"), label + "：精简模式仍出现温度标签");
  assert(!lean.includes(">" + t("power") + "<"), label + "：精简模式仍出现功耗标签");
  assert(!lean.includes(">" + t("mem") + "<"), label + "：精简模式仍出现显存标签");
  assert(!lean.includes("℃"), label + "：精简模式仍出现温度读数（℃）");
  assert(!lean.includes(" W<"), label + "：精简模式仍出现功耗读数（W）");
  assertEqual(countOf(lean, SYS_NS + "-spark"), 2, label + "：精简模式迷你曲线个数（应只剩系统区 2 条）");
  assertEqual(countOf(lean, 'class="' + SYS_NS + '-table"'), 0, label + "：精简模式（showProcesses:true）仍画了进程表");
  assertEqual(countOf(lean, 'class="' + SYS_NS + '-procs"'), 0, label + "：精简模式仍画了进程表容器");
  // 精简模式卡片本体：4 张卡都在、只留利用率一行（无曲线布局 -row-nos），卡名与状态徽标保留
  assertEqual(countOf(lean, 'class="' + SYS_NS + '-card"'), 4, label + "：精简模式卡块数");
  assertEqual(countOf(lean, ">" + t("util") + "<"), 4, label + "：精简模式利用率行标签个数");
  assertEqual(countOf(lean, SYS_NS + "-row-nos"), 4, label + "：精简模式利用率行没用无曲线布局（-row-nos）");
  // 0.8.1：带曲线的行现在挂 -row-curve 标记类（宽卡藏条留曲线的选择器靠它），裸 -row" 精确匹配不再命中——改按标记类计数。
  assertEqual(countOf(lean, 'class="' + SYS_NS + '-row ' + SYS_NS + '-row-curve"'), 2, label + "：精简模式卡里残留带曲线的仪表行（2 只许是系统区的）");
  assertEqual(countOf(lean, 'class="' + SYS_NS + '-meter"'), 6, label + "：精简模式进度条个数（4 卡利用率 + 系统区 2 条）");
  includes(lean, "RTX 4090", label + "：精简模式卡名丢了");
  includes(lean, "P0", label + "：精简模式卡上状态徽标丢了");
  // 系统区两种模式都在：CPU 条、内存条、已开机 + 「在线 1 人：alice」
  for (const pair of [[detail, "详细"], [lean, "精简"]]) {
    const part = sysSlice(pair[0]);
    assert(part != null, label + "：" + pair[1] + "模式系统区没了");
    includes(String(part), ">CPU<", label + "：" + pair[1] + "模式缺 CPU 条");
    includes(String(part), ">" + t("sysMem") + "<", label + "：" + pair[1] + "模式缺内存条");
    includes(String(part), "已开机", label + "：" + pair[1] + "模式缺已开机那一行");
    includes(String(usersInlineOf(pair[0])), t("online", { n: 1, names: "alice" }), label + "：" + pair[1] + "模式缺「在线 1 人」那一行");
  }
  // 顶栏小字（ControlBar）：详细有驱动/CUDA/最后采样；精简三样都藏；「已暂停」两种模式都留着
  const barOf = (prefs) => render(internals.ControlBar, { snapshot, prefs, failures: 0, t, setPrefs: () => {} });
  const barDetail = barOf({ ...basePrefs, minimal: false });
  const barLean = barOf({ ...basePrefs, minimal: true });
  includes(barDetail, t("driver") + " 580.126.09", label + "：详细顶栏缺驱动版本");
  includes(barDetail, "CUDA 13.0", label + "：详细顶栏缺 CUDA 版本");
  includes(barDetail, t("lastSample") + " ", label + "：详细顶栏缺最后采样段");
  assert(!barLean.includes("580.126.09"), label + "：精简顶栏仍显示驱动版本");
  assert(!barLean.includes("CUDA 13.0"), label + "：精简顶栏仍显示 CUDA 版本");
  assert(!barLean.includes(t("lastSample")), label + "：精简顶栏仍显示最后采样");
  // 开关排完整：暂停 + 三个下拉 + 三个复选框（进程表、精简、默认自动打开）。
  for (const bar of [barDetail, barLean]) {
    assertEqual(countOf(bar, "<select"), 3, label + "：顶栏下拉个数变了");
    assertEqual(countOf(bar, 'type="checkbox"'), 3, label + "：顶栏复选框个数（进程表 + 精简 + 默认自动打开）");
    includes(bar, t("pause"), label + "：顶栏缺暂停按钮");
    includes(bar, t("showProcesses"), label + "：顶栏缺进程表开关");
    includes(bar, t("minimal"), label + "：顶栏缺「精简」开关");
  }
  // 精简复选框状态：true → 第二个 checkbox 带 checked；false → 不带（checked 属性顺序不敏感，只看标签内）
  const inputsOf = (m) => String(m).match(/<input[^>]*type="checkbox"[^>]*/g) || [];
    assertEqual(inputsOf(barLean).length, 3, label + "：顶栏 input 标签解析个数");
  assert(/checked/.test(inputsOf(barLean)[1]), label + "：精简打开时精简复选框没勾上");
  assert(!/checked/.test(inputsOf(barDetail)[1]), label + "：精简关闭时精简复选框不该带 checked");
  const barPaused = barOf({ ...basePrefs, paused: true, minimal: true });
  includes(barPaused, t("paused"), label + "：精简模式把「已暂停」也藏了（不在隐藏清单里）");
  assert(!barPaused.includes(t("driver")), label + "：精简＋暂停时驱动小字又出现了");
  // 要求 6 的存储侧：开精简后落盘，存储里 showProcesses 仍是 true，精简只落本位置键
  const oldKey = "dsh-gpu-top:prefs";
  const savedOld = fakeLocalStorage.getItem(oldKey);
  try {
    fakeLocalStorage.map.set(oldKey, JSON.stringify({ pollMs: 1000, paused: false, sort: "index", showProcesses: true }));
    internals.savePrefs({ pollMs: 1000, paused: false, sort: "index", showProcesses: true, minimal: true }, internals.MINIMAL_KEY_TAB);
    const back = JSON.parse(String(fakeLocalStorage.getItem(oldKey)));
    assertEqual(back.showProcesses, true, label + "：开精简把存储里的 showProcesses 改写了");
    assertEqual(internals.loadMinimal(internals.MINIMAL_KEY_TAB), true, label + "：精简没落到本位置键");
    // 关掉精简再落盘：进程表开关原值仍在（详细模式下进程表照旧出现，上面 detail 已证）
    internals.savePrefs({ pollMs: 1000, paused: false, sort: "index", showProcesses: true, minimal: false }, internals.MINIMAL_KEY_TAB);
    assertEqual(internals.loadMinimal(internals.MINIMAL_KEY_TAB), false, label + "：关精简没写回本位置键");
    assertEqual(JSON.parse(String(fakeLocalStorage.getItem(oldKey))).showProcesses, true, label + "：关精简时把 showProcesses 弄丢了");
  } finally {
    if (savedOld == null) fakeLocalStorage.removeItem(oldKey); else fakeLocalStorage.map.set(oldKey, savedOld);
    fakeLocalStorage.removeItem(internals.MINIMAL_KEY_TAB);
    fakeLocalStorage.removeItem(internals.MINIMAL_KEY_BOTTOM);
  }
  return true;
}

item("精简渲染：卡只留利用率、进程表不画、顶栏三小段藏、系统区两模式都在（真实 React）", () => {
  if (!reactImpl || !reactDomServer || typeof reactDomServer.renderToStaticMarkup !== "function") return SKIP;
  return minimalRenderAssertions((Component, props) => reactDomServer.renderToStaticMarkup(reactImpl.createElement(Component, props)), "REAL");
});
item("精简渲染：同上（MINI 自带渲染器）", () => {
  return usingMiniReact
    ? minimalRenderAssertions((Component, props) => miniRender(injectedReact.createElement(Component, props)), "MINI")
    : SKIP;
});

/**
 * 用户列渲染反查（要求 7）：表头含「用户」（en: User）；user:null 那格是 —（不空白、不 undefined）；
 * 被截断的用户名/进程名在单元格 title 里给全；表头顺序与列数不变。
 */
function userColRenderAssertions(render, label) {
  const tZh = makeT("zh");
  const tEn = makeT("en");
  const markup = render(internals.GpuPanel, { ...panelProps });
  includes(markup, ">" + tZh("colUser") + "<", label + "：中文表头没有「用户」列");
  assert(countOf(markup, SYS_NS + "-col-user") >= 5, label + "：-col-user 出现个数可疑（表头 + 每个进程行都该有）");
  assert(countOf(markup, 'class="' + SYS_NS + '-user"') >= 3, label + "：进程用户格 span 个数不足（夹具里有 3 个进程）");
  // user:null（夹具 pid 222）那一格显示 —，不许空白、不许 undefined / null 字样
  assert(/<span class="dsh-gpu-top-user">—<\/span>/.test(markup), label + "：user:null 的格子没有 —");
  assert(!/class="dsh-gpu-top-user">(undefined|null)<\/span>/.test(markup), label + "：用户格出现 undefined/null 字样");
  // 英文表头
  const enMarkup = render(internals.GpuPanel, { ...panelProps, t: tEn });
  includes(enMarkup, ">User<", label + "：英文表头没有 User 列");
  // 悬停 title 给全：超长用户名整名必须在 td 的 title 里；完整 cmdline 也必须在
  const longUser = "wangdongzhihan_extremely_long_login";
  const pt = render(internals.ProcessTable, {
    processes: [{ pid: 999, user: longUser, name: "python", cmdline: "/usr/bin/python train.py --slow", rssMiB: 1, uptimeS: 60, memMiB: 100 }],
    limit: 30,
    t: tZh,
    killState: {},
    allowKill: true,
    confirmPid: null,
    onRequest: () => {},
    onAsk: () => {},
    onCancel: () => {}
  });
  includes(pt, 'title="' + longUser + '"', label + "：超长用户名截断后 title 没给全名");
  includes(pt, 'title="/usr/bin/python train.py --slow"', label + "：进程名截断后 title 没给完整 cmdline");
  // 表头顺序与列数不许变（不新增/删除列）
  const heads = String(markup).match(/<th[^>]*>([^<]*)<\/th>/g) || [];
  assert(heads.length >= 6 && heads.length % 6 === 0, label + "：表头个数不是 6 的整数倍（列数变了）：" + heads.length);
  const firstTable = heads.slice(0, 6).map((th) => th.replace(/<[^>]*>/g, "")).join("|");
  assertEqual(firstTable, [tZh("colPid"), tZh("colUser"), tZh("colMem"), tZh("colName"), tZh("colUptime"), tZh("colKill")].join("|"), label + "：表头顺序/列名变了");
  return true;
}

item("用户列渲染：表头有用户/User、null 格是 —、截断有 title、列序不变（真实 React）", () => {
  if (!reactImpl || !reactDomServer || typeof reactDomServer.renderToStaticMarkup !== "function") return SKIP;
  return userColRenderAssertions((Component, props) => reactDomServer.renderToStaticMarkup(reactImpl.createElement(Component, props)), "REAL");
});
item("用户列渲染：同上（MINI 自带渲染器）", () => {
  return usingMiniReact
    ? userColRenderAssertions((Component, props) => miniRender(injectedReact.createElement(Component, props)), "MINI")
    : SKIP;
});

/**
 * 两个挂载位置各读各的精简键（要求 3）：假存储里只把页签那份设 true、底栏那份不设 →
 * 页签挂载渲染成精简（驱动/最后采样小字没了、精简复选框勾上），底栏挂载仍是详细（小字都在、复选框没勾），
 * 两份渲染必须不同。
 */
function minimalTwoMountsAssertions(render, label) {
  const t = makeT("zh");
  const tabKey = internals.MINIMAL_KEY_TAB;
  const bottomKey = internals.MINIMAL_KEY_BOTTOM;
  const savedTab = fakeLocalStorage.getItem(tabKey);
  const savedBottom = fakeLocalStorage.getItem(bottomKey);
  try {
    fakeLocalStorage.setItem(tabKey, "true");
    fakeLocalStorage.removeItem(bottomKey);
    const ctxLite = { locale: { getSnapshot: () => ({ active: "zh-CN" }) }, on: () => () => {} };
    const tabMarkup = render(internals.GpuTabBody, { ctx: ctxLite, useTabInfo: () => ({ tab: { visible: false, signal: undefined } }), minimalKey: tabKey });
    const bottomMarkup = render(internals.GpuBottomTab, { ctx: ctxLite, visible: true });
    assert(typeof tabMarkup === "string" && tabMarkup.length > 0, label + "：页签挂载渲染为空");
    assert(typeof bottomMarkup === "string" && bottomMarkup.length > 0, label + "：底栏挂载渲染为空");
    assert(tabMarkup !== bottomMarkup, label + "：页签(精简)与底栏(详细)渲染完全相同（精简没按挂载位置生效）");
    // 页签那份：精简生效（顶栏小字三段没了）
    assert(!tabMarkup.includes(t("driver")), label + "：页签那份没进精简（驱动小字还在）");
    assert(!tabMarkup.includes(t("lastSample")), label + "：页签那份没进精简（最后采样还在）");
    // 底栏那份：不受页签那份影响，仍是详细
    includes(bottomMarkup, t("driver"), label + "：底栏那份被页签的精简带跑了（驱动小字没了）");
    includes(bottomMarkup, t("lastSample"), label + "：底栏那份缺最后采样（不该被精简）");
    const inputsOf = (m) => String(m).match(/<input[^>]*type="checkbox"[^>]*/g) || [];
    assertEqual(inputsOf(tabMarkup).length, 3, label + "：页签挂载顶栏复选框个数");
    assertEqual(inputsOf(bottomMarkup).length, 3, label + "：底栏挂载顶栏复选框个数");
    assert(/checked/.test(inputsOf(tabMarkup)[1]), label + "：页签的精简复选框没勾上（存储 true 没读进来）");
    assert(!/checked/.test(inputsOf(bottomMarkup)[1]), label + "：底栏的精简复选框不该勾上（读了页签那份？）");
    return true;
  } finally {
    if (savedTab == null) fakeLocalStorage.removeItem(tabKey); else fakeLocalStorage.map.set(tabKey, savedTab);
    if (savedBottom == null) fakeLocalStorage.removeItem(bottomKey); else fakeLocalStorage.map.set(bottomKey, savedBottom);
  }
}

item("精简按位置各存各的：页签 true、底栏没设 → 页签精简、底栏详细（真实 React）", () => {
  if (!reactImpl || !reactDomServer || typeof reactDomServer.renderToStaticMarkup !== "function") return SKIP;
  return minimalTwoMountsAssertions((Component, props) => reactDomServer.renderToStaticMarkup(reactImpl.createElement(Component, props)), "REAL");
});
item("精简按位置各存各的：同上（MINI 自带渲染器）", () => {
  return usingMiniReact
    ? minimalTwoMountsAssertions((Component, props) => miniRender(injectedReact.createElement(Component, props)), "MINI")
    : SKIP;
});

/**
 * 平铺布局渲染反查（要求 3 / 6，组件树结构级，不只看文本）：
 * - CPU 卡、内存卡是 .cards 栅格的头两张直接子级，顺序 CPU → 内存 → GPU0…（不再是栅格外的兄弟横条）；
 * - CPU 卡小字含核数 / 负载 / 已开机，内存卡小字含可用内存；
 * - system 各字段全 null 的坏快照下两张系统卡仍渲染（有 —，不抛异常）。
 */
function tilingRenderAssertions(render, label) {
  const t = makeT("zh");
  const withSys = render(internals.GpuPanel, { ...panelProps, snapshot: sysMetaSnapshot });
  const cards = cardsOf(withSys);
  assertEqual(cards.length, 6, label + "：栅格直接子卡个数（期望 2 系统卡 + 4 显卡卡）");
  assertEqual(cards.map((c) => (c.sys ? "sys" : "gpu")).join(","), "sys,sys,gpu,gpu,gpu,gpu", label + "：栅格子卡顺序（应为 CPU 卡、内存卡、GPU0…）");
  const gridAt = String(withSys).indexOf('class="' + SYS_NS + '-cards"');
  assert(gridAt >= 0 && cards[0].at > gridAt && cards[1].at > gridAt, label + "：系统卡不在 -cards 栅格内（又被搬回栅格外当横条？）");
  includes(cards[0].text, ">CPU<", label + "：第一张栅格卡不是 CPU 卡");
  includes(cards[0].text, "16 核", label + "：CPU 卡小字缺核数");
  includes(cards[0].text, "负载 1.20 / 0.90 / 0.80", label + "：CPU 卡小字缺 1/5/15 分钟负载");
  includes(cards[0].text, t("up").split(" ")[0], label + "：CPU 卡小字缺已开机段");
  includes(cards[1].text, ">" + t("sysMem") + "<", label + "：第二张栅格卡不是内存卡");
  includes(cards[1].text, "可用 41.2 GB", label + "：内存卡小字缺可用内存");
  // 反查：栅格外裸 -sys 横条（class 恰为 "dsh-gpu-top-sys"）必须 0 处
  assertEqual(countOf(withSys, 'class="' + SYS_NS + '-sys"'), 0, label + "：还在渲染栅格外的裸 -sys 横条");
  // 坏快照（system 各字段全 null）：两张系统卡照旧渲染，值 —，不抛
  const nullCards = cardsOf(render(internals.GpuPanel, { ...panelProps, snapshot: sysNullSnapshot }));
  assertEqual(nullCards.length, 6, label + "：system 全 null 的坏快照下栅格子卡个数");
  assert(nullCards[0].sys && nullCards[1].sys, label + "：system 全 null 时系统卡没进栅格");
  includes(nullCards[0].text, ">—<", label + "：坏快照 CPU 卡没有 — 兜底");
  includes(nullCards[1].text, "— / — GB", label + "：坏快照内存卡没有 — 兜底");
  return true;
}

item("平铺布局渲染反查：系统卡进栅格、顺序与坏快照兜底（真实 React）", () => {
  if (!reactImpl || !reactDomServer || typeof reactDomServer.renderToStaticMarkup !== "function") return SKIP;
  return tilingRenderAssertions((Component, props) => reactDomServer.renderToStaticMarkup(reactImpl.createElement(Component, props)), "REAL");
});
item("平铺布局渲染反查：同上（MINI 自带渲染器）", () => {
  return usingMiniReact
    ? tilingRenderAssertions((Component, props) => miniRender(injectedReact.createElement(Component, props)), "MINI")
    : SKIP;
});

/**
 * 0.8.1 行结构与挂载反查（D4 / D5）：
 * - 带曲线的行（-row-curve 标记）DOM 里必须同时有 -spark 与 -meter 两个节点（CSS 二选一，不是 JS 二选一）；
 * - 精简行（-row-nos）不含标记类，条照旧；全局「每行一个标签/条/数值」成对，配合列数解析＝子元素数；
 * - 带进程表的卡挂 -card-hasproc（夹具里只有 gpus[0]/[1] 有进程）；精简或空进程列表不挂；系统卡永不挂。
 */
function rowStructureAssertions(render, label) {
  const curveCls = 'class="' + SYS_NS + "-row " + SYS_NS + '-row-curve"';
  const nosCls = 'class="' + SYS_NS + "-row " + SYS_NS + '-row-nos"';
  const detail = render(internals.GpuPanel, { ...panelProps, snapshot: sysSnapshot, prefs: { ...panelProps.prefs, minimal: false } });
  const lean = render(internals.GpuPanel, { ...panelProps, snapshot: sysSnapshot, prefs: { ...panelProps.prefs, minimal: true } });
  // 行数：详细 4 卡×4 行 + 系统区 2 行；精简只剩系统区 2 条曲线行 + 4 条精简行
  assertEqual(countOf(detail, curveCls), 18, label + "：详细模式带曲线行数（期望 4 卡×4 行＋系统区 2 行）");
  assertEqual(countOf(detail, nosCls), 0, label + "：详细模式出现精简行布局");
  assertEqual(countOf(lean, curveCls), 2, label + "：精简模式带曲线行数（只许系统区 2 条）");
  assertEqual(countOf(lean, nosCls), 4, label + "：精简模式精简行数（4 卡利用率行）");
  // D5：曲线与条两个节点同时在场——曲线数＝曲线行数；条数＝全部行数（精简行也有条）
  assertEqual(countOf(detail, 'class="' + SYS_NS + '-spark"'), countOf(detail, curveCls), label + "：曲线节点数≠带标记行数");
  assertEqual(countOf(detail, 'class="' + SYS_NS + '-meter"'), countOf(detail, curveCls) + countOf(detail, nosCls), label + "：详细模式不是每行都有 -meter（宽卡藏条靠 CSS，不靠不渲染）");
  assertEqual(countOf(lean, 'class="' + SYS_NS + '-spark"'), countOf(lean, curveCls), label + "：精简模式曲线节点数≠带标记行数");
  assertEqual(countOf(lean, 'class="' + SYS_NS + '-meter"'), countOf(lean, curveCls) + countOf(lean, nosCls), label + "：精简模式不是每行都有 -meter（窄卡藏曲线后必须有条顶上）");
  // bar-always 子元素顺序成对：带曲线的行里进度条排在曲线之前（条紧跟标签）；精简行必须有条、无曲线
  const curveRow = String(render(internals.GaugeRow, { label: "CPU", pct: 50, tone: "ok", value: "50%", spark: true, min: 0, max: 100, data: [10, 20, 30] }));
  const meterAt = curveRow.indexOf('class="' + SYS_NS + '-meter"');
  const sparkAt = curveRow.indexOf('class="' + SYS_NS + '-spark"');
  assert(meterAt >= 0 && sparkAt >= 0 && meterAt < sparkAt, label + "：带曲线的行里进度条没排在曲线之前（条要紧跟标签）");
  const nosRow = String(render(internals.GaugeRow, { label: "GPU", pct: 10, tone: "ok", value: "10%", spark: false }));
  assert(nosRow.indexOf('class="' + SYS_NS + '-spark"') < 0 && nosRow.indexOf('class="' + SYS_NS + '-meter"') >= 0, label + "：精简行没条或画了曲线（spark:false 只许少曲线、不许少条）");
  // 列数＝子元素数的成对（结构侧）：每行恰好一个标签与一个数值 → 标签/数值个数＝行数
  assertEqual(countOf(detail, 'class="' + SYS_NS + '-label"'), countOf(detail, curveCls) + countOf(detail, nosCls), label + "：每行一个标签的约定破了（行数与标签数不符）");
  assertEqual(countOf(detail, 'class="' + SYS_NS + '-val'), countOf(detail, curveCls) + countOf(detail, nosCls), label + "：每行数值的约定破了（行数与数值数不符）");
  // D4：-card-hasproc 挂载——详细且有进程（夹具 2/4）挂 2 张；空进程（另 2 张）不挂；精简全不挂；系统卡永不挂
  assertEqual(countOf(detail, 'class="' + SYS_NS + "-card " + SYS_NS + '-card-hasproc"'), 2, label + "：带进程表的卡挂 -card-hasproc 的张数（夹具 4 卡里 2 张有进程）");
  assertEqual(countOf(detail, 'class="' + SYS_NS + '-card"'), 2, label + "：空进程列表的卡也被挂了修饰类（应当保持裸 -card）");
  assertEqual(countOf(lean, 'class="' + SYS_NS + "-card " + SYS_NS + '-card-hasproc"'), 0, label + "：精简模式（showProcesses 仍为 true）也挂了 -card-hasproc");
  assertEqual(countOf(lean, 'class="' + SYS_NS + '-card"'), 4, label + "：精简模式裸卡块数");
  assertEqual(countOf(detail, SYS_CARD_CLS), 2, label + "：系统卡类名不该带 -card-hasproc（系统卡没有进程表）");
  assertEqual(countOf(lean, SYS_CARD_CLS), 2, label + "：精简模式系统卡类名同样不许挂 -card-hasproc");
  return true;
}

item("行结构与 -card-hasproc 挂载（0.8.1）：曲线行同时渲染条与曲线、挂载条件正反都验（真实 React）", () => {
  if (!reactImpl || !reactDomServer || typeof reactDomServer.renderToStaticMarkup !== "function") return SKIP;
  return rowStructureAssertions((Component, props) => reactDomServer.renderToStaticMarkup(reactImpl.createElement(Component, props)), "REAL");
});
item("行结构与 -card-hasproc 挂载（0.8.1）：同上（MINI 自带渲染器）", () => {
  return usingMiniReact
    ? rowStructureAssertions((Component, props) => miniRender(injectedReact.createElement(Component, props)), "MINI")
    : SKIP;
});

/**
 * proc-overflow 表格形状反查（正反成对）：
 * - 表头列数 == 每条普通进程行的格子数 == 确认条 colSpan（同一夹具三个数必须相等；
 *   窄卡里 CSS 把时长列整行同步藏掉一格，DOM 对齐关系不变、不会错位）；
 * - 时长列（表头＋格子）挂 -col-time 标记类；
 * - 时长文本同时存在于行的 title 里（窄卡藏列后悬停仍可见）。
 */
function tableShapeAssertions(render, label) {
  const t = makeT("zh");
  const procs = snapshot.gpus[1].processes; // 夹具：111 走确认条、222 普通行
  const markup = String(render(internals.ProcessTable, {
    processes: procs,
    limit: 30,
    t,
    killState: {},
    allowKill: true,
    confirmPid: 111,
    onRequest: () => {},
    onAsk: () => {},
    onCancel: () => {}
  }));
  const ths = (markup.match(/<th\b/g) || []).length;
  assertEqual(ths, 6, label + "：表头列数（含时长列六列）");
  let normalRows = 0;
  const confirmSpans = [];
  const trRe = /<tr\b[^>]*>[\s\S]*?<\/tr>/g;
  let m;
  while ((m = trRe.exec(markup))) {
    const row = m[0];
    if (row.includes(SYS_NS + "-confirmtrow") || row.includes(SYS_NS + "-sub")) {
      // 确认条与「更多 / 暂无进程」都是 colspan 行：跨度必须等于表头列数
      const cs = /[cC]ol[Ss]pan="(\d+)"/.exec(row);
      confirmSpans.push(cs ? Number(cs[1]) : NaN);
    } else if (row.includes("<td")) {
      // 只查带格子的行（thead 那一行没有 td，不参与三相等）
      assertEqual((row.match(/<td\b/g) || []).length, ths, label + "：某条普通行的格子数≠表头列数（藏列/ colspan 会错位）");
      normalRows++;
    }
  }
  assertEqual(normalRows, 1, label + "：夹具普通行数（111 确认、222 留普通行）");
  assertEqual(confirmSpans.join(","), "6", label + "：确认条 colSpan 应等于表头列数");
  // 时长列带标记类（表头一格＋普通行格子一格）；藏列靠它
  assertEqual(countOf(markup, SYS_NS + "-col-time"), 2, label + "：-col-time 标记个数（表头＋普通行时长格应为 2）");
  // 表头类名（宽卡紧凑的 DOM 侧）：必须按 <th> 切片计数——普通行里 td 也挂着 3 个 -num，按整串计数会误判。
  const thTags = String(markup).match(/<th\b[^>]*>[\s\S]*?<\/th>/g) || [];
  assertEqual(thTags.length, 6, label + "：表头元素个数（六列各一）");
  const clsOf = (th) => {
    const m = /^<th\b[^>]*class="([^"]*)"/.exec(th);
    return m ? m[1] : "";
  };
  assertEqual(thTags.filter((th) => clsOf(th).split(" ").indexOf(SYS_NS + "-num") >= 0).length, 3, label + "：数值列表头 -num 个数（PID / 显存 / 运行时长应恰 3 个）");
  assertEqual(clsOf(thTags[0]), SYS_NS + "-num", label + "：PID 表头类名");
  assertEqual(clsOf(thTags[2]), SYS_NS + "-num", label + "：显存表头类名");
  assertEqual(clsOf(thTags[3]), SYS_NS + "-col-name", label + "：进程名表头类名应恰为 -col-name（吸余量列，别多挂类）");
  assertEqual(clsOf(thTags[4]), SYS_NS + "-num " + SYS_NS + "-col-time", label + "：运行时长表头类名（-num 与 -col-time 两个都得在）");
  // 老约束反查：「用户」表头只带 -col-user（这一列任何档位都不许藏）；末列「结束」表头不带 -num（sticky 常驻只按 :last-child 走）
  assertEqual(clsOf(thTags[1]), SYS_NS + "-col-user", label + "：用户表头类名变了（-col-user 是唯一标记，不许顺带挂上对齐类）");
  assert(clsOf(thTags[5]).indexOf(SYS_NS + "-num") < 0, label + "：结束列表头挂了 -num（末列常驻规则按 :last-child 走，别加类）");
  // 时长文本在行 title 里（CSS 藏列后悬停可见）
  assert(new RegExp("<tr\\b[^>]*title=\"[^\"]*" + t("colUptime")).test(markup), label + "：进程行 title 里没有时长段");
  return true;
}

item("进程表形状与时长列 title（proc-overflow）：列数三相等＋标记＋title（真实 React）", () => {
  if (!reactImpl || !reactDomServer || typeof reactDomServer.renderToStaticMarkup !== "function") return SKIP;
  return tableShapeAssertions((Component, props) => reactDomServer.renderToStaticMarkup(reactImpl.createElement(Component, props)), "REAL");
});
item("进程表形状与时长列 title（proc-overflow）：同上（MINI 自带渲染器）", () => {
  return usingMiniReact
    ? tableShapeAssertions((Component, props) => miniRender(injectedReact.createElement(Component, props)), "MINI")
    : SKIP;
});

// ------------------------------------------------ 5b. 底栏包装组件与轮询门

/**
 * 极简 hooks 运行时：useState / useRef / useMemo / useEffect 语义对齐 React
 * （deps 用 Object.is 逐项比较；deps 变化才先跑旧 cleanup 再跑新 effect），
 * createElement 与 MINI 同款。组件是我方代码、hook 语义是本脚本复刻（与 MINI 渲染项同性质）。
 * __unmount 里 cleanup 抛错会直接冒泡成 FAIL —— 这正是我们要的（兜底路径不许抛）。
 */
function makeHooksReact() {
  const sameDeps = (a, b) => {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => Object.is(v, b[i]));
  };
  let cur = null;
  const react = {
    createElement(type, config, ...children) {
      const props = {};
      if (config) {
        for (const key of Object.keys(config)) {
          if (key !== "key" && key !== "ref") props[key] = config[key];
        }
      }
      const kids = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true);
      if (kids.length) props.children = props.children == null ? kids : [].concat(props.children, kids);
      return { $$mini: true, type, props, key: config && config.key != null ? config.key : null };
    },
    useState(init) {
      const i = cur.index++;
      if (!(i in cur.slots)) cur.slots[i] = { state: typeof init === "function" ? init() : init };
      const slot = cur.slots[i];
      return [slot.state, (next) => {
        slot.state = typeof next === "function" ? next(slot.state) : next;
      }];
    },
    useRef(init) {
      const i = cur.index++;
      if (!(i in cur.slots)) cur.slots[i] = { refObj: { current: init === undefined ? null : init } };
      return cur.slots[i].refObj;
    },
    useMemo(fn, deps) {
      const i = cur.index++;
      const prev = cur.slots[i];
      if (!prev || !sameDeps(prev.deps, deps)) cur.slots[i] = { deps, value: fn() };
      return cur.slots[i].value;
    },
    useEffect(fn, deps) {
      const i = cur.index++;
      const prev = cur.slots[i];
      if (!prev || !sameDeps(prev.deps, deps)) {
        const slot = { deps, cleanup: null };
        cur.pending.push({ slot, oldCleanup: prev && typeof prev.cleanup === "function" ? prev.cleanup : null, fn });
        cur.slots[i] = slot;
      }
    },
    useLayoutEffect(fn, deps) {
      react.useEffect(fn, deps);
    },
    /** 开始一次渲染：slots 是该组件实例跨渲染存活的槽位对象（首渲染传 {}）。 */
    __begin(slots) {
      cur = { slots, index: 0, pending: [] };
    },
    /** 渲染结束：先跑旧 cleanup 再跑新 effect（与 React 提交顺序一致）。 */
    __commit() {
      const list = cur.pending;
      cur.pending = [];
      for (const p of list) {
        if (p.oldCleanup) p.oldCleanup();
        const cleanup = p.fn();
        p.slot.cleanup = typeof cleanup === "function" ? cleanup : null;
      }
    },
    /** 模拟卸载：把该实例所有 effect cleanup 跑一遍，抛错直接冒泡。 */
    __unmount(slots) {
      for (const key of Object.keys(slots)) {
        const slot = slots[key];
        if (slot && typeof slot.cleanup === "function") {
          slot.cleanup();
          slot.cleanup = null;
        }
      }
    }
  };
  return react;
}

const hooksReact = makeHooksReact();
let hooksInternals = null;
let hooksFetchCount = 0;
let hooksFetch;
item("第二份装载：用自带 hooks 运行时再实例化一个 client.js（供包装组件断言）", () => {
  const src = readFileSync(clientPath, "utf8");
  let def = null;
  const windowShim = {
    __ModuleLoader__: {
      load(d) {
        def = d;
      }
    }
  };
  new Function("window", "document", "localStorage", "fetch", src)(
    windowShim,
    fakeDocument,
    fakeLocalStorage,
    (...args) => {
      hooksFetchCount++;
      if (hooksFetch) return hooksFetch(...args);
      return new Promise(() => {}); // 永挂起：只数次数，不推进后续逻辑
    }
  );
  assert(def && typeof def.factory === "function", "第二份没有注册 factory");
  const ex = def.factory((name) => {
    assertEqual(name, "react", "第二份多 require 了模块");
    return hooksReact;
  });
  hooksInternals = ex.__internals;
  assert(hooksInternals && typeof hooksInternals.GpuBottomTab === "function", "第二份缺 __internals.GpuBottomTab");
  assert(typeof hooksInternals.GpuTabBody === "function", "第二份缺 __internals.GpuTabBody");
  return true;
});

const bottomCtx = {
  locale: { getSnapshot: () => ({ active: "zh-CN", locales: [], revision: 1 }) },
  on: () => () => {}
};

/** 渲染一次 GpuBottomTab（不套真实 React，直接当函数跑），返回它产出的元素。 */
function renderBottomTab(slots, visible) {
  hooksReact.__begin(slots);
  const el = hooksInternals.GpuBottomTab({ ctx: bottomCtx, visible });
  hooksReact.__commit();
  return el;
}

item("底栏包装：visible 跟随 props、不带 signal；同 visible 下 useTabInfo 引用不变（防轮询重启）", () => {
  assert(hooksInternals != null, "第二份未装载");
  const slots = {};
  const elA = renderBottomTab(slots, true);
  assertEqual(elA.type, hooksInternals.GpuTabBody, "包装渲染的不是 GpuTabBody 本身");
  const useInfoA = elA.props.useTabInfo;
  assertEqual(typeof useInfoA, "function", "useTabInfo 应为函数");
  assertEqual(elA.props.ctx, bottomCtx, "ctx 没透传");
  const infoA = useInfoA();
  assertEqual(infoA.tab.visible, true, "visible=true 没透传进 useTabInfo()");
  assertEqual(infoA.tab.signal, undefined, "better-sidebar 不给 signal，包装也不许造一个每次都变的");

  const elB = renderBottomTab(slots, true);
  assert(elB.props.useTabInfo === useInfoA, "同一 visible 连渲两次，useTabInfo 引用变了（轮询会被反复重启）");
  assertEqual(elB.props.useTabInfo().tab.visible, true, "重渲染后 visible 值不对");

  const elC = renderBottomTab(slots, false);
  assert(elC.props.useTabInfo !== useInfoA, "visible 变了 useTabInfo 应换新引用");
  assertEqual(elC.props.useTabInfo().tab.visible, false, "visible=false 没透传进 useTabInfo()");
  // 再切回 true：新引用、新值，不能停留在旧的 false
  const elD = renderBottomTab(slots, true);
  assertEqual(elD.props.useTabInfo().tab.visible, true, "切回 true 后 info 还停在旧值");
  return true;
});

item("底栏包装→GpuTabBody：hidden 不轮询；visible 立即一发+排一个定时器；翻 hidden 即停；卸载即停（无 signal 兜底不抛）", () => {
  assert(hooksInternals != null, "第二份未装载");
  const wrapperSlots = {};
  const hiddenInfo = renderBottomTab(wrapperSlots, false).props.useTabInfo;
  const visibleInfo = renderBottomTab(wrapperSlots, true).props.useTabInfo;
  assert(hiddenInfo !== visibleInfo, "visible 翻转后包装应换 useTabInfo 引用");

  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let timerCount = 0;
  try {
    // GpuTabBody 的定时器走全局：只在这几次渲染期间换成计数替身，finally 恢复。
    globalThis.setTimeout = (fn, ms) => {
      if (typeof ms !== "number" || ms < 200) throw new Error("轮询间隔可疑：" + JSON.stringify(ms));
      timerCount++;
      return 0;
    };
    globalThis.clearTimeout = () => {};

    const bodySlots = {};
    // ① hidden：不许取数、不许排定时器
    hooksFetchCount = 0;
    timerCount = 0;
    hooksReact.__begin(bodySlots);
    hooksInternals.GpuTabBody({ ctx: bottomCtx, useTabInfo: hiddenInfo });
    hooksReact.__commit();
    assertEqual(hooksFetchCount, 0, "visible=false 竟发起了取数请求");
    assertEqual(timerCount, 0, "visible=false 竟排了轮询定时器");

    // ② visible：立即一发 snapshot + 排一个重复定时器
    hooksFetchCount = 0;
    timerCount = 0;
    hooksReact.__begin(bodySlots);
    hooksInternals.GpuTabBody({ ctx: bottomCtx, useTabInfo: visibleInfo });
    hooksReact.__commit();
    assertEqual(hooksFetchCount, 1, "visible=true 没有立即取一次快照");
    assertEqual(timerCount, 1, "visible=true 没有安排刷新定时器");

    // ③ 同值重渲染（换了包装实例、引用不同但 visible/signal 值相同）：effect 不许重跑
    const freshVisibleInfo = renderBottomTab({}, true).props.useTabInfo;
    assert(freshVisibleInfo !== visibleInfo, "夹具失效：两个包装引用相同");
    hooksFetchCount = 0;
    timerCount = 0;
    hooksReact.__begin(bodySlots);
    hooksInternals.GpuTabBody({ ctx: bottomCtx, useTabInfo: freshVisibleInfo });
    hooksReact.__commit();
    assertEqual(hooksFetchCount, 0, "同值重渲染重启了轮询取数");
    assertEqual(timerCount, 0, "同值重渲染重启了轮询定时器");

    // ④ 翻回 hidden：旧定时器被 clear（cleanup 不抛），新 effect 直接返回，不再取数
    hooksFetchCount = 0;
    timerCount = 0;
    hooksReact.__begin(bodySlots);
    hooksInternals.GpuTabBody({ ctx: bottomCtx, useTabInfo: hiddenInfo });
    hooksReact.__commit();
    assertEqual(hooksFetchCount, 0, "visible 翻 false 后仍发起取数");
    assertEqual(timerCount, 0, "visible 翻 false 后又排了定时器");

    // ⑤ 卸载：signal 是兜底自建的 AbortController，cleanup 必须安全跑完（抛错会直接 FAIL）
    hooksReact.__unmount(bodySlots);
    return true;
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});

const remoteSample = {
  ok: true, backend: "ssh+nvidia-smi", host: "5995wx", ts: 100,
  config: { showProcesses: false, maxProcesses: 0, allowKill: false }, // 0.9.2 实际下发的上限
  gpus: [{ index: 0, name: "GPU 0", utilPct: 83, processes: [{ pid: 123456, name: "train", user: "tester", memMiB: 128 }] }]
};
const remoteMarkup = (sample, minimal, showProcesses = true) => {
  const props = { ...panelProps, snapshot: sample, prefs: { ...panelProps.prefs, minimal, showProcesses } };
  return renderElement(injectedReact.createElement(internals.GpuPanel, props));
};
item("换主机后区分暂停、首次失败重试和正常读取", () => {
  for (const [paused, failures, key] of [[true, 1, "pausedEmpty"], [false, 1, "retrying"], [false, 0, "loading"]]) {
    const markup = renderElement(injectedReact.createElement(internals.GpuPanel, { snapshot: null, prefs: { paused }, failures, t: k => k }));
    includes(markup, `>${key}<`, "首帧提示错误");
  }
  return true;
});
item("旧远程快照虽报上限零，非空进程仍可见", () => {
  const markup = remoteMarkup(remoteSample, false);
  includes(markup, ">123456<", "旧远程进程被裁空");
  includes(markup, ">tester<", "远程用户名丢失");
  assertEqual(killButtons(markup).length, 0, "旧远程出现结束按钮");
  return true;
});
item("远程精简保留使用率和勾选的进程；即使误传可结束也只读", () => {
  const sample = { ...remoteSample, config: { maxProcesses: 30, showProcesses: true, allowKill: true } };
  for (const minimal of [false, true]) {
    const markup = remoteMarkup(sample, minimal);
    includes(markup, ">83%<", "远程使用率丢失");
    includes(markup, ">123456<", "远程进程丢失");
    assertEqual(killButtons(markup).length, 0, "远程出现结束按钮");
    assert(!remoteMarkup(sample, minimal, false).includes(">123456<"), "关闭进程表仍有进程");
  }
  return true;
});

// 让本机取数一直未完成，切换远程应立即请求，不等旧轮询结束。
const switchError = await (async () => {
  const slots = {}, calls = [];
  const render = () => {
    hooksReact.__begin(slots);
    const el = hooksInternals.GpuTabBody({ ctx: bottomCtx, sessionId: "switch", useTabInfo: () => ({ tab: { visible: true } }) });
    hooksReact.__commit();
    return el.props.children;
  };
  hooksFetch = (url, opts) => new Promise(resolve => calls.push({ url, opts, resolve }));
  try {
    render()[0].props.setHostAlias("5995wx");
    render();
    assertEqual(calls.length, 2, "切换远程后被本机取数阻塞");
    assert(calls[0].opts.signal.aborted, "本机取数未取消");
    includes(calls[1].url, "/proxy/3080/dsh-gpu-top/remote-snapshot?host=5995wx&pollMs=", "远程地址不对");
    calls[1].resolve({ ok: true, json: async () => remoteSample });
    await new Promise(resolve => setImmediate(resolve));
    calls[0].resolve({ ok: true, json: async () => snapshot });
    await new Promise(resolve => setImmediate(resolve));
    const panel = render().at(-1).props;
    includes(remoteMarkup(panel.snapshot, true), ">83%<", "旧请求覆盖了远程使用率");
    void panel.onKillRequest(123456, "term");
    assertEqual(calls.length, 2, "远程 PID 被发往本机结束接口");
  } catch (error) { return error; }
  finally {
    hooksReact.__unmount(slots);
    hooksFetch = null;
    fakeLocalStorage.removeItem("dsh-gpu-top:host:switch");
  }
})();
item("切换远程不受本机取数阻塞，迟到结果不覆盖，结束请求被拦截", () => {
  if (switchError) throw switchError;
  return true;
});

/** 用假时钟推进真正的 GpuTabBody effect，不等墙钟、不访问网络。 */
async function checkRemotePolling(run) {
  const slots = {}, calls = [], timers = new Map();
  const tab = new AbortController();
  const sessionId = "remote-poll-behavior";
  const hostKey = "dsh-gpu-top:host:" + sessionId;
  const prefsKey = "dsh-gpu-top:prefs";
  const minimalKey = "dsh-gpu-top:minimal.tab";
  const keys = [hostKey, prefsKey, minimalKey];
  const oldValues = keys.map((key) => fakeLocalStorage.getItem(key));
  const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout, realNow = Date.now;
  let now = 10000, nextId = 0;
  const advance = (ms) => {
    const target = now + ms;
    for (;;) {
      const next = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next;
      timers.delete(id);
      now = timer.at;
      timer.fn();
    }
    now = target;
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const reply = async (data, call = calls.at(-1)) => {
    call.resolve({ ok: true, json: async () => data });
    await settle();
  };
  const render = () => {
    hooksReact.__begin(slots);
    const el = hooksInternals.GpuTabBody({ ctx: bottomCtx, sessionId, useTabInfo: () => ({ tab: { visible: true, signal: tab.signal } }) });
    hooksReact.__commit();
    return { bar: el.props.children[0].props, panel: el.props.children.at(-1).props };
  };
  try {
    fakeLocalStorage.setItem(hostKey, "server one");
    fakeLocalStorage.setItem(prefsKey, JSON.stringify({ pollMs: 500, paused: false }));
    fakeLocalStorage.removeItem(minimalKey);
    Date.now = () => now;
    globalThis.setTimeout = (fn, ms) => {
      const id = ++nextId;
      timers.set(id, { fn, at: now + ms });
      return id;
    };
    globalThis.clearTimeout = (id) => timers.delete(id);
    hooksFetch = (url, opts) => new Promise((resolve, reject) => calls.push({ url, opts, resolve, reject }));
    await run({ calls, timers, tab, advance, settle, reply, render });
  } catch (error) {
    return error;
  } finally {
    hooksReact.__unmount(slots);
    hooksFetch = null;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    Date.now = realNow;
    keys.forEach((key, i) => oldValues[i] == null ? fakeLocalStorage.removeItem(key) : fakeLocalStorage.setItem(key, oldValues[i]));
  }
}

const renderedPollingPanel = (panel, minimal) => renderElement(injectedReact.createElement(internals.GpuPanel, {
  ...panel, prefs: { ...panel.prefs, minimal }
}));
const streamSample = {
  ...remoteSample,
  driver: "550.54.14", cuda: "12.4", system: { cpuPct: 14, memUsedMiB: 256, memTotalMiB: 1024 },
  gpus: [{ ...remoteSample.gpus[0], name: "NVIDIA RTX A6000" }]
};
const streamPollingError = await checkRemotePolling(async ({ calls, timers, tab, advance, settle, reply, render }) => {
  render();
  assertEqual(calls.length, 1, "远程首帧没立即请求");
  assertEqual(calls[0].url, "https://example.com/proxy/3080/dsh-gpu-top/remote-snapshot?host=server%20one&pollMs=500", "没有发送当前刷新间隔或主机没编码");
  advance(100);
  await reply(streamSample);
  let { bar, panel } = render();
  const barMarkup = renderElement(injectedReact.createElement(internals.ControlBar, bar));
  includes(barMarkup, "550.54.14", "驱动没用快照字段");
  includes(barMarkup, "CUDA 12.4", "CUDA 没用快照字段");
  for (const minimal of [false, true]) {
    includes(renderedPollingPanel(panel, minimal), "NVIDIA RTX A6000", "未显示快照里的真实型号");
  }
  const checkHistory = (util, cpu) => {
    const history = render().panel.history;
    assertEqual(JSON.stringify(history["#0"].util), JSON.stringify(util), "GPU 曲线点不对");
    assertEqual(JSON.stringify(history[internals.SYS_KEY].cpu), JSON.stringify(cpu), "CPU 曲线点不对");
  };
  checkHistory([83], [14]);
  advance(399);
  assertEqual(calls.length, 1, "正常刷新提前发请求");
  advance(1);
  assertEqual(calls.length, 2, "正常刷新从响应收到算，额外叠加了网络延迟");
  await reply({ ...streamSample });
  checkHistory([83], [14]);
  advance(500);
  advance(100);
  await reply({ ...streamSample, ts: 101, stale: true, retryAfterMs: 2400 });
  checkHistory([83], [14]);
  for (const minimal of [false, true]) {
    const html = renderedPollingPanel(render().panel, minimal);
    includes(html, "上次数据已过期", "过期快照没提示");
    const top = render().bar;
    includes(renderElement(injectedReact.createElement(internals.ControlBar, { ...top, prefs: { ...top.prefs, minimal } })), " · 已过期", "下方卡片滚动时顶栏缺少过期标记");
    includes(html, "自动重试间隔：2.4 秒", "没有展示后端建议的等待时间");
    includes(html, ">83%<", "没保留过期快照供查看");
  }
  ({ bar } = render());
  bar.setPrefs({ ...bar.prefs, paused: true });
  ({ bar, panel } = render());
  assertEqual(timers.size, 0, "暂停后退避定时器仍在");
  includes(renderedPollingPanel(panel, true), "已暂停重试", "暂停后仍提示马上重试");
  advance(500);
  bar.setPrefs({ ...bar.prefs, paused: false, pollMs: 2000 });
  render();
  advance(1899);
  assertEqual(calls.length, 3, "暂停/改间隔后提前跳过服务端退避");
  advance(1);
  assertEqual(calls.length, 4, "退避结束后没发请求");
  assertEqual(new URL(calls[3].url).searchParams.get("pollMs"), "2000", "调整刷新间隔后 URL 没更新");
  await reply({ ok: false, reason: "远程尚未准备好", retryAfterMs: 3500, ts: 999 });
  assertEqual(render().panel.snapshot.ts, 101, "错误响应的时间替换了最后采样时间");
  for (const minimal of [false, true]) {
    const html = renderedPollingPanel(render().panel, minimal);
    includes(html, "上次数据已过期", "无数据响应掩盖过期状态");
    includes(html, "远程尚未准备好", "没有展示后端原因");
    includes(html, "自动重试间隔：3.5 秒", "无数据响应没有按后端建议重试");
  }
  advance(3499);
  assertEqual(calls.length, 4, "无数据时提前重试");
  advance(1);
  assertEqual(calls.length, 5, "无数据时没有按时重试");
  calls[4].reject(new Error("network down"));
  await settle();
  for (const minimal of [false, true]) {
    const html = renderedPollingPanel(render().panel, minimal);
    includes(html, "上次数据已过期", "网络失败掩盖了过期状态");
    includes(html, "连不上宿主路由", "网络错误没有明确提示");
    includes(html, "自动重试间隔：2 秒", "网络错误没按刷新间隔重试");
  }
  checkHistory([83], [14]);
  advance(2000);
  assertEqual(calls.length, 6, "网络失败后没有重试");
  await reply({ ...streamSample, ts: 102, processesUnavailable: true });
  checkHistory([83, 83], [14, 14]);
  for (const minimal of [false, true]) {
    const html = renderedPollingPanel(render().panel, minimal);
    includes(html, "暂时读不到远程进程列表", "进程不可用没有明确提示");
    includes(html, ">83%<", "进程不可用不应影响 GPU 核心指标");
    assert(!html.includes("上次数据已过期"), "恢复后仍提示过期");
    assert(!html.includes("123456") && !html.includes("没有占用显存的进程"), "查询失败被画成了正常进程表");
  }
  advance(2000);
  assertEqual(calls.length, 7, "恢复后刷新没继续");
  tab.abort();
  assert(calls[6].opts.signal.aborted, "关页签没取消在途请求");
  assertEqual(timers.size, 0, "关页签没清掉请求超时计时器");
  await reply({ ...streamSample, ts: 103 });
  assertEqual(timers.size, 0, "关页签后迟到响应重新排了请求");
  checkHistory([83, 83], [14, 14]);
});
item("远程轮询：间隔、去重、过期、服务端退避、暂停、网络失败、恢复和关页签", () => {
  if (streamPollingError) throw streamPollingError;
  return true;
});

const noSampleError = await checkRemotePolling(async ({ calls, timers, advance, settle, reply, render }) => {
  render();
  await reply({ ok: false, reason: "未收到首帧", retryAfterMs: 8000, ts: 999 });
  const { bar, panel } = render();
  for (const minimal of [false, true]) {
    const html = renderedPollingPanel(panel, minimal);
    includes(html, "未收到首帧", "首帧还没拿到时未显示原因");
    includes(html, "自动重试间隔：8 秒", "首帧重试没有提示等待时间");
    assert(!html.includes("上次数据已过期"), "从没拿到数据却提示上次数据过期");
  }
  bar.setHostAlias("other");
  const switched = render();
  assertEqual(calls.length, 2, "切换主机被旧主机的退避阻塞");
  assertEqual(timers.size, 1, "切换主机没清掉旧主机退避（只剩新请求的超时）");
  assertEqual(switched.panel.snapshot, null, "切换主机没清空旧快照");
  assertEqual(switched.panel.remoteIssue, null, "切换主机没清空旧提示");
  advance(60000);
  assertEqual(calls.length, 2, "退避中的旧主机切走后仍发请求");
  assert(!calls[1].opts.signal.aborted, "首次尝试和回退都慢时，新主机的请求提前超时");
  calls[1].resolve({ ok: false, status: 400, json: async () => ({ ok: false, reason: "未知 SSH Host 别名。" }) });
  await settle();
  for (const minimal of [false, true]) {
    const html = renderedPollingPanel(render().panel, minimal);
    includes(html, "未知 SSH Host 别名。", "没有展示 400 的明确原因");
    assert(!html.includes("连不上宿主路由"), "把远程别名失效误报为宿主不可达");
  }
});
item("远程首帧：无数据只报原因和重试；切主机立刻取数，给回退留时并展示未知别名错误", () => {
  if (noSampleError) throw noSampleError;
  return true;
});

// ------------------------------ 自检自身防复发：定义了却从不调用的检查函数（假绿的根源）

/** 去掉注释与字符串内容：注释掉的调用、说明文字里的名字都不算真调用。 */
function stripCommentsAndStrings(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && d === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < n) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === c) {
          i++;
          break;
        }
        i++;
      }
      out += '""';
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** 找出源码里定义了、但一次都没被调用的 *Assertions 函数（注释掉的调用不算）。 */
function scanUncalledAssertions(src) {
  const code = stripCommentsAndStrings(src);
  const names = [];
  const defRe = /\bfunction\s+([A-Za-z0-9_]*Assertions)\s*\(/g;
  let match;
  while ((match = defRe.exec(code))) {
    if (names.indexOf(match[1]) < 0) names.push(match[1]);
  }
  const uncalled = [];
  for (const name of names) {
    const allRe = new RegExp("\\b" + name + "\\s*\\(", "g");
    const defOnly = new RegExp("\\bfunction\\s+" + name + "\\s*\\(", "g");
    let total = 0;
    while (allRe.exec(code)) total++;
    let defs = 0;
    while (defOnly.exec(code)) defs++;
    if (total - defs === 0) uncalled.push(name);
  }
  return uncalled;
}

item("自检自检：先证明「定义了不调用」会被抓到", () => {
  // 夹具里的函数名用拼接写，免得这段源码本身被扫到
  const ghost = "ghost" + "Assertions";
  const real = "real" + "Assertions";
  const bad = "function " + ghost + "(){ return true; } function " + real + "(){ return true; } " + real + "();";
  assertEqual(scanUncalledAssertions(bad).join(","), ghost, "夹具：没抓到定义了不调用的检查函数");
  const good = "function " + real + "(){ return true; } function wrap(){ " + real + "(null, \"x\"); }";
  assertEqual(scanUncalledAssertions(good).length, 0, "夹具：把正确写法误报了");
  // 调用被注释掉 / 只在说明文字里提一句，都算「没调用」
  const commented = "function " + ghost + "(){ return true; } // " + ghost + "();";
  assertEqual(scanUncalledAssertions(commented).join(","), ghost, "夹具：注释掉的调用被当成了真调用");
  const mentioned = "function " + ghost + "(){ return true; } var s = \"" + ghost + "()\";";
  assertEqual(scanUncalledAssertions(mentioned).join(","), ghost, "夹具：字符串里提一句被当成了真调用");
  return true;
});
item("自检自检：本文件里每个 *Assertions 函数都真的被调用", () => {
  const src = readFileSync(fileURLToPath(import.meta.url), "utf8");
  const uncalled = scanUncalledAssertions(src);
  assert(uncalled.length === 0, "定义了但一次没调用（等于没验）：" + uncalled.join(", "));
  return true;
});

item("真实 React 缺失时按 SKIP 记录（不伪造 PASS）", () => {
  if (reactImpl && reactDomServer) return SKIP;
  console.log("      ↳ 说明：本机没有安装 react / react-dom，上面 REAL 渲染项已标 SKIP；MINI 项验证组件树结构。");
  return true;
});

// ---------------------------------------------------------------- 6. 纯函数

console.log("== 6. 纯函数 ==");
item("shouldPoll 三组合", () => {
  assertEqual(internals.shouldPoll({ visible: true, paused: false }), true, "visible+未暂停");
  assertEqual(internals.shouldPoll({ visible: false, paused: false }), false, "不可见");
  assertEqual(internals.shouldPoll({ visible: true, paused: true }), false, "已暂停");
  assertEqual(internals.shouldPoll({ visible: false, paused: true }), false, "不可见+暂停");
  assertEqual(internals.shouldPoll(undefined), false, "缺参数");
  return true;
});
item("tone 上色阈值", () => {
  assertEqual(internals.tone("temp", 90), "hot", "温度 90");
  assertEqual(internals.tone("temp", 80), "hot", "温度 80");
  assertEqual(internals.tone("temp", 79), "warm", "温度 79");
  assertEqual(internals.tone("temp", 64), "ok", "温度 64");
  assertEqual(internals.tone("mem", 95), "hot", "显存 95");
  assertEqual(internals.tone("mem", 80), "warm", "显存 80");
  assertEqual(internals.tone("mem", 20), "ok", "显存 20");
  assertEqual(internals.tone("util", 90), "hot", "利用率 90");
  assertEqual(internals.tone("util", 70), "warm", "利用率 70");
  assertEqual(internals.tone("util", 8), "ok", "利用率 8");
  assertEqual(internals.tone("temp", null), "na", "温度 null");
  assertEqual(internals.tone("power", undefined), "na", "功耗 undefined");
  return true;
});
item("toneVar：hot=红 / warm=黄 / ok=绿", () => {
  const toneVar = internals.toneVar;
  assert(typeof toneVar === "function", "缺 toneVar");
  includes(toneVar(internals.tone("temp", 90)), "--dsw-alias-state-error-primary", "hot 不是红");
  includes(toneVar(internals.tone("temp", 75)), "--dsw-static-amber-400", "warm 不是黄");
  includes(toneVar(internals.tone("temp", 40)), "--dsw-static-green-400", "ok 不是绿");
  return true;
});
item("tone(ratio) 系统占用比阈值", () => {
  assertEqual(internals.tone("ratio", 90), "hot", "90");
  assertEqual(internals.tone("ratio", 86), "hot", "86");
  assertEqual(internals.tone("ratio", 85), "warm", "85（边界应算 warm）");
  assertEqual(internals.tone("ratio", 70), "warm", "70");
  assertEqual(internals.tone("ratio", 66), "warm", "66");
  assertEqual(internals.tone("ratio", 65), "ok", "65（边界应算 ok）");
  assertEqual(internals.tone("ratio", 10), "ok", "10");
  assertEqual(internals.tone("ratio", null), "na", "null");
  assertEqual(internals.tone("ratio", undefined), "na", "undefined");
  return true;
});
item("系统格式化：fmtPct1 / fmtLoad / ratioOf", () => {
  assertEqual(internals.fmtPct1(12.3), "12.3%", "fmtPct1(12.3)");
  assertEqual(internals.fmtPct1(0), "0.0%", "fmtPct1(0)");
  assertEqual(internals.fmtPct1(null), "—", "fmtPct1(null)");
  assertEqual(internals.fmtLoad(1.2), "1.20", "fmtLoad(1.2)");
  assertEqual(internals.fmtLoad(0), "0.00", "fmtLoad(0)");
  assertEqual(internals.fmtLoad(null), "—", "fmtLoad(null)");
  assertEqual(Math.round(internals.ratioOf(16794, 64306)), 26, "ratioOf(16794,64306)");
  assertEqual(internals.ratioOf(5, 0), null, "total=0 应算 null");
  assertEqual(internals.ratioOf(null, 64306), null, "used=null 应算 null");
  assertEqual(internals.ratioOf(99999, 100), 100, "超界应夹到 100");
  return true;
});
item("历史缓冲：换卡只清 GPU 序列、保留 __sys（选定行为）", () => {
  const histRef = { current: {} };
  const keyRef = { current: "" };
  const SYS = internals.SYS_KEY;
  internals.pushHistory(histRef, keyRef, sysSnapshot);
  assertEqual(Object.keys(histRef.current).sort().join(","), "#0,#1,#2,#3," + SYS, "第一轮缓冲键");
  assertEqual(histRef.current[SYS].cpu.length, 1, "CPU 序列点数");
  assertEqual(histRef.current[SYS].mem.length, 1, "内存序列点数");
  // 卡号集合变了：走掉的卡清掉，系统序列必须留着继续累加
  internals.pushHistory(histRef, keyRef, { ...sysSnapshot, gpus: sysSnapshot.gpus.slice(0, 2) });
  internals.pushHistory(histRef, keyRef, { ...sysSnapshot, gpus: sysSnapshot.gpus.slice(0, 2) });
  assertEqual(Object.keys(histRef.current).sort().join(","), "#0,#1," + SYS, "换卡后缓冲键（应清 #2/#3、留 __sys）");
  assertEqual(histRef.current[SYS].cpu.length, 3, "换卡后 CPU 序列点数（__sys 被误清了）");
  // 换卡那一轮先清后推，所以两推之后 GPU 序列重新计数到 2（不是旧的 4 点）
  assertEqual(histRef.current["#0"].util.length, 2, "换卡后 GPU 序列应重新计数（期望 2）");
  assert(histRef.current["#3"] === undefined, "换卡后走掉的卡 #3 还留在缓冲里");
  // 上限 60 点
  for (let i = 0; i < 70; i++) internals.pushHistory(histRef, keyRef, sysSnapshot);
  assertEqual(histRef.current[SYS].cpu.length, 60, "CPU 序列上限不是 60");
  assertEqual(histRef.current[SYS].mem.length, 60, "内存序列上限不是 60");
  assertEqual(histRef.current["#0"].util.length, 60, "GPU 序列上限不是 60");
  // 老快照没有 system：不建 __sys
  const h2 = { current: {} };
  const k2 = { current: "" };
  internals.pushHistory(h2, k2, snapshot);
  assertEqual(h2.current[SYS], undefined, "没有 system 却也建了 __sys");
  assertEqual(Object.keys(h2.current).length, 4, "老快照 GPU 序列键数");
  return true;
});
item("fmtUptime 单位来自字典 + uptimeSecondsOf 护栏", () => {
  // 中文长式 / 英文短式，单位都来自字典。空 lang 与 makeT 同规则（走英文），
  // 否则会出现「up 3 天 4 小时」这种半中半英的串。
  assertEqual(internals.fmtUptime(276000), "3d 4h", "缺省 lang（与 makeT 一致走英文）");
  assertEqual(internals.fmtUptime(276000, ""), "3d 4h", "空 lang（与 makeT 一致走英文）");
  assertEqual(internals.fmtUptime(276000, "zh"), "3 天 4 小时", "zh");
  assertEqual(internals.fmtUptime(276000, "zh-CN"), "3 天 4 小时", "zh-CN");
  assertEqual(internals.fmtUptime(276000, "en-US"), "3d 4h", "en-US");
  assertEqual(internals.fmtUptime(45120, "en"), "12h 32m", "en 45120s");
  // 中文一律显式给 zh-CN（空 lang 与 makeT 同规则走英文），英文给 en / en-US
  assertEqual(internals.fmtUptime(86400, "zh-CN"), "1 天", "86400s");
  assertEqual(internals.fmtUptime(86400, "en"), "1d", "en 86400s");
  assertEqual(internals.fmtUptime(90000, "zh-CN"), "1 天 1 小时", "90000s");
  assertEqual(internals.fmtUptime(90000, "en"), "1d 1h", "en 90000s");
  assertEqual(internals.fmtUptime(3600, "zh-CN"), "1 小时", "3600s");
  assertEqual(internals.fmtUptime(3660, "en"), "1h 1m", "en 3660s");
  assertEqual(internals.fmtUptime(60, "zh-CN"), "1 分", "60s");
  assertEqual(internals.fmtUptime(60, "en"), "1m", "en 60s");
  assertEqual(internals.fmtUptime(30, "zh-CN"), "0 分", "30s 按分钟粒度");
  assertEqual(internals.fmtUptime(0, "zh-CN"), "0 分", "0s");
  assertEqual(internals.fmtUptime(null), null, "null");
  assertEqual(internals.fmtUptime(-5), null, "负数");
  assertEqual(internals.fmtUptime(NaN), null, "NaN");
  assertEqual(internals.fmtUptime("abc"), null, "非数字");
  // 证明单位真的来自字典：临时改 en.upDay，输出必须跟着变（改回放在 finally 里）
  for (const key of ["upDay", "upHour", "upMin", "up", "user", "sysTitle"]) {
    assert(internals.zh[key] != null && internals.en[key] != null, "字典缺 key：" + key);
  }
  const before = internals.en.upDay;
  let mutated = "";
  try {
    internals.en.upDay = "{n} DAYS";
    mutated = internals.fmtUptime(276000, "en");
  } finally {
    internals.en.upDay = before;
  }
  assertEqual(mutated, "3 DAYS 4h", "开机时长的单位不是从字典取的（改字典输出不变）");
  assertEqual(internals.fmtUptime(276000, "en"), "3d 4h", "字典改回后输出没恢复");
  // uptimeSecondsOf：优先 uptimeS，否则从 bootAtMs 反推；不在 [0, 3650 天] 内一律 null
  const MAX = internals.MAX_UPTIME_S;
  const now = 1765000000000;
  assert(MAX === 3650 * 86400, "可信上限不是 3650 天：" + MAX);
  assertEqual(internals.uptimeSecondsOf({ uptimeS: 276000, bootAtMs: 1 }, now), 276000, "有 uptimeS 就该优先用它");
  assertEqual(internals.uptimeSecondsOf({ uptimeS: null, bootAtMs: now - 3 * 86400000 }, now), 259200, "bootAtMs 正常时刻反推");
  assertEqual(internals.uptimeSecondsOf({ uptimeS: null, bootAtMs: 1 }, now), null, "bootAtMs 是坏值要判不可信");
  assertEqual(internals.uptimeSecondsOf({ uptimeS: null, bootAtMs: now + 864000000 }, now), null, "bootAtMs 在未来要判不可信");
  assertEqual(internals.uptimeSecondsOf({ uptimeS: MAX + 1 }, now), null, "uptimeS 超上限要判不可信");
  assertEqual(internals.uptimeSecondsOf({ uptimeS: -1 }, now), null, "uptimeS 负数要判不可信");
  assertEqual(internals.uptimeSecondsOf({}, now), null, "两个字段都没有");
  assertEqual(internals.uptimeSecondsOf({ bootAtMs: now }, null), null, "nowMs 缺失不该瞎算");
  // 进程表那列改名后没被带坏
  assertEqual(internals.fmtProcUptime(3192), "53m12s", "fmtProcUptime(3192)");
  assertEqual(internals.fmtProcUptime(7325), "2h02m", "fmtProcUptime(7325)");
  assertEqual(internals.fmtProcUptime(null), "—", "fmtProcUptime(null)");
  return true;
});
item("mergePrefs 吃垃圾数据回落默认", () => {
  // 与 0.7.0 新语义对齐而改（理由）：prefs 内存对象新增 minimal 字段（默认 false）。
  // 存储侧 minimal 不进老键 dsh-gpu-top:prefs（老键仍只有老四字段，见「精简存储」反查），
  // 但 mergePrefs 归一化内存对象时必须带上它并挡住脏值，所以期望对象多出 minimal:false。
  const def = { pollMs: 1000, paused: false, sort: "index", showProcesses: true, minimal: false };
  for (const junk of [null, undefined, "nonsense", 42, [], {}, { pollMs: "fast", paused: "yes", sort: "pid", showProcesses: 1, minimal: "yes" }]) {
    assertEqual(JSON.stringify(internals.mergePrefs(junk)), JSON.stringify(def), "mergePrefs(" + JSON.stringify(junk) + ")");
  }
  const mixed = internals.mergePrefs({ pollMs: 5000, sort: "mem", paused: true, showProcesses: false, minimal: true, extra: "x" });
  assertEqual(JSON.stringify(mixed), JSON.stringify({ pollMs: 5000, paused: true, sort: "mem", showProcesses: false, minimal: true }), "合法值未合并");
  assertEqual(internals.mergePrefs({ pollMs: 1 }).pollMs, 1000, "过小 pollMs 未回落");
  for (const junkMinimal of ["yes", 1, {}, null, "false"]) {
    assertEqual(internals.mergePrefs({ minimal: junkMinimal }).minimal, false, "minimal 脏值 " + JSON.stringify(junkMinimal) + " 未回落 false");
  }
  return true;
});
item("routeUrl 走 document.baseURI（反代前缀不 404）", () => {
  assertEqual(internals.routeUrl("dsh-gpu-top/snapshot"), "https://example.com/proxy/3080/dsh-gpu-top/snapshot", "snapshot");
  assertEqual(internals.routeUrl("dsh-gpu-top/kill"), "https://example.com/proxy/3080/dsh-gpu-top/kill", "kill");
  assertEqual(internals.routeUrl("/dsh-gpu-top/snapshot"), "https://example.com/proxy/3080/dsh-gpu-top/snapshot", "开头斜杠应被去掉");
  assert(!internals.routeUrl("dsh-gpu-top/snapshot").startsWith("https://example.com/dsh-gpu-top"), "被钉到 origin root");
  return true;
});
item("格式化：fmtGb / fmtW / fmtPct", () => {
  assertEqual(internals.fmtGb(null), "—", "fmtGb(null)");
  assertEqual(internals.fmtGb(16801), "16.41 GB", "fmtGb(16801)");
  assertEqual(internals.fmtW(null), "—", "fmtW(null)");
  assertEqual(internals.fmtW(158.97), "159 W", "fmtW(158.97)");
  assertEqual(internals.fmtW(12.34), "12.3 W", "fmtW(12.34)");
  assertEqual(internals.fmtPct(null), "—", "fmtPct(null)");
  assertEqual(internals.fmtPct(8.4), "8%", "fmtPct(8.4)");
  return true;
});
item("中英字典 key 对齐", () => {
  const zhKeys = Object.keys(zhT).sort().join(",");
  const enKeys = Object.keys(enT).sort().join(",");
  assertEqual(zhKeys, enKeys, "中英 key 不一致");
  assert(Object.keys(zhT).length >= 30, "字典 key 太少：" + Object.keys(zhT).length);
  return true;
});

// ---- 状态点悬停说明（纯函数直测） ---------------------------------------
// 实拍里控制面板左上角是红点，用户看不出为什么红（GPU#3 显存 23/23.99GB≈96%，已过显存阈值）。
// 悬停文案必须点名「哪张卡、哪个指标、现在多少」，而且档位说法要和状态点颜色同源。
item("statusTipOf：写清卡号、指标与当前值（中英对称、与状态点颜色同源）", () => {
  const zhTip = makeT("zh");
  const enTip = makeT("en");
  const oneGpu = (patch) => [{
    index: 3,
    name: "NVIDIA GeForce RTX 4090",
    utilPct: 5,
    tempC: 60,
    memUsedMiB: 23552,
    memFreeMiB: 1012,
    memTotalMiB: 24564,
    processes: [],
    ...patch
  }];
  const hotSnap = { ok: true, gpus: oneGpu({}) };
  // 显存条目和卡上显示一字不差：23 / 23.99 GB（96%）。
  // 这里故意整串钉死（不拿字典拼期望值）：拿字典拼等于两边一起变，改坏了也照样通过。
  assertEqual(internals.statusTipOf(hotSnap, 0, zhTip), "异常：#3 显存 23 / 23.99 GB（96%）", "中文显存条目（整串）");
  assertEqual(internals.statusTipOf(hotSnap, 0, enTip), "Over limit: #3 VRAM 23 / 23.99 GB (96%)", "英文显存条目（同一组数值，不中英各写一套）");
  // 中英两边都得留下数值与百分比两个插坑，少填一个就把百分比弄丢了
  for (const [lang, dict] of [["zh", zhT], ["en", enT]]) {
    assert(String(dict.tipMemVal).includes("{gb}") && String(dict.tipMemVal).includes("{pct}"), lang + "：tipMemVal 少了 gb 或 pct 占位");
    assert(String(dict.tipMore).includes("{n}"), lang + "：tipMore 少了 n 占位");
  }
  // 前缀与颜色同源：说「异常」时点真是红的，说「注意」时点真是黄的。
  assertEqual(internals.statusOf(hotSnap, 0), "bad", "文案报异常但状态点不红");
  const warmSnap = { ok: true, gpus: oneGpu({ utilPct: 70, tempC: 70, memUsedMiB: 18000, memFreeMiB: 6564 }) };
  assertEqual(internals.statusOf(warmSnap, 0), "warn", "文案报注意但状态点不黄");
  const warmTitle = internals.statusTipOf(warmSnap, 0, zhTip);
  assertEqual(warmTitle, "注意：#3 GPU 70%、#3 温度 70℃", "中文注意条目（两条用顿号相连，卡号取 index）");
  assertEqual(internals.statusTipOf(warmSnap, 0, enTip), "Near limit: #3 GPU 70%, #3 TEMP 70℃", "英文注意条目（用逗号分隔）");
  assert(!warmTitle.includes(zhTip("mem")), "显存 73% 没越线也被写进文案：" + warmTitle);
  // 文案不写阈值数字（避免把 tone() 的常量抄第二份），但档位要和 tone() 的边界对得上
  assertEqual(internals.tone("mem", 89), "warm", "tone 边界变了，档位说法要同步");
  assertEqual(internals.tone("mem", 90), "hot", "tone 边界变了，档位说法要同步");
  // 全绿 / 没有卡 / 没有快照 / 取数失败 / 连续失败 / 采样过期，各有对应说法
  assertEqual(
    internals.statusTipOf({ ok: true, gpus: oneGpu({ utilPct: 10, tempC: 40, memUsedMiB: 1000, memFreeMiB: 23564 }) }, 0, zhTip),
    zhTip("tipOk"),
    "全绿时不该带前缀"
  );
  assertEqual(internals.statusTipOf({ ok: true, gpus: [] }, 0, zhTip), zhTip("noGpus"), "一张卡都没有却报全部正常");
  assertEqual(internals.statusTipOf(null, 0, zhTip), zhTip("tipNoData"), "无快照（中文）");
  assertEqual(internals.statusTipOf(null, 0, enTip), enT.tipNoData, "无快照（英文）");
  assertEqual(internals.statusTipOf({ ok: false, reason: "boom" }, 0, zhTip), zhTip("failed", { reason: "boom" }), "取数失败没带后端原因");
  assertEqual(internals.statusTipOf(hotSnap, 3, zhTip), zhTip("tipFetchFail"), "连续取数失败没说取数失败");
  const staleTitle = internals.statusTipOf(hotSnap, 0, zhTip, true);
  assert(staleTitle.startsWith("上次数据已过期 · "), "过期快照的悬停说明没先说过期：" + staleTitle);
  assert(staleTitle.includes("23 / 23.99 GB"), "过期快照把指标明细弄丢了：" + staleTitle);
  // 口径反查：功耗再高也不写进状态点文案——statusOf 不看功耗，写了会和点的颜色打架
  assertEqual(
    internals.statusTipOf({ ok: true, gpus: oneGpu({ utilPct: 10, tempC: 40, memUsedMiB: 1000, memFreeMiB: 23564, powerW: 500, powerLimitW: 100 }) }, 0, zhTip),
    zhTip("tipOk"),
    "功耗超阈值被写进了状态点文案"
  );
  // 条数封顶：只点出前 6 条，多出来的报个数（一长串塞进悬停框没法读）
  const many = { ok: true, gpus: [0, 1, 2, 3, 4, 5, 6].map((i) => ({ index: i, utilPct: 90 + i, tempC: 30, memUsedMiB: 0, memTotalMiB: 24564 })) };
  const capped = internals.statusTipOf(many, 0, zhTip);
  assertEqual(
    capped,
    "异常：#0 GPU 90%、#1 GPU 91%、#2 GPU 92%、#3 GPU 93%、#4 GPU 94%、#5 GPU 95%、…另有 1 项",
    "封顶后整串（只留前 6 条＋报剩余个数）"
  );
  assert(!capped.includes("#6"), "第 7 条被列进文案了：" + capped);
  return true;
});
item("英文 locale 下 GpuPanel 走英文文案", () => {
  const markup = renderElement(injectedReact.createElement(internals.GpuPanel, { ...panelProps, t: makeT("en") }));
  includes(markup, enT.colKill, "英文表头");
  includes(markup, enT.kill, "英文结束按钮");
  return true;
});

// ------------------------------------------------ 状态点悬停说明（渲染侧）

/**
 * 状态点（控制面板左上角那个小圆点）的悬停说明断言：点必须带 title，
 * title 里要点名卡号、指标词和当前值；红/黄/绿三档与无数据、取数失败、采样过期也各有说法。
 * 只渲染 ControlBar：GpuPanel 不画状态点（selfcheck-layout.mjs 开头也记着这条）。
 * 颜色类名一并钉住：加 title 不许改动原来的染色逻辑（含过期一律染黄）。
 */
function statusTipAssertions(render, label) {
  const t = makeT("zh");
  const barOf = (snap, extra) => render(internals.ControlBar, {
    snapshot: snap,
    prefs: { pollMs: 1000, paused: false, sort: "index", showProcesses: true, minimal: false },
    failures: 0,
    t,
    setPrefs: () => {},
    hostAlias: "",
    hostAliases: [],
    setHostAlias: () => {},
    autoOpen: true,
    setAutoOpen: () => {},
    ...(extra || {})
  });
  const dotOf = (markup, toneName) => {
    const tags = String(markup).match(/<span\b[^>]*class="[^"]*\bdsh-gpu-top-dot\b[^"]*"[^>]*>/g) || [];
    assertEqual(tags.length, 1, label + "：状态点个数（顶栏应恰有一个 -dot）");
    const cls = (/^<span\b[^>]*class="([^"]*)"/.exec(tags[0]) || ["", ""])[1];
    assertEqual(cls, "dsh-gpu-top-dot dsh-gpu-top-dot-" + toneName, label + "：状态点颜色类名（" + toneName + " 那一档）");
    const m = /title="([^"]*)"/.exec(tags[0]);
    assert(m, label + "：状态点没有 title，鼠标悬停看不到原因");
    return m[1];
  };
  // 1) 主夹具：#1 利用率 97%、温度 88℃ 越线 → 红点，且把卡号、指标词、当前值写全
  let title = dotOf(barOf(snapshot), "bad");
  assert(title.startsWith(t("tipBad")), label + "：越线时前缀不是「异常」：" + title);
  for (const bit of ["#1", "97%", "88℃", t("util"), t("temp")]) includes(title, bit, label + "：越线说明缺 " + bit);
  // 2) 只是接近阈值 → 黄点＋「注意」前缀；没越线的指标不该被列进来
  const warmSnap = { ...snapshot, gpus: [{ ...snapshot.gpus[0], index: 5, memUsedMiB: 18000, memFreeMiB: 6564, utilPct: 70, tempC: 70 }] };
  title = dotOf(barOf(warmSnap), "warn");
  assert(title.startsWith(t("tipWarn")), label + "：接近阈值时前缀不是「注意」：" + title);
  for (const bit of ["#5", "70%", "70℃"]) includes(title, bit, label + "：接近阈值的说明缺 " + bit);
  assert(!title.includes(t("mem")), label + "：显存 73% 没越线也被写进说明：" + title);
  // 3) 全绿 → 一句「全部指标正常」，不带前缀
  const okSnap = { ...snapshot, gpus: [{ ...snapshot.gpus[2], index: 6, utilPct: 10, memUsedMiB: 1000, memFreeMiB: 23564, tempC: 40 }] };
  assertEqual(dotOf(barOf(okSnap), "ok"), t("tipOk"), label + "：全绿的悬停说明");
  // 4) 采样过期：点照旧染黄，说明里先说数据过期、再保留指标明细
  title = dotOf(barOf({ ...snapshot, stale: true }), "warn");
  assert(title.startsWith(t("staleSample")), label + "：过期快照的悬停说明没先说过期：" + title);
  includes(title, "97%", label + "：过期快照把指标明细弄丢了");
  // 5) 没有快照 → 灰点＋「还没有取到数据」
  assertEqual(dotOf(barOf(null), "off"), t("tipNoData"), label + "：无快照的悬停说明");
  // 6) 宿主报失败（带原因）与连续取数失败 → 红点＋说取数失败
  assertEqual(dotOf(barOf(failedSnapshot), "bad"), t("failed", { reason: failedSnapshot.reason }), label + "：宿主报失败的悬停说明");
  title = dotOf(barOf(snapshot, { failures: 3 }), "bad");
  assert(title.startsWith(t("tipFetchFail")), label + "：连续取数失败没说取数失败：" + title);
  return true;
}

item("状态点悬停说明（status-tip）：红黄绿与无数据、取数失败、过期各有原因（真实 React）", () => {
  if (!reactImpl || !reactDomServer || typeof reactDomServer.renderToStaticMarkup !== "function") return SKIP;
  return statusTipAssertions((Component, props) => reactDomServer.renderToStaticMarkup(reactImpl.createElement(Component, props)), "REAL");
});
item("状态点悬停说明（status-tip）：同上（MINI 自带渲染器）", () => {
  return usingMiniReact
    ? statusTipAssertions((Component, props) => miniRender(injectedReact.createElement(Component, props)), "MINI")
    : SKIP;
});

// ---------------------------------------------------------------- 汇总

console.log("== 汇总 ==");
console.log("PASS " + passCount + "  SKIP " + skipCount + "  FAIL " + failCount);
if (failCount > 0) {
  console.log("有 " + failCount + " 项失败");
  process.exit(1);
}
console.log("全部通过（除上面明确标注的 SKIP）");
