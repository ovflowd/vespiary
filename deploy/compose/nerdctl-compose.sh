#!/bin/sh
set -eu

# nerdctl opens seccomp profiles relative to the caller's working directory.
if [ -z "${VESPIARY_SECCOMP_PROFILE:-}" ]; then
  deploy_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)
  VESPIARY_SECCOMP_PROFILE="$deploy_dir/coder/docker/vespiary-seccomp.json"
fi

case $VESPIARY_SECCOMP_PROFILE in
  /*) ;;
  *) VESPIARY_SECCOMP_PROFILE="$(pwd -P)/$VESPIARY_SECCOMP_PROFILE" ;;
esac
export VESPIARY_SECCOMP_PROFILE
exec nerdctl compose "$@"
