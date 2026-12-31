"""Run a check with exclusive use of an iOS simulator. PHONE names the device and carries its UDID to the check."""

import fcntl
import json
import os
import resource
import signal
import subprocess
import sys
from pathlib import Path
from time import monotonic


def expired(*_):
    raise TimeoutError


def interrupted(signum, _):
    raise SystemExit(128 + signum)


def run(args, deadline, *, capture=False, lock=None):
    remaining = deadline - monotonic()
    if remaining <= 0:
        expired()
    child = subprocess.Popen(
        args, start_new_session=True, stdout=subprocess.PIPE if capture else None,
        pass_fds=() if lock is None else (lock.fileno(),),
    )
    try:
        output, _ = child.communicate(timeout=remaining)
    except BaseException:
        try:
            os.killpg(child.pid, signal.SIGTERM)
            child.wait(timeout=2)
        except (ProcessLookupError, subprocess.TimeoutExpired):
            pass
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        child.wait(timeout=2)
        raise
    if child.returncode:
        raise SystemExit(child.returncode if child.returncode > 0 else 128 - child.returncode)
    return output


def select_device(deadline, wanted, *, exact=False):
    listing = json.loads(run(["xcrun", "simctl", "list", "--json"], deadline, capture=True))
    types = {t["identifier"]: t["name"] for t in listing["devicetypes"] if t.get("productFamily") == "iPhone"}
    pool = [
        device
        for runtime in listing["runtimes"]
        if runtime["platform"] == "iOS" and runtime["isAvailable"]
        for device in listing["devices"].get(runtime["identifier"], [])
        if device["isAvailable"]
    ]
    if wanted:
        choices = [d for d in pool if d["udid"] == wanted.upper()]
        if not choices and not exact:
            choices = [d for d in pool if d["name"] == wanted]
        if len(choices) > 1:
            raise ValueError("Ambiguous simulator name. Set PHONE to a UDID.")
    else:
        choices = [d for d in pool if types.get(d["deviceTypeIdentifier"]) == d["name"]]
        choices.sort(key=lambda d: {"Booted": 0, "Booting": 1}.get(d["state"], 2))
    if not choices:
        raise ValueError("No matching iOS simulator. Set PHONE to an available name or UDID.")
    return choices[0]


def check(seconds, command):
    begin = monotonic()
    deadline = begin + seconds
    device = select_device(deadline, os.getenv("PHONE"))
    udid = device["udid"]
    directory = Path.home() / "Library/Caches/okisdev.foundation/simulators"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Keep the inode. A waiter on an unlinked file would miss the next owner's lock.
    with (directory / udid).open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(f"Waiting for simulator {udid}.", file=sys.stderr, flush=True)
            signal.setitimer(signal.ITIMER_REAL, max(0.001, deadline - monotonic()))
            try:
                fcntl.flock(lock, fcntl.LOCK_EX)
            finally:
                signal.setitimer(signal.ITIMER_REAL, 0)

            device = select_device(deadline, udid, exact=True)

        acquired = monotonic()
        starts = int(device["state"] == "Shutdown")
        print(f"Simulator {udid} ({device['state']}).", file=sys.stderr, flush=True)
        ready = None
        try:
            run(["xcrun", "simctl", "bootstatus", udid, "-b"], deadline, lock=lock)
            if select_device(deadline, udid, exact=True)["state"] != "Booted":
                raise ValueError("Simulator did not finish starting.")
            ready = monotonic()
            os.environ["PHONE"] = udid
            run(command, deadline, lock=lock)
        finally:
            end = monotonic()
            usage = resource.getrusage(resource.RUSAGE_CHILDREN)
            print(
                f"Simulator starts={starts} wait={acquired - begin:.2f}s "
                f"ready={(ready or end) - acquired:.2f}s run={end - (ready or end):.2f}s "
                f"child_cpu={usage.ru_utime + usage.ru_stime:.2f}s",
                file=sys.stderr,
            )


if __name__ == "__main__":
    if len(sys.argv) < 3 or not sys.argv[1].isdecimal() or int(sys.argv[1]) < 1:
        sys.exit("Usage: simulator.py <seconds> <command> [args...]")
    signal.signal(signal.SIGALRM, expired)
    for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(signum, interrupted)
    try:
        check(int(sys.argv[1]), sys.argv[2:])
    except (TimeoutError, subprocess.TimeoutExpired):
        print("Simulator check timed out.", file=sys.stderr)
        sys.exit(124)
    except (OSError, ValueError) as error:
        sys.exit(str(error))
