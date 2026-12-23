/**
 * What root's reset scripts for Claude and GitHub slots carry since they work
 * in a slot's directories as `SLOT_DIRS_SHELL` says, so the doctor can tell
 * one from before.
 */
export const RESET_MARK = '# slot reset: v1';

/**
 * How root works on the directories of a slot's user. They may hold links
 * the session left, and a process of that user may still change them while
 * root is at work. So root only deletes one whole and makes it again, by its
 * name in a directory of root's, where nobody can swap it, and `rm` follows
 * no link below it. Everything in between runs as the slot's user, which can
 * reach nothing it could not reach before.
 *
 * `fill_home` copies the skeleton. An admin may keep files there that only
 * root can read, so root reads and the slot's user writes, with the modes
 * they have. The home keeps its own mode, not the skeleton's.
 *
 * A script sets `uid` and `gid` first; `as_slot` goes before a command.
 */
export const SLOT_DIRS_SHELL = `${RESET_MARK}
# Root only deletes a slot's directories whole and makes them again. In them it works as the slot's user: a link the
# session left, or a process of it that still runs, must not lead root anywhere.
as_slot=(setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs --)
# fill_home <skeleton> <home>: root reads, as some files may be closed to others; the slot's user writes.
fill_home() {
  tar -C "$1" -cf - . | "\${as_slot[@]}" tar -C "$2" --no-overwrite-dir -xf -
}
`;
