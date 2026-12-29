// 手动联调：node selfcheck-ssh.mjs <已配置的 SSH 别名> [插件目录]。需要 React 和 react-dom。
// 仅输出使用率与行数，不记录用户、命令行或原始快照。
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { setTimeout as delay } from 'node:timers/promises'
const [, , alias, root = '.'] = process.argv
assert(alias, '请指定 SSH 主机别名')
const require = createRequire(import.meta.url)
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
const { apply } = await import(pathToFileURL(resolve(root, 'lib/index.js')))
let ui
// 加载插件实际导出的 React 组件。
globalThis.window = { __ModuleLoader__: { load({ factory }) { ui = factory(require).__internals } } }
await import(pathToFileURL(resolve(root, 'lib/client.js')))
const routes = new Map()
const disposers = []
const host = { logger: console, connection: {}, effect(fn) { disposers.push(fn()) }, webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } } }
apply({ logger: console, inject(names, fn) { if (names.includes('webServer') && names.includes('connection')) return fn(host) } }, {})
const path = '/dsh-gpu-top/remote-snapshot'
const starts = []
const observer = ({ process: child }) => child.once('spawn', () => {
  if (child.spawnfile === 'ssh') starts.push(child)
})
const events = channel('child_process')
async function sample(pollMs) {
  const res = { writeHead(code) { this.status = code }, end(body) { this.data = JSON.parse(body) } }
  await routes.get(path).handler({ method: 'GET', headers: {}, url: `${path}?host=${encodeURIComponent(alias)}&pollMs=${pollMs}` }, res, { user: 'test' })
  assert.equal(res.status, 200)
  assert(res.data.ok && !res.data.stale, res.data.reason || '远程数据过期')
  return res.data
}
let snapshot
events.subscribe(observer)
try {
  for (let round = 0; round < 3; round++) {
    if (round) await delay(550)
    const batch = await Promise.all([500, 1000, 2000, 5000, 10000].map(sample))
    assert(batch.every(r => r.ts === batch[0].ts), '并发请求未共享快照')
    assert(!snapshot || batch[0].ts > snapshot.ts, '新一轮没有更新')
    snapshot = batch[0]
  }
  assert.equal(starts.length, 1, '多轮采集未共用同一 SSH 进程')
  console.log({ requests: 15, frames: 3, sshStarts: starts.length, driver: snapshot.driver, cuda: snapshot.cuda, models: snapshot.gpus.map(g => g.name) })
  if (process.env.CHECK_IDLE === '1') {
    await delay(31000)
    assert(starts[0].exitCode !== null || starts[0].signalCode !== null, '空闲连接未释放')
    console.log('空闲回收通过')
  }
} finally {
  events.unsubscribe(observer)
  for (const dispose of disposers) dispose()
}
await delay(250)
assert(starts.every(child => child.exitCode !== null || child.signalCode !== null), '卸载后 SSH 仍在运行')
assert.equal(snapshot.ok, true)
assert.equal(snapshot.config.allowKill, false)
const cpu = snapshot.system.cpuPct
const gpus = snapshot.gpus
const procs = gpus.flatMap(g => g.processes)
console.log({ cpu, gpu: gpus.map(g => g.utilPct), counts: gpus.map(g => g.processes.length), limit: snapshot.config.maxProcesses })
const pct = n => Number.isFinite(n) && n >= 0 && n <= 100
const results = []
for (const minimal of [false, true]) {
  const html = renderToStaticMarkup(React.createElement(ui.GpuPanel, { snapshot, prefs: { minimal, showProcesses: true } }))
  const cards = html.split(/<div class="dsh-gpu-top-card[ "]/).slice(1)
  const gpuCards = gpus.map(g => cards.find(card => card.includes(`>#${g.index}<`)) || '')
  let rows = 0
  for (const [i, gpu] of gpus.entries()) {
    for (const p of gpu.processes) {
      const row = gpuCards[i].split('</tr>').find(r => r.includes(`>${p.pid}<`))
      if (row && row.includes(`>${p.user || '—'}<`) && row.includes(`>${ui.fmtGb(p.memMiB)}<`) && row.includes('dsh-gpu-top-name')) rows++
    }
  }
  const cpuVisible = pct(cpu) && html.includes(`>${ui.fmtPct1(cpu)}<`)
  const gpuVisible = gpus.length > 0 && gpus.every((g, i) => pct(g.utilPct) && gpuCards[i].includes(`>${ui.fmtPct(g.utilPct)}<`))
  console.log({ minimal, cpuVisible, gpuVisible, rows })
  results.push(cpuVisible && gpuVisible && rows === procs.length && !html.includes('<button'))
}
assert(results.every(Boolean), '使用率、进程行数或只读检查未通过')
