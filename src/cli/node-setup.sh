#!/bin/sh
# Turns a new Ubuntu 24.04 machine into a Vespiary node. `vespiary nodes add --script` prints it filled in. Run it once
# as root, by hand or as the user data of a cloud machine (docs/deployment/cloud.md). When it fails, run it again: once
# the machine has its service, it changes nothing.
#
# It holds a code that lets one machine join: keep it private until this one has joined, which ends the code.
set -eu
umask 022

url=@URL@
code=@CODE@
# The primary's version. The machine gets its release from GitHub, also when the primary runs other code.
version=@VERSION@

fail() {
  printf 'Vespiary node setup: %s\n' "$1" >&2
  exit 1
}

# Downloads a file into $work.
download() {
  curl -fsSL --retry 3 -o "$work/${1##*/}" "$1"
}

# Checks a file in $work against a list of checksums there, which must name it.
verify() {
  (cd "$work" && awk -v file="$2" 'substr($0, 67) == file' "$1" | sha256sum --check --strict)
}

# Fails unless release.yml built the tarball for its tag: whoever can replace it in the release can replace the sums too.
provenance() {
  digest=$(sha256sum "$work/vespiary-$version.tgz" | cut -d ' ' -f 1)
  curl -fsSL --retry 3 -o "$work/attestations.json" \
    "https://api.github.com/repos/ovflowd/vespiary/attestations/sha256:$digest?predicate_type=provenance" ||
    fail 'cannot fetch the build provenance from api.github.com, so nothing of Vespiary was installed'
  cat >"$work/release-provenance.mjs" <<'PROVENANCE'
@PROVENANCE@
PROVENANCE
  node --use-env-proxy "$work/release-provenance.mjs" "$work/vespiary-$version.tgz" "$version" "$work/attestations.json" ||
    fail 'nothing of Vespiary was installed'
}

# Everything runs from main, called on the last line, so a script cut short runs nothing.
main() {
  [ "$(id -u)" = 0 ] || fail 'run it as root'
  export NODE_DISABLE_COMPILE_CACHE=1
  # On a node, a new code would replace the token it works with, and an old script put its old release back.
  if [ -e /etc/systemd/system/vespiary.service ]; then
    fail 'this machine runs Vespiary already, as a system service, so nothing was changed'
  fi
  # A config with this primary is from a run of this script that stopped half-way.
  config=/var/lib/vespiary/config.yaml
  if [ -e "$config" ] && ! grep -qxF "  primaryUrl: $url" "$config"; then
    fail 'this machine has another Vespiary in /var/lib/vespiary, so nothing was changed'
  fi

  export DEBIAN_FRONTEND=noninteractive
  # The machine's own daily update may hold the lock of the package lists, for which apt-get has no option to wait.
  tries=30
  until apt-get update; do
    tries=$((tries - 1))
    [ "$tries" -gt 0 ] || fail 'apt-get update keeps failing'
    sleep 10
  done
  apt-get install -y --no-install-recommends -o DPkg::Lock::Timeout=300 \
    bubblewrap ca-certificates curl git libatomic1 nftables openssh-client polkitd tmux xz-utils

  # Ubuntu lets only programs with a profile create user namespaces, which Codex's sandbox needs.
  if [ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]; then
    cat >/etc/apparmor.d/bwrap <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
PROFILE
    apparmor_parser -r /etc/apparmor.d/bwrap
  fi

  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT

  # The newest Node.js of the line, in a release folder behind links: Vespiary can update only such a one.
  case "$(dpkg --print-architecture)" in
    amd64) arch=x64 ;;
    arm64) arch=arm64 ;;
    *) fail 'only amd64 and arm64 machines can be nodes' ;;
  esac
  dist=https://nodejs.org/dist/latest-v26.x
  download "$dist/SHASUMS256.txt"
  node=$(sed -n "s/^.* \(node-v26[0-9.]*-linux-$arch\)\.tar\.xz$/\1/p" "$work/SHASUMS256.txt")
  download "$dist/$node.tar.xz"
  verify SHASUMS256.txt "$node.tar.xz"
  tar -xJf "$work/$node.tar.xz" -C /opt --no-same-owner
  for tool in node npm npx; do
    ln -sfn "/opt/$node/bin/$tool" "/usr/local/bin/$tool"
  done

  release="https://github.com/ovflowd/vespiary/releases/download/v$version"
  download "$release/SHA256SUMS" || fail "cannot download $release: only a released version can be installed"
  download "$release/vespiary-$version.tgz"
  verify SHA256SUMS "vespiary-$version.tgz"
  provenance
  npm install --global --prefix /usr/local --ignore-scripts --no-fund --no-audit "$work/vespiary-$version.tgz"
  # A release without this option knows no join codes: it would keep this one as its token, and clouds keep this script.
  vespiary nodes add --help | grep -q -e --script ||
    fail "the release $version is too old for this script. Update the primary to a newer release and print a new script"

  # The daemon and the jobs run as two users without sudo, so jobs cannot read the node's token or its account folders.
  id vespiary >/dev/null 2>&1 ||
    useradd --system --home-dir /var/lib/vespiary --create-home --shell /bin/bash vespiary
  id vespiary-agent >/dev/null 2>&1 ||
    useradd --system --no-create-home --home-dir /nonexistent --gid vespiary --shell /usr/sbin/nologin vespiary-agent
  # npm would make its cache writable to the group, and so to jobs, which could change what the daemon's user installs.
  install -d -o vespiary -g vespiary -m 0700 /var/lib/vespiary/.npm
  # For `sudo -iu vespiary vespiary ...`.
  cat >/etc/profile.d/vespiary.sh <<'PROFILE'
[ "$(id -un)" != vespiary ] || export VESPIARY_HOME=/var/lib/vespiary
PROFILE
  vespiary install system-updates

  # On a cloud machine the metadata service can hand out the machine's own login. Vespiary, its jobs and their
  # containers do not reach it. The daemon and the jobs are system users, so the rule names them.
  mkdir -p /etc/vespiary
  cat >/etc/vespiary/metadata.nft <<'RULES'
table inet vespiary_metadata
delete table inet vespiary_metadata
table inet vespiary_metadata {
  chain output {
    type filter hook output priority filter; policy accept;
    meta skuid { "vespiary", "vespiary-agent" } ip daddr { 169.254.0.0/16, 100.100.100.200, 168.63.129.16 } reject
    meta skuid { "vespiary", "vespiary-agent" } ip6 daddr { fe80::/10, fd00:ec2::254, fd20:ce::254, fd00:c1::a9fe:a9fe } reject
    meta skuid >= 100000 ip daddr { 169.254.0.0/16, 100.100.100.200, 168.63.129.16 } reject
    meta skuid >= 100000 ip6 daddr { fe80::/10, fd00:ec2::254, fd20:ce::254, fd00:c1::a9fe:a9fe } reject
  }
}
RULES
  cat >/etc/systemd/system/vespiary-metadata.service <<'UNIT'
[Unit]
Description=Keep Vespiary and its jobs from the cloud metadata service
Documentation=https://github.com/ovflowd/vespiary/blob/main/docs/security.md#cloud-metadata
DefaultDependencies=no
Wants=network-pre.target
Before=network-pre.target shutdown.target vespiary.service vespiary-agent.socket
Conflicts=shutdown.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/vespiary/metadata.nft
[Install]
WantedBy=sysinit.target
RequiredBy=vespiary-agent.socket
UNIT
  # Without the rule the node still joins; no job starts there and the dashboard says why.
  systemctl daemon-reload
  systemctl enable --now vespiary-metadata || printf 'Vespiary node setup: the metadata rule did not load\n' >&2

  cat >/usr/local/sbin/vespiary-join <<'JOIN'
#!/bin/sh
# Joins this machine to the Vespiary at the address given and starts it: vespiary-join <url> [init options]. The code
# comes on standard input, where no list of processes shows it.
set -eu
cd /
url=$1
shift
runuser -u vespiary -- env HOME=/var/lib/vespiary VESPIARY_HOME=/var/lib/vespiary \
  vespiary init --non-interactive --join "$url" --token - "$@"
vespiary install service --systemd-system --user vespiary --home /var/lib/vespiary --no-start
systemctl restart vespiary
JOIN
  chmod 0755 /usr/local/sbin/vespiary-join

  printf '%s\n' "$code" | /usr/local/sbin/vespiary-join "$url" @OPTIONS@ ||
    fail 'Vespiary is installed, but this did not join the machine. Fix what is said above, then run this script again. If
this machine cannot open the primary at all, finish from the other side, where you use the CLI:
vespiary nodes add <name> --ssh <user>@<this machine>'
  printf 'The release of Vespiary %s is starting here, and joins %s\n' "$version" "$url"
}

main "$@"
