#!/usr/bin/env node
// 自检：造假运行环境（假 ctx / 假 webServer / 假 req / 假 res），按真实执行
// 顺序调用 lib/index.js 注册的路由，逐项断言并打印 PASS/FAIL；任一失败退出码 1。
import { Readable } from 'node:stream'
import { readFile } from 'node:fs/promises'
import * as nodeOs from 'node:os'
import { apply } from './lib/index.js'

const SNAPSHOT_PATH = '/dsh-gpu-top/snapshot'
const KILL_PATH = '/dsh-gpu-top/kill'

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
  check(
    '0.2 两条 exact 路由都注册上了',
    snapRoute?.kind === 'exact' && killRoute?.kind === 'exact',
    [...h.routes.keys()].join(', ')
  )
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
  // 9.7c 内存对数改成「夹逼」：现采一次快照，紧挨着它前后各读一次 /proc/meminfo，
  // 插件那份读数必须跟其中至少一次对得上（±64 MiB）。
  // 为什么要改这条断言的写法（放宽容差 = 0，仍是 ±64 MiB）：原来拿第 9 节开头那次
  // 快照去对几百毫秒之后才读的 /proc，而这台机器上 MemAvailable 一秒就能飘 100 MiB
  // 以上，会假红（实测：183511 vs 183403，差 108 MiB）。把尺子挪到同一时刻之后
  // 断言只变严不变松：插件读数必须落在采样窗口内。
  const memBefore = await readMeminfo()
  const freshSys = JSON.parse((await sysH.call(SNAPSHOT_PATH, { method: 'GET' }, 6000)).body).system ?? {}
  const memAfter = await readMeminfo()
  const memDiff = (a, b) => (a === null || b === null ? Number.POSITIVE_INFINITY : Math.abs(a - b))
  const totalDrift = Math.min(memDiff(freshSys.memTotalMiB, memBefore.total), memDiff(freshSys.memTotalMiB, memAfter.total))
  const availDrift = Math.min(memDiff(freshSys.memAvailMiB, memBefore.avail), memDiff(freshSys.memAvailMiB, memAfter.avail))
  check('9.7c 内存两项与 /proc/meminfo 对数（夹逼：与采样窗口两侧读数至少一边 ±64 MiB）',
    memBefore.total !== null && memBefore.avail !== null && memAfter.total !== null && memAfter.avail !== null
      && totalDrift <= 64 && availDrift <= 64,
    `total ${String(freshSys.memTotalMiB)} vs ${String(memBefore.total)}/${String(memAfter.total)}，avail ${String(freshSys.memAvailMiB)} vs ${String(memBefore.avail)}/${String(memAfter.avail)} MiB（最大偏差 total ${String(totalDrift)}、avail ${String(availDrift)}）`)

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

  // 9.13 全局静态检查：插件代码里彻底不再出现 /proc 读取，也没有 readProc 注入点。
  const libText = await readFile(new URL('./lib/index.js', import.meta.url), 'utf8')
  const staticScan = {
    "'/proc 之类的路径字面量": (libText.match(/['"`]\/proc/g) ?? []).length,
    'readProc 注入点': (libText.match(/readProc/g) ?? []).length,
    "node:fs 导入（连文件系统都不碰）": (libText.match(/node:fs/g) ?? []).length,
    'readFileSync / openSync': (libText.match(/readFileSync|openSync/g) ?? []).length,
    '/proc 字样（含注释）': (libText.match(/\/proc/g) ?? []).length
  }
  const dirty = Object.entries(staticScan).filter(([, count]) => count !== 0)
  check('9.13 静态扫描：lib/index.js 里没有 /proc 字面量、没有 readProc、也没有任何文件系统导入',
    dirty.length === 0,
    dirty.length === 0 ? '全部 0 处' : dirty.map(([k, v]) => `${k} ${String(v)} 处`).join('，'))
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
  process.exit(1)
})
