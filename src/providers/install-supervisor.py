"""Private Linux subreaper for one dashboard installation."""

import ctypes
import os
import select
import signal
import subprocess
import sys
import time

PR_SET_CHILD_SUBREAPER = 36
WAIT_ALL = 0x40000000  # Linux __WALL includes children with non-SIGCHLD signals.
CHILDREN = "/proc/thread-self/children"


def namespace_pids(pid):
    # procfs can be mounted in an ancestor PID namespace. Signals always
    # use our own namespace, even if a child entered a nested one.
    with open(f"/proc/{pid}/status") as status:
        for line in status:
            if line.startswith("NSpid:"):
                return list(map(int, line.split()[1:]))
    raise RuntimeError("PID namespace mapping unavailable")


def drain():
    # Killing direct children causes their descendants to be adopted here,
    # even after setsid or a double fork. Only ECHILD proves the tree empty.
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG | WAIT_ALL)
        except ChildProcessError:
            return
        if pid:
            continue
        with open(CHILDREN) as children:
            pids = children.read().split()
        # Single-threaded, no asynchronous reaping: an exited child's PID
        # cannot be reused between reading the list and sending the signal.
        for child in pids:
            try:
                os.kill(namespace_pids(child)[depth], signal.SIGKILL)
            except ProcessLookupError:
                pass
        time.sleep(0.01)


def run():
    # The daemon closes stdin on cancellation, deadline or disconnect.
    # Neither control channel reaches the installer.
    print("starting", flush=True)
    try:
        child = subprocess.Popen(
            sys.argv[1:], stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        while child.poll() is None:
            if select.select([0], [], [], 0.025)[0]:
                break
        return child.returncode == 0
    except OSError:
        return False
    finally:
        drain()
        print("empty", flush=True)


depth = len(namespace_pids("self")) - 1
if ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
    sys.exit(1)
with open(CHILDREN) as children:
    children.read()
if len(sys.argv) > 1:
    sys.exit(0 if run() else 1)
