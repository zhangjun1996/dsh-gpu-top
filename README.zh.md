# dsh-gpu-top — DSH 侧边栏里的 GPU 监控页签（nvitop 风格）

装好后，DSH 网页右侧边栏的首页会多一张「GPU 监控」卡片，点开是一张实时刷新的面板：
每张显卡的利用率、显存、温度、功耗、风扇，加上「谁在占显存」的进程列表。

本机显卡数据只来自 `nvidia-smi`（外加 `ps` 补进程用户与完整命令行），整机数据来自 Node 内置的
`node:os`（CPU、内存、开机时长、跑 dsh 的账号），另外在 Linux 上多读一次登录记录文件
（谁登录在这台机器上）；本机模式不需要额外进程、不需要装额外依赖，也不需要 nvitop。选择 SSH 主机后，
会按 SSH 配置通过只读 `ssh` 命令采集远程状态。
Linux/macOS/Windows 走同一份代码。没有 NVIDIA 驱动或找不到 `nvidia-smi` 时，面板会显示原因，不会报错弹窗。

## 面板里有什么

- 顶部：状态点（绿/黄/红/灰）、暂停/继续、刷新间隔（0.5s/1s/2s/5s/10s）、
  排序（卡号 / 显存 / 利用率）、进程表开关、**精简开关**、驱动与 CUDA 版本、最后采样时间。
- **精简开关**（默认关）：保留 CPU、内存和各卡利用率，收起温度、功耗、显存、GPU 曲线及驱动 / CUDA / 最后采样时间。
  远程主机仍按「进程表」开关显示进程；本机精简时暂时收起进程表，不改原设置。CPU 卡仍显示开机时长和在线人数。
  这个开关**按位置各存一份**：右侧页签一份、底栏一份，互不影响；
  其余开关（暂停、刷新间隔、排序、进程表）仍是全局共享。
- **默认打开**：顶部的「切换对话时自动打开」开关默认打开。打开后，每个对话第一次进入时会自动打开
  「GPU 监控」页签；同一个对话之后手动关掉不会反复弹出。这个记录按对话保存，开关关掉后不会再为新对话自动打开。
- **SSH 主机**：顶部主机下拉框会读取主机端 `~/.ssh/config` 的 `Host` 别名（过滤通配符），例如 `gpu-a`、
  `gpu-b`。GitHub、GitLab、Bitbucket、Codeberg、Gitee 这类代码托管 Host 会自动过滤。选择后，插件通过该别名使用对应的 `IdentityFile`，只执行固定的只读命令采集远程 GPU、主机名、
  CPU 核数和使用率、内存、开机时长、登录用户和 GPU 进程。Linux 的 CPU 使用率来自两次短间隔的 `/proc/stat` 读数，无法计算时显示「—」而不是 0%。不会读取或显示私钥内容，也不会开放远程结束进程。SSH 连接失败、Host 不存在
  或远端没有 `nvidia-smi` 时，页面显示原因并保留本机模式。
- **CPU、内存各是一张卡，和显卡卡排在同一排里自动换行**（0.8.1 起改成弹性排布：卡片基准宽 200px，
  **带进程表的卡基准 320px**，同一行的卡自动长满剩余宽度，**右侧不会留一整块空白**；
  433px 宽的底栏仍是两列，1669px 的页签一行排开 6 张）。CPU 卡是一条整机总条
  （**不按核拆分**），小字一行 `16 核 · 负载 1.20 / 1.00 / 0.80 · 已开机 3 天 4 小时 ·
  在线 3 人：zhangjun、huangmingde、wangdongzhihan`；内存卡是 used/total，小字显示可用内存。
  「在线 …」是**当前登录在这台主机上的用户**（不是「谁在用 dsh」）：行内最多列 4 个名字，
  多了收成「…等 N 人」；鼠标悬停在名字上可逐会话看
  `终端名 · 来源地址 · 登录时间 · 大约闲置多久`。读不到登录记录（非 Linux、没权限）时
  这一格退回 `运行账号 zhangjun`，绝不会空着。悬停系统卡可看 `平台 架构 主机名`。
  两张系统卡的仪表都带迷你历史曲线。Windows 下没有负载语义就不显示那项。
- 每张卡一块：利用率、显存 used/total、温度、功耗四行仪表，每行都有进度条；卡片够宽（>280px）时
  条后面还带一条 nvitop 式迷你历史曲线（保留最近 60 个点）。取不到的字段（比如某些卡的风扇、
  显存温度）显示 `—`。
- 进程表：PID、用户、显存占用、进程名（悬停看完整命令行）、运行时长，按显存降序，默认最多 30 行。
  **窄面板（比如底栏那种）里「用户」列也照常显示**。**列宽按内容自适应**（不再定宽）：
  PID、显存这些短列自然收窄，进程名与用户名给上限（约 22 字符 / 14 字符，窄卡内更严），
  超限省略号截断、悬停看全名；用户名取不到时那一格是 `—`。
  卡太窄装不下整张表时（<360px）**「运行时长」这一列先收起**，时长改在悬停该行的提示里给出；
  还是装不下就让**进程块自己横向滚动**（不会把卡片撑破、也不会切掉内容），
  而**「结束」那一列始终贴在右侧不滚走**——不用先横向滚动就能点得到。
- **卡内每行的宽度也按内容排**（0.8.1）：标签与数值都不钉死宽度，**进度条吃掉剩下的全部宽度**
  （实测：433px 面板里条宽 124–136px，1669px 页签里 188–200px；改前只有 24–53px）。
  **进度条任何模式、任何宽度都显示**（0.8.2 起，按用户要求把详细模式里的条加回来）；
  卡片够宽（>280px）时**在条之后再多一条迷你曲线**（曲线恒 56px），卡片窄到 ≤280px 时只收起曲线、
  条始终留着——一行永远不会「只剩数字」。
- 「结束」按钮：点一下先在原地弹确认条，选「结束」（SIGTERM）或「强制」（SIGKILL）才会发信号；
  只能结束当前用户有权结束的进程，杀不掉会写清原因（例如进程属 root）。

- **底栏**：装了 `dsh-better-sidebar` 时，本插件额外往它的注册表里注册一个「只进底栏」的面板类型
  （`bottomOnly: true`）。于是底栏空着时那排卡片里会出现「GPU 监控」，点一下就把它放进底栏
  （底栏最低 120px、可拖动高度，面板在自己内部滚动）。没装那个插件时这段完全不发生
  ——不报错、不注册，右侧页签照旧。两边同时可见时各有自己的轮询（各自按可见性门控）。

切走或收起页签后停止轮询。本机采集缓存 700ms，远程按下列规则共享。

### 远程连接（0.10.0）

- 在运行 DSH 的账号下配置系统 OpenSSH（Windows：`%USERPROFILE%\.ssh\config`）。先核对主机指纹并确保 `ssh -o BatchMode=yes 别名 nvidia-smi` 不用交互即可成功。目标为装有 NVIDIA 驱动和常用系统工具的 Linux 主机，不需要安装远程服务。
- 同一 DSH 宿主内，每个 SSH 别名正常只保持一条连接。按最近活跃面板的最快刷新档位共享结果；没有请求就不采样，空闲约 30 秒关闭。主配置文件变化后下一次访问会清除连接和快照；`Include` 中的别名不会单独列出。
- CPU 首帧间隔 120ms 读两次，以后使用相邻两帧。只查询 GPU 进程的 PID，进程集合变化或每 5 秒补查详情；在线名单约 10 秒、显卡型号和驱动/CUDA 版本约 60 秒更新。开机时长和进程时长在两次查询间推算。
- 失败时标明旧数据已过期，按 1、2、4、8、15、30 秒逐步延长重试间隔。若标准输入被关闭或首帧超时，会尝试单次合并查询，约一分钟后再探测长连接。不会放宽 SSH 身份或主机密钥校验。

### 显示精修（0.10.1）

- 同一行的卡片顶部对齐：CPU / 内存这类矮卡不再被同行带进程表的高卡纵向拉伸出卡内空白。
- 宽卡里的进程表保持紧凑：富余宽度全部由进程名列吸收，PID / 显存 / 运行时长表头与右对齐的数值同边，宽卡里进程名最长可展示 44 个字符。
- 状态点悬停有说明：写清越线或接近阈值的卡号、指标和当前值（如「异常：#3 显存 23 / 23.99 GB（96%）」），中英文随界面语言。

### 卡片宽度上限（0.10.2）

- 卡片最长长到 560px 就停（仍旧不会宽过面板本身）。换行规则不变：超宽面板里现在是几张适中宽度的卡并排，而不是一张被撑爆的巨型卡；最后一行右侧允许留白（2027-01-02 用户定案，取代 0.8.1「每行必须长满不留空档」的旧规矩）。

## 挂载方式（二选一）

可在插件管理器中安装 `github:zhangjun1996/dsh-gpu-top#v0.10.2`，不要同时手工挂载。声明的 DSH 版本：`>=0.2.2-rc.5 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`。
四条路由的登录校验口径随版本不同：0.2.x 上由插件自己调 `connection.requestRejection(req)` 校验来源与登录；
**0.3.x 起这个方法已经没有了**，插件改成注册路由时显式带 `auth: "required"`，登录校验由平台做（0.3.x 里不写也默认 required）。
两者都没有时，所有路由一律拒绝。

### A. 手工挂载（本机现在用的方式，不跑 pnpm）

```
bash /home/zhangjun/Documents/deepseek-harness/default-workspace/install-gpu-top.sh apply
bash /home/zhangjun/Documents/deepseek-harness/default-workspace/install-gpu-top.sh --check
bash /home/zhangjun/Documents/deepseek-harness/default-workspace/install-gpu-top.sh --rollback
```

它只做两件事：把包目录拷到 profile 的 `node_modules/dsh-gpu-top`，再在 profile 自己的
`cordis.patch.yml` 末尾加一段插件行（有标记注释，删除时按标记整段去掉，改前留 `.bak-gpu-top-*` 备份）。
宿主的 `dsh-hmr` 会监听那个补丁文件并热加载新插件行，浏览器刷新即可拿到客户端半
（装机版 PWA 需要完全退出再打开）。

之所以默认走这条路：`dsh plugin add` / 插件开关会触发 profile 的依赖对齐（pnpm），
有实测记录会把别处手工改过的插件文件覆盖回注册表版本。
另外注意：将来在这个 profile 里跑 pnpm 装别的东西，有把这个手工拷进去的目录清掉的可能，
重跑一次 `apply` 就恢复。

### B. 从 npm 正式安装（想要「检查更新」就用这种）

本包发布为 npm 包 **`dsh-gpu-top`**（版本号就是更新的依据）。在 DSH 网页的「插件」页里按名字装，
或让智能体用 `plugin_manager` 的 `install_bundle`、target 填 `dsh-gpu-top`。
`package.json` 里已声明 `dsh.bundle.patch: ./cordis.patch.yml`，启动时由它插入插件行。
**A 和 B 只能用一种**，两边同时插入同一个 id 会冲突。

#### 为什么用 git 地址装的从来提示不了更新

DSH 的「检查更新」只问包管理器（`pnpm view <包名> versions time dist-tags`），
并且只列出**版本号大于已装版本**的候选。源码里对另外两种来源写得很明确：
git 来源「不列版本」（`installed from Git, which lists no versions`）；
手工拷进 `node_modules` 的根本不算「这个 profile 里装的第三方包」。

| 安装方式 | 会提示更新吗 | 怎么更新 |
|---|---|---|
| 从 npm 按名字装 | **会** | 插件页点「更新」，或让智能体升级到新版本号 |
| git 地址装（`github:` 简写也算） | 不会 | 卸载后按名字从 npm 重装；或手动 `git pull` 后重跑挂载脚本 |
| 手工拷目录 | 不会 | 重跑挂载脚本的 `apply` |

把一台已经在用 git 安装的机器切过来：先卸载旧的（会撤掉它插入的插件行），
再按名字安装 `dsh-gpu-top`，刷新浏览器。之后作者每发布一个新版本号，
这边就能在插件页看到「有更新」。

## 改了代码之后怎么生效

- **补丁行变了**（加/删这一行）：`dsh-hmr` 会热加载整行，不用重启 dsh-web。实测加行后几秒内
  `GET /dsh-gpu-top/snapshot` 就返回 200。
- **包里的 `lib/index.js` 变了**：进程里已经 import 过的模块不会自动换，只同步文件是不够的
  （实测：拷好新文件后 curl 仍是旧行为）。两种让它重新实例化的办法，按顺序试：
  1. 在插件管理里把 `dsh-gpu-top` 关掉再打开（命令行等价：`plugin_manager` 对 `include:dsh-gpu-top`
     先 `enabled=false` 再 `true`）。**注意**：这一行如果是用 `- insert:` 登记的，管理器会回
     `unaddressable`（"no unique patch target"），此时走第 2 条。
  2. 改补丁文件里我那段标记块（比如在 `# >>> dsh-gpu-top mount` 下面改一行注释），`dsh-hmr` 会重新
     加载整行。实测这样就换成了新代码，**不需要** `systemctl --user restart dsh-web.service`
     （那会打断正在跑的会话）。改补丁文件前先备份，标记块只圈自己的行，别把别人插的行圈进来。
- **`lib/client.js` 变了**：浏览器要**强制刷新**（Ctrl+Shift+R / Cmd+Shift+R）。实测普通刷新会用缓存里
  的旧界面文件，表现就是「服务端已经是新的、界面上却看不到新字段」；装成 PWA 的窗口要完全退出再打开。
- 从命令行 `curl` 只能拿到 401（路由有登录闸门），所以最终确认要在浏览器里看。

## 可选配置

写在 profile 的 `cordis.patch.yml` 里（`id` 定向补丁会替换整个 config，想保留的字段要全部重述一遍）：

```yaml
- id: dsh-gpu-top
  config:
    pollMs: 1000        # 客户端默认刷新间隔（下限 400）
    showProcesses: true # 是否采集并显示进程
    maxProcesses: 30    # 每张卡最多列多少个进程
    allowKill: false    # 关掉「结束」按钮（默认允许）
    nvidiaSmiPath: nvidia-smi
    smiTimeoutMs: 4000
```

面板上的选择（刷新间隔、暂停、排序、进程表开关）记在浏览器 `localStorage` 的
`dsh-gpu-top:prefs` 里，与上面的配置互不干扰。

## 路由

- `GET /dsh-gpu-top/snapshot` — 一份快照（宿主侧缓存 700ms，失败时返回 `ok:false` + 原因，5 分钟后重探）
- `POST /dsh-gpu-top/kill` — `{pid, signal:"term"|"kill"}`；只有出现在最近一次本机快照进程列表里的 pid 才会被接受
- `GET /dsh-gpu-top/hosts` — 读取并返回可选的 SSH `Host` 别名，不返回私钥或原始配置
- `GET /dsh-gpu-top/remote-snapshot?host=<alias>&pollMs=1000` — 只读，刷新间隔可省略。`stale:true` 表示旧数据，`retryAfterMs` 为重试等待毫秒数，`processesUnavailable:true` 表示进程采集失败而非空闲。

### 访问控制（重要）

四条路由开头都过 DSH 自带的来源闸门 `ctx.connection.requestRejection(req)`（与 `dsh-better-sidebar`
的 `/sidebar/api/*` 同一套）：它做 Host/Origin 校验 + 浏览器登录校验，不通过就是 401/403。
**这一点不是可选的**：这台机器的 caddy 把公网 `:3080` 整段反代到 dsh web，
若不加闸门，任何人都能在未登录的情况下读到 GPU 拓扑与进程名/pid/命令行，
并对本机用户的 GPU 进程发 SIGTERM。浏览器里普通 `fetch` 会自动带上 dsh 的登录 cookie，
所以侧边栏页签照常工作；命令行 `curl` 会拿到 401（这是预期的）。

因此自检里用假 `connection` 覆盖两种情形：放行（功能全绿）与拒绝（401，且一次都没走到 `process.kill`）。

杀进程另有第二道闸门：pid 必须出现在最近一次快照的 GPU 进程列表里；
`allowKill: false` 可整条关掉。

### 快照字段（宿主半 ↔ 客户端半的硬契约，改一边必须同步另一边）

顶层：`ok` / `backend` / `driver` / `cuda` / `ts` / `system{}` / `gpus[]` / `config{pollMs,showProcesses,allowKill,maxProcesses}`；
失败时：`ok:false` + `reason` + `ts`（HTTP 仍是 200）。

`system{}` 整机（不拆核，走 Node 内置的 `node:os`，**不起子进程**，所以 Linux/macOS/Windows 一份代码；
唯一例外是登录名单要读一次登录记录文件，见下）：
`cpuPct`（0..100，`os.cpus()` 各核 ticks 相邻两次采样差）`cpuCores` `load1` `load5` `load15`
（Windows 上 `os.loadavg()` 恒为 0，因此这三项在 win32 下置 `null`）`memTotalMiB` `memUsedMiB`（= total − avail）
`memAvailMiB`（= `os.freemem()`；Linux 上实测等于 `/proc/meminfo` 的 `MemAvailable`）
`uptimeS` `bootAtMs`（开机时刻）`user`（`os.userInfo().username`，**跑 dsh 的那个账号**）`platform` `arch` `hostname`
`users`（当前登录在这台主机上的会话数组，或 `null`）`usersAtMs`（名单采集时刻，可能比 `ts` 老最多 5 秒）`usersTruncated`（超过 32 条被截断过）。

`users[]` 每个会话：`user` `tty` `from`（来源：IP，或 `tmux(428099).%3` 这类客户端串）`loginAtMs` `idleS`（大约闲置，秒）。
只有 Linux 有这份数据（macOS 用 utmpx，偏移与取值都不同；Windows 没有这个文件），读不到就 `users:null`——
界面据此退回「运行账号 …」，这与「有数据、当前没人登录」（空数组）是两种状态。名单自己带 **5 秒缓存**，
快照 0.5 秒一轮也不会每轮读盘。闲置取自终端设备文件的访问时间，`relatime` 语义下精度只到小时级，所以界面写「大约」。
**通过浏览器连进 dsh 网页的人不在这份名单里**——这里只算 SSH／终端登录。
**没有交换分区字段**：`node:os` 不提供，宁可不显示也不为它留一条平台专用路。
任一字段读不到就是 `null`；`os.userInfo()` 抛错只让 `user` 变 `null`，不影响其他字段。
**GPU 整体读取失败（`ok:false`）时也带上 `system`**，界面把系统区画在错误提示之前——驱动出问题时你仍然看得到 CPU 和内存。
界面缺了 `system`（老快照）也必须能渲染。

`gpus[]` 每张卡：`index` `name` `uuid` `utilPct` `memUtilPct` `memUsedMiB` `memFreeMiB` `memTotalMiB`
`tempC` `memTempC` `powerW` `powerLimitW` `fanPct` `clockSm` `clockMaxSm` `pstate` `processes[]`。

`processes[]` 每个进程：`pid` `user` `name`（basename）`cmdline`（截到 400 字符）`rssMiB` `uptimeS` `memMiB`。

驱动报 `N/A` / `[N/A]` 的字段一律给 `null`，客户端显示 `—`；不会出现 `NaN` 或 `undefined`。

## 自检

```
node --test selfcheck-pool.mjs selfcheck-script.mjs
node selfcheck-ssh.mjs gpu-a  # 可选：真实 SSH 别名，需要 React 和 react-dom；设置 CHECK_IDLE=1 验证空闲关闭
node selfcheck.mjs          # 宿主半：真跑 nvidia-smi，验缓存/有界出口/杀进程闸门
node selfcheck-client.mjs   # 客户端半：验注册参数、静态渲染、纯函数与 URL 前缀
```

宿主自检（含注入假 `sysInfo`+假平台跑 win32 / darwin 两条路径、远程固定脚本之外不允许新增 `/proc` 读取、
`userInfo()` 抛错只让 `user` 变空；另有登录名单 45 项：自造 utmp 二进制夹具验字段偏移／非登录类型过滤／
尾部残缺／`tv_sec=0`／两种时间布局／33 条截断／空文件与读不到两种状态／缓存只读一次，并与 `who` 逐条对数）；
客户端按 React 是否可用选择渲染测试，未执行项标 SKIP。每个 `*Assertions` 函数必须真被调用，注释掉的调用不算。

## 已知边界

- 只支持 NVIDIA（走 `nvidia-smi`）。
- 登录名单只有 Linux 有（读 `/run/utmp`，候选 `/var/run/utmp`）：macOS／Windows 不读、界面退回「运行账号」；
  名单最多 32 条；`idleS` 精度受 `relatime` 限制；tmux／screen 派生会话在登录记录里没有登录时间，显示为空。
- 整机指标只走 `node:os`，因此：**没有交换分区数据**（不提供就不显示，不留平台专用路）；
  **Windows 上没有负载语义**（`os.loadavg()` 恒为 0，界面直接省略那一段，不显示假的 0）；
  文案语言由宿主 locale 决定，locale 缺失时整机文案走英文（与其余部分同一开关）。
- 同一个进程占多张卡时，会在每张卡下各列一行（与 `nvidia-smi` 一致）。
- 「结束」只发信号，不做进程组批量杀。
