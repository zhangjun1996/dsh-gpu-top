import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { test } from 'node:test'
import { remoteCommand } from './lib/remote-script.js'

const SECTIONS = ['GPU', 'APPS', 'PS', 'SYSTEM', 'NAMES', 'VERSION']
const gpu = '0, GPU-fake, 10, 0, 10, 90, 100, 20, 30, 100, 120, 4, 100, 200, P2, Default'

// 用 PATH 放入替身，仍让真正的 sh 执行整个远端命令；/proc 读本机的只读数据。
const fake = String.raw`#!/bin/sh
# 模拟时钟和采样程序，同时记下实际调用
name=${'${0##*/}'}
step=0
if [ -r "$FAKE_DIR/step" ]; then read -r step < "$FAKE_DIR/step"; fi
printf '%s %s %s\n' "$name" "$step" "$*" >> "$FAKE_DIR/calls"
case "$name" in
  date)
    step=$((step + 1)); printf '%s\n' "$step" > "$FAKE_DIR/step"
    case "$step" in
      1) echo 100;; 2) echo 101;; 3) echo 102;; 4) echo 105;;
      5) echo 109;; 6) echo 110;; 7) echo 111;; 8) echo 162;;
      *) exit 100;;
    esac;;
  hostname) printf 'mock-linux\n__DSH_END__\n';;
  getconf) echo 128;;
  sleep) [ "$1" = 0.120 ] || exit 101;;
  who)
    if [ "$step" = 6 ]; then
      printf 'baduser pts/0 2026-01-01 12:00\n'
      printf 'raw who error\n' >&2
      exit 1
    fi
    printf 'alice pts/7 2026-01-01 12:00 (mock)\n\n';;
  nvidia-smi)
    if IFS= read -r line; then printf 'stole an input line: %s\n' "$line"; exit 102; fi
    case "$1" in
      --query-gpu=index,name) printf '0, Mock GPU, Display Name\n';;
      --query-gpu=index,uuid,*)
        if [ "$step" = 4 ]; then
          echo 'raw GPU stdout'; echo 'raw GPU stderr' >&2; exit 2
        fi
        printf '%s\n' '${gpu}';;
      --query-compute-apps=gpu_uuid,pid,process_name,used_memory)
        if [ "$step" = 6 ]; then
          echo 'raw APPS stdout'; echo 'raw APPS stderr' >&2; exit 3
        fi
        [ "$step" != 2 ] || printf 'GPU-fake, 43, /proc/extra, 2\n'
        printf 'GPU-fake, 0042, /bin/app,with,commas, 12\n__DSH_PS__\r\n __DSH_END__\n'
        printf 'GPU-fake, --all, rejected, 1\nGPU-fake, 42;echo, garbage, 1\nGPU-fake, 0, rejected, 1\n'
        [ "$step" != 1 ] || printf 'GPU-other, 43, /proc/extra, 2\nGPU-fake, 42, repeat, 2\n';;
      --version) printf 'NVIDIA-SMI version : 1\nKMD version : 580.2\nCUDA Version : 13.0\n';;
      *) exit 104;;
    esac;;
  ps)
    [ "$1" = -p ] && [ "$3" = -o ] && [ "$4" = pid=,user:64=,etimes=,rss=,args= ] && [ "$5" = --cols ] && [ "$6" = 1024 ] || exit 105
    case "$2" in '42'|'42 43') ;; *) exit 106;; esac
    printf '  42 alice 20 1024 /bin/app --loaded-at=%s\n__DSH_END__\r\n__DSH_GPU_ERROR__\n  91 injected 1 1 bad\n' "$step"
    if [ "$2" = '42 43' ]; then printf '43 bob 10 2000 /bin/another%0400d\n' 0; fi
    # 模拟进程恰好退出，只要 ps 仍给出部分行就应保留。
    exit 1;;
esac
`

function fixture(t) {
  const prefix = resolve(tmpdir(), 'dsh-gpu-top-script-')
  const dir = mkdtempSync(prefix)
  assert.ok(dir.startsWith(prefix) && dir.length > prefix.length)
  t.after(() => rmSync(dir, { recursive: true }))
  for (const program of ['date', 'hostname', 'getconf', 'sleep', 'who', 'nvidia-smi', 'ps']) {
    writeFileSync(join(dir, program), fake, { mode: 0o700 })
  }
  return {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir },
    calls: () => readFileSync(join(dir, 'calls'), 'utf8').trimEnd().split('\n')
  }
}

function parseFrames(text) {
  const parts = text.split(/^__DSH_END__\n/gm)
  assert.equal(parts.pop(), '', '没有末尾分隔行或帧外输出')
  return parts.map(part => {
    const blocks = part.split(/^__DSH_([A-Z_]+)__\n/gm)
    assert.equal(blocks.shift(), '')
    const frame = new Map()
    while (blocks.length) {
      const [marker, value] = blocks.splice(0, 2)
      assert.ok(!frame.has(marker), `重复的节：${marker}`)
      frame.set(marker, value)
    }
    assert.deepEqual([...frame.keys()].map(key => key.replace(/^(GPU|APPS)_ERROR$/, '$1')), SECTIONS)
    return frame
  })
}

test('连续采样：缓存、计时、数字 PID、失败与分隔行隔离', t => {
  const { env, calls } = fixture(t)
  const result = spawnSync('sh', ['-c', remoteCommand(true)], {
    env, input: 'not-sample\n\nsample \n' + 'sample\n'.repeat(8), encoding: 'utf8', timeout: 5000
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0)
  assert.equal(result.stderr, '')
  assert.doesNotMatch(result.stdout, /raw (GPU|APPS|who)|injected/)
  const frames = parseFrames(result.stdout)
  assert.equal(frames.length, 8)
  assert.equal(frames[0].get('GPU'), gpu + '\n')
  assert.match(frames[0].get('APPS'), /0042, \/bin\/app,with,commas, 12/)
  assert.match(frames[0].get('PS'), /^42 alice 20 1024 \/bin\/app --loaded-at=1\n43 bob 10 2000/m)
  assert.equal(frames[0].get('PS').match(/^43 bob 10 2000 (.+)$/m)?.[1].length, 400)
  assert.match(frames[1].get('PS'), /^42 alice 21 1024 .*--loaded-at=1$/m)
  assert.match(frames[2].get('PS'), /^42 alice 20 1024 .*--loaded-at=3$/m)
  assert.match(frames[3].get('PS'), /^42 alice 23 1024 .*--loaded-at=3$/m)
  assert.match(frames[4].get('PS'), /^42 alice 20 1024 .*--loaded-at=5$/m)
  assert.equal(frames[3].get('GPU_ERROR'), '')
  assert.equal(frames[5].get('APPS_ERROR'), '')
  assert.equal(frames[5].get('PS'), '')
  assert.match(frames[6].get('PS'), /^42 alice 20 1024 .*--loaded-at=7$/m)

  const ages = [0, 1, 2, 5, 9, undefined, undefined, 0]
  const times = [100, 101, 102, 105, 109, 110, 111, 162]
  let lastCpu
  let baseUptime
  for (const [i, frame] of frames.entries()) {
    assert.equal(frame.get('NAMES'), '0, Mock GPU, Display Name\n')
    assert.match(frame.get('VERSION'), /^KMD version : 580\.2$/m)
    const sys = frame.get('SYSTEM')
    assert.match(sys, /^host\tmock-linux\n/)
    assert.match(sys, /^mem\t\d+\t\d+$/m)
    assert.match(sys, /^cores\t128$/m)
    const uptime = Number(sys.match(/^uptime\t(\d+(?:\.\d+)?)$/m)?.[1])
    baseUptime ??= uptime
    assert.equal(uptime, baseUptime + times[i] - times[0])
    const cpu = sys.match(/^cpu\s+\d+(?:\s+\d+){7,}$/gm)
    assert.equal(cpu?.length, 2)
    if (lastCpu) assert.equal(cpu[0], lastCpu)
    lastCpu = cpu[1]
    if (ages[i] === undefined) assert.doesNotMatch(sys, /^users-ok\b|^user\t/m)
    else {
      assert.match(sys, new RegExp(`^users-ok\\t${ages[i]}$`, 'm'))
      assert.match(sys, /^user\talice\tpts\/7\t2026-01-01 12:00\t\(mock\)$/m)
    }
  }
  const log = calls()
  assert.deepEqual(log.filter(x => x.startsWith('ps ')), [
    'ps 1 -p 42 43 -o pid=,user:64=,etimes=,rss=,args= --cols 1024',
    ...[3, 5, 7, 8].map(i => `ps ${i} -p 42 -o pid=,user:64=,etimes=,rss=,args= --cols 1024`)
  ])
  assert.deepEqual(log.filter(x => x.startsWith('sleep ')), ['sleep 1 0.120'])
  assert.deepEqual(log.filter(x => x.startsWith('who ')).map(x => x.trim()), ['who 1', 'who 6', 'who 8'])
  assert.equal(log.filter(x => x.startsWith('hostname ')).length, 1)
  assert.equal(log.filter(x => x.startsWith('getconf ')).length, 1)
  assert.equal(log.filter(x => x.includes('--query-gpu=index,name')).length, 2)
  assert.equal(log.filter(x => x.includes('--version')).length, 2)
})

test('关掉进程时仍给空节；写完 sample 后 EOF 可完成单次快照', t => {
  const { env, calls } = fixture(t)
  const result = spawnSync('sh', ['-c', remoteCommand(false)], {
    env, input: 'sample\n', encoding: 'utf8', timeout: 5000
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0)
  const [frame, extra] = parseFrames(result.stdout)
  assert.equal(extra, undefined)
  assert.equal(frame.get('APPS'), '')
  assert.equal(frame.get('PS'), '')
  assert.ok(!calls().some(x => x.startsWith('ps ') || x.includes('--query-compute-apps')))
})

test('未关闭 stdin 也收到完整首帧，同一进程继续采第二帧', { timeout: 5000 }, async t => {
  const { env } = fixture(t)
  const child = spawn('sh', ['-c', remoteCommand(false)], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => { if (child.exitCode === null) child.kill() })
  const exited = once(child, 'close')
  const frames = []
  let text = ''
  child.stdout.setEncoding('utf8').on('data', data => {
    text += data
    if (!text.endsWith('__DSH_END__\n')) return
    frames.push(...parseFrames(text))
    text = ''
    if (frames.length === 1) child.stdin.write('sample\n')
    else child.stdin.end()
  })
  child.stdin.write('sample\n')
  assert.deepEqual(await exited, [0, null])
  assert.equal(frames.length, 2)
  assert.equal(text, '')
})
