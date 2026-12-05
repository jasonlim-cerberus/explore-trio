"""Keep a password-authenticated Cockpit session available between browser visits."""
import asyncio
import json
import os
from pathlib import Path
import pwd
import re
import select
import ssl
import subprocess
import sys
import time

from aiohttp import ClientSession, ClientTimeout, WSMsgType


LIFETIMES = {"trio-access": 7 * 86400, "trio-archive": 86400}
ORIGIN = "https://localhost:9090"
CERT = "/etc/cockpit/ws-certs.d/60-trio.crt"


async def hold(cookie, lifetime):
    # Both connections join the existing VM session. This connection carries only
    # Cockpit control frames and never opens a shell, PTY, or dashboard channel.
    context = ssl.create_default_context(cafile=CERT)
    timeout = ClientTimeout(total=None, connect=4)
    async with ClientSession(timeout=timeout, trust_env=False) as client:
        async with client.ws_connect(ORIGIN + "/cockpit/socket", ssl=context, origin=ORIGIN,
                                     protocols=("cockpit1",), headers={"Cookie": "cockpit=" + cookie},
                                     max_msg_size=65536, heartbeat=45) as ws:
            first = await ws.receive(timeout=5)
            if first.type != WSMsgType.TEXT or not first.data.startswith("\n"):
                return
            init = json.loads(first.data[1:])
            if init.get("command") != "init" or init.get("problem"):
                return
            await ws.send_str('\n{"command":"init","version":1}')
            print(f"held {lifetime}", flush=True)
            # The launching Cockpit stream can now exit while the lease stays alive.
            sys.stdout.close()
            end = time.monotonic() + lifetime
            while (remaining := end - time.monotonic()) > 0:
                try:
                    msg = await ws.receive(timeout=remaining)
                except asyncio.TimeoutError:
                    break
                if msg.type in (WSMsgType.CLOSED, WSMsgType.CLOSING, WSMsgType.CLOSE, WSMsgType.ERROR):
                    return
                if msg.type == WSMsgType.TEXT and msg.data.startswith("\n"):
                    packet = json.loads(msg.data[1:])
                    if packet.get("command") == "ping":
                        await ws.send_str("\n" + json.dumps({**packet, "command": "pong"}))
            await ws.send_str('\n{"command":"logout","disconnect":true}')
            try:
                await ws.receive(timeout=2)
            except asyncio.TimeoutError:
                pass


def main():
    role = pwd.getpwuid(os.geteuid()).pw_name
    lifetime = LIFETIMES.get(role)
    token = sys.stdin.buffer.readline(4099).rstrip(b"\n")
    if not lifetime or not re.fullmatch(rb"[A-Za-z0-9+/=_%.:-]{1,4096}", token):
        return 1
    if sys.argv[1:] == ["--hold"]:
        asyncio.run(hold(token.decode("ascii"), lifetime))
        return 0
    if sys.argv[1:]:
        return 1
    child = subprocess.Popen([sys.executable, "-I", str(Path(__file__).resolve()), "--hold"],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             start_new_session=True, cwd="/")
    try:
        # Never put a bearer credential in argv, environment, a file, or a log.
        with child.stdin:
            child.stdin.write(token + b"\n")
        with child.stdout:
            ready = bool(select.select([child.stdout], [], [], 9)[0])
            if ready and child.stdout.readline(40).strip() == f"held {lifetime}".encode():
                print(f"held {lifetime}", flush=True)
                return 0
    finally:
        if child.stdout and not child.stdout.closed:
            child.stdout.close()
    if child.poll() is None:
        child.terminate()
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit("Session persistence unavailable.")
