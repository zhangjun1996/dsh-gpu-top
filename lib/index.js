/**
 * dsh-gpu-top — 宿主半：用 nvidia-smi 采集 GPU 实时指标与占显存的进程，
 * 通过两条 exact 路由喂给侧边栏的 nvitop 风格页签。
 *
 *   GET  /dsh-gpu-top/snapshot
 *     { ok: true, backend: "nvidia-smi", driver, cuda, ts,
 *       gpus: [{ index, name, uuid, utilPct, memUtilPct, memUsedMiB, memFreeMiB,
 *                memTotalMiB, tempC, memTempC, powerW, powerLimitW, fanPct,
 *                clockSm, clockMaxSm, pstate,
 *                processes: [{ pid, user, name, cmdline, rssMiB, uptimeS, memMiB }] }],
 *       system: { cpuPct, cpuCores, load1, load5, load15, memTotalMiB, memAvailMiB,
 *                 memUsedMiB, uptimeS, bootAtMs, user, platform, arch, hostname },
 *                 // 全部来自 node:os，三家平台一个口径，也不起子进程
 *                 注意：没有 swapTotalMiB / swapUsedMiB —— node 没有交换分区接口，
 *                 宁可不显示，也不为它单独留一条只适用于一个平台的取数路径。
 *       config: { pollMs, showProcesses, allowKill, maxProcesses } }
 *     { ok: false, backend: "nvidia-smi", driver, cuda, ts, gpus: [],
 *       system: { ... }, config: { ... }, reason: "..." }   // HTTP 仍是 200
 *       失败时（nvidia-smi 找不到 / 退出码非 0）字段顺序与成功路径完全一样，
 *       gpus 是空数组，system 照样现采一份填上——GPU 挂了用户还得靠
 *       CPU / 内存条看机器；读不到的字段一律 null。
 *
 *   POST /dsh-gpu-top/kill   body: { pid, signal: "term" | "kill" }
 *     只允许杀掉「刚刚现采一次」的 GPU 进程列表里出现过的 pid。
 *
 * 可选配置（写在 profile 的 id 定向补丁里；id 定向补丁会替换整个 config，
 * 想保留的字段要全部重述一遍）：
 *   pollMs         前端轮询间隔提示，毫秒（默认 1000，下限 400）
 *   showProcesses  是否采集占显存的进程（默认 true）
 *   maxProcesses   每张卡最多列出的进程数（默认 30）
 *   allowKill      是否允许 kill 路由（默认 true）
 *   nvidiaSmiPath  nvidia-smi 可执行文件（默认 "nvidia-smi"，走 PATH）
 *   smiTimeoutMs   单次 nvidia-smi 调用超时，毫秒（默认 4000）
 *
 * 跨平台（Linux / macOS / Windows 同一口径，全部走 node:os）：CPU% 用各核时间片
 * 两轮差值；内存用 os.totalmem / os.freemem（Linux 上 libuv 的 freemem 就是含可
 * 回收缓存的可用量）；负载用 os.loadavg，Windows 上它恒为 0，那边按 null 处理；
 * 另有开机时长、开机时刻、当前用户名、平台、架构、主机名。系统区全程零子进程。
 *
 * 采集策略：快照结果缓存 700ms，并发请求共享同一次进行中的采集（单飞）；
 * 卡名与驱动/CUDA 版本这类低频信息缓存 60 秒；nvidia-smi 缺失或整体失败时
 * 记住原因，5 分钟内不再 fork，5 分钟后自动重探。
 */
import { execFile } from 'node:child_process'
import * as nodeOs from 'node:os'

export const name = 'dsh-gpu-top'

const SNAPSHOT_PATH = '/dsh-gpu-top/snapshot'
const KILL_PATH = '/dsh-gpu-top/kill'

/**
 * 每卡一行的字段表：字段全是数值 / uuid / pstate，不含 name，所以按逗号切分是
 * 安全的。查询串与解析都从这一个数组出发，加字段时不会两处不同步。
 */
const GPU_FIELDS = Object.freeze([
  'index',
  'uuid',
  'utilization.gpu',
  'utilization.memory',
  'memory.used',
  'memory.free',
  'memory.total',
  'temperature.gpu',
  'temperature.memory',
  'power.draw',
  'power.limit',
  'fan.speed',
  'clocks.sm',
  'clocks.max.sm',
  'pstate',
  'compute_mode'
])
const GPU_QUERY = GPU_FIELDS.join(',')

const APPS_QUERY = 'gpu_uuid,pid,process_name,used_memory'
const NAME_QUERY = 'index,name'

const CACHE_TTL_MS = 700
const PROBE_TTL_MS = 60_000
const FAILURE_COOLDOWN_MS = 5 * 60_000
/** 强制采集（kill 闸门）可以共享这一次之内的在飞采集，避免叠加 fork。 */
const JOIN_INFLIGHT_MS = 250
const MAX_BUFFER = 1024 * 1024
const BODY_LIMIT_BYTES = 16 * 1024
const BODY_TIMEOUT_MS = 5000
const CMDLINE_LIMIT = 400
const MAX_PROCESSES_LIMIT = 200
const NA_VALUES = new Set(['', 'N/A', '[N/A]', 'n/a', '[Not Supported]', 'Not Supported'])

// 系统指标全部走 node:os（见 readSystem）：不起子进程，也不读任何系统文件。
/** 距上次读数不到这个时间就现采两次，否则差值没有意义。 */
const CPU_MIN_DELTA_MS = 50
/** 现采两次之间的等待（异步 setTimeout，不忙等）。 */
const CPU_SAMPLE_GAP_MS = 120
const BYTES_PER_MIB = 1024 * 1024

const DEFAULTS = Object.freeze({
  pollMs: 1000,
  showProcesses: true,
  maxProcesses: 30,
  allowKill: true,
  nvidiaSmiPath: 'nvidia-smi',
  smiTimeoutMs: 4000
})

/** nvidia-smi 把缺失项报成 N/A / [N/A]：数值字段一律转成 number 或 null。 */
function toNum(value) {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  if (NA_VALUES.has(text)) return null
  const n = Number(text)
  return Number.isFinite(n) ? n : null
}

/** 文本字段同样兜住 N/A，保证 JSON 里不出现 undefined / 空串占位。 */
function toText(value) {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  return text === '' || NA_VALUES.has(text) ? null : text
}

/** 进程名可能是完整路径，也可能带参数：只取 basename 用于展示。 */
function basename(text) {
  const clean = String(text).trim().replace(/\\/g, '/')
  const last = clean.split('/').pop()
  return clean === '' ? '' : (last === '' || last === undefined ? clean : last)
}

/**
 * 跑一个外部命令，成功给 stdout；失败 reject。
 * @param allowPartial 只有 `ps` 用 true：它只匹配到部分 pid 时退出码非 0，
 * 但 stdout 里的行仍然可用。nvidia-smi 一律走严格路径，否则超时被 kill 或
 * 半截输出会被当成成功，导致指标行残缺、进程列表缺项。
 */
function runProc(command, args, timeoutMs, allowPartial) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: MAX_BUFFER },
      (error, stdout) => {
        if (error === null) {
          resolve(String(stdout ?? ''))
          return
        }
        const partial = allowPartial === true && typeof error.stdout === 'string' && error.stdout !== ''
        if (partial) {
          resolve(String(error.stdout))
          return
        }
        reject(error)
      }
    )
  })
}

/** 判断是不是「可执行文件根本不存在」。 */
function isMissingBinary(error) {
  if (error?.code === 'ENOENT') return true
  return /no such file|cannot find|is not recognized/i.test(String(error?.message ?? ''))
}

/** 失败原因换成中文人话，同时保留原始错误便于排查。 */
function describeFailure(error, smiPath) {
  if (isMissingBinary(error)) {
    return `找不到 nvidia-smi（试过 "${smiPath}"），这台机器可能没装 NVIDIA 驱动。`
  }
  if (String(error?.code ?? '') === 'ETIMEDOUT' || error?.killed === true) {
    return `nvidia-smi 调用超时，驱动可能卡住了：${String(error?.message ?? error)}`
  }
  return `nvidia-smi 调用失败：${String(error?.message ?? error)}`
}

/** 卡指标：每行必须给满 GPU_FIELDS 那么多列，顺序固定（见 GPU_FIELDS / GPU_QUERY）。 */
function parseGpuLines(text) {
  const out = []
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    const c = line.split(',').map(s => s.trim())
    // 少一列就整行丢掉：字段是按下标取用的，列数不够会把后面的字段串位。
    if (c.length < GPU_FIELDS.length) continue
    out.push({
      index: toNum(c[0]),
      uuid: toText(c[1]),
      utilPct: toNum(c[2]),
      memUtilPct: toNum(c[3]),
      memUsedMiB: toNum(c[4]),
      memFreeMiB: toNum(c[5]),
      memTotalMiB: toNum(c[6]),
      tempC: toNum(c[7]),
      memTempC: toNum(c[8]),
      powerW: toNum(c[9]),
      powerLimitW: toNum(c[10]),
      fanPct: toNum(c[11]),
      clockSm: toNum(c[12]),
      clockMaxSm: toNum(c[13]),
      pstate: toText(c[14])
    })
  }
  return out
}

/** 卡名：name 里可能含逗号，所以第一个逗号前是 index，其余全是 name。 */
function parseNameLines(text) {
  const names = new Map()
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    const first = line.indexOf(',')
    if (first === -1) continue
    const idx = toNum(line.slice(0, first))
    if (idx === null) continue
    const label = toText(line.slice(first + 1))
    if (label !== null) names.set(idx, label)
  }
  return names
}

/**
 * 占显存的进程：`process_name` 里可能含逗号，所以按「第一个逗号前 = gpu_uuid，
 * 第二个逗号前 = pid，最后一个逗号后 = used_memory，中间 = 进程名」解析。
 * 同一个进程占多张卡时会各出一行，这是真实情况，按卡分别归列。
 */
function parseAppLines(text) {
  const out = []
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    const first = line.indexOf(',')
    if (first === -1) continue
    const second = line.indexOf(',', first + 1)
    const last = line.lastIndexOf(',')
    if (second === -1 || last <= second) continue
    const gpuUuid = toText(line.slice(0, first))
    const pid = toNum(line.slice(first + 1, second))
    if (gpuUuid === null || pid === null) continue
    const memMiB = toNum(line.slice(last + 1))
    const full = String(line.slice(second + 1, last)).trim()
    const short = basename(full)
    out.push({
      gpuUuid,
      pid: Math.trunc(pid),
      name: short === '' ? full : short,
      fullName: full === '' ? null : full,
      memMiB
    })
  }
  return out
}

/** `ps -o pid=,user=,etimes=,rss=,args=` 的行：前四列定长语义，其余全是 args。 */
function parsePsLines(text) {
  const byPid = new Map()
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    const m = /^(\d+)\s+(\S+)\s+(\d+)\s+(\d+)\s*([\s\S]*)$/.exec(line)
    if (m === null) continue
    const pid = toNum(m[1])
    if (pid === null) continue
    const rssKb = toNum(m[4])
    byPid.set(Math.trunc(pid), {
      user: toText(m[2]),
      uptimeS: toNum(m[3]),
      rssMiB: rssKb === null ? null : Math.round(rssKb / 1024),
      cmdline: toText(m[5] === undefined ? '' : m[5].trim().slice(0, CMDLINE_LIMIT))
    })
  }
  return byPid
}

/**
 * `nvidia-smi --version`：新驱动把 `Driver version` 标成 deprecated 并改报
 * `KMD version`，所以优先 KMD；`CUDA Version` 单独取。
 */
function parseVersion(text) {
  const body = String(text)
  const clean = value => {
    const v = toText(value)
    return v === null || /^deprecated$/i.test(v) ? null : v
  }
  const kmd = /kmd version\s*:\s*([^\r\n]+)/i.exec(body)
  const drv = /driver version\s*:\s*([^\r\n]+)/i.exec(body)
  const driver = kmd !== null ? clean(kmd[1]) : clean(drv?.[1])
  const cuda = /cuda version\s*:\s*([^\r\n]+)/i.exec(body)
  return { driver, cuda: cuda === null ? null : clean(cuda[1]) }
}

/** 一份「全部读不到」的系统指标，采集失败时就用它兜底。 */
function emptySystem() {
  return {
    cpuPct: null,
    cpuCores: null,
    load1: null,
    load5: null,
    load15: null,
    memTotalMiB: null,
    memAvailMiB: null,
    memUsedMiB: null,
    uptimeS: null,
    bootAtMs: null,
    user: null,
    platform: null,
    arch: null,
    hostname: null
  }
}

/** 内存这块「什么都读不到」的形状。 */
function unknownMemory() {
  return { memTotalMiB: null, memUsedMiB: null, memAvailMiB: null }
}

/**
 * node:os 的各核时间片求和（Linux / macOS / Windows 都有这个接口）。libuv 已经把
 * iowait 折进 idle、softirq 折进 irq，所以 busy = total - idle 就是「所有核心合计
 * 占用」，跟系统自带的监控工具读数同一口径。
 */
function cpuTimesSnapshot(sysInfo) {
  let list
  try {
    list = sysInfo.cpus()
  } catch {
    return null
  }
  if (!Array.isArray(list) || list.length === 0) return null
  let total = 0
  let idle = 0
  for (const entry of list) {
    const times = entry?.times
    if (times === null || times === undefined) return null
    const parts = [times.user, times.nice, times.sys, times.idle, times.irq].map(v => Number(v))
    if (parts.some(v => !Number.isFinite(v) || v < 0)) return null
    total += parts[0] + parts[1] + parts[2] + parts[3] + parts[4]
    idle += parts[3]
  }
  if (!(total > 0)) return null
  return { busy: total - idle, total, at: Date.now() }
}

/** 两次累计读数之间的 CPU 占用百分比（所有核心合计）；分母非正或计数回绕给 null。 */
function cpuPctBetween(prev, current) {
  if (prev === null || current === null) return null
  const dTotal = current.total - prev.total
  const dBusy = current.busy - prev.busy
  if (!(dTotal > 0) || dBusy < 0) return null
  const pct = (dBusy / dTotal) * 100
  if (!Number.isFinite(pct)) return null
  return Math.round(Math.min(100, Math.max(0, pct)) * 10) / 10
}

/**
 * 全体核心的 CPU 占用百分比：能用上上一轮留的读数就直接算（一次读取）；
 * 首轮、间隔太短或分母为 0 时现采两次，中间睡 120ms（异步，不忙等）。
 * 「上一轮读数」存在 state 里，由调用方（采集器）各自持有，互不串数据。
 */
async function readCpuPct(sysInfo, state) {
  if (state.prev !== null) {
    const current = cpuTimesSnapshot(sysInfo)
    if (current !== null) {
      const pct = Date.now() - state.prev.at >= CPU_MIN_DELTA_MS ? cpuPctBetween(state.prev, current) : null
      state.prev = current
      if (pct !== null) return pct
    }
  }
  const first = cpuTimesSnapshot(sysInfo)
  if (first === null) return null
  await new Promise(resolve => setTimeout(resolve, CPU_SAMPLE_GAP_MS))
  const second = cpuTimesSnapshot(sysInfo)
  if (second !== null) state.prev = second
  return cpuPctBetween(first, second)
}

/** 核心数：三家平台都是 os.cpus().length。 */
function readCpuCores(sysInfo) {
  try {
    const list = sysInfo.cpus()
    return Array.isArray(list) && list.length > 0 ? list.length : null
  } catch {
    return null
  }
}

/** 平均负载：os.loadavg()（Linux / macOS 有）。Windows 上它返回 [0,0,0]，按读不到处理。 */
function readLoadavg(sysInfo, platform) {
  const none = { load1: null, load5: null, load15: null }
  if (platform === 'win32') return none
  let values
  try {
    values = sysInfo.loadavg()
  } catch {
    return none
  }
  if (!Array.isArray(values) || values.length < 3) return none
  const nums = values.slice(0, 3).map(v => Number(v))
  if (nums.some(v => !Number.isFinite(v) || v < 0)) return none
  return { load1: nums[0], load5: nums[1], load15: nums[2] }
}

/** 字节 → MiB（取整）；读不到或负数给 null。 */
function bytesToMiB(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.round(n / BYTES_PER_MIB) : null
}

/**
 * 内存三项：os.totalmem() / os.freemem()。Linux 上 libuv 的 freemem 是含可回收
 * 缓存的可用量（不是纯空闲），所以三个平台一条路走到底，精度也不吃亏。
 * 交换分区 node 没有对应接口，就不做（宁可不显示，也不为此单独开一条平台专用路径）。
 */
function readMemory(sysInfo) {
  let totalBytes
  let freeBytes
  try {
    totalBytes = sysInfo.totalmem()
    freeBytes = sysInfo.freemem()
  } catch {
    return unknownMemory()
  }
  const memTotalMiB = bytesToMiB(totalBytes)
  const memAvailMiB = bytesToMiB(freeBytes)
  return {
    memTotalMiB,
    memAvailMiB,
    memUsedMiB: memTotalMiB === null || memAvailMiB === null ? null : Math.max(0, memTotalMiB - memAvailMiB)
  }
}

/** 主机名：只有展示用（悬停提示），读不到给 null。 */
function readHostname(sysInfo) {
  try {
    return toText(sysInfo.hostname())
  } catch {
    return null
  }
}

/** 平台名（linux / darwin / win32 / …）：注入的 sysInfo 可能没实现这个方法，读不到给 null。 */

/** 平台名（linux / darwin / win32 / …）：注入的 sysInfo 可能没实现这个方法，读不到给 null。 */
function readPlatformName(sysInfo) {
  try {
    return toText(sysInfo.platform())
  } catch {
    return null
  }
}

/** 读取请求体：兼容已经解析好的 req.body 与真正的 node 流；永不 reject。 */
function readBody(req) {
  return new Promise(resolve => {
    if (req === null || req === undefined) {
      resolve('')
      return
    }
    const direct = req.body
    if (typeof direct === 'string') {
      resolve(direct.slice(0, BODY_LIMIT_BYTES))
      return
    }
    if (direct !== null && typeof direct === 'object') {
      resolve(JSON.stringify(direct).slice(0, BODY_LIMIT_BYTES))
      return
    }
    if (typeof req.on !== 'function') {
      resolve('')
      return
    }
    let text = ''
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve(text)
    }
    const timer = setTimeout(finish, BODY_TIMEOUT_MS)
    if (typeof timer?.unref === 'function') timer.unref()
    req.on('data', chunk => {
      text += typeof chunk === 'string' ? chunk : String(chunk ?? '')
      if (text.length > BODY_LIMIT_BYTES) finish()
    })
    req.on('end', finish)
    req.on('error', finish)
    if (typeof req.resume === 'function') req.resume()
  })
}

/** 校验 + 兜底配置（全部可选）。 */
function resolveConfig(config) {
  const raw = config ?? {}
  const cfg = { ...DEFAULTS }

  const pollMs = Number(raw.pollMs)
  cfg.pollMs = Number.isFinite(pollMs) && pollMs >= 400 ? Math.trunc(pollMs) : DEFAULTS.pollMs

  const smiTimeoutMs = Number(raw.smiTimeoutMs)
  cfg.smiTimeoutMs =
    Number.isFinite(smiTimeoutMs) && smiTimeoutMs >= 500 && smiTimeoutMs <= 30_000
      ? Math.trunc(smiTimeoutMs)
      : DEFAULTS.smiTimeoutMs

  const maxProcesses = Number(raw.maxProcesses)
  cfg.maxProcesses =
    Number.isFinite(maxProcesses) && maxProcesses >= 1 && maxProcesses <= MAX_PROCESSES_LIMIT
      ? Math.trunc(maxProcesses)
      : DEFAULTS.maxProcesses

  cfg.nvidiaSmiPath =
    typeof raw.nvidiaSmiPath === 'string' && raw.nvidiaSmiPath.trim() !== ''
      ? raw.nvidiaSmiPath.trim()
      : DEFAULTS.nvidiaSmiPath

  cfg.showProcesses = typeof raw.showProcesses === 'boolean' ? raw.showProcesses : DEFAULTS.showProcesses
  cfg.allowKill = typeof raw.allowKill === 'boolean' ? raw.allowKill : DEFAULTS.allowKill

  return cfg
}

/**
 * 建一个带缓存 / 单飞 / 失败冷却的采集器。
 * @param overrides.sysInfo 可替换的平台信息来源，默认 node:os（自检用它假造 win32 / darwin）。
 * @param overrides.platform 可替换的平台名，默认取 sysInfo.platform()。
 */
function createCollector(cfg, logger, overrides = {}) {
  // 平台信息默认取 node:os；自检可以换成假的 sysInfo / platform 来跑 win32、darwin 分支。
  const sysInfo = overrides.sysInfo !== null && typeof overrides.sysInfo === 'object' ? overrides.sysInfo : nodeOs
  const platformName = typeof overrides.platform === 'string' && overrides.platform !== ''
    ? overrides.platform
    : readPlatformName(sysInfo)
  let cache = null
  let inflight = null
  let failure = null
  let systemWarned = false
  // CPU% 的「上一轮读数」存在这里：每个采集器各存一份，线上只有一个实例。
  const cpuState = { prev: null }
  let probe = { at: 0, driver: null, cuda: null, names: new Map(), ok: false }

  /** 系统指标读不到只提醒一次（前端每秒轮询，别把日志刷满）；恢复后重置。 */
  const warnSystem = detail => {
    if (systemWarned === true) return
    systemWarned = true
    logger?.warn?.(`${name}: 系统指标读失败，读不到的字段留空：${detail}`)
  }

  /**
   * 读一次系统区：CPU% / 核心数 / 负载 / 内存 / 开机时长 / 开机时刻 / 当前用户 /
   * 平台 / 架构 / 主机名。全部来自 node:os（三家平台同一口径，一个子进程都不起）；
   * 任何一步失败只让那一个字段留 null，GPU 完全不受影响，整场只 warn 一次。
   */
  async function readSystem() {
    const system = emptySystem()
    let firstError = null
    const note = error => {
      if (firstError === null) firstError = error instanceof Error ? error.message : String(error ?? '未知原因')
    }

    // 平台名与架构：注入的 sysInfo 少哪个方法就 null，不连累别的字段。
    system.platform = platformName
    try {
      const machineArch = toText(sysInfo.arch())
      if (machineArch !== null) system.arch = machineArch
      else note(new Error('读不到系统架构'))
    } catch (error) {
      note(error)
    }

    // 核心数。
    const cores = readCpuCores(sysInfo)
    if (cores !== null) system.cpuCores = cores
    else note(new Error('读不到 CPU 核心数'))

    // CPU 占用：各核时间片两轮差值，Linux / macOS / Windows 都有这个数据源。
    try {
      system.cpuPct = await readCpuPct(sysInfo, cpuState)
      if (system.cpuPct === null) note(new Error('读不到 CPU 时间片'))
    } catch (error) {
      note(error)
    }

    // 平均负载：Windows 上系统 API 恒给 0，那边一律 null（不能显示成 0）。
    const load = readLoadavg(sysInfo, platformName)
    system.load1 = load.load1
    system.load5 = load.load5
    system.load15 = load.load15
    if (load.load1 === null && platformName !== 'win32') note(new Error('读不到平均负载'))

    // 内存三项：os.totalmem() / os.freemem()。
    const mem = readMemory(sysInfo)
    if (mem.memTotalMiB === null) note(new Error('读不到内存信息'))
    Object.assign(system, mem)

    // 开机时长与开机时刻：开机时刻用读数这一刻回推，误差只有毫秒级。
    const sampledAt = Date.now()
    let up = null
    try {
      const raw = Number(sysInfo.uptime())
      if (Number.isFinite(raw) && raw >= 0) up = Math.round(raw)
      else note(new Error('读不到开机时长'))
    } catch (error) {
      note(error)
    }
    system.uptimeS = up
    system.bootAtMs = up === null ? null : Math.round(sampledAt - up * 1000)

    // 跑 dsh 的这个用户名：有些容器里这个调用会抛，抛了就 null。
    try {
      const username = toText(sysInfo.userInfo()?.username)
      if (username !== null) system.user = username
      else note(new Error('读不到当前用户名'))
    } catch (error) {
      note(error)
    }

    // 主机名只在悬停提示里用，读不到不值得提醒。
    system.hostname = readHostname(sysInfo)

    if (firstError !== null) warnSystem(firstError)
    else systemWarned = false
    return system
  }

  /** 低频探针：卡名 + 驱动 + CUDA，结果缓存 60 秒。 */
  async function readProbe() {
    const now = Date.now()
    if (probe.ok === true && now - probe.at < PROBE_TTL_MS) return probe
    const [versionRes, namesRes] = await Promise.allSettled([
      runProc(cfg.nvidiaSmiPath, ['--version'], cfg.smiTimeoutMs),
      runProc(cfg.nvidiaSmiPath, [`--query-gpu=${NAME_QUERY}`, '--format=csv,noheader,nounits'], cfg.smiTimeoutMs)
    ])
    const version = versionRes.status === 'fulfilled' ? parseVersion(versionRes.value) : { driver: null, cuda: null }
    probe = {
      at: now,
      driver: version.driver,
      cuda: version.cuda,
      names: namesRes.status === 'fulfilled' ? parseNameLines(namesRes.value) : new Map(),
      ok: versionRes.status === 'fulfilled' || namesRes.status === 'fulfilled'
    }
    return probe
  }

  /**
   * 失败时的 payload：字段顺序与成功路径完全一致（gpus 给空数组），system 照旧
   * 带上——GPU 出问题时，用户还得靠 CPU / 内存条判断机器状态。
   * driver / cuda 沿用上一次探针读数（失败冷却期不再 fork）。
   */
  const failurePayload = (reason, ts, system) => ({
    ok: false,
    backend: 'nvidia-smi',
    driver: probe.driver,
    cuda: probe.cuda,
    ts,
    gpus: [],
    system,
    config: {
      pollMs: cfg.pollMs,
      showProcesses: cfg.showProcesses,
      allowKill: cfg.allowKill,
      maxProcesses: cfg.maxProcesses
    },
    reason
  })

  /** 真正跑一次采集：最多 3 次 exec（卡指标 + 进程 + ps）；探针和系统区都不起进程。 */
  async function collectOnce() {
    const startedAt = Date.now()

    if (failure !== null && startedAt - failure.at < FAILURE_COOLDOWN_MS) {
      // 失败冷却期内也现采一次系统区：CPU / 内存条不能因为 GPU 挂了就不动。
      return failurePayload(failure.reason, startedAt, await readSystem())
    }

    const [metricsRes, appsRes, probeRes, systemRes] = await Promise.allSettled([
      runProc(cfg.nvidiaSmiPath, [`--query-gpu=${GPU_QUERY}`, '--format=csv,noheader,nounits'], cfg.smiTimeoutMs),
      cfg.showProcesses === true
        ? runProc(cfg.nvidiaSmiPath, [`--query-compute-apps=${APPS_QUERY}`, '--format=csv,noheader,nounits'], cfg.smiTimeoutMs)
        : Promise.resolve(''),
      readProbe(),
      readSystem()
    ])

    // 系统区跟 GPU 共用这一份快照与同一份 700ms 缓存：一次采集只采一遍系统区，
    // 缓存命中时随 payload 原样返回（成功和失败都一样）。
    const system = systemRes.status === 'fulfilled' ? systemRes.value : emptySystem()

    if (metricsRes.status !== 'fulfilled') {
      const reason = describeFailure(metricsRes.reason, cfg.nvidiaSmiPath)
      failure = { at: Date.now(), reason }
      logger?.warn?.(`${name}: ${reason}`)
      return failurePayload(reason, startedAt, system)
    }
    failure = null

    const rows = parseGpuLines(metricsRes.value)
    const meta = probeRes.status === 'fulfilled' ? probeRes.value : probe
    const apps = appsRes.status === 'fulfilled' ? parseAppLines(appsRes.value) : []
    const uuidToIndex = new Map()
    for (const row of rows) {
      if (row.uuid !== null) uuidToIndex.set(row.uuid, row.index)
    }

    // 进程补全：pid 列表为空就跳过 ps；ps 失败不影响主快照，相关字段留 null。
    const pids = [...new Set(apps.map(a => a.pid))].filter(pid => Number.isInteger(pid) && pid > 0)
    let psInfo = new Map()
    if (pids.length > 0) {
      try {
        psInfo = parsePsLines(await runProc('ps', ['-o', 'pid=,user=,etimes=,rss=,args=', '-p', pids.join(',')], cfg.smiTimeoutMs, true))
      } catch (error) {
        logger?.warn?.(`${name}: ps 补全失败，进程详情留空：${String(error?.message ?? error)}`)
      }
    }

    const processesByIndex = new Map()
    for (const app of apps) {
      const gpuIndex = uuidToIndex.get(app.gpuUuid)
      if (gpuIndex === undefined) continue
      const list = processesByIndex.get(gpuIndex) ?? []
      const extra = psInfo.get(app.pid) ?? {}
      list.push({
        pid: app.pid,
        user: extra.user ?? null,
        name: app.name,
        cmdline: extra.cmdline ?? null,
        rssMiB: extra.rssMiB ?? null,
        uptimeS: extra.uptimeS ?? null,
        memMiB: app.memMiB
      })
      processesByIndex.set(gpuIndex, list)
    }

    const gpus = rows.map(row => {
      const list = (processesByIndex.get(row.index) ?? []).sort((a, b) => (b.memMiB ?? 0) - (a.memMiB ?? 0))
      if (list.length > cfg.maxProcesses) list.length = cfg.maxProcesses
      return {
        index: row.index,
        name: meta.names.get(row.index) ?? `GPU ${row.index ?? 0}`,
        uuid: row.uuid,
        utilPct: row.utilPct,
        memUtilPct: row.memUtilPct,
        memUsedMiB: row.memUsedMiB,
        memFreeMiB: row.memFreeMiB,
        memTotalMiB: row.memTotalMiB,
        tempC: row.tempC,
        memTempC: row.memTempC,
        powerW: row.powerW,
        powerLimitW: row.powerLimitW,
        fanPct: row.fanPct,
        clockSm: row.clockSm,
        clockMaxSm: row.clockMaxSm,
        pstate: row.pstate,
        processes: list
      }
    })

    const payload = {
      ok: true,
      backend: 'nvidia-smi',
      driver: meta.driver,
      cuda: meta.cuda,
      ts: startedAt,
      gpus,
      system,
      config: {
        pollMs: cfg.pollMs,
        showProcesses: cfg.showProcesses,
        allowKill: cfg.allowKill,
        maxProcesses: cfg.maxProcesses
      }
    }
    cache = { at: Date.now(), payload }
    return payload
  }

  /**
   * 快照入口：TTL 内复用上一份；并发共享在飞的采集。
   * @param force 跳过 700ms 缓存（kill 闸门要求现采一次）。
   */
  function collect(force) {
    const now = Date.now()
    if (force !== true && cache !== null && now - cache.at < CACHE_TTL_MS) {
      return Promise.resolve(cache.payload)
    }
    if (inflight !== null && (force !== true || now - inflight.startedAt < JOIN_INFLIGHT_MS)) {
      return inflight.promise
    }
    const startedAt = now
    const promise = collectOnce().finally(() => {
      if (inflight !== null && inflight.startedAt === startedAt) inflight = null
    })
    inflight = { startedAt, promise }
    return promise
  }

  return { collect }
}

/**
 * 注册快照与杀进程路由。webServer / connection 用 inject 延迟注入，所以没有
 * web 层的 profile 也不会炸（少了 connection 就不会注册路由，等于默认关死）；
 * 路由放在 hostCtx.effect 里，卸载时对称释放。
 *
 * 安全：三级闸门，按顺序取第一个可用的；原则不变——宁可不注册路由，也不裸奔。
 *  1) 0.3.x 原生登录校验：两条路由注册时显式带 `auth: "required"`，由平台在派发
 *     给 handler 之前做登录校验。实测 dsh-host-webserver 0.3.0-rc.4：
 *     authPolicy 缺省就是 "required"（lib/index.js:653-655）；required 却拿不到
 *     peer 会被平台直接拒成 503（:666-669）；只有放行的那条路才会
 *     `responder.handler(req, res, admission.peer)`（:509）——也就是说在 0.3.x 上
 *     auth:"required" 的路由被调用时第三个参数 peer 必然存在。
 *     这个 auth 字段在 0.2.2-rc.5 上不存在，但它的 register 只是把路由对象原样
 *     存进路由表（0.2.2-rc.5 的 dsh-host-webserver lib/index.js:375-382），派发只读
 *     kind / path / handler / resource（match 在 :580-589，调用点是
 *     `responder.handler(req, res)`，:471——所以老版上 peer 永远是 undefined），
 *     未知字段既不校验也不报错（实测见 selfcheck 11.4），两个版本共用同一份注册参数。
 *  2) 0.2.x 自建 fence：`connection.requestRejection(req)` 存在就照旧调用——它做
 *     Host/Origin 校验（挡 DNS 重绑定和跨站调用）加浏览器登录校验，返回 401/403
 *     表示拒绝、undefined 表示放行。这一步排在方法判定之前，所以未登录的人连
 *     「试一下什么方法」都做不了。这是老口径，已经验收过；老 profile 上 peer 可能
 *     永远是 undefined，所以 fence 在场就一定先过 fence，绝不因为 peer 存在而跳过它。
 *  3) 既没有 fence、也没有平台给登录身份（缺 requestRejection 的怪 profile）：
 *     每次请求直接 403，只提醒一次，绝不裸放行。缺整个 connection 服务的 profile
 *     连路由都不会注册（inject 要求它在场）。
 * @param ctx - 宿主上下文。
 * @param config - 可选的条目配置，见文件头。
 * @returns undefined（绝不返回其它东西，否则 cordis 会判成 Invalid effect）
 */
export function apply(ctx, config) {
  const cfg = resolveConfig(config)
  // sysInfo / platform 只能由代码注入（配置里给不出对象），自检靠它们假造
  // win32、darwin，以及「读不到系统信息」的路径。
  const { collect } = createCollector(cfg, ctx.logger, {
    sysInfo: config?.sysInfo,
    platform: config?.platform
  })

  ctx.inject(['webServer', 'connection'], hostCtx => {
    const host = hostCtx

    // 两条路由的注册参数：auth 显式写成字符串 "required"（不写函数，口径要一眼可读，
    // 也不依赖平台回调形状）。0.3.x 靠它做登录校验；0.2.2-rc.5 忽略这个字段。
    const AUTH_RULE = 'required'
    /** 「已交给平台登录校验」这类中性提醒只发一次（前端每秒轮询，别把日志刷满）。 */
    let platformAuthNoted = false
    /** 「拿不到登录身份，一律拒绝」也只提醒一次。 */
    let noIdentityWarned = false

    /**
     * 每次请求过闸门；被拒绝就当场把响应写掉并返回 true。
     * 检查顺序：fence 在场就先过 fence（老口径不因为 peer 存在而被跳过）；
     * 没有 fence 时认平台给的登录身份（第三个参数 peer）；两者都没有就 403。
     * 闸门自己出问题时一律按「拒绝」处理，绝不因为校验炸了就放行。
     * @param peer - 0.3.x 派发时传进来的已登录 Peer；老 profile 上是 undefined。
     */
    const rejected = (request, response, peer) => {
      const fence = host.connection?.requestRejection
      if (typeof fence === 'function') {
        // 第 2 级（0.2.x）：自建 fence，行为与老版本完全一致。
        let rejection
        try {
          rejection = fence.call(host.connection, request)
        } catch (error) {
          ctx.logger?.error?.(`${name}: 来源/登录校验出错，按拒绝处理：${String(error?.message ?? error)}`)
          response.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          response.end(JSON.stringify({ ok: false, reason: '来源校验出错，已拒绝。', ts: Date.now() }))
          return true
        }
        if (rejection === undefined) return false
        const status = rejection === 401 || rejection === 403 ? rejection : 403
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: false, reason: '未登录或来源不受信任。', ts: Date.now() }))
        return true
      }

      // 第 1 级（0.3.x）：requestRejection 在 0.3.x 上根本不存在，登录校验由平台做；
      // 注册时已显式 auth:"required"，平台只在校验放行时才把 peer 传进来。
      if (peer !== undefined && peer !== null) {
        if (platformAuthNoted !== true) {
          platformAuthNoted = true
          ctx.logger?.info?.(`${name}: 这两条路由已交给平台登录校验（auth: required），并已通过平台登录校验`)
        }
        return false
      }

      // 第 3 级：既没有自建 fence，也没拿到平台给的登录身份 —— 按拒绝处理，不裸放行。
      if (noIdentityWarned !== true) {
        noIdentityWarned = true
        ctx.logger?.warn?.(`${name}: 没有 connection.requestRejection，也没有平台登录身份，这两条路由一律拒绝`)
      }
      response.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ ok: false, reason: '拿不到登录身份，已拒绝。', ts: Date.now() }))
      return true
    }

    host.effect(() => {
      const dispose = host.webServer.register({
        kind: 'exact',
        path: SNAPSHOT_PATH,
        // 0.3.x 的登录校验规则；0.2.2-rc.5 的 register 会原样存下但忽略它。
        auth: AUTH_RULE,
        handler: async (request, response, peer) => {
          if (rejected(request, response, peer)) return
          if (request?.method !== 'GET') {
            response.writeHead(405, { allow: 'GET' })
            response.end()
            return
          }
          try {
            const payload = await collect(false)
            response.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store'
            })
            response.end(JSON.stringify(payload))
          } catch (error) {
            // 兜底：任何异常都不许冒出路由。
            ctx.logger?.error?.(`${name}: snapshot 路由异常：${String(error?.message ?? error)}`)
            response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
            // 形状与 ok:false 那份一致，字段一个不少；异常路径不再去采系统区，
            // 免得兜底代码自己又炸一次，系统区就显示「读不到」。
            response.end(JSON.stringify({
              ok: false,
              backend: 'nvidia-smi',
              driver: null,
              cuda: null,
              ts: Date.now(),
              gpus: [],
              system: emptySystem(),
              config: {
                pollMs: cfg.pollMs,
                showProcesses: cfg.showProcesses,
                allowKill: cfg.allowKill,
                maxProcesses: cfg.maxProcesses
              },
              reason: `快照路由内部异常：${String(error?.message ?? error)}`
            }))
          }
        }
      })
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    }, 'dsh-gpu-top: status route')

    host.effect(() => {
      const dispose = host.webServer.register({
        kind: 'exact',
        path: KILL_PATH,
        // 同上：kill 这条更要收紧，注册参数完全一致。
        auth: AUTH_RULE,
        handler: async (request, response, peer) => {
          if (rejected(request, response, peer)) return
          if (request?.method !== 'POST') {
            response.writeHead(405, { allow: 'POST' })
            response.end()
            return
          }
          try {
            const rawBody = await readBody(request)
            let body = null
            try {
              body = rawBody === '' ? null : JSON.parse(rawBody)
            } catch {
              body = null
            }
            const fail = (code, reason) => {
              response.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
              response.end(JSON.stringify({ ok: false, reason, ts: Date.now() }))
            }

            if (body === null || typeof body !== 'object' || Array.isArray(body)) {
              fail(400, '请求体不是合法的 JSON 对象。')
              return
            }
            const pid = Number(body.pid)
            if (!Number.isInteger(pid) || pid <= 0) {
              fail(400, 'pid 必须是正整数。')
              return
            }
            const signalRaw = body.signal === undefined || body.signal === null ? 'term' : String(body.signal)
            if (signalRaw !== 'term' && signalRaw !== 'kill') {
              fail(400, 'signal 只能是 "term" 或 "kill"。')
              return
            }
            if (pid === process.pid) {
              fail(400, '不能杀掉本进程自己。')
              return
            }
            if (cfg.allowKill !== true) {
              fail(403, '配置里 allowKill 为 false，杀进程功能已关闭。')
              return
            }

            // 安全闸门：pid 必须出现在刚刚现采一次的 GPU 进程列表里。
            const snapshot = await collect(true)
            if (snapshot?.ok !== true) {
              fail(403, `拿不到当前 GPU 进程列表（${snapshot?.reason ?? '快照失败'}），拒绝杀进程。`)
              return
            }
            let target = null
            for (const gpu of snapshot.gpus ?? []) {
              for (const proc of gpu.processes ?? []) {
                if (proc?.pid === pid) target = proc
              }
            }
            if (target === null) {
              ctx.logger?.warn?.(`${name}: 拒绝 kill pid=${pid}：不在当前 GPU 进程列表里`)
              fail(403, `这个 pid（${pid}）不在当前 GPU 进程列表里，拒绝。`)
              return
            }

            const sig = signalRaw === 'kill' ? 'SIGKILL' : 'SIGTERM'
            try {
              process.kill(pid, sig)
              ctx.logger?.info?.(`${name}: 已向 pid=${pid} 发送 ${sig}（进程 ${target.name ?? '?'}，用户 ${target.user ?? '?'}）`)
              response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
              response.end(JSON.stringify({ ok: true, pid, signal: signalRaw, user: target.user ?? null }))
            } catch (error) {
              const code = String(error?.code ?? '')
              let reason
              if (code === 'EPERM') reason = '这个进程不属于当前用户（例如属 root），杀不掉。'
              else if (code === 'ESRCH') reason = '进程已经不存在了。'
              else reason = String(error?.message ?? error)
              ctx.logger?.warn?.(`${name}: kill pid=${pid} (${sig}) 失败：${reason}`)
              response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
              response.end(JSON.stringify({ ok: false, pid, reason, ts: Date.now() }))
            }
          } catch (error) {
            // 兜底：任何异常都不许冒出路由。
            ctx.logger?.error?.(`${name}: kill 路由异常：${String(error?.message ?? error)}`)
            response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
            response.end(JSON.stringify({
              ok: false,
              reason: `杀进程路由内部异常：${String(error?.message ?? error)}`,
              ts: Date.now()
            }))
          }
        }
      })
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    }, 'dsh-gpu-top: kill route')
  })
}
