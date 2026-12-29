// 字段顺序与宿主的 parseGpuLines / parseAppLines 一致。
const GPU_QUERY = 'index,uuid,utilization.gpu,utilization.memory,memory.used,memory.free,memory.total,temperature.gpu,temperature.memory,power.draw,power.limit,fan.speed,clocks.sm,clocks.max.sm,pstate,compute_mode'
const APPS_QUERY = 'gpu_uuid,pid,process_name,used_memory'

const SCRIPT = String.raw`# 远端只读采样：每条 sample 请求输出一帧
LC_ALL=C
export LC_ALL
set -f
exec 2>/dev/null

# 数据是原有解析器需要的文本，但数据行不能冒充协议标记。
payload() {
  [ -n "$1" ] || return 0
  case "$1" in
    *__DSH_*) printf '%s\n' "$1" | awk '!/^[[:space:]]*__DSH_[A-Z_]+__[[:space:]]*$/';;
    *) printf '%s\n' "$1";;
  esac
}

take_system() {
  if [ -z "$users_at" ] || [ "$now" -lt "$users_at" ] || [ "$((now - users_at))" -ge 10 ]; then
    users_at=$now
    if users=$(who); then
      users_ok=yes
      users=$(printf '%s\n' "$users" | awk 'NF {printf "user\t%s\t%s\t%s %s\t%s\n",$1,$2,$3,$4,$5}')
    else
      users_ok=no
      users=
    fi
  fi

  printf '%s\n' __DSH_SYSTEM__
  printf 'host\t%s\n' "$host"
  if [ -n "$boot_uptime" ]; then
    elapsed=$((now - boot_sample_at))
    [ "$elapsed" -ge 0 ] || elapsed=0
    uptime_fraction=
    case "$boot_uptime" in
      *.*) uptime_fraction=".${'${boot_uptime#*.}'}";;
    esac
    uptime_whole=${'${boot_uptime%%.*}'}
    printf 'uptime\t%s%s\n' "$((uptime_whole + elapsed))" "$uptime_fraction"
  fi
  awk 'BEGIN {total="N/A"; available="N/A"}
       $1 == "MemTotal:" {total=$2} $1 == "MemAvailable:" {available=$2}
       END {printf "mem\t%s\t%s\n",total,available}' /proc/meminfo
  printf 'cores\t%s\n' "$cores"
  if [ "$users_ok" = yes ]; then
    printf 'users-ok\t%s\n' "$((now - users_at))"
    payload "$users"
  fi
  payload "$cpu_first"
  payload "$cpu_second"
}

take_processes() {
  pids=
  if [ "$1" = yes ]; then
    if apps=$(nvidia-smi --query-compute-apps=${APPS_QUERY} --format=csv,noheader,nounits); then
      printf '%s\n' __DSH_APPS__
      payload "$apps"
      # 只接受第二个 CSV 字段里的正整数；排序去重后才比较 PID 集。
      pids=$(printf '%s\n' "$apps" | awk -F, 'NF >= 4 {
        pid=$2; gsub(/^[[:space:]]+|[[:space:]]+$/, "", pid)
        if (pid ~ /^[0-9]+$/) {
          sub(/^0+/, "", pid)
          if (pid != "" && pid + 0 <= 2147483647) print pid
        }
      }' | sort -un)
    else
      printf '%s\n' __DSH_APPS_ERROR__
    fi
  else
    printf '%s\n' __DSH_APPS__
  fi

  printf '%s\n' __DSH_PS__
  if [ -z "$pids" ]; then
    ps_pids=
    ps_rows=
    return
  fi
  if [ "$pids" != "$ps_pids" ] || [ "$now" -lt "$ps_at" ] || [ "$((now - ps_at))" -ge 5 ]; then
    ps_pids=$pids
    ps_at=$now
    # 只拆分已验证的数字 PID；ps 的部分匹配输出也有用。
    set -- $pids
    ps_rows=$(ps -p "$*" -o pid=,user:64=,etimes=,rss=,args= --cols 1024)
  fi
  if [ -n "$ps_rows" ]; then
    # 只输出属于本次 GPU PID 集的 ps 行；进程参数里的换行不得生成标记行。
    printf '%s\n' "$ps_rows" | awk -v elapsed="$((now - ps_at))" -v pids="$pids" '
      BEGIN {n=split(pids, selected); for (i=1; i<=n; i++) wanted[selected[i]]=1}
      ($1 in wanted) && match($0, /^[[:blank:]]*[0-9]+[[:blank:]]+[^[:space:]]+[[:blank:]]+[0-9]+[[:blank:]]+[0-9]+([[:blank:]]|$)/) {
        args=substr($0, RLENGTH+1); gsub(/\r/, " ", args); sub(/^[[:blank:]]+/, "", args)
        printf "%s %s %.0f %s %s\n", $1,$2,$3+elapsed,$4,substr(args,1,400)
      }'
  fi
}

sample() {
  now=$(date +%s)
  case "$now" in ''|*[!0-9]*) now=$last_now;; esac
  last_now=$now

  if [ "$started" != yes ]; then
    IFS=' ' read -r boot_uptime unused < /proc/uptime || boot_uptime=
    boot_sample_at=$now
    # hostname 只应有一行；丢掉意外出现的后续行。
    host=$(hostname | awk 'NR == 1 {print; exit}')
    cores=$(getconf _NPROCESSORS_ONLN)
    started=yes
  fi
  cpu_first=$cpu_previous
  if [ -z "$cpu_first" ]; then
    IFS= read -r cpu_first < /proc/stat || cpu_first=
    sleep 0.120
  fi
  IFS= read -r cpu_second < /proc/stat || cpu_second=
  cpu_previous=$cpu_second

  if gpu=$(nvidia-smi --query-gpu=${GPU_QUERY} --format=csv,noheader,nounits); then
    printf '%s\n' __DSH_GPU__
    payload "$gpu"
  else
    printf '%s\n' __DSH_GPU_ERROR__
  fi
  take_processes "$1"
  take_system
  if [ -z "$probe_at" ] || [ "$now" -lt "$probe_at" ] || [ "$((now - probe_at))" -ge 60 ]; then
    probe_at=$now
    names=$(nvidia-smi --query-gpu=index,name --format=csv,noheader,nounits) || names=
    version=$(nvidia-smi --version) || version=
  fi
  printf '%s\n' __DSH_NAMES__
  payload "$names"
  printf '%s\n' __DSH_VERSION__
  payload "$version"
  printf '%s\n' __DSH_END__
}

started=no
last_now=0
boot_uptime=
cpu_previous=
users_at=
probe_at=
ps_at=0
ps_pids=
ps_rows=
while IFS= read -r request; do
  [ "$request" = sample ] || continue
  # 采集程序不能抢读后续请求。
  sample "$1" </dev/null
done
`

/** SSH 把远程命令交给登录 shell；引号保护整个固定脚本，只有进程开关可变。 */
export function remoteCommand(showProcesses) {
  return `sh -c '${SCRIPT.replaceAll("'", "'\\''")}' sh ${showProcesses === true ? 'yes' : 'no'}`
}
