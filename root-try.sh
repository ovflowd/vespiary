#!/bin/bash
# Runs as root on a throwaway GitHub machine only: installs 0.1.3 like a real host, then upgrades to this checkout.
[ "$GITHUB_ACTIONS" = true ] && [ "$(id -u)" = 0 ] || { echo "only on a GitHub machine, as root"; exit 2; }
umask 022; export NODE_DISABLE_COMPILE_CACHE=1; bad=0; SRC=$1; NEW=$2
say() { echo; echo "=== $*"; }
ok() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; bad=1; fi; }
wait_up() { for _ in $(seq 60); do curl -fsS -o /dev/null "http://127.0.0.1:7700/healthz" 2>/dev/null && return 0; sleep 1; done; return 1; }
state() { systemctl is-active vespiary.service vespiary.socket vespiary-agent.socket vespiary-memory.socket | tr '\n' ' '; echo; vespiary --version; systemctl show vespiary.service -p ExecStart -p User -p DropInPaths -p NRestarts | cut -c1-240; }

# GitHub's image lets anybody write here, which no server does and Vespiary rightly refuses.
chown root:root /opt /usr/local /usr/local/bin; chmod go-w /opt /usr/local /usr/local/bin; chmod -R go-w /opt/node; ls -ld /opt /opt/node /opt/node/bin /usr/local /usr/local/bin
say "the released version, as on the host"
useradd --system --home-dir /var/lib/vespiary --create-home --shell /bin/bash vespiary
useradd --system --no-create-home --home-dir /nonexistent --gid vespiary --shell /usr/sbin/nologin vespiary-agent
npm install --global --engine-strict "$SRC" 2>&1 | tail -2; hash -r
sudo -u vespiary -H env VESPIARY_HOME=/var/lib/vespiary vespiary init --non-interactive --accept-terms --service none --home /var/lib/vespiary --owner Test 2>&1 | tail -5
vespiary install service --systemd-system --user vespiary --home /var/lib/vespiary 2>&1 | tail -12
ok "the old version answers" wait_up; state

say "the two settings of the host's admin"
systemctl set-property vespiary.slice AllowedCPUs=1-3
mkdir -p /etc/systemd/system/vespiary.service.d
exec_line=$(sed -n 's/^ExecStart=//p' /etc/systemd/system/vespiary.service); mkdir -p /usr/local/lib/vespiary-daemon
printf '#!/bin/sh\nexec "$@"\n' > /usr/local/lib/vespiary-daemon/vespiary-daemon; chmod 755 /usr/local/lib/vespiary-daemon/vespiary-daemon
printf '[Service]\nExecStart=\nExecStart=/usr/local/lib/vespiary-daemon/vespiary-daemon %s\n' "$exec_line" > /etc/systemd/system/vespiary.service.d/priority.conf
sed -i 's#vespiary-daemon /[^ ]*/node #vespiary-daemon #' /etc/systemd/system/vespiary.service.d/priority.conf
sed -i 's#exec "$@"#exec node "$@"#' /usr/local/lib/vespiary-daemon/vespiary-daemon; cat /etc/systemd/system/vespiary.service.d/priority.conf
systemctl daemon-reload; systemctl restart vespiary; ok "the old version answers with the drop-in" wait_up; state
cp -a /etc/systemd/system /tmp/units-before; dropin=$(sha256sum < /etc/systemd/system/vespiary.service.d/priority.conf)
jobs_before=$(sudo -u vespiary ls -la /var/lib/vespiary | wc -l)

say "the new version, the three commands for the host"
npm install --global --engine-strict "$NEW" 2>&1 | tail -2
vespiary install service --systemd-system --user vespiary --home /var/lib/vespiary 2>&1 | tail -14; echo "exit ${PIPESTATUS[0]}"
systemctl restart vespiary; ok "the new version answers" wait_up; state
diff -r /tmp/units-before /etc/systemd/system | head -80

say "what has to hold"
ok "the slice has its file" "grep -q '^CPUWeight=10$' /etc/systemd/system/vespiary.slice"
ok "the slice is in effect" "[ \"\$(systemctl show vespiary.slice -p CPUWeight --value)\" = 10 ]"
ok "the CPUs of the admin stay" "[ \"\$(systemctl show vespiary.slice -p AllowedCPUs --value)\" = 1-3 ]"
ok "the drop-in of the admin stays" "[ \"\$(sha256sum < /etc/systemd/system/vespiary.service.d/priority.conf)\" = '$dropin' ]"
ok "the daemon is outside the slice" "! grep -q vespiary.slice /proc/\$(systemctl show vespiary.service -p MainPID --value)/cgroup"
ok "sockets listen" "systemctl is-active -q vespiary-agent.socket && systemctl is-active -q vespiary-memory.socket"
ok "no failed unit" "! systemctl list-units 'vespiary*' --state=failed --no-legend | grep ."
grep '^Slice=' /etc/systemd/system/vespiary-agent@.service

say "jobs give way (both on CPU 1)"
job() { systemd-run -q --wait --collect --slice="$1" -p AllowedCPUs=1 bash -c 'for i in $(seq 1); do timeout 15 bash -c "while :; do :; done"; done; awk "/usage_usec/{print \$2}" /sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/cpu.stat' ; }
systemd-run -q --collect --unit=in-job --slice=vespiary-agents.slice timeout 12 taskset -c 1 bash -c 'while :; do :; done'
systemd-run -q --collect --unit=other timeout 12 taskset -c 1 bash -c 'while :; do :; done'; sleep 10
a=$(systemctl show in-job -p CPUUsageNSec --value); b=$(systemctl show other -p CPUUsageNSec --value)
systemctl show in-job -p ControlGroup --value; cat /sys/fs/cgroup/vespiary.slice/cpu.weight /sys/fs/cgroup/vespiary.slice/cpuset.cpus.effective
echo "job $((a/1000000)) ms, other $((b/1000000)) ms"; ok "the other program gets at least four times as much" "[ $b -gt $((a*4)) ]"

say "a real isolated job gives way"
# Comments name the code each step relies on (perf-run, 0.3.0). Here, before the own slice file below replaces the shipped one.
earlier=$bad; bad=0; cd /
STAND=/usr/local/lib/vespiary-stand-in/claude; STAND_LOG=/var/log/vespiary-stand-in.log; id=; unit=; cpus=
PKG=$(npm root --global)/vespiary
vsp() { sudo -u vespiary -H env VESPIARY_HOME=/var/lib/vespiary vespiary "$@"; }
job_field() { vsp jobs show "$id" --json 2>/dev/null | jq -r "$1"; } # src/cli/commands/jobs.mjs:179
usage() { awk '/^usage_usec/{print $2}' "/sys/fs/cgroup$1/cpu.stat"; }
diag() {
  echo "--- diagnosis: $1"
  sysctl kernel.apparmor_restrict_unprivileged_userns; aa-status 2>/dev/null | grep -i bwrap; ls -l /etc/apparmor.d/bwrap* /usr/bin/bwrap
  vsp doctor 2>&1 | cut -c1-600                                   # src/cli/commands/system.mjs:274
  vsp status 2>&1 | head -30                                      # src/cli/commands/system.mjs:196
  vsp config get providers.claude 2>&1; vsp config get orchestrator.enabled 2>&1
  echo "--- stand-in calls (user, arguments)"; cut -c1-300 "$STAND_LOG" | tail -30
  if [ -n "$id" ]; then
    echo "--- job $id"; vsp jobs show "$id" --json 2>&1 | head -80
    vsp jobs logs "$id" 2>&1 | tail -20                           # src/cli/commands/jobs.mjs:304
    vsp jobs logs "$id" --stderr 2>&1 | tail -30                  # src/cli/commands/jobs.mjs:315
    ls -la /var/lib/vespiary/jobs/"$id" /var/lib/vespiary/worktrees/perf 2>&1
    for f in /var/lib/vespiary/jobs/"$id"/{*.log,status.json,pid*}; do [ -f "$f" ] && { echo "--- $f"; tail -20 "$f" | cut -c1-600; }; done
  fi
  echo "--- events"; vsp events --recent --limit 40 2>&1 | cut -c1-400   # src/cli/commands/events.mjs:87,108
  systemctl list-units 'vespiary*' --all --no-legend
  echo "--- journal vespiary"; journalctl -u vespiary.service --no-pager -n 60 | cut -c1-600
  echo "--- journal agent units"; journalctl -u 'vespiary-agent@*' -u 'vespiary-memory@*' --no-pager -n 40 | cut -c1-600
  echo "--- kernel, AppArmor"; journalctl -k --no-pager | grep -i 'apparmor="DENIED"' | tail -10
}

ok "jq is there" "command -v jq >/dev/null"
# bubblewrap may make user namespaces: deploy/apparmor/bwrap ships in the package (package.json "files"); the Git jail
# of the daemon needs it before any job is leased (src/executor/readiness.mjs:165, git-jail/command.mjs:15).
install -m 0644 "$PKG/deploy/apparmor/bwrap" /etc/apparmor.d/bwrap
ok "the AppArmor profile of bwrap loads" "apparmor_parser -r /etc/apparmor.d/bwrap"

# Stands in for Claude Code, no login, no network. Probes: --version (src/providers/detect.mjs:49; 2.1.295 or later for
# the gate, providers/claude/invocation.mjs:230) and `auth status`, exit 0 = signed in (providers/claude/index.mjs:69,
# detect.mjs:124). The model list asks with --input-format (providers/claude/models.mjs:57): answer nothing. Only a job
# has VESPIARY_JOB_ID (src/executor/launch-files.mjs:322) and -p: it keeps one CPU busy for 60 s, then succeeds.
install -d -m 0755 "$(dirname "$STAND")"; install -m 0666 /dev/null "$STAND_LOG"
cat > "$STAND" <<'CLI'
#!/bin/bash
echo "$(/usr/bin/id -un) $*" >> /var/log/vespiary-stand-in.log
[ "$1" = --version ] && { echo '2.1.400 (Claude Code)'; exit 0; }
[ "$1 $2" = 'auth status' ] && { echo '{"loggedIn":true}'; exit 0; }
case " $* " in *' --input-format '*) exit 0 ;; *' -p '*) [ -n "$VESPIARY_JOB_ID" ] || exit 0 ;; *) exit 0 ;; esac
/bin/cat > /dev/null
echo '{"type":"system","subtype":"init","session_id":"stand-in","model":"stand-in"}'
end=$((SECONDS + 60)); while [ "$SECONDS" -lt "$end" ]; do :; done
echo '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"stand-in"}'
CLI
chmod 755 "$STAND"

# Settings: src/cli/commands/config.mjs:205. No orchestrator (config/sections/agents.mjs:61), so only the job runs the
# stand-in; the command of the claude provider (agents.mjs:282); and the load of this machine holds no job back
# (config/sections/capacity.mjs:17, executor/pool/index.mjs:186). None of these needs terms or a confirmation.
ok "the orchestrator is off" "vsp config set orchestrator.enabled off"
ok "claude is the stand-in" "vsp config set providers.claude.command $STAND"
ok "the load holds no job back" "vsp config set swarm.memory.loadPerCpu 50"
systemctl restart vespiary; ok "the daemon answers again" wait_up   # also ends the back-off of the executor
ready=
for _ in $(seq 30); do
  vsp doctor 2>&1 | grep -Eq 'executor +ready, jobs start isolated' && { ready=1; break; } # src/cli/doctor/runtime.mjs:26
  sleep 3
done
ok "the executor is ready and starts jobs as the agent user" "[ -n '$ready' ]"

# A git project from a folder: --git file:// is cloned into the daemon's repos and jobs work in worktrees there
# (src/cli/commands/projects.mjs:229-235, services/projects.mjs:95). The folder must be outside /var/lib/vespiary
# (executor/git-jail/remote.mjs:152), and the daemon reads it from inside the jail (remote.mjs:141).
install -d -o vespiary -g vespiary -m 0755 /srv/perf-src
src() { sudo -u vespiary -H git -C /srv/perf-src -c user.name=Test -c user.email=test@localhost "$@"; }
src init -q -b main; echo hello > /srv/perf-src/README.md; chmod 644 /srv/perf-src/README.md; src add README.md; src commit -qm first
ok "the project is added" "vsp projects add perf --git file:///srv/perf-src --branch main --no-push"
# src/cli/commands/queue.mjs:116-137; --provider, as swarm.provider is codex by default.
added=$(vsp queue add -p perf --provider claude --json 'Keep one CPU busy.'); echo "$added" | head -5
id=$(echo "$added" | jq -r '.id // empty')
ok "the job is queued" "[ -n '$id' ]"

state=; pid=
if [ -n "$id" ]; then
  for _ in $(seq 90); do
    state=$(job_field .state)   # states: src/services/constants.mjs:3
    pid=$(pgrep -u vespiary-agent -f '^[^ ]*bash [^ ]*vespiary-stand-in/claude -p ' | head -1)
    [ "$state" = running ] && [ -n "$pid" ] && break
    case $state in succeeded | failed | cancelled | parked) break ;; esac
    sleep 1
  done
fi
echo "state: $state, process: $pid"
ok "the job runs" "[ '$state' = running ] && [ -n '$pid' ]"

if [ -z "$pid" ]; then
  diag "no job process"
else
  # The wrapper takes nice 10 (executor/give-way.mjs:21, wrapper.mjs:464) in a unit of
  # deploy/systemd/vespiary-agent@.service:12,16; the CLI is its grandchild (executor/supervisor.mjs:54).
  cg=$(sed -n 's/^0:://p' "/proc/$pid/cgroup"); unit=${cg##*/}
  user=$(ps -o user:32= -p "$pid" | tr -d ' '); nice=$(ps -o ni= -p "$pid" | tr -d ' ')
  weight=$(cat /sys/fs/cgroup/vespiary.slice/cpu.weight)
  echo "unit $unit"; echo "cgroup $cg"; echo "user $user, unit User=$(systemctl show "$unit" -p User --value), nice $nice"
  echo "vespiary.slice: cpu.weight $weight, CPUs $(cat /sys/fs/cgroup/vespiary.slice/cpuset.cpus.effective), machine $(nproc --all)"
  taskset -pc "$pid"
  ok "the job is in a vespiary-agent@ unit" "[[ '$unit' == vespiary-agent@*.service ]]"
  ok "the job runs as vespiary-agent" "[ '$user' = vespiary-agent ] && [ \"\$(systemctl show '$unit' -p User --value)\" = vespiary-agent ]"
  ok "the unit lies under the slice of the jobs" "[[ '$cg' == /vespiary.slice/vespiary-agents.slice/* ]]"
  ok "the job has nice 10" "[ '$nice' = 10 ]"
  ok "vespiary.slice weighs 10" "[ '$weight' = 10 ] && [ \"\$(systemctl show vespiary.slice -p CPUWeight --value)\" = 10 ]"

  # One busy program on each CPU the jobs may use, each in a top-level slice of its own (weight 100): wherever the
  # job runs it meets a full weight of 100. In one shared slice the 100 would be split between the CPUs.
  cpus=$(tr , '\n' < /sys/fs/cgroup/vespiary.slice/cpuset.cpus.effective | while IFS=- read -r a b; do seq "$a" "${b:-$a}"; done)
  for c in $cpus; do systemd-run -q --collect --unit=outside$c --slice=outside$c.slice timeout 30 taskset -c "$c" bash -c 'while :; do :; done'; done
  sleep 2
  for c in $cpus; do ok "the outside program on CPU $c runs" "systemctl is-active -q outside$c.service"; done
  declare -A outside=()
  for c in $cpus; do outside[$c]=$(usage "$(systemctl show outside$c.service -p ControlGroup --value)"); done
  j0=$(usage "$cg"); sleep 10; j1=$(usage "$cg")
  job_us=$((j1 - j0)); least=
  for c in $cpus; do
    d=$(($(usage "$(systemctl show outside$c.service -p ControlGroup --value)") - outside[$c]))
    echo "outside on CPU $c: $((d / 1000)) ms"
    [ -z "$least" ] || [ "$d" -lt "$least" ] && least=$d
  done
  echo "job: $((job_us / 1000)) ms; the outside program with the least: $((${least:-0} / 1000)) ms"
  ok "the job was running through the measurement" "kill -0 $pid"
  ok "the job got CPU time" "[ $job_us -ge 100000 ]"
  ok "each outside program got at least four times what the job got" "[ ${least:-0} -ge $((job_us * 4)) ]"
  for c in $cpus; do systemctl stop outside$c.service 2>/dev/null; done
  [ $bad = 0 ] || diag "a check above failed"
fi

if [ -n "$id" ]; then
  # src/cli/commands/queue-changes.mjs:15,126; the wrapper then ends the agent and systemd the unit.
  ok "the job is cancelled" "vsp queue cancel $id && [ \"\$(job_field .state)\" = cancelled ]"
  for _ in $(seq 30); do pgrep -u vespiary-agent >/dev/null || break; sleep 1; done
  ok "nothing of the job runs any more" "! pgrep -a -u vespiary-agent"
  [ $bad = 0 ] || [ -z "$pid" ] || diag "after the cancel"
fi
[ $bad = 0 ] && [ $earlier = 0 ]; bad=$?

say "once more changes nothing, and an own slice stays"
before=$(cd /etc/systemd/system && find . -name 'vespiary*' -type f -exec sha256sum {} + | sort | sha256sum)
vespiary install service --systemd-system --user vespiary --home /var/lib/vespiary > /tmp/again.txt 2>&1; echo "exit $?"
after=$(cd /etc/systemd/system && find . -name 'vespiary*' -type f -exec sha256sum {} + | sort | sha256sum); ok "units unchanged" "[ '$before' = '$after' ]"
printf '[Slice]\nMemoryHigh=8G\n' > /etc/systemd/system/vespiary.slice
vespiary install service --systemd-system --user vespiary --home /var/lib/vespiary 2>&1 | grep -i "kept your"; ok "the own slice stays" "grep -q MemoryHigh=8G /etc/systemd/system/vespiary.slice"
ok "still answers" wait_up

say "doctor and the journal"
sudo -u vespiary -H env VESPIARY_HOME=/var/lib/vespiary vespiary doctor 2>&1 | head -60
journalctl -u vespiary.service --no-pager -p warning | tail -25
echo; [ $bad = 0 ] && echo "ALL HELD" || echo "SOMETHING FAILED"; exit $bad
