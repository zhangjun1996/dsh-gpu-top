import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { test } from 'node:test'
import { createRemotePool } from './lib/remote-pool.js'

const COMMAND = `sh -c 'fixed command'`
const ONE_SHOT = `printf 'sample\n' | ${COMMAND}`
const tick = () => new Promise(resolve => setImmediate(resolve))

function harness(t, options = {}) {
  let time = 10_000
  const timers = new Map()
  const children = []
  const parseCalls = []
  const spawnCalls = []
  const pool = createRemotePool({
    command: COMMAND,
    timeoutMs: 100,
    ...options,
    now: () => time,
    setTimer(fn, delay) {
      const id = Symbol()
      timers.set(id, { at: time + delay, fn })
      return id
    },
    clearTimer: id => timers.delete(id),
    parse(raw, host) {
      parseCalls.push({ raw, host })
      if (raw === 'broken\n') throw new Error('坏帧')
      return { ok: true, ts: time, host, raw }
    },
    spawn(bin, args, config) {
      spawnCalls.push({ bin, args, config })
      assert.equal(children.some(child => child.host === args.at(-2) && !child.closed), false, '同一主机不能同时启动两条 SSH')
      const child = new EventEmitter()
      child.host = args.at(-2)
      child.command = args.at(-1)
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.stdin = new EventEmitter()
      child.writes = []
      child.stdin.write = text => child.writes.push(text)
      child.stdin.end = text => { child.writes.push(text); child.eof = true }
      child.close = (code = 0, signal = null) => {
        if (child.closed) return
        child.closed = true
        child.exitCode = code
        child.emit('close', code, signal)
      }
      child.kill = signal => { child.killed = signal; child.close(null, signal) }
      child.data = data => child.stdout.emit('data', Buffer.from(data))
      child.frame = data => child.data(`${data}\n__DSH_END__\n`)
      children.push(child)
      return child
    }
  })
  t.after(() => pool.dispose())
  return {
    pool, children, parseCalls, spawnCalls, timers,
    move(ms) {
      const target = time + ms
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        const [id, timer] = due
        time = timer.at
        timers.delete(id)
        timer.fn()
      }
      time = target
    }
  }
}

test('不同轮询间隔共享在途请求和缓存；帧支持 UTF-8 拆分、CRLF 和相似文本；主机彼此隔离', async t => {
  const h = harness(t)
  const slow = h.pool.get('host-a', 1000)
  assert.equal(h.pool.get('host-a', 400), slow)
  const other = h.pool.get('host-b', 1000)
  await tick()
  assert.equal(h.children.length, 2)
  assert.deepEqual(h.spawnCalls[0], {
    bin: 'ssh',
    args: ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=1', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2', '--', 'host-a', COMMAND],
    config: { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  })
  assert.deepEqual(h.children[0].writes, ['sample\n'])
  const bytes = Buffer.from('中文 __DSH_END__\r\n__DSH_END__X\n__DSH_END__\r\n')
  h.children[0].data(bytes.subarray(0, 1))
  h.children[0].data(bytes.subarray(1, -2))
  assert.equal(h.parseCalls.length, 0)
  h.children[0].data(bytes.subarray(-2))
  h.children[1].frame('另一台机器')
  const first = await slow
  assert.equal(first.raw, '中文 __DSH_END__\r\n__DSH_END__X\n')
  assert.equal((await other).host, 'host-b')

  h.move(200)
  assert.equal(await h.pool.get('host-a', 1000), first)
  h.move(159)
  assert.equal(await h.pool.get('host-a', 1000), first)
  h.move(1)
  const next = h.pool.get('host-a', 1000)
  await tick()
  assert.deepEqual(h.children[0].writes, ['sample\n', 'sample\n'])
  h.children[0].frame('下次采样')
  assert.notEqual(await next, first)
  assert.equal(h.children.length, 2)

  h.move(441)
  const cached = await h.pool.get('host-a', 1000)
  assert.equal(cached.raw, '下次采样\n', '短轮询退出后仅按慢轮询预算采集')
  assert.equal(h.children[0].writes.length, 2)
  assert.equal((await h.pool.get('-unsafe', 400)).ok, false)
  assert.equal(h.children.length, 2)
})

test('无请求不采集；30 秒关闭连接，失效可重建，退出同时取消所有在途请求与定时器', async t => {
  const h = harness(t)
  const initial = h.pool.get('alpha', 400)
  await tick()
  h.children[0].frame('初次')
  await initial
  h.move(29_999)
  assert.equal(h.children[0].closed, undefined)
  assert.deepEqual(h.children[0].writes, ['sample\n'])
  h.move(1)
  assert.equal(h.children[0].killed, 'SIGKILL')
  assert.equal(h.timers.size, 0)

  const canceled = h.pool.get('alpha', 400)
  await tick()
  h.pool.invalidate()
  assert.match((await canceled).reason, /取消/)
  assert.equal(h.children[1].closed, true)
  assert.equal(h.timers.size, 0)
  h.children[1].frame('已经失效')
  assert.equal(h.parseCalls.length, 1)
  const replacement = h.pool.get('alpha', 400)
  await tick()
  h.children[2].frame('重建')
  assert.equal((await replacement).raw, '重建\n')
  h.pool.dispose()
  assert.equal(h.timers.size, 0)
  assert.equal(h.children[2].closed, true)
  assert.match((await h.pool.get('alpha', 400)).reason, /闭/)
})

test('认证失败不额外开 SSH；退避递增，30 秒空闲不重置失败计数；恢复后立即换新快照', async t => {
  const h = harness(t)
  let request = h.pool.get('alpha', 400)
  await tick()
  h.children.at(-1).frame('旧快照')
  const original = await request
  h.move(400)
  for (const [i, ms] of [1000, 2000, 4000, 8000, 15_000, 30_000, 30_000].entries()) {
    request = h.pool.get('alpha', 400)
    await tick()
    const child = h.children.at(-1)
    child.stderr.emit('data', Buffer.from('Permission denied (publickey).'))
    child.close(255)
    assert.deepEqual(await request, { ...original, stale: true, reason: 'SSH 认证或主机验证失败', retryAfterMs: ms })
    assert.equal(h.children.length, i + 1)
    if (i < 5) {
      h.move(ms - 1)
      assert.equal((await h.pool.get('alpha', 5000)).retryAfterMs, 1)
      h.move(1)
    } else h.move(ms)
  }
  request = h.pool.get('alpha', 400)
  await tick()
  h.children.at(-1).frame('新的快照')
  const recovered = await request
  assert.equal(recovered.raw, '新的快照\n')
  assert.ok(recovered.ts > original.ts)
  assert.equal(recovered.stale, undefined)
  h.move(400)
  request = h.pool.get('alpha', 400)
  await tick()
  h.children.at(-1).frame('broken')
  assert.deepEqual(await request, { ...recovered, stale: true, reason: '远程快照无法读取：坏帧', retryAfterMs: 1000 })
})

test('不支持长连接时合并改走单次命令；忽略单次 stdin EPIPE；到期仅探测一次并恢复复用', async t => {
  const h = harness(t, { oneShotCommand: ONE_SHOT, reprobeMs: 2000 })
  let current = h.pool.get('alpha', 400)
  await tick()
  h.children[0].close()
  await tick()
  assert.equal(h.pool.get('alpha', 600), current)
  assert.equal(h.children[1].eof, true)
  assert.equal(h.children[1].command, ONE_SHOT)
  assert.deepEqual(h.children[1].writes, ['sample\n'])
  h.children[1].stdin.emit('error', Object.assign(new Error('已关 stdin'), { code: 'EPIPE' }))
  h.children[1].frame('单次快照')
  assert.equal((await current).raw, '单次快照\n')
  assert.equal(h.children[1].closed, true)

  h.move(400)
  current = h.pool.get('alpha', 400)
  await tick()
  assert.equal(h.children[2].eof, true)
  h.children[2].frame('仍然单次')
  await current

  h.move(1600)
  current = h.pool.get('alpha', 400)
  await tick()
  assert.equal(h.children[3].command, COMMAND)
  assert.equal(h.children[3].eof, undefined)
  h.children[3].frame('恢复常驻')
  assert.equal((await current).stale, undefined)
  h.move(400)
  current = h.pool.get('alpha', 400)
  await tick()
  assert.equal(h.children.length, 4)
  assert.deepEqual(h.children[3].writes, ['sample\n', 'sample\n'])
  h.children[3].frame('继续常驻')
  assert.equal((await current).raw, '继续常驻\n')
})

test('裸超时可回退且默认固定命令不变；单次照样受超时限制；输出超限则失败且不走双连', async t => {
  const h = harness(t, { maxOutputBytes: 64 })
  const timeout = h.pool.get('slow', 400)
  await tick()
  h.move(100)
  await tick()
  assert.equal(h.children[0].killed, 'SIGKILL')
  assert.equal(h.children[1].eof, true)
  assert.equal(h.children[1].command, COMMAND)
  h.move(100)
  assert.deepEqual(await timeout, { ok: false, reason: 'SSH 采集超时', host: 'slow', retryAfterMs: 1000 })
  assert.equal(h.children[1].killed, 'SIGKILL')
  assert.equal((await h.pool.get('slow', 400)).retryAfterMs, 1000)
  assert.equal(h.children.length, 2)
  const oversized = h.pool.get('noisy', 400)
  await tick()
  h.children[2].frame('x'.repeat(65))
  assert.deepEqual(await oversized, { ok: false, reason: 'SSH 输出超过限制', host: 'noisy', retryAfterMs: 1000 })
  assert.equal(h.children[2].closed, true)
  assert.equal(h.children.length, 3)
})

test('旧子进程尚未报告关闭时，失效后先等旧进程，不重叠开连接', async t => {
  const h = harness(t)
  const before = h.pool.get('alpha', 400)
  await tick()
  const old = h.children[0]
  old.kill = signal => { old.killed = signal }
  h.pool.invalidate()
  assert.match((await before).reason, /取消/)
  const after = h.pool.get('alpha', 400)
  await tick()
  assert.equal(h.children.length, 1)
  assert.equal(old.killed, 'SIGKILL')
  old.close(null, 'SIGKILL')
  await tick()
  assert.equal(h.children.length, 2)
  h.children[1].frame('真正重建')
  assert.equal((await after).raw, '真正重建\n')

  h.children[1].kill = signal => { h.children[1].killed = signal }
  h.pool.invalidate()
  const waiting = h.pool.get('alpha', 400)
  await tick()
  h.pool.dispose()
  assert.match((await waiting).reason, /取消/)
  assert.equal(h.timers.size, 0)
  h.children[1].close(null, 'SIGKILL')
})

test('真正的子进程管道可完成多帧往返，dispose 后进程退出', { timeout: 5000 }, async t => {
  let now = 1000
  const children = []
  const program = `const i = require('node:readline').createInterface({ input: process.stdin });
    let seq = 0;
    i.on('line', line => {
      if (line === 'sample') process.stdout.write(++seq + '\\n__DSH_END__\\n');
    });`
  const pool = createRemotePool({
    command: COMMAND, timeoutMs: 2000,
    parse: raw => ({ ok: true, ts: now, seq: Number(raw) }),
    now: () => now,
    spawn(_bin, _args, options) {
      const child = spawn(process.execPath, ['-e', program], options)
      children.push(child)
      return child
    }
  })
  t.after(() => pool.dispose())
  assert.equal((await pool.get('alpha', 400)).seq, 1)
  now += 400
  assert.equal((await pool.get('alpha', 400)).seq, 2)
  assert.equal(children.length, 1)
  const closed = once(children[0], 'close')
  pool.dispose()
  await closed
})
