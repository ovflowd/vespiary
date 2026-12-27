#!/bin/sh
# Runs on a node, as all that the key of its primary's SSH connection may start there (docs/cluster.md). sshd listens
# for that connection, so the port is taken as long as sshd thinks it is alive, which can be hours after the line broke.
# So this ends the one before, says `ready`, and stays until its standard input closes.
set -u
# Whoever can write the note below chooses a process that this ends.
umask 077
note=${0%/*}/forward.pid

# What /proc says of a process after its number and name: its state, parent, group, session and so on.
about() {
  sed 's/.*) //' "/proc/$1/stat" 2>/dev/null
}

# When a process started, which with its number tells it from any later one.
started() {
  about "$1" | cut -d ' ' -f 20
}

# A session that outlived its sshd has another parent: init, or this user's service manager, which would log
# the user out. So only ever sshd is noted or ended.
is_sshd() {
  case $(cat "/proc/$1/comm" 2>/dev/null) in
    sshd* | dropbear) ;;
    *) return 1 ;;
  esac
}

# sshd starts every command in a session of its own, so the session's first process is a child of the right sshd.
session=$(about $$ | cut -d ' ' -f 4)
sshd=$(about "$session" | cut -d ' ' -f 2)

if [ -e "$note" ] && read -r pid start <"$note" && [ -n "$start" ] && [ "$(started "$pid")" = "$start" ] && is_sshd "$pid"; then
  kill "$pid"
  tries=50
  while [ "$(started "$pid")" = "$start" ] && [ "$tries" -gt 0 ]; do
    tries=$((tries - 1))
    sleep 0.1
  done
fi

if is_sshd "$sshd"; then
  echo "$sshd $(started "$sshd")" >"$note"
fi
echo ready
exec cat >/dev/null
