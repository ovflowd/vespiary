#!/bin/bash
# Stand-in for tests of the executor, never tests of confinement.
set -e
while [[ $1 != -- ]]; do
  case $1 in
    --chdir) cwd=$2 ;;
    --bind)
      if [[ $2 == */new-* && $3 == */worktrees ]]; then
        list=$2
        entries=$3
      fi ;;
  esac
  shift
done
shift
# macOS has neither timeout nor prlimit.
if [[ $1 == timeout ]]; then shift 4; fi
if [[ $1 == prlimit ]] && ! command -v prlimit >/dev/null; then
  shift
  while [[ $1 == --* ]]; do shift; done
fi

# Each real jail mounts a fresh /tmp. Give the jail's shell scripts the same
# lifetime for their config, detached commit and temporary branch update.
export TMPDIR=${0%/*}
export HOME=$TMPDIR
args=("$@")
for i in "${!args[@]}"; do
  if [[ ${args[i]} == /bin/sh && ${args[i+1]} == -c ]]; then
    TMPDIR=$(mktemp -d "$0.XXXXXX")
    trap 'rm -rf "$TMPDIR"' EXIT
    script=${args[i+2]}
    if [[ $cwd == /tmp && $GIT_DIR == /tmp/git ]]; then
      # Let Git discover the disposable repository in the working directory.
      unset GIT_DIR GIT_WORK_TREE
      script=${script//\/tmp\/git\//.git/}
    fi
    args[i+2]=${script//\/tmp\//'"$TMPDIR"'/}
    break
  fi
done
if [[ $cwd == /tmp ]]; then cwd=$TMPDIR; fi
cd "$cwd"
"${args[@]}"
if [[ -n $list ]]; then
  # Return just the new entry where the worktrees bind would have put it.
  name=${list##*/new-}
  mv "$entries/$name" "$list/"
fi
