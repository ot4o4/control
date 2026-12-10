#!/usr/bin/env python3
"""Control — serveur pour Windows et macOS (même protocole que phone-remote sous Linux).

Le téléphone (appli Control sur Android, ou appli web sur iPhone) envoie gestes, touches et actions
par WebSocket ; ce serveur les rejoue. Clé obligatoire (?k=…), découverte UDP sur le réseau local.

    python control_server.py            # affiche le lien et un QR à scanner

Ce qu'il fait : pavé, clavier, raccourcis, presse-papiers, applications, gestionnaire des tâches,
fichiers dans les deux sens (dossier ~/Control), aperçu de l'écran, mode jeu (clavier + souris ;
manette Xbox sous Windows avec « pip install vgamepad »), appli web pour iPhone et iPad, mises à
jour de l'appli Android (APK livré dans le dossier updates/).

macOS : autoriser le terminal (ou Python) dans Réglages Système > Confidentialité et sécurité >
Accessibilité (clavier, souris) et Enregistrement de l'écran (aperçu).
Variables : CONTROL_PORT (8765), CONTROL_DISCO_PORT (8766), CONTROL_DRY=1 (journal sans injection).
"""
import asyncio
import ctypes
import hmac
import io
import json
import os
import platform
import secrets
import socket
import subprocess
import sys
import time
import urllib.parse
from pathlib import Path

from aiohttp import WSMsgType, web

VERSION = "10.66"
PORT = int(os.environ.get("CONTROL_PORT", "8765"))
DISCO_PORT = int(os.environ.get("CONTROL_DISCO_PORT", "8766"))
DRY = os.environ.get("CONTROL_DRY") == "1"
SYSTEM = platform.system()                      # "Windows", "Darwin", "Linux"
OS_NAME = {"Windows": "windows", "Darwin": "macos"}.get(SYSTEM, "linux")
HERE = Path(__file__).resolve().parent
WEB = HERE / "web"                              # l'appli (la même que dans l'APK), servie aux iPhone
UPD = HERE / "updates"                          # control.apk + update.json : mise à jour des téléphones Android
CONF = Path.home() / ".control-server" / "config.json"
SHARE = Path.home() / "Control"                 # dossier partagé avec le téléphone
MAX_UP = 4 << 30
TOKEN = ""
CLIENTS = set()
FROM_PHONE = set()


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


# ------------------------------------------------------------------ injection
class Injector:
    """Souris et clavier via pynput. « super » = touche Windows ou ⌘ Cmd, « alt » = Alt ou ⌥ Option."""

    def __init__(self):
        self.ok = False
        if DRY:
            return
        try:
            from pynput.keyboard import Controller as K, Key, KeyCode
            from pynput.mouse import Controller as M, Button
        except Exception as exc:                  # noqa: BLE001
            log("pynput indisponible :", exc, "(pip install pynput)")
            return
        self.k, self.m, self.Key, self.KeyCode, self.Button = K(), M(), Key, KeyCode, Button
        Kk = Key
        self.named = {
            "super": Kk.cmd, "ctrl": Kk.ctrl, "shift": Kk.shift, "alt": Kk.alt,
            "esc": Kk.esc, "tab": Kk.tab, "enter": Kk.enter, "space": Kk.space,
            "backspace": Kk.backspace, "delete": Kk.delete, "home": Kk.home, "end": Kk.end,
            "pgup": Kk.page_up, "pgdn": Kk.page_down, "up": Kk.up, "down": Kk.down,
            "left": Kk.left, "right": Kk.right, "capslock": Kk.caps_lock,
            "volume_up": Kk.media_volume_up, "volume_down": Kk.media_volume_down,
            "mute": Kk.media_volume_mute, "play": Kk.media_play_pause,
            "next": Kk.media_next, "prev": Kk.media_previous,
        }
        for n in range(1, 21):
            if hasattr(Kk, f"f{n}"):
                self.named[f"f{n}"] = getattr(Kk, f"f{n}")
        for opt in ("insert", "print_screen"):
            if hasattr(Kk, opt):
                self.named["print" if opt == "print_screen" else opt] = getattr(Kk, opt)
        self.chars = {"equal": "=", "minus": "-", "dot": ".", "comma": ",", "slash": "/",
                      "grave": "`", "semicolon": ";", "quote": "'", "lbracket": "[", "rbracket": "]"}
        self.btn = {"l": Button.left, "r": Button.right, "m": Button.middle}
        self.sx = self.sy = 0.0
        self.ok = True

    def key_of(self, name):
        name = str(name or "").lower()
        if name in self.named:
            return self.named[name]
        ch = self.chars.get(name, name)
        if len(ch) == 1:
            return self.KeyCode.from_char(ch)
        return None

    def move(self, dx, dy):
        if self.ok:
            self.m.move(int(dx), int(dy))

    def scroll(self, dx, dy):
        if not self.ok:
            return
        # le téléphone envoie des pixels ; la molette compte en crans (≈ 40 px)
        self.sx += dx / 40.0
        self.sy += dy / 40.0
        ix, iy = int(self.sx), int(self.sy)
        if ix or iy:
            self.sx -= ix
            self.sy -= iy
            self.m.scroll(ix, -iy)

    def click(self, b, action):
        if not self.ok:
            return
        btn = self.btn.get(b, self.btn["l"])
        if action == "down":
            self.m.press(btn)
        elif action == "up":
            self.m.release(btn)
        else:
            self.m.click(btn)

    def tap(self, name, mods=(), n=1):
        if not self.ok:
            return
        key = self.key_of(name)
        if key is None:
            return
        held = [self.key_of(m) for m in mods]
        held = [h for h in held if h is not None]
        for h in held:
            self.k.press(h)
        try:
            for _ in range(max(1, min(int(n or 1), 30))):
                self.k.press(key)
                self.k.release(key)
        finally:
            for h in reversed(held):
                self.k.release(h)

    def type(self, text):
        if self.ok and text:
            # espaces insécables du clavier du téléphone (français : avant ? ! : ;) → espaces normaux
            self.k.type(text.replace(" ", " ").replace(" ", " "))


INJ = Injector()


# ------------------------------------------------------------------ mode jeu
# Profil clavier par POSITION de touche (ZQSD sur AZERTY, WASD sur QWERTY), comme un vrai clavier
# de jeu : codes de balayage sous Windows, codes virtuels (physiques) sous macOS.
GP_BITS = ("a", "b", "x", "y", "lb", "rb", "back", "start", "guide", "ls", "rs", "up", "down", "left", "right")
_WIN_SC = {"a": 0x39, "b": 0x2E, "x": 0x12, "y": 0x13, "lb": 0x22, "rb": 0x21, "back": 0x0F, "start": 0x01,
           "ls": 0x2A, "rs": 0x2F, "up": 0xE048, "down": 0xE050, "left": 0xE04B, "right": 0xE04D,
           "W": 0x11, "A": 0x1E, "S": 0x1F, "D": 0x20}
_MAC_VK = {"a": 49, "b": 8, "x": 14, "y": 15, "lb": 5, "rb": 3, "back": 48, "start": 53,
           "ls": 56, "rs": 9, "up": 126, "down": 125, "left": 123, "right": 124,
           "W": 13, "A": 0, "S": 1, "D": 2}

if SYSTEM == "Windows":
    import ctypes.wintypes as _wt

    class _KI(ctypes.Structure):
        _fields_ = [("wVk", _wt.WORD), ("wScan", _wt.WORD), ("dwFlags", _wt.DWORD), ("time", _wt.DWORD),
                    ("dwExtraInfo", ctypes.c_size_t)]

    class _MI(ctypes.Structure):
        _fields_ = [("dx", _wt.LONG), ("dy", _wt.LONG), ("mouseData", _wt.DWORD), ("dwFlags", _wt.DWORD),
                    ("time", _wt.DWORD), ("dwExtraInfo", ctypes.c_size_t)]

    class _U(ctypes.Union):
        _fields_ = [("ki", _KI), ("mi", _MI)]

    class _INPUT(ctypes.Structure):
        _fields_ = [("type", _wt.DWORD), ("u", _U)]

    def _win_key(code, down):
        ext = code > 0xFF
        flags = 0x0008 | (0 if down else 0x0002) | (0x0001 if ext else 0)      # SCANCODE, KEYUP, EXTENDED
        inp = _INPUT(type=1, u=_U(ki=_KI(0, code & 0xFF, flags, 0, 0)))
        ctypes.windll.user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(_INPUT))


def _key(name, down):
    if DRY or not INJ.ok:
        return
    if SYSTEM == "Windows":
        _win_key(_WIN_SC[name], down)
    elif SYSTEM == "Darwin":
        k = INJ.KeyCode.from_vk(_MAC_VK[name])
        (INJ.k.press if down else INJ.k.release)(k)


class KbPad:
    """La manette devient clavier + souris : stick gauche = ZQSD (positions WASD), stick droit = souris,
    A Espace, B C, X E, Y R, LB G, RB F, Menu Échap, Affichage Tab, L3 Maj, R3 V, LT/RT clics droit/gauche."""

    def __init__(self):
        self.down = set()
        self.rx = self.ry = 0
        self.task = None

    def apply(self, b, lx, ly, rx, ry, lt, rt):
        want = {n for i, n in enumerate(GP_BITS) if (b >> i) & 1 and n != "guide"}
        for name, cond in (("W", ly < -420), ("S", ly > 420), ("A", lx < -420), ("D", lx > 420)):
            if cond:
                want.add(name)
        if lt > 500:
            want.add("LT")
        if rt > 500:
            want.add("RT")
        for n in self.down - want:
            self._press(n, False)
        for n in want - self.down:
            self._press(n, True)
        self.down = want
        self.rx, self.ry = rx, ry
        if (abs(rx) > 80 or abs(ry) > 80) and (self.task is None or self.task.done()):
            self.task = asyncio.ensure_future(self._mouse())

    def _press(self, n, down):
        if n in ("LT", "RT"):
            if INJ.ok and not DRY:
                btn = INJ.btn["r" if n == "LT" else "l"]
                (INJ.m.press if down else INJ.m.release)(btn)
            return
        _key(n, down)

    async def _mouse(self):
        fx = fy = 0.0
        while abs(self.rx) > 80 or abs(self.ry) > 80:
            sp = lambda v: 0.0 if abs(v) <= 80 else (1 if v > 0 else -1) * ((abs(v) - 80) / 920) ** 1.6 * 12
            fx += sp(self.rx)
            fy += sp(self.ry)
            dx, dy = int(fx), int(fy)
            fx -= dx
            fy -= dy
            if dx or dy:
                INJ.move(dx, dy)
            await asyncio.sleep(0.01)

    def neutral(self):
        self.rx = self.ry = 0
        for n in list(self.down):
            self._press(n, False)
        self.down = set()

    close = neutral


try:                                            # manette Xbox virtuelle (Windows, pilote ViGEmBus)
    import vgamepad as _vg                      # noqa: E402
except Exception:                               # noqa: BLE001
    _vg = None


class XPad:
    def __init__(self):
        self.p = _vg.VX360Gamepad()
        B = _vg.XUSB_BUTTON
        self.map = [B.XUSB_GAMEPAD_A, B.XUSB_GAMEPAD_B, B.XUSB_GAMEPAD_X, B.XUSB_GAMEPAD_Y,
                    B.XUSB_GAMEPAD_LEFT_SHOULDER, B.XUSB_GAMEPAD_RIGHT_SHOULDER, B.XUSB_GAMEPAD_BACK,
                    B.XUSB_GAMEPAD_START, B.XUSB_GAMEPAD_GUIDE, B.XUSB_GAMEPAD_LEFT_THUMB,
                    B.XUSB_GAMEPAD_RIGHT_THUMB, B.XUSB_GAMEPAD_DPAD_UP, B.XUSB_GAMEPAD_DPAD_DOWN,
                    B.XUSB_GAMEPAD_DPAD_LEFT, B.XUSB_GAMEPAD_DPAD_RIGHT]

    def apply(self, b, lx, ly, rx, ry, lt, rt):
        for i, btn in enumerate(self.map):
            (self.p.press_button if (b >> i) & 1 else self.p.release_button)(button=btn)
        k = 32.767                               # XInput : l'axe vertical monte vers le haut
        self.p.left_joystick(x_value=int(lx * k), y_value=int(-ly * k))
        self.p.right_joystick(x_value=int(rx * k), y_value=int(-ry * k))
        self.p.left_trigger(value=int(lt * .255))
        self.p.right_trigger(value=int(rt * .255))
        self.p.update()

    def neutral(self):
        try:
            self.p.reset()
            self.p.update()
        except Exception:                         # noqa: BLE001
            pass

    def close(self):
        self.neutral()
        del self.p


PADS = {}                                       # id du téléphone → {"dev", "mode", "t"}


def gp_get(cid, mode):
    ent = PADS.get(cid)
    if ent and ent["mode"] == mode:
        if ent["t"]:
            ent["t"].cancel()
            ent["t"] = None
        return ent["dev"]
    if ent:
        ent["dev"].close()
        PADS.pop(cid, None)
    if mode == "pad":
        if _vg is None:
            raise RuntimeError("Manette virtuelle indisponible ici : choisis « Clavier »"
                               + (" (ou installe vgamepad)" if SYSTEM == "Windows" else ""))
        dev = XPad()
    else:
        dev = KbPad()
    PADS[cid] = {"dev": dev, "mode": mode, "t": None}
    return dev


def gp_release(cid):
    ent = PADS.get(cid)
    if not ent:
        return
    ent["dev"].neutral()
    if ent["t"]:
        ent["t"].cancel()

    def drop():
        e = PADS.pop(cid, None)
        if e:
            e["dev"].close()
    ent["t"] = asyncio.get_event_loop().call_later(120 if ent["mode"] == "pad" else 1, drop)


# ------------------------------------------------------------------ système
def run(argv, timeout=5, data=None):
    try:
        p = subprocess.run(argv, input=data, capture_output=True, timeout=timeout)
        return p.returncode, p.stdout.decode(errors="replace")
    except (OSError, subprocess.TimeoutExpired) as exc:
        return 1, str(exc)


def clip_get():
    if SYSTEM == "Darwin":
        return run(["pbpaste"])[1]
    if SYSTEM == "Windows":
        return run(["powershell", "-NoProfile", "-Command", "Get-Clipboard -Raw"])[1].rstrip("\r\n")
    return run(["wl-paste", "--no-newline"])[1]


def clip_set(text):
    data = text.encode("utf-8")
    if SYSTEM == "Darwin":
        return run(["pbcopy"], data=data)[0] == 0
    if SYSTEM == "Windows":
        return run(["powershell", "-NoProfile", "-Command", "$input | Set-Clipboard"], data=data)[0] == 0
    return run(["wl-copy"], data=data)[0] == 0


def active_window():
    try:
        if SYSTEM == "Windows":
            u = ctypes.windll.user32
            h = u.GetForegroundWindow()
            n = u.GetWindowTextLengthW(h)
            buf = ctypes.create_unicode_buffer(n + 1)
            u.GetWindowTextW(h, buf, n + 1)
            return buf.value
        if SYSTEM == "Darwin":
            code, out = run(["osascript", "-e",
                             'tell application "System Events" to get name of first process whose frontmost is true'], 2)
            return out.strip() if code == 0 else ""
    except Exception:                             # noqa: BLE001
        return ""
    return ""


# Actions lancées par l'app (le reste du catalogue Windows/macOS passe par des raccourcis clavier)
ACTIONS = {
    "windows": {
        "app.browser": ["cmd", "/c", "start", "", "https://"],
        "app.files": ["explorer"],
        "app.terminal": ["cmd", "/c", "start", "", "wt"],
        "app.settings": ["cmd", "/c", "start", "", "ms-settings:"],
        "app.taskmgr": ["taskmgr"],
        "sys.lock": ["rundll32.exe", "user32.dll,LockWorkStation"],
        "disp.off": ["powershell", "-NoProfile", "-Command",
                     "(Add-Type '[DllImport(\"user32.dll\")]public static extern int SendMessage(int h,int m,int w,int l);' -Name a -Pas)::SendMessage(-1,0x0112,0xF170,2)"],
    },
    "macos": {
        "app.browser": ["open", "-a", "Safari"],
        "app.files": ["open", os.path.expanduser("~")],
        "app.terminal": ["open", "-a", "Terminal"],
        "app.settings": ["open", "-a", "System Settings"],
        "app.taskmgr": ["open", "-a", "Activity Monitor"],
        "disp.off": ["pmset", "displaysleepnow"],
    },
}


def do_action(aid):
    argv = ACTIONS.get(OS_NAME, {}).get(aid)
    if not argv:
        return f"rien à lancer pour « {aid} » sur {OS_NAME}"
    if DRY:
        return "ok — (essai) " + " ".join(argv)
    code, out = run(argv, timeout=20)
    return ("ok" if code == 0 else f"code {code}") + " — " + " ".join(argv) + ("\n" + out.strip() if out.strip() else "")


# ---- gestionnaire des tâches : seulement les processus de l'utilisateur ----
PROTECTED = {"explorer.exe", "dwm.exe", "winlogon.exe", "csrss.exe", "sihost.exe", "loginwindow", "WindowServer",
             "Dock", "SystemUIServer", "python", "python.exe", "pythonw.exe", "Python"}


def task_list():
    apps, procs = [], []
    if SYSTEM == "Windows":
        import csv
        user = os.environ.get("USERNAME", "")
        _, out = run(["tasklist", "/v", "/fo", "csv", "/nh", "/fi", f"USERNAME eq {user}"], timeout=10)
        for row in csv.reader(io.StringIO(out)):
            if len(row) < 9 or not row[1].isdigit():
                continue
            name, pid, mem, title = row[0], int(row[1]), row[4], row[8]
            mem_mb = int("".join(ch for ch in mem if ch.isdigit()) or 0) // 1024
            procs.append({"pid": pid, "name": name, "cpu": None, "mem": None, "mb": mem_mb})
            if title and title != "N/A":
                apps.append({"pid": pid, "name": name, "title": title[:120]})
        procs.sort(key=lambda p: -p["mb"])
    elif SYSTEM == "Darwin":
        code, out = run(["osascript", "-e", 'tell application "System Events" to get {name, unix id} of '
                         '(every process whose background only is false)'], 5)
        if code == 0:
            items = [x.strip() for x in out.strip().split(",")]
            half = len(items) // 2
            for name, pid in zip(items[:half], items[half:]):
                if pid.isdigit():
                    apps.append({"pid": int(pid), "name": name, "title": ""})
        _, out = run(["ps", "-U", str(os.getuid()), "-o", "pid=,pcpu=,pmem=,comm=", "-r"])
        for line in out.splitlines():
            parts = line.split(None, 3)
            if len(parts) == 4 and parts[0].isdigit():
                procs.append({"pid": int(parts[0]), "cpu": float(parts[1]), "mem": float(parts[2]),
                              "name": os.path.basename(parts[3])[:40]})
    return {"t": "tasks", "os": OS_NAME, "apps": apps, "procs": procs[:60]}


def task_kill(ev):
    try:
        pid = int(ev.get("pid"))
    except (TypeError, ValueError):
        return "processus inconnu"
    if pid <= 4 or pid == os.getpid():
        return "refusé : processus protégé"
    mine = {p["pid"]: p["name"] for p in task_list()["procs"]}
    if SYSTEM == "Darwin":
        _, out = run(["ps", "-U", str(os.getuid()), "-o", "pid=,comm="])
        mine = {int(l.split(None, 1)[0]): os.path.basename(l.split(None, 1)[1]) for l in out.splitlines()
                if l.strip() and l.split(None, 1)[0].isdigit() and len(l.split(None, 1)) == 2}
    if pid not in mine:
        return "refusé : ce processus n'est pas à toi (ou il est déjà arrêté)"
    if mine[pid] in PROTECTED:
        return f"refusé : {mine[pid]} fait tourner ta session"
    if DRY:
        return f"ok — (essai) arrêt de {mine[pid]} ({pid})"
    if SYSTEM == "Windows":
        argv = ["taskkill", "/PID", str(pid)] + (["/F"] if ev.get("force") else [])
        code, out = run(argv, timeout=10)
        return ("ok — " if code == 0 else f"code {code} — ") + out.strip()[:200]
    import signal
    try:
        os.kill(pid, signal.SIGKILL if ev.get("force") else signal.SIGTERM)
    except OSError as exc:
        return f"échec : {exc}"
    return f"ok — {'arrêt forcé' if ev.get('force') else 'fermeture demandée'} : {mine[pid]} ({pid})"


# ---- fichiers : le dossier ~/Control est partagé avec le téléphone ----
def share_names():
    try:
        return {e.name for e in os.scandir(SHARE) if e.is_file() and not e.name.startswith(".")}
    except OSError:
        return set()


def share_list():
    SHARE.mkdir(parents=True, exist_ok=True)
    items = []
    for e in os.scandir(SHARE):
        if e.is_file() and not e.name.startswith("."):
            st = e.stat()
            items.append({"n": e.name, "size": st.st_size, "mt": int(st.st_mtime)})
    items.sort(key=lambda x: -x["mt"])
    return {"t": "files", "dir": "~/Control", "list": items[:300]}


def share_path(name):
    name = str(name or "")
    if not name or "/" in name or "\\" in name or name.startswith(".") or "\x00" in name or ":" in name:
        return None
    p = SHARE / name
    return p if p.is_file() else None


def safe_name(raw):
    name = os.path.basename(str(raw or "").replace("\\", "/")).strip().lstrip(".")
    name = "".join(ch for ch in name if ch not in '<>:"|?*\x00' and ord(ch) >= 32)[:160]
    return name or "fichier"


def unique(folder, name):
    p = folder / name
    stem, suf = os.path.splitext(name)
    i = 2
    while p.exists():
        p = folder / f"{stem} ({i}){suf}"
        i += 1
    return p


def open_file(p):
    if DRY:
        return
    if SYSTEM == "Windows":
        os.startfile(str(p))                      # noqa: S606
    elif SYSTEM == "Darwin":
        run(["open", str(p)])
    else:
        run(["xdg-open", str(p)])


def update_info():
    try:
        j = json.loads((UPD / "update.json").read_text(encoding="utf-8"))
        apk = UPD / "control.apk"
        if not apk.is_file():
            return None
        return {"code": int(j["code"]), "name": str(j["name"]), "notes": str(j.get("notes", ""))[:700],
                "size": apk.stat().st_size, "sha256": str(j.get("sha256", ""))}
    except (OSError, ValueError, KeyError, TypeError):
        return None


def screenshot(width=960, quality=55):
    """Aperçu de l'écran (JPEG). macOS : autoriser « Enregistrement de l'écran » pour le terminal."""
    import mss
    from PIL import Image
    with mss.mss() as s:
        g = s.grab(s.monitors[1])
        im = Image.frombytes("RGB", g.size, g.bgra, "raw", "BGRX")
    if im.width > width:
        im = im.resize((width, max(1, int(im.height * width / im.width))), Image.BILINEAR)
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=quality, optimize=False)
    return buf.getvalue()


def info():
    return {"t": "info", "host": socket.gethostname(), "os": OS_NAME, "ws": None,
            "win": ({"title": active_window(), "cls": "", "ws": None} if not DRY else None),
            "vol": None, "muted": False, "media": None, "addrs": lan_ips()[:8],
            "share": True, "gpad": _vg is not None, "upd": update_info(), "server": VERSION}


# ------------------------------------------------------------------ WebSocket
class Session:
    def __init__(self, ws):
        self.ws = ws
        self.gp = None
        self.gp_cid = None
        self.vol = 0.5

    async def send(self, obj):
        try:
            await self.ws.send_json(obj)
        except Exception:                         # noqa: BLE001
            pass

    async def handle(self, ev):
        t = ev.get("t")
        loop = asyncio.get_running_loop()
        ex = lambda fn, *a: loop.run_in_executor(None, fn, *a)
        if t == "p":
            await self.send({"t": "q"})
        elif t == "m":
            INJ.move(ev.get("dx") or 0, ev.get("dy") or 0)
        elif t == "s":
            INJ.scroll(float(ev.get("dx") or 0), float(ev.get("dy") or 0))
        elif t == "c":
            INJ.click(ev.get("b", "l"), ev.get("a", "click"))
        elif t == "k":
            INJ.tap(ev.get("k"), ev.get("mods") or (), ev.get("n", 1))
        elif t == "x":
            INJ.type(str(ev.get("s", ""))[:400])
        elif t == "g":
            if self.gp is not None:
                def n(k, lo, hi):
                    try:
                        v = int(ev.get(k) or 0)
                    except (TypeError, ValueError):
                        return 0
                    return lo if v < lo else hi if v > hi else v
                try:
                    self.gp.apply(n("b", 0, 0x7FFF), n("lx", -1000, 1000), n("ly", -1000, 1000),
                                  n("rx", -1000, 1000), n("ry", -1000, 1000), n("lt", 0, 1000), n("rt", 0, 1000))
                except Exception as exc:          # noqa: BLE001
                    log("manette :", exc)
        elif t == "gp":
            if not ev.get("on"):
                self.game_end()
                return
            mode = "kbd" if ev.get("mode") == "kbd" else "pad"
            cid = str(ev.get("id") or id(self))[:40]
            try:
                self.gp_cid, self.gp = cid, gp_get(cid, mode)
                await self.send({"t": "gp", "ok": True, "mode": mode, "n": 1})
            except Exception as exc:              # noqa: BLE001
                self.gp = None
                await self.send({"t": "gp", "ok": False, "mode": mode, "err": str(exc)[:90]})
        elif t == "info":
            await self.send(await ex(info))
        elif t == "media":
            INJ.tap({"toggle": "play", "next": "next", "prev": "prev"}.get(ev.get("op"), "play"))
            await self.send(await ex(info))
        elif t == "vol":
            if ev.get("mute") == "toggle":
                INJ.tap("mute")
            elif ev.get("v") is not None:
                # le curseur de l'appli donne un niveau (0 à 1) : on le rejoue en touches volume + / −
                try:
                    v = min(1.0, max(0.0, float(ev.get("v"))))
                except (TypeError, ValueError):
                    v = self.vol
                steps = min(10, round(abs(v - self.vol) / 0.05))
                if steps:
                    INJ.tap("volume_up" if v > self.vol else "volume_down", (), steps)
                    self.vol = v
            await self.send(await ex(info))
        elif t == "clip":
            if ev.get("mode") == "get":
                text = await ex(clip_get)
                await self.send({"t": "clip", "mode": "get", "text": text[:16000]})
            else:
                ok = await ex(clip_set, str(ev.get("text", ""))[:16000])
                await self.send({"t": "clip", "mode": "set", "ok": ok})
        elif t == "a":
            res = await ex(do_action, str(ev.get("id", "")))
            await self.send({"t": "out", "id": ev.get("uid") or ev.get("id"), "text": res})
        elif t == "tasks":
            await self.send(await ex(task_list))
        elif t == "kill":
            res = await ex(task_kill, ev)
            await self.send({"t": "out", "id": ev.get("uid"), "text": res})
            await asyncio.sleep(0.4)
            await self.send(await ex(task_list))
        elif t == "cliphist":
            op, cid = ev.get("op") or "list", ev.get("id")
            item = next((e for e in CLIP_HIST if e["id"] == cid), None)
            if op in ("use", "paste") and item:
                await ex(clip_set, item["text"])
                if op == "paste":
                    await asyncio.sleep(0.15)
                    INJ.tap("v", ("super" if SYSTEM == "Darwin" else "ctrl",))
            elif op == "get" and item:
                await self.send({"t": "cliphist-item", "id": cid, "text": item["text"]})
                return
            elif op == "del":
                CLIP_HIST[:] = [e for e in CLIP_HIST if e["id"] != cid]
            elif op == "clear":
                CLIP_HIST.clear()
            await self.send(clip_list())
        elif t == "files":
            await self.send(await ex(share_list))
        elif t == "file-open":
            p = share_path(ev.get("n"))
            if p:
                await ex(open_file, p)
            await self.send({"t": "out", "id": ev.get("uid"), "text": "ouvert sur le PC" if p else "fichier introuvable"})
        elif t == "ask":
            await self.send({"t": "agent-done", "id": ev.get("uid"), "ok": False,
                             "text": "L'agent n'est disponible qu'avec un PC Linux (serveur phone-remote)."})
        elif t in ("pkg", "agent"):
            await self.send({"t": "out", "id": ev.get("uid"), "text": f"non disponible sur {OS_NAME}"})
        if DRY and t not in ("p", "info", "m", "g"):
            log("reçu", json.dumps({k: v for k, v in ev.items() if k != "pw"}, ensure_ascii=False)[:160])

    def game_end(self):
        if self.gp is not None:
            gp_release(self.gp_cid)
            self.gp = None


def check_token(request):
    got = request.query.get("k") or request.cookies.get("pr_token") or ""
    return bool(got) and hmac.compare_digest(got, TOKEN)


PUBLIC = {"/healthz", "/manifest.webmanifest", "/apple-touch-icon.png", "/apple-touch-icon-precomposed.png",
          "/icon-192.png", "/icon-512.png", "/favicon.ico", "/fonts/Oxanium.ttf", "/pair/info", "/pair/start", "/pair/check"}

# ---- appairage d'un téléphone sans QR : Safari ouvre nom-du-pc.local:8765, l'ordinateur affiche un code à 6 chiffres ----
PAIR = {"code": None, "exp": 0.0, "tries": 0, "last": 0.0}
PAIR_FAILS = []


def _host_local():
    h = socket.gethostname()
    return h if h.endswith(".local") else h.split(".")[0] + ".local"


def _show_code(code, who):
    title, text = f"Code Control : {code[:3]} {code[3:]}", f"Un téléphone ({who}) veut se relier à cet ordinateur : tape ce code dessus."
    print("\n" + "=" * 46 + f"\n   {title}\n   {text}\n" + "=" * 46 + "\n", flush=True)
    try:
        if SYSTEM == "Darwin":
            subprocess.Popen(["osascript", "-e", f'display notification "{text}" with title "{title}" sound name "Glass"'])
        elif SYSTEM == "Windows":
            import threading
            threading.Thread(target=lambda: ctypes.windll.user32.MessageBoxW(0, text, title, 0x40 | 0x1000),
                             daemon=True).start()
    except Exception:                                 # noqa: BLE001
        pass


async def pair_info(request):
    return web.json_response({"pc": socket.gethostname().split(".")[0], "local": f"{_host_local()}:{PORT}", "ts": None},
                             headers={"Cache-Control": "no-store"})


async def pair_start(request):
    now = time.monotonic()
    if not PAIR["code"] or now > PAIR["exp"]:
        PAIR.update(code=f"{secrets.randbelow(10 ** 6):06d}", exp=now + 120, tries=0)
    left = int(PAIR["exp"] - now)
    if now - PAIR["last"] >= 4:
        PAIR["last"] = now
        _show_code(PAIR["code"], request.remote or "?")
    return web.json_response({"ok": True, "secs": left})


async def pair_check(request):
    now = time.monotonic()
    PAIR_FAILS[:] = [t for t in PAIR_FAILS if now - t < 600]
    if len(PAIR_FAILS) >= 15:
        return web.json_response({"ok": False, "msg": "Trop d’essais : réessaie dans quelques minutes."}, status=429)
    try:
        data = await request.json()
    except Exception:                                 # noqa: BLE001
        data = {}
    code = "".join(ch for ch in str(data.get("code", ""))[:20] if ch.isdigit())
    if not PAIR["code"] or now > PAIR["exp"]:
        return web.json_response({"ok": False, "msg": "Code expiré : demande un nouveau code."})
    if len(code) != 6 or not hmac.compare_digest(code, PAIR["code"]):
        PAIR["tries"] += 1
        PAIR_FAILS.append(now)
        if PAIR["tries"] >= 5:
            PAIR["code"] = None
            return web.json_response({"ok": False, "msg": "Trop d’erreurs : demande un nouveau code."})
        return web.json_response({"ok": False, "msg": "Code incorrect."})
    PAIR["code"] = None
    log("appairage réussi", request.remote)
    resp = web.json_response({"ok": True, "url": f"/?k={TOKEN}"})
    resp.set_cookie("pr_token", TOKEN, max_age=31536000, httponly=True, samesite="Lax")
    return resp


@web.middleware
async def guard(request, handler):
    path = request.path
    if path in PUBLIC:
        return await handler(request)
    if not check_token(request):
        if request.method == "GET" and path in ("/", "/index.html", "/pair") and (WEB / "pair.html").exists():
            return web.FileResponse(WEB / "pair.html", headers={"Cache-Control": "no-store"})
        return web.Response(status=401, text="lien invalide : clé manquante")
    resp = await handler(request)
    if path == "/" or path.endswith((".html", ".css", ".js", ".webmanifest", ".svg")):
        resp.headers["Cache-Control"] = "no-cache"
    if request.query.get("k") and path == "/":
        resp.set_cookie("pr_token", TOKEN, max_age=31536000, httponly=True, samesite="Lax")
    return resp


async def ws_handler(request):
    ws = web.WebSocketResponse(heartbeat=25, max_msg_size=64 * 1024)
    await ws.prepare(request)
    sock = request.transport.get_extra_info("socket") if request.transport else None
    if sock is not None:                      # pas d'algorithme de Nagle
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
    sess = Session(ws)
    CLIENTS.add(ws)
    log("téléphone connecté", request.remote)
    try:
        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                try:
                    await sess.handle(json.loads(msg.data))
                except (ValueError, TypeError) as exc:
                    log("message ignoré", exc)
            elif msg.type == WSMsgType.ERROR:
                break
    finally:
        sess.game_end()
        CLIENTS.discard(ws)
        log("téléphone déconnecté", request.remote)
    return ws


async def healthz(request):
    return web.json_response({"ok": True, "app": "phone-remote", "os": OS_NAME, "clients": len(CLIENTS)})


async def root(request):
    page = WEB / "index.html"
    if page.is_file():
        return web.FileResponse(page)
    return web.Response(text="Control : ouvre ce lien dans l'app Control (Changer de PC > coller le lien).")


async def static_file(request):
    rel = request.match_info["path"]
    p = (WEB / rel).resolve()
    if not str(p).startswith(str(WEB.resolve())) or not p.is_file():
        if rel == "apple-touch-icon-precomposed.png":
            p = WEB / "apple-touch-icon.png"
        elif rel == "favicon.ico":
            p = WEB / "icon-192.png"
        if not p.is_file():
            return web.Response(status=404, text="introuvable")
    return web.FileResponse(p)


async def upload(request):
    SHARE.mkdir(parents=True, exist_ok=True)
    dest = unique(SHARE, safe_name(request.query.get("name")))
    tmp = dest.with_name("." + dest.name + ".part")
    size = 0
    try:
        with open(tmp, "wb") as fh:
            async for chunk in request.content.iter_chunked(1 << 18):
                size += len(chunk)
                if size > MAX_UP:
                    raise ValueError("fichier trop gros (4 Go au plus)")
                fh.write(chunk)
        os.replace(tmp, dest)
    except Exception as exc:                      # noqa: BLE001
        try:
            tmp.unlink()
        except OSError:
            pass
        return web.json_response({"ok": False, "error": str(exc)[:200]}, status=400)
    FROM_PHONE.add(dest.name)
    log("reçu du téléphone :", dest.name, size, "octets")
    return web.json_response({"ok": True, "name": dest.name, "size": size})


async def download(request):
    p = share_path(request.query.get("n"))
    if not p:
        return web.Response(status=404, text="fichier introuvable")
    return web.FileResponse(p, headers={
        "Content-Disposition": "attachment; filename*=UTF-8''" + urllib.parse.quote(p.name),
        "Cache-Control": "no-store"})


async def shot(request):
    try:
        w = max(240, min(2560, int(request.query.get("w", "960"))))
    except ValueError:
        w = 960
    try:
        data = await asyncio.get_running_loop().run_in_executor(None, screenshot, w)
    except Exception as exc:                      # noqa: BLE001
        return web.Response(status=503, text=f"aperçu indisponible : {exc}"[:200])
    return web.Response(body=data, content_type="image/jpeg", headers={"Cache-Control": "no-store"})


async def update_apk(request):
    apk = UPD / "control.apk"
    if not apk.is_file():
        return web.Response(status=404, text="aucune mise à jour")
    return web.FileResponse(apk, headers={"Content-Type": "application/vnd.android.package-archive",
                                          "Cache-Control": "no-store"})


async def link_qr(request):
    addr = request.query.get("a", "")
    if addr not in lan_ips():
        return web.Response(status=400, text="adresse inconnue")
    try:
        import qrcode
        import qrcode.image.svg
        img = qrcode.make(f"http://{addr}:{PORT}/?k={TOKEN}", image_factory=qrcode.image.svg.SvgPathImage, border=2)
        buf = io.BytesIO()
        img.save(buf)
    except Exception as exc:                      # noqa: BLE001
        return web.Response(status=500, text=f"QR indisponible : {exc}"[:200])
    return web.Response(body=buf.getvalue(), content_type="image/svg+xml")


async def share_watch():
    """Annonce au téléphone les fichiers que le PC dépose dans ~/Control."""
    known = None
    while True:
        await asyncio.sleep(3)
        if not CLIENTS:
            known = None
            continue
        cur = share_names()
        if known is None:
            known = cur
            continue
        new = sorted(cur - known - FROM_PHONE)
        known = cur
        for ws in list(CLIENTS) if new else ():
            try:
                await ws.send_json({"t": "files-new", "names": new[:20]})
            except Exception:                     # noqa: BLE001
                pass


# ---- historique du presse-papiers de l'ordinateur (25 derniers textes, en mémoire seulement) ----
CLIP_HIST = []
_clip_seq = 0


def clip_add(text):
    global _clip_seq
    if not text or not text.strip():
        return
    text = text[:16000]
    CLIP_HIST[:] = [e for e in CLIP_HIST if e["text"] != text]
    _clip_seq += 1
    CLIP_HIST.insert(0, {"id": _clip_seq, "text": text, "at": int(time.time())})
    del CLIP_HIST[25:]


def clip_list():
    return {"t": "cliphist", "list": [{"id": e["id"], "text": e["text"][:6000], "cut": len(e["text"]) > 6000, "at": e["at"]}
                                      for e in CLIP_HIST]}


def win_clip_text():
    u, k = ctypes.windll.user32, ctypes.windll.kernel32
    u.GetClipboardData.restype = ctypes.c_void_p
    k.GlobalLock.restype, k.GlobalLock.argtypes = ctypes.c_void_p, [ctypes.c_void_p]
    k.GlobalUnlock.argtypes = [ctypes.c_void_p]
    if not u.OpenClipboard(None):
        return None
    try:
        h = u.GetClipboardData(13)                # CF_UNICODETEXT
        if not h:
            return None
        ptr = k.GlobalLock(h)
        if not ptr:
            return None
        try:
            return ctypes.wstring_at(ptr)
        finally:
            k.GlobalUnlock(h)
    finally:
        u.CloseClipboard()


async def clip_watch():
    """Windows : numéro de séquence du presse-papiers (sans processus) ; macOS : pbpaste toutes les 2 s.
    Les copies que les gestionnaires de mots de passe marquent comme secrètes ne sont pas gardées."""
    loop = asyncio.get_running_loop()
    if DRY or SYSTEM not in ("Windows", "Darwin"):
        return
    if SYSTEM == "Windows":
        u = ctypes.windll.user32
        secret = u.RegisterClipboardFormatW("ExcludeClipboardContentFromMonitorProcessing")
        last = u.GetClipboardSequenceNumber()
        while True:
            await asyncio.sleep(1)
            n = u.GetClipboardSequenceNumber()
            if n == last:
                continue
            last = n
            if secret and u.IsClipboardFormatAvailable(secret):
                continue
            try:
                clip_add(await loop.run_in_executor(None, win_clip_text))
            except Exception:                     # noqa: BLE001
                pass
    else:
        last = None
        while True:
            await asyncio.sleep(2)
            text = (await loop.run_in_executor(None, run, ["pbpaste"], 2))[1]
            if last is not None and text != last:
                clip_add(text)
            last = text


# ------------------------------------------------------------------ réseau
def lan_ips():
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("1.1.1.1", 80))
        ips.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info_ in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info_[4][0]
            if not ip.startswith("127."):
                ips.add(ip)
    except OSError:
        pass
    return sorted(ips)


def route_src(peer):
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect((peer, 9))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except OSError:
        return None


class Discovery(asyncio.DatagramProtocol):
    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, data, addr):
        if b"CONTROL_DISCOVER" not in data:
            return
        ips = lan_ips()
        best = route_src(addr[0])
        if best and best not in ips:
            ips.insert(0, best)
        elif best:
            ips = [best] + [i for i in ips if i != best]
        try:
            self.transport.sendto(json.dumps({"urls": [f"http://{ip}:{PORT}/?k={TOKEN}" for ip in ips]}).encode(), addr)
        except OSError:
            pass


def load_token():
    if CONF.exists():
        try:
            return json.loads(CONF.read_text())["token"]
        except (ValueError, KeyError):
            pass
    tok = secrets.token_urlsafe(24)
    CONF.parent.mkdir(parents=True, exist_ok=True)
    CONF.write_text(json.dumps({"token": tok}))
    try:
        CONF.chmod(0o600)
    except OSError:
        pass
    return tok


def show_link():
    ips = lan_ips()
    url = f"http://{ips[0] if ips else '127.0.0.1'}:{PORT}/?k={TOKEN}"
    print(f"\n  Control {VERSION} — serveur {OS_NAME}\n")
    try:
        import qrcode                             # QR dans le terminal
        q = qrcode.QRCode(border=2)
        q.add_data(url)
        q.print_ascii(invert=True)
    except Exception:                             # noqa: BLE001
        print("  (pip install qrcode pour afficher un QR ici)")
    print("\n  Android : dans l'appli Control, « Rechercher le PC » ou scanne ce QR.")
    print("  iPhone / iPad : scanne ce QR avec l'appareil photo, puis Partager > « Sur l'écran d'accueil ».")
    print("  Lien :", url)
    print("  Le téléphone et l'ordinateur doivent être sur le même Wi-Fi (ou sur Tailscale).")
    print("  Ce lien contient la clé de ton ordinateur : ne le donne à personne.\n")


async def main():
    global TOKEN
    TOKEN = load_token()
    app = web.Application(middlewares=[guard], client_max_size=MAX_UP)
    app.router.add_get("/", root)
    app.router.add_get("/ws", ws_handler)
    app.router.add_get("/healthz", healthz)
    app.router.add_post("/up", upload)
    app.router.add_get("/dl", download)
    app.router.add_get("/shot.jpg", shot)
    app.router.add_get("/update.apk", update_apk)
    app.router.add_get("/link-qr.svg", link_qr)
    app.router.add_get("/pair/info", pair_info)
    app.router.add_post("/pair/start", pair_start)
    app.router.add_post("/pair/check", pair_check)
    app.router.add_get("/{path:.+}", static_file)
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    await web.TCPSite(runner, "0.0.0.0", PORT).start()
    loop = asyncio.get_running_loop()
    try:
        await loop.create_datagram_endpoint(Discovery, local_addr=("0.0.0.0", DISCO_PORT))
    except OSError as exc:
        log("découverte automatique indisponible :", exc)
    asyncio.ensure_future(share_watch())
    asyncio.ensure_future(clip_watch())
    show_link()
    if not INJ.ok and not DRY:
        log("ATTENTION : pynput absent, aucune touche ne sera rejouée (pip install pynput)")
    if not WEB.is_dir():
        log("dossier web/ absent : l'appli iPhone ne sera pas servie")
    while True:
        await asyncio.sleep(3600)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
