# dsh-gpu-top — an nvitop-style GPU monitor tab in the DSH sidebar

Once installed, the DSH web UI's right sidebar grows a **GPU** card on its start page.
Opening it shows a live panel: per-GPU utilization, VRAM, temperature, power and fan,
plus the processes currently holding VRAM.

GPU numbers come straight from `nvidia-smi` (with `ps` for the process owner and full command
line); whole-machine numbers (CPU, memory, uptime, the account dsh runs as, and who is logged in)
come from Node's built-in `node:os` plus, on Linux only, one read of the login-records file.
Local mode uses no extra processes, no extra dependencies, and does not need `nvitop` — the same code path
covers Linux, macOS and Windows. Selecting an SSH host runs fixed read-only `ssh` commands through that host's
config. When no NVIDIA driver or no `nvidia-smi` is present, the panel
explains why instead of erroring.

## What the panel shows

- Header: status dot, pause/resume, refresh interval (0.5s/1s/2s/5s/10s), sort order
  (index / VRAM / utilization), process-table toggle, **Minimal toggle**, driver + CUDA version, last sample time.
- **Minimal toggle** (off by default): keeps CPU, memory and GPU utilization visible while hiding
  VRAM, temperature, power, GPU sparklines and driver / CUDA / last-sample text. On SSH hosts the
  Processes toggle still controls the table. Locally, Minimal hides the table without changing its
  saved setting. The `up … · online N users: …` line still shows.
  (It lives in the CPU card's small print now.)
  This switch is stored **per surface**: one for the right-side tab, one for the bottom bar, so they
  remember independently; every other switch stays shared globally.
- **Auto open**: the **Auto open for new conversations** checkbox is on by default. When it is on, the GPU
  tab opens automatically the first time each conversation is entered; closing it manually does not make it
  pop open again in that conversation. The first-open record is per conversation, and turning the checkbox off
  stops automatic opening for new conversations.
- **SSH hosts**: the host selector reads `Host` aliases from the host machine's `~/.ssh/config` (wildcards are
  ignored), and GitHub/GitLab/Bitbucket/Codeberg/Gitee hosting aliases are excluded. Selecting an alias reuses its configured `IdentityFile` and runs only
  fixed read-only commands for remote GPU, hostname, CPU count and utilization, memory, uptime, logged-in users and GPU-process data. Linux CPU utilization uses two closely spaced `/proc/stat` samples; unavailable readings show as “—”, not 0%. Private-key contents
  are never shown or returned, and remote process killing is disabled. Connection failures, unknown aliases and
  missing `nvidia-smi` are reported in the panel; local monitoring remains available.
- **CPU and memory are cards too, wrapping in the same row as the GPU cards** (since 0.8.1 the layout
  is flexbox: each card starts at 200px, **320px when it carries a process table**, and the cards in a
  row grow to fill the remaining width — **no empty block left on the right**; a 433px-wide bottom bar
  still shows two columns, a 1669px tab fits six across). The CPU card holds one aggregate
  CPU bar (**not split per core**), with small print like `16 cores · load 1.20 / 1.00 / 0.80 ·
  up 3d 4h · online 3 users: zhangjun, huangmingde, wangdongzhihan`; the memory card holds
  used/total with available RAM in the small print. The "online" part is **who is logged in to this
  host** (not "who is using dsh"): at most 4 names inline,
  longer lists collapse to "… 6 total"; hovering a name shows one line per session —
  `pts/9 · from 10.85.35.13 · Dec 22 21:56 · idle ~26 min`. When login records cannot be read
  (non-Linux, no permission) that slot falls back to `run as zhangjun` and is never left empty.
  Hovering a system card shows `platform arch hostname`. Both
  system meters carry sparklines. On Windows there is no load-average semantics, so that part is simply
  omitted.
- One card per GPU: utilization, VRAM used/total, temperature and power rows, each with a meter bar
  and — in cards wider than 280px — an nvitop-style sparkline (last 60 samples). Fields the driver
  reports as `[N/A]` render as `—`.
- Process table: PID, user, VRAM, process name (hover for the full command line), runtime,
  sorted by VRAM, capped at 30 rows per GPU by default.
  The **user column is shown even in narrow panels** (such as the bottom bar). **Columns size to
  their content** (no fixed widths): short columns (PID, VRAM) shrink, while
  process and user names get caps (~22ch / ~14ch, tighter in narrow cards), truncated with an
  ellipsis and the full text on hover; a missing user renders as `—`. When a card is too narrow for
  the whole table (<360px) the **runtime column drops out first** and its value moves into the row's
  hover text; if it still does not fit, **the process block scrolls sideways on its own** instead of
  bursting the card or clipping content, while the **Kill column stays pinned to the right edge** — you
  can click it without scrolling first.
- **The rows inside a card size to their content too** (0.8.1): labels and values are never pinned to
  fixed widths, and **the meter bar takes all the remaining width** (measured: 124–136px wide in a
  433px panel, 188–200px in a 1669px tab; it used to be 24–53px). **The bar is shown in every mode and
  at every width** (since 0.8.2, restored in detailed mode at the user's request); cards wider than
  280px additionally show a sparkline **after** the bar (fixed 56px), and narrower cards drop only the
  sparkline — a row never ends up as "just a number".
- **Kill** button: clicking turns the row into an inline confirmation first
  (SIGTERM or SIGKILL). Only processes the current user may signal can be killed;
  anything else reports the reason (for example an EUID mismatch on a root-owned process).
- **Bottom bar**: when `dsh-better-sidebar` is installed, the plugin additionally registers a
  bottom-bar-only tab type (`bottomOnly: true`) in that plugin's own registry, so the empty bottom
  bar offers a "GPU monitor" card and clicking it places the panel in the bar (the bar is at least
  120px tall and resizable; the panel scrolls inside itself). Without that plugin nothing happens —
  no error, no registration — and the right-column tab is unaffected. When both places are visible,
  each runs its own poll, gated by its own visibility.

Polling stops when the panel is hidden. Local collection uses a 700 ms cache.

### Remote connections (0.10.0)

- Configure system OpenSSH for the account running DSH (`%USERPROFILE%\.ssh\config` on Windows). Verify the host key and check that `ssh -o BatchMode=yes ALIAS nvidia-smi` works without prompts. The target is a Linux host with NVIDIA drivers and standard system utilities; no remote service is installed.
- Each DSH host instance normally keeps one connection per alias. Panels share in-flight samples and cache them according to the fastest active polling interval. No requests means no sampling; idle links close after about 30 seconds. Changes to the main config file invalidate connections and snapshots on the next access. Aliases declared only in `Include` files are not listed.
- CPU uses a 120 ms baseline on the first frame, then consecutive readings. Only GPU PIDs are queried: process details refresh on PID changes or every 5 seconds, logins every 10 seconds, GPU models and driver/CUDA versions every 60 seconds. Uptime and process ages advance between checks.
- Failures mark old readings as stale. Retries back off through 1, 2, 4, 8, 15 and 30 seconds. If stdin closes or the first sample times out, a combined one-shot command can take over; persistent mode is probed again after about a minute. SSH authentication and host key checks remain in effect.

### Display refinements (0.10.1)

- Cards line up at the top of their row: shorter cards (CPU / memory) are no longer stretched to the height of a tall card with a process table, so no dead space is left inside them.
- Process tables stay compact on wide cards: the process-name column absorbs the extra width, PID / VRAM / uptime headers sit right-aligned over their numbers, and process names can show up to 44 characters there.
- The status dot carries a hover tooltip naming the offending cards, metrics and current values (e.g. "Over limit: #3 VRAM 23 / 23.99 GB (96%)"), following the interface language.

### Card width cap (0.10.2)

- Cards stop growing at 560px wide (still never wider than the panel). Wrapping rules are unchanged, so a very wide panel now shows several moderate-width cards side by side instead of one huge stretched card; the last row may leave blank space on the right (user's call on 2027-01-02, superseding the 0.8.1 "fill every row edge to edge" rule).

## Install (pick exactly one)

Use `github:zhangjun1996/dsh-gpu-top#v0.10.2` in the plugin manager instead of a manual copy.
Supported dsh versions: `>=0.2.2-rc.5 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0` (declared in `package.json` under `engines.dsh`, so an
incompatible runtime skips the bundle instead of half-running it). The login gate on all four routes
follows the runtime: on 0.2.x the plugin calls `connection.requestRejection(req)` itself to check
Host/Origin and the login session; **on 0.3.x that method no longer exists**, so the plugin registers
the routes with `auth: "required"` and the platform performs the check (it defaults to `required`
anyway). On a profile that offers neither, both routes answer "refused" rather than running unguarded.

**A — manual mount, no pnpm** (what this machine uses):

```
bash <workspace>/install-gpu-top.sh apply
bash <workspace>/install-gpu-top.sh --check
bash <workspace>/install-gpu-top.sh --rollback
```

It copies the package into the profile's `node_modules/dsh-gpu-top` and appends a marked
plugin row to the profile's own `cordis.patch.yml` (backup kept alongside). The host's
`dsh-hmr` watches that file and hot-loads the new row; a browser refresh picks up the
client half (a PWA install must be fully quit and reopened).

**B — install from npm (the only variant with working update checks)**: this package is published as
the npm package **`dsh-gpu-top`**; install it by name from the Web Plugins page, or through
`plugin_manager` → `install_bundle` with target `dsh-gpu-top`. `dsh.bundle.patch` inserts the row at
boot. A and B must not both be used — the same id would be inserted twice.

Why a git-installed copy never reports an update: DSH asks the package manager
(`pnpm view <name> versions time dist-tags`) and only lists versions **greater than the installed
one**. The source is explicit about the other two cases — a git source "lists no versions"
(`installed from Git, which lists no versions`), and a hand-copied directory is not a profile
dependency at all.

| How it was installed | Update check | How to update |
|---|---|---|
| from npm, by name | **works** | press Update in the Plugins page, or ask the agent to upgrade |
| from a git URL (`github:` shorthand included) | never | uninstall, install by name from npm; or `git pull` + re-run the mount script |
| hand-copied directory | never | re-run the mount script's `apply` |

To switch a machine that was installed from git: uninstall it first (that removes the row it
inserted), then install `dsh-gpu-top` by name and reload the browser. From then on every new version
number the author publishes shows up as an available update.

pnpm-based installs re-align the profile's dependencies, which has previously overwritten
hand-patched plugin files in this profile; that is why route A is the default here.

## How code changes take effect

- **The patch row changed** (added/removed): `dsh-hmr` hot-loads the row; no dsh-web restart needed.
- **`lib/index.js` changed**: the module is already imported in the running process, so syncing the
  file is not enough. Two ways to re-instantiate the row, try in order:
  1. Toggle `dsh-gpu-top` off and on in the plugin manager (equivalently `plugin_manager set_plugin
     include:dsh-gpu-top enabled=false`, then `true`). **Caveat**: when the row is registered through
     `- insert:`, the manager answers `unaddressable` ("no unique patch target") — use step 2 instead.
  2. Edit my marked block in the patch file (for example change one comment line under
     `# >>> dsh-gpu-top mount`); `dsh-hmr` reloads the row. Verified live this way, and
     `systemctl --user restart dsh-web.service` — which would kill running sessions — is not required.
     Back the patch file up first, and keep the markers around only your own rows.
- **`lib/client.js` changed**: **force-refresh** the browser (Ctrl+Shift+R / Cmd+Shift+R). A plain
  refresh was observed serving the cached old UI file, which looks like "the server is new but the new
  fields never appear". An installed PWA must be fully quit and reopened.
- From the command line `curl` only ever gets 401 (the routes have a login gate), so the final check
  has to happen in the browser.

## Options

Set them on the plugin row in the profile's `cordis.patch.yml` (an id-targeted patch
replaces the whole config, so restate every field you want to keep):

```yaml
- id: dsh-gpu-top
  config:
    pollMs: 1000
    showProcesses: true
    maxProcesses: 30
    allowKill: false
    nvidiaSmiPath: nvidia-smi
    smiTimeoutMs: 4000
```

In-panel choices (interval, pause, sort, table toggle) persist in `localStorage`
under `dsh-gpu-top:prefs`.

## Routes

- `GET /dsh-gpu-top/snapshot` — one snapshot (700 ms cache; failures return `ok:false` + reason, re-probed after 5 minutes)
- `POST /dsh-gpu-top/kill` — `{pid, signal:"term"|"kill"}`; a pid is accepted only if it appears in the latest local snapshot's process list
- `GET /dsh-gpu-top/hosts` — allowed SSH `Host` aliases; private keys and raw config are never returned
- `GET /dsh-gpu-top/remote-snapshot?host=<alias>&pollMs=1000` — read-only; interval optional. `stale:true` marks old readings, `retryAfterMs` gives the retry delay, `processesUnavailable:true` distinguishes an unavailable list from an idle GPU.

### Access control (important)

All four routes first pass DSH's own gate, `ctx.connection.requestRejection(req)` — the same one
`dsh-better-sidebar` uses for `/sidebar/api/*` — which applies Host/Origin checks plus browser
session authentication and answers 401/403 otherwise. This is not optional: on this machine Caddy
reverse-proxies the public `:3080` listener straight to dsh web, so without the gate anyone could
read the GPU topology and process names/pids/command lines while logged out, and send SIGTERM to
the local user's GPU processes. Ordinary in-page `fetch` carries dsh's session cookie, so the
sidebar tab keeps working; a bare `curl` gets 401, which is expected.

Killing additionally requires the pid to be present in the latest snapshot; `allowKill: false`
disables the endpoint entirely.

## Snapshot fields (hard contract between the two halves — change one side, change the other)

Top level: `ok` / `backend` / `driver` / `cuda` / `ts` / `system{}` / `gpus[]` /
`config{pollMs,showProcesses,allowKill,maxProcesses}`; on failure: `ok:false` + `reason` + `ts`
(the HTTP status stays 200).

`system{}` describes the whole machine (not per core; Node's built-in `node:os`, **no subprocesses**,
so one code path covers Linux/macOS/Windows; the single exception is the login list, which reads one
login-records file on Linux): `cpuPct`
(0..100, the delta between two consecutive `os.cpus()` tick samples) `cpuCores` `load1` `load5`
`load15` (on Windows `os.loadavg()` is always 0, so these three are `null` under win32) `memTotalMiB`
`memUsedMiB` (= total − avail) `memAvailMiB` (= `os.freemem()`; on Linux this measured identical to
`MemAvailable` in `/proc/meminfo`) `uptimeS` `bootAtMs` `user` (`os.userInfo().username`) `platform`
`arch` `hostname` `users` (sessions currently logged in to this host, or `null`) `usersAtMs` (when that
list was sampled — up to 5s older than `ts`) `usersTruncated` (the list was cut at 32 sessions).

`users[]` per session: `user` `tty` `from` (an IP, or a client string such as `tmux(428099).%3`)
`loginAtMs` `idleS` (approximate idle seconds). This data exists on Linux only (macOS keeps utmpx with
different offsets and values; Windows has no such file) — unreadable means `users:null`, and the UI
then falls back to `run as …`, which is a different state from "data available, nobody logged in"
(empty array). The list has its own **5s cache**, so a 0.5s poll never hits the disk every round.
Idle comes from the terminal device's access time, which `relatime` only keeps to hour precision —
hence the "~". **People using dsh through the browser are not in this list**; it counts SSH/terminal
logins only. **There is no swap field**: `node:os` offers none, and we would rather show
nothing than keep a platform-specific side path. Any unreadable field is `null`; if
`os.userInfo()` throws only `user` becomes `null`. **Failure payloads (`ok:false`) also carry
`system`**, and the UI draws the system strip above the error note — so CPU and memory stay visible
even if the driver is broken. Snapshots with no `system` key at all must still render.

Each entry in `gpus[]`: `index` `name` `uuid` `utilPct` `memUtilPct` `memUsedMiB` `memFreeMiB`
`memTotalMiB` `tempC` `memTempC` `powerW` `powerLimitW` `fanPct` `clockSm` `clockMaxSm` `pstate`
`processes[]`.

Each entry in `processes[]`: `pid` `user` `name` (basename) `cmdline` (truncated to 400 chars)
`rssMiB` `uptimeS` `memMiB`.

Anything the driver reports as `N/A` / `[N/A]` becomes `null`, which the UI renders as `—`; the payload
never contains `NaN` or `undefined`.

## Self-checks

```
node selfcheck.mjs          # host half: real nvidia-smi, cache, bounded exit, kill guard
node selfcheck-client.mjs   # client half: registration args, static render, pure helpers, URL prefix
node --test selfcheck-pool.mjs selfcheck-script.mjs
node selfcheck-ssh.mjs gpu-a  # optional live alias, requires React + react-dom; CHECK_IDLE=1 tests idle shutdown
```

Host checks include an injected fake `sysInfo` + fake platform to walk the
win32 and darwin paths, a static rule that `/proc` literals must be absent, and `userInfo()` throwing
so only `user` goes null; 45 of them cover the login list — generated utmp fixtures for the field
offsets, non-login record filtering, a ragged tail, `tv_sec = 0`, both time layouts, the 32-session cut,
"empty file" vs "cannot read", the 5s cache reading the file once, plus a line-by-line cross-check
against `who`. The client selects tests based on React availability and labels unused checks SKIP. Every `*Assertions` function
must actually be called, and a commented-out call does not count.

## Known limits

- NVIDIA only (via `nvidia-smi`).
- The login list is Linux-only (`/run/utmp`, fallback `/var/run/utmp`): on macOS/Windows it is not read
  and the UI shows `run as …` instead; capped at 32 sessions; `idleS` precision is limited by `relatime`;
  tmux/screen-derived sessions carry no login time in the records, so that part stays blank.
- Whole-machine metrics use only `node:os`, so: **no swap numbers at all** (nothing to show rather than
  a platform-specific side path); **Windows has no load-average semantics** (`os.loadavg()` is always
  0, and the UI omits that part instead of showing a fake 0); the wording follows the host locale, and
  when the locale is missing the machine block falls back to English (same switch as everything else).
- A process holding VRAM on several GPUs is listed once per GPU, matching `nvidia-smi`.
- Kill sends a signal to that single pid only; no process-group termination.
