#!/usr/bin/python3
"""Pont Bluetooth RFCOMM pour phone-remote.

Même protocole JSON que le WebSocket, sur un canal RFCOMM : l'app peut piloter
le pc sans Wi-Fi. Le pc doit être jumelé avec le téléphone (une seule fois,
dans les réglages Bluetooth), puis l'app se connecte sur le canal indiqué.

    python3 bt_bridge.py [canal]        # canal 4 par défaut
"""
import asyncio
import hmac
import json
import os
import socket
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from engine import Session, log  # noqa: E402

ANY = "00:00:00:00:00:00"
CONF = Path(__file__).resolve().parent.parent / "config.json"


def token():
    try:
        return json.loads(CONF.read_text())["token"]
    except (OSError, ValueError, KeyError):
        return ""


def adapter_mac():
    for p in Path("/sys/class/bluetooth").glob("hci*"):
        try:
            return (p / "address").read_text().strip()
        except OSError:
            pass
    try:
        import subprocess
        out = subprocess.run(["bluetoothctl", "list"], capture_output=True, text=True, timeout=4).stdout
        for line in out.splitlines():
            if line.startswith("Controller "):
                return line.split()[1]
    except (OSError, subprocess.SubprocessError):
        pass
    return ""


def free_channel():
    """Premier canal RFCOMM libre entre 4 et 15 (None sans adaptateur)."""
    for ch in range(4, 16):
        s = socket.socket(socket.AF_BLUETOOTH, socket.SOCK_STREAM, socket.BTPROTO_RFCOMM)
        try:
            s.bind((ANY, ch))
            return ch
        except OSError:
            continue
        finally:
            s.close()
    return None


def make_server(channel):
    srv = socket.socket(socket.AF_BLUETOOTH, socket.SOCK_STREAM, socket.BTPROTO_RFCOMM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((ANY, channel))
    srv.listen(1)
    srv.setblocking(False)
    return srv


class Sink:
    """Sortie asynchrone vers la socket (sérialisée par une file)."""

    def __init__(self, conn):
        self.conn = conn
        self.q = asyncio.Queue()

    async def send_json(self, obj):
        await self.q.put((json.dumps(obj, ensure_ascii=False) + "\n").encode())

    async def writer(self, loop):
        while True:
            line = await self.q.get()
            if line is None:
                return
            try:
                await loop.sock_sendall(self.conn, line)
            except OSError:
                return


async def handle(conn, loop, want):
    peer = "?"
    sink = Sink(conn)
    wt = asyncio.ensure_future(sink.writer(loop))
    buf = b""
    sess = None
    pump = None

    async def send(obj):
        await sink.send_json(obj)

    try:
        # poignée de main : le premier message porte le token
        hello = None
        while hello is None:
            while b"\n" not in buf:
                chunk = await asyncio.wait_for(loop.sock_recv(conn, 512), timeout=15)
                if not chunk:
                    return
                buf += chunk
            line, buf = buf.split(b"\n", 1)
            line = line.strip(b"\x00 \r")
            if line:
                hello = json.loads(line)
        # la clé est obligatoire : un appareil jumelé ne suffit pas à piloter le PC
        if not (isinstance(hello, dict) and want and hmac.compare_digest(str(hello.get("k", "")), want)):
            await send({"t": "hello", "ok": False})
            await asyncio.sleep(0.3)
            log("bt refusé : clé absente ou fausse")
            return
        await send({"t": "hello", "ok": True})
        log("bt client", peer)

        sess = Session(sink)
        pump = asyncio.ensure_future(sess.pump())
        while True:
            while b"\n" not in buf:
                chunk = await loop.sock_recv(conn, 4096)
                if not chunk:
                    return
                buf += chunk
            line, buf = buf.split(b"\n", 1)
            line = line.strip(b"\x00 \r")
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if isinstance(msg, dict):
                await sess.q.put(msg)
    except (OSError, asyncio.TimeoutError):
        pass
    finally:
        if sess is not None:
            await sess.q.put(None)
        if pump is not None:
            pump.cancel()
        await sink.q.put(None)
        wt.cancel()
        try:
            conn.close()
        except OSError:
            pass
        log("bt client out")


async def serve(channel):
    loop = asyncio.get_running_loop()
    srv = make_server(channel)
    mac = adapter_mac()
    log(f"bt listening channel {channel} on {mac or '?'}")
    print(f"canal {channel} · {mac or 'adaptateur inconnu'}", flush=True)
    print("jumelle ce pc depuis le téléphone, puis connecte l'app en Bluetooth.", flush=True)
    while True:
        conn, addr = await loop.sock_accept(srv)
        peer = addr[0] if isinstance(addr, tuple) else str(addr)
        try:
            await handle_peer(conn, loop, peer)
        except Exception as exc:                     # noqa: BLE001
            log("bt erreur", exc)


async def handle_peer(conn, loop, peer):
    await handle(conn, loop, token())


def main():
    channel = 4
    for a in sys.argv[1:]:
        if a.isdigit():
            channel = int(a)
    try:
        asyncio.run(serve(channel))
    except KeyboardInterrupt:
        pass
    except PermissionError:
        print("canal réservé : relance avec sudo, ou choisis un canal ≥ 4.", file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
