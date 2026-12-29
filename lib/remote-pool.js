import { spawn as spawnSsh } from 'node:child_process'

const END = Buffer.from('__DSH_END__')
const RETRY_MS = [1000, 2000, 4000, 8000, 15_000, 30_000]
const BAD_AUTH = /permission denied|authentication failed|host key verification failed|remote host identification has changed|no .* host key is known/i
const VALID_ALIAS = /^[a-z0-9][a-z0-9_.-]{0,127}$/i

class SampleError extends Error {
  constructor(message, tryOneShot = false) {
    super(message)
    this.tryOneShot = tryOneShot
  }
}

function failure(host, reason, retryAfterMs = 0) {
  return { ok: false, reason, host, retryAfterMs }
}

/** 固定命令由宿主提供；别名在宿主校验白名单，池自身也拒绝不合法的别名。 */
export function createRemotePool({
  command, oneShotCommand = command, timeoutMs = 4000, parse,
  spawn = spawnSsh, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  idleMs = 30_000, reprobeMs = 60_000, maxOutputBytes = 1024 * 1024
}) {
  if (typeof command !== 'string' || !command || typeof oneShotCommand !== 'string' || !oneShotCommand || typeof parse !== 'function') {
    throw new TypeError('远程采集需要固定命令和解析函数')
  }

  const hosts = new Map()
  // kill 只是发信号；close 到来前不为同一个别名再起一个 SSH。
  const linksByAlias = new Map()
  let disposed = false

  function open(alias, once) {
    const args = ['-T', '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${Math.max(1, Math.ceil(timeoutMs / 1000))}`,
      '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2', '--', alias, once ? oneShotCommand : command]
    const child = spawn('ssh', args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let active = null
    let ended = false
    let stopped = false
    let framed = false
    let closeWait = null

    function finish(error, raw) {
      if (!active) return
      const sample = active
      active = null
      clearTimer(sample.timer)
      if (error) sample.reject(error)
      else sample.resolve(raw)
    }

    function stop(reason = new SampleError('远程连接已取消')) {
      if (stopped) return
      stopped = true
      finish(reason)
      if (!ended) {
        try { child.kill('SIGKILL') } catch { /* 已退出 */ }
        child.stdin.destroy?.()
        child.stdout.destroy?.()
        child.stderr.destroy?.()
      }
    }

    child.once('error', error => {
      stop(new SampleError(error.code === 'ENOENT' ? '找不到 SSH 程序' : '无法启动 SSH'))
    })
    child.once('close', (code, signal) => {
      ended = true
      if (linksByAlias.get(alias) === link) linksByAlias.delete(alias)
      closeWait?.(true)
      if (!active) return
      if (BAD_AUTH.test(active.stderr)) finish(new SampleError('SSH 认证或主机验证失败'))
      else if (code === 0) finish(new SampleError('SSH 未返回完整快照', !once && !framed))
      else finish(new SampleError(`SSH 连接已断开（${code ?? signal ?? '原因未知'}）`))
    })

    // 子进程提前退出时，stdin 可能晚一步报 EPIPE；由 close 或采样超时统一判定。
    child.stdin.on('error', () => {})
    child.stdout.on('error', () => stop(new SampleError('读取 SSH 输出失败')))
    child.stderr.on('error', () => stop(new SampleError('读取 SSH 错误输出失败')))
    child.stderr.on('data', chunk => {
      if (!active) return
      const remaining = 8192 - active.stderrBytes
      if (remaining <= 0) return
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      active.stderr += bytes.subarray(0, remaining).toString()
      active.stderrBytes += Math.min(remaining, bytes.length)
    })
    child.stdout.on('data', chunk => {
      if (!active) return
      const sample = active
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      const before = sample.used
      const limit = maxOutputBytes + END.length + 2
      const needed = Math.min(limit, before + bytes.length)
      if (!sample.buffer || needed > sample.buffer.length) {
        const next = Buffer.allocUnsafe(Math.min(limit, Math.max(8192, needed, (sample.buffer?.length ?? 0) * 2)))
        sample.buffer?.copy(next, 0, 0, before)
        sample.buffer = next
      }
      const copied = bytes.copy(sample.buffer, before)
      sample.used += copied
      const content = sample.buffer.subarray(0, sample.used)
      let newline = content.indexOf(10, before)
      while (newline !== -1) {
        const end = newline - Number(newline > sample.lineStart && content[newline - 1] === 13)
        if (end - sample.lineStart === END.length && content.subarray(sample.lineStart, end).equals(END)) {
          if (sample.lineStart > maxOutputBytes) break
          framed = true
          finish(null, content.toString('utf8', 0, sample.lineStart))
          return
        }
        sample.lineStart = newline + 1
        newline = content.indexOf(10, sample.lineStart)
      }
      if (copied < bytes.length || sample.used === limit || sample.lineStart > maxOutputBytes) {
        stop(new SampleError('SSH 输出超过限制'))
      }
    })

    const link = {
      stop,
      cancelCloseWait() { closeWait?.(false) },
      get dead() { return stopped || ended || child.exitCode != null || child.signalCode != null },
      // 能回退时先等旧 SSH 确认退出；结束迟迟未报则不叠开第二条连接。
      waitClosed() {
        if (ended) return Promise.resolve(true)
        return new Promise(resolve => {
          const timer = setTimer(() => closeWait?.(false), Math.min(250, timeoutMs))
          closeWait = exited => {
            clearTimer(timer)
            closeWait = null
            resolve(exited)
          }
        })
      },
      read() {
        return new Promise((resolve, reject) => {
          if (this.dead) { reject(new SampleError('SSH 连接已断开')); return }
          const sample = { resolve, reject, used: 0, lineStart: 0, stderr: '', stderrBytes: 0 }
          active = sample
          sample.timer = setTimer(() => {
            const denied = BAD_AUTH.test(sample.stderr)
            stop(new SampleError(denied ? 'SSH 认证或主机验证失败' : 'SSH 采集超时', !denied && !once && !framed))
          }, timeoutMs)
          try {
            if (once) child.stdin.end('sample\n')
            else child.stdin.write('sample\n')
          } catch (error) {
            // 已关 stdin 的 SSH 仍可能运行不依赖 stdin 的单次命令，让输出/超时裁决。
            if (!once && error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') {
              stop(new SampleError('写入 SSH 采样请求失败'))
            }
          }
        })
      }
    }
    linksByAlias.set(alias, link)
    return link
  }

  function dropLink(host) {
    host.link?.cancelCloseWait()
    host.link?.stop()
    host.link = null
  }

  function scheduleIdle(host, delay = idleMs) {
    clearTimer(host.idleTimer)
    host.idleTimer = setTimer(() => {
      host.idleTimer = null
      if (host.inFlight) return // 正在采集时由采集收尾补做回收。
      dropLink(host)
      host.demands.clear()
      host.cachedAt = -Infinity
      // 回收连接不重置退避或降级模式。冷主机再保留一段时间，免得慢轮询反复重探。
      const keepUntil = Math.max(host.retryAt, host.probeAt) + idleMs
      if (now() < keepUntil) {
        host.idleTimer = setTimer(() => hosts.delete(host.alias), keepUntil - now())
        host.idleTimer?.unref?.()
      } else hosts.delete(host.alias)
    }, delay)
    host.idleTimer?.unref?.()
  }

  function parseSample(raw, alias) {
    try {
      const snapshot = parse(raw, alias)
      if (snapshot?.ok !== true || !Number.isFinite(snapshot.ts)) throw new Error('缺少快照时间')
      return snapshot
    } catch (error) {
      const detail = typeof error?.message === 'string' && error.message ? `：${error.message.slice(0, 200)}` : ''
      throw new SampleError(`远程快照无法读取${detail}`)
    }
  }

  function reportFailure(host) {
    const delay = Math.max(0, host.retryAt - now())
    return host.snapshot
      ? { ...host.snapshot, stale: true, reason: host.reason, retryAfterMs: delay }
      : failure(host.alias, host.reason, delay)
  }

  async function collect(host, startedAt) {
    if (host.closed) return failure(host.alias, '远程采集已取消')
    let once = host.probeAt > now()
    if (!once && host.probeAt) host.probeAt = now() + reprobeMs
    try {
      if (host.link?.dead) dropLink(host)
      if (!host.link) {
        const closing = linksByAlias.get(host.alias)
        if (closing) {
          host.waitingLink = closing
          const exited = await closing.waitClosed()
          host.waitingLink = null
          if (host.closed) return failure(host.alias, '远程采集已取消')
          if (!exited) throw new SampleError('上一条 SSH 连接还未关闭')
        }
      }
      let raw
      let link = host.link = host.link ?? open(host.alias, once)
      try {
        raw = await link.read()
      } catch (error) {
        if (!once && error.tryOneShot && !host.closed) {
          host.probeAt = now() + reprobeMs
          link.stop()
          if (!await link.waitClosed() || host.closed) throw error
          once = true
          link = host.link = open(host.alias, true)
          raw = await link.read()
        } else throw error
      }
      if (host.closed) return failure(host.alias, '远程采集已取消')
      if (once) dropLink(host)
      else host.probeAt = 0
      host.snapshot = parseSample(raw, host.alias)
      host.cachedAt = startedAt
      host.failures = 0
      host.retryAt = 0
      return host.snapshot
    } catch (error) {
      if (host.closed) return failure(host.alias, '远程采集已取消')
      dropLink(host)
      host.cachedAt = -Infinity
      host.reason = error instanceof SampleError ? error.message : '无法启动 SSH'
      host.retryAt = now() + RETRY_MS[host.failures]
      host.failures = Math.min(host.failures + 1, RETRY_MS.length - 1)
      return reportFailure(host)
    }
  }

  function get(alias, pollMs) {
    if (disposed) return Promise.resolve(failure(alias, '远程采集已关闭'))
    if (typeof alias !== 'string' || !VALID_ALIAS.test(alias)) return Promise.resolve(failure(alias, 'SSH 别名无效'))
    let host = hosts.get(alias)
    if (!host) {
      host = { alias, demands: new Map(), cachedAt: -Infinity, failures: 0, retryAt: 0, probeAt: 0 }
      hosts.set(alias, host)
    }
    const time = now()
    host.lastRequestAt = time
    scheduleIdle(host)
    // 限制每台机记住的轮询档位；只有近期仍来过的档位才决定缓存有效期。
    const demand = Number.isFinite(pollMs) && pollMs > 0 ? Math.min(30_000, Math.ceil(pollMs)) : 1000
    host.demands.set(demand, time + demand * 2)
    let fastest = demand
    for (const [rate, until] of host.demands) {
      if (until <= time) host.demands.delete(rate)
      else fastest = Math.min(fastest, rate)
    }
    if (host.inFlight) return host.inFlight
    if (time < host.retryAt) return Promise.resolve(reportFailure(host))
    // 定时轮询偶尔会早到一点，别因此把正常的一轮又推迟整整一个间隔。
    if (host.snapshot && time - host.cachedAt < fastest * 0.9) return Promise.resolve(host.snapshot)
    host.inFlight = Promise.resolve().then(() => collect(host, time)).finally(() => {
      host.inFlight = null
      if (!host.closed && host.idleTimer == null) scheduleIdle(host, Math.max(0, idleMs - (now() - host.lastRequestAt)))
    })
    return host.inFlight
  }

  function invalidate() {
    for (const host of hosts.values()) {
      host.closed = true
      clearTimer(host.idleTimer)
      host.waitingLink?.cancelCloseWait()
      dropLink(host)
    }
    hosts.clear()
  }

  return { get, invalidate, dispose() { disposed = true; invalidate() } }
}
