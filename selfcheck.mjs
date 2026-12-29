#!/usr/bin/env node
// 自检：造假运行环境（假 ctx / 假 webServer / 假 req / 假 res），按真实执行
// 顺序调用 lib/index.js 注册的路由，逐项断言并打印 PASS/FAIL；任一失败退出码 1。
import { Readable } from 'node:stream'
import { readFile } from 'node:fs/promises'
import { mkdirSync, mkdtempSync, writeFileSync, chmodSync, rmSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import * as nodeOs from 'node:os'
import { apply, collectLoginUsers, parseSshHostAliases } from './lib/index.js'

const SNAPSHOT_PATH = '/dsh-gpu-top/snapshot'
const KILL_PATH = '/dsh-gpu-top/kill'
const HOSTS_PATH = '/dsh-gpu-top/hosts'
const REMOTE_SNAPSHOT_PATH = '/dsh-gpu-top/remote-snapshot'

let failed = 0
let passed = 0

/** 打印一项断言结果。 */
function check(label, ok, detail) {
  const tag = ok === true ? 'PASS' : 'FAIL'
  if (ok === true) passed += 1
  else failed += 1
  const suffix = detail === undefined || detail === '' ? '' : `  ${detail}`
  console.log(`[${tag}] ${label}${suffix}`)
}

/** 非致命提醒（不计入失败）。 */
function warn(label, detail) {
  console.log(`[WARN] ${label}${detail === undefined ? '' : `  ${detail}`}`)
}

/** 数一处正则的命中次数（0 命中时 String.prototype.match 返回 null）。 */
function countMatches(text, regexp) {
  return (text.match(regexp) ?? []).length
}

/**
 * 造假的平台信息来源（我没法真去跑 win32 / darwin，自检靠它验这些分支）。
 * 每调一次 cpus()，各核时间片就往前推 busyPerCore + idlePerCore，所以两轮之间的
 * 占用率恒等于 busyPerCore / (busyPerCore + idlePerCore)，可以手算对数。
 * broken 里点名的方法会抛错，用来验「读不到就 null」的降级路径。
 */
function makeFakeOs(options) {
  const broken = new Set(options.broken ?? [])
  const guard = key => {
    if (broken.has(key)) throw new Error(`模拟：os.${key}() 在这里读不到`)
  }
  let step = 0
  return {
    cpus() {
      guard('cpus')
      step += 1
      return Array.from({ length: options.cores }, () => ({
        model: 'fake-cpu',
        times: {
          user: 1000 + options.busyPerCore * step,
          nice: 0,
          sys: 500,
          idle: 8000 + options.idlePerCore * step,
          irq: 0
        }
      }))
    },
    loadavg() {
      guard('loadavg')
      return options.load.slice()
    },
    totalmem() {
      guard('totalmem')
      return options.totalBytes
    },
    freemem() {
      guard('freemem')
      return options.freeBytes
    },
    uptime() {
      guard('uptime')
      return options.up
    },
    userInfo() {
      guard('userInfo')
      return { username: options.username }
    },
    arch() {
      guard('arch')
      return options.machineArch
    },
    hostname() {
      guard('hostname')
      return options.hostName
    },
    platform() {
      guard('platform')
      return options.platformName
    }
  }
}

// —— 登录名单夹具：造 struct utmp 记录（定长 384 字节）----------------------
// 夹具一律写在临时目录里（mkdtemp），跑完删掉，仓库里不留东西。
const UTMP_SIZE = 384

/** 把字符串按 latin1 写进定长字段；不补齐，尾巴留 0，就是 C 字符串。 */
function putFixedString(record, offset, size, text) {
  if (text === null || text === undefined || text === '') return
  const bytes = Buffer.from(String(text), 'latin1')
  bytes.copy(record, offset, 0, Math.min(bytes.length, size))
}

/** 点分 IPv4 按内存顺序写进 ut_addr_v6 的头 4 字节（127.0.0.1 → 7F 00 00 01）。 */
function putAddrV6(record, offset, dotted) {
  if (dotted === null || dotted === undefined || dotted === '') return
  const parts = String(dotted).split('.').map(part => Number(part))
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) {
    throw new Error(`夹具里的假地址不合法：${String(dotted)}`)
  }
  parts.forEach((part, index) => { record[offset + index] = part })
}

/**
 * 造一条 utmp 记录。
 * @param opts.type ut_type，默认 7 = USER_PROCESS
 * @param opts.layout 'time32'（本机实测：tv_sec@340 / ut_addr_v6@348）或
 *                    'time64'（另一种 libc 的 8 字节对齐：tv_sec@344 BigUInt64 / ut_addr_v6@360）
 * @param opts.fillTailFf true = 把 ut_session 起一直到地址区整段填 0xff，
 *                        用来造「两种布局都不合理」的文件
 */
function utmpRecord(opts) {
  const record = Buffer.alloc(UTMP_SIZE)
  record.writeInt16LE(opts.type === undefined ? 7 : opts.type, 0)
  record.writeInt32LE(opts.pid === undefined ? 4242 : opts.pid, 4)
  putFixedString(record, 8, 32, opts.line)
  putFixedString(record, 40, 4, opts.id)
  putFixedString(record, 44, 32, opts.user)
  putFixedString(record, 76, 256, opts.host)
  if (opts.layout === 'time64') {
    record.writeBigUInt64LE(BigInt(opts.sec === undefined ? 0 : opts.sec), 344)
    record.writeUInt32LE(opts.usec === undefined ? 0 : opts.usec, 352)
    putAddrV6(record, 360, opts.addr)
  } else {
    record.writeInt32LE(opts.sec === undefined ? 0 : opts.sec, 340)
    record.writeUInt32LE(opts.usec === undefined ? 0 : opts.usec, 344)
    putAddrV6(record, 348, opts.addr)
  }
  if (opts.fillTailFf === true) record.fill(0xff, 336, 364)
  return record
}

/** 若干条记录拼成一个夹具文件。 */
function utmpFile(records) {
  return Buffer.concat(records)
}

/** 临时目录：跑完统一删（见汇总前的 cleanupFixtures）。 */
const fixtureDirs = []
function fixtureDir() {
  const dir = mkdtempSync(join(nodeOs.tmpdir(), 'dsh-gpu-top-utmp-'))
  fixtureDirs.push(dir)
  return dir
}
function cleanupFixtures() {
  for (const dir of fixtureDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch (error) {
      warn(`清理夹具目录失败：${dir}`, String(error?.message ?? error))
    }
  }
}

/** 把一个夹具写到临时目录，返回它的路径（每次一个新目录，保证名单缓存的键不串）。 */
function writeUtmpFixture(name, bytes) {
  const file = join(fixtureDir(), name)
  writeFileSync(file, bytes)
  return file
}

/** 拿夹具跑一次快照：每次一个新采集器实例，返回 { harness, body, system }。 */
async function snapshotWithUtmp(config) {
  const harness = makeHarness(config)
  const res = await harness.call(SNAPSHOT_PATH, { method: 'GET' }, 9000)
  const body = JSON.parse(res.body)
  return { harness, res, body, system: body.system }
}

/**
 * 自带的独立解码器：只按文档偏移取字段，不调 lib 里的解析函数。
 * 真实机器对数用它当尺子，lib 的解析写错了这里对不上就会红。
 */
function decodeUtmpIndependently(buffer) {
  const take = (base, offset, size) => {
    let end = 0
    while (end < size && buffer[base + offset + end] !== 0) end += 1
    return buffer.toString('latin1', base + offset, base + offset + end)
  }
  const rows = []
  for (let base = 0; base + UTMP_SIZE <= buffer.length; base += UTMP_SIZE) {
    if (buffer.readInt16LE(base) !== 7) continue
    const host = take(base, 76, 256)
    rows.push({
      user: take(base, 44, 32),
      line: take(base, 8, 32),
      host,
      from: host === ''
        ? `${String(buffer[base + 348])}.${String(buffer[base + 349])}.${String(buffer[base + 350])}.${String(buffer[base + 351])}`
        : host,
      sec: buffer.readInt32LE(base + 340)
    })
  }
  return rows
}

/**
 * 造假运行环境：假 webServer（按 path 抓住 handler，返回真析构函数）+ 假
 * connection（平台自带的来源/登录闸门）+ 假 ctx。
 * cordis 的 inject 把「注入后的子上下文」交给回调，那个子上下文自己也有
 * effect / inject / logger，所以假对象必须一样补齐，否则插件里的
 * hostCtx.effect(...) 就找不到函数。
 * @param config 传给 apply 的条目配置。
 * @param options.withWebServer false 时这个 profile 没有 webServer 服务，
 *        inject 的回调不会被调用（用来验证没有 web 层也不会炸）。
 * @param options.withConnection false 时没有 connection 服务（用来验证少了闸门
 *        服务就不会注册路由，等于默认关死）。
 * @param options.rejection 假闸门的返回值：undefined 放行；401 / 403 拒绝。
 * @param options.connection 换掉整个假 connection（造 0.3.x：只有 admit /
 *        authentication.authenticate，没有 requestRejection）。给了它就完全
 *        顶掉默认那个带 requestRejection 的 0.2.x 形状。
 * @param options.peer 派发 handler 时的第三个参数。0.3.0-rc.4 的 webServer 在
 *        auth:"required" 放行时一定把已登录 Peer 传进来（dsh-host-webserver 0.3.0-rc.4
 *        lib/index.js:509），0.2.2-rc.5 的调用点是 responder.handler(req, res)
 *        （同一包 0.2.2-rc.5 的 lib/index.js:471），所以这个参数正是「平台已经做过
 *        登录校验」的信号；不给就是 undefined（老 profile）。
 */
function makeHarness(config, options = {}) {
  const routes = new Map()
  const fakeWebServer = {
    register(route) {
      if (typeof route?.path !== 'string' || typeof route?.handler !== 'function') {
        throw new Error('route 缺少 path 或 handler')
      }
      // 两版 webServer 在这一点上行为一致：register 只把路由对象原样存进路由表，
      // 未知字段（0.2.2-rc.5 时代的 auth）既不校验也不报错，派发只读 kind / path /
      // handler / resource。11.4 会拿真的 0.2.2-rc.5 包实测这一条。
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    }
  }
  /** 假闸门：记录每一次被问到的请求，返回值按 options.rejection。 */
  const fenceCalls = []
  const fakeConnection = options.connection !== undefined
    ? options.connection
    : {
        requestRejection(request) {
          fenceCalls.push({ headers: request?.headers, method: request?.method })
          return options.rejection
        }
      }
  const services = {}
  if (options.withWebServer !== false) services.webServer = fakeWebServer
  if (options.withConnection !== false) services.connection = fakeConnection
  const disposers = []
  /** 假 logger：把三类日志都记下来，自检要数「只提醒了一次」这类断言。 */
  const logs = { info: [], warn: [], error: [] }
  const logger = {
    info(msg) {
      logs.info.push(String(msg))
    },
    warn(msg) {
      logs.warn.push(String(msg))
    },
    error(msg) {
      logs.error.push(String(msg))
    }
  }
  /** 假 effect：立刻跑 fn，拿到析构函数就存起来。 */
  const effect = (fn, label) => {
    const d = fn()
    const dispose = () => {
      if (typeof d === 'function') d()
    }
    disposers.push(dispose)
    return dispose
  }
  /** 造一个作用域；inject 只把「确实存在的服务」并进子作用域，缺失就不回调。 */
  const scopeOf = extras => {
    const scope = { effect, logger, ...extras }
    scope.inject = (names, cb) => {
      const picked = {}
      let missing = false
      for (const name of names ?? []) {
        if (services[name] === undefined) {
          missing = true
          continue
        }
        picked[name] = services[name]
      }
      if (missing) return undefined
      return cb(scopeOf({ ...scope, ...picked }))
    }
    return scope
  }
  const ret = apply(scopeOf({}), config)
  let callCount = 0
  return {
    routes,
    disposers,
    fenceCalls,
    logs,
    get calls() {
      return callCount
    },
    returnValue: ret,
    async call(path, req, timeoutMs = 8000) {
      const route = routes.get(path)
      if (route === undefined) throw new Error(`路由没注册：${path}`)
      callCount += 1
      // 真 req 一定带 headers（平台闸门要看 Host/Origin），假 req 也补上。
      if (req.headers === undefined) req.headers = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }
      const res = {
        statusCode: 0,
        headers: null,
        body: '',
        writeHead(code, headers) {
          this.statusCode = code
          this.headers = headers ?? {}
        },
        end(chunk) {
          if (chunk !== undefined && chunk !== null) this.body += String(chunk)
        }
      }
      // 第三个参数模拟 0.3.x 派发传进来的已登录 Peer（options.peer 不给就是 undefined，
      // 与 0.2.2-rc.5 的 handler(req, res) 一致）。
      await withTimeout(Promise.resolve().then(() => route.handler(req, res, options.peer)), timeoutMs)
      return res
    }
  }
}

/** 有界出口：超过 timeoutMs 还没返回就报错。 */
function withTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`超时：${timeoutMs}ms 内没有返回`)), timeoutMs)
    timer.unref?.()
    promise.then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      error => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

/** 递归扫出 undefined / NaN / Infinity，这些值不该出现在 payload 里。 */
function findBadValues(value, path = '$', out = []) {
  if (value === undefined) out.push(`${path} = undefined`)
  else if (typeof value === 'number' && !Number.isFinite(value)) out.push(`${path} = ${String(value)}`)
  else if (Array.isArray(value)) value.forEach((item, i) => findBadValues(item, `${path}[${i}]`, out))
  else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) findBadValues(item, `${path}.${key}`, out)
  }
  return out
}

const GPU_NUMERIC_FIELDS = [
  'index',
  'utilPct',
  'memUtilPct',
  'memUsedMiB',
  'memFreeMiB',
  'memTotalMiB',
  'tempC',
  'memTempC',
  'powerW',
  'powerLimitW',
  'fanPct',
  'clockSm',
  'clockMaxSm'
]
const PROC_NUMERIC_FIELDS = ['pid', 'rssMiB', 'uptimeS', 'memMiB']

/** 校验一份 ok:true 的快照 payload，返回问题列表。 */
function auditSnapshot(payload) {
  const problems = []
  if (payload.backend !== 'nvidia-smi') problems.push(`backend=${String(payload.backend)}`)
  if (!Number.isFinite(payload.ts)) problems.push('ts 不是数字')
  if (!Array.isArray(payload.gpus)) problems.push('gpus 不是数组')
  const bad = findBadValues(payload)
  if (bad.length > 0) problems.push(`脏值 ${bad.length} 处：${bad.slice(0, 5).join(' | ')}`)
  for (const gpu of payload.gpus ?? []) {
    for (const field of GPU_NUMERIC_FIELDS) {
      const v = gpu[field]
      if (!(v === null || (typeof v === 'number' && Number.isFinite(v)))) {
        problems.push(`gpu#${String(gpu.index)}.${field} = ${JSON.stringify(v)}`)
      }
    }
    if (!Number.isInteger(gpu.index)) problems.push(`gpu.index 不是整数：${JSON.stringify(gpu.index)}`)
    if (typeof gpu.name !== 'string' || gpu.name === '') problems.push(`gpu#${String(gpu.index)}.name 非字符串`)
    if (!Number.isFinite(gpu.memTotalMiB) || gpu.memTotalMiB <= 0) {
      problems.push(`gpu#${String(gpu.index)}.memTotalMiB = ${JSON.stringify(gpu.memTotalMiB)}`)
    }
    if (!Array.isArray(gpu.processes)) problems.push(`gpu#${String(gpu.index)}.processes 不是数组`)
    for (const proc of gpu.processes ?? []) {
      if (!Number.isInteger(proc.pid) || proc.pid <= 0) problems.push(`gpu#${String(gpu.index)} 有非法 pid：${JSON.stringify(proc.pid)}`)
      if (!(proc.memMiB === null || (typeof proc.memMiB === 'number' && Number.isFinite(proc.memMiB)))) {
        problems.push(`pid ${String(proc.pid)}.memMiB = ${JSON.stringify(proc.memMiB)}`)
      }
      for (const field of PROC_NUMERIC_FIELDS) {
        const v = proc[field]
        if (!(v === null || (typeof v === 'number' && Number.isFinite(v)))) {
          problems.push(`pid ${String(proc.pid)}.${field} = ${JSON.stringify(v)}`)
        }
      }
    }
  }
  return problems
}

// 模拟 SSH 逐帧响应，覆盖真实路由、子进程、解析与缓存。固定脚本另由 selfcheck-script.mjs 执行。
async function checkRemoteSnapshot() {
  if (process.platform === 'win32') return warn('SSH 脚本测试需要 POSIX shell')
  const dir = fixtureDir()
  mkdirSync(join(dir, '.ssh'))
  const configPath = join(dir, '.ssh', 'config')
  writeFileSync(configPath, 'Host sample broken empty missing fallback # ignored\r\n')
  writeFileSync(join(dir, 'ssh'), String.raw`#!/bin/sh
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
target=$2
echo "$target" >> "$HOME/starts"
if [ "$target" = fallback ]; then
  case "$3" in printf*) ;; *) exit 0 ;; esac
fi
while [ "$target" = fallback ] || read -r request; do
  echo __DSH_GPU__
  echo '0, GPU-A, 62, 5, 595, 23487, 24564, 43, N/A, 106.75, 450.00, 0, 2850, 3135, P2, Default'
  if [ "$target" = missing ]; then echo __DSH_APPS_ERROR__; else
    echo __DSH_APPS__
    if [ "$target" != empty ]; then
      echo 'GPU-A, 101, /bin/train, 50'
      echo 'GPU-A, 102, /bin/python, 500'
    fi
  fi
  echo __DSH_PS__
  [ "$target" = broken ] || echo '102 alice 98 1024 python run.py'
  echo __DSH_SYSTEM__
  printf 'host\tgpu-node\nusers-ok\t4\n'
  if [ "$target" != broken ]; then
    echo 'cpu  100 0 50 200 10 0 0 0 0 0'
    echo 'cpu  120 0 55 270 15 0 0 0 10 0'
  fi
  printf '__DSH_NAMES__\n0, Example GPU\n__DSH_VERSION__\nKMD version : 999.99\nCUDA Version : 13.0\n__DSH_END__\n'
  [ "$target" != fallback ] || exit 0
done
`, { mode: 0o700 })
  const { HOME, PATH } = process.env
  const instances = new Map()
  try {
    process.env.HOME = dir
    process.env.PATH = `${dir}:${PATH}`
    const get = async (host, showProcesses = true) => {
      if (!instances.has(showProcesses)) instances.set(showProcesses, makeHarness({ showProcesses, maxProcesses: 1, allowKill: true }))
      const h = instances.get(showProcesses)
      const res = await h.call(REMOTE_SNAPSHOT_PATH, { method: 'GET', url: `${REMOTE_SNAPSHOT_PATH}?host=${host}` })
      return JSON.parse(res.body)
    }
    const concurrent = await Promise.all(Array.from({ length: 10 }, () => get('sample')))
    const first = concurrent[0]
    const starts = async () => (await readFile(join(dir, 'starts'), 'utf8')).trim().split('\n')
    check('0.4a 十个请求共用首帧与一条连接', concurrent.every(r => r.ok && r.ts === first.ts) && (await starts()).length === 1)
    check('0.4b 注释里的单词不能作为连接目标', !(await get('ignored')).ok && (await starts()).length === 1)
    check('0.4c 解析型号、版本和登录信息实际采样时间', first.gpus?.[0]?.name === 'Example GPU' && first.driver === '999.99' && first.cuda === '13.0' && first.ts - first.system.usersAtMs >= 4000)
    check('0.5 SSH 首帧读到主机名，CPU 忙 25、空闲和等待 75，guest 不重复算',
      first.system?.hostname === 'gpu-node' && first.system.cpuPct === 25)
    const gpu = first.gpus?.[0]
    check('0.6 SSH GPU 利用率与显存利用率分开，按显存排序截断，保留进程设置且禁用结束',
      first.ok && gpu?.utilPct === 62 && gpu.memUtilPct === 5 && gpu.processes.length === 1 &&
      gpu.processes[0].pid === 102 && gpu.processes[0].user === 'alice' && first.config.showProcesses === true &&
      first.config.maxProcesses === 1 && first.config.allowKill === false)
    const broken = await get('broken')
    check('0.7 CPU 和 ps 读取失败时，GPU 与进程仍保留', broken.system?.cpuPct === null &&
      broken.gpus[0].utilPct === 62 && broken.gpus[0].processes[0]?.pid === 102 && broken.gpus[0].processes[0].user === null)
    const empty = await get('empty')
    const off = await get('sample', false)
    check('0.8 无进程与关闭采集的配置不同', empty.config?.showProcesses === true && empty.gpus[0].processes.length === 0 &&
      off.config?.showProcesses === false && off.gpus[0].processes.length === 0)
    const missing = await get('missing')
    check('0.8a 查询失败不冒充没有进程', missing.ok && missing.processesUnavailable && !empty.processesUnavailable)
    check('0.8b 不接受标准输入时使用合并单次命令', (await get('fallback')).ok)
    const count = (await starts()).length
    writeFileSync(configPath, 'Host replacement\n')
    check('0.8c 删掉别名立即拒绝，新增别名可用', !(await get('sample')).ok && (await get('replacement')).ok && (await starts()).length === count + 1)
    writeFileSync(configPath, 'Host sample\n')
    check('0.8d 恢复别名不复用旧连接和数据', (await get('sample')).ok && (await starts()).length === count + 2)
  } finally {
    for (const h of instances.values()) for (const dispose of h.disposers) dispose()
    if (HOME === undefined) delete process.env.HOME
    else process.env.HOME = HOME
    process.env.PATH = PATH
  }
}

async function main() {
  // 硬保险：全程接管 process.kill，任何一次真的发信号都会被记录；受保护的 pid
  // 一旦被尝试 kill 就直接拦下抛错。这样即使安全闸门失效也不会误杀真实进程。
  const guardedPids = new Set([1, 999999999, 123456])
  const realKill = process.kill
  const killCalls = []
  process.kill = (pid, signal) => {
    killCalls.push({ pid: Number(pid), signal })
    if (guardedPids.has(Number(pid))) {
      throw Object.assign(new Error('selfcheck 拦下了对受保护 pid 的 kill'), { code: 'ESRCH' })
    }
    return realKill(pid, signal)
  }

  // ---- 0. 装载与路由注册 --------------------------------------------------
  const h = makeHarness(undefined)
  check(
    '0.1 apply() 返回值是 undefined 或析构函数（不是字符串/对象）',
    h.returnValue === undefined || typeof h.returnValue === 'function',
    `typeof=${h.returnValue === undefined ? 'undefined' : typeof h.returnValue}`
  )
  const snapRoute = h.routes.get(SNAPSHOT_PATH)
  const killRoute = h.routes.get(KILL_PATH)
  const hostsRoute = h.routes.get(HOSTS_PATH)
  const remoteRoute = h.routes.get(REMOTE_SNAPSHOT_PATH)
  check(
    '0.2 四条 exact 路由都注册上了',
    snapRoute?.kind === 'exact' && killRoute?.kind === 'exact' && hostsRoute?.kind === 'exact' && remoteRoute?.kind === 'exact'
      && [snapRoute, killRoute, hostsRoute, remoteRoute].every(route => route?.auth === 'required'),
    [...h.routes.keys()].join(', ')
  )
  check('0.2a SSH Host 解析只保留明确别名，过滤通配符和 HostName 行',
    JSON.stringify(parseSshHostAliases('Host *\n  HostName bad\nHost gpu-a gpu-b github.com gitlab.com\nHost gpu-a\nHost !skip\nHost gpu-*\n')) === '["gpu-a","gpu-b"]',
    JSON.stringify(parseSshHostAliases('Host *\nHost gpu-a gpu-b\nHost gpu-a\nHost !skip\nHost gpu-*\n')))
  // 没有 web 层的 profile：inject 的回调不会被调用，插件必须安静装载。
  let headlessErr = null
  let headless = null
  try {
    headless = makeHarness(undefined, { withWebServer: false })
  } catch (error) {
    headlessErr = error
  }
  check('0.3 没有 webServer 的 profile 也不会炸（不注册路由、不抛异常）',
    headlessErr === null
      && (headless.returnValue === undefined || typeof headless.returnValue === 'function')
      && headless.routes.size === 0,
    headlessErr === null ? `注册路由数 ${String(headless.routes.size)}` : String(headlessErr?.message ?? headlessErr))
  const unknownRemote = await h.call(REMOTE_SNAPSHOT_PATH, { method: 'GET', url: `${REMOTE_SNAPSHOT_PATH}?host=not-configured` })
  check('0.4 未配置的 SSH Host 直接 400，不能执行远程命令',
    unknownRemote.statusCode === 400 && JSON.parse(unknownRemote.body).ok !== true,
    `status=${String(unknownRemote.statusCode)} reason=${String(JSON.parse(unknownRemote.body).reason)}`)

  await checkRemoteSnapshot()
  // ---- 1. GET snapshot 基本可用性 ---------------------------------------
  const first = await h.call(SNAPSHOT_PATH, { method: 'GET' })
  const firstBody = JSON.parse(first.body)
  check('1.1 GET snapshot → HTTP 200', first.statusCode === 200, `实际 ${String(first.statusCode)}`)
  check('1.2 content-type / cache-control 正确',
    first.headers?.['content-type'] === 'application/json; charset=utf-8' && first.headers?.['cache-control'] === 'no-store',
    JSON.stringify(first.headers ?? {}))
  check('1.3 payload.ok === true', firstBody.ok === true, firstBody.reason === undefined ? '' : `reason=${firstBody.reason}`)
  const gpuCount = Array.isArray(firstBody.gpus) ? firstBody.gpus.length : 0
  if (gpuCount === 4) check('1.4 卡数 === 4（本机 4 张 4090）', true, '4 张')
  else if (gpuCount >= 1) {
    warn('1.4 卡数不是 4，按 >= 1 放行', `实际 ${String(gpuCount)} 张（本机预期 4 张 4090）`)
    check('1.4 卡数 >= 1', true, `${String(gpuCount)} 张`)
  } else check('1.4 卡数 >= 1', false, '0 张')
  const problems = auditSnapshot(firstBody)
  check('1.5 每卡 memTotalMiB > 0、数值字段只有 number/null、进程项 pid 为正整数且 memMiB 为 number',
    problems.length === 0,
    problems.slice(0, 6).join(' | '))
  check('1.6 driver / cuda 解析出来',
    typeof firstBody.driver === 'string' && typeof firstBody.cuda === 'string',
    `driver=${String(firstBody.driver)} cuda=${String(firstBody.cuda)}`)
  const echoed = firstBody.config ?? {}
  check('1.7 config 回显默认值（pollMs 1000 / showProcesses true / allowKill true / maxProcesses 30）',
    echoed.pollMs === 1000 && echoed.showProcesses === true && echoed.allowKill === true && echoed.maxProcesses === 30,
    JSON.stringify(echoed))

  // ---- 2. 700ms 缓存命中 --------------------------------------------------
  const second = await h.call(SNAPSHOT_PATH, { method: 'GET' })
  const secondBody = JSON.parse(second.body)
  check('2.1 紧接着再 GET → ts 与第一次完全相同（缓存命中）',
    secondBody.ok === true && secondBody.ts === firstBody.ts,
    `第一次 ts=${String(firstBody.ts)}，第二次 ts=${String(secondBody.ts)}`)
  check('2.2 缓存命中是真的复用了同一份 payload（响应字节完全一致）',
    second.body === first.body,
    `两次 body 长度 ${String(first.body.length)} / ${String(second.body.length)}`)

  // ---- 3. 活性：nvidia-smi 不存在时必须有界返回 ---------------------------
  const broken = makeHarness({ nvidiaSmiPath: '/nonexistent/nvidia-smi-xyz' })
  let brokenRes = null
  let brokenErr = null
  try {
    brokenRes = await broken.call(SNAPSHOT_PATH, { method: 'GET' }, 6000)
  } catch (error) {
    brokenErr = error
  }
  const brokenBody = brokenRes === null ? null : JSON.parse(brokenRes.body)
  check('3.1 二进制不存在 → 6 秒内返回（不挂住）', brokenRes !== null, brokenErr === null ? '' : String(brokenErr?.message ?? brokenErr))
  check('3.2 返回 200 + ok:false + 非空 reason',
    brokenRes?.statusCode === 200 && brokenBody?.ok === false && typeof brokenBody?.reason === 'string' && brokenBody.reason !== '',
    brokenRes === null ? '' : `status=${String(brokenRes.statusCode)} reason=${String(brokenBody?.reason)}`)
  const brokenAgain = await broken.call(SNAPSHOT_PATH, { method: 'GET' }, 3000)
  check('3.3 失败原因进入冷却，第二次 GET 仍快速返回 ok:false',
    brokenAgain.statusCode === 200 && JSON.parse(brokenAgain.body).ok === false,
    `status=${String(brokenAgain.statusCode)}`)
  // 严格路径：nvidia-smi 指向一个存在但不可执行的文件 → 必须整体失败，
  // 不能把「有输出但退出码非 0」的残缺结果当成成功（那是 ps 专用的宽松路径）。
  const strict = makeHarness({ nvidiaSmiPath: '/etc/hostname' })
  const strictRes = await strict.call(SNAPSHOT_PATH, { method: 'GET' }, 6000)
  const strictBody = JSON.parse(strictRes.body)
  check('3.4 nvidia-smi 不可执行（退出码非 0）→ ok:false，不吃半截输出',
    strictRes.statusCode === 200 && strictBody.ok === false && typeof strictBody.reason === 'string' && strictBody.reason !== '',
    `status=${String(strictRes.statusCode)} reason=${String(strictBody?.reason)}`)

  // ---- 4. 杀进程闸门（绝不真杀任何真实进程） ------------------------------
  // （main 开头已经接管了 process.kill，这里只跑路由并看计数。）
  const gateA = await h.call(KILL_PATH, { method: 'POST', body: JSON.stringify({ pid: 1, signal: 'term' }) })
  const gateABody = JSON.parse(gateA.body)
  check('4.1 POST {pid:1, signal:"term"} → 403 且 ok 不为 true',
    gateA.statusCode === 403 && gateABody.ok !== true,
    `status=${String(gateA.statusCode)} reason=${String(gateABody.reason)}`)
  const gateB = await h.call(KILL_PATH, { method: 'POST', body: JSON.stringify({ pid: 999999999 }) })
  const gateBBody = JSON.parse(gateB.body)
  check('4.2 POST {pid:999999999} → 403 且 ok 不为 true',
    gateB.statusCode === 403 && gateBBody.ok !== true,
    `status=${String(gateB.statusCode)} reason=${String(gateBBody.reason)}`)
  const badBody = await h.call(KILL_PATH, { method: 'POST', body: 'this-is-not-json' })
  check('4.3 请求体不是 JSON → 400', badBody.statusCode === 400 && JSON.parse(badBody.body).ok !== true,
    `status=${String(badBody.statusCode)}`)
  const badPid = await h.call(KILL_PATH, { method: 'POST', body: JSON.stringify({ pid: -5 }) })
  check('4.4 pid 非法（-5）→ 400', badPid.statusCode === 400 && JSON.parse(badPid.body).ok !== true,
    `status=${String(badPid.statusCode)}`)
  const badSignal = await h.call(KILL_PATH, { method: 'POST', body: JSON.stringify({ pid: 123456, signal: 'sigterm' }) })
  check('4.5 signal 非法（sigterm）→ 400', badSignal.statusCode === 400 && JSON.parse(badSignal.body).ok !== true,
    `status=${String(badSignal.statusCode)}`)
  const noKill = makeHarness({ allowKill: false })
  const disabled = await noKill.call(KILL_PATH, { method: 'POST', body: JSON.stringify({ pid: 123456 }) })
  check('4.6 allowKill:false → 403', disabled.statusCode === 403 && JSON.parse(disabled.body).ok !== true,
    `status=${String(disabled.statusCode)} reason=${String(JSON.parse(disabled.body).reason)}`)
  // 真 node 请求体是流：这里用 Readable 走一遍流式读取分支，确认线上路径也通。
  const streamReq = Readable.from([JSON.stringify({ pid: 999999999, signal: 'kill' })])
  streamReq.method = 'POST'
  const streamRes = await h.call(KILL_PATH, streamReq)
  check('4.7 流式请求体（真实 node req）也能解析 → 403 闸门', streamRes.statusCode === 403,
    `status=${String(streamRes.statusCode)} reason=${String(JSON.parse(streamRes.body).reason)}`)
  check('4.8 到这一步为止一次 kill 都没尝试过（两条拒绝都停在闸门外面）', killCalls.length === 0,
    killCalls.length === 0 ? '尝试 kill 次数 0' : killCalls.map(c => `${String(c.pid)}/${String(c.signal)}`).join(','))
  check('4.9 每个请求都先过了平台来源/登录闸门（闸门被问次数 === 请求次数）',
    h.fenceCalls.length === h.calls && h.calls > 0,
    `请求 ${String(h.calls)} 次，闸门被问 ${String(h.fenceCalls.length)} 次`)

  // ---- 5. 方法不对 → 405 -------------------------------------------------
  const wrongMethod = await h.call(KILL_PATH, { method: 'GET' })
  check('5.1 GET /dsh-gpu-top/kill → 405 + allow: POST',
    wrongMethod.statusCode === 405 && wrongMethod.headers?.allow === 'POST',
    `status=${String(wrongMethod.statusCode)} allow=${String(wrongMethod.headers?.allow)}`)
  const wrongMethod2 = await h.call(SNAPSHOT_PATH, { method: 'POST' })
  check('5.2 POST /dsh-gpu-top/snapshot → 405 + allow: GET',
    wrongMethod2.statusCode === 405 && wrongMethod2.headers?.allow === 'GET',
    `status=${String(wrongMethod2.statusCode)} allow=${String(wrongMethod2.headers?.allow)}`)

  // ---- 6. 可见性 / 归卡链路 ----------------------------------------------
  const visRes = await h.call(SNAPSHOT_PATH, { method: 'GET' })
  const vis = JSON.parse(visRes.body)
  const withProcs = (vis.gpus ?? []).filter(g => Array.isArray(g.processes) && g.processes.length > 0)
  const procTotal = (vis.gpus ?? []).reduce((sum, g) => sum + (g.processes?.length ?? 0), 0)
  check('6.1 至少一张卡有进程（这台机器现在正占着显存）', withProcs.length > 0,
    `有进程的卡 ${String(withProcs.length)} 张，进程共 ${String(procTotal)} 条`)
  const allProcs = (vis.gpus ?? []).flatMap(g => g.processes ?? [])
  const missingUser = allProcs.filter(p => !(typeof p.user === 'string' && p.user !== ''))
  check('6.2 ps 补全后每个进程的 user 都是非空字符串', missingUser.length === 0,
    missingUser.length === 0 ? `全部 ${String(allProcs.length)} 条都有 user` : `缺 user：${missingUser.map(p => String(p.pid)).join(',')}`)
  const named = allProcs.filter(p => typeof p.name === 'string' && p.name !== '')
  check('6.3 每个进程都有 name（basename）', named.length === allProcs.length,
    named.map(p => p.name).slice(0, 6).join(','))
  const samePidMultiGpu = new Map()
  for (const gpu of vis.gpus ?? []) {
    for (const proc of gpu.processes ?? []) {
      const set = samePidMultiGpu.get(proc.pid) ?? new Set()
      set.add(gpu.index)
      samePidMultiGpu.set(proc.pid, set)
    }
  }
  const multi = [...samePidMultiGpu.entries()].filter(([, set]) => set.size > 1)
  if (multi.length > 0) {
    console.log(`[INFO] 同一进程占多张卡（按卡各列一行）：${multi.map(([pid, set]) => `${String(pid)}→GPU${[...set].join('/')}`).join(' ')}`)
  }

  // ---- 7. 析构：卸载路由不炸 ---------------------------------------------
  let disposeErr = null
  try {
    for (const dispose of h.disposers) dispose()
  } catch (error) {
    disposeErr = error
  }
  check('7.1 effect 的析构函数可重复调用且不抛错', disposeErr === null && h.routes.size === 0,
    disposeErr === null ? `剩余路由 ${String(h.routes.size)}` : String(disposeErr?.message ?? disposeErr))

  // ---- 8. 未登录 / 来源不可信时必须被平台闸门挡掉 -------------------------
  // 这台机器的 :3080 被反向代理到了公网，所以「不登录就能读快照 / 能 POST kill」
  // 是真洞。这里造一个「闸门说不放行」的 profile，看两条路由是否照实拒绝。
  const locked = makeHarness(undefined, { rejection: 401 })
  const lockedSnap = await locked.call(SNAPSHOT_PATH, { method: 'GET' })
  const lockedSnapBody = JSON.parse(lockedSnap.body)
  check('8.1 闸门拒绝(401) 时 GET snapshot → 401 且 ok 不为 true',
    lockedSnap.statusCode === 401 && lockedSnapBody.ok !== true && typeof lockedSnapBody.reason === 'string' && lockedSnapBody.reason !== '',
    `status=${String(lockedSnap.statusCode)} reason=${String(lockedSnapBody.reason)}`)
  // 未登录的人连「探测方法」都不该能做：闸门排在方法判定之前。
  const lockedProbe = await locked.call(SNAPSHOT_PATH, { method: 'POST' })
  check('8.2 闸门拒绝时 POST snapshot → 401（不是 405，说明闸门在方法判定之前）',
    lockedProbe.statusCode === 401, `status=${String(lockedProbe.statusCode)}`)
  // 最狠的一条：拿「刚刚现采到的、确实在 GPU 列表里的进程」去试，未登录也必须 401，
  // 而且一次 kill 都不能真的发出去（main 开头的 process.kill 拦截器会兜住）。
  const liveProc = (vis.gpus ?? []).flatMap(gpu => gpu.processes ?? [])[0]
  if (liveProc === undefined) {
    warn('8.3 跳过：此刻没有占显存的进程可当靶子', '稍后再跑一次即可覆盖')
  } else {
    guardedPids.add(liveProc.pid)
    const lockedKill = await locked.call(KILL_PATH, { method: 'POST', body: JSON.stringify({ pid: liveProc.pid, signal: 'kill' }) })
    const lockedKillBody = JSON.parse(lockedKill.body)
    check(`8.3 闸门拒绝时 POST kill（pid=${String(liveProc.pid)}，确实在 GPU 列表里）→ 401 且没走到 kill`,
      lockedKill.statusCode === 401 && lockedKillBody.ok !== true && killCalls.length === 0,
      `status=${String(lockedKill.statusCode)} reason=${String(lockedKillBody.reason)}，尝试 kill 次数 ${String(killCalls.length)}`)
  }
  const noFence = makeHarness(undefined, { withConnection: false })
  check('8.4 profile 里没有 connection 服务 → 干脆不注册路由（默认关死，不裸放行）',
    noFence.routes.size === 0 && (noFence.returnValue === undefined || typeof noFence.returnValue === 'function'),
    `注册路由数 ${String(noFence.routes.size)}`)
  const otherFence = makeHarness(undefined, { rejection: 403 })
  const forbidden = await otherFence.call(SNAPSHOT_PATH, { method: 'GET' })
  check('8.5 闸门给 403（来源不可信）时 → 403 且 ok 不为 true',
    forbidden.statusCode === 403 && JSON.parse(forbidden.body).ok !== true,
    `status=${String(forbidden.statusCode)}`)

  process.kill = realKill
  check('8.6 整场自检从头到尾没有对任何真实进程发过信号', killCalls.length === 0,
    killCalls.length === 0 ? '尝试 kill 次数 0' : killCalls.map(c => `${String(c.pid)}/${String(c.signal)}`).join(','))

  // ---- 9. 系统区：全部走 node:os，三家平台同一个口径 ------------------------
  const sysH = makeHarness(undefined)
  const sysPayload = JSON.parse((await sysH.call(SNAPSHOT_PATH, { method: 'GET' })).body)
  const sys = sysPayload.system
  check('9.1 system 是对象；cpuPct 是 0..100 的有限数字；cpuCores 是正整数',
    sys !== null && typeof sys === 'object' && !Array.isArray(sys)
      && typeof sys.cpuPct === 'number' && Number.isFinite(sys.cpuPct) && sys.cpuPct >= 0 && sys.cpuPct <= 100
      && Number.isInteger(sys.cpuCores) && sys.cpuCores > 0,
    `cpuPct=${String(sys?.cpuPct)}% cpuCores=${String(sys?.cpuCores)}`)
  const memOk =
    typeof sys?.memTotalMiB === 'number' && sys.memTotalMiB > 0
    && typeof sys?.memAvailMiB === 'number' && sys.memAvailMiB > 0
    && typeof sys?.memUsedMiB === 'number' && sys.memUsedMiB >= 0 && sys.memUsedMiB <= sys.memTotalMiB
    && Math.abs(sys.memUsedMiB - (sys.memTotalMiB - sys.memAvailMiB)) <= 1
  check('9.2 内存三项：total>0、avail>0、0<=used<=total 且 used=total-avail（误差 ≤1）',
    memOk,
    `total=${String(sys?.memTotalMiB)} avail=${String(sys?.memAvailMiB)} used=${String(sys?.memUsedMiB)} MiB`)
  const loadOk = ['load1', 'load5', 'load15'].every(k => typeof sys?.[k] === 'number' && Number.isFinite(sys[k]) && sys[k] >= 0)
  check('9.3 load1/5/15 是数字且 >=0（Linux 上 os.loadavg 有值）', loadOk,
    `load=${String(sys?.load1)}/${String(sys?.load5)}/${String(sys?.load15)}`)
  const badSystem = findBadValues(sys ?? null, 'system')
  check('9.4 system 里不出现 NaN / Infinity / undefined', badSystem.length === 0, badSystem.slice(0, 4).join(' | '))
  check('9.5 system 里没有 swapTotalMiB / swapUsedMiB 这两个键（契约已删，不是留 null）',
    sys !== null && !('swapTotalMiB' in sys) && !('swapUsedMiB' in sys),
    `实际键：${Object.keys(sys ?? {}).join(',')}`)

  const pctFirst = sys.cpuPct
  const tsFirst = sysPayload.ts
  await new Promise(resolve => setTimeout(resolve, 800))
  const sysPayload2 = JSON.parse((await sysH.call(SNAPSHOT_PATH, { method: 'GET' })).body)
  check('9.6 缓存过期后重新采集（ts 变了），两次 cpuPct 都是有限数字',
    sysPayload2.ts !== tsFirst && Number.isFinite(pctFirst) && Number.isFinite(sysPayload2.system?.cpuPct),
    `第一次 ${String(pctFirst)}%，第二次 ${String(sysPayload2.system?.cpuPct)}%`)

  // 9.7 新增字段跟第三方口径对数：这里由自检脚本自己读 /proc 当尺子（插件代码不读）。
  const uptimeText = await readFile('/proc/uptime', 'utf8')
  const procUptimeS = Math.round(Number(uptimeText.trim().split(/\s+/)[0]))
  /** 读一次 /proc/meminfo 里的两项（MiB）。9.7c 要连读两次做夹逼，所以提成函数。 */
  const readMeminfo = async () => {
    const text = await readFile('/proc/meminfo', 'utf8')
    const field = key => {
      const m = new RegExp(String.raw`^${key}:\s+(\d+)\s*kB`, 'm').exec(text)
      return m === null ? null : Math.round(Number(m[1]) / 1024)
    }
    return { total: field('MemTotal'), avail: field('MemAvailable') }
  }
  const realUser = nodeOs.userInfo().username
  const bootDrift = Math.abs((sys?.bootAtMs ?? 0) - (Date.now() - (sys?.uptimeS ?? 0) * 1000))
  check('9.7a uptimeS 与 /proc/uptime 对数（差 ≤2 秒）；bootAtMs=now-uptimeS*1000（±2000ms）',
    typeof sys?.uptimeS === 'number' && sys.uptimeS > 0
      && Math.abs(sys.uptimeS - procUptimeS) <= 2
      && typeof sys?.bootAtMs === 'number' && bootDrift <= 2000,
    `uptimeS=${String(sys?.uptimeS)} vs ${String(procUptimeS)}（秒），bootAtMs 偏差 ${String(bootDrift)}ms`)
  check('9.7b user / platform / arch / hostname 与 node:os 一致且非空',
    sys?.user === realUser && typeof sys?.user === 'string' && sys.user !== ''
      && sys?.platform === nodeOs.platform()
      && sys?.arch === nodeOs.arch()
      && sys?.hostname === nodeOs.hostname(),
    `user=${String(sys?.user)} platform=${String(sys?.platform)} arch=${String(sys?.arch)} hostname=${String(sys?.hostname)}`)
  // 9.7c 内存对数用「夹逼」：现采一次快照，紧挨着它前后各读一次 /proc/meminfo，插件那份
  // 读数必须跟其中至少一边对得上。夹逼这个做法保留（不是改成只比一次）：插件读到的时刻
  // 被夹在两侧读数中间，两侧各算一次差、取较小的那个再跟容差窗口比。
  //
  // 容差从固定 ±64 MiB 改成 max(256 MiB, 总内存的 1%)，窗口按这台机器的实际读数现算并打印，
  // 不写死数字。为什么放宽：这台机器 MemAvailable 亚秒级就能漂 100 MiB 以上（实测
  // 132771 vs 132658 = 113 MiB，连跑 3 遍红 1 次），窗口太紧会让「全绿」这个信号长期是
  // 脏的，反而把真问题埋在一堆假红里。这条断言真正要防的是**量级错误**：单位弄错
  // （kB 当 MiB、MiB 当 GiB）、total 与 avail 写反、拿内核 MemFree 冒充 MemAvailable——
  // 这些都会差出几十 GiB 到几个数量级（本机实测 MemFree≈4.8 GiB 对 MemAvailable≈130 GiB），
  // 宽窗口照样抓得住；下面 9.7c-rev 用「故意把 total 与 avail 互换」实测这一点。
  const memBefore = await readMeminfo()
  const freshSys = JSON.parse((await sysH.call(SNAPSHOT_PATH, { method: 'GET' }, 6000)).body).system ?? {}
  const memAfter = await readMeminfo()
  const memDiff = (a, b) => (a === null || b === null ? Number.POSITIVE_INFINITY : Math.abs(a - b))
  // 窗口按实际读数现算：max(256 MiB, 总内存的 1%)。再加一条自我约束：窗口不许超过总内存
  // 的 1/4，超过就说明这条断言被放宽成了摆设，直接算失败。
  const memTotalReference = Math.max(memBefore.total ?? 0, memAfter.total ?? 0)
  const memOnePercentMiB = Math.round(memTotalReference / 100)
  const memWindowMiB = Math.max(256, memOnePercentMiB)
  const memWindowSane = memTotalReference > 0 && memWindowMiB <= memTotalReference / 4
  /** 夹逼判据：报告值与窗口两侧读数中至少一边对上就算过。抽成函数好让反向用例复用同一个判据。 */
  const memSandwichDrift = (reported, sideA, sideB) => Math.min(memDiff(reported, sideA), memDiff(reported, sideB))
  const totalDrift = memSandwichDrift(freshSys.memTotalMiB, memBefore.total, memAfter.total)
  const availDrift = memSandwichDrift(freshSys.memAvailMiB, memBefore.avail, memAfter.avail)
  check(`9.7c 内存两项与 /proc/meminfo 对数（夹逼：与采样窗口两侧读数至少一边对上，窗口 ±${String(memWindowMiB)} MiB = max(256, 总内存 1%)）`,
    memWindowSane && memBefore.total !== null && memBefore.avail !== null
      && memAfter.total !== null && memAfter.avail !== null
      && totalDrift <= memWindowMiB && availDrift <= memWindowMiB,
    `窗口 ±${String(memWindowMiB)} MiB（总内存 ${String(memTotalReference)} MiB 的 1% = ${String(memOnePercentMiB)} MiB，与 256 MiB 取大；窗口占总内存 ${(100 * memWindowMiB / Math.max(1, memTotalReference)).toFixed(2)}%）：total ${String(freshSys.memTotalMiB)} vs ${String(memBefore.total)}/${String(memAfter.total)}，avail ${String(freshSys.memAvailMiB)} vs ${String(memBefore.avail)}/${String(memAfter.avail)} MiB（最大偏差 total ${String(totalDrift)}、avail ${String(availDrift)}）`)
  // 9.7c-rev 反向：把 total 与 avail 故意互换（最常见的写错方式），同一个判据必须变红。
  // 这一条是来证明「放宽窗口不是为了放过真错」：互换后偏差是百 GiB 量级，远超窗口。
  const swappedTotalDrift = memSandwichDrift(freshSys.memTotalMiB, memBefore.avail, memAfter.avail)
  const swappedAvailDrift = memSandwichDrift(freshSys.memAvailMiB, memBefore.total, memAfter.total)
  const swapDistance = Math.abs((freshSys.memTotalMiB ?? 0) - (freshSys.memAvailMiB ?? 0))
  if (swapDistance <= memWindowMiB) {
    warn('9.7c-rev 跳过反向用例：这台机器 avail 与 total 相差不到一个窗口，互换看不出差别',
      `相差 ${String(swapDistance)} MiB，窗口 ±${String(memWindowMiB)} MiB`)
  } else {
    check(`9.7c-rev 反向：把 total 与 avail 互换后，同一个判据必须变红（证明窗口放宽到 ±${String(memWindowMiB)} MiB 仍然抓得住写反字段这种真错）`,
      !(swappedTotalDrift <= memWindowMiB && swappedAvailDrift <= memWindowMiB),
      `互换后偏差：total ${String(swappedTotalDrift)}、avail ${String(swappedAvailDrift)} MiB（窗口只有 ±${String(memWindowMiB)} MiB）`)
  }

  // 9.8 平台信息来源整个坏掉：GPU 照常，系统字段 null，且只提醒一次、文案不提 /proc。
  const brokenOs = makeFakeOs({
    platformName: 'linux', cores: 8, busyPerCore: 40, idlePerCore: 60,
    totalBytes: 16 * 1024 * 1024 * 1024, freeBytes: 6 * 1024 * 1024 * 1024,
    up: 12345.6, username: 'nobody', machineArch: 'x64', hostName: 'box', load: [1, 1, 1],
    broken: ['cpus', 'loadavg', 'totalmem', 'freemem', 'uptime', 'userInfo', 'arch', 'hostname', 'platform']
  })
  const brokenH = makeHarness({ sysInfo: brokenOs, platform: 'linux' })
  const brokenSysBody = JSON.parse((await brokenH.call(SNAPSHOT_PATH, { method: 'GET' })).body)
  const nullOnBroken = ['cpuPct', 'cpuCores', 'load1', 'load5', 'load15', 'memTotalMiB', 'memAvailMiB',
    'memUsedMiB', 'uptimeS', 'bootAtMs', 'user', 'arch', 'hostname']
  check('9.8 平台信息全读不到 → ok 仍 true、GPU 照常 4 张、系统字段全 null（platform 用注入值）',
    brokenSysBody.ok === true && (brokenSysBody.gpus ?? []).length === 4
      && nullOnBroken.every(field => brokenSysBody.system?.[field] === null)
      && brokenSysBody.system?.platform === 'linux',
    `gpus=${String((brokenSysBody.gpus ?? []).length)} 张 system=${JSON.stringify(brokenSysBody.system ?? {})}`)
  await new Promise(resolve => setTimeout(resolve, 800))
  await brokenH.call(SNAPSHOT_PATH, { method: 'GET' })
  const sysWarns = brokenH.logs.warn.filter(msg => msg.includes('系统指标'))
  check('9.9 连采两次也只提醒一次，且提醒文案里不再出现 /proc 字样',
    sysWarns.length === 1 && sysWarns.every(msg => !msg.includes('/proc')),
    `提醒 ${String(sysWarns.length)} 次${sysWarns.length > 0 ? `：${sysWarns[0]}` : ''}`)

  // 9.10 假 win32：负载必须是 null（那台系统上这个接口恒给 0），其它照常。
  const win32Os = makeFakeOs({
    platformName: 'win32', cores: 8, busyPerCore: 40, idlePerCore: 60,
    totalBytes: 16 * 1024 * 1024 * 1024, freeBytes: 6 * 1024 * 1024 * 1024,
    up: 12345.6, username: 'winner', machineArch: 'x64', hostName: 'DESKTOP-FAKE',
    load: [0, 0, 0]
  })
  const winH = makeHarness({ sysInfo: win32Os, platform: 'win32' })
  const winBody = JSON.parse((await winH.call(SNAPSHOT_PATH, { method: 'GET' })).body)
  const winSys = winBody.system ?? {}
  const expectWinPct = Math.round((40 / (40 + 60)) * 100 * 10) / 10
  check('9.10 假 win32：load1/5/15 全 null（不是 0）',
    winSys.load1 === null && winSys.load5 === null && winSys.load15 === null,
    `load=${String(winSys.load1)}/${String(winSys.load5)}/${String(winSys.load15)}`)
  check('9.10b 假 win32：内存来自假的 totalmem/freemem，算式正确',
    winSys.memTotalMiB === 16384 && winSys.memAvailMiB === 6144 && winSys.memUsedMiB === 10240,
    `total=${String(winSys.memTotalMiB)} avail=${String(winSys.memAvailMiB)} used=${String(winSys.memUsedMiB)}`)
  check('9.10c 假 win32：cpuPct 等于手算的两轮差值（40/100 → 40.0%）、cpuCores=8',
    winSys.cpuPct === expectWinPct && winSys.cpuCores === 8,
    `cpuPct=${String(winSys.cpuPct)}%（手算 ${String(expectWinPct)}%）cpuCores=${String(winSys.cpuCores)}`)
  check('9.10d 假 win32：uptimeS/bootAtMs/user/arch/hostname 正常，platform=win32，无 swap 键',
    winSys.uptimeS === 12346 && Math.abs(winSys.bootAtMs - (Date.now() - 12346 * 1000)) <= 2000
      && winSys.user === 'winner' && winSys.arch === 'x64' && winSys.hostname === 'DESKTOP-FAKE'
      && winSys.platform === 'win32' && !('swapTotalMiB' in winSys) && !('swapUsedMiB' in winSys),
    JSON.stringify(winSys))

  // 9.11 假 darwin：负载有值、内存走 os.*、架构 arm64。
  const darwinOs = makeFakeOs({
    platformName: 'darwin', cores: 10, busyPerCore: 25, idlePerCore: 75,
    totalBytes: 32 * 1024 * 1024 * 1024, freeBytes: 8 * 1024 * 1024 * 1024,
    up: 600, username: 'macuser', machineArch: 'arm64', hostName: 'Mac-Pro',
    load: [3.5, 2.5, 1.5]
  })
  const macH = makeHarness({ sysInfo: darwinOs, platform: 'darwin' })
  const macBody = JSON.parse((await macH.call(SNAPSHOT_PATH, { method: 'GET' })).body)
  const macSys = macBody.system ?? {}
  const expectMacPct = Math.round((25 / (25 + 75)) * 100 * 10) / 10
  check('9.11 假 darwin：load 有值、内存来自 os.*、cpuPct 手算 25.0%、platform/arch 正确',
    macSys.load1 === 3.5 && macSys.load5 === 2.5 && macSys.load15 === 1.5
      && macSys.memTotalMiB === 32768 && macSys.memAvailMiB === 8192 && macSys.memUsedMiB === 24576
      && macSys.cpuPct === expectMacPct && macSys.cpuCores === 10
      && macSys.platform === 'darwin' && macSys.arch === 'arm64' && macSys.hostname === 'Mac-Pro'
      && !('swapTotalMiB' in macSys) && !('swapUsedMiB' in macSys),
    JSON.stringify(macSys))

  // 9.12 userInfo() 抛错（有些容器里就这样）：user null，其余照常。
  const noUserOs = makeFakeOs({
    platformName: 'linux', cores: 4, busyPerCore: 10, idlePerCore: 90,
    totalBytes: 4 * 1024 * 1024 * 1024, freeBytes: 2 * 1024 * 1024 * 1024,
    up: 42, username: 'never', machineArch: 'x64', hostName: 'container', load: [0.5, 0.4, 0.3],
    broken: ['userInfo']
  })
  const noUserH = makeHarness({ sysInfo: noUserOs, platform: 'linux' })
  const noUserSys = JSON.parse((await noUserH.call(SNAPSHOT_PATH, { method: 'GET' })).body).system ?? {}
  check('9.12 userInfo() 抛错 → user 为 null，其余字段照常且有值',
    noUserSys.user === null && noUserSys.cpuCores === 4 && noUserSys.memTotalMiB === 4096
      && noUserSys.uptimeS === 42 && noUserSys.hostname === 'container' && noUserSys.load1 === 0.5,
    JSON.stringify(noUserSys))

  // 9.13 全局静态检查：文件系统只许碰登录记录与终端设备，其它一律不动。
  // 这一项改过口径（原来要求「任何文件系统导入都必须为 0 处」）：新增 system.users
  // 之后，宿主半必须读 utmp 与 stat 终端设备，所以改成「只准 import 一次 node:fs、
  // 只准用 readFileSync / statSync 这两个读接口」，同时新加了三条更狠的反向断言：
  // 不写盘、不起新子进程、源码里出现的绝对路径字面量只能是这几条。
  // /proc 与 readProc 仍然必须 0 处（登录名单走的是 utmp，不是内核伪文件系统）。
  const libText = await readFile(new URL('./lib/index.js', import.meta.url), 'utf8')
  /** 每项是 [期望处数, 实际处数]。 */
  const staticScan = {
    "'/proc 之类的路径字面量（只允许远程固定只读脚本）": [0, countMatches(libText, /['"`]\/proc/g)],
    'readProc 注入点': [0, countMatches(libText, /readProc/g)],
    '/proc 字样（远程脚本已独立）': [0, countMatches(libText, /\/proc/g)],
    'node:fs 导入（只此一处，给登录名单用）': [1, countMatches(libText, /node:fs/g)],
    'readFileSync( 调用': [2, countMatches(libText, /readFileSync\(/g)],
    'statSync( 调用（登录名单与 SSH 配置）': [2, countMatches(libText, /statSync\(/g)],
    'openSync / 任何写盘接口': [0, countMatches(libText, /openSync|writeFileSync|appendFileSync|writeFile\(|unlinkSync|rmSync|mkdirSync|createWriteStream|createReadStream/g)],
    'spawn / execSync / execa / fork（登录名单不起子进程）': [0, countMatches(libText, /\bspawn\b|execSync|execa|\bfork\s*\(/g)],
    'child_process 导入': [1, countMatches(libText, /node:child_process/g)],
    'execFile( 调用': [1, countMatches(libText, /execFile\(/g)]
  }
  const dirty = Object.entries(staticScan).filter(([, [expected, actual]]) => expected !== actual)
  check('9.13 静态扫描：没有 /proc、没有 readProc；node:fs 只 import 一次、只用 readFileSync + statSync 读；不写盘、不多起进程',
    dirty.length === 0,
    dirty.length === 0
      ? Object.entries(staticScan).map(([k, [e, a]]) => `${k}=${String(a)}`).join('，')
      : dirty.map(([k, [e, a]]) => `${k} 期望 ${String(e)} 实际 ${String(a)}`).join('，'))
  // 源码里出现的所有绝对路径字面量，只能是「两条路由 + 两个 utmp 候选路径 + /dev/ 前缀
  // + basename 切字符串用的斜杠」。加新路径必须显式加白名单，逼着人过一遍脑子。
  const pathLiterals = [...new Set((libText.match(/['"`]\/[A-Za-z0-9_./-]*['"`]/g) ?? []).map(text => text.slice(1, -1)))]
  const allowedPaths = new Set(['/dsh-gpu-top/snapshot', '/dsh-gpu-top/kill', '/dsh-gpu-top/hosts', '/dsh-gpu-top/remote-snapshot', '/run/utmp', '/var/run/utmp', '/dev/', '/'])
  const strayPaths = pathLiterals.filter(path => !allowedPaths.has(path))
  check('9.13c 反向：lib/index.js 里除「两条路由 + 两个 utmp 候选路径 + /dev/ 前缀」之外没有别的绝对路径字面量（运行期被注入的路径只影响登录名单那三格，见 12.12/12.13）',
    strayPaths.length === 0 && pathLiterals.length >= 6,
    `实际字面量：${pathLiterals.join(' ')}${strayPaths.length > 0 ? ` 越界：${strayPaths.join(' ')}` : ''}`)
  check('9.13b 唯一被允许的子进程只有 nvidia-smi 那条 execFile（系统区不起进程）',
    (libText.match(/node:child_process/g) ?? []).length === 1
      && (libText.match(/execFile\(/g) ?? []).length === 1,
    `node:child_process ${(libText.match(/node:child_process/g) ?? []).length} 处，execFile( ${(libText.match(/execFile\(/g) ?? []).length} 处）`)

  // ---- 10. GPU 失败时也要带上 system（客户端先画系统区再画错误提示）--------
  // (a) 只有 nvidia-smi 坏：system 必须是真数据。
  const gpuFail = makeHarness({ nvidiaSmiPath: '/nonexistent/nvidia-smi-xyz' })
  const gpuFailBody = JSON.parse((await gpuFail.call(SNAPSHOT_PATH, { method: 'GET' })).body)
  const keyOrder = Object.keys(gpuFailBody).slice(0, 8).join(',')
  check('10.1 GPU 失败（nvidia-smi 不存在）→ ok:false 且 gpus 是空数组、字段顺序不变',
    gpuFailBody.ok === false && Array.isArray(gpuFailBody.gpus) && gpuFailBody.gpus.length === 0
      && keyOrder === 'ok,backend,driver,cuda,ts,gpus,system,config',
    `keys=${keyOrder} reason=${String(gpuFailBody.reason)}`)
  const failSys = gpuFailBody.system ?? {}
  check('10.2 GPU 失败时 system 仍是真数据：memTotalMiB>0、cpuPct 在 0..100、user/hostname 非空',
    typeof failSys.memTotalMiB === 'number' && failSys.memTotalMiB > 0
      && typeof failSys.cpuPct === 'number' && Number.isFinite(failSys.cpuPct) && failSys.cpuPct >= 0 && failSys.cpuPct <= 100
      && typeof failSys.user === 'string' && failSys.user !== ''
      && typeof failSys.hostname === 'string' && failSys.hostname !== '',
    JSON.stringify(failSys))
  // (b) GPU 和平台信息一起坏：系统区降级成 null，但绝不刷屏。
  const bothFail = makeHarness({
    nvidiaSmiPath: '/nonexistent/nvidia-smi-xyz',
    sysInfo: makeFakeOs({
      platformName: 'linux', cores: 8, busyPerCore: 40, idlePerCore: 60,
      totalBytes: 16 * 1024 * 1024 * 1024, freeBytes: 6 * 1024 * 1024 * 1024,
      up: 100, username: 'nobody', machineArch: 'x64', hostName: 'box', load: [1, 1, 1],
      broken: ['cpus', 'loadavg', 'totalmem', 'freemem', 'uptime', 'userInfo', 'arch', 'hostname']
    }),
    platform: 'linux'
  })
  const bothBody = JSON.parse((await bothFail.call(SNAPSHOT_PATH, { method: 'GET' })).body)
  check('10.3 GPU + 平台信息双失败 → ok:false、系统字段全 null、platform 仍是注入值',
    bothBody.ok === false
      && nullOnBroken.every(field => bothBody.system?.[field] === null)
      && bothBody.system?.platform === 'linux',
    `system=${JSON.stringify(bothBody.system ?? {})}`)
  await new Promise(resolve => setTimeout(resolve, 800))
  const cooldownStart = Date.now()
  const bothBody2 = JSON.parse((await bothFail.call(SNAPSHOT_PATH, { method: 'GET' }, 2000)).body)
  const cooldownMs = Date.now() - cooldownStart
  check('10.4 失败冷却期再问一次：照样 ok:false、不 fork 但仍带 system 骨架、响应有界',
    bothBody2.ok === false && Array.isArray(bothBody2.gpus) && bothBody2.gpus.length === 0
      && bothBody2.system !== undefined && cooldownMs < 600,
    `耗时 ${String(cooldownMs)}ms`)
  const bothWarns = bothFail.logs.warn
  check('10.5 双失败连采两次也不刷日志（GPU 一条 + 系统指标一条，各只一次）',
    bothWarns.filter(msg => msg.includes('系统指标')).length === 1
      && !bothWarns.some(msg => msg.includes('/proc'))
      && bothWarns.length <= 2,
    `warn 共 ${String(bothWarns.length)} 条：${bothWarns.map(m => m.slice(0, 46)).join(' | ')}`)
  console.log(`[INFO] 失败路径实测：冷却期内再采（不 fork，只采系统区）= ${String(cooldownMs)}ms`)

  // ---- 11. 三级闸门：0.3.x 平台登录校验 / 0.2.x 自建 fence / 两者都没有 ----
  // 为什么要有这一段：0.3.0-rc.4 的 connection 服务里已经没有 requestRejection
  // （实测 0.3.0-rc.4 的 dsh-client-connection/lib/index.js 全文件 0 处命中；
  // 0.2.2-rc.5 的同一个文件在 :737 还有），登录校验改由 webServer 的 auth 规则做
  // （0.3.0-rc.4 dsh-host-webserver：authPolicy 缺省 required 在 :653-655，
  // required 且无 peer 直接拒成 503 在 :666-669，放行才 handler(req,res,peer) 在 :509）。
  // 正向（新口径生效）和反向（老口径没被丢掉）两头都要钉住。

  const fakePeer03 = { id: 'fake-peer-03', kind: 'browser' }
  /** 0.3.0-rc.4 实况形状的假 connection：只有 admit / authentication，没有 requestRejection。 */
  const conn03 = {
    admit: () => ({ peer: fakePeer03 }),
    authentication: {
      register: () => () => {},
      authenticate: () => ({ kind: 'allow', peer: fakePeer03 })
    }
  }
  check('11.0 假 0.3.x connection 确实没有 requestRejection（先钉住夹具本身）',
    typeof conn03.requestRejection !== 'function'
      && typeof conn03.admit === 'function'
      && typeof conn03.authentication?.authenticate === 'function',
    `admit=${String(typeof conn03.admit)} authentication.authenticate=${String(typeof conn03.authentication?.authenticate)} requestRejection=${String(typeof conn03.requestRejection)}`)

  // 11.1 假 0.3.x：没有 requestRejection，登录校验交给平台（auth: "required"）。
  const h03 = makeHarness(undefined, { connection: conn03, peer: fakePeer03 })
  const snap03 = h03.routes.get(SNAPSHOT_PATH)
  const kill03 = h03.routes.get(KILL_PATH)
  check('11.1 假 0.3.x：两条路由的注册参数里 auth === "required"（第 1 级：显式交给平台）',
    snap03?.auth === 'required' && kill03?.auth === 'required',
    `snapshot.auth=${String(snap03?.auth)} kill.auth=${String(kill03?.auth)}`)
  const res03a = await h03.call(SNAPSHOT_PATH, { method: 'GET' })
  const res03b = await h03.call(SNAPSHOT_PATH, { method: 'GET' })
  check('11.1b 假 0.3.x：没有 requestRejection 也能正常拿到快照（没有误杀正常请求）',
    res03a.statusCode === 200 && JSON.parse(res03a.body).ok === true
      && res03b.statusCode === 200 && JSON.parse(res03b.body).ok === true,
    `两次 status=${String(res03a.statusCode)}/${String(res03b.statusCode)}`)
  const bareWarn03 = h03.logs.warn.filter(msg => msg.includes('没有来源/登录校验') || msg.includes('connection 服务缺失'))
  check('11.1c 假 0.3.x：不再出现旧的那条「没有来源/登录校验」警告',
    bareWarn03.length === 0, bareWarn03.join(' | '))
  const neutral03 = h03.logs.info.filter(msg => msg.includes('已交给平台登录校验'))
  check('11.1d 假 0.3.x：换成中性文案（已交给平台登录校验）而且连问两次只说一次',
    neutral03.length === 1, `中性提醒 ${String(neutral03.length)} 次${neutral03.length > 0 ? `：${neutral03[0]}` : ''}`)

  // 这一段要真杀进程所以再上一层拦截器（第 8 节结束时已还原成真 process.kill）。
  const killCalls11 = []
  const realKill11 = process.kill
  process.kill = (pid, signal) => {
    killCalls11.push({ pid: Number(pid), signal })
    if (guardedPids.has(Number(pid))) {
      throw Object.assign(new Error('selfcheck 拦下了对受保护 pid 的 kill'), { code: 'ESRCH' })
    }
    return realKill11(pid, signal)
  }

  // 11.2 假 0.2.x（关键反向断言）：带 requestRejection 的 connection，同时故意把
  // peer 也传进来 —— 新写法绝不能因为「平台给了登录身份」就跳过老 fence。
  const h02 = makeHarness(undefined, { peer: fakePeer03 })
  const res02 = await h02.call(SNAPSHOT_PATH, { method: 'GET' })
  check('11.2 假 0.2.x：requestRejection 仍然每个请求都被调用（老口径没被新写法丢掉）',
    h02.fenceCalls.length === h02.calls && h02.calls > 0,
    `请求 ${String(h02.calls)} 次，requestRejection 被问 ${String(h02.fenceCalls.length)} 次`)
  check('11.2b 假 0.2.x：fence 放行时请求正常（peer 在场也不改变老行为）',
    res02.statusCode === 200 && JSON.parse(res02.body).ok === true,
    `status=${String(res02.statusCode)}`)
  const h02deny = makeHarness(undefined, { rejection: 403, peer: fakePeer03 })
  const res02deny = await h02deny.call(SNAPSHOT_PATH, { method: 'GET' })
  check('11.2c 假 0.2.x：peer 在场 + fence 说 403 → 仍然 403（peer 顶不掉 fence）',
    res02deny.statusCode === 403 && JSON.parse(res02deny.body).ok !== true,
    `status=${String(res02deny.statusCode)} reason=${String(JSON.parse(res02deny.body).reason)}`)
  if (liveProc === undefined) {
    warn('11.2d 跳过：此刻没有占显存的进程可当靶子', '稍后再跑一次即可覆盖')
  } else {
    guardedPids.add(liveProc.pid)
    const h02kill = makeHarness(undefined, { rejection: 401, peer: fakePeer03 })
    const res02kill = await h02kill.call(KILL_PATH, { method: 'POST', body: JSON.stringify({ pid: liveProc.pid, signal: 'kill' }) })
    check(`11.2d 假 0.2.x：fence 拒绝(401) + 真在 GPU 列表里的 pid=${String(liveProc.pid)} → 401 且一次都没走到 process.kill`,
      res02kill.statusCode === 401 && JSON.parse(res02kill.body).ok !== true && killCalls11.length === 0,
      `status=${String(res02kill.statusCode)}，尝试 kill 次数 ${String(killCalls11.length)}`)
  }

  // 11.3 两者都没有：connection 服务在场但没有 requestRejection，派发也不给 peer
  // （= 老 webServer 配一个不认识的 connection 这种怪 profile）。必须不裸奔。
  const hNone = makeHarness(undefined, { connection: { admit: () => ({}) } })
  let noneErr = null
  let resNone = null
  try {
    resNone = await hNone.call(SNAPSHOT_PATH, { method: 'GET' }, 6000)
  } catch (error) {
    noneErr = error
  }
  check('11.3 两者都没有：不裸奔（请求拿到 4xx），而且不抛异常',
    noneErr === null && resNone !== null && resNone.statusCode >= 400 && resNone.statusCode < 500
      && JSON.parse(resNone.body).ok !== true,
    noneErr === null ? `status=${String(resNone?.statusCode)} reason=${String(JSON.parse(resNone?.body ?? '{}').reason)}` : String(noneErr?.message ?? noneErr))
  const resNoneKill = await hNone.call(KILL_PATH, { method: 'POST', body: JSON.stringify({ pid: 999999999, signal: 'kill' }) })
  check('11.3b 两者都没有：kill 路由同样 4xx，且一次都没走到 process.kill',
    resNoneKill.statusCode >= 400 && resNoneKill.statusCode < 500 && JSON.parse(resNoneKill.body).ok !== true && killCalls11.length === 0,
    `status=${String(resNoneKill.statusCode)}，尝试 kill 次数 ${String(killCalls11.length)}`)
  await hNone.call(SNAPSHOT_PATH, { method: 'GET' })
  const noneWarns = hNone.logs.warn.filter(msg => msg.includes('一律拒绝'))
  check('11.3c 两者都没有：连问三次也只提醒一次（不刷日志）',
    noneWarns.length === 1, `提醒 ${String(noneWarns.length)} 次${noneWarns.length > 0 ? `：${noneWarns[0]}` : ''}`)

  process.kill = realKill11
  check('11.3d 第 11 节全程没有对任何真实进程发过信号',
    killCalls11.length === 0,
    killCalls11.length === 0 ? '尝试 kill 次数 0' : killCalls11.map(c => `${String(c.pid)}/${String(c.signal)}`).join(','))

  // 11.4 实测「0.2.2-rc.5 的 register 收到未知 auth 字段会不会报错」。
  // 本机装了 0.2.2-rc.5 的旧版可对照（可用 DSH_OLD_WEBSERVER 指到别处）；
  // 没装就只提醒不失败，免得自检脚本在别人机器上变红。
  const oldWebserverEntry = process.env.DSH_OLD_WEBSERVER
    ?? '/home/zhangjun/.nvm/versions/node/v24.22.1/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-host-webserver/lib/index.js'
  let probe = null
  let probeErr = null
  try {
    const oldMod = await import(oldWebserverEntry)
    const OldWebServer = oldMod.WebServer
    const fakeSelf = { exact: new Map(), prefixes: new Map() }
    const probeRoute = { kind: 'exact', path: '/dsh-gpu-top/snapshot', handler: () => {}, auth: 'required' }
    const probeDispose = OldWebServer.prototype.register.call(fakeSelf, probeRoute)
    const stored = fakeSelf.exact.get('/dsh-gpu-top/snapshot')
    probeDispose()
    probe = {
      threw: false,
      storedAuth: stored?.auth,
      handlerKept: typeof stored?.handler === 'function',
      disposerOk: typeof probeDispose === 'function',
      clearedAfterDispose: fakeSelf.exact.size === 0
    }
  } catch (error) {
    probeErr = error
  }
  if (probeErr !== null && (probeErr.code === 'ERR_MODULE_NOT_FOUND' || probeErr.code === 'ENOENT')) {
    warn('11.4 跳过：本机没有可对照的旧版 dsh-host-webserver 包', String(probeErr?.message ?? probeErr))
  } else {
    check('11.4 实测旧版 register（0.2.2-rc.5）：未知 auth 字段不报错、原样存下、析构照常（所以两版共用一份注册参数）',
      probeErr === null && probe !== null && probe.threw === false && probe.storedAuth === 'required'
        && probe.handlerKept === true && probe.disposerOk === true && probe.clearedAfterDispose === true,
      probeErr === null ? JSON.stringify(probe) : `抛错：${String(probeErr?.message ?? probeErr)}`)
  }

  // ---- 12. 登录名单 system.users / usersAtMs / usersTruncated --------------
  // 夹具一律写在临时目录（mkdtemp），跑完删掉。每一套夹具都在自己的目录里，
  // 这样 lib 里那份 5 秒名单缓存的键不会串到别的用例上。
  const nowMs = Date.now()
  const baseSec = Math.floor(nowMs / 1000)
  const secAgo = ago => baseSec - ago
  const usersOf = system => system?.users
  const byUser = list => [...(list ?? [])].map(item => item.user)
  const sortedUsers = list => byUser(list).sort().join(' ')
  const findUser = (list, name) => (list ?? []).find(item => item.user === name) ?? null
  /** 夹具里刻意用不存在的终端名（/dev/pts/9xx、/dev/tty901 都没有），
   *  这样 idleS 恒为 null，排序就只剩 loginAtMs 一个变量，结果可以手算。 */

  // 夹具 A：16 条混合记录 —— 9 条 USER_PROCESS（其中 1 条空用户名要丢）、7 条其它 ut_type。
  const fixtureA = utmpFile([
    utmpRecord({ type: 2, user: 'rebootuser', line: '~', host: 'kernel' }),
    utmpRecord({ type: 1, user: 'runleveluser', line: '~' }),
    utmpRecord({ type: 8, user: 'deaduser', line: 'pts/977', addr: '203.0.113.9', pid: 901 }),
    utmpRecord({ user: 'alice', line: 'pts/901', host: '10.85.35.13', sec: secAgo(300), pid: 902 }),
    utmpRecord({ user: 'bob', line: 'pts/902', addr: '192.0.2.7', sec: secAgo(3600), pid: 903 }),
    utmpRecord({ user: 'carol', line: '', sec: secAgo(7200), pid: 904 }),
    utmpRecord({ user: 'dave', line: 'pts/903', sec: 0, pid: 905 }),
    utmpRecord({ user: '', line: 'pts/904', host: 'no-user-should-show', sec: secAgo(10), pid: 906 }),
    utmpRecord({ user: 'erin', line: 'pts/905', host: 'tmux(4242).%3', sec: secAgo(30), pid: 907 }),
    utmpRecord({ user: 'caf\u00e9', line: 'tty901', host: ':pts/1:S.0', sec: secAgo(90), pid: 908 }),
    utmpRecord({ type: 8, user: 'ghostuser', line: 'pts/906', pid: 909 }),
    utmpRecord({ user: 'frank', line: 'pts/907', addr: '127.0.0.1', sec: secAgo(45), pid: 910 }),
    utmpRecord({ type: 7, user: 'grace', line: 'pts/908', sec: secAgo(120), pid: 911 }),
    utmpRecord({ type: 8, user: 'henryuser', line: 'pts/909', pid: 912 }),
    utmpRecord({ type: 2, user: 'shutdownuser', line: '~', pid: 913 }),
    utmpRecord({ type: 8, user: 'ivanuser', line: 'pts/910', pid: 914 })
  ])
  const fixtureAPath = writeUtmpFixture('fixture-a.utmp', fixtureA)
  const caseA = await snapshotWithUtmp({ platform: 'linux', utmpPaths: [fixtureAPath] })
  const usersA = usersOf(caseA.system)

  check('12.0 夹具自测：utmpRecord 写出来的字节符合文档偏移（384 一条，type/line/user/host/tv_sec/addr 各归各位）',
    fixtureA.length === 16 * UTMP_SIZE
      && fixtureA.readInt16LE(2 * UTMP_SIZE) === 8
      && fixtureA.readInt32LE(3 * UTMP_SIZE + 4) === 902
      && fixtureA.toString('latin1', 3 * UTMP_SIZE + 8, 3 * UTMP_SIZE + 15) === 'pts/901'
      && fixtureA.toString('latin1', 3 * UTMP_SIZE + 44, 3 * UTMP_SIZE + 49) === 'alice'
      && fixtureA.toString('latin1', 3 * UTMP_SIZE + 76, 3 * UTMP_SIZE + 87) === '10.85.35.13'
      && fixtureA.readInt32LE(3 * UTMP_SIZE + 340) === secAgo(300)
      // alice 只有 ut_host，没有 addr_v6 → 地址区必须全 0（这才叫「没有来源地址」）
      && [0, 1, 2, 3].every(i => fixtureA[3 * UTMP_SIZE + 348 + i] === 0)
      // bob 只有 addr_v6：192.0.2.7 按内存顺序落在 @348（ut_host 全 0）
      && [fixtureA[4 * UTMP_SIZE + 348], fixtureA[4 * UTMP_SIZE + 349], fixtureA[4 * UTMP_SIZE + 350], fixtureA[4 * UTMP_SIZE + 351]].join('.') === '192.0.2.7'
      && [0, 1, 2, 3].every(i => fixtureA[4 * UTMP_SIZE + 76 + i] === 0),
    `夹具 ${String(fixtureA.length)} 字节 / ${String(fixtureA.length / UTMP_SIZE)} 条`)

  check('12.1 16 条混合夹具 → 只留 USER_PROCESS 且非空用户名：8 条，用户集合与手算一致',
    Array.isArray(usersA) && usersA.length === 8
      && sortedUsers(usersA) === 'alice bob caf\u00e9 carol dave erin frank grace',
    `实际 ${String(usersA?.length)} 条：${sortedUsers(usersA)}`)
  check('12.2 排序：idleS 全 null 时按 loginAtMs 降序，登录时间 null 的排最后',
    byUser(usersA).join(' ') === 'erin frank caf\u00e9 grace alice bob carol dave',
    `实际顺序：${byUser(usersA).join(' → ')}`)
  check('12.3 from 三种取法都对：ut_host 优先 / 只有 addr_v6 时拼点分 IPv4（含 127.0.0.1）/ 都没有给 null',
    findUser(usersA, 'alice')?.from === '10.85.35.13'
      && findUser(usersA, 'bob')?.from === '192.0.2.7'
      && findUser(usersA, 'frank')?.from === '127.0.0.1'
      && findUser(usersA, 'carol')?.from === null
      && findUser(usersA, 'erin')?.from === 'tmux(4242).%3'
      && findUser(usersA, 'caf\u00e9')?.from === ':pts/1:S.0',
    `alice=${String(findUser(usersA, 'alice')?.from)} bob=${String(findUser(usersA, 'bob')?.from)} frank=${String(findUser(usersA, 'frank')?.from)} carol=${String(findUser(usersA, 'carol')?.from)} erin=${String(findUser(usersA, 'erin')?.from)} caf\u00e9=${String(findUser(usersA, 'caf\u00e9')?.from)}`)
  check('12.4 tty：正常终端名去掉尾部 NUL 原样给；空 line 给 null（不是空串）',
    findUser(usersA, 'alice')?.tty === 'pts/901'
      && findUser(usersA, 'caf\u00e9')?.tty === 'tty901'
      && findUser(usersA, 'carol')?.tty === null,
    `alice=${String(findUser(usersA, 'alice')?.tty)} caf\u00e9=${String(findUser(usersA, 'caf\u00e9')?.tty)} carol=${JSON.stringify(findUser(usersA, 'carol')?.tty)}`)
  check('12.5 反向：ut_type 不是 7 的记录（BOOT/RUNLVL/DEAD）全被过滤；ut_user 为空的记录被丢弃',
    usersA.length === 8
      && usersA.every(item => !['deaduser', 'ghostuser', 'henryuser', 'ivanuser', 'rebootuser', 'runleveluser', 'shutdownuser'].includes(item.user))
      && usersA.every(item => item.user !== '')
      && usersA.every(item => item.tty !== 'pts/977'),
    `过滤后 8 条：${sortedUsers(usersA)}`)
  check('12.6 tv_sec = 0 的记录 → loginAtMs === null（不是 1970，也不是 0）；其余字段照常',
    findUser(usersA, 'dave')?.loginAtMs === null
      && findUser(usersA, 'dave')?.tty === 'pts/903'
      && usersA.every(item => item.loginAtMs === null || item.loginAtMs > 1_600_000_000_000),
    `dave.loginAtMs=${JSON.stringify(findUser(usersA, 'dave')?.loginAtMs)}`)
  check('12.7 非 ASCII 用户名按 latin1 读取不被破坏（caf\\u00e9 原样回来）',
    usersA.some(item => item.user === 'caf\u00e9') && usersA.every(item => !item.user.includes('\ufffd')),
    sortedUsers(usersA))
  check('12.8 users 是数组时 usersAtMs 必须是本次采集时刻（数字）、usersTruncated 是布尔',
    Array.isArray(usersA) && typeof caseA.system.usersAtMs === 'number' && Number.isFinite(caseA.system.usersAtMs)
      && Math.abs(caseA.system.usersAtMs - nowMs) < 20_000 && typeof caseA.system.usersTruncated === 'boolean'
      && caseA.system.usersTruncated === false,
    `usersAtMs=${String(caseA.system.usersAtMs)} truncated=${String(caseA.system.usersTruncated)}`)

  // 12.9 尾部多 100 字节残缺：只丢残缺，其余照常，并且日志里有一条提醒。
  const tailBuf = Buffer.concat([fixtureA, Buffer.alloc(100, 0xa5)])
  const tailPath = writeUtmpFixture('fixture-tail.utmp', tailBuf)
  const caseTail = await snapshotWithUtmp({ platform: 'linux', utmpPaths: [tailPath] })
  check('12.9 文件尾部多 100 字节残缺 → 只丢残缺，8 条照常、顺序不变、usersAtMs 仍有值',
    byUser(usersOf(caseTail.system)).join(' ') === byUser(usersA).join(' ')
      && typeof caseTail.system.usersAtMs === 'number' && caseTail.system.usersTruncated === false,
    `${String(usersOf(caseTail.system)?.length)} 条：${sortedUsers(usersOf(caseTail.system))}`)
  const tailWarns = caseTail.harness.logs.warn.filter(msg => msg.includes('凑不满一条记录'))
  check('12.9b 残缺只提醒一次，且文案说明按 384 字节解析',
    tailWarns.length === 1 && tailWarns[0].includes('384'),
    `${String(tailWarns.length)} 条${tailWarns.length > 0 ? `：${tailWarns[0]}` : ''}`)

  // 12.10 8 字节 time_t 布局夹具（tv_sec@344 BigUInt64 / ut_addr_v6@360）。
  const wideBuf = utmpFile([
    utmpRecord({ layout: 'time64', user: 'wideone', line: 'pts/911', sec: secAgo(123), usec: 456789, addr: '198.51.100.4', pid: 921 }),
    utmpRecord({ layout: 'time64', user: 'widetwo', line: 'pts/912', sec: secAgo(456), addr: '198.51.100.5', pid: 922 })
  ])
  const widePath = writeUtmpFixture('fixture-time64.utmp', wideBuf)
  const caseWide = await snapshotWithUtmp({ platform: 'linux', utmpPaths: [widePath] })
  const usersWide = usersOf(caseWide.system)
  check('12.10 8 字节 time_t 布局夹具：探测分支取到正确时间（毫秒精确）+ 地址也按 @360 偏移取',
    usersWide.length === 2
      && findUser(usersWide, 'wideone')?.loginAtMs === secAgo(123) * 1000
      && findUser(usersWide, 'widetwo')?.loginAtMs === secAgo(456) * 1000
      && findUser(usersWide, 'wideone')?.from === '198.51.100.4'
      && findUser(usersWide, 'widetwo')?.from === '198.51.100.5',
    `wideone=${String(findUser(usersWide, 'wideone')?.loginAtMs)}（期望 ${String(secAgo(123) * 1000)}）from=${String(findUser(usersWide, 'wideone')?.from)}`)
  check('12.10b 8 字节夹具没有被 @340 的填充 0 骗去走 4 字节布局（登录时间不是 null）',
    usersWide.every(item => typeof item.loginAtMs === 'number'),
    JSON.stringify(byUser(usersWide)) + ' ' + JSON.stringify((usersWide ?? []).map(item => item.loginAtMs)))

  // 12.11 两种布局都不合理（时间/地址区整段 0xff）→ 时间全 null、不抛、有一条提醒。
  const ffBuf = utmpFile([
    utmpRecord({ fillTailFf: true, user: 'ffone', line: 'pts/913', host: 'ff-host.example', pid: 931 }),
    utmpRecord({ fillTailFf: true, user: 'fftwo', line: 'pts/914', pid: 932 })
  ])
  const ffPath = writeUtmpFixture('fixture-ff.utmp', ffBuf)
  let caseFfErr = null
  let caseFf = null
  try {
    caseFf = await snapshotWithUtmp({ platform: 'linux', utmpPaths: [ffPath] })
  } catch (error) {
    caseFfErr = error
  }
  const usersFf = caseFf === null ? null : usersOf(caseFf.system)
  check('12.11 反向：两种时间布局都不合理（整段 0xff）→ 不抛异常、ok 仍 true、名单照常返回、登录时间全 null',
    caseFfErr === null && caseFf?.body.ok === true && Array.isArray(usersFf) && usersFf.length === 2
      && usersFf.every(item => item.loginAtMs === null)
      && usersFf.every(item => typeof item.user === 'string' && item.user !== '')
      && usersFf.every(item => item.tty !== null),
    caseFfErr === null ? `2 条，loginAtMs=${JSON.stringify((usersFf ?? []).map(item => item.loginAtMs))}` : `抛错：${String(caseFfErr?.message ?? caseFfErr)}`)
  check('12.11b 认不出布局时不猜：地址也不给（ut_host 有值仍照常），并有一条「布局认不出来」提醒',
    findUser(usersFf, 'ffone')?.from === 'ff-host.example'
      && findUser(usersFf, 'fftwo')?.from === null
      && caseFf.harness.logs.warn.some(msg => msg.includes('布局认不出来')),
    `ffone.from=${String(findUser(usersFf, 'ffone')?.from)} fftwo.from=${String(findUser(usersFf, 'fftwo')?.from)} warn=${JSON.stringify(caseFf.harness.logs.warn)}`)

  // 12.12 截断：33 条只返回 32 条并置标记；31 条不置标记（反向：别把没截断的报成截断）。
  const many = limit => utmpFile(Array.from({ length: limit }, (_, index) => utmpRecord({
    user: `u${String(index + 1).padStart(2, '0')}`,
    line: `pts/${String(1000 + index)}`,
    sec: 0,
    pid: 1000 + index
  })))
  const many33Path = writeUtmpFixture('fixture-33.utmp', many(33))
  const case33 = await snapshotWithUtmp({ platform: 'linux', utmpPaths: [many33Path] })
  check('12.12 33 条夹具 → 只返回 32 条、usersTruncated === true、按排序砍掉的是最后一条（u33）',
    usersOf(case33.system).length === 32 && case33.system.usersTruncated === true
      && findUser(usersOf(case33.system), 'u01') !== null
      && findUser(usersOf(case33.system), 'u33') === null,
    `返回 ${String(usersOf(case33.system).length)} 条 truncated=${String(case33.system.usersTruncated)} 用户：${sortedUsers(usersOf(case33.system)).slice(0, 80)}…`)
  const many31Path = writeUtmpFixture('fixture-31.utmp', many(31))
  const case31 = await snapshotWithUtmp({ platform: 'linux', utmpPaths: [many31Path] })
  check('12.12b 反向：31 条夹具 → 31 条全返回、usersTruncated === false（不是默认 true）',
    usersOf(case31.system).length === 31 && case31.system.usersTruncated === false,
    `返回 ${String(usersOf(case31.system).length)} 条 truncated=${String(case31.system.usersTruncated)}`)

  // 12.13 反向：路径不存在 → 三格全退回「拿不到」，但系统区其它字段必须齐全。
  const missingPath = join(fixtureDir(), 'does-not-exist.utmp')
  const caseMissing = await snapshotWithUtmp({ platform: 'linux', utmpPaths: [missingPath] })
  const missingSys = caseMissing.system ?? {}
  check('12.13 反向：夹具路径不存在 → users === null 且 usersAtMs === null、usersTruncated === false（不是空数组）',
    caseMissing.body.ok === true && missingSys.users === null && missingSys.usersAtMs === null && missingSys.usersTruncated === false,
    `users=${JSON.stringify(missingSys.users ?? null)} usersAtMs=${JSON.stringify(missingSys.usersAtMs ?? null)} truncated=${String(missingSys.usersTruncated)}`)
  check('12.13b 反向：名单拿不到时 system 其它字段一个都不能少（CPU / 内存 / 开机 / user / 平台 全部照旧）',
    typeof missingSys.cpuPct === 'number' && Number.isFinite(missingSys.cpuPct)
      && Number.isInteger(missingSys.cpuCores) && missingSys.cpuCores > 0
      && typeof missingSys.memTotalMiB === 'number' && missingSys.memTotalMiB > 0
      && typeof missingSys.memUsedMiB === 'number' && missingSys.memUsedMiB > 0
      && typeof missingSys.uptimeS === 'number' && missingSys.uptimeS > 0
      && typeof missingSys.bootAtMs === 'number' && missingSys.bootAtMs > 0
      && typeof missingSys.user === 'string' && missingSys.user !== ''
      && missingSys.platform === 'linux' && typeof missingSys.hostname === 'string'
      && (caseMissing.body.gpus ?? []).length > 0,
    `cpuPct=${String(missingSys.cpuPct)} mem=${String(missingSys.memTotalMiB)}MiB up=${String(missingSys.uptimeS)}s user=${String(missingSys.user)} gpus=${String((caseMissing.body.gpus ?? []).length)}`)
  const missingWarns = caseMissing.harness.logs.warn.filter(msg => msg.includes('读不到登录记录文件'))
  check('12.13c 名单读不到只提醒一次（连采两次也不刷屏）',
    missingWarns.length === 1 && missingWarns[0].includes(missingPath),
    `${String(missingWarns.length)} 条${missingWarns.length > 0 ? `：${missingWarns[0]}` : ''}`)

  // 12.14 反向：chmod 000 的夹具（我们进程 uid 不是 0）→ 同样按「拿不到」处理。
  const lockedPath = writeUtmpFixture('fixture-locked.utmp', fixtureA)
  chmodSync(lockedPath, 0)
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  if (uid === 0) {
    warn('12.14 跳过 chmod 000 用例：本进程是 root，读什么都不受权限限制', `uid=${String(uid)}`)
    const caseLocked = await snapshotWithUtmp({ platform: 'linux', utmpPaths: [lockedPath] })
    check('12.14 反向（root 降级口径）：读不到时三格必须一起退回 null；root 读得通就照实返回名单',
      (caseLocked.system?.users === null && caseLocked.system?.usersAtMs === null)
        || (Array.isArray(caseLocked.system?.users) && caseLocked.system.users.length === 8),
      `uid=0，users=${String(caseLocked.system?.users === null ? 'null' : caseLocked.system.users.length)}`)
  } else {
    const caseLocked = await snapshotWithUtmp({ platform: 'linux', utmpPaths: [lockedPath] })
    check('12.14 反向：夹具权限 000（EACCES）→ users null、usersAtMs null（跟「没人登录」分得清），其它字段照常',
      caseLocked.body.ok === true && caseLocked.system?.users === null && caseLocked.system?.usersAtMs === null
        && caseLocked.system?.usersTruncated === false
        && typeof caseLocked.system?.memTotalMiB === 'number' && caseLocked.system.memTotalMiB > 0
        && typeof caseLocked.system?.cpuPct === 'number' && typeof caseLocked.system?.user === 'string' && caseLocked.system.user !== '',
      `uid=${String(uid)} users=${JSON.stringify(caseLocked.system?.users ?? null)} mem=${String(caseLocked.system?.memTotalMiB)}MiB`)
  }

  // 12.15 空文件（0 字节）→ 空数组，不是 null；usersAtMs 有值。
  const emptyPath = writeUtmpFixture('fixture-empty.utmp', Buffer.alloc(0))
  const caseEmpty = await snapshotWithUtmp({ platform: 'linux', utmpPaths: [emptyPath] })
  check('12.15 空文件（0 字节）→ users 是空数组（不是 null）、usersAtMs 是数字、界面显示「当前没人登录」',
    Array.isArray(caseEmpty.system?.users) && caseEmpty.system.users.length === 0
      && typeof caseEmpty.system.usersAtMs === 'number' && caseEmpty.system.usersTruncated === false,
    `users=${JSON.stringify(caseEmpty.system?.users)} usersAtMs=${String(caseEmpty.system?.usersAtMs)}`)
  // 只有 200 字节（凑不满一条）同样算「拿到了、没人登录」。
  const stubPath = writeUtmpFixture('fixture-stub.utmp', Buffer.alloc(200, 0x00))
  const caseStub = await snapshotWithUtmp({ platform: 'linux', utmpPaths: [stubPath] })
  check('12.15b 反向：文件只有 200 字节（连一条都凑不满）→ 空数组而不是 null',
    Array.isArray(caseStub.system?.users) && caseStub.system.users.length === 0 && caseStub.body.ok === true,
    `users=${JSON.stringify(caseStub.system?.users)}`)

  // 12.16 idleS：注入假 stat —— 正常 / 未来 / 设备不存在 / 比登录还早一天以上，四种都验。
  const idleFixedNow = 1_800_000_000_000
  const idleSec = Math.floor(idleFixedNow / 1000)
  const idleBuf = utmpFile([
    utmpRecord({ user: 'idle-ok', line: 'pts/951', sec: idleSec - 600, pid: 951 }),
    utmpRecord({ user: 'idle-future', line: 'pts/952', sec: idleSec - 600, pid: 952 }),
    utmpRecord({ user: 'idle-missing', line: 'pts/953', sec: idleSec - 600, pid: 953 }),
    utmpRecord({ user: 'idle-ancient', line: 'pts/954', sec: idleSec - 600, pid: 954 }),
    utmpRecord({ user: 'idle-notty', line: ':1', sec: idleSec - 600, addr: '203.0.113.77', pid: 955 })
  ])
  const statCalls = []
  const idleIo = {
    readFile: () => idleBuf,
    stat: path => {
      statCalls.push(path)
      if (path === '/dev/pts/951') return { atimeMs: idleFixedNow - 1_234_000 }
      if (path === '/dev/pts/952') return { atimeMs: idleFixedNow + 300_000 }
      if (path === '/dev/pts/954') return { atimeMs: (idleSec - 600) * 1000 - 2 * 86_400_000 }
      const error = new Error(`夹具：${path} 不存在`)
      error.code = 'ENOENT'
      throw error
    }
  }
  const caseIdle = await snapshotWithUtmp({
    platform: 'linux',
    utmpPaths: ['/fixture/logical/idle-case'],
    usersIo: idleIo,
    usersNow: () => idleFixedNow
  })
  const usersIdle = usersOf(caseIdle.system)
  check('12.16 idleS 正向：设备访问时间正常 → idleS = 采集时刻 - atime（手算 1234 秒）',
    findUser(usersIdle, 'idle-ok')?.idleS === 1234
      && findUser(usersIdle, 'idle-ok')?.loginAtMs === (idleSec - 600) * 1000
      && caseIdle.system.usersAtMs === idleFixedNow,
    `idleS=${String(findUser(usersIdle, 'idle-ok')?.idleS)} usersAtMs=${String(caseIdle.system?.usersAtMs)}`)
  check('12.16b 反向：atime 在未来 → idleS === null，但 user / tty / from / loginAtMs 都还在',
    findUser(usersIdle, 'idle-future')?.idleS === null
      && findUser(usersIdle, 'idle-future')?.tty === 'pts/952'
      && findUser(usersIdle, 'idle-future')?.loginAtMs === (idleSec - 600) * 1000
      && findUser(usersIdle, 'idle-future')?.user === 'idle-future',
    JSON.stringify(findUser(usersIdle, 'idle-future')))
  check('12.16c 反向：stat 设备失败（ENOENT）→ idleS === null，记录其它字段仍在，且不额外提醒',
    findUser(usersIdle, 'idle-missing')?.idleS === null
      && findUser(usersIdle, 'idle-missing')?.tty === 'pts/953'
      && findUser(usersIdle, 'idle-missing')?.loginAtMs === (idleSec - 600) * 1000
      && caseIdle.harness.logs.warn.filter(msg => msg.includes('登录名单')).length === 0,
    `stat 调用 ${String(statCalls.length)} 次：${statCalls.join(' ')}；warn=${JSON.stringify(caseIdle.harness.logs.warn)}`)
  check('12.16d 反向：atime 比登录时刻还早一整天以上 → 数值不可信，idleS === null',
    findUser(usersIdle, 'idle-ancient')?.idleS === null,
    JSON.stringify(findUser(usersIdle, 'idle-ancient')))
  check('12.16e 反向：终端名不是 pts/N 或 ttyN（比如 :1）就压根不去 stat（少一次无谓的 open），from 仍从地址取',
    !statCalls.includes('/dev/:1')
      && findUser(usersIdle, 'idle-notty')?.idleS === null
      && findUser(usersIdle, 'idle-notty')?.from === '203.0.113.77'
      && findUser(usersIdle, 'idle-notty')?.tty === ':1',
    `stat 调用：${statCalls.join(' ')}`)

  // 12.17 名单自己的 5 秒缓存：用注入的读函数数读盘次数 + 注入时钟拨表，不真 sleep。
  let diskReads = 0
  const countingIo = {
    readFile: () => {
      diskReads += 1
      return fixtureA
    },
    stat: path => {
      const error = new Error(`夹具：${path} 不存在`)
      error.code = 'ENOENT'
      throw error
    }
  }
  let fakeClock = nowMs
  const fakeNow = () => fakeClock
  // (a) 界面最快每 0.5 秒点一次，连点 6 次（3 秒）→ 只读盘 1 次。
  diskReads = 0
  for (let i = 0; i < 6; i += 1) {
    collectLoginUsers({ platform: 'linux', paths: ['/fixture/logical/cache-window'], io: countingIo, now: fakeNow })
    fakeClock += 500
  }
  const readsInsideWindow = diskReads
  check('12.17 名单缓存：0.5 秒一次连采 6 次（3 秒内）→ 实际读盘只 1 次（快照那层 700ms 之外还有这道 5 秒闸）',
    readsInsideWindow === 1, `6 次调用 → 读盘 ${String(readsInsideWindow)} 次`)
  // (b) 6 次调用、每次隔 1.1 秒（总跨度 5.5 秒 > 5 秒 TTL）→ 只跨过一次过期窗口 → 读盘 2 次。
  diskReads = 0
  fakeClock = nowMs + 60_000
  for (let i = 0; i < 6; i += 1) {
    collectLoginUsers({ platform: 'linux', paths: ['/fixture/logical/cache-span'], io: countingIo, now: fakeNow })
    fakeClock += 1100
  }
  const readsAcrossWindow = diskReads
  check('12.17b 名单缓存：6 次调用跨度 5.5 秒（每次间隔 >1 秒）→ 读盘 1~2 次，不是 6 次',
    readsAcrossWindow >= 1 && readsAcrossWindow <= 2, `6 次调用 → 读盘 ${String(readsAcrossWindow)} 次`)
  // (c) 语义反向：每次都隔 5.1 秒（每轮都真过期）→ 必须 6 次都重读，不能假称「缓存生效」。
  diskReads = 0
  fakeClock = nowMs + 120_000
  for (let i = 0; i < 6; i += 1) {
    collectLoginUsers({ platform: 'linux', paths: ['/fixture/logical/cache-strict'], io: countingIo, now: fakeNow })
    fakeClock += 5100
  }
  const readsExpired = diskReads
  check('12.17c 反向：每次间隔都超过 5 秒 TTL → 每次都该重读（6 次），缓存不会把数据冻死',
    readsExpired === 6, `6 次调用 → 读盘 ${String(readsExpired)} 次`)
  // 12.18 平台：假 darwin / 假 win32 → 三格按「拿不到」处理，其它字段照常。
  for (const shape of [
    { platformName: 'darwin', username: 'macuser', machineArch: 'arm64', hostName: 'Mac-Pro', load: [3.5, 2.5, 1.5] },
    { platformName: 'win32', username: 'winner', machineArch: 'x64', hostName: 'DESKTOP-FAKE', load: [0, 0, 0] }
  ]) {
    const fake = makeFakeOs({
      platformName: shape.platformName, cores: 8, busyPerCore: 40, idlePerCore: 60,
      totalBytes: 16 * 1024 * 1024 * 1024, freeBytes: 6 * 1024 * 1024 * 1024,
      up: 4321, username: shape.username, machineArch: shape.machineArch, hostName: shape.hostName,
      load: shape.load
    })
    const shapeCase = await snapshotWithUtmp({ sysInfo: fake, platform: shape.platformName })
    check(`12.18 假 ${shape.platformName}：users / usersAtMs 都是 null、usersTruncated false，且不读任何 utmp（其它字段照常）`,
      shapeCase.system?.users === null && shapeCase.system?.usersAtMs === null && shapeCase.system?.usersTruncated === false
        && shapeCase.system?.user === shape.username && typeof shapeCase.system?.memTotalMiB === 'number' && shapeCase.system.memTotalMiB > 0
        && shapeCase.system?.platform === shape.platformName && shapeCase.system?.hostname === shape.hostName,
      `users=${JSON.stringify(shapeCase.system?.users ?? null)} user=${String(shapeCase.system?.user)} mem=${String(shapeCase.system?.memTotalMiB)}MiB`)
  }

  // 12.19 真实机器对数：lib 的读数 vs 自检自带的独立解码 vs who 的输出。
  let realBuf = null
  let realReadErr = null
  for (const path of ['/run/utmp', '/var/run/utmp']) {
    try {
      realBuf = await readFile(path)
      break
    } catch (error) {
      realReadErr = error
    }
  }
  const realSnapshot = await snapshotWithUtmp(undefined)
  const realList = usersOf(realSnapshot.system)
  const realDirect = collectLoginUsers({})
  if (realBuf === null || !Array.isArray(realList)) {
    warn('12.19 跳过真实机器对数：这台机器读不到登录记录文件，users 是 null', `原因：${String(realReadErr?.code ?? realReadErr?.message ?? realReadErr ?? 'collectLoginUsers 返回 null')}`)
  } else {
    const rows = decodeUtmpIndependently(realBuf).filter(row => row.user !== '')
    const whoMap = new Map()
    let whoErr = null
    try {
      for (const line of execFileSync('who', [], { encoding: 'utf8', timeout: 4000 }).split(/\r?\n/)) {
        if (line.trim() === '') continue
        const cols = line.trim().split(/\s+/)
        // 贪婪匹配：tmux 客户端串里自带括号（tmux(428099).%3），只认最后一对。
        const fromMatch = /\((.*)\)\s*$/.exec(line)
        const ttyIndex = cols[1] !== undefined && /^(pts|tty)/.test(cols[1]) ? 1 : 0
        const user = ttyIndex === 1 ? cols[0] : ''
        if (user === '') continue
        whoMap.set(cols[ttyIndex], { user, from: fromMatch === null ? null : fromMatch[1] })
      }
    } catch (error) {
      whoErr = error
    }
    console.log(`[INFO] 真实机器 users（共 ${String(realList.length)} 条，采集于 ${new Date(realSnapshot.system.usersAtMs).toISOString()}，truncated=${String(realSnapshot.system.usersTruncated)}）：`)
    for (const item of realList) {
      console.log(`[INFO]   ${item.user.padEnd(16)} ${String(item.tty).padEnd(8)} 来自 ${String(item.from).padEnd(18)} 登录 ${item.loginAtMs === null ? '（无）' : new Date(item.loginAtMs).toISOString().padEnd(25)} 闲置 ${item.idleS === null ? '（读不到）' : `${String(Math.round(item.idleS / 60))} 分钟前`}`)
    }
    check('12.19 真实机器：条数与用户集合 == 自检自带的独立解码（不是拿 lib 自己对自己）',
      realList.length === rows.length && sortedUsers(realList) === rows.map(row => row.user).sort().join(' '),
      `lib ${String(realList.length)} 条：${sortedUsers(realList)}；独立解码 ${String(rows.length)} 条：${rows.map(row => row.user).sort().join(' ')}`)
    // 按终端名对数：同一个用户可能有好几条会话，按用户名找会串位。
    const libByTty = new Map()
    for (const item of realList) {
      if (item.tty !== null) libByTty.set(item.tty, item)
    }
    const fromMismatch = rows.filter(row => row.line !== '').filter(row => {
      const item = libByTty.get(row.line)
      if (item === undefined || item.user !== row.user) return true
      return (item.from ?? null) !== (row.from === '0.0.0.0' ? null : row.from)
    })
    check('12.19b 真实机器：逐条 tty / from 与独立解码一致（含 pts/9 的来源地址）',
      fromMismatch.length === 0,
      fromMismatch.length === 0 ? `全部 ${String(rows.length)} 条一致：${rows.map(row => `${row.user}@${row.line}←${row.from}`).join(' ')}` : `不一致：${fromMismatch.map(row => `${row.user}/${row.line}→${String(libByTty.get(row.line)?.from)} vs 独立解码 ${row.from}`).join(' ')}`)
    if (whoErr !== null) {
      warn('12.19c 跳过 who 对照：这台机器上跑不了 who 命令', `原因：${String(whoErr?.code ?? whoErr?.message ?? whoErr)}`)
    } else {
      const whoUsers = [...whoMap.values()].map(entry => entry.user).sort().join(' ')
      const libUsers = realList.map(item => item.user).sort().join(' ')
      check('12.19c 真实机器对数（正向）：会话条数与用户集合与 who 完全一致',
        whoMap.size === realList.length && whoUsers === libUsers,
        `who ${String(whoMap.size)} 条：${whoUsers}；插件 ${String(realList.length)} 条：${libUsers}`)
      const whoFromMismatch = [...whoMap.entries()].filter(([tty, entry]) => {
        const item = realList.find(one => one.tty === tty)
        if (item === undefined) return true
        if (entry.from === null) return false
        return item.from !== entry.from
      })
      check('12.19d 真实机器对数：每个会话的来源地址与 who 括号里一致（pts/9 这类远程会话必须对上）',
        whoFromMismatch.length === 0,
        whoFromMismatch.length === 0
          ? `${[...whoMap.keys()].join(' ')} 的地址全对上`
          : `对不上：${whoFromMismatch.map(([tty, entry]) => `${tty} who=${String(entry.from)} 插件=${String(realList.find(one => one.tty === tty)?.from)}`).join(' ')}`)
      const pts9 = realList.find(item => item.tty === 'pts/9')
      if (pts9 === undefined) {
        warn('12.19e 本机当前没有 pts/9 会话，跳过这一条点名对照', `当前会话：${realList.map(item => item.tty).join(' ')}`)
      } else {
        check('12.19e 点名对照：pts/9 的来源地址与 who 一致',
          pts9.from === (whoMap.get('pts/9')?.from ?? pts9.from),
          `插件=${String(pts9.from)} who=${String(whoMap.get('pts/9')?.from)}`)
      }
    }
    const numericIdle = realList.filter(item => typeof item.idleS === 'number').length
    const devPtsOk = existsSync('/dev/pts')
    check('12.19f 真实机器：闲置时长真的能算出来（stat 终端设备这条路是通的）',
      numericIdle >= 1 || devPtsOk === false,
      `${String(numericIdle)} 条有 idleS（/dev/pts ${devPtsOk === true ? '存在' : '不存在'}）`)
    check('12.19g 真实机器：走路由拿到的名单与直接调 collectLoginUsers() 一致（接线没错）',
      realDirect.users !== null && sortedUsers(realDirect.users) === sortedUsers(realList)
        && realSnapshot.system.usersTruncated === realDirect.usersTruncated,
      `路由 ${String(realList.length)} 条 / 直调 ${String(realDirect.users === null ? 'null' : realDirect.users.length)} 条`)
  }

  // 12.20 system 的键顺序与新增三格的存在性（界面半按名字取用，不能少）。
  const shapeSys = realSnapshot.system
  check('12.20 system 里三个新键都在，位置排在 hostname 之后；老字段一个没少',
    ['users', 'usersAtMs', 'usersTruncated'].every(key => key in shapeSys)
      && ['cpuPct', 'cpuCores', 'load1', 'load5', 'load15', 'memTotalMiB', 'memAvailMiB', 'memUsedMiB', 'uptimeS', 'bootAtMs', 'user', 'platform', 'arch', 'hostname'].every(key => key in shapeSys)
      && Object.keys(shapeSys).slice(-3).join(',') === 'users,usersAtMs,usersTruncated',
    `键顺序：${Object.keys(shapeSys).join(',')}`)
  check('12.20b 每条名单项的字段名与类型严格符合契约（user/tty/from/loginAtMs/idleS，多余键一个都不加）',
    !Array.isArray(shapeSys.users) || shapeSys.users.every(item =>
      Object.keys(item).sort().join(',') === 'from,idleS,loginAtMs,tty,user'
        && typeof item.user === 'string' && item.user !== ''
        && (item.tty === null || typeof item.tty === 'string')
        && (item.from === null || typeof item.from === 'string')
        && (item.loginAtMs === null || (Number.isInteger(item.loginAtMs) && item.loginAtMs > 0))
        && (item.idleS === null || (Number.isInteger(item.idleS) && item.idleS >= 0))),
    shapeSys.users === null ? 'users=null' : `样例：${JSON.stringify(shapeSys.users[0])}`)
  const usersBad = findBadValues(shapeSys.users ?? null, 'system.users')
  check('12.20c 名单里不出现 undefined / NaN / Infinity（JSON 化之后不会变 null 混状态）',
    usersBad.length === 0, usersBad.slice(0, 4).join(' | '))

  // 清夹具：临时目录一律删掉，仓库里不留东西。
  cleanupFixtures()
  const leftover = fixtureDirs.length
  check('12.21 夹具清理：临时目录全删掉，仓库与临时目录都不留东西',
    leftover === 0, `剩余待清理目录 ${String(leftover)} 个`)

  // ---- 汇总 ---------------------------------------------------------------
  console.log('')
  console.log(`总计 ${String(passed)} 项通过，${String(failed)} 项失败`)
  if (failed > 0) {
    console.log('自检失败。')
    process.exit(1)
  }
  console.log('自检全绿。')
}

main().catch(error => {
  console.error('[FAIL] 自检脚本本身炸了：', error)
  cleanupFixtures()
  process.exit(1)
})
// 中途被 Ctrl-C 打断也别把夹具留在临时目录里。
process.on('exit', cleanupFixtures)
