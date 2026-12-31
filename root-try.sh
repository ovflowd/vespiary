#!/bin/bash
# Runs as root on a throwaway GitHub machine only: installs 0.1.3 like a real host, then upgrades to this checkout.
[ "$GITHUB_ACTIONS" = true ] && [ "$(id -u)" = 0 ] || { echo "only on a GitHub machine, as root"; exit 2; }
umask 022; export NODE_DISABLE_COMPILE_CACHE=1; bad=0; SRC=$1; NEW=$2
say() { echo; echo "=== $*"; }
ok() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; bad=1; fi; }
wait_up() { for _ in $(seq 60); do curl -fsS -o /dev/null "http://127.0.0.1:7700/healthz" 2>/dev/null && return 0; sleep 1; done; return 1; }
state() { systemctl is-active vespiary.service vespiary.socket vespiary-agent.socket vespiary-memory.socket | tr '\n' ' '; echo; vespiary --version; systemctl show vespiary.service -p ExecStart -p User -p DropInPaths -p NRestarts | cut -c1-240; }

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
