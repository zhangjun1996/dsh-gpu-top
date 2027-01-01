/**
 * dsh-gpu-top — 客户端半（手写 bundle，无构建步骤）。
 *
 * 形状：和其它插件客户端 bundle 一样的 CJS factory 契约
 * `window.__ModuleLoader__.load({ id, factory })`。执行本文件只是注册 factory，
 * 真正实例化发生在宿主首次 import。bundle 只 require 一个模块（平台种子 react），
 * 其余全部走 react.createElement，所以没有任何需要和宿主构建对齐的外部依赖。
 *
 * 界面：右侧边栏里的一个页签（nvitop 风格）。轮询宿主路由 `dsh-gpu-top/snapshot`，
 * 每张卡一个卡片块（利用率 / 显存 / 温度 / 功耗四行仪表 + 迷你历史曲线），
 * CPU 与内存各自成卡、与显卡卡平铺在同一个 .cards 栅格里（顺序：CPU、内存、GPU0…；窄卡按自身宽度降级），
 * 卡片下面是占显存的进程表，进程行可就地发 SIGTERM / SIGKILL。
 * 若装有 dsh-better-sidebar，还会多注册进它的「底栏」一份（bottomOnly，只进底栏，
 * 不往官方右列再镜像页签）；没装则那段注册完全不发生（可选依赖）。
 * 颜色只取 `--dsw-*` 主题变量，并给静态兜底色，老宿主也不至于失色。
 */
window.__ModuleLoader__.load({
  id: "dsh-gpu-top",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    let react = require("react");
    const h = react.createElement;
    const { useState, useEffect, useRef, useMemo } = react;

    const NS = "dsh-gpu-top";
    const PREFS_KEY = "dsh-gpu-top:prefs";
    const HISTORY_LEN = 60;
    // 系统序列（CPU / 内存）在历史缓冲里的固定键，与 GPU 卡号键不冲突。
    const SYS_KEY = "__sys";
    const CONFIRM_MS = 3000;
    const MIN_POLL_MS = 200;
    const POLL_OPTIONS = [500, 1000, 2000, 5000, 10000];
    const SORT_OPTIONS = ["index", "mem", "util"];
    const DEFAULTS = { pollMs: 1000, paused: false, sort: "index", showProcesses: true };
    // 精简显示（minimal）：内存里跟着 prefs 走，但存储按「挂载位置」各存一份，不进老键
    // dsh-gpu-top:prefs（那个键保持 pollMs/paused/sort/showProcesses 四个老字段不变）。
    // 两个存储键（自检与人工核对都按这两个名字看）：
    //   "dsh-gpu-top:minimal.tab"    → 右侧页签（GpuTabBody 默认位置）
    //   "dsh-gpu-top:minimal.bottom" → better-sidebar 底栏（GpuBottomTab 挂载位置）
    // 存的是字符串 "true"/"false"；读时除 "true" 外（缺失 / 脏值 / 异常）一律算 false。
    const MINIMAL_KEY_TAB = "dsh-gpu-top:minimal.tab";
    const MINIMAL_KEY_BOTTOM = "dsh-gpu-top:minimal.bottom";

    // ---- 取数地址 ---------------------------------------------------------
    // 必须相对 document.baseURI 拼，不能以 "/" 开头：反代前缀（如 /proxy/3080/）
    // 下以 "/" 开头会被钉到 origin root，必然 404。
    const routeUrl = (path) => {
      const clean = String(path).replace(/^\/+/, "");
      const base = (typeof document !== "undefined" && document.baseURI) || "/";
      return new URL(clean, base).href;
    };

    // 纯函数：只有页签在前台展开、且没被暂停时才轮询（keepMounted 下页签切走仍挂载）。
    const shouldPoll = (state) => {
      const s = state || {};
      return s.visible === true && s.paused !== true;
    };

    // ---- 上色与格式化 -----------------------------------------------------
    // 阈值：温度 <65 绿 / <80 黄 / 其余红；显存 % <75 / <90；利用率与功耗占比 <60 / <85；
    // 系统占用比（CPU / 内存）>85 红 / >65 黄 / 其余绿。
    const tone = (metric, value) => {
      const v = Number(value);
      if (value == null || !Number.isFinite(v)) return "na";
      if (metric === "temp") return v < 65 ? "ok" : v < 80 ? "warm" : "hot";
      if (metric === "mem") return v < 75 ? "ok" : v < 90 ? "warm" : "hot";
      if (metric === "ratio") return v > 85 ? "hot" : v > 65 ? "warm" : "ok";
      return v < 60 ? "ok" : v < 85 ? "warm" : "hot";
    };

    const toneVar = (name) =>
      name === "hot" ? "var(--dsw-alias-state-error-primary,#ef4444)"
        : name === "warm" ? "var(--dsw-static-amber-400,#f7ad31)"
          : name === "ok" ? "var(--dsw-static-green-400,#4ed17e)"
            : "var(--dsw-alias-label-tertiary,#8b8d90)";

    const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

    // GiB 数字：两位小数、去掉无意义的尾零（16.44 / 23.98 / 3.8）。
    const gbText = (mib) => {
      const v = num(mib);
      if (v == null) return "—";
      return String(Math.round((v / 1024) * 100) / 100);
    };
    const fmtGb = (mib) => (num(mib) == null ? "—" : gbText(mib) + " GB");
    const fmtGbPair = (used, total) => gbText(used) + " / " + gbText(total) + " GB";
    const fmtW = (w) => {
      const v = num(w);
      if (v == null) return "—";
      return (v >= 100 ? v.toFixed(0) : v.toFixed(1)) + " W";
    };
    const fmtPct = (p) => {
      const v = num(p);
      if (v == null) return "—";
      return Math.round(v) + "%";
    };
    // 系统区用一位小数（CPU 12.3%），比取整更能看出起伏。
    const fmtPct1 = (p) => {
      const v = num(p);
      if (v == null) return "—";
      return v.toFixed(1) + "%";
    };
    // 负载三位数里的两位小数：1.20。
    const fmtLoad = (v) => {
      const n = num(v);
      return n == null ? "—" : n.toFixed(2);
    };
    // used/total 的百分比；total 缺失或为 0 一律 null（条宽 0、值 —）。
    const ratioOf = (used, total) => {
      const u = num(used);
      const t = num(total);
      if (u == null || t == null || t <= 0) return null;
      return Math.max(0, Math.min(100, (u / t) * 100));
    };
    const fmtClock = (mhz) => {
      const v = num(mhz);
      return v == null ? "—" : String(Math.round(v));
    };
    // 进程运行时长（进程表那一列，nvitop 风格 53m12s / 2h02m）。
    const fmtProcUptime = (seconds) => {
      const v = num(seconds);
      if (v == null || v < 0) return "—";
      const s = Math.round(v);
      if (s < 60) return s + "s";
      if (s < 3600) return Math.floor(s / 60) + "m" + String(s % 60).padStart(2, "0") + "s";
      return Math.floor(s / 3600) + "h" + String(Math.floor((s % 3600) / 60)).padStart(2, "0") + "m";
    };
    /**
     * 已开机时长（系统区那一行用）。单位全部来自字典 zh 的 upDay/upHour/upMin（「3 天 4 小时」）
     * 与 en（短式「3d 4h」），函数里不写死任何单位词。lang 以 zh 开头或为空 → 中文。
     * null / 负数 / NaN → 返回 null，调用方整段不显示（不显示 0，也不显示 —）。
     */
    const fmtUptime = (seconds, lang) => {
      const v = num(seconds);
      if (v == null || !(v >= 0)) return null;
      const chinese = String(lang || "").toLowerCase().indexOf("zh") === 0;
      const dict = chinese ? zh : en;
      const unit = (key, count) => {
        const raw = dict[key] != null ? String(dict[key]) : String(en[key]);
        return raw.replace(/\{n\}/g, String(count));
      };
      const s = Math.floor(v);
      const d = Math.floor(s / 86400);
      const h = Math.floor((s % 86400) / 3600);
      const m = Math.floor((s % 3600) / 60);
      const bits = [];
      if (d > 0) {
        bits.push(unit("upDay", d));
        if (h > 0) bits.push(unit("upHour", h));
      } else if (h > 0) {
        bits.push(unit("upHour", h));
        if (m > 0) bits.push(unit("upMin", m));
      } else {
        // 一小时以内只报分钟（分钟粒度，与宿主口径一致；null 才会整段不显示）
        bits.push(unit("upMin", m));
      }
      return bits.join(" ");
    };
    // 开机时长可信上限：10 年。超出的（例如 bootAtMs 是个坏值）一律当不可信、整段不显示。
    const MAX_UPTIME_S = 3650 * 86400;
    /** 已开机秒数：优先 uptimeS；没有则从 bootAtMs 反推。结果不在 [0, MAX_UPTIME_S] 内 → null。 */
    const uptimeSecondsOf = (sys, nowMs) => {
      const direct = num(sys && sys.uptimeS);
      if (direct != null) return direct >= 0 && direct <= MAX_UPTIME_S ? direct : null;
      const boot = num(sys && sys.bootAtMs);
      const now = num(nowMs);
      if (boot == null || now == null) return null;
      const span = Math.floor((now - boot) / 1000);
      return span >= 0 && span <= MAX_UPTIME_S ? span : null;
    };
    const fmtTime = (ts) => {
      const v = num(ts);
      if (v == null) return "—";
      try {
        return new Date(v).toLocaleTimeString();
      } catch (e) {
        return "—";
      }
    };
    // 进程名：优先用宿主给的 name，否则取 cmdline 的第一个 token（可执行文件）再取 basename。
    const baseName = (proc) => {
      const rawName = proc && proc.name ? String(proc.name) : "";
      const cmdline = proc && proc.cmdline ? String(proc.cmdline) : "";
      const source = rawName || cmdline.split(/\s+/)[0] || "";
      const parts = source.split(/[/\\]/).filter(Boolean);
      return parts[parts.length - 1] || "—";
    };
    const truncate = (text, max) => {
      const s = String(text == null ? "" : text);
      return s.length > max ? s.slice(0, max - 1) + "…" : s;
    };
    // 登录名单行内最多列出的名字数（多了收成「…等 N 人」，人数按去重后的账号数，不是会话数）。
    const MAX_INLINE_NAMES = 4;
    /**
     * 登录时刻（毫秒）→ 跟界面语言一致的本地化时刻（用浏览器本地时区，不写死服务器时区）。
     * zh → 「12-22 21:56」；en → 「Dec 22 21:56」。null / 0 / 坏值 → null，
     * 调用方据此跳过该段（绝不显示 1970，也绝不显示 undefined）。
     */
    const fmtLoginAt = (ms, lang) => {
      const v = num(ms);
      if (v == null || !(v > 0)) return null;
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) return null;
      const pad2 = (x) => String(x).padStart(2, "0");
      const hm = pad2(d.getHours()) + ":" + pad2(d.getMinutes());
      if (String(lang || "").toLowerCase().indexOf("zh") === 0) {
        return pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + hm;
      }
      let monthDay = "";
      try {
        monthDay = d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
      } catch (e) {
        monthDay = pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
      }
      return monthDay + " " + hm;
    };
    /**
     * system.users（登录名单）→ 系统区小字里的用户段：行内只放人数＋用户名，
     * 逐会话明细（终端名 / 来源 / 登录时间 / 大约闲置，缺哪个跳哪段）放悬停 title。
     * - users 缺失 / null / 不是数组（脏数据）→ 回退显示运行账号 system.user，两边都没有则整段不出现；
     * - users 为空数组 → 「当前无人登录」；
     * - users 非空 → 「在线 N 人：…」，N=去重账号数，行内最多 MAX_INLINE_NAMES 个名字，
     *   单个名字超 16 字符行内截断加 …（悬停给全名）；usersTruncated / usersAtMs 各追加一行。
     * @returns 没有可显示的段时返回 null；否则 { inline, title }（title 为 null 时行内就是纯文本）。
     */
    const usersSummaryOf = (sys, lang, t) => {
      let rawUsers = sys ? sys.users : null;
      if (rawUsers != null && !Array.isArray(rawUsers)) rawUsers = null;
      if (rawUsers == null) {
        const runner = sys && typeof sys.user === "string" && sys.user.trim() !== "" ? sys.user.trim() : null;
        return runner == null ? null : { inline: t("user", { name: runner }), title: null };
      }
      const sessions = rawUsers.filter((s) => s != null && typeof s === "object");
      const names = [];
      const seen = new Set();
      for (const s of sessions) {
        const u = typeof s.user === "string" ? s.user.trim() : "";
        if (u !== "" && !seen.has(u)) {
          seen.add(u);
          names.push(u);
        }
      }
      if (names.length === 0) return { inline: t("nobody"), title: null };
      const shortName = (u) => (u.length > 16 ? u.slice(0, 16) + "…" : u);
      const inline = names.length > MAX_INLINE_NAMES
        ? t("onlineMore", { n: names.length, names: names.slice(0, MAX_INLINE_NAMES).map(shortName).join(t("nameSep")) })
        : t("online", { n: names.length, names: names.map(shortName).join(t("nameSep")) });
      const lines = [];
      if (sessions.length !== names.length) lines.push(t("sessTotal", { n: sessions.length }));
      for (const s of sessions) {
        const u = typeof s.user === "string" ? s.user.trim() : "";
        if (u === "") continue;
        const bits = [u];
        const tty = typeof s.tty === "string" && s.tty.trim() !== "" ? s.tty.trim() : null;
        if (tty != null) bits.push(tty);
        const from = typeof s.from === "string" && s.from.trim() !== "" ? s.from.trim() : null;
        if (from != null) bits.push(t("sessFrom", { v: from }));
        const login = fmtLoginAt(s.loginAtMs, lang);
        if (login != null) bits.push(t("sessLogin", { v: login }));
        const idle = fmtUptime(s.idleS, lang);
        if (idle != null) bits.push(t("sessIdle", { t: idle }));
        lines.push(bits.join(" · "));
      }
      if (sys.usersTruncated === true) lines.push(t("sessMore"));
      const at = num(sys.usersAtMs);
      if (at != null && at > 0) lines.push(t("listUpdated", { t: fmtTime(at) }));
      return { inline, title: lines.join("\n") };
    };
    const memPctOf = (gpu) => {
      const used = num(gpu && gpu.memUsedMiB);
      const total = num(gpu && gpu.memTotalMiB);
      if (used == null || total == null || total <= 0) return null;
      return (used / total) * 100;
    };
    const powerPctOf = (gpu) => {
      const w = num(gpu && gpu.powerW);
      const limit = num(gpu && gpu.powerLimitW);
      if (w == null || limit == null || limit <= 0) return null;
      return (w / limit) * 100;
    };
    const tempPctOf = (gpu) => {
      const c = num(gpu && gpu.tempC);
      if (c == null) return null;
      return Math.max(0, Math.min(100, ((c - 30) / 65) * 100));
    };
    const gpuKey = (gpu) => {
      const i = num(gpu && gpu.index);
      if (i != null) return "#" + i;
      return String((gpu && (gpu.uuid || gpu.name)) || "?");
    };
    const sortGpus = (list, mode) => {
      const arr = Array.isArray(list) ? list.slice() : [];
      if (mode === "mem") return arr.sort((a, b) => (num(a.memUsedMiB) ?? -1) - (num(b.memUsedMiB) ?? -1));
      if (mode === "util") return arr.sort((a, b) => (num(a.utilPct) ?? -1) - (num(b.utilPct) ?? -1));
      return arr.sort((a, b) => (num(a.index) ?? 0) - (num(b.index) ?? 0));
    };
    const isRemote = (snapshot) => !!(snapshot && (snapshot.host || snapshot.backend === "ssh+nvidia-smi"));
    const allowKillOf = (snapshot) => !isRemote(snapshot) && !(snapshot && snapshot.config && snapshot.config.allowKill === false);
    const maxProcsOf = (snapshot) => {
      const v = num(snapshot && snapshot.config && snapshot.config.maxProcesses);
      // 0.9.2 远程已按真实上限裁过进程，却把上限写成了 0；勿再把非空列表裁空。
      if (v === 0 && isRemote(snapshot) && snapshot.config.showProcesses === false) return Infinity;
      return v == null || v < 0 ? 30 : Math.round(v);
    };

    // 状态点：没有快照=灰；宿主报失败或连续取数失败=红；否则看最差的卡。
    const statusOf = (snapshot, failures) => {
      if (!snapshot) return "off";
      if (snapshot.ok === false || (num(failures) ?? 0) >= 3) return "bad";
      const gpus = Array.isArray(snapshot.gpus) ? snapshot.gpus : [];
      let worst = "ok";
      for (const g of gpus) {
        const t = tone("temp", g.tempC);
        const m = tone("mem", memPctOf(g));
        const u = tone("util", g.utilPct);
        for (const v of [t, m, u]) {
          if (v === "hot") return "bad";
          if (v === "warm") worst = "warn";
        }
      }
      return worst === "warn" ? "warn" : "ok";
    };

    // 状态点的悬停说明：一句话说清「哪张卡、哪个指标、现在多少」，
    // 让用户看见红点也知道为什么红（实拍：GPU#3 显存 96% 触发 mem 阈值）。
    // 口径严格跟着 statusOf 走：只看利用率 / 显存 / 温度三个指标。功耗不参与——
    // 功耗超阈值不会把状态点染红，写进文案反而和点的颜色对不上。
    // 也不写阈值档位：写出来等于把 tone() 里的常量抄第二份，早晚对不上；
    // 「异常 / 注意」两个前缀就代表已越线和接近越线两档。
    // stale（采样过期）由调用方把它已经算好的布尔传进来，这里不重复一遍过期判定。
    const statusTipOf = (snapshot, failures, t, stale) => {
      if (!snapshot) return t("tipNoData");
      if (snapshot.ok === false || (num(failures) ?? 0) >= 3) {
        const reason = snapshot.reason ? String(snapshot.reason) : "";
        return reason ? t("failed", { reason }) : t("tipFetchFail");
      }
      const gpus = Array.isArray(snapshot.gpus) ? snapshot.gpus : [];
      if (gpus.length === 0) return t("noGpus");
      const hot = [];
      const warm = [];
      const add = (level, text) => {
        if (level === "hot") hot.push(text);
        else if (level === "warm") warm.push(text);
      };
      const metric = (g, key, value) => gpuKey(g) + " " + t(key) + " " + value;
      for (const g of gpus) {
        // 条目顺序与卡内一行行的顺序一致：利用率 → 显存 → 温度（扫全表，不提前收工）。
        add(tone("util", g.utilPct), metric(g, "util", fmtPct(g.utilPct)));
        const memPct = memPctOf(g);
        add(tone("mem", memPct), metric(g, "mem", t("tipMemVal", { gb: fmtGbPair(g.memUsedMiB, g.memTotalMiB), pct: fmtPct(memPct) })));
        add(tone("temp", g.tempC), metric(g, "temp", num(g.tempC) == null ? "—" : Math.round(g.tempC) + "℃"));
      }
      const list = hot.length ? hot : warm;
      // 全列会太长：最多点出 6 条，剩下的只报个数。
      const more = list.length > 6 ? t("tipSep") + t("tipMore", { n: list.length - 6 }) : "";
      const body = list.length
        ? (hot.length ? t("tipBad") : t("tipWarn")) + list.slice(0, 6).join(t("tipSep")) + more
        : t("tipOk");
      // 过期时把「上次数据已过期」放在最前面：先说数据本身可不可信，再说里面写了什么。
      return stale ? t("staleSample") + " · " + body : body;
    };

    // 历史缓冲：每张卡四条序列 + 系统两条序列（固定键 SYS_KEY，上限 HISTORY_LEN 点）。
    // 约定：卡的数量或 index 集合变了，只清 GPU 序列，系统序列保留——
    // 系统数据和卡号无关，换卡不该把 CPU/内存曲线抹掉。
    const pushHistory = (histRef, keyRef, snapshot) => {
      const list = Array.isArray(snapshot && snapshot.gpus) ? snapshot.gpus : [];
      const key = list.map(gpuKey).join("|");
      if (key !== keyRef.current) {
        keyRef.current = key;
        const kept = histRef.current[SYS_KEY];
        histRef.current = kept ? { [SYS_KEY]: kept } : {};
      }
      const hist = histRef.current;
      for (const g of list) {
        const k = gpuKey(g);
        const rec = hist[k] || (hist[k] = { util: [], mem: [], temp: [], power: [] });
        const mp = memPctOf(g);
        rec.util.push(num(g.utilPct));
        rec.mem.push(mp == null ? null : Math.round(mp * 10) / 10);
        rec.temp.push(num(g.tempC));
        rec.power.push(num(g.powerW));
        for (const field of ["util", "mem", "temp", "power"]) {
          if (rec[field].length > HISTORY_LEN) rec[field].shift();
        }
      }
      const sys = snapshot && snapshot.system && typeof snapshot.system === "object" ? snapshot.system : null;
      if (sys) {
        const rec = hist[SYS_KEY] || (hist[SYS_KEY] = { cpu: [], mem: [] });
        const mp = ratioOf(sys.memUsedMiB, sys.memTotalMiB);
        rec.cpu.push(num(sys.cpuPct));
        rec.mem.push(mp == null ? null : Math.round(mp * 10) / 10);
        for (const field of ["cpu", "mem"]) {
          if (rec[field].length > HISTORY_LEN) rec[field].shift();
        }
      }
      return hist;
    };

    // ---- 设置持久化（无痕模式写入失败要吞掉） ----------------------------
    const mergePrefs = (raw) => {
      const out = { pollMs: DEFAULTS.pollMs, paused: DEFAULTS.paused, sort: DEFAULTS.sort, showProcesses: DEFAULTS.showProcesses, minimal: false };
      if (!raw || typeof raw !== "object") return out;
      const ms = num(raw.pollMs);
      if (ms != null && ms >= MIN_POLL_MS && ms <= 600000) out.pollMs = Math.round(ms);
      if (typeof raw.paused === "boolean") out.paused = raw.paused;
      if (SORT_OPTIONS.indexOf(raw.sort) >= 0) out.sort = raw.sort;
      if (typeof raw.showProcesses === "boolean") out.showProcesses = raw.showProcesses;
      // 精简开关只认真布尔；"yes" / 1 / {} 这类脏值一律回落 false。
      if (typeof raw.minimal === "boolean") out.minimal = raw.minimal;
      return out;
    };
    // 精简按挂载位置的键单独读：除 "true" 外（缺失 / 脏值 / 无痕异常）一律 false，绝不抛到界面。
    const loadMinimal = (minimalKey) => {
      try {
        if (typeof localStorage === "undefined") return false;
        return String(localStorage.getItem(minimalKey || MINIMAL_KEY_TAB)) === "true";
      } catch (e) {
        return false;
      }
    };
    const saveMinimal = (minimalKey, value) => {
      try {
        if (typeof localStorage !== "undefined") localStorage.setItem(minimalKey || MINIMAL_KEY_TAB, value === true ? "true" : "false");
      } catch (e) {
        /* 无痕模式 / 配额满：静默 */
      }
    };
    const loadPrefs = (minimalKey) => {
      try {
        if (typeof localStorage === "undefined") return { ...DEFAULTS, minimal: false };
        const parsed = JSON.parse(String(localStorage.getItem(PREFS_KEY) || "null"));
        const merged = mergePrefs(parsed);
        // 精简只认本挂载位置的键：老键里就算混进 minimal 也不算数。
        merged.minimal = loadMinimal(minimalKey);
        return merged;
      } catch (e) {
        return { ...DEFAULTS, minimal: false };
      }
    };
    const savePrefs = (prefs, minimalKey) => {
      try {
        if (typeof localStorage === "undefined") return;
        const clean = mergePrefs(prefs);
        // 老键只写回四个老字段：结构不变，也不把 minimal 塞进去写坏老数据。
        localStorage.setItem(PREFS_KEY, JSON.stringify({ pollMs: clean.pollMs, paused: clean.paused, sort: clean.sort, showProcesses: clean.showProcesses }));
        // 精简写到本挂载位置自己的键，页签与底栏互不覆盖。
        saveMinimal(minimalKey, clean.minimal);
      } catch (e) {
        /* 无痕模式 / 配额满：静默 */
      }
    };
    const loadAutoOpen = () => {
      try { return typeof localStorage === "undefined" || localStorage.getItem(NS + ":auto-open") !== "false"; } catch (e) { return true; }
    };
    const saveAutoOpen = (value) => {
      try { if (typeof localStorage !== "undefined") localStorage.setItem(NS + ":auto-open", value === true ? "true" : "false"); } catch (e) { /* 无痕模式静默 */ }
    };
    const hostKey = (sessionId) => NS + ":host:" + String(sessionId || "global");
    const loadHost = (sessionId) => {
      try { return typeof localStorage === "undefined" ? "" : String(localStorage.getItem(hostKey(sessionId)) || ""); } catch (e) { return ""; }
    };
    const saveHost = (sessionId, alias) => {
      try { if (typeof localStorage !== "undefined") localStorage.setItem(hostKey(sessionId), String(alias || "")); } catch (e) { /* 无痕模式静默 */ }
    };

    // ---- 文案（中英双语） ------------------------------------------------
    /** 简体中文文案。 */
    const zh = {
      title: "GPU 监控",
      guideDesc: "实时查看显卡利用率、显存、温度与占用进程",
      pause: "暂停",
      resume: "继续",
      paused: "已暂停",
      interval: "刷新间隔",
      sort: "排序",
      sortIndex: "按卡号",
      sortMem: "按显存占用",
      sortUtil: "按利用率",
      showProcesses: "进程表",
      minimal: "精简",
      driver: "驱动",
      cuda: "CUDA",
      lastSample: "最后采样",
      util: "GPU",
      mem: "显存",
      temp: "温度",
      power: "功耗",
      memTemp: "内存",
      fan: "风扇",
      sm: "SM",
      system: "系统",
      cpu: "CPU",
      sysMem: "内存",
      cores: "{n} 核",
      load: "负载",
      avail: "可用",
      sysTitle: "系统指标",
      up: "已开机 {t}",
      upDay: "{n} 天",
      upHour: "{n} 小时",
      upMin: "{n} 分",
      user: "运行账号 {name}",
      online: "在线 {n} 人：{names}",
      onlineMore: "在线 {n} 人：{names}…等 {n} 人",
      nameSep: "、",
      nobody: "当前无人登录",
      sessTotal: "共 {n} 个会话",
      sessFrom: "来自 {v}",
      sessLogin: "登录 {v}",
      sessIdle: "闲置 约{t}",
      sessMore: "另有更多会话未列出",
      listUpdated: "名单更新于 {t}",
      processes: "进程",
      noProcs: "没有占用显存的进程",
      colPid: "PID",
      colUser: "用户",
      colMem: "显存",
      colName: "进程名",
      colUptime: "运行时长",
       colKill: "结束",
       autoOpen: "自动打开",
       localHost: "本机",
       sshHost: "SSH 主机",
      kill: "结束",
      killForce: "强制",
      cancel: "取消",
      killConfirm: "确定结束 {name}({pid})？",
      killed: "已结束",
      killPending: "发送中…",
      killFailed: "结束失败：{reason}",
      more: "还有 {n} 个",
      loading: "正在读取 GPU 数据…",
      pausedEmpty: "已暂停，点「继续」读取这台主机的数据。",
      retrying: "暂时读不到主机数据，正在重试…",
      staleSample: "上次数据已过期",
      staleShort: "已过期",
      retryAfter: "自动重试间隔：{s} 秒",
      retryPaused: "已暂停重试，点「继续」恢复",
      processesUnavailable: "暂时读不到远程进程列表",
      noGpus: "没有检测到 GPU",
      failed: "读取失败：{reason}",
      unreachable: "连不上宿主路由",
      unknown: "未知原因",
      tipNoData: "还没有取到数据",
      tipFetchFail: "取数失败",
      tipBad: "异常：",
      tipWarn: "注意：",
      tipOk: "全部指标正常",
      tipMemVal: "{gb}（{pct}）",
      tipSep: "、",
      tipMore: "…另有 {n} 项"
    };
    /** 英文文案。 */
    const en = {
      title: "GPU Monitor",
      guideDesc: "Live GPU utilization, VRAM, temperature and the processes holding it",
      pause: "Pause",
      resume: "Resume",
      paused: "paused",
      interval: "Interval",
      sort: "Sort",
      sortIndex: "By index",
      sortMem: "By VRAM used",
      sortUtil: "By utilization",
      showProcesses: "Processes",
      minimal: "Minimal",
      driver: "driver",
      cuda: "CUDA",
      lastSample: "last sample",
      util: "GPU",
      mem: "VRAM",
      temp: "TEMP",
      power: "PWR",
      memTemp: "mem",
      fan: "fan",
      sm: "SM",
      system: "System",
      cpu: "CPU",
      sysMem: "MEM",
      cores: "{n} cores",
      load: "load",
      avail: "avail",
      sysTitle: "system metrics",
      up: "up {t}",
      upDay: "{n}d",
      upHour: "{n}h",
      upMin: "{n}m",
      user: "run as {name}",
      online: "online {n} users: {names}",
      onlineMore: "online {n} users: {names}… {n} total",
      nameSep: ", ",
      nobody: "no one logged in",
      sessTotal: "{n} sessions in total",
      sessFrom: "from {v}",
      sessLogin: "login {v}",
      sessIdle: "idle ~{t}",
      sessMore: "more sessions not listed",
      listUpdated: "list updated {t}",
      processes: "Processes",
      noProcs: "No processes holding VRAM",
      colPid: "PID",
      colUser: "User",
      colMem: "VRAM",
      colName: "Name",
      colUptime: "Uptime",
       colKill: "Kill",
       autoOpen: "Auto open",
       localHost: "Local host",
       sshHost: "SSH host",
      kill: "Kill",
      killForce: "Force",
      cancel: "Cancel",
      killConfirm: "End {name}({pid})?",
      killed: "Ended",
      killPending: "Sending…",
      killFailed: "Kill failed: {reason}",
      more: "{n} more",
      loading: "Reading GPU data…",
      pausedEmpty: "Paused. Select Resume to read data from this host.",
      retrying: "Cannot read host data yet. Retrying…",
      staleSample: "The last sample is out of date",
      staleShort: "Stale",
      retryAfter: "Automatic retry interval: {s}s",
      retryPaused: "Retries paused. Select Resume to continue",
      processesUnavailable: "Remote process list is temporarily unavailable",
      noGpus: "No GPUs detected",
      failed: "Read failed: {reason}",
      unreachable: "Cannot reach the host route",
      unknown: "unknown reason",
      tipNoData: "No data yet",
      tipFetchFail: "Data fetch failed",
      tipBad: "Over limit: ",
      tipWarn: "Near limit: ",
      tipOk: "All metrics are normal",
      tipMemVal: "{gb} ({pct})",
      tipSep: ", ",
      tipMore: "…{n} more"
    };

    const localeId = (ctx) => {
      try {
        const snap = ctx && ctx.locale && typeof ctx.locale.getSnapshot === "function" ? ctx.locale.getSnapshot() : null;
        return snap && snap.active ? String(snap.active) : "";
      } catch (e) {
        return "";
      }
    };
    // 以 zh 开头算中文，否则英文；缺 key 回落到英文，再回落到 key 本身。
    const makeT = (lang) => {
      const chinese = String(lang || "").toLowerCase().indexOf("zh") === 0;
      const primary = chinese ? zh : en;
      return (key, params) => {
        let text = primary[key] != null ? String(primary[key]) : en[key] != null ? String(en[key]) : String(key);
        if (params) {
          text = text.replace(/\{(\w+)\}/g, (match, name) => (params[name] == null ? match : String(params[name])));
        }
        return text;
      };
    };

    // 语言切换桥：apply() 用 ctx.effect 订阅宿主的 locale/change，
    // 页签组件只订阅这个本地集合，卸载时由 effect 断开宿主订阅。
    const langListeners = new Set();
    const subscribeLang = (fn) => {
      langListeners.add(fn);
      return () => {
        langListeners.delete(fn);
      };
    };

    // ---- 样式（一次性注入，卸载时移除） ----------------------------------
    const CSS = [
      "." + NS + "{container:dshgp/inline-size;display:flex;flex-direction:column;height:100%;min-height:0;box-sizing:border-box;font:12px/1.5 var(--dsw-font-family,-apple-system,'Segoe UI',sans-serif);color:var(--dsw-alias-label-primary,#1f2328);user-select:none;-webkit-user-select:none}",
      "." + NS + " *{box-sizing:border-box}",
      "." + NS + "-bar{flex:none;display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,130,135,.18))}",
      "." + NS + "-dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--dsw-static-neutral-400,#a2a4a6)}",
      "." + NS + "-dot-ok{background:var(--dsw-static-green-400,#4ed17e)}",
      "." + NS + "-dot-warn{background:var(--dsw-static-amber-400,#f7ad31)}",
      "." + NS + "-dot-bad{background:var(--dsw-alias-state-error-primary,#ef4444)}",
      "." + NS + "-title{font-size:12px;font-weight:600;letter-spacing:.02em;margin-right:2px}",
      "." + NS + "-btn{border:1px solid var(--dsw-alias-border-l2,#dcdcdc);background:var(--dsw-alias-bg-overlay,#ffffff);color:var(--dsw-alias-label-primary,#1f2328);font:inherit;font-size:11px;padding:2px 7px;border-radius:6px;cursor:pointer}",
      "." + NS + "-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,130,135,.12))}",
      "." + NS + "-btn:disabled{opacity:.45;cursor:default}",
      "." + NS + "-btn-kill{color:var(--dsw-alias-state-error-primary,#ef4444)}",
      "." + NS + "-select{border:1px solid var(--dsw-alias-border-l2,#dcdcdc);background:var(--dsw-alias-bg-overlay,#ffffff);color:var(--dsw-alias-label-primary,#1f2328);font:inherit;font-size:11px;padding:2px 4px;border-radius:6px;max-width:96px}",
      "." + NS + "-check{display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--dsw-alias-label-secondary,#545557);cursor:pointer}",
      "." + NS + "-meta{flex:1 1 100%;text-align:right;font-size:11px;color:var(--dsw-alias-label-tertiary,#8b8d90);font-family:var(--ds-font-family-code,ui-monospace,monospace);overflow-wrap:anywhere}",
      "." + NS + "-body{flex:1 1 auto;min-height:0;overflow-y:auto;padding:6px 8px 10px}",
      "." + NS + "-note{padding:8px 2px;font-size:11px;color:var(--dsw-alias-label-secondary,#545557)}",
      "." + NS + "-note-bad{color:var(--dsw-alias-state-error-primary,#ef4444)}",
      "." + NS + "-warn{margin:0 0 6px;padding:4px 6px;border-radius:6px;background:var(--dsw-static-amber-400,#f7ad31);color:var(--dsw-alias-label-primary,#1f2328);font-size:11px}",
      // 系统卡修饰类（CPU / 内存各一张，0.8.0 平铺）：卡身外观与显卡卡共用 -card；
      // 卡身与小字都不设 overflow / contain，在线名单的原生悬停明细（-users span 的 title）不会被裁掉。
      "." + NS + "-sys{display:flex;flex-direction:column;min-width:0}",
      "." + NS + "-sysval{white-space:normal;min-width:0;overflow-wrap:anywhere}",
      "." + NS + "-sysmeta{margin-top:4px;font-size:10px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#8b8d90);white-space:normal;overflow-wrap:anywhere}",
      // 卡片排布（0.8.1 定案 A，2027-01-02 局部改判）：弹性换行不变；auto-fill/auto-fit 这类栅格会生成放得下的
      // 「空轨道」，右侧留下一整块空白（用户实拍框 4 的根），所以这套写法在这里必须绝迹（自检按字面计数反查）。
      // 「同一行的卡自动长满」这一半已经改判：卡长到一定宽度就停（见下面 -card 的 560 上限），
      // 末行右侧允许留白——用户实拍 1735px 面板里摊到 ~850px 的超宽卡比留白更难看。
      // align-items:flex-start（0.10.x 同行卡顶部对齐）：flex 的默认 align-items 是 stretch，同一行里矮卡会被
      // 「撑满行高」——CPU / 内存系统卡只有几行小字，却被同行带进程表的高卡拉成同样高，卡内下半截整块空白
      // （无头实测：系统卡 433.50px 高，卡底到最后一个子元素之间留白 373.50px）。改成顶部对齐后每张卡只按自己的
      // 内容高、只保证顶边齐，矮卡不再被纵向拉伸。
      "." + NS + "-cards{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-start}",
      // 卡片自身就是容器：卡内降级（藏曲线、缩字号）按「卡宽」判定，不看面板宽。
      // 基宽 200px：433px 面板两列成立（200×2＋8 间距 ≤433）；宽面板里同行卡按剩余空间摊开，但只摊到上限就停。
      // 上限 560px（2027-01-02 用户定案，「宽度够宽时要更均衡地并排」三选一里选的那档）：无头实测 1735px 面板
      // 换行后落单那张带表卡会被 flex-grow 撑到 1711px、用户实拍里是两张 ~850px 超宽卡，一行只并排两张太浪费；
      // 560 是「够读进程表（PID／用户／显存／进程名／时长／结束六列不挤）」和「一行能并排更多张」的折中。
      // 换行口径不动（基宽 200／带进程表 320）；末行右侧允许留白＝0.8.1「不留空档」那条定案作废。
      // min(560px,100%) 里的 100% 是老兜底：窄面板（面板内容宽 < 560）里卡仍不许越出容器。
      "." + NS + "-card{border:1px solid var(--dsw-alias-border-l1,rgba(127,130,135,.18));border-radius:8px;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-overlay,#ffffff));padding:6px 8px;flex:1 1 200px;min-width:200px;max-width:min(560px,100%);container-type:inline-size}",
      // 带进程表的卡内容多（PID / 进程名 / 结束按钮都要宽），基宽给到 320px：按内容自适应，精简（无表）时回到 200 基。
      "." + NS + "-card-hasproc{flex:1 1 320px}",
      "." + NS + "-cardhead{display:flex;align-items:baseline;gap:6px;margin-bottom:4px}",
      "." + NS + "-cardname{font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      "." + NS + "-cardidx{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary,#545557);font-family:var(--ds-font-family-code,ui-monospace,monospace)}",
      "." + NS + "-cardstate{flex:none;font-size:10px;color:var(--dsw-alias-label-tertiary,#8b8d90);border:1px solid var(--dsw-alias-border-l2,#dcdcdc);border-radius:4px;padding:0 3px}",
      // 仪表行有曲线时是 4 个子元素，顺序＝标签 / 进度条 / 迷你曲线 / 数值（bar-always：进度条任何模式任何宽度都常驻，
      // 曲线只是够宽时额外出现；0.8.1 那条「宽卡藏条留曲线」的整行规则已删——用户要条一直在）。
      // 0.7.0 起数值列被钉成 minmax(96px,auto)：99% 只要 ~30px 也硬占 96px，进度条被挤到下限、长数值又反过来顶破卡边。
      // 现在数值列改 max-content（按内容宽）；条列 minmax(40px,1fr) 吃掉剩余；曲线固定 56px（等价 minmax(56px,56px)）。
      "." + NS + "-row{display:grid;grid-template-columns:auto minmax(40px,1fr) 56px max-content;align-items:center;gap:6px;margin:3px 0}",
      // 精简模式的利用率行：没有迷你曲线，3 个子元素（标签 / 条 / 数值），同样数值按内容、条吃剩余。
      "." + NS + "-row-nos{display:grid;grid-template-columns:auto minmax(40px,1fr) max-content;align-items:center;gap:6px;margin:3px 0}",
      "." + NS + "-label{width:max-content;font-size:10px;letter-spacing:.04em;color:var(--dsw-alias-label-secondary,#545557)}",
      "." + NS + "-spark{flex:none;width:56px;height:16px}",
      "." + NS + "-meter{flex:1;height:6px;border-radius:3px;background:var(--dsw-alias-bg-module-hover,rgba(127,130,135,.16));overflow:hidden;min-width:24px}",
      "." + NS + "-meterfill{height:100%;border-radius:3px;background:var(--dsw-alias-brand-primary,#4176e6);transition:width .4s ease}",
      "." + NS + "-meterfill-ok{background:var(--dsw-static-green-400,#4ed17e)}",
      "." + NS + "-meterfill-warm{background:var(--dsw-static-amber-400,#f7ad31)}",
      "." + NS + "-meterfill-hot{background:var(--dsw-alias-state-error-primary,#ef4444)}",
      "." + NS + "-meterfill-na{background:var(--dsw-static-neutral-400,#a2a4a6)}",
      "." + NS + "-val{text-align:right;width:max-content;max-width:100%;font-size:11px;font-family:var(--ds-font-family-code,ui-monospace,monospace);white-space:nowrap}",
      "." + NS + "-val-warm{color:var(--dsw-static-amber-400,#f7ad31)}",
      "." + NS + "-val-hot{color:var(--dsw-alias-state-error-primary,#ef4444)}",
      "." + NS + "-sub{color:var(--dsw-alias-label-tertiary,#8b8d90)}",
      // 进程块外层可横向滚（proc-overflow 兜底）：任何长内容都只滚这一块，不把卡撑破（卡自身 scrollWidth 必须等于 clientWidth）。
      // 「结束」按钮列保持在表格最后一列，滚动只滚表格内容，按钮滚到可见即可点。卡本身绝不许设 overflow:hidden（会裁悬停 title / 确认条）。
      "." + NS + "-procs{margin-top:6px;overflow-x:auto}",
      "." + NS + "-procstitle{font-size:10px;letter-spacing:.04em;color:var(--dsw-alias-label-secondary,#545557);margin-bottom:2px}",
      "." + NS + "-table{width:100%;max-width:100%;border-collapse:collapse;font-size:11px;font-family:var(--ds-font-family-code,ui-monospace,monospace)}",
      "." + NS + "-table th{text-align:left;font-weight:500;font-size:10px;color:var(--dsw-alias-label-tertiary,#8b8d90);border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,130,135,.18));padding:2px 4px}",
      // 数值列表头（PID / 显存 / 运行时长）跟着右对齐的数值同边（本条与下一条＝宽卡进程表紧凑的两侧）：
      // 实拍 1735px 面板第二行那张 ~1711px 满宽卡里六列均摊，PID 列被撑到 289.34px，表头「PID」文字右缘与
      // 格子「4158389」文字右缘差 263.28px（显存 −261.35、运行时长 −207.49）——表头与数字各看一边。
      "." + NS + "-table th." + NS + "-num{text-align:right}",
      // 宽卡里的富余宽度全部由「进程名」列吸掉（th 上 width:100%＝该列吃满表格剩余空间），其余短列按内容紧凑：
      // 同一张实拍卡里「用户」列被均摊撑到 324.61px，用户与显存之间空出 100+px。窄卡里表格已是 min-content 溢出
      // （走 -procs 横滚兜底），有富余时同样按这个口径紧凑，所以这条不挪进宽卡容器查询里。
      "." + NS + "-table th." + NS + "-col-name{width:100%}",
      "." + NS + "-table td{padding:2px 4px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,130,135,.10));vertical-align:top}",
      // 操作列常驻（sticky-action）：末列（「结束」按钮）贴进程块右缘固定——表格横滚时长名字照样滚，按钮任何档位不滚也点得到；
      // 背景必须不透明（与卡底同色），否则滚过去的内容会从按钮底下透出来；左边 1px 分隔防看穿。
      "." + NS + "-table th:last-child,." + NS + "-table td:last-child{position:sticky;right:0;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-overlay,#ffffff));box-shadow:-1px 0 0 var(--dsw-alias-border-l1,rgba(127,130,135,.18))}",
      // 整行跨格的格子不许常驻：确认条（-confirmtrow 单格）与「更多 / 暂无进程」（-sub 单格）sticky 会被滚动推位——
      // 覆盖规则写在 sticky 之后（同特异度后写胜出），只许用 position:static 摘掉。
      "." + NS + "-table ." + NS + "-confirmtrow td,." + NS + "-table td." + NS + "-sub{position:static}",
      // 数值列（PID / 显存 / 运行时长）永不折行；短列按内容自然变窄（要求 2：不再定宽）。
      "." + NS + "-table td." + NS + "-num{text-align:right;white-space:nowrap}",
      // 长文本列给上限＋省略号：进程名 22ch、用户 14ch，全名在单元格 title 里悬停可见；窄卡里再收紧（见下方卡片容器查询）。
      "." + NS + "-name{max-width:22ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:inline-block;vertical-align:bottom}",
      "." + NS + "-user{max-width:14ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:inline-block;vertical-align:bottom}",
      "." + NS + "-confirm{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:2px 0;font-family:var(--dsw-font-family,-apple-system,'Segoe UI',sans-serif)}",
      "." + NS + "-result{display:block;font-size:10px;color:var(--dsw-alias-label-tertiary,#8b8d90)}",
      "." + NS + "-result-bad{color:var(--dsw-alias-state-error-primary,#ef4444)}",
      // 窄卡降级：按「卡片自身」的容器查询判定（-card 设了 container-type:inline-size），不看面板宽。
      // 280px 阈值来历：带曲线四列全行的最小需求 = 标签 20 + 条 40 + 曲线 56 + 最长常见数值
      // 「348.66 / 503.49 GB」18ch×≈6.6px≈118 + 3×6 列距 + 18 卡边框内边距 = 270 ≤ 280，所以 280 这个阈值不动是对的。
      // 阈值以下：藏曲线、行收成三列（标签 / 条 / 数值）、条下限降到 28px——
      // 无曲线行最小 20 + 28 + 118 + 2×6 列距 + 18 = 196 ≤ 卡下限 200（留 4px 余量，scrollWidth 不溢出）。
      // bar-always：这里只藏曲线，进度条任何宽度都留着；标签与数值字号收小、数值不换行；用户 / 进程名上限收紧到 10ch / 16ch。
      "@container (max-width: 280px){." + NS + "-spark{display:none}." + NS + "-row{grid-template-columns:auto minmax(28px,1fr) max-content}." + NS + "-row-nos{grid-template-columns:auto minmax(28px,1fr) max-content}." + NS + "-label{font-size:9px}." + NS + "-val{font-size:10px}." + NS + "-sysval{font-size:10px;min-width:0}." + NS + "-sysmeta{font-size:10px;line-height:1.4}." + NS + "-user{max-width:10ch}." + NS + "-name{max-width:16ch}." + NS + "-table th,." + NS + "-table td{padding:2px 3px}}",
      // 窄卡（≤360px）里进程表六列的 min-content 会撑破卡身（lead 无头实测：269px 卡溢出 42px、205px 卡溢出 85px）：
      // 藏「运行时长」列——表头与格子都挂 -col-time 标记，整行同步少一格不会错位；时长本身还在行的 title 里，悬停可见。
      // 宽卡（>360px）保留时长列；确认条的 colspan 走 DOM 列数（6），窄卡里浏览器按可见列自动收，不会错位。
      "@container (max-width: 360px){." + NS + "-col-time{display:none}}",
      // 宽卡（卡身 ≥500px）里进程名上限放宽到 44ch：吸余量那刀把富余宽度都给了进程名列，基础 22ch 会把长命令行
      // 截得太短（完整 cmdline 一直在 td 的 title 里悬停可看，但宽卡里没必要只给 22 个字）。
      "@container (min-width: 500px){" + "." + NS + "-name{max-width:44ch}" + "}",
      // 「用户」列绝不隐藏（-col-user 后跟 display:none 必须保持 0 处，自检按这个反查；注释里刻意不写完整规则以免误报）。
      // 0.8.0 面板级窄规则只剩收小栅格间距：.cards 不再把栅格钉成单列——449px 宽面板也能两列并排（170×2＋间距放得下）；
      // 进程表列宽按内容自适应（PID / 显存 / 运行时长 / 结束这些短列自然变窄），0.7.0 那套钉死表格与定宽列整套删除。
      "@container dshgp (max-width: 560px){." + NS + "-cards{gap:6px}." + NS + "-table{font-size:10px}}"
    ].join("\n");

    const injectStyle = () => {
      if (typeof document === "undefined" || typeof document.createElement !== "function") return null;
      const old = typeof document.querySelector === "function" ? document.querySelector("style[data-plugin=" + JSON.stringify(NS) + "]") : null;
      if (old && old.remove) old.remove();
      const style = document.createElement("style");
      style.setAttribute("data-plugin", NS);
      style.textContent = CSS;
      if (document.head) document.head.appendChild(style);
      return () => {
        if (style.remove) style.remove();
      };
    };

    // ---- 小组件 ----------------------------------------------------------

    /** 迷你历史曲线；值先夹到 [min, max]，点数不足两个时只留空画布。 */
    function Sparkline(props) {
      const ref = useRef(null);
      useEffect(() => {
        const canvas = ref.current;
        if (!canvas || typeof canvas.getContext !== "function") return;
        const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
        const W = props.width;
        const Ht = props.height;
        canvas.width = Math.max(1, Math.round(W * dpr));
        canvas.height = Math.max(1, Math.round(Ht * dpr));
        const g = canvas.getContext("2d");
        if (!g) return;
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, W, Ht);
        const vals = (props.data || []).slice(-HISTORY_LEN);
        const span = Math.max(1, props.max - props.min);
        const pts = [];
        vals.forEach((v, i) => {
          if (v == null || !Number.isFinite(v)) return;
          const x = (i / Math.max(1, vals.length - 1)) * (W - 2) + 1;
          const clamped = Math.max(props.min, Math.min(props.max, v));
          const y = Ht - 2 - ((clamped - props.min) / span) * (Ht - 4);
          pts.push([x, y]);
        });
        if (pts.length < 2) return;
        g.strokeStyle = props.color;
        g.lineWidth = 1.4;
        g.lineJoin = "round";
        g.beginPath();
        g.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
        g.stroke();
      });
      return h("canvas", {
        ref,
        className: NS + "-spark",
        "aria-hidden": "true",
        style: { width: props.width + "px", height: props.height + "px" }
      });
    }

    /** 进度条；pct 为空只留轨道（宽度 0，类名记 na，方便断言「没上色」这一态）。 */
    function Bar(props) {
      const w = num(props.pct) == null ? 0 : Math.max(0, Math.min(100, props.pct));
      const name = " " + NS + "-meterfill-" + (props.tone || "na");
      return h("div", { className: NS + "-meter" }, h("div", { className: NS + "-meterfill" + name, style: { width: w + "%" } }));
    }

    /** 一行仪表：标签 + 进度条 + 迷你曲线 + 数值（数值等宽，按 tone 上色）。valClass 可选，给系统区换行用；
     * bar-always：进度条永远渲染、任何模式任何宽度都显示；spark:false（精简模式）不画迷你曲线（行挂 -row-nos）。
     * 带曲线的行挂 -row-curve——现在只是「这一行有曲线」的标记（0.8.1 的宽卡藏条规则已按用户要求删除，不再当隐藏抓手）。 */
    function GaugeRow(props) {
      const name = props.tone && props.tone !== "na" ? " " + NS + "-val-" + props.tone : "";
      const extra = props.valClass ? " " + props.valClass : "";
      const withSpark = props.spark !== false;
      return h("div", { className: NS + "-row" + (withSpark ? " " + NS + "-row-curve" : " " + NS + "-row-nos"), title: props.title },
        h("span", { className: NS + "-label" }, props.label),
        h(Bar, { pct: props.pct, tone: props.tone }),
        withSpark ? h(Sparkline, { width: 56, height: 16, min: props.min, max: props.max, data: props.data, color: toneVar(props.tone) }) : null,
        h("span", { className: NS + "-val" + name + extra },
          props.value,
          props.extra ? h("span", { className: NS + "-sub" }, " " + props.extra) : null)
      );
    }

    /** 一个进程行；正常态显示「结束」按钮，确认态整行换成确认条。 */
    function ProcessRow(props) {
      const p = props.proc;
      const t = props.t;
      const allow = props.allowKill;
      const kill = allow && props.kill;
      if (allow && props.confirming) {
        const label = truncate(baseName(p), 28);
        return h("tr", { className: NS + "-confirmtrow", key: p.pid },
          h("td", { colSpan: props.columns },
            h("span", { className: NS + "-confirm" },
              h("span", null, t("killConfirm", { name: label, pid: p.pid })),
              h("button", {
                className: NS + "-btn " + NS + "-btn-kill",
                disabled: kill && kill.phase === "pending",
                onClick: () => props.onRequest(p.pid, "term")
              }, t("kill")),
              h("button", {
                className: NS + "-btn " + NS + "-btn-kill",
                disabled: kill && kill.phase === "pending",
                onClick: () => props.onRequest(p.pid, "kill")
              }, t("killForce")),
              h("button", { className: NS + "-btn", onClick: () => props.onCancel() }, t("cancel"))
            )
          )
        );
      }
      const name = truncate(baseName(p), 32);
      const cmdline = (p.cmdline || p.name || "") + "";
      // proc-overflow：时长文本同时挂在行的 title 里——窄卡里时长列被 CSS 藏掉后，悬停这一行仍能看到。
      return h("tr", { key: p.pid, title: t("colUptime") + " " + fmtProcUptime(p.uptimeS) },
        h("td", { className: NS + "-num" }, p.pid == null ? "—" : String(p.pid)),
        // 用户格不再被窄容器藏掉：格内用 -user span 截短（省略号），完整用户名一直在 td 的 title 里；
        // user 为 null 时显示 —，绝不空白、绝不出现 undefined。
        h("td", { className: NS + "-col-user", title: p.user || "—" }, h("span", { className: NS + "-user" }, p.user || "—")),
        h("td", { className: NS + "-num" }, fmtGb(p.memMiB)),
        h("td", { title: cmdline || "—" }, h("span", { className: NS + "-name" }, name || "—")),
        h("td", { className: NS + "-num " + NS + "-col-time" }, fmtProcUptime(p.uptimeS)),
        // 第二个参数是 props 位，必须留 null；否则第一个子元素会被当成 props 展开，按钮消失。
        h("td", null,
          allow
            ? h("button", {
                className: NS + "-btn " + NS + "-btn-kill",
                disabled: kill && kill.phase === "pending",
                title: t("kill"),
                onClick: () => props.onAsk(p.pid)
              }, t("kill"))
            : null,
          kill && kill.phase === "pending" ? h("span", { className: NS + "-result" }, t("killPending")) : null,
          kill && kill.phase === "done" ? h("span", { className: NS + "-result" }, t("killed")) : null,
          kill && kill.phase === "failed" ? h("span", { className: NS + "-result " + NS + "-result-bad" }, t("killFailed", { reason: kill.reason || t("unknown") })) : null
        )
      );
    }

    /** 一张卡的进程表：按显存降序，超出 maxProcesses 折叠成一行。 */
    function ProcessTable(props) {
      const t = props.t;
      const list = (Array.isArray(props.processes) ? props.processes.slice() : []).sort(
        (a, b) => (num(b.memMiB) ?? -1) - (num(a.memMiB) ?? -1)
      );
      const limit = props.limit;
      const shown = list.slice(0, limit);
      const columns = 6;
      const rows = shown.map((p) => h(ProcessRow, {
        key: p.pid,
        proc: p,
        t,
        kill: props.killState ? props.killState[p.pid] : undefined,
        allowKill: props.allowKill,
        columns,
        confirming: props.confirmPid === p.pid,
        onRequest: props.onRequest,
        onAsk: props.onAsk,
        onCancel: props.onCancel
      }));
      if (list.length > shown.length) {
        rows.push(h("tr", { key: "__more" },
          h("td", { colSpan: columns, className: NS + "-sub" }, t("more", { n: list.length - shown.length }))));
      }
      return h("div", { className: NS + "-procs" },
        h("div", { className: NS + "-procstitle" }, t("processes")),
        h("table", { className: NS + "-table" },
          h("thead", null, h("tr", null,
            // 表头类名＝列对齐与吸余量的挂载点：数值列表头挂 -num（右对齐，跟数值同边），
            // 「进程名」表头挂 -col-name（width:100%，吸掉宽卡富余宽度）。
            // 「用户」表头与末列「结束」表头刻意不加类名——前者只许带 -col-user（任何规则都不许藏这一列），
            // 后者要保持末列不带类名，sticky 常驻那条只按 th:last-child / td:last-child 走。
            h("th", { className: NS + "-num" }, t("colPid")),
            h("th", { className: NS + "-col-user" }, t("colUser")),
            h("th", { className: NS + "-num" }, t("colMem")),
            h("th", { className: NS + "-col-name" }, t("colName")),
            h("th", { className: NS + "-num " + NS + "-col-time" }, t("colUptime")),
            h("th", null, t("colKill"))
          )),
          shown.length === 0
            ? h("tbody", null, h("tr", null, h("td", { colSpan: columns, className: NS + "-sub" }, t("noProcs"))))
            : h("tbody", null, rows)
        )
      );
    }

    /** 精简模式只留利用率一行（不带迷你曲线），进程表由 GpuPanel 决定。 */
    function GpuCard(props) {
      const g = props.gpu;
      const t = props.t;
      const rec = props.rec || {};
      const minimal = props.minimal === true;
      const memPct = memPctOf(g);
      const powerPct = powerPctOf(g);
      const utilTone = tone("util", g.utilPct);
      const memTone = tone("mem", memPct);
      const tempTone = tone("temp", g.tempC);
      const powerTone = tone("power", powerPct);
      const fanText = t("fan") + " " + fmtPct(g.fanPct) + " · " + t("sm") + " " + fmtClock(g.clockSm) + "/" + fmtClock(g.clockMaxSm) + " MHz";
      // 带进程表（该卡真有进程且开了表）的卡挂 -card-hasproc：基宽 320px，按内容给表格腾地方；
      // 隐藏进程表或空进程列表时回到 200px 基宽。
      const withProcTable = !!props.showProcesses && Array.isArray(g.processes) && g.processes.length > 0;
      return h("div", { className: NS + "-card" + (withProcTable ? " " + NS + "-card-hasproc" : "") },
        h("div", { className: NS + "-cardhead" },
          h("span", { className: NS + "-cardname", title: g.name || "—" }, g.name || "—"),
          g.index == null ? null : h("span", { className: NS + "-cardidx" }, "#" + g.index),
          g.pstate ? h("span", { className: NS + "-cardstate" }, String(g.pstate)) : null
        ),
        h(GaugeRow, {
          label: t("util"),
          title: "GPU " + t("util"),
          min: 0,
          max: 100,
          data: rec.util || [],
          pct: num(g.utilPct),
          tone: utilTone,
          value: fmtPct(g.utilPct),
          spark: !minimal
        }),
        minimal ? null : h(GaugeRow, {
          label: t("mem"),
          title: "VRAM " + t("mem"),
          min: 0,
          max: 100,
          data: rec.mem || [],
          pct: memPct,
          tone: memTone,
          value: fmtGbPair(g.memUsedMiB, g.memTotalMiB)
        }),
        minimal ? null : h(GaugeRow, {
          label: t("temp"),
          title: "GPU " + t("temp"),
          min: 30,
          max: 95,
          data: rec.temp || [],
          pct: tempPctOf(g),
          tone: tempTone,
          value: num(g.tempC) == null ? "—" : Math.round(g.tempC) + "℃",
          extra: num(g.memTempC) == null ? null : t("memTemp") + " " + Math.round(g.memTempC) + "℃"
        }),
        minimal ? null : h(GaugeRow, {
          label: t("power"),
          title: "GPU " + t("power"),
          min: 0,
          max: 100,
          data: rec.power || [],
          pct: powerPct,
          tone: powerTone,
          value: fmtW(g.powerW),
          extra: fanText
        }),
        props.showProcesses
          ? h(ProcessTable, {
              processes: g.processes,
              limit: props.maxProcs,
              t,
              killState: props.killState,
              allowKill: props.allowKill,
              confirmPid: props.confirmPid,
              onRequest: props.onRequest,
              onAsk: props.onAsk,
              onCancel: props.onCancel
            })
          : null
      );
    }

    // ---- 展示层（不取数，可单独自检） ------------------------------------

    /**
     * 纯展示层：根据快照渲染卡片列表；不碰定时器，也不发请求。
     * @param props - 快照、设置、历史缓冲、文案与结束进程的回 call。
     * @returns 卡片列表或空态 / 失败态提示。
     */
    /** 小字拼接：全是纯文本段时整行一个字符串（渲染输出与旧版逐字节一致）；有 span 才拆成子节点数组。 */
    const metaNodeOf = (parts) => (parts.every((bit) => typeof bit === "string")
      ? parts.join(" · ")
      : parts.flatMap((bit, i) => (i > 0 ? [" · ", bit] : [bit])));

    /**
     * 系统卡（0.8.0 平铺布局）：CPU 与内存各一张，和显卡卡同进 -cards 栅格（不再卡在栅格外横条）。
     * - kind="cpu"：标签 + 百分比 + 条；小字「核数 · 负载 · 已开机 · 在线名单」。
     *   「已开机 / 在线 N 人」从旧系统横条搬进这张卡；在线名单的逐会话明细仍挂在 -users span 的
     *   title 上（原生悬停），卡身与小字都不设 overflow / contain，明细不会被裁掉。
     * - kind="mem"：标签 + 已用/总量 + 条；小字含可用内存。
     * - 平台 / 架构 / 主机名的悬停入口保留，两张卡都挂（title）。
     * - 读不到的字段照旧逐段兜底：数值显示 —、小字段直接省略，绝不渲染 undefined、绝不整卡空白；
     *   system 各字段全 null 的坏快照下两张卡也照样渲染。老快照没有 system 键时由 GpuPanel 决定整对不渲染。
     */
    function SysCard(props) {
      const sys = props.system || {};
      const t = props.t;
      const rec = (props.history || {})[SYS_KEY] || {};
      // 平台 / 架构 / 主机名只进悬停提示，不占版面：非 Linux 上没有负载，这里解释原因。
      const platBits = [sys.platform, sys.arch, sys.hostname].filter((v) => typeof v === "string" && v.trim() !== "");
      const sysTitle = t("sysTitle") + (platBits.length > 0 ? "（" + platBits.join(" ") + "）" : "");
      const metaParts = [];
      if (props.kind === "mem") {
        const memPct = ratioOf(sys.memUsedMiB, sys.memTotalMiB);
        // 交换不再采集（宿主统一用 node:os，没有跨平台的 swap 口径）：旧快照里带 swapTotalMiB 也不画。
        if (num(sys.memAvailMiB) != null) metaParts.push(t("avail") + " " + fmtGb(sys.memAvailMiB));
        return h("div", { className: NS + "-card " + NS + "-sys", title: sysTitle },
          h(GaugeRow, {
            label: t("sysMem"),
            title: t("sysMem"),
            min: 0,
            max: 100,
            data: rec.mem || [],
            pct: memPct,
            tone: tone("ratio", memPct),
            value: fmtGbPair(sys.memUsedMiB, sys.memTotalMiB),
            valClass: NS + "-sysval"
          }),
          metaParts.length > 0 ? h("div", { className: NS + "-sysmeta" }, metaNodeOf(metaParts)) : null
        );
      }
      const cpu = num(sys.cpuPct);
      // CPU 小字：核数与 1/5/15 分钟负载（0.8.0 从数值格内挪到小字行）＋已开机＋在线名单。
      const cores = num(sys.cpuCores);
      if (cores != null && cores > 0) metaParts.push(t("cores", { n: Math.round(cores) }));
      const loads = [sys.load1, sys.load5, sys.load15].map(num).filter((v) => v != null);
      if (loads.length > 0) metaParts.push(t("load") + " " + loads.map(fmtLoad).join(" / "));
      // 已开机秒数：优先 uptimeS，没有再从 bootAtMs 反推；不在可信区间内（含 bootAtMs 是坏值）整段不显示。
      const upText = fmtUptime(uptimeSecondsOf(sys, Date.now()), props.lang);
      if (upText != null) metaParts.push(t("up", { t: upText }));
      // 登录名单：行内只有「在线 N 人：…」＋最多 4 个名字，每人明细放悬停 title；
      // 宿主拿不到名单（users 缺失 / null）就回退显示运行账号，这一行绝不空、绝不显示 undefined。
      const usersInfo = usersSummaryOf(sys, props.lang, t);
      if (usersInfo != null) {
        metaParts.push(usersInfo.title == null
          ? usersInfo.inline
          : h("span", { key: "users", className: NS + "-users", title: usersInfo.title }, usersInfo.inline));
      }
      return h("div", { className: NS + "-card " + NS + "-sys", title: sysTitle },
        h(GaugeRow, {
          label: t("cpu"),
          title: t("cpu"),
          min: 0,
          max: 100,
          data: rec.cpu || [],
          pct: cpu,
          tone: tone("ratio", cpu),
          value: fmtPct1(cpu),
          valClass: NS + "-sysval"
        }),
        metaParts.length > 0 ? h("div", { className: NS + "-sysmeta" }, metaNodeOf(metaParts)) : null
      );
    }

    function GpuPanel(props) {
      const snapshot = props.snapshot;
      const prefs = mergePrefs(props.prefs);
      const t = typeof props.t === "function" ? props.t : makeT("");
      const history = props.history || {};
      const killState = props.killState || {};
      const [confirmPid, setConfirmPid] = useState(null);
      useEffect(() => {
        if (confirmPid == null) return;
        const timer = setTimeout(() => setConfirmPid(null), CONFIRM_MS);
        return () => clearTimeout(timer);
      }, [confirmPid]);
      // 快照换了就收回确认条，避免对着已经不在的进程点按钮。
      useEffect(() => {
        setConfirmPid(null);
      }, [snapshot && snapshot.ts]);

      const issue = props.remoteIssue;
      const remote = props.remote || isRemote(snapshot);
      const retryMs = num(issue && issue.retryMs) ?? num(snapshot && snapshot.retryAfterMs);
      const hasIssue = !!issue || snapshot?.stale === true;
      const noticeParts = [];
      if (hasIssue) {
        if (snapshot?.ok === true) noticeParts.push(t("staleSample"));
        if (issue?.unreachable) noticeParts.push(t("unreachable"));
        else if (issue?.reason || snapshot?.reason) noticeParts.push(t("failed", { reason: String(issue?.reason || snapshot.reason) }));
        else if (snapshot?.ok !== true) noticeParts.push(t("failed", { reason: t("unknown") }));
        if (prefs.paused) noticeParts.push(t("retryPaused"));
        else if (retryMs != null && retryMs > 0) noticeParts.push(t("retryAfter", { s: Math.ceil(retryMs / 100) / 10 }));
        else noticeParts.push(t("retrying"));
      }
      const notice = hasIssue ? h("div", { className: NS + "-warn", role: "status" }, noticeParts.join(" · ")) : null;
      if (snapshot == null) return h("div", { className: NS + "-body" }, notice || h("div", { className: NS + "-note" }, t(prefs.paused ? "pausedEmpty" : props.failures > 0 ? "retrying" : "loading")));
      // 平铺布局（0.8.0）：CPU 卡、内存卡是 -cards 栅格的前两张（顺序 CPU、内存、GPU0…）；
      // 老快照没有 system 键就出不来系统卡（向后兼容）。GPU 读取失败时也照画系统卡：nvidia-smi 挂了，CPU / 内存还得看得见。
      const sysCards = snapshot.system && typeof snapshot.system === "object"
        ? [
            h(SysCard, { key: "sys-cpu", kind: "cpu", system: snapshot.system, t, lang: props.lang || "", history }),
            h(SysCard, { key: "sys-mem", kind: "mem", system: snapshot.system, t, lang: props.lang || "", history })
          ]
        : [];
      if (snapshot.ok === false) {
        return h("div", { className: NS + "-body" },
          h("div", { className: NS + "-cards" }, sysCards),
          notice || h("div", { className: NS + "-note " + NS + "-note-bad" }, t("failed", { reason: snapshot.reason ? String(snapshot.reason) : t("unknown") })));
      }
      const gpus = sortGpus(snapshot.gpus, prefs.sort);
      const processesNotice = snapshot.processesUnavailable === true && prefs.showProcesses
        ? h("div", { className: NS + "-note" }, t("processesUnavailable")) : null;
      if (gpus.length === 0) {
        return h("div", { className: NS + "-body" },
          notice, processesNotice,
          h("div", { className: NS + "-cards" }, sysCards),
          h("div", { className: NS + "-note" }, t("noGpus")));
      }
      const allowKill = !remote && allowKillOf(snapshot);
      const maxProcs = maxProcsOf(snapshot);
      // 本机精简照旧隐藏进程；远程精简只简化仪表，进程表跟随勾选。
      const showProcs = prefs.showProcesses && snapshot.processesUnavailable !== true && (!prefs.minimal || remote);
      const onRequest = (pid, signal) => {
        setConfirmPid(null);
        if (typeof props.onKillRequest === "function") props.onKillRequest(pid, signal);
      };
      return h("div", { className: NS + "-body" },
        notice, processesNotice,
        h("div", { className: NS + "-cards" }, sysCards.concat(gpus.map((g) => h(GpuCard, {
          key: gpuKey(g),
          gpu: g,
          rec: history[gpuKey(g)],
          t,
          minimal: prefs.minimal,
          showProcesses: showProcs,
          maxProcs,
          allowKill,
          killState,
          confirmPid,
          onRequest,
          onAsk: (pid) => setConfirmPid(pid),
          onCancel: () => setConfirmPid(null)
        }))))
      );
    }

    /** 顶部控制条：状态点 + 标题 + 暂停 + 间隔 + 排序 + 进程表开关 + 驱动/CUDA/采样时间。 */
    function ControlBar(props) {
      const prefs = mergePrefs(props.prefs);
      const snapshot = props.snapshot;
      const t = props.t;
      const setPrefs = props.setPrefs;
      // 精简模式：顶栏小字只藏「驱动 / CUDA / 最后采样」三段（默认不精简时输出与旧版逐段一致）；
      // 「已暂停」提示两种模式都留着。
      const metaBits = prefs.minimal
        ? []
        : [
            t("driver") + " " + (snapshot && snapshot.driver ? String(snapshot.driver) : "—"),
            t("cuda") + " " + (snapshot && snapshot.cuda ? String(snapshot.cuda) : "—"),
            t("lastSample") + " " + (snapshot && snapshot.ts ? fmtTime(snapshot.ts) : "—")
          ];
      if (prefs.paused) metaBits.push(t("paused"));
      const meta = metaBits.join(" · ");
      const stale = snapshot?.ok === true && (props.remoteIssue || snapshot.stale);
      return h("div", { className: NS + "-bar" },
        // 状态点带悬停说明：颜色照旧（含 stale 染黄的既有逻辑），只是把原因写进 title。
        h("span", {
          className: NS + "-dot " + NS + "-dot-" + (stale ? "warn" : statusOf(snapshot, props.failures)),
          title: statusTipOf(snapshot, props.failures, t, stale)
        }),
        h("span", { className: NS + "-title" }, stale ? t("title") + " · " + t("staleShort") : t("title")),
        h("button", {
          className: NS + "-btn",
          title: prefs.paused ? t("resume") : t("pause"),
          onClick: () => setPrefs({ ...prefs, paused: !prefs.paused })
        }, prefs.paused ? t("resume") : t("pause")),
        h("select", {
          className: NS + "-select",
          title: t("interval"),
          value: String(prefs.pollMs),
          onChange: (event) => setPrefs({ ...prefs, pollMs: Number(event.target.value) || DEFAULTS.pollMs })
        }, POLL_OPTIONS.map((ms) => h("option", { key: ms, value: String(ms) }, ms < 1000 ? ms + "ms" : ms / 1000 + "s"))),
        h("select", {
          className: NS + "-select",
          title: t("sort"),
          value: prefs.sort,
          onChange: (event) => setPrefs({ ...prefs, sort: String(event.target.value) })
        }, SORT_OPTIONS.map((mode) => h("option", { key: mode, value: mode }, t(mode === "index" ? "sortIndex" : mode === "mem" ? "sortMem" : "sortUtil")))),
        h("select", {
          className: NS + "-select",
          title: t("sshHost"),
          value: props.hostAlias || "",
          onFocus: () => props.loadHosts && props.loadHosts(),
          onChange: (event) => props.setHostAlias(String(event.target.value || ""))
        }, [h("option", { key: "local", value: "" }, t("localHost"))].concat((props.hostAliases || []).map((alias) => h("option", { key: "ssh:" + alias, value: alias }, alias)))),
        h("label", { className: NS + "-check", title: t("showProcesses") },
          h("input", { type: "checkbox", checked: !!prefs.showProcesses, onChange: (event) => setPrefs({ ...prefs, showProcesses: !!event.target.checked }) }),
          t("showProcesses")),
        // 精简显示开关：两种模式都能点到（-bar 本来就 flex-wrap:wrap，窄面板里整排按钮会换行）。
        h("label", { className: NS + "-check", title: t("minimal") },
          h("input", { type: "checkbox", checked: !!prefs.minimal, onChange: (event) => setPrefs({ ...prefs, minimal: !!event.target.checked }) }),
          t("minimal")),
        h("label", { className: NS + "-check", title: t("autoOpen") },
          h("input", { type: "checkbox", checked: props.autoOpen !== false, onChange: (event) => props.setAutoOpen(event.target.checked) }),
          t("autoOpen")),
        h("span", { className: NS + "-meta" }, meta)
      );
    }

    // ---- 页签体：只管 useTabInfo / 取数 / 定时器 -------------------------

    function GpuTabBody(props) {
      const useTabInfo = props.useTabInfo;
      const ctx = props.ctx;
      // 精简开关按挂载位置各存一份：右侧页签走 MINIMAL_KEY_TAB（不传时的默认），
      // 底栏包装 GpuBottomTab 显式传 minimalKey: MINIMAL_KEY_BOTTOM，两份互不影响。
      const minimalKey = typeof props.minimalKey === "string" && props.minimalKey ? props.minimalKey : MINIMAL_KEY_TAB;
      const sessionId = props.sessionId;
      const info = useTabInfo();
      const visible = !!(info && info.tab && info.tab.visible);
      const tabSignal = info && info.tab && info.tab.signal;
      const [prefs, setPrefsState] = useState(() => loadPrefs(minimalKey));
      const [snapshot, setSnapshot] = useState(null);
      const [failures, setFailures] = useState(0);
      const [remoteIssue, setRemoteIssue] = useState(null);
      const [killState, setKillState] = useState({});
      const [autoOpen, setAutoOpenState] = useState(() => loadAutoOpen());
      const [hostAliases, setHostAliases] = useState([]);
      const [hostAlias, setHostAliasState] = useState(() => loadHost(sessionId));
      const [lang, setLang] = useState(() => localeId(ctx));
      const historyRef = useRef({});
      const histKeyRef = useRef("");
      const remoteTsRef = useRef(null);
      const remoteRetryAt = useRef(0);
      const selectedHost = useRef(hostAlias);
      const prefsRef = useRef(prefs);
      prefsRef.current = prefs;

      const t = useMemo(() => makeT(lang), [lang]);
      useEffect(() => {
        const refresh = () => setLang(localeId(ctx));
        const off = subscribeLang(refresh);
        return off;
      }, [ctx]);

      // 改设置同时落盘（无痕模式写入失败静默）。
      const setPrefs = (next) => {
        const clean = mergePrefs(next);
        setPrefsState(clean);
        savePrefs(clean, minimalKey);
      };
      const setAutoOpen = (value) => {
        const clean = value === true;
        setAutoOpenState(clean);
        saveAutoOpen(clean);
      };
      const setHostAlias = (value) => {
        const clean = typeof value === "string" ? value : "";
        if (clean === selectedHost.current) return;
        selectedHost.current = clean;
        setHostAliasState(clean);
        saveHost(sessionId, clean);
        setSnapshot(null);
        setFailures(0);
        setRemoteIssue(null);
        historyRef.current = {};
        histKeyRef.current = "";
        remoteTsRef.current = null;
        remoteRetryAt.current = 0;
      };
      const loadHosts = () => {
        fetch(routeUrl("dsh-gpu-top/hosts"), { cache: "no-store" })
          .then((res) => res.ok ? res.json() : null)
          .then((data) => {
            if (!data || data.ok !== true || !Array.isArray(data.hosts)) return;
            const aliases = data.hosts.filter((item) => typeof item === "string");
            setHostAliases(aliases);
          })
          .catch(() => undefined);
      };

      const clearSettled = (prev) => {
        const keys = Object.keys(prev).filter((k) => prev[k] && prev[k].phase === "pending");
        if (keys.length === Object.keys(prev).length) return prev;
        if (keys.length === 0) return Object.keys(prev).length === 0 ? prev : {};
        const next = {};
        for (const k of keys) next[k] = prev[k];
        return next;
      };

      useEffect(() => {
        if (!shouldPoll({ visible, paused: prefs.paused }) || tabSignal?.aborted) return;
        let alive = true;
        let timer = 0;
        const delay = () => {
          const ms = num(prefsRef.current.pollMs);
          return ms == null ? DEFAULTS.pollMs : Math.max(MIN_POLL_MS, ms);
        };
        // 请求锁只属于这次轮询。切换主机时取消旧请求，不能让它挡住新主机首帧。
        let request = null;
        let deadline;
        const active = () => alive && !tabSignal?.aborted && selectedHost.current === hostAlias;
        const poll = async () => {
          if (!active() || request) return;
          const controller = request = new AbortController();
          const { signal } = controller;
          const pollMs = delay();
          const startedAt = Date.now();
          let backoffMs = null;
          const nextDelay = () => backoffMs ?? Math.max(0, pollMs - (Date.now() - startedAt));
          // 首帧可能从长连接退回单次采样（各 30 秒），另留 5 秒网络余量。
          if (hostAlias) deadline = setTimeout(() => controller.abort(), 65000);
          try {
            const snapshotPath = hostAlias
              ? "dsh-gpu-top/remote-snapshot?host=" + encodeURIComponent(hostAlias) + "&pollMs=" + pollMs
              : "dsh-gpu-top/snapshot";
            const res = await fetch(routeUrl(snapshotPath), { cache: "no-store", signal });
            const badAlias = !!hostAlias && res.status === 400;
            if (!res.ok && !badAlias) throw new Error("HTTP " + res.status);
            const data = await res.json();
            if (!data || typeof data !== "object") throw new Error("bad payload");
            if (badAlias && (data.ok !== false || typeof data.reason !== "string" || !data.reason)) throw new Error("bad alias payload");
            if (!active()) return;
            if (signal.aborted) throw new Error("snapshot timed out");
            if (hostAlias) {
              if (data.ok !== true && data.ok !== false) throw new Error("bad payload");
              const retry = num(data.retryAfterMs);
              if (retry != null && retry > 0) {
                backoffMs = Math.min(2147483647, retry);
                remoteRetryAt.current = Date.now() + backoffMs;
              } else {
                remoteRetryAt.current = 0;
                if (data.ok === false || data.stale === true) backoffMs = pollMs;
              }
              if (data.ok === true) {
                const ts = num(data.ts);
                // 旧快照仍可展示；同一采样或迟到的旧采样都不应让曲线前进。
                if (ts != null && (remoteTsRef.current == null || ts > remoteTsRef.current)) {
                  remoteTsRef.current = ts;
                  if (data.stale !== true) pushHistory(historyRef, histKeyRef, data);
                }
                setSnapshot(data);
              } else {
                // 暂无新数据时保留这台主机最后一份成功快照，不把错误响应的 ts 当采样时间。
                setSnapshot((prev) => prev?.ok === true ? prev : data);
              }
              if (data.ok === false || data.stale === true) {
                setRemoteIssue({ reason: data.reason, retryMs: nextDelay() });
                setFailures((n) => n + 1);
              } else {
                setRemoteIssue(null);
                setFailures(0);
              }
              return;
            }
            if (data.ok === true) {
              pushHistory(historyRef, histKeyRef, data);
              setFailures(0);
              setKillState(clearSettled);
            } else {
              setFailures((n) => n + 1);
            }
            setSnapshot(data);
          } catch (error) {
            // 网络抖动或页签销毁：保留上一份快照，不闪空白。
            if (!active()) return;
            if (hostAlias) {
              backoffMs = pollMs;
              setRemoteIssue({ unreachable: true, retryMs: backoffMs });
            }
            setFailures((n) => n + 1);
          } finally {
            clearTimeout(deadline);
            request = null;
            // 远程等待本次响应再排下一次，服务端要求的等待期间不再发请求。
            if (hostAlias && active()) timer = setTimeout(poll, nextDelay());
          }
        };
        const tick = () => {
          if (!alive) return;
          void poll();
          timer = setTimeout(tick, delay());
        };
        if (hostAlias) {
          const remaining = remoteRetryAt.current - Date.now();
          if (remaining > 0) timer = setTimeout(poll, remaining);
          else void poll();
        } else {
          void poll();
          timer = setTimeout(tick, delay());
        }
        const stop = () => {
          alive = false;
          clearTimeout(timer);
          clearTimeout(deadline);
          request?.abort();
        };
        if (tabSignal?.addEventListener) {
          tabSignal.addEventListener("abort", stop, { once: true });
          return () => {
            stop();
            tabSignal.removeEventListener("abort", stop);
          };
        }
        return stop;
      }, [visible, prefs.paused, prefs.pollMs, tabSignal, hostAlias]);

      const requestKill = async (pid, signalName) => {
        if (hostAlias || !allowKillOf(snapshot)) return;
        const id = num(pid);
        if (id == null || (signalName !== "term" && signalName !== "kill")) return;
        setKillState((prev) => ({ ...prev, [id]: { phase: "pending", signal: signalName } }));
        try {
          const res = await fetch(routeUrl("dsh-gpu-top/kill"), {
            method: "POST",
            cache: "no-store",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ pid: id, signal: signalName }),
            signal: tabSignal
          });
          let body = null;
          try {
            body = await res.json();
          } catch (error) {
            body = null;
          }
          if (tabSignal && tabSignal.aborted) return;
          if (body && body.ok === true) {
            setKillState((prev) => ({ ...prev, [id]: { phase: "done", signal: signalName } }));
          } else {
            const reason = body && body.reason ? String(body.reason) : "HTTP " + res.status;
            setKillState((prev) => ({ ...prev, [id]: { phase: "failed", signal: signalName, reason } }));
          }
        } catch (error) {
          if (tabSignal && tabSignal.aborted) return;
          const reason = error && error.message ? String(error.message) : String(error);
          setKillState((prev) => ({ ...prev, [id]: { phase: "failed", signal: signalName, reason } }));
        }
      };

      return h("div", { className: NS, "data-gpu-top": "1" },
        h(ControlBar, { snapshot, prefs, failures, remoteIssue, t, setPrefs, autoOpen, setAutoOpen,
          hostAliases: hostAlias && !hostAliases.includes(hostAlias) ? [hostAlias, ...hostAliases] : hostAliases,
          hostAlias, setHostAlias, loadHosts }),
        !hostAlias && snapshot && failures >= 3 ? h("div", { className: NS + "-warn" }, t("unreachable")) : null,
        h(GpuPanel, { snapshot, prefs, failures, remote: !!hostAlias, remoteIssue, history: historyRef.current, t, lang, onKillRequest: requestKill, killState })
      );
    }

    // ---- 底栏包装：dsh-better-sidebar 的底栏卡片组件 ----------------------
    // 它发来的 props 是 TabComponentProps：有 ctx / visible（底栏打开且该页签激活），
    // 没有 signal，也没有宽高。这里把它适配成 GpuTabBody 要的 { ctx, useTabInfo }。
    // useTabInfo 只在 visible 变化时重建：GpuTabBody 的轮询依赖读的是其中的 visible /
    // signal，引用或 signal 每次渲染都新造，会让轮询被反复重启。
    // signal 留 undefined → 走轮询 effect 的兜底分支（自建 AbortController，组件卸载即停）。
    // 矮面板（最低 120px）不破版：根容器本来就是 height:100%;min-height:0 + 内部滚动，
    // 窄/矮收拢由样式里的 @container dshgp 规则负责，这里不动结构。
    function GpuBottomTab(props) {
      const ctx = props && props.ctx;
      const visible = !!(props && props.visible === true);
      const useTabInfo = useMemo(() => {
        const info = { tab: { visible, signal: undefined } };
        return () => info;
      }, [visible]);
      // 底栏挂载走自己的精简键（MINIMAL_KEY_BOTTOM）：页签与底栏各自记住、互不影响。
      return h(GpuTabBody, { ctx, sessionId: props && props.sessionId, useTabInfo, minimalKey: MINIMAL_KEY_BOTTOM });
    }

    // ---- 插件入口 --------------------------------------------------------

    /**
     * 注册页签类型（阶段一）与页签体（阶段二），并注入样式。
     * @param ctx - 带 slots / sidebarRightTabs / locale 的宿主 Context。
     */
    function apply(ctx) {
      if (!ctx || !ctx.slots || !ctx.sidebarRightTabs) {
        console.warn("[" + NS + "] slots / sidebarRightTabs 不可用，页签未挂载");
        return;
      }
      // 每个会话只自动打开一次；开关存 localStorage，默认开启。
      if (ctx.sidebarRight && ctx.sidebarRight.mounted && typeof ctx.sidebarRight.mounted.subscribe === "function") {
        const key = NS + ":auto-open";
        const doneKey = NS + ":opened-sessions";
        const enabled = () => {
          try { return localStorage.getItem(key) !== "false"; } catch (error) { return true; }
        };
        const mark = (sessionId) => {
          try {
            const old = JSON.parse(localStorage.getItem(doneKey) || "[]");
            const ids = Array.isArray(old) ? old.filter((x) => typeof x === "string") : [];
            if (!ids.includes(String(sessionId))) localStorage.setItem(doneKey, JSON.stringify(ids.concat(String(sessionId)).slice(-200)));
            return ids.includes(String(sessionId));
          } catch (error) { return false; }
        };
        const openForSession = (sessionId) => {
          if (!sessionId || !enabled() || mark(sessionId)) return;
          try { ctx.sidebarRight.openTabIn(sessionId, "gpu-top"); } catch (error) { console.warn("[" + NS + "] auto-open failed", error); }
        };
        const openCurrentSession = () => {
          try { openForSession(ctx.sidebarRight.mounted.getSnapshot()); } catch (error) { /* 未连接时等待 mounted 推送 */ }
        };
        const off = ctx.sidebarRight.mounted.subscribe(openCurrentSession);
        openCurrentSession();
        if (typeof ctx.effect === "function") ctx.effect(() => () => { if (typeof off === "function") off(); }, NS + ": auto-open");
      }
      const disposeStyle = injectStyle();
      if (disposeStyle) ctx.effect(() => disposeStyle, NS + ": stylesheet");

      ctx.effect(() => {
        const off = typeof ctx.on === "function"
          ? ctx.on("locale/change", () => {
              for (const fn of Array.from(langListeners)) {
                try {
                  fn();
                } catch (error) {
                  /* 单个订阅者失败不影响其它页签 */
                }
              }
            })
          : null;
        return () => {
          if (typeof off === "function") off();
        };
      }, NS + ": locale");

      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: NS,
        kind: "gpu-top",
        priority: "extension",
        keepMounted: true,
        title: () => makeT(localeId(ctx))("title"),
        guide: [{
          id: "monitor",
          order: 40,
          title: () => makeT(localeId(ctx))("title"),
          description: () => makeT(localeId(ctx))("guideDesc"),
          icon: GpuArtwork
        }]
      }), NS + ": type");

      ctx.effect(() => ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
        name: "sidebar.right.pane.tab",
        key: NS,
        // 右侧页签挂载：显式带上本位置的精简键（MINIMAL_KEY_TAB）。
        inject: (sessionId) => ({ ctx, sessionId, minimalKey: MINIMAL_KEY_TAB })
      }, GpuTabBody)), NS + ": body");

      // 可选依赖：装了 dsh-better-sidebar 时，把它自己的底栏注册一份。
      // ctx.inject 只有依赖全部就位才会激活 → 没装 better-sidebar 时回调根本不跑，
      // 所以 betterSidebar 不进 exports.inject（进了会把可选变成硬依赖）。
      // bottomOnly:true → 只进底栏，不往官方右列再镜像页签（同一 kind 同一 band 只许
      // 一个 extension，重复注册宿主会抛错）。
      if (typeof ctx.inject === "function") {
        let bottomWarned = false;
        ctx.inject(["betterSidebar"], (bs) => {
          const svc = bs && typeof bs.get === "function" ? bs.get("betterSidebar") : null;
          if (!svc || typeof svc.registerTab !== "function" || typeof bs.effect !== "function") return;
          bs.effect(() => {
            try {
              const dispose = svc.registerTab({
                id: NS,
                title: () => makeT(localeId(ctx))("title"),
                icon: (size) => h(GpuArtwork, { size }),
                order: 42,
                single: true,
                bottomOnly: true,
                component: GpuBottomTab
              });
              return typeof dispose === "function" ? dispose : undefined;
            } catch (error) {
              // 重复 id / 对方版本不支持：吞掉并留一次性提醒，官方右列页签不受影响。
              if (!bottomWarned) {
                bottomWarned = true;
                console.warn("[" + NS + "] 底栏注册失败（右侧页签不受影响）：" + (error && error.message ? String(error.message) : String(error)));
              }
            }
          }, NS + ": bottom tab");
        });
      }
    }

    /** 页签与引导卡片用的显卡图标（自绘，不依赖 primitives）。 */
    function GpuArtwork(props) {
      const size = props && props.size ? props.size : 16;
      return h("svg", {
        width: size,
        height: size,
        viewBox: "0 0 16 16",
        fill: "none",
        "aria-hidden": "true",
        children: [
          h("rect", { key: "a", x: 1.5, y: 4, width: 13, height: 8, rx: 1.5, stroke: "currentColor" }),
          h("circle", { key: "b", cx: 6, cy: 8, r: 2, stroke: "currentColor" }),
          h("path", { key: "c", d: "M10.5 6.5H12.5M10.5 9.5H12.5", stroke: "currentColor" }),
          h("path", { key: "d", d: "M4 4V2.5M8 4V2.5M12 4V2.5", stroke: "currentColor" })
        ]
      });
    }

    exports.name = NS;
    exports.inject = ["slots", "sidebarRightTabs", "sidebarRight", "locale"];
    exports.apply = apply;
    // 仅供自检：展示层与纯函数直接暴露，方便离线断言。
    exports.__internals = {
      GpuPanel,
      GpuTabBody,
      GpuBottomTab,
      GpuCard,
      ControlBar,
      SysCard,
      ProcessTable,
      ProcessRow,
      GaugeRow,
      loadPrefs,
      savePrefs,
      loadMinimal,
      saveMinimal,
      MINIMAL_KEY_TAB,
      MINIMAL_KEY_BOTTOM,
      pushHistory,
      SYS_KEY,
      shouldPoll,
      routeUrl,
      tone,
      toneVar,
      statusOf,
      statusTipOf,
      fmtGb,
      fmtW,
      fmtPct,
      fmtPct1,
      fmtLoad,
      fmtUptime,
      uptimeSecondsOf,
      MAX_UPTIME_S,
      fmtProcUptime,
      ratioOf,
      mergePrefs,
      zh,
      en
    };
    return module.exports;
  }
});
