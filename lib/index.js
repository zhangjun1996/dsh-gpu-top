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
 *                 memUsedMiB, uptimeS, bootAtMs, user, platform, arch, hostname,
 *                 users, usersAtMs, usersTruncated },
 *                 // 全部来自 node:os，三家平台一个口径，也不起子进程
 *                 注意：没有 swapTotalMiB / swapUsedMiB —— node 没有交换分区接口，
 *                 宁可不显示，也不为它单独留一条只适用于一个平台的取数路径。
 *                 users 是「当前登录在这台主机上的用户」：
 *                   users: [{ user, tty, from, loginAtMs, idleS }] | null
 *                          —— null = 拿不到（非 Linux / 文件读不到 / 解析不出来）；
 *                             空数组 = 拿到了、当前没人登录。界面必须能区分这两种状态。
 *                   usersAtMs: number | null —— 这份名单的采集时刻（毫秒）；
 *                             users 为 null 时它也是 null。
 *                   usersTruncated: boolean —— 排序后超过 32 条被截断过。
 *                 排序：idleS 升序（null 最后），并列按 loginAtMs 降序（null 最后），
 *                 再按 user、tty 稳定兜底。这块自带 5 秒缓存，读不到只留 null，
 *                 系统区其它字段与 GPU 都不受影响。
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
 *   GET /dsh-gpu-top/hosts
 *     只返回 ~/.ssh/config 里明确写出的 Host 别名，不返回原始配置或私钥。
 *   GET /dsh-gpu-top/remote-snapshot?host=<alias>
 *     只接受上面白名单里的别名，通过固定的只读 ssh+nvidia-smi/system 命令采集远程状态；不支持远程 kill。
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
 * 登录名单（system.users）是系统区里唯一碰文件系统的部分：只读登录记录文件
 * （Linux 的 utmp，候选路径 /run/utmp、/var/run/utmp）和 /dev/<终端名> 的访问时间，
 * 不读内核伪文件系统，不起子进程，也不写任何文件。非 Linux 平台（macOS 是 utmpx
 * 布局、Windows 没这个文件）直接 null。一切失败只留 null + 一条提醒。
 *
 * 采集策略：快照结果缓存 700ms，并发请求共享同一次进行中的采集（单飞）；
 * 卡名与驱动/CUDA 版本这类低频信息缓存 60 秒；nvidia-smi 缺失或整体失败时
 * 记住原因，5 分钟内不再 fork，5 分钟后自动重探。
 * 登录名单另有一套 5 秒的模块级缓存（按「平台 + 候选路径 + 读法」分键），与上面那层
 * 700ms 缓存互相独立——快照轮询最快 0.5 秒一次，但不能每秒去读盘。
 */
import { execFile } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join as joinPath } from 'node:path'
import * as nodeOs from 'node:os'

export const name = 'dsh-gpu-top'

const SNAPSHOT_PATH = '/dsh-gpu-top/snapshot'
const KILL_PATH = '/dsh-gpu-top/kill'
const HOSTS_PATH = '/dsh-gpu-top/hosts'
const REMOTE_SNAPSHOT_PATH = '/dsh-gpu-top/remote-snapshot'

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

/** 只解析 ~/.ssh/config 的 Host 别名；通配符、Include、HostName 不暴露给前端。 */
export function parseSshHostAliases(text) {
  const out = []
  const codeHosts = new Set(['github.com', 'github', 'gitlab.com', 'gitlab', 'bitbucket.org', 'bitbucket', 'codeberg.org', 'codeberg', 'gitee.com', 'gitee'])
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = line.match(/^\s*Host\s+(.+)$/i)
    if (!m) continue
    for (const alias of m[1].trim().split(/\s+/)) {
      if (!alias || alias.includes('*') || alias.includes('?') || alias.startsWith('!')) continue
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(alias)) continue
      if (codeHosts.has(alias.toLowerCase())) continue
      if (!out.includes(alias)) out.push(alias)
    }
  }
  return out
}

function readSshHostAliases() {
  try { return parseSshHostAliases(readFileSync(joinPath(homedir(), '.ssh', 'config'), 'utf8')) }
  catch { return [] }
}

function runRemoteReadOnly(hostAlias, timeoutMs) {
  return runProc('ssh', ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=${Math.max(1, Math.ceil(timeoutMs / 1000))}`, '--', hostAlias, 'nvidia-smi', `--query-gpu=${GPU_QUERY}`, '--format=csv,noheader,nounits'], timeoutMs, false)
}

// SSH 会把命令参数拼成一行交给登录 shell；整个固定脚本作为一条命令，不再套未引用的 sh -c。
const REMOTE_SYSTEM_SCRIPT = String.raw`printf 'host\t%s\n' "$(hostname 2>/dev/null || true)"
printf 'uptime\t%s\n' "$(awk '{print $1}' /proc/uptime 2>/dev/null || true)"
printf 'mem\t%s\t%s\n' "$(awk '/MemTotal:/{print $2}' /proc/meminfo 2>/dev/null || true)" "$(awk '/MemAvailable:/{print $2}' /proc/meminfo 2>/dev/null || true)"
printf 'cores\t%s\n' "$(getconf _NPROCESSORS_ONLN 2>/dev/null || true)"
printf 'users-ok\n'
who 2>/dev/null | awk '{printf "user\t%s\t%s\t%s %s\t%s\n",$1,$2,$3,$4,$5}'
head -n 1 /proc/stat 2>/dev/null && sleep ${CPU_SAMPLE_GAP_MS / 1000} && head -n 1 /proc/stat 2>/dev/null || true`

function runRemoteSystem(hostAlias, timeoutMs) {
  return runProc('ssh', ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=${Math.max(1, Math.ceil(timeoutMs / 1000))}`, '--', hostAlias, REMOTE_SYSTEM_SCRIPT], timeoutMs, false)
}

function runRemoteApps(hostAlias, timeoutMs) {
  return runProc('ssh', ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=${Math.max(1, Math.ceil(timeoutMs / 1000))}`, '--', hostAlias, 'nvidia-smi', '--query-compute-apps=gpu_uuid,pid,process_name,used_memory', '--format=csv,noheader,nounits'], timeoutMs, false)
}

function runRemotePs(hostAlias, timeoutMs) {
  return runProc('ssh', ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=${Math.max(1, Math.ceil(timeoutMs / 1000))}`, '--', hostAlias, 'ps', '-eo', 'pid=,user=,etimes=,rss=,args='], timeoutMs, true)
}

function parseRemoteSystem(text, hostAlias) {
  const system = emptySystem()
  system.hostname = hostAlias
  system.platform = 'ssh'
  let firstCpu = null
  let usersReady = false
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const parts = line.split('\t')
    if (/^cpu\s/.test(line)) {
      // guest 和 guest_nice 已计入 user 和 nice；idle、iowait 都不算忙碌。
      const ticks = line.trim().split(/\s+/).slice(1, 9).map(Number)
      if (ticks.length !== 8 || ticks.some(n => !Number.isSafeInteger(n) || n < 0)) continue
      const total = ticks.reduce((a, b) => a + b, 0)
      const sample = { total, busy: total - ticks[3] - ticks[4] }
      if (firstCpu === null) firstCpu = sample
      else system.cpuPct = cpuPctBetween(firstCpu, sample)
    }
    if (parts[0] === 'host' && parts[1]) system.hostname = toText(parts[1]) ?? hostAlias
    if (parts[0] === 'uptime') {
      const uptime = Number(parts[1])
      if (Number.isFinite(uptime) && uptime >= 0) {
        system.uptimeS = Math.round(uptime)
        system.bootAtMs = Date.now() - system.uptimeS * 1000
      }
    }
    if (parts[0] === 'mem') {
      const total = Number(parts[1])
      const available = Number(parts[2])
      if (Number.isFinite(total) && total > 0) system.memTotalMiB = total / 1024
      if (Number.isFinite(available) && available >= 0) system.memAvailMiB = available / 1024
      if (system.memTotalMiB !== null && system.memAvailMiB !== null) system.memUsedMiB = Math.max(0, system.memTotalMiB - system.memAvailMiB)
    }
    if (parts[0] === 'cores') {
      const cores = Number(parts[1])
      if (Number.isInteger(cores) && cores > 0) system.cpuCores = cores
    }
    if (parts[0] === 'users-ok') {
      usersReady = true
      system.users = []
      system.usersAtMs = Date.now()
      system.usersTruncated = false
    }
    if (parts[0] === 'user' && usersReady && parts[1]) {
      system.users.push({ user: parts[1], tty: toText(parts[2]), from: toText(parts[4]), loginAtMs: null, idleS: null })
    }
  }
  if (system.users && system.users.length > 32) {
    system.users.length = 32
    system.usersTruncated = true
  }
  return system
}

/** 远程只读快照：复用本地 GPU 字段解析，远程 kill 永远不开放。 */
async function collectRemoteSnapshot(hostAlias, cfg) {
  const startedAt = Date.now()
  const [gpuResult, systemResult, appsResult, psResult] = await Promise.allSettled([
    runRemoteReadOnly(hostAlias, cfg.smiTimeoutMs),
    runRemoteSystem(hostAlias, cfg.smiTimeoutMs),
    cfg.showProcesses === true ? runRemoteApps(hostAlias, cfg.smiTimeoutMs) : Promise.resolve(''),
    cfg.showProcesses === true ? runRemotePs(hostAlias, cfg.smiTimeoutMs) : Promise.resolve('')
  ])
  if (gpuResult.status !== 'fulfilled') throw gpuResult.reason
  const rows = parseGpuLines(gpuResult.value)
  const system = systemResult.status === 'fulfilled' ? parseRemoteSystem(systemResult.value, hostAlias) : parseRemoteSystem('', hostAlias)
  const apps = appsResult.status === 'fulfilled' ? parseAppLines(appsResult.value) : []
  const psInfo = psResult.status === 'fulfilled' ? parsePsLines(psResult.value) : new Map()
  const uuidToIndex = new Map(rows.map(row => [row.uuid, row.index]).filter(([uuid]) => uuid !== null))
  const processesByIndex = new Map()
  for (const app of apps) {
    const gpuIndex = uuidToIndex.get(app.gpuUuid)
    if (gpuIndex === undefined) continue
    const extra = psInfo.get(app.pid) ?? {}
    const list = processesByIndex.get(gpuIndex) ?? []
    list.push({ pid: app.pid, user: extra.user ?? null, name: app.name, cmdline: extra.cmdline ?? null, rssMiB: extra.rssMiB ?? null, uptimeS: extra.uptimeS ?? null, memMiB: app.memMiB })
    processesByIndex.set(gpuIndex, list)
  }
  const gpus = rows.map(row => ({
    index: row.index,
    name: `GPU ${row.index ?? 0}`,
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
    processes: (processesByIndex.get(row.index) ?? []).sort((a, b) => (b.memMiB ?? 0) - (a.memMiB ?? 0)).slice(0, cfg.maxProcesses)
  }))
  return {
    ok: true,
    backend: 'ssh+nvidia-smi',
    host: hostAlias,
    driver: null,
    cuda: null,
    ts: startedAt,
    gpus,
    system,
    config: { pollMs: cfg.pollMs, showProcesses: cfg.showProcesses, allowKill: false, maxProcesses: cfg.maxProcesses }
  }
}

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
    hostname: null,
    // 登录名单：null = 拿不到（界面按「没有这块数据」显示），空数组 = 当前没人登录。
    users: null,
    usersAtMs: null,
    usersTruncated: false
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

// —— 登录名单（当前登录在这台主机上的用户）---------------------------------
// 系统区里唯一碰文件系统的部分，只读两样东西：登录记录文件（Linux 的 utmp）与
// /dev/<终端名> 的访问时间。不读内核伪文件系统，不起子进程，不写任何文件。
// 任何一步失败都只让这块留 null + 一条提醒，绝不抛错，也不碰系统区其它字段。

/** 候选路径：依次试，第一个能读到的就用（有些发行版两个里只有一个）。 */
const USERS_PATHS = Object.freeze(['/run/utmp', '/var/run/utmp'])
/** struct utmp 定长 384 字节；文件长度不是它整数倍就丢掉尾部残缺记录，不整体失败。 */
const USERS_RECORD_SIZE = 384
/** ut_type = 7（USER_PROCESS）才是真实登录会话；BOOT(2)/RUNLVL(1)/DEAD(8) 等一律不算。 */
const USERS_TYPE_USER_PROCESS = 7
/** 定长字段偏移（本机实测，并与 who 逐条对照验证过）。 */
const USERS_OFF = Object.freeze({ type: 0, pid: 4, line: 8, id: 40, user: 44, host: 76 })
const USERS_LINE_LEN = 32
const USERS_USER_LEN = 32
const USERS_HOST_LEN = 256
/**
 * 登录时间戳的两种可能布局（struct utmp 尾部）。本机实测是 4 字节 time_t：
 * tv_sec@340 / tv_usec@344 / ut_addr_v6@348；别的 libc 是 8 字节（因为 8 字节对齐，
 * ut_session 后面补了 4 字节）：tv_sec@344 / tv_usec@352 / ut_addr_v6@360。
 * 两个都探测，认不出来就整块留 null，绝不返回猜出来的时间。
 */
const USERS_LAYOUTS = Object.freeze([
  Object.freeze({ label: 'time32', sec: 340, wide: false, addr: 348 }),
  Object.freeze({ label: 'time64', sec: 344, wide: true, addr: 360 })
])
/** 名单最多列这么多条，超出置 usersTruncated（排好序再截断，砍掉的是最闲的）。 */
const USERS_MAX = 32
/** 名单专用缓存 TTL：快照最快 0.5 秒一次，但读盘 5 秒一次就够了。 */
const USERS_CACHE_TTL_MS = 5000
/** 名单缓存按「平台 + 候选路径 + 读法」分键；自检会造很多套夹具，所以顺手回收过期的键。 */
const USERS_CACHE_MAX_KEYS = 8
/** 登录时间只认「最近 400 天之内、且不比当前时刻晚一天」，其它值一律不当时间用。 */
const USERS_LOGIN_MAX_AGE_S = 400 * 86400
const USERS_LOGIN_FUTURE_S = 86400
/** 只有这两类终端名有对应的字符设备可以去 stat，其它（tmux、:1 这类）不去 stat。 */
const USERS_TTY_PATTERN = /^(?:pts\/[0-9]+|tty[0-9]+)$/
const USERS_DEV_PREFIX = '/dev/'

/** 真正落盘的读法。自检整套换掉它：数读盘次数、造「访问时间在未来」的假设备。 */
const defaultUsersIo = Object.freeze({
  readFile: path => readFileSync(path),
  stat: path => statSync(path)
})

/**
 * 名单专用的模块级缓存：与快照那层 700ms 缓存完全独立，那层的键和行为一个字都不动。
 * 读失败的结果同样缓存（否则没人登录的机器每 0.5 秒就去 open 一次）。
 */
const usersCache = new Map()

/** utmp 里全是定长 C 字符串：按 latin1 切，保证非 ASCII 用户名的字节原样保留。 */
function cstr(buffer, offset, length) {
  let end = 0
  while (end < length && buffer[offset + end] !== 0) end += 1
  return end === 0 ? '' : buffer.toString('latin1', offset, offset + end)
}

/**
 * ut_addr_v6 的头 4 个字节按内存里的顺序就是点分 IPv4（127.0.0.1 存成 7F 00 00 01）。
 * 全 0 表示没有来源地址（本机登录、tmux 派生会话）。
 */
function utmpAddrToIpv4(buffer, offset) {
  const b0 = buffer[offset]
  const b1 = buffer[offset + 1]
  const b2 = buffer[offset + 2]
  const b3 = buffer[offset + 3]
  if (b0 === 0 && b1 === 0 && b2 === 0 && b3 === 0) return null
  return `${String(b0)}.${String(b1)}.${String(b2)}.${String(b3)}`
}

/** 读一条记录的 tv_sec；整数太离谱（比如整段 0xff）也照样返回数值，由合理性检查裁决。 */
function readTvSec(buffer, start, layout) {
  try {
    if (layout.wide === true) return Number(buffer.readBigUInt64LE(start + layout.sec))
    return buffer.readInt32LE(start + layout.sec)
  } catch {
    return null
  }
}

/** 这个「秒」像不像一次真实登录：正数、不早于 400 天前、不比现在晚一天。 */
function loginSecSane(sec, sampledAt) {
  if (!Number.isFinite(sec) || sec <= 0) return false
  const nowS = sampledAt / 1000
  return sec <= nowS + USERS_LOGIN_FUTURE_S && sec >= nowS - USERS_LOGIN_MAX_AGE_S
}

/**
 * 探测这台机器用的是哪种时间布局：哪个布局能读出像样的时间就用哪个。
 * 两个位置读出来全是 0（tmux/screen 派生会话常见）→ 退回第一个布局，时间一律 null；
 * 两个位置都有值但都不像样（文件布局不认识 / 整段 0xff）→ 返回 null，调用方把
 * 登录时间全置 null 并提醒一次，绝不猜。
 */
function pickLoginLayout(buffer, starts, sampledAt) {
  let sawOnlyZeros = false
  for (const layout of USERS_LAYOUTS) {
    let sawNonZero = false
    for (const start of starts) {
      const sec = readTvSec(buffer, start, layout)
      if (sec === null || sec === 0) continue
      sawNonZero = true
      if (loginSecSane(sec, sampledAt)) return layout
    }
    if (sawNonZero === false) sawOnlyZeros = true
  }
  return sawOnlyZeros === true ? USERS_LAYOUTS[0] : null
}

/** stat 结果里的访问时间（毫秒）。不同 node 版本字段不完全一样，两个都认。 */
function statAtimeMs(stats) {
  const raw = Number(stats?.atimeMs)
  if (Number.isFinite(raw) && raw >= 0) return raw
  const date = stats?.atime
  if (date instanceof Date) {
    const ms = Number(date.getTime())
    if (Number.isFinite(ms) && ms >= 0) return ms
  }
  return null
}

/**
 * 名单排序：闲置短的排前面（读不到闲置的排最后）；闲置相同则登录近的在前（读不到登录
 * 时间的排最后）；再按用户名、终端名稳定兜底，保证同一份数据每次排出来一模一样。
 */
function compareLoginUsers(a, b) {
  if (a.idleS !== b.idleS) {
    if (a.idleS === null) return 1
    if (b.idleS === null) return -1
    return a.idleS - b.idleS
  }
  if (a.loginAtMs !== b.loginAtMs) {
    if (a.loginAtMs === null) return 1
    if (b.loginAtMs === null) return -1
    return b.loginAtMs - a.loginAtMs
  }
  if (a.user !== b.user) return a.user < b.user ? -1 : 1
  const at = a.tty === null ? '' : a.tty
  const bt = b.tty === null ? '' : b.tty
  if (at !== bt) return at < bt ? -1 : 1
  return 0
}

/** 拼提醒文案（可能同时有「尾部残缺」和「认不出时间布局」两条）。 */
function joinNotes(a, b) {
  if (a === null || a === undefined || a === '') return b ?? null
  if (b === null || b === undefined || b === '') return a
  return `${a}；${b}`
}

/**
 * 采一份登录名单。返回值多带一个 note（给日志用），系统区只取前三个字段。
 * @returns {{ users: Array|null, usersAtMs: number|null, usersTruncated: boolean, note: string|null }}
 */
function collectLoginUsersAt(platform, paths, io, sampledAt) {
  /** 「拿不到」的形状：users 与 usersAtMs 一起 null，界面按「没有这块数据」显示。 */
  const unavailable = note => ({ users: null, usersAtMs: null, usersTruncated: false, note })

  // 只有 Linux 有 utmp 这个布局：macOS 用的是 utmpx（字段偏移、记录长度和 ut_type
  // 取值全都不同，而且默认不记录登录），Windows 没有这个文件；未知平台同样不解析。
  // 这三种情况一律 users:null —— 这不是故障，所以不写进日志提醒。
  if (platform !== 'linux') return unavailable(null)

  // 候选路径依次试，第一个能读到的就用。
  let buffer = null
  let lastError = null
  for (const path of paths) {
    try {
      const raw = io.readFile(path)
      if (typeof raw === 'string') {
        buffer = Buffer.from(raw, 'latin1')
        break
      }
      if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
        buffer = Buffer.from(raw)
        break
      }
      lastError = new Error(`${path} 读回来的不是二进制内容`)
    } catch (error) {
      lastError = error
    }
  }
  if (buffer === null) {
    return unavailable(`登录名单：读不到登录记录文件（试过 ${paths.join('、')}）：${String(lastError?.code ?? lastError?.message ?? lastError ?? '未知原因')}`)
  }

  // 按定长切记录；尾部凑不满一条的残缺直接丢掉，不整体失败。
  const recordCount = Math.floor(buffer.length / USERS_RECORD_SIZE)
  const tailBytes = buffer.length - recordCount * USERS_RECORD_SIZE
  let note = tailBytes === 0
    ? null
    : `登录名单：文件尾部有 ${String(tailBytes)} 字节凑不满一条记录，已丢掉（按每条 ${String(USERS_RECORD_SIZE)} 字节解析）`

  const starts = []
  for (let i = 0; i < recordCount; i += 1) {
    const start = i * USERS_RECORD_SIZE
    if (buffer.readInt16LE(start + USERS_OFF.type) !== USERS_TYPE_USER_PROCESS) continue
    starts.push(start)
  }
  // 读到了文件、但一条登录会话都没有：空数组（界面显示「当前没人登录」），
  // 这跟「拿不到」（null）是两种状态，绝不能混。
  if (starts.length === 0) return { users: [], usersAtMs: sampledAt, usersTruncated: false, note }

  const layout = pickLoginLayout(buffer, starts, sampledAt)
  if (layout === null) {
    note = joinNotes(note, '登录名单：登录时间的字段布局认不出来（两个候选偏移都没有像样的时间戳），登录时间一律留空')
  }

  const users = []
  for (const start of starts) {
    // 用户名为空的记录没有展示价值，整条丢掉（终端名可能为空，那种保留、tty 给 null）。
    const user = cstr(buffer, start + USERS_OFF.user, USERS_USER_LEN)
    if (user === '') continue
    const line = cstr(buffer, start + USERS_OFF.line, USERS_LINE_LEN)

    let loginAtMs = null
    if (layout !== null) {
      const sec = readTvSec(buffer, start, layout)
      // tv_sec = 0 是 tmux/screen 派生会话的常态：登录时间留 null，不能显示成 1970 年。
      if (sec !== null && sec !== 0 && loginSecSane(sec, sampledAt)) loginAtMs = Math.round(sec * 1000)
    }

    // 来源地址：ut_host 有内容就用它（可能是 IP，也可能是 tmux(1234).%3、:pts/1:S.0
    // 这类客户端串）；没有就退回 ut_addr_v6 的头 4 字节。时间布局都认不出来的时候
    // 地址偏移也说不准，宁可不给也不猜。
    const host = cstr(buffer, start + USERS_OFF.host, USERS_HOST_LEN)
    const from = host !== '' ? host : (layout === null ? null : utmpAddrToIpv4(buffer, start + layout.addr))

    // 闲置时长：stat 终端设备文件的访问时间。relatime 语义下精度只到小时级，
    // 界面上要叫「大约」。stat 失败或数值不合理只让 idleS 留 null，其余字段照常。
    let idleS = null
    if (line !== '' && USERS_TTY_PATTERN.test(line)) {
      try {
        const atimeMs = statAtimeMs(io.stat(USERS_DEV_PREFIX + line))
        if (atimeMs !== null) {
          const deltaS = Math.round((sampledAt - atimeMs) / 1000)
          const olderThanLogin = loginAtMs !== null && atimeMs + 86_400_000 < loginAtMs
          if (deltaS >= 0 && deltaS <= USERS_LOGIN_MAX_AGE_S && olderThanLogin === false) idleS = deltaS
        }
      } catch {
        // 设备不存在（ENOENT）或没权限（EACCES）都走这里：不提醒、不连累其它字段。
      }
    }

    users.push({ user, tty: line === '' ? null : line, from: from ?? null, loginAtMs, idleS })
  }

  users.sort(compareLoginUsers)
  let truncated = false
  if (users.length > USERS_MAX) {
    truncated = true
    users.length = USERS_MAX
  }
  return { users, usersAtMs: sampledAt, usersTruncated: truncated, note }
}

/**
 * 名单入口（带 5 秒缓存）。参数全部可注入，默认走真实文件系统与本机平台。
 * 单独导出是为了让自检和现场排查能直接调它，不必搭一整套路由。
 * @param options.platform 覆盖平台名（默认 node:os）。
 * @param options.paths 覆盖候选路径（默认 /run/utmp、/var/run/utmp）。
 * @param options.io 覆盖 readFile / stat（自检数读盘次数、造假 atime 用）。
 * @param options.now 覆盖取时刻的函数（自检用可控时钟，免得真等 30 秒）。
 */
export function collectLoginUsers(options = {}) {
  const platform = typeof options.platform === 'string' && options.platform !== ''
    ? options.platform
    : readPlatformName(nodeOs)
  const paths = Array.isArray(options.paths) && options.paths.length > 0 ? options.paths : USERS_PATHS
  const io = options.io !== null && typeof options.io === 'object' ? options.io : defaultUsersIo
  const rawNow = typeof options.now === 'function' ? Number(options.now()) : Date.now()
  return loginUsersCached(platform, paths, io, Number.isFinite(rawNow) ? rawNow : Date.now())
}

/**
 * 缓存壳：命中条件是「同一个键 + 距上次采集不到 5 秒」；时钟倒退回当过期处理。
 * 键多到超过上限时按最近最少使用淘汰（刚写进去的那个一定排在最后，不会被误删），
 * 免得自检造出来的几十套夹具路径把缓存撑大。
 */
function loginUsersCached(platform, paths, io, nowMs) {
  // 平台必须在键里：不然一次 darwin/win32 的「拿不到」会被缓存给同一进程后来的 Linux 采集。
  const key = `${String(platform)}|${JSON.stringify(paths)}|${io === defaultUsersIo ? 'fs' : 'inj'}`
  const hit = usersCache.get(key)
  if (hit !== undefined) {
    const age = nowMs - hit.at
    if (age >= 0 && age < USERS_CACHE_TTL_MS) return hit.result
  }
  const result = collectLoginUsersAt(platform, paths, io, nowMs)
  usersCache.delete(key)
  usersCache.set(key, { at: nowMs, result })
  if (usersCache.size > USERS_CACHE_MAX_KEYS) {
    let toDrop = usersCache.size - USERS_CACHE_MAX_KEYS
    for (const cachedKey of usersCache.keys()) {
      if (toDrop <= 0) break
      if (cachedKey === key) continue
      usersCache.delete(cachedKey)
      toDrop -= 1
    }
  }
  return result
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
 * @param overrides.utmpPaths 登录记录文件的候选路径（只能由代码注入，自检指向夹具）。
 * @param overrides.usersIo 登录名单的 readFile / stat（自检用它数读盘次数、造假 atime）。
 * @param overrides.usersNow 登录名单的取时刻函数（自检用可控时钟验 5 秒缓存）。
 * 这三个和 sysInfo / platform 一样：条目配置是 JSON，给不出函数和数组语义，
 * 所以只有代码里注入才生效，配置文件里写不出后门。
 */
function createCollector(cfg, logger, overrides = {}) {
  // 平台信息默认取 node:os；自检可以换成假的 sysInfo / platform 来跑 win32、darwin 分支。
  const sysInfo = overrides.sysInfo !== null && typeof overrides.sysInfo === 'object' ? overrides.sysInfo : nodeOs
  const platformName = typeof overrides.platform === 'string' && overrides.platform !== ''
    ? overrides.platform
    : readPlatformName(sysInfo)
  // 登录名单的读法：默认读真实文件系统的默认候选路径；自检整套换掉它来造夹具。
  const injectedPaths = Array.isArray(overrides.utmpPaths)
    ? overrides.utmpPaths.filter(path => typeof path === 'string' && path !== '')
    : []
  // 注入了一堆空字符串也不能把候选路径清空（清空等于永远读不到，会假红）。
  const usersPaths = injectedPaths.length > 0 ? injectedPaths : [...USERS_PATHS]
  const usersIo = overrides.usersIo !== null && typeof overrides.usersIo === 'object' ? overrides.usersIo : defaultUsersIo
  const usersNow = typeof overrides.usersNow === 'function' ? overrides.usersNow : null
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
     * 外加一份「当前登录在这台主机上的用户」名单（Linux 上读登录记录文件，自带 5 秒
     * 缓存）。任何一步失败只让那一个字段留 null，GPU 完全不受影响，整场只 warn 一次。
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

    // 登录名单：只有这一项会碰文件系统（读登录记录 + stat 终端设备），自带 5 秒缓存，
    // 所以快照 0.5 秒一轮也不会每轮读盘。拿不到就 users / usersAtMs 一起 null ——
    // 界面据此判断「没有这块数据」，跟「有数据、当前没人登录」（空数组）是两回事。
    // 这里绝不允许影响上面任何一项：collectLoginUsersAt 内部已把所有失败变成 null，
    // 外层再兜一层，真炸了也只让这三格退回默认值。
    try {
      const rawNow = usersNow === null ? Date.now() : Number(usersNow())
      const list = loginUsersCached(platformName, usersPaths, usersIo, Number.isFinite(rawNow) ? rawNow : Date.now())
      system.users = list.users
      system.usersAtMs = list.usersAtMs
      system.usersTruncated = list.usersTruncated
      if (typeof list.note === 'string' && list.note !== '') note(new Error(list.note))
    } catch (error) {
      system.users = null
      system.usersAtMs = null
      system.usersTruncated = false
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
  // win32、darwin，以及「读不到系统信息」的路径；utmpPaths / usersIo / usersNow
  // 同理，只给自检指夹具、数读盘次数、拨时钟用，配置文件里写不出这些后门。
  const { collect } = createCollector(cfg, ctx.logger, {
    sysInfo: config?.sysInfo,
    platform: config?.platform,
    utmpPaths: config?.utmpPaths,
    usersIo: config?.usersIo,
    usersNow: config?.usersNow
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

    host.effect(() => {
      const dispose = host.webServer.register({
        kind: 'exact', path: HOSTS_PATH, auth: AUTH_RULE,
        handler: (request, response, peer) => {
          if (rejected(request, response, peer)) return
          if (request?.method !== 'GET') { response.writeHead(405, { allow: 'GET' }); response.end(); return }
          response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          response.end(JSON.stringify({ ok: true, hosts: readSshHostAliases(), ts: Date.now() }))
        }
      })
      return () => { if (typeof dispose === 'function') dispose() }
    }, 'dsh-gpu-top: hosts route')

    host.effect(() => {
      const dispose = host.webServer.register({
        kind: 'exact', path: REMOTE_SNAPSHOT_PATH, auth: AUTH_RULE,
        handler: async (request, response, peer) => {
          if (rejected(request, response, peer)) return
          if (request?.method !== 'GET') { response.writeHead(405, { allow: 'GET' }); response.end(); return }
          const raw = String(request?.url ?? '')
          const value = raw.includes('?') ? new URL(raw, 'http://localhost').searchParams.get('host') : null
          const alias = value && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) ? value : null
          if (!alias || !readSshHostAliases().includes(alias)) {
            response.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
            response.end(JSON.stringify({ ok: false, reason: '未知 SSH Host 别名。', ts: Date.now() })); return
          }
          try {
            const payload = await collectRemoteSnapshot(alias, cfg)
            response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            response.end(JSON.stringify(payload))
          } catch (error) {
            response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
            response.end(JSON.stringify({ ok: false, host: alias, reason: String(error?.message ?? error), ts: Date.now() }))
          }
        }
      })
      return () => { if (typeof dispose === 'function') dispose() }
    }, 'dsh-gpu-top: remote snapshot route')
  })
}
