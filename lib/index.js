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
 *       system: { cpuPct, cpuCores, load1, load5, load15, memTotalMiB, memUsedMiB,
 *                 memAvailMiB, swapTotalMiB, swapUsedMiB },   // 直接读 /proc，不起进程
 *       config: { pollMs, showProcesses, allowKill, maxProcesses } }
 *     { ok: false, backend: "nvidia-smi", driver, cuda, ts, gpus: [],
 *       system: { ... }, config: { ... }, reason: "..." }   // HTTP 仍是 200
 *       失败时（nvidia-smi 找不到 / 退出码非 0）字段顺序与成功路径完全一样，
 *       gpus 是空数组，system 照样现读一次 /proc 填上——GPU 挂了用户还得靠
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
 * 采集策略：快照结果缓存 700ms，并发请求共享同一次进行中的采集（单飞）；
 * 卡名与驱动/CUDA 版本这类低频信息缓存 60 秒；nvidia-smi 缺失或整体失败时
 * 记住原因，5 分钟内不再 fork，5 分钟后自动重探。
 */
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { cpus } from 'node:os'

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

// 系统指标（CPU / 内存 / 负载）直接读 /proc，不起子进程。
const PROC_STAT = '/proc/stat'
const PROC_LOADAVG = '/proc/loadavg'
const PROC_MEMINFO = '/proc/meminfo'
/** 上一次 /proc/stat 的读数：跨快照复用，所以采样间隔越久 CPU% 越准。 */
let prevCpuStat = null
/** 距上次读数不到这个时间就现采两次，否则差值没有意义。 */
const CPU_MIN_DELTA_MS = 50
/** 现采两次之间的等待（异步 setTimeout，不忙等）。 */
const CPU_SAMPLE_GAP_MS = 120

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

/** 默认的 /proc 读取；自检可以换成假的读取函数。 */
async function defaultReadProc(path) {
  return readFile(path, 'utf8')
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
    memUsedMiB: null,
    memAvailMiB: null,
    swapTotalMiB: null,
    swapUsedMiB: null
  }
}

/**
 * `/proc/stat` 第一行 `cpu user nice system idle iowait irq softirq steal ...`：
 * 给出累计 jiffies 的 total（所有段之和）与 busy（total - idle - iowait）。
 */
function parseCpuStat(text) {
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line.startsWith('cpu ')) continue
    const parts = line.split(/\s+/).slice(1).map(v => Number(v))
    if (parts.length < 5 || parts.some(v => !Number.isFinite(v))) return null
    const total = parts.reduce((sum, v) => sum + v, 0)
    if (!(total > 0)) return null
    return { busy: total - parts[3] - parts[4], total, at: Date.now() }
  }
  return null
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
 */
async function readCpuPct(readProc) {
  if (prevCpuStat !== null) {
    const current = parseCpuStat(await readProc(PROC_STAT))
    if (current !== null) {
      const pct = Date.now() - prevCpuStat.at >= CPU_MIN_DELTA_MS ? cpuPctBetween(prevCpuStat, current) : null
      prevCpuStat = current
      if (pct !== null) return pct
    }
  }
  const first = parseCpuStat(await readProc(PROC_STAT))
  if (first === null) return null
  await new Promise(resolve => setTimeout(resolve, CPU_SAMPLE_GAP_MS))
  const second = parseCpuStat(await readProc(PROC_STAT))
  if (second !== null) prevCpuStat = second
  return cpuPctBetween(first, second)
}

/** `/proc/loadavg`：前三个数是 1 / 5 / 15 分钟平均负载。 */
function parseLoadavg(text) {
  const parts = String(text).trim().split(/\s+/).slice(0, 3).map(v => Number(v))
  if (parts.length < 3 || parts.some(v => !Number.isFinite(v) || v < 0)) {
    return { load1: null, load5: null, load15: null }
  }
  return { load1: parts[0], load5: parts[1], load15: parts[2] }
}

/**
 * `/proc/meminfo`：kB 除以 1024 取整成 MiB。缺 MemAvailable 的老内核回落到
 * MemFree + Buffers + Cached + SReclaimable。没有 swap 时 SwapTotal 就是 0。
 */
function parseMeminfo(text) {
  const kb = new Map()
  for (const raw of String(text).split(/\r?\n/)) {
    const m = /^\s*([A-Za-z]+):\s+(\d+)\s*kB\s*$/.exec(raw)
    if (m === null) continue
    const value = Number(m[2])
    if (Number.isFinite(value)) kb.set(m[1], value)
  }
  const toMiB = key => {
    const value = kb.get(key)
    return Number.isFinite(value) ? Math.round(value / 1024) : null
  }
  const memTotalMiB = toMiB('MemTotal')
  let memAvailMiB = toMiB('MemAvailable')
  if (memAvailMiB === null) {
    const parts = ['MemFree', 'Buffers', 'Cached', 'SReclaimable'].map(key => kb.get(key))
    if (parts.every(value => Number.isFinite(value))) {
      memAvailMiB = Math.round(parts.reduce((sum, value) => sum + value, 0) / 1024)
    }
  }
  const swapTotalMiB = toMiB('SwapTotal')
  const swapFreeMiB = toMiB('SwapFree')
  return {
    memTotalMiB,
    memUsedMiB: memTotalMiB === null || memAvailMiB === null ? null : Math.max(0, memTotalMiB - memAvailMiB),
    memAvailMiB,
    swapTotalMiB,
    swapUsedMiB: swapTotalMiB === null || swapFreeMiB === null ? null : Math.max(0, swapTotalMiB - swapFreeMiB)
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
 * @param overrides.readProc 可替换的 /proc 读取（自检用来注入失败路径）。
 */
function createCollector(cfg, logger, overrides = {}) {
  const readProc = typeof overrides.readProc === 'function' ? overrides.readProc : defaultReadProc
  let cache = null
  let inflight = null
  let failure = null
  let systemWarned = false
  let probe = { at: 0, driver: null, cuda: null, names: new Map(), ok: false }

  /** 系统指标读不到只提醒一次（前端每秒轮询，别把日志刷满）；恢复后重置。 */
  const warnSystem = detail => {
    if (systemWarned === true) return
    systemWarned = true
    logger?.warn?.(`${name}: 系统指标（CPU/内存）读失败，相关字段留空：${detail}`)
  }

  /**
   * 读一次 CPU / 核心数 / 负载 / 内存 / swap。任何一步失败都不影响 GPU：
   * 那一个字段留 null，整场只 warn 一次。
   */
  async function readSystem() {
    const system = emptySystem()
    let firstError = null
    const note = error => {
      if (firstError === null) firstError = String(error?.message ?? error ?? '未知原因')
    }

    try {
      const cores = cpus().length
      if (Number.isInteger(cores) && cores > 0) system.cpuCores = cores
      else note(new Error('拿不到核心数'))
    } catch (error) {
      note(error)
    }

    try {
      system.cpuPct = await readCpuPct(readProc)
      if (system.cpuPct === null) note(new Error(`${PROC_STAT} 读不出可用的 CPU 时间`))
    } catch (error) {
      note(error)
    }

    try {
      const load = parseLoadavg(await readProc(PROC_LOADAVG))
      system.load1 = load.load1
      system.load5 = load.load5
      system.load15 = load.load15
      if (load.load1 === null) note(new Error(`${PROC_LOADAVG} 读不出负载`))
    } catch (error) {
      note(error)
    }

    try {
      Object.assign(system, parseMeminfo(await readProc(PROC_MEMINFO)))
      if (system.memTotalMiB === null) note(new Error(`${PROC_MEMINFO} 读不出内存`))
    } catch (error) {
      note(error)
    }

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

  /** 真正跑一次采集：最多 3 次 exec（卡指标 + 进程 + ps）；探针与 /proc 系统指标不起进程。 */
  async function collectOnce() {
    const startedAt = Date.now()

    if (failure !== null && startedAt - failure.at < FAILURE_COOLDOWN_MS) {
      // 失败冷却期内也读一次 /proc：CPU / 内存条不能因为 GPU 挂了就不动。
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

    // 系统指标跟 GPU 共用这一份快照与同一份 700ms 缓存：一次采集只读一遍 /proc，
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
 * 安全：两条路由的 handler 第一件事就是过平台自带的「来源 + 登录」闸门
 * `connection.requestRejection(req)`——它做 Host/Origin 校验（挡 DNS 重绑定和
 * 跨站调用）加浏览器登录校验，返回 401/403 表示拒绝、undefined 表示放行。
 * 这一步排在方法判定之前，所以未登录的人连「试一下什么方法」都做不了。
 * @param ctx - 宿主上下文。
 * @param config - 可选的条目配置，见文件头。
 * @returns undefined（绝不返回其它东西，否则 cordis 会判成 Invalid effect）
 */
export function apply(ctx, config) {
  const cfg = resolveConfig(config)
  // readProc 只能由代码注入（配置里给不出函数），自检用它喂假的 /proc 读取。
  const { collect } = createCollector(cfg, ctx.logger, { readProc: config?.readProc })

  ctx.inject(['webServer', 'connection'], hostCtx => {
    const host = hostCtx

    let fenceMissingWarned = false
    /**
     * 过平台闸门；被拒绝就当场把响应写掉并返回 true。
     * 闸门自己出问题时一律按「拒绝」处理，绝不因为校验炸了就放行。
     */
    const rejected = (request, response) => {
      const fence = host.connection?.requestRejection
      if (typeof fence !== 'function') {
        // 正常 profile 不会走到这里（inject 要求 connection 在场）。只提醒一次，
        // 免得前端每秒轮询把日志刷满。
        if (fenceMissingWarned !== true) {
          fenceMissingWarned = true
          ctx.logger?.warn?.(`${name}: connection 服务缺失，这两条路由没有来源/登录校验`)
        }
        return false
      }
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

    host.effect(() => {
      const dispose = host.webServer.register({
        kind: 'exact',
        path: SNAPSHOT_PATH,
        handler: async (request, response) => {
          if (rejected(request, response)) return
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
            // 形状与 ok:false 那份一致，字段一个不少；异常路径不再去读 /proc，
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
        handler: async (request, response) => {
          if (rejected(request, response)) return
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
