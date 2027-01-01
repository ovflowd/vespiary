#!/bin/sh
# Installs Vespiary from its GitHub release and runs `vespiary init`. Vespiary is not on npm: the script downloads the
# release's tarball, checks it against the release's SHA256SUMS and installs it with npm. It never runs sudo: without a
# writable global npm prefix it installs under ~/.local.
#
#   curl -fsSL https://raw.githubusercontent.com/ovflowd/vespiary/main/scripts/install.sh | sh
#   sh install.sh --version 0.1.0 -- --orchestrator claude --swarm codex --project web=https://github.com/me/web.git
#
# Everything after `--` goes to `vespiary init`.
set -eu

MIN_NODE_MAJOR=26
MIN_NODE_MINOR=13

usage() {
  cat <<'USAGE'
Usage: install.sh [options] [-- <vespiary init options>]

For a package update, use --no-init. To reapply setup, run vespiary init as
the user the service runs as, with the service home (for example, --home
/var/lib/vespiary). Current owner reviews are reused. Changed terms appear in
the dashboard on the next use.

Options:
  --version <version>   install this release (default: latest)
  --package <spec>      install this npm spec instead, unchecked, e.g. a tarball you packed or github:ovflowd/vespiary#main
  --prefix <dir>        npm prefix to install into (default: npm's global prefix if writable, else ~/.local)
  --no-init             install only, do not run `vespiary init`
  -h, --help            show this help
USAGE
}

RELEASES=https://github.com/ovflowd/vespiary/releases

fail() {
  printf 'install.sh: %s\n' "$1" >&2
  exit 1
}

# Prints the SHA-256 of a file: sha256sum on Linux, shasum on macOS.
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

# Downloads a release's tarball into $work and checks it against the release's SHA256SUMS, setting $package to it. The
# latest release's SHA256SUMS names its version, so both files come from the same release even if a newer one lands
# in between.
download() {
  command -v curl >/dev/null 2>&1 || fail "curl is needed to download the release"
  command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 || fail "sha256sum or shasum is needed"
  if [ "$version" = latest ]; then
    sums_url="$RELEASES/latest/download/SHA256SUMS"
  else
    sums_url="$RELEASES/download/v$version/SHA256SUMS"
  fi
  curl -fsSL -o "$work/SHA256SUMS" "$sums_url" || fail "cannot download $sums_url"
  tarball=$(sed -n 's/^[0-9a-f]\{64\}  \(vespiary-[0-9][0-9A-Za-z.+-]*\.tgz\)$/\1/p' "$work/SHA256SUMS" | head -n 1)
  [ -n "$tarball" ] || fail "$sums_url lists no vespiary tarball"
  release=${tarball#vespiary-}
  release=${release%.tgz}
  [ "$version" = latest ] || [ "$release" = "$version" ] || fail "$sums_url lists $tarball, not vespiary-$version.tgz"
  curl -fsSL -o "$work/$tarball" "$RELEASES/download/v$release/$tarball" || fail "cannot download $tarball"
  expected=$(grep "  $tarball\$" "$work/SHA256SUMS" | cut -d ' ' -f 1)
  actual=$(sha256 "$work/$tarball")
  [ "$actual" = "$expected" ] || fail "$tarball does not match SHA256SUMS: got $actual, expected $expected"
  printf 'Checked %s against SHA256SUMS\n' "$tarball"
  package="$work/$tarball"
}

# Everything runs from main, called on the last line, so a download cut short runs nothing.
main() {
  export NODE_DISABLE_COMPILE_CACHE=1
  version=latest
  package=
  work=
  prefix=
  run_init=1

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --version)
        [ "$#" -ge 2 ] || fail "--version needs a value"
        version=$2
        shift 2
        ;;
      --package)
        [ "$#" -ge 2 ] || fail "--package needs a value"
        package=$2
        shift 2
        ;;
      --prefix)
        [ "$#" -ge 2 ] || fail "--prefix needs a value"
        prefix=$2
        shift 2
        ;;
      --no-init)
        run_init=0
        shift
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      --)
        shift
        break
        ;;
      *)
        usage >&2
        fail "unknown option: $1"
        ;;
    esac
  done

  case "$version" in
    *[!0-9A-Za-z.+-]*) fail "--version must be a version number or latest, not $version" ;;
    latest | [0-9]*) ;;
    *) fail "--version must be a version number or latest, not $version" ;;
  esac

  command -v node >/dev/null 2>&1 || fail "Node.js $MIN_NODE_MAJOR.$MIN_NODE_MINOR or later is needed: https://nodejs.org/en/download"
  command -v npm >/dev/null 2>&1 || fail "npm is needed; it ships with Node.js"

  node_version=$(node -p 'process.versions.node')
  node_major=${node_version%%.*}
  node_rest=${node_version#*.}
  node_minor=${node_rest%%.*}
  case "$node_major$node_minor" in
    *[!0-9]* | '') fail "cannot read the Node.js version ($node_version)" ;;
  esac
  if [ "$node_major" -lt "$MIN_NODE_MAJOR" ] || { [ "$node_major" -eq "$MIN_NODE_MAJOR" ] && [ "$node_minor" -lt "$MIN_NODE_MINOR" ]; }; then
    fail "Node.js $node_version is too old: Vespiary needs $MIN_NODE_MAJOR.$MIN_NODE_MINOR or later. Nothing was changed. Install a newer one and run this again: https://nodejs.org/en/download"
  fi

  if [ -z "$prefix" ]; then
    global_prefix=$(npm prefix --global)
    if [ -w "$global_prefix/lib" ] || { [ ! -e "$global_prefix/lib" ] && [ -w "$global_prefix" ]; }; then
      prefix=$global_prefix
    else
      prefix="${HOME:?HOME is not set}/.local"
    fi
  fi

  if [ -z "$package" ]; then
    work=$(mktemp -d)
    trap 'rm -rf "$work"' EXIT
    download
  fi

  printf 'Installing %s into %s\n' "$package" "$prefix"
  # Keep stricter masks and leave init's mask alone.
  (
    umask go-w
    npm install --global --prefix "$prefix" --no-fund --no-audit "$package"
  )
  if [ -n "$work" ]; then
    rm -rf "$work"
    trap - EXIT
  fi

  bin="$prefix/bin/vespiary"
  [ -x "$bin" ] || fail "npm finished, but $bin is missing"

  root="$prefix/lib/node_modules/vespiary"
  node -e '
    const { statSync } = require("node:fs");
    for (const path of process.argv.slice(1)) {
      if (statSync(path).mode & 0o022) {
        console.error("install.sh: " + path + " is writable by group or others. Remove group and other write access before running Vespiary.");
        process.exitCode = 1;
      }
    }
  ' -- "$root" "$root/bin" "$root/bin/vespiary.mjs"

  # npm keeps the mode of folders that were there before, and Vespiary refuses its hooks below one that others can write.
  for dir in "$prefix" "$prefix/lib" "$prefix/lib/node_modules"; do
    if [ -n "$(find -H "$dir" -prune \( -perm -020 -o -perm -002 \) -print 2>/dev/null)" ]; then
      printf "Warning: group or others can write to %s, so Claude jobs will fail. Fix it with:\n  chmod go-w '%s'\n" "$dir" "$dir" >&2
    fi
  done

  case ":$PATH:" in
    *":$prefix/bin:"*) ;;
    *) printf "Note: %s is not on your PATH. Add it, for example in ~/.profile:\n  export PATH=\"%s:\$PATH\"\n" "$prefix/bin" "$prefix/bin" ;;
  esac

  if [ "$run_init" -eq 0 ]; then
    printf 'Installed. Set it up with: %s init\n' "$bin"
    exit 0
  fi

  # Under `curl ... | sh` the standard input is the script itself, and init asks nothing without a terminal there.
  # The probe runs in a subshell: a failed redirection on a shell builtin would end the whole script.
  if [ ! -t 0 ] && (true </dev/tty) 2>/dev/null; then
    exec "$bin" init "$@" </dev/tty
  fi
  if [ "$#" -eq 0 ] && [ ! -t 0 ]; then
    printf 'No terminal to ask on, so init asks nothing. Run %s init in a terminal to answer its questions.\n' "$bin"
  fi
  exec "$bin" init "$@"
}

main "$@"
