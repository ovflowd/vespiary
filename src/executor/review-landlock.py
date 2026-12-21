"""Run standalone review npm under Landlock on hosts with older setpriv."""

import ctypes
import os
import struct
import sys

# Linux x86-64 and arm64 syscall numbers. Requiring TRUNCATE (ABI 3)
# makes older kernels reject the ruleset instead of dropping protection.
CREATE_RULESET, ADD_RULE, RESTRICT_SELF = 444, 445, 446
RULE_PATH_BENEATH = 1
PR_SET_NO_NEW_PRIVS = 38
WRITE_FILE = 1 << 1
TRUNCATE = 1 << 14
# REMOVE_DIR through REFER, including MAKE_SYM.
WRITES = WRITE_FILE | sum(1 << bit for bit in range(4, 14)) | TRUNCATE

libc = ctypes.CDLL(None, use_errno=True)


def checked(result):
    if result < 0:
        error = ctypes.get_errno()
        sys.exit(f"Review install requires Landlock ABI 3 or bubblewrap: {os.strerror(error)}")
    return result


def allow(path, rights):
    fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
    try:
        rule = struct.pack("=Qi", rights, fd)
        checked(libc.syscall(ADD_RULE, ruleset, RULE_PATH_BENEATH, rule, 0))
    finally:
        os.close(fd)


attr = struct.pack("=Q", WRITES)
ruleset = checked(libc.syscall(CREATE_RULESET, attr, len(attr), 0))
allow("/dev/null", WRITE_FILE | TRUNCATE)
for root in sys.argv[1:3]:
    allow(root, WRITES)
checked(libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0))
checked(libc.syscall(RESTRICT_SELF, ruleset, 0))
os.close(ruleset)
# With only the two roots the caller is probing sandbox support.
if len(sys.argv) > 3:
    os.execvp(sys.argv[3], sys.argv[3:])
