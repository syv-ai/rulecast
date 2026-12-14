import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time

spec = json.loads(sys.argv[1])
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 140, 0, 0))
keys = ["PATH", "TERM", "LANG", "HOME", "CODEX_HOME", "PI_CODING_AGENT_DIR", "RULECAST_HOME", "RULECAST_PI_CLI"]
env = {key: os.environ[key] for key in keys if key in os.environ}
env["TERM"] = env.get("TERM", "xterm-256color")
child = subprocess.Popen(spec["argv"], stdin=slave, stdout=slave, stderr=slave, cwd=spec["cwd"], env=env, start_new_session=True)
os.close(slave)
transcript = ""
position = 0
next_action = 0
started = time.monotonic()
status = "timeout"
try:
    while time.monotonic() - started < spec.get("timeout", 35):
        ready, _, _ = select.select([master], [], [], 0.05)
        if ready:
            try:
                data = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not data:
                break
            transcript += data.decode("utf-8", errors="replace")
            if len(transcript) > 4000000:
                raise RuntimeError("PTY transcript exceeded limit")
        actions = spec.get("actions", [])
        if next_action < len(actions):
            action = actions[next_action]
            if action["wait"] in transcript[position:]:
                position = len(transcript)
                time.sleep(action.get("delay", 0))
                os.write(master, action["send"].encode())
                next_action += 1
        if next_action == len(actions) and spec.get("until") and spec["until"] in transcript[position:]:
            status = "observed"
            break
        if child.poll() is not None:
            status = "exited"
            break
finally:
    try:
        os.killpg(child.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        child.wait(timeout=2)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        child.wait()
    os.close(master)
    print(json.dumps({"status": status, "actions": next_action, "transcript": transcript, "code": child.returncode}))
