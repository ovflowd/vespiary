/*
 * Bash pieces the runner units' scripts share: how root takes a credential
 * from the daemon's or the orchestrator's directory without following or
 * opening anything its writer could swap, and how a unit's user reads the
 * daemon's flags without evaluating them. Kept in one place so the Claude,
 * Codex and GitHub scripts cannot drift apart.
 */

/**
 * What every script built from `CREDENTIAL_FUNCTIONS` carries, so the
 * doctor can tell one from before them (a GitHub `slot-credential` that
 * read the daemon's uid from the directory it was checking).
 */
export const CREDENTIAL_MARK = '# credential checks: v2';

/**
 * The functions root's credential scripts share. A script sets `writer`
 * (the uid that must own the directory and the file, named at install,
 * never read from the directory), `max` (the largest file it accepts),
 * `subject` (what a refusal names), `held` (a directory of its own in
 * root's spool, deleted on a refusal) and, to hand the credential on,
 * `user` (who gets it) before calling them.
 *
 * `enter` changes into the writer's directory once it checked it, so later
 * names are relative to the directory it checked: swapping the directory
 * for a link afterwards changes nothing. `accept` checks a name, never what
 * a link points at: a regular, single-link 0600 file of the writer, no
 * larger than `max`.
 *
 * A single-use file is `take`n: renamed into `held`, which moves the entry
 * itself and puts it out of the writer's reach, then checked there. A file
 * the writer keeps is `fetch`ed: root never opens it, but reads it as the
 * writer, without following a link or waiting on a FIFO, so a name swapped
 * after the check gives nothing the writer could not read itself. Either
 * leaves at most `max` bytes in `$held/copy`, as the writer may still hold
 * the file open and grow it; `hand` gives `user` a 0400 copy of that.
 */
export const CREDENTIAL_FUNCTIONS = `${CREDENTIAL_MARK}
refuse() {
  [ -z "$held" ] || rm -rf -- "$held"
  echo "$subject refused: $1" >&2
  exit 1
}
# Enters the writer's directory and stays there: later names are relative to it.
enter() {
  [ -d "$1" ] && [ ! -L "$1" ] || refuse "no directory $1"
  cd -P -- "$1" || refuse "cannot enter $1"
  [ "$(stat -c %u -- .)" = "$writer" ] || refuse "$1 is not its writer's"
}
# Owner, mode, links and size of a regular file, never of what a link points at, or nothing.
facts() {
  local type rest
  read -r type rest < <(stat -c '%f %u %a %h %s' -- "$1")
  (( (16#$type & 0xF000) == 0x8000 )) && printf '%s\\n' "$rest"
}
accept() {
  local owner mode links size
  read -r owner mode links size < <(facts "$1") || refuse "not a regular file"
  [ "$owner" = "$writer" ] || refuse "not its writer's"
  [ "$mode" = 600 ] || refuse "mode $mode"
  [ "$links" = 1 ] || refuse "linked elsewhere"
  [ "$size" -le "$max" ] || refuse "too large"
}
# Refuses a copy that is empty or larger than max.
sized() {
  local size
  size=$(stat -c %s -- "$held/copy")
  [ "$size" -gt 0 ] || refuse "empty"
  [ "$size" -le "$max" ] || refuse "too large"
}
take() {
  mv -T -- "$1" "$held/taken" || refuse "missing"
  accept "$held/taken"
  head -c "$((max + 1))" -- "$held/taken" >"$held/copy"
  sized
}
fetch() {
  accept "$1"
  setpriv --reuid="$writer" --regid="$(id -g -- "$writer")" --clear-groups --no-new-privs -- \\
    dd if="$1" iflag=nofollow,nonblock,count_bytes count="$((max + 1))" status=none >"$held/copy" ||
    refuse "unreadable"
  sized
}
hand() {
  install -m 0400 -o "$user" -g "$user" -T -- "$held/copy" "$1"
  rm -rf -- "$held"
}
`;

/**
 * Appends the words of the `$var=` line of `$file`, a file the daemon
 * wrote, to the positional parameters, then runs them. Each word must be a
 * plain word: the file is only read here, never loaded by systemd or
 * evaluated, so none of it reaches a root command or a shell.
 */
export const FLAG_READER = `while IFS= read -r line || [ -n "$line" ]; do
  [ "\${line%%=*}" = "$var" ] || continue
  read -r -a words <<<"\${line#*=}"
  for word in "\${words[@]}"; do
    if [[ ! $word =~ ^[A-Za-z0-9_./:@%+=,-]+$ ]]; then
      echo "runner flag refused: not a plain word" >&2
      exit 2
    fi
    set -- "$@" "$word"
  done
done <"$file"
exec "$@"
`;
