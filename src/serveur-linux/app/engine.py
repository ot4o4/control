#!/usr/bin/env python3
"""Moteur d'injection phone-remote — partagé par le serveur HTTP et le pont Bluetooth.

Aucune dépendance HTTP ici : uniquement asyncio, subprocess et le chemin du journal.
"""
import asyncio
import json
import os
import socket
import struct
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LOG = ROOT / "phone-remote.log"

# evdev keycodes (physical) ------------------------------------------------
KEYS = {
    "esc": 1, "1": 2, "2": 3, "3": 4, "4": 5, "5": 6, "6": 7, "7": 8, "8": 9,
    "9": 10, "0": 11, "minus": 12, "equal": 13, "backspace": 14, "tab": 15,
    "q": 16, "w": 17, "e": 18, "r": 19, "t": 20, "y": 21, "u": 22, "i": 23,
    "o": 24, "p": 25, "enter": 28, "ctrl": 29, "a": 30, "s": 31, "d": 32,
    "f": 33, "g": 34, "h": 35, "j": 36, "k": 37, "l": 38, "shift": 42,
    "z": 44, "x": 45, "c": 46, "v": 47, "b": 48, "n": 49, "m": 50,
    "comma": 51, "dot": 52, "slash": 53, "alt": 56, "space": 57,
    "capslock": 58, "f1": 59, "f2": 60, "f3": 61, "f4": 62, "f5": 63,
    "f6": 64, "f7": 65, "f8": 66, "f9": 67, "f10": 68, "f11": 87, "f12": 88,
    "ctrl_r": 97, "alt_r": 100, "home": 102, "up": 103, "pgup": 104,
    "left": 105, "right": 106, "end": 107, "down": 108, "pgdn": 109,
    "insert": 110, "delete": 111, "volume_down": 114, "volume_up": 115,
    "mute": 113, "play": 164, "next": 163, "prev": 165, "super": 125, "print": 99,
}
BTN = {"l": (0x40, 0x80, 0xC0), "r": (0x41, 0x81, 0xC1), "m": (0x42, 0x82, 0xC2)}

# actions système exposées à l'app (id → argv) ------------------------------
ACTIONS = {
    "cc.menu": ("omarchy", "menu", "toggle", "root"),
    "cc.notif": ("omarchy", "shell", "notifications", "dismissAll"),
    "cc.network": ("omarchy", "shell", "shell", "toggle", "omarchy.network"),
    "cc.bluetooth": ("omarchy", "shell", "shell", "toggle", "omarchy.bluetooth"),
    "cc.audio": ("omarchy", "shell", "shell", "toggle", "omarchy.audio"),
    "cc.monitor": ("omarchy", "shell", "shell", "toggle", "omarchy.monitor"),
    "cc.power": ("omarchy", "shell", "shell", "toggle", "omarchy.power"),
    "cc.clipboard": ("omarchy", "shell", "shell", "toggle", "omarchy.clipboard"),
    "cc.vol.up": ("omarchy", "audio", "output", "volume", "raise"),
    "cc.vol.down": ("omarchy", "audio", "output", "volume", "lower"),
    "cc.vol.mute": ("omarchy", "audio", "output", "volume", "mute-toggle"),
    "cc.wifi.on": ("nmcli", "radio", "wifi", "on"),
    "cc.wifi.off": ("nmcli", "radio", "wifi", "off"),
    "cc.bt.on": ("omarchy", "bluetooth", "power", "on"),
    "cc.bt.off": ("omarchy", "bluetooth", "power", "off"),
    "disp.up": ("sh", "-c", r'v="+5%"; m=$(hyprctl monitors | awk "/^Monitor /{print \$2; exit}"); omarchy brightness display "$v" 2>/dev/null || omarchy brightness display ddc "$m" "$v" 2>/dev/null || { echo "luminosité non gérée par cet écran (ni rétroéclairage, ni DDC)"; }'),
    "disp.down": ("sh", "-c", r'v="-5%"; m=$(hyprctl monitors | awk "/^Monitor /{print \$2; exit}"); omarchy brightness display "$v" 2>/dev/null || omarchy brightness display ddc "$m" "$v" 2>/dev/null || { echo "luminosité non gérée par cet écran (ni rétroéclairage, ni DDC)"; }'),
    "txt.up": (str(ROOT / "app" / "tweaks.sh"), "text", "up"),
    "txt.down": (str(ROOT / "app" / "tweaks.sh"), "text", "down"),
    "txt.reset": (str(ROOT / "app" / "tweaks.sh"), "text", "reset"),
    "scale.up": (str(ROOT / "app" / "tweaks.sh"), "scale", "up"),
    "scale.down": (str(ROOT / "app" / "tweaks.sh"), "scale", "down"),
    "scale.reset": (str(ROOT / "app" / "tweaks.sh"), "scale", "reset"),
    "disp.off": ("omarchy", "brightness", "display", "off"),
    "disp.on": ("omarchy", "brightness", "display", "on"),
    "out.switch": ("omarchy", "audio", "output", "switch"),
    "nightlight": ("omarchy", "toggle", "nightlight"),
    "menu.omarchy": ("omarchy", "menu", "toggle", "root"),
    "menu.apps": ("omarchy-shell", "omarchy.dock", "apps"),
    "app.terminal": ("omarchy", "launch", "terminal"),
    "app.browser": ("omarchy", "launch", "browser"),
    "app.files": ("omarchy", "launch", "nautilus"),
    "app.editor": ("omarchy", "launch", "editor", os.path.expanduser("~/Work")),
    "app.shot": ("omarchy", "capture", "screenshot", "smart", "copy"),
    "app.ocr": ("omarchy", "capture", "text"),
    "app.rec": ("omarchy", "capture", "screenrecording", "--fullscreen"),
    "pkg.browse": ("omarchy", "pkg", "install"),
    "pkg.remove": ("omarchy", "pkg", "remove"),
    "agent.default": ("omarchy", "agent"),
    "agent.pick": ("omarchy", "agent", "--pick"),
    # fenêtres
    "win.close": ("hyprctl", "dispatch", "hl.dsp.window.close()"),
    "win.full": ("hyprctl", "dispatch", "hl.dsp.window.fullscreen()"),
    "win.max": ("hyprctl", "dispatch", 'hl.dsp.window.fullscreen({ mode = "maximized" })'),
    "win.float": ("hyprctl", "dispatch", "hl.dsp.window.float()"),
    "win.pseudo": ("hyprctl", "dispatch", "hl.dsp.window.pseudo()"),
    "focus.l": ("hyprctl", "dispatch", 'hl.dsp.focus({ direction = "l" })'),
    "focus.r": ("hyprctl", "dispatch", 'hl.dsp.focus({ direction = "r" })'),
    "focus.u": ("hyprctl", "dispatch", 'hl.dsp.focus({ direction = "u" })'),
    "focus.d": ("hyprctl", "dispatch", 'hl.dsp.focus({ direction = "d" })'),
    # raccourcis système
    "sys.lock": ("loginctl", "lock-session"),
    "in.mute": ("omarchy", "audio", "input", "mute"),
    "dict.toggle": ("omarchy", "dictation", "toggle"),
    "cc.emoji": ("omarchy", "shell", "shell", "toggle", "omarchy.emojis"),
    "cc.theme": ("omarchy", "menu", "toggle", "theme"),
}


def log(*a):
    line = time.strftime("%H:%M:%S ") + " ".join(str(x) for x in a)
    print(line, flush=True)
    try:
        with LOG.open("a") as fh:
            fh.write(line + "\n")
    except OSError:
        pass


_lock = None


async def run(*args, stdin_data=None):
    """Run a command, serialised so injections never interleave."""
    global _lock
    if _lock is None:
        _lock = asyncio.Lock()
    async with _lock:
        try:
            p = await asyncio.create_subprocess_exec(
                *args,
                stdin=asyncio.subprocess.PIPE if stdin_data is not None else None,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
            )
        except FileNotFoundError:
            log("missing binary:", args[0])
            return
        _, err = await p.communicate(stdin_data)
        if p.returncode:
            log("fail", args[0], p.returncode, (err or b"").decode().strip()[:200])


# ---- injection directe : les mêmes évènements que le client ydotool, sans lancer de processus ----
# Relevé du protocole : un datagramme de 24 octets (struct input_event) par évènement, vers la
# socket de ydotoold. Un processus ydotool coûtait ~2 à 5 ms par geste, et `ydotool key` attend
# en plus 12 ms entre chaque évènement (≈ 36 ms pour Ctrl+C).
EV_SYN, EV_KEY, EV_REL = 0, 1, 2
REL_X, REL_Y, REL_HWHEEL, REL_WHEEL = 0, 1, 6, 8
BTN_CODE = {"l": 272, "r": 273, "m": 274}


class Ydo:
    def __init__(self, path=None):
        self.path = path or os.environ.get("YDOTOOL_SOCKET") or os.path.join(
            os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}", ".ydotool_socket")
        self.sock = None

    def _open(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        s.connect(self.path)
        self.sock = s

    def emit(self, *events):
        """events : (type, code, valeur)… ; False si la socket est indisponible."""
        data = b"".join(struct.pack("qqHHi", 0, 0, t, c, v) for t, c, v in events)
        for _ in range(2):
            try:
                if self.sock is None:
                    self._open()
                for i in range(0, len(data), 24):
                    self.sock.send(data[i:i + 24])
                return True
            except OSError:
                try:
                    if self.sock:
                        self.sock.close()
                except OSError:
                    pass
                self.sock = None
        return False


YDO = Ydo()
SYN = (EV_SYN, 0, 0)


async def move(dx, dy):
    ev = [e for e in ((EV_REL, REL_X, dx), (EV_REL, REL_Y, dy)) if e[2]]
    if ev and YDO.emit(*ev, SYN):
        return
    await run("ydotool", "mousemove", "-x", str(dx), "-y", str(dy))


async def scroll(dx, dy):
    ev = [e for e in ((EV_REL, REL_HWHEEL, dx), (EV_REL, REL_WHEEL, dy)) if e[2]]
    if ev and YDO.emit(*ev, SYN):
        return
    await run("ydotool", "mousemove", "-w", "-x", str(dx), "-y", str(dy))


async def button(name, action):
    code = BTN_CODE.get(name, 272)
    if action == "down":
        ok = YDO.emit((EV_KEY, code, 1), SYN)
    elif action == "up":
        ok = YDO.emit((EV_KEY, code, 0), SYN)
    else:
        ok = YDO.emit((EV_KEY, code, 1), SYN)
        if ok:
            await asyncio.sleep(0.004)
            ok = YDO.emit((EV_KEY, code, 0), SYN)
    if ok:
        return
    down, up, click = BTN.get(name, BTN["l"])
    c = {"down": down, "up": up}.get(action)
    await run("ydotool", "click", hex(c if c is not None else click))


_KEY_CHARS = {"comma": ",", "slash": "/", "minus": "-", "equal": "="}


async def tap_key(name, mods=(), repeats=1):
    code = KEYS.get(name)
    if code is None:
        return
    # les lettres (et quelques signes) partent par la touche qui les produit sur la disposition du PC :
    # sur AZERTY, Super+Q doit appuyer la touche « Q » (position A du QWERTY), Ctrl+Z la touche « Z »…
    ch = name if len(name) == 1 and name.isalpha() else _KEY_CHARS.get(name)
    if ch:
        try:
            st = await key_steps(ch)
        except Exception:                           # noqa: BLE001
            st = None
        if st and len(st) == 1 and not st[0][0]:
            code = st[0][1]
    mcodes = [KEYS[m] for m in mods if KEYS.get(m)]
    if YDO.emit(*[e for mc in mcodes for e in ((EV_KEY, mc, 1), SYN)]) if mcodes else True:
        ok = True
        for _ in range(max(1, min(repeats, 30))):
            ok = ok and YDO.emit((EV_KEY, code, 1), SYN)
            await asyncio.sleep(0.004)
            ok = ok and YDO.emit((EV_KEY, code, 0), SYN)
            await asyncio.sleep(0.002)
        if mcodes:
            YDO.emit(*[e for mc in reversed(mcodes) for e in ((EV_KEY, mc, 0), SYN)])
        if ok:
            return
    seq = []
    for m in mods:
        mc = KEYS.get(m)
        if mc:
            seq.append(f"{mc}:1")
    for _ in range(max(1, min(repeats, 30))):
        seq += [f"{code}:1", f"{code}:0"]
    for m in reversed(mods):
        mc = KEYS.get(m)
        if mc:
            seq.append(f"{mc}:0")
    await run("ydotool", "key", *seq)


async def type_text(text):
    """Tape le texte touche par touche, comme le clavier physique du PC (voir key_steps).
    Ce qui n'existe pas sur le clavier du PC (arabe, émojis, chinois…) est collé, dans l'ordre (paste_text)."""
    if not text:
        return
    # espaces insécables du clavier du téléphone (français : avant ? ! : ;) → espaces normaux
    text = _fix_text(text).replace("\u00a0", " ").replace("\u202f", " ")
    _warm_keys()
    # 10.54 : un texte collé depuis le téléphone part en un seul collage (exact, rapide, rien ne se perd) ;
    # avant, chaque caractère absent du clavier (— … œ, arabe…) faisait son propre collage et le suivant
    # écrasait le presse-papiers avant que l'appli l'ait lu : des mots manquaient ou se mélangeaient
    if len(text) >= 40:
        await paste_text(text)
        return
    steps = [await key_steps(ch) for ch in text]
    if len(text) > 1 and any(st is None for st in steps):
        await paste_text(text)
        return
    for ch, st in zip(text, steps):
        if not (st and await press_steps(st)):
            await paste_text(ch)


# 10.50 : wtype n'arrive pas jusqu'aux fenêtres quand fcitx5 tourne (rien ne s'affichait en arabe) ;
# on colle donc par le presse-papiers, puis on remet ce que l'utilisateur avait copié
_TERMS = {"kitty", "alacritty", "foot", "footclient", "com.mitchellh.ghostty", "ghostty", "org.wezfurlong.wezterm",
          "wezterm", "xterm", "konsole", "org.gnome.console", "org.gnome.terminal", "terminator", "tilix", "st"}
_CLIP_QUIET = {}                                   # textes posés par nous : pas dans l'historique


async def _out(argv, data=None, timeout=2):
    try:
        p = await asyncio.create_subprocess_exec(*argv, stdin=asyncio.subprocess.PIPE if data is not None else asyncio.subprocess.DEVNULL,
                                                 stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        out, _ = await asyncio.wait_for(p.communicate(data), timeout)
        return p.returncode, out
    except (FileNotFoundError, asyncio.TimeoutError):
        return 1, b""


_paste_saved = None                                # presse-papiers de l'utilisateur pendant une série de collages
_paste_series = False                              # une série est en cours (presse-papiers de l'utilisateur gardé)
_paste_last = 0.0                                  # dernier Ctrl+V envoyé
_paste_seq = 0
_paste_lock = asyncio.Lock()


def _fix_text(t):
    """Recoud les paires de substitution (émoji coupé en deux) et remplace ce qui reste d'illisible."""
    try:
        return t.encode("utf-16", "surrogatepass").decode("utf-16", "replace")
    except Exception:                                 # noqa: BLE001
        return t.encode("utf-8", "replace").decode("utf-8", "replace")


async def paste_text(s):
    """Colle le texte tel quel par le presse-papiers (retours à la ligne, ponctuation, arabe, émojis…)."""
    global _paste_saved, _paste_series, _paste_last, _paste_seq
    s = _fix_text(s or "")
    if not s:
        return
    async with _paste_lock:
        wait = _paste_last + 0.3 - time.monotonic()    # l'appli lit le presse-papiers après coup : on lui laisse le temps
        if wait > 0:
            await asyncio.sleep(wait)
        if not _paste_series:                          # début d'une série : on garde ce que l'utilisateur avait copié
            _paste_saved = None
            _, types = await _out(["wl-paste", "--list-types"])
            kinds = types.decode(errors="replace").split()
            mime = next((t for t in ("text/plain;charset=utf-8", "text/plain", "UTF8_STRING") if t in kinds),
                        kinds[0] if kinds else None)
            if mime:
                code, data = await _out(["wl-paste", "--no-newline", "--type", mime], timeout=2)
                if code == 0:
                    _paste_saved = (mime, data)
            _paste_series = True
        _CLIP_QUIET[s] = time.monotonic() + 8
        code, _ = await _out(["wl-copy", "--type", "text/plain;charset=utf-8"], s.encode("utf-8"), timeout=3)
        if code != 0:
            await run("wtype", "-", stdin_data=s.encode("utf-8"))   # pas de wl-copy : dernier recours
            return
        await asyncio.sleep(0.06)
        win = await hypr_json("activewindow") or {}
        term = str(win.get("class") or "").lower() in _TERMS
        await tap_key("v", ("ctrl", "shift") if term else ("ctrl",))
        _paste_last = time.monotonic()
        _paste_seq += 1
        seq = _paste_seq
        # un long texte met plus de temps à être lu par l'appli : la remise attend en proportion
        delay = 1.5 + min(4.0, len(s) / 4000)
        asyncio.get_event_loop().call_later(delay, lambda: asyncio.ensure_future(_paste_restore(seq)))
        await asyncio.sleep(0.15 + min(0.6, len(s) / 20000))  # le collage arrive avant les touches qui suivent


async def _paste_restore(seq):
    """Fin de la série : le presse-papiers de l'utilisateur revient, sauf si un autre collage a eu lieu depuis."""
    global _paste_saved, _paste_series
    async with _paste_lock:
        if seq != _paste_seq or not _paste_series:
            return
        prev, _paste_saved, _paste_series = _paste_saved, None, False
        if not prev:
            return
        mime, data = prev
        if mime.startswith("text") or mime == "UTF8_STRING":
            _CLIP_QUIET[data.decode(errors="replace")] = time.monotonic() + 8
        await _out(["wl-copy", "--type", mime], data, timeout=3)


# ---- actions système (hors du verrou d'injection : elles peuvent durer) ----
_alock = asyncio.Lock()
AGENTS = {"hermes", "claude", "codex", "pi", "omp", "opencode", "grok"}


_OMARCHY_ENV = None


def omarchy_env():
    """Les commandes d'Omarchy (menu, dock, panneaux) exigent OMARCHY_PATH ; le service systemd ne l'a pas.
    On le complète ici, une fois pour toutes, sinon « OMARCHY_PATH is not set » et code 1."""
    global _OMARCHY_ENV
    if _OMARCHY_ENV is None:
        e = dict(os.environ)
        if not e.get("OMARCHY_PATH"):
            for cand in ("/usr/share/omarchy", str(Path.home() / ".local/share/omarchy")):
                if Path(cand, "shell/shell.qml").exists():
                    e["OMARCHY_PATH"] = cand
                    break
        _OMARCHY_ENV = e
    return _OMARCHY_ENV


async def run_cap(argv, timeout=90):
    """Lance une commande et rend (code, sortie).

    La sortie passe par un fichier : les sous-processus d'omarchy gardent le
    descripteur ouvert (OSD, notifications) et `communicate()` attendrait
    indéfiniment leur fermeture.
    """
    async with _alock:
        out = tempfile.NamedTemporaryFile(delete=False, suffix=".out")
        out.close()
        try:
            with open(out.name, "wb") as fh:
                p = await asyncio.create_subprocess_exec(
                    *argv, stdout=fh, stderr=asyncio.subprocess.STDOUT,
                    env=omarchy_env(), start_new_session=True)
                try:
                    await asyncio.wait_for(p.wait(), timeout)
                except asyncio.TimeoutError:
                    p.kill()
                    return 124, "délai dépassé"
            code = p.returncode
            try:
                with open(out.name, "rb") as fh:
                    txt = fh.read(4000).decode(errors="replace")
            except OSError:
                txt = ""
            return code, txt
        except FileNotFoundError:
            return 127, f"{argv[0]} introuvable"
        finally:
            try:
                os.unlink(out.name)
            except OSError:
                pass


def pkg_names(raw):
    ok = []
    for w in (raw or "").split():
        if all(c.isalnum() or c in "-._@+/" for c in w):
            ok.append(w)
    return ok[:6]


async def do_action(msg):
    t = msg.get("t")
    argv = None
    if t == "a":
        aid = str(msg.get("id", ""))
        if aid.startswith("ws.move."):
            arg = aid[8:]
            if not arg.isdigit() or not 1 <= int(arg) <= 10:
                return "bureau inconnu"
            return await ws_dispatch(f"o.workspaces.move_window({int(arg)})",
                                     f'hl.dsp.window.move({{ workspace = "{arg}" }})')
        elif aid.startswith("ws."):
            arg = aid[3:]
            if arg in ("next", "prev"):
                # comme Super + Tab : le bureau suivant de l'écran actif (« e+1 » sautait d'un écran à l'autre)
                d = "m+1" if arg == "next" else "m-1"
                return await ws_dispatch(f'hl.dsp.focus({{ workspace = "{d}" }})')
            if not arg.isdigit() or not 1 <= int(arg) <= 10:
                return "bureau inconnu"
            # comme Super + chiffre : le bureau n° arg de l'écran actif (chaque écran a ses bureaux 1 à 10)
            return await ws_dispatch(f"o.workspaces.focus({int(arg)})",
                                     f'hl.dsp.focus({{ workspace = "{arg}" }})')
        else:
            argv = ACTIONS.get(aid)
    elif t == "pkg":
        mode, names = msg.get("mode"), pkg_names(msg.get("pkg"))
        if mode == "add" and names:
            argv = ("omarchy", "pkg", "add", *names)
        elif mode == "remove":
            argv = ACTIONS["pkg.remove"]
        elif mode == "browse":
            argv = ACTIONS["pkg.browse"]
    elif t == "agent":
        mode = msg.get("mode")
        if mode == "named" and msg.get("agent") in AGENTS:
            argv = ("omarchy", "default", "agent", msg["agent"])
        elif mode == "prompt" and (msg.get("text") or "").strip():
            argv = ("omarchy", "agent", "prompt", msg["text"].strip()[:600])
    if not argv:
        return "rien à lancer"
    code, txt = await run_cap(list(argv))
    txt = txt.strip()
    head = "ok" if code == 0 else f"code {code}"
    body = f"{head} — {' '.join(argv)}\n{txt}"[:2000]
    log("action", head, " ".join(argv)[:90])
    return body


# coordonnées du pont Bluetooth (posées par server.py) : l'app les apprend par « info »
BT_INFO = None

# ---- état du PC pour l'app (lecture seule, rapide, hors des verrous) ----
async def quick(argv, timeout=2.0):
    """Rend la sortie d'une commande courte (texte), ou None en cas d'échec."""
    try:
        p = await asyncio.create_subprocess_exec(
            *argv, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    except FileNotFoundError:
        return None
    try:
        out, _ = await asyncio.wait_for(p.communicate(), timeout)
    except asyncio.TimeoutError:
        try:
            p.kill()
        except ProcessLookupError:
            pass
        return None
    return out.decode(errors="replace") if p.returncode == 0 else None


def _json(txt):
    try:
        return json.loads(txt) if txt else None
    except ValueError:
        return None


async def mpris_players():
    names = _json(await quick(["busctl", "--user", "--json=short", "list"])) or []
    return [n.get("name", "") for n in names
            if str(n.get("name", "")).startswith("org.mpris.MediaPlayer2.")]


async def mpris_prop(name, prop):
    d = _json(await quick(["busctl", "--user", "--json=short", "get-property", name,
                           "/org/mpris/MediaPlayer2", "org.mpris.MediaPlayer2.Player", prop]))
    return d.get("data") if isinstance(d, dict) else None


async def media_state():
    """Le lecteur qui joue, sinon le premier trouvé."""
    best = None
    for name in (await mpris_players())[:4]:
        status = await mpris_prop(name, "PlaybackStatus") or ""
        if best is None or (status == "Playing" and best[1] != "Playing"):
            best = (name, status)
        if status == "Playing":
            break
    if not best:
        return None
    name, status = best
    meta = await mpris_prop(name, "Metadata") or {}
    def val(k):
        v = (meta.get(k) or {}).get("data")
        return ", ".join(v) if isinstance(v, list) else (v or "")
    player = name.split(".")[3] if name.count(".") >= 3 else name
    return {"player": player, "name": name, "status": status,
            "title": str(val("xesam:title"))[:160], "artist": str(val("xesam:artist"))[:120]}


async def pc_info():
    # tout part en même temps : fenêtre, bureau, volume, lecture, adresses
    res = await asyncio.gather(hypr_json("activewindow"), hypr_json("activeworkspace"),
                               quick(["wpctl", "get-volume", "@DEFAULT_AUDIO_SINK@"]), media_state(), local_addrs(),
                               return_exceptions=True)
    win, wsp, vol_txt, media, addrs = [None if isinstance(x, BaseException) else x for x in res]
    win, wsp, vol_txt, addrs = win or {}, wsp or {}, vol_txt or "", addrs or []
    vol, muted = None, False
    parts = vol_txt.split()
    if len(parts) >= 2:
        try:
            vol = round(float(parts[1]), 2)
        except ValueError:
            vol = None
        muted = "MUTED" in vol_txt
    if media:
        media.pop("name", None)
    return {
        "t": "info",
        "os": "linux",
        "bt": BT_INFO,
        "addrs": addrs,
        "host": socket.gethostname(),
        "ws": ws_slot(wsp.get("id")),
        "win": {"title": str(win.get("title") or "")[:200], "cls": str(win.get("class") or "")[:60],
                "ws": ws_slot((win.get("workspace") or {}).get("id"))} if win.get("title") else None,
        "vol": vol, "muted": muted, "media": media,
        "agents": agents_available(), "upd": update_info(), "share": True,
        "gpad": os.access("/dev/uinput", os.W_OK),
    }


async def set_volume(ev):
    if ev.get("mute") == "toggle":
        await quick(["wpctl", "set-mute", "@DEFAULT_AUDIO_SINK@", "toggle"])
        return
    try:
        v = max(0.0, min(1.0, float(ev.get("v"))))
    except (TypeError, ValueError):
        return
    await quick(["wpctl", "set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", f"{v:.2f}"])


# ---- gestionnaire des tâches : seulement les processus de l'utilisateur ----
PROTECTED = {"systemd", "Hyprland", "Xwayland", "dbus-daemon", "dbus-broker", "pipewire", "pipewire-pulse",
             "wireplumber", "ydotoold", "uwsm", "sddm", "gnome-keyring-d", "xdg-desktop-por", "polkit-gnome-au"}


def _proc_uid(pid):
    try:
        for line in Path(f"/proc/{pid}/status").read_text().splitlines():
            if line.startswith("Uid:"):
                return int(line.split()[1])
    except (OSError, ValueError):
        return None
    return None


def _proc_name(pid):
    try:
        return Path(f"/proc/{pid}/comm").read_text().strip()
    except OSError:
        return ""


async def task_list():
    apps = []
    clients = await hypr_json("clients") or []
    for c in clients:
        pid = c.get("pid")
        if not isinstance(pid, int) or pid <= 1:
            continue
        apps.append({"pid": pid, "name": c.get("class") or _proc_name(pid), "title": str(c.get("title") or "")[:120],
                     "ws": ws_slot((c.get("workspace") or {}).get("id")) or (c.get("workspace") or {}).get("name")})
    procs = []
    out = await quick(["ps", "-u", str(os.getuid()), "-o", "pid=,pcpu=,pmem=,comm=", "--sort=-pcpu"]) or ""
    for line in out.splitlines()[:60]:
        parts = line.split(None, 3)
        if len(parts) == 4 and parts[0].isdigit():
            procs.append({"pid": int(parts[0]), "cpu": float(parts[1]), "mem": float(parts[2]), "name": parts[3][:40]})
    return {"t": "tasks", "os": "linux", "apps": apps, "procs": procs}


def task_kill(ev):
    import signal
    try:
        pid = int(ev.get("pid"))
    except (TypeError, ValueError):
        return "processus inconnu"
    if pid <= 1 or pid in (os.getpid(), os.getppid()):
        return "refusé : processus protégé"
    if _proc_uid(pid) != os.getuid():
        return "refusé : ce processus n'est pas à toi (ou il est déjà arrêté)"
    name = _proc_name(pid)
    if name in PROTECTED:
        return f"refusé : {name} fait tourner ta session"
    try:
        os.kill(pid, signal.SIGKILL if ev.get("force") else signal.SIGTERM)
    except OSError as exc:
        return f"échec : {exc}"
    log("tâche", "forcée" if ev.get("force") else "fermée", pid, name)
    return f"ok — {'arrêt forcé' if ev.get('force') else 'fermeture demandée'} : {name} ({pid})"


# ---- aperçu de l'écran : capture JPEG de l'écran actif (grim), réduite à la largeur demandée ----
async def screenshot(width=960, quality=55):
    mons = await hypr_json("monitors") or []
    mon = next((m for m in mons if m.get("focused")), mons[0] if mons else None)
    argv = ["grim", "-c", "-t", "jpeg", "-q", str(max(20, min(90, int(quality))))]
    if mon:
        w = float(mon.get("width") or 1920)
        argv += ["-o", mon.get("name", ""), "-s", f"{max(0.1, min(1.0, int(width) / w)):.3f}"]
    argv.append("-")
    try:
        p = await asyncio.create_subprocess_exec(*argv, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        out, _ = await asyncio.wait_for(p.communicate(), 4)
    except (FileNotFoundError, asyncio.TimeoutError):
        return None
    return out if p.returncode == 0 and out else None


# ---- aperçu en direct (30 ou 60 images/s) : flux MJPEG continu de wf-recorder, partagé entre les
#      téléphones qui regardent ; chacun reçoit toujours l'image la plus récente (pas de retard qui s'accumule) ----
def _jpeg_end(buf, a):
    """Fin de l'image JPEG qui commence en a (index après FFD9), -1 s'il manque des octets, -2 si illisible."""
    p, n = a + 2, len(buf)
    while p + 4 <= n:
        if buf[p] != 0xFF:
            return -2
        m = buf[p + 1]
        if m == 0xFF:
            p += 1
            continue
        if m == 0xD8 or 0xD0 <= m <= 0xD7 or m == 0x01:
            p += 2
            continue
        ln = (buf[p + 2] << 8) | buf[p + 3]
        if m == 0xDA:                                   # données compressées : jusqu'au marqueur de fin
            q = buf.find(b"\xff\xd9", p + 2 + ln)
            return -1 if q < 0 else q + 2
        p += 2 + ln
    return -1


class ScreenStream:
    def __init__(self, key, mon, width, fps):
        self.key, self.mon, self.width, self.fps = key, mon, width, fps
        self.frame, self.seq, self.clients, self.dead = None, 0, 0, False
        self.cond = asyncio.Condition()
        self.proc, self.stop_h = None, None
        self.task = asyncio.ensure_future(self._run())

    async def _run(self):
        q = 6 if self.fps <= 30 else 8                 # qualité JPEG (plus bas = plus net, plus lourd)
        argv = ["wf-recorder", "-y", "-o", self.mon, "-c", "mjpeg", "-m", "mjpeg", "-x", "yuvj420p",
                "-F", f"scale={self.width}:-2", "-r", str(self.fps), "-p", f"qmin={q}", "-p", f"qmax={q}",
                "-f", "pipe:1"]
        try:
            self.proc = await asyncio.create_subprocess_exec(
                *argv, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL)
            buf = bytearray()
            while True:
                chunk = await self.proc.stdout.read(262144)
                if not chunk:
                    break
                buf += chunk
                while True:
                    a = buf.find(b"\xff\xd8")
                    if a < 0:
                        del buf[:-1]
                        break
                    end = _jpeg_end(buf, a)
                    if end == -1:
                        if a:
                            del buf[:a]
                        break
                    if end == -2:
                        del buf[:a + 2]
                        continue
                    frame = bytes(buf[a:end])
                    del buf[:end]
                    async with self.cond:
                        self.frame = frame
                        self.seq += 1
                        self.cond.notify_all()
        except FileNotFoundError:
            log("aperçu en direct : wf-recorder absent")
        except Exception as exc:                        # noqa: BLE001
            log("aperçu en direct", type(exc).__name__, str(exc)[:100])
        finally:
            self.dead = True
            if STREAMS.get(self.key) is self:
                STREAMS.pop(self.key, None)
            async with self.cond:
                self.cond.notify_all()
            await self._kill()

    async def _kill(self):
        p = self.proc
        if p and p.returncode is None:
            try:
                p.send_signal(2)                        # wf-recorder s'arrête proprement sur Ctrl+C
                await asyncio.wait_for(p.wait(), 1.5)
            except Exception:                           # noqa: BLE001
                try:
                    p.kill()
                except ProcessLookupError:
                    pass

    async def next_frame(self, seq, timeout=3.0):
        async with self.cond:
            if self.seq == seq and not self.dead:
                try:
                    await asyncio.wait_for(self.cond.wait_for(lambda: self.seq != seq or self.dead), timeout)
                except asyncio.TimeoutError:
                    return None, seq
            return self.frame, self.seq

    def join(self):
        self.clients += 1
        if self.stop_h:
            self.stop_h.cancel()
            self.stop_h = None

    def leave(self):
        self.clients = max(0, self.clients - 1)
        if not self.clients and not self.dead:
            # personne ne regarde plus : on coupe la capture (après un court délai, au cas où on revient)
            self.stop_h = asyncio.get_event_loop().call_later(2.5, lambda: asyncio.ensure_future(self.stop()))

    async def stop(self):
        if self.clients:
            return
        STREAMS.pop(self.key, None)
        await self._kill()


STREAMS = {}


async def screen_stream(width=720, fps=30):
    """Flux partagé pour l'écran actif, à la largeur et à la cadence demandées (None si impossible)."""
    if not _shutil_which("wf-recorder"):
        return None
    mons = await hypr_json("monitors") or []
    mon = next((m for m in mons if m.get("focused")), mons[0] if mons else None)
    if not mon:
        return None
    fps = 60 if int(fps) > 30 else 30
    width = max(240, min(int(width), int(mon.get("width") or 1920)))
    width -= width % 2
    key = (mon.get("name", ""), width, fps)
    st = STREAMS.get(key)
    if st is None or st.dead:
        st = STREAMS[key] = ScreenStream(key, mon.get("name", ""), width, fps)
    return st


def _shutil_which(name):
    import shutil
    return shutil.which(name)


# ---- agent : l'utilisateur parle depuis le téléphone, Claude Code agit avec une liste fermée de commandes ----
import shutil as _shutil  # noqa: E402

_HOME = os.path.expanduser("~")
AGENT_BIN = _shutil.which("claude", path=os.pathsep.join([
    os.environ.get("PATH", ""), f"{_HOME}/.local/share/mise/command-wrappers/bin", f"{_HOME}/.local/bin",
    f"{_HOME}/.local/share/mise/shims"]))
AGENT_TOOLS = ["Bash(xdg-open:*)", "Bash(yt-dlp:*)", "Bash(omarchy:*)", "Bash(hyprctl:*)", "Bash(wpctl:*)",
               "Bash(notify-send:*)"]
AGENT_SYS = """Tu es l'agent de l'app Control. L'utilisateur te parle depuis son téléphone pour piloter son PC
Linux (Omarchy, Hyprland, session Wayland). Agis tout de suite, sans poser de question, avec ces commandes :
- ouvrir un site ou une recherche : xdg-open "https://..."
- jouer une musique ou une vidéo sur YouTube : d'abord yt-dlp --get-id --no-warnings "ytsearch1:<recherche>",
  puis xdg-open "https://www.youtube.com/watch?v=<identifiant>"
- lancer une appli : omarchy launch browser | terminal | editor | nautilus
- bureaux : hyprctl dispatch 'hl.dsp.focus({ workspace = "2" })' ; fenêtre active : hyprctl dispatch 'hl.dsp.window.close()'
- volume : wpctl set-volume @DEFAULT_AUDIO_SINK@ 40%   (ou 5%+ / 5%-)
Une seule commande simple par appel : pas de &&, de ; ni de $( ). N'écris aucun fichier.
Termine par une seule phrase courte, en français, qui dit ce que tu as fait."""


async def ask_agent(text, emit, agent="hermes", session=None, cwd=None):
    """Lance l'agent choisi (ou reprend sa session) ; Claude Code émet chaque commande puis la réponse finale."""
    if agent and agent != "claude":
        await run_cli_agent(agent, text, emit, session)
        return
    if not AGENT_BIN:
        await emit({"t": "agent-done", "ok": False, "text": "Claude Code (claude) introuvable sur ce PC."})
        return
    argv = [AGENT_BIN, "-p", text[:800], "--output-format", "stream-json", "--verbose", "--max-turns", "8",
            "--append-system-prompt", AGENT_SYS, "--allowedTools", *AGENT_TOOLS]
    if session:
        argv += ["--resume", str(session)[:80]]
    final, ok = "", False
    work = str(cwd) if cwd and Path(str(cwd)).is_dir() else _HOME
    try:
        p = await asyncio.create_subprocess_exec(*argv, cwd=work, stdin=asyncio.subprocess.DEVNULL,
                                                 stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
                                                 start_new_session=True, limit=1 << 20)
    except OSError as exc:
        await emit({"t": "agent-done", "ok": False, "text": f"Impossible de lancer l'agent : {exc}"})
        return

    async def read():
        nonlocal final, ok
        async for raw in p.stdout:
            line = raw.decode(errors="replace").strip()
            if not line.startswith("{"):
                continue
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if ev.get("type") == "assistant":
                for c in (ev.get("message") or {}).get("content") or []:
                    if c.get("type") == "tool_use":
                        cmd = (c.get("input") or {}).get("command") or c.get("name", "")
                        await emit({"t": "agent-step", "cmd": str(cmd)[:240]})
            elif ev.get("type") == "result":
                final = str(ev.get("result") or "").strip()
                ok = not ev.get("is_error")
    try:
        await asyncio.wait_for(read(), 180)
        await asyncio.wait_for(p.wait(), 10)
    except asyncio.TimeoutError:
        try:
            p.kill()
        except ProcessLookupError:
            pass
        final, ok = final or "L'agent a mis trop de temps et a été arrêté.", False
    log("agent", "ok" if ok else "échec", text[:80])
    await emit({"t": "agent-done", "ok": ok, "text": final or ("C'est fait." if ok else "L'agent n'a rien répondu.")})


MEDIA_OPS = {"toggle": ("PlayPause", "play"), "next": ("Next", "next"), "prev": ("Previous", "prev")}


async def media_op(op):
    if op not in MEDIA_OPS:
        return
    method, key = MEDIA_OPS[op]
    st = await media_state()
    if st and st.get("name"):
        ok = await quick(["busctl", "--user", "call", st["name"], "/org/mpris/MediaPlayer2",
                          "org.mpris.MediaPlayer2.Player", method])
        if ok is not None:
            return
    await tap_key(key)                 # pas de lecteur MPRIS : la touche média du clavier


class Session:
    """Per-connection worker: coalesces pointer motion into ~80 Hz bursts."""

    def __init__(self, ws):
        self.ws = ws
        self.q = asyncio.Queue()
        self.dx = 0.0
        self.dy = 0.0
        self.sx = 0.0
        self.sy = 0.0
        self.txt = ""
        self.last_txt = 0.0

    async def flush_text(self):
        """Regroupe les caractères : un seul wtype au lieu d'un par frappe."""
        if not self.txt:
            return
        chunk, self.txt = self.txt, ""
        await type_text(chunk)

    async def flush(self):
        await self.flush_text()
        def safe(v):
            try:
                return int(v) if v == v and abs(v) != float("inf") else 0
            except (TypeError, ValueError):
                return 0
        dx, dy = safe(self.dx), safe(self.dy)
        sx, sy = safe(self.sx), safe(self.sy)
        self.dx -= dx
        self.dy -= dy
        self.sx -= sx
        self.sy -= sy
        if dx or dy:
            await move(dx, dy)
        if sx or sy:
            await scroll(sx, sy)

    async def pump(self):
        try:
            await self._pump()
        except Exception as exc:                     # noqa: BLE001
            log("pump crash", type(exc).__name__, str(exc)[:300])
            raise

    async def _pump(self):
        while True:
            try:
                ev = await asyncio.wait_for(self.q.get(), timeout=0.016)
            except asyncio.TimeoutError:
                if self.txt and time.monotonic() - self.last_txt > (0.12 if len(self.txt) >= 48 else 0.012):
                    await self.flush_text()
                await self.flush()
                continue
            if ev is None:
                self.game_end()                     # manette relâchée (gardée 2 min si on revient)
                self.field_watch = False            # arrête aussi la surveillance des champs
                await self.flush_text()
                return
            if not isinstance(ev, dict):
                continue
            t = ev.get("t")
            if t == "g":
                self.game_input(ev)
                continue
            if t in ("m", "c", "s", "k", "x"):
                self.last_input = time.monotonic()
            if t == "p":
                await self.flush()
                await self.ws.send_json({"t": "q"})
                continue
            if t == "m":
                try:
                    self.dx += float(ev.get("dx") or 0)
                    self.dy += float(ev.get("dy") or 0)
                except (TypeError, ValueError):
                    continue
                self.last_move = time.monotonic()      # 10.56 : la souris bouge (survol d'un champ à revoir)
                await self.flush()
                continue
            if t == "s":
                try:
                    self.sx += float(ev.get("dx") or 0)
                    self.sy += float(ev.get("dy") or 0)
                except (TypeError, ValueError):
                    continue
                await self.flush()
                continue
            await self.flush()
            if t == "c":
                await button(ev.get("b", "l"), ev.get("a", "click"))
                self.last_move = time.monotonic()      # l'écran peut changer sous la souris après un clic
                if getattr(self, "field_watch", False) and ev.get("b", "l") == "l" \
                        and ev.get("a", "click") in ("click", "up"):
                    self.field_soon()
            elif t == "k":
                try:
                    reps = int(ev.get("n", 1) or 1)
                except (TypeError, ValueError):
                    reps = 1
                await tap_key(str(ev.get("k", "")), ev.get("mods") or (), reps)
            elif t == "paste":
                # 10.54 : texte collé sur le téléphone, envoyé tel quel (retours à la ligne, ponctuation, arabe…)
                self.pbuf = (getattr(self, "pbuf", "") + str(ev.get("s", ""))[:8000])[:200000]
                if ev.get("last"):
                    await self.flush_text()
                    chunk, self.pbuf = self.pbuf, ""
                    await paste_text(chunk)
            elif t == "x":
                self.txt += str(ev.get("s", ""))[:64]
                self.last_txt = time.monotonic()
                if len(self.txt) > 20000:
                    await self.flush_text()
            elif t in ("a", "pkg", "agent"):
                asyncio.ensure_future(self.action(ev))
            elif t == "clip":
                asyncio.ensure_future(self.clip(ev))
            elif t == "cliphist":
                asyncio.ensure_future(self.cliphist(ev))
            elif t == "dev":
                asyncio.ensure_future(self.dev(ev))
            elif t in ("info", "vol", "media"):
                asyncio.ensure_future(self.state(ev))
            elif t in ("tasks", "kill"):
                asyncio.ensure_future(self.tasks(ev))
            elif t == "ask":
                asyncio.ensure_future(self.ask(ev))
            elif t == "bt-pair":
                asyncio.ensure_future(self.bt_pair(ev))
            elif t == "agent-sessions":
                async def _send_sessions():
                    try:
                        lst = await asyncio.get_event_loop().run_in_executor(None, agent_sessions)
                        await self._send({"t": "agent-sessions", "list": lst})
                    except Exception as exc:          # noqa: BLE001
                        log("agent-sessions", type(exc).__name__)
                        await self._send({"t": "agent-sessions", "list": []})
                asyncio.ensure_future(_send_sessions())
            elif t == "agent-session":
                async def _send_session():
                    try:
                        msgs = await asyncio.get_event_loop().run_in_executor(
                            None, agent_session_msgs, str(ev.get("agent") or ""), str(ev.get("id") or ""))
                        await self._send({"t": "agent-session", "agent": ev.get("agent"), "id": ev.get("id"), "msgs": msgs})
                    except Exception as exc:          # noqa: BLE001
                        log("agent-session", type(exc).__name__)
                        await self._send({"t": "agent-session", "agent": ev.get("agent"), "id": ev.get("id"), "msgs": []})
                asyncio.ensure_future(_send_session())
            elif t == "agent-limits":
                async def _send_limits():
                    try:
                        await self.ws.send_json(await agents_limits())
                    except Exception as exc:          # noqa: BLE001
                        log("limites agents", type(exc).__name__, str(exc)[:120])
                asyncio.ensure_future(_send_limits())
            elif t == "fieldwatch":
                was = getattr(self, "field_watch", False)
                self.field_watch = bool(ev.get("on"))
                if self.field_watch and not was:
                    asyncio.ensure_future(self.field_poll())
                # 10.56 : l'iPhone veut savoir À L'AVANCE si la souris survole un champ de texte (Safari n'ouvre
                # le clavier que pendant le toucher lui-même : la confirmation après le clic arrive trop tard)
                hw = bool(ev.get("hover")) and self.field_watch
                if hw and not getattr(self, "hover_watch", False):
                    self.hover_watch = True
                    asyncio.ensure_future(self.hover_poll())
                self.hover_watch = hw
            elif t in ("files", "file-open"):
                asyncio.ensure_future(self.files(ev))
            elif t == "gp":
                asyncio.ensure_future(self.game(ev))
            elif t == "wifi":
                asyncio.ensure_future(self.wifi(ev))
            elif t == "btd":
                asyncio.ensure_future(self.btd(ev))

    # ---- Wi-Fi et Bluetooth du PC ----
    async def _send(self, obj):
        try:
            await self.ws.send_json(obj)
        except Exception:                         # noqa: BLE001
            pass

    async def wifi(self, ev):
        op = ev.get("op") or "list"
        if op == "connect":
            ssid = str(ev.get("s") or "")
            pw = str(ev.get("pw") or "")
            if not ssid or len(ssid.encode()) > 32 or "\n" in ssid:
                await self._send({"t": "wifi-done", "s": ssid[:40], "ok": False, "err": "Nom de réseau invalide"})
                return
            if pw and not 8 <= len(pw) <= 63:
                await self._send({"t": "wifi-done", "s": ssid, "ok": False, "err": "Le mot de passe fait 8 à 63 caractères"})
                return
            await self._send({"t": "wifi-wait", "s": ssid})
            # détaché de la session : si le lien tombe pendant le changement de réseau, la connexion continue
            asyncio.ensure_future(wifi_connect(ssid, pw, self._send))
            return
        if op == "radio":
            await _cmd(["nmcli", "radio", "wifi", "on" if ev.get("on") else "off"], 10)
            await asyncio.sleep(1.5 if ev.get("on") else 0.3)
        if op == "forget":
            name = await wifi_profile(str(ev.get("s") or ""))
            if name:
                await _cmd(["nmcli", "connection", "delete", "id", name], 10)
        await self._send(await wifi_state(rescan=False))
        if op in ("scan", "radio"):
            await self._send(await wifi_state(rescan=True))

    async def btd(self, ev):
        op = ev.get("op") or "list"
        mac = str(ev.get("m") or "").upper()
        if op in ("connect", "disconnect", "pair", "forget"):
            if not MAC_RE.match(mac):
                return
            await self._send({"t": "btd-wait", "m": mac, "op": op})
            ok = await bt_device_op(op, mac)
            await self._send({"t": "btd-done", "m": mac, "op": op, "ok": ok})
        elif op == "power":
            await _cmd(["omarchy", "bluetooth", "power", "on" if ev.get("on") else "off"], 15)
        elif op == "scan":
            await self._send(await bt_state())
            await bt_scan(self._send)
            return
        await self._send(await bt_state())

    # ---- mode jeu ----
    async def game(self, ev):
        """{t:'gp', on, mode:'pad'|'kbd', id} : branche ou débranche la manette de ce téléphone."""
        if not ev.get("on"):
            self.game_end()
            return
        mode = "kbd" if ev.get("mode") == "kbd" else "pad"
        cid = str(ev.get("id") or id(self))[:40]
        try:
            self.gp_cid, self.gp = cid, gp_get(cid, mode)
            await self.ws.send_json({"t": "gp", "ok": True, "mode": mode, "n": gp_player(cid)})
        except OSError as exc:
            self.gp = None
            log("gamepad fail", type(exc).__name__, str(exc)[:160])
            await self.ws.send_json({"t": "gp", "ok": False, "mode": mode,
                                     "err": "Accès à /dev/uinput refusé" if exc.errno in (1, 13) else str(exc)[:80]})

    def game_input(self, ev):
        dev = getattr(self, "gp", None)
        if dev is None:
            return
        def n(k, lo, hi):
            try:
                v = int(ev.get(k) or 0)
            except (TypeError, ValueError):
                return 0
            return lo if v < lo else hi if v > hi else v
        try:
            dev.apply(n("b", 0, 0x7FFF), n("lx", -1000, 1000), n("ly", -1000, 1000),
                      n("rx", -1000, 1000), n("ry", -1000, 1000), n("lt", 0, 1000), n("rt", 0, 1000))
        except OSError as exc:
            log("gamepad write", str(exc)[:120])

    def game_end(self):
        if getattr(self, "gp", None) is not None:
            gp_release(self.gp_cid)
            self.gp = None

    async def ask(self, ev):
        uid = ev.get("uid")
        if getattr(self, "asking", False):
            await self.ws.send_json({"t": "agent-done", "id": uid, "ok": False, "text": "L'agent travaille déjà sur une demande."})
            return
        self.asking = True

        async def emit(obj):
            obj["id"] = uid
            if ev.get("src") == "orb" and obj.get("t") == "agent-done":
                asyncio.ensure_future(quick(["notify-send", "-a", "Control", "-i", "audio-input-microphone",
                                             "Agent", str(obj.get("text") or "")[:400]]))
            try:
                await self.ws.send_json(obj)
            except Exception:                         # noqa: BLE001
                pass
        try:
            await ask_agent(str(ev.get("text", "")).strip(), emit, str(ev.get("agent") or "hermes"),
                            ev.get("session"), ev.get("cwd"))
        finally:
            self.asking = False

    async def bt_pair(self, ev):
        """Bouton « Appairer » du téléphone : le PC devient visible et appairable le temps de l'appairage
        (bluez coupe la visibilité seul après DiscoverableTimeout) ; « done » la coupe tout de suite."""
        try:
            if ev.get("done"):
                await quick(["bluetoothctl", "discoverable", "off"], timeout=4)
                return
            await quick(["systemctl", "--user", "start", "bt-agent.service"], timeout=5)
            for cmd in (["power", "on"], ["pairable", "on"], ["discoverable", "on"]):
                await quick(["bluetoothctl", *cmd], timeout=4)
            await self.ws.send_json({"t": "bt-ready", "bt": BT_INFO, "name": socket.gethostname()})
        except Exception as exc:                     # noqa: BLE001
            log("bt-pair fail", type(exc).__name__, str(exc)[:120])

    def field_soon(self):
        """Après un clic du pavé : le clic est-il tombé SUR un champ de texte ?"""
        task = getattr(self, "field_task", None)
        if task and not task.done():
            task.cancel()
        self.field_task = asyncio.ensure_future(self.field_check(getattr(self, "ic_last", None)))

    async def field_check(self, before):
        """Bascule seulement si le clic vise le champ lui-même : curseur « I » de texte sous la souris,
        ou un champ qui vient de prendre le focus. Un clic à côté, dans une appli dont la zone de saisie
        reste active (Claude, Telegram…), ne bascule plus."""
        ibeam = asyncio.ensure_future(cursor_is_text())
        for delay in (0.18, 0.35, 0.6):          # certaines applis mettent un moment à donner le focus
            await asyncio.sleep(delay)
            f = await text_focus()
            if not f:
                continue
            self.ic_last = f["ic"]
            try:
                on_text = await asyncio.wait_for(ibeam, 1.5)
            except (asyncio.TimeoutError, Exception):  # noqa: BLE001
                on_text = None
            # il faut le curseur « I » de texte sous le clic : un clic avec la flèche ou la main (liste de
            # messages, bouton, fenêtre voisine…) ne bascule pas, même si une zone de saisie prend le focus.
            # Si la forme du curseur n'a pas pu être lue, on ne bascule que pour un champ qui vient de s'activer.
            if on_text is False or (on_text is None and f["ic"] == before):
                return
            if on_text is None:                    # curseur caché : un clic qui change juste de fenêtre ne compte pas
                w = await hypr_json("activewindow") or {}
                if getattr(self, "win_last", None) and w.get("address") != self.win_last:
                    self.win_last = w.get("address")
                    return
            try:
                await self.ws.send_json({"t": "field", "app": f["app"], "pw": f["pw"]})
            except Exception:                         # noqa: BLE001
                pass
            return
        self.ic_last = None

    async def hover_poll(self):
        """Quand la souris s'arrête (120 ms sans bouger), regarde si le curseur est le « I » de texte et le dit."""
        self.last_move = getattr(self, "last_move", 0.0)
        checked, state = -1.0, None
        while getattr(self, "hover_watch", False):
            await asyncio.sleep(0.06)
            mv = self.last_move
            if mv == checked or time.monotonic() - mv < 0.12:
                continue
            checked = mv
            try:
                on = await cursor_is_text()
            except Exception:                         # noqa: BLE001
                on = None
            on = bool(on)
            if on != state:
                state = on
                try:
                    await self.ws.send_json({"t": "hover", "text": on})
                except Exception:                     # noqa: BLE001
                    return

    async def field_poll(self):
        """Tant que le pavé est affiché : retient quel champ a le focus, pour reconnaître un nouveau focus."""
        while getattr(self, "field_watch", False):
            if not (getattr(self, "field_task", None) and not self.field_task.done()):
                f = await text_focus()
                self.ic_last = f["ic"] if f else None
                w = await hypr_json("activewindow") or {}
                self.win_last = w.get("address")
            # au repos (aucun geste depuis 30 s), on regarde moins souvent : le premier geste relance le rythme
            idle = time.monotonic() - getattr(self, "last_input", 0.0) > 30
            await asyncio.sleep(2.5 if idle else 0.5)

    async def files(self, ev):
        try:
            if ev.get("t") == "file-open":
                p = share_path(ev.get("n"))
                if p:
                    await quick(["xdg-open", str(p)], timeout=4)
                await self.ws.send_json({"t": "out", "id": ev.get("uid"), "text": "ouvert sur le PC" if p else "fichier introuvable"})
                return
            await self.ws.send_json(share_list())
        except Exception as exc:                     # noqa: BLE001
            log("files fail", type(exc).__name__, str(exc)[:120])

    async def tasks(self, ev):
        try:
            if ev.get("t") == "kill":
                res = task_kill(ev)
                await self.ws.send_json({"t": "out", "id": ev.get("uid"), "text": res})
                await asyncio.sleep(0.4)
            await self.ws.send_json(await task_list())
        except Exception as exc:                     # noqa: BLE001
            log("tasks fail", type(exc).__name__, str(exc)[:120])

    async def state(self, ev):
        """État du PC pour l'écran Console ; vol/media agissent puis renvoient l'état."""
        t = ev.get("t")
        try:
            if t == "vol":
                await set_volume(ev)
            elif t == "media":
                await media_op(str(ev.get("op", "")))
                await asyncio.sleep(0.25)
            await self.ws.send_json(await pc_info())
        except Exception as exc:                     # noqa: BLE001
            if "closing transport" not in str(exc):     # téléphone parti pendant la réponse : rien d'anormal
                log("state fail", type(exc).__name__, str(exc)[:120])

    async def dev(self, ev):
        """Télés et enceintes du réseau (voir devices.py)."""
        import devices
        devices.log = log
        op, did = ev.get("op") or "list", str(ev.get("id") or "")[:80]

        async def notify(text, bad=False, pair=False):
            await self._send({"t": "dev-pair" if pair else "dev-msg", "id": did, "text": text, "bad": bad})
        try:
            if op == "scan":
                await self._send(dict(devices.listing(), scanning=True))
                await self._send(await devices.scan())
            elif op == "key":
                k = str(ev.get("k") or "")
                ok = await devices.press(did, k, notify)
                if not ok:
                    await notify("L’appareil n’a pas répondu.", True)
                elif k in ("volup", "voldown", "mute", "playpause", "play", "pause", "next", "prev", "stop") \
                        and (devices.DEVS.get(did) or {}).get("rc") and devices.DEVS[did]["kind"] in ("upnp", "sonos"):
                    await self._send(await devices.upnp_state(devices.DEVS[did]))
            elif op == "pair-start":
                await devices.atv_start_pairing(did, notify)
            elif op == "pair":
                await devices.atv_pair(did, str(ev.get("code") or ""), notify)
            elif op == "text":
                if not await devices.send_text(did, str(ev.get("s") or ""), notify):
                    await notify("Texte non envoyé : ouvre d’abord une recherche ou un champ sur la télé.", True)
            elif op == "vol":
                await devices.set_volume(did, ev.get("v") or 0)
            elif op == "state":
                dv = devices.DEVS.get(did)
                if dv and (dv.get("rc") or dv.get("av")):
                    await self._send(await devices.upnp_state(dv))
            elif op == "add":
                await devices.add_manual(str(ev.get("ip") or "").strip(), str(ev.get("kind") or ""))
                await self._send(devices.listing())
            elif op == "forget":
                devices.forget(did)
                await self._send(devices.listing())
            else:
                if not devices.DEVS:
                    await self._send(dict(devices.listing(), scanning=True))
                    await self._send(await devices.scan())
                else:
                    await self._send(devices.listing())
        except Exception as exc:                     # noqa: BLE001
            msg = str(exc).lower()
            log("dev fail", op, did[:30], type(exc).__name__, str(exc)[:120])
            if "unauthor" in msg or "denied" in msg or "refus" in msg:
                text = "La télé a refusé : réessaie et accepte « Control » sur l’écran de la télé."
            elif "timeout" in msg or "timed out" in msg or isinstance(exc, asyncio.TimeoutError):
                text = "Pas de réponse : la télé est-elle allumée et sur le même Wi-Fi que le PC ?"
            else:
                text = "Appareil injoignable : allumé et sur le même Wi-Fi que le PC ?"
            await self._send({"t": "dev-msg", "id": did, "text": text, "bad": True})

    async def cliphist(self, ev):
        """Historique du presse-papiers du PC : lister, remettre une copie, la coller, effacer."""
        op, cid = ev.get("op") or "list", ev.get("id")
        item = next((e for e in CLIP_HIST if e["id"] == cid), None)
        try:
            if op in ("use", "paste") and item:
                proc = await asyncio.create_subprocess_exec("wl-copy", stdin=asyncio.subprocess.PIPE,
                                                            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
                await proc.communicate(item["text"].encode())
                if op == "paste":
                    await asyncio.sleep(0.12)
                    await tap_key("v", ("ctrl",))
            elif op == "get" and item:
                await self.ws.send_json({"t": "cliphist-item", "id": cid, "text": item["text"]})
                return
            elif op == "del":
                CLIP_HIST[:] = [e for e in CLIP_HIST if e["id"] != cid]
            elif op == "clear":
                CLIP_HIST.clear()
            await self.ws.send_json(clip_list())
        except Exception as exc:                     # noqa: BLE001
            if "closing transport" not in str(exc):
                log("cliphist fail", type(exc).__name__, str(exc)[:120])

    async def clip(self, ev):
        mode = ev.get("mode")
        try:
            if mode == "get":
                code, text = await run_cap(["wl-paste", "--no-newline"], timeout=4)
                await self.ws.send_json({"t": "clip", "mode": "get",
                                         "text": (text if code == 0 else "")[:16000]})
            elif mode == "set":
                data = str(ev.get("text", ""))[:16000].encode()
                proc = await asyncio.create_subprocess_exec(
                    "wl-copy", stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
                await proc.communicate(data)
                await self.ws.send_json({"t": "clip", "mode": "set", "ok": proc.returncode == 0})
        except Exception as exc:                     # noqa: BLE001
            log("clip fail", type(exc).__name__, str(exc)[:120])

    async def action(self, ev):
        try:
            res = await do_action(ev)
        except Exception as exc:                      # noqa: BLE001
            res = f"erreur : {exc}"
        try:
            await self.ws.send_json({"t": "out", "id": ev.get("uid") or ev.get("id"), "text": res})
        except Exception:                             # noqa: BLE001
            pass




# ---- caméra du PC : un seul ffmpeg tant que le téléphone regarde, arrêté après quelques secondes sans demande ----
CAM_DEV = os.environ.get("CONTROL_CAM", "/dev/video0")
CAM_IDLE = 4.0


class Cam:
    def __init__(self):
        self.proc = None
        self.size = None
        self.frame = None
        self.seq = 0
        self.served = 0
        self.last = 0.0
        self.new = asyncio.Event()
        self.reader = None
        self.watch = None

    async def _start(self, size, notify=True):
        await self._stop()
        argv = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "v4l2", "-input_format", "mjpeg",
                "-video_size", size, "-framerate", "30" if size == "640x360" else "15", "-i", CAM_DEV,
                "-c:v", "copy", "-bsf:v", "mjpeg2jpeg", "-f", "mjpeg", "-"]
        try:
            self.proc = await asyncio.create_subprocess_exec(
                *argv, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        except FileNotFoundError:
            self.proc = None
            return
        self.size, self.frame = size, None
        self.reader = asyncio.ensure_future(self._read(self.proc))
        if not self.watch or self.watch.done():
            self.watch = asyncio.ensure_future(self._idle())
        # la personne devant le PC doit savoir que sa caméra est regardée
        if notify:
            asyncio.ensure_future(quick(["notify-send", "-a", "Control", "-i", "camera-web",
                                         "Caméra ouverte", "Le téléphone regarde la caméra du PC."]))

    async def _read(self, proc):
        buf = b""
        while True:
            chunk = await proc.stdout.read(65536)
            if not chunk:
                break
            buf += chunk
            while True:
                a = buf.find(b"\xff\xd8")
                if a < 0:
                    buf = b""
                    break
                b = buf.find(b"\xff\xd9", a + 2)
                if b < 0:
                    buf = buf[a:]
                    break
                self.frame, buf = buf[a:b + 2], buf[b + 2:]
                self.seq += 1
                self.new.set()
            if len(buf) > 4_000_000:
                buf = b""
        if self.proc is proc:
            self.proc = None
        self.new.set()

    async def _idle(self):
        while self.proc:
            await asyncio.sleep(1)
            if time.monotonic() - self.last > CAM_IDLE:
                await self._stop()

    async def _stop(self):
        p, self.proc = self.proc, None
        if p and p.returncode is None:
            try:
                p.terminate()
                await asyncio.wait_for(p.wait(), 2)
            except (ProcessLookupError, asyncio.TimeoutError):
                try:
                    p.kill()
                except ProcessLookupError:
                    pass
        if self.reader:
            self.reader.cancel()
            self.reader = None
        self.frame = None

    async def get(self, width):
        self.last = time.monotonic()
        size = "1280x720" if width > 900 else "640x360"
        if self.proc is None or self.size != size:
            await self._start(size, notify=self.proc is None)
            if self.proc is None:
                return None
        loop_end = time.monotonic() + 3.0
        while self.proc and (self.frame is None or self.seq == self.served):
            self.new.clear()
            left = loop_end - time.monotonic()
            if left <= 0:
                break
            try:
                await asyncio.wait_for(self.new.wait(), left)
            except asyncio.TimeoutError:
                break
        if self.frame is None:
            return None
        self.served = self.seq
        return self.frame


CAM = Cam()


async def camera(width=640):
    return await CAM.get(int(width))



# ---- agents : Claude Code (liste fermée de commandes) ou un autre agent installé sur ce PC ----
import re as _re  # noqa: E402

AGENT_DIR = Path(_HOME) / ".local/share/phone-remote/agent"
_ANSI = _re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07")
# id, nom affiché, binaire, fabrique (binaire, consigne) -> (argv, texte à passer sur stdin ou None)
AGENT_DEFS = [
    ("claude", "Claude Code", "claude", None),
    ("hermes", "Hermes", "hermes",
     lambda b, p: ([b, "chat", "--query-file", "-", "--oneshot", "-Q", "--max-turns", "8"], p)),
    ("codex", "Codex", "codex",
     lambda b, p: ([b, "exec", "--skip-git-repo-check", "--color", "never", "-s", "danger-full-access", "-"], p)),
    ("opencode", "OpenCode", "opencode", lambda b, p: ([b, "run", "--auto", p], None)),
    ("crush", "Crush", "crush", lambda b, p: ([b, "run", "-q", "-y", p], None)),
    ("cursor", "Cursor", "cursor-agent", lambda b, p: ([b, "-p", "--output-format", "text", "--force", p], None)),
    ("kimi", "Kimi", "kimi", lambda b, p: ([b, "-y", "-p", p], None)),
    ("gemini", "Gemini", "gemini", lambda b, p: ([b, "-y", "-p", p], None)),
    ("pi", "Pi", "pi", lambda b, p: ([b, "-p", p], None)),
]
_AGENT_PATH = os.pathsep.join([
    os.environ.get("PATH", ""), f"{_HOME}/.local/bin", f"{_HOME}/.local/share/mise/command-wrappers/bin",
    f"{_HOME}/.local/share/mise/shims", "/usr/local/bin", "/usr/bin"])
_agents_cache = (0.0, [])


def _agent_bin(name):
    found = _shutil.which(name, path=_AGENT_PATH)
    if found:
        return found
    # outils installés par mise hors des raccourcis : ~/.local/share/mise/installs/<outil>/latest/...
    for pat in (f"installs/{name}/latest/**/{name}", f"installs/*{name}*/latest/**/{name}"):
        for hit in sorted(Path(_HOME, ".local/share/mise").glob(pat)):
            if hit.is_file() and os.access(hit, os.X_OK):
                return str(hit)
    return None


def agents_available():
    global _agents_cache
    if time.monotonic() - _agents_cache[0] < 120 and _agents_cache[1]:
        return _agents_cache[1]
    out = [{"id": aid, "label": label} for aid, label, binname, _ in AGENT_DEFS if _agent_bin(binname)]
    _agents_cache = (time.monotonic(), out)
    return out


# ---- 10.57 : agents du PC et leurs limites (par session et par semaine), pour l'appli ----
def _win_label(minutes):
    try:
        m = int(minutes or 0)
    except (TypeError, ValueError):
        m = 0
    if 0 < m <= 720:
        return f"Session ({round(m / 60)} h)" if m >= 60 else f"Session ({m} min)"
    if 9000 <= m <= 11000:
        return "Semaine"
    if 40000 <= m <= 46000:
        return "Mois"
    if m:
        return f"{round(m / 1440)} jours" if m >= 1440 else f"{round(m / 60)} h"
    return "Limite"


def _find_key(o, key, depth=0):
    if depth > 6:
        return None
    if isinstance(o, dict):
        if key in o and isinstance(o[key], dict):
            return o[key]
        for v in o.values():
            r = _find_key(v, key, depth + 1)
            if r is not None:
                return r
    elif isinstance(o, list):
        for v in o[:50]:
            r = _find_key(v, key, depth + 1)
            if r is not None:
                return r
    return None


def _codex_limits():
    """Dernières limites notées par Codex dans ses fichiers de session (rien ne sort du PC)."""
    base = Path.home() / ".codex" / "sessions"
    try:
        files = sorted(base.glob("*/*/*/rollout-*.jsonl"), key=lambda q: q.stat().st_mtime, reverse=True)[:6]
    except OSError:
        files = []
    for f in files:
        try:
            size = f.stat().st_size
            with open(f, "rb") as fh:
                fh.seek(max(0, size - 400_000))
                data = fh.read()
        except OSError:
            continue
        for line in reversed(data.split(b"\n")):
            if b'"rate_limits"' not in line:
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            rl = _find_key(obj, "rate_limits")
            if not rl:
                continue
            at = f.stat().st_mtime
            ts = obj.get("timestamp")
            if isinstance(ts, str):
                try:
                    from datetime import datetime
                    at = datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
                except ValueError:
                    pass
            wins = []
            for k in ("primary", "secondary"):
                w = rl.get(k)
                if not isinstance(w, dict) or w.get("used_percent") is None:
                    continue
                resets = w.get("resets_at")
                if resets is None and w.get("resets_in_seconds") is not None:
                    resets = at + float(w["resets_in_seconds"])
                used = float(w.get("used_percent") or 0)
                if resets and time.time() > float(resets):
                    used, resets = 0.0, None          # la fenêtre s'est remise à zéro depuis
                wins.append({"label": _win_label(w.get("window_minutes")), "used": round(used, 1),
                             "resets": int(resets) if resets else None})
            plan = rl.get("plan_type")
            return {"windows": wins, "at": int(at), "plan": plan,
                    "note": None if wins else "Codex n’a pas encore indiqué de limite."}
    return {"windows": [], "at": None, "plan": None,
            "note": "Pas encore de données : utilise Codex une fois, ses limites apparaîtront ici."}


# Claude Code : avec l'accord de l'utilisateur (2026-12-01), le PC lit la connexion de Claude Code et demande à
# Anthropic les pourcentages de la session de 5 h et de la semaine, comme `/usage`. La clé ne quitte le PC que
# vers Anthropic, n'est jamais affichée ni écrite dans le journal, et n'est jamais renouvelée ici (ça pourrait
# déconnecter Claude Code) : si elle a expiré, on demande d'ouvrir Claude Code une fois.
_claude_cache = {"at": 0.0, "data": None}
_CLAUDE_WINS = (("five_hour", "Session (5 h)"), ("seven_day", "Semaine"),
                ("seven_day_opus", "Semaine (Opus)"), ("seven_day_sonnet", "Semaine (Sonnet)"))


def _iso_ts(v):
    if not v:
        return None
    try:
        from datetime import datetime
        return int(datetime.fromisoformat(str(v).replace("Z", "+00:00")).timestamp())
    except ValueError:
        return None


async def _claude_limits():
    if time.monotonic() - _claude_cache["at"] < 60 and _claude_cache["data"]:
        return _claude_cache["data"]

    def done(d):
        _claude_cache.update(at=time.monotonic(), data=d)
        return d
    try:
        cred = json.loads((Path.home() / ".claude" / ".credentials.json").read_text(encoding="utf-8")).get("claudeAiOauth") or {}
    except (OSError, ValueError):
        return done({"windows": [], "note": "Claude Code n’est pas connecté sur ce PC (ou se connecte autrement)."})
    tok, exp = cred.get("accessToken"), cred.get("expiresAt")
    plan = cred.get("subscriptionType")
    if not tok:
        return done({"windows": [], "note": "Claude Code n’est pas connecté sur ce PC.", "plan": plan})
    if exp and time.time() * 1000 > float(exp):
        return done({"windows": [], "plan": plan,
                     "note": "Connexion de Claude Code à rafraîchir : ouvre Claude Code une fois sur le PC, puis reviens ici."})
    try:
        import aiohttp
        async with aiohttp.ClientSession() as cs:
            async with cs.get("https://api.anthropic.com/api/oauth/usage",
                              headers={"Authorization": f"Bearer {tok}", "anthropic-beta": "oauth-2025-04-20",
                                       "Accept": "application/json", "User-Agent": "control-remote"},
                              timeout=aiohttp.ClientTimeout(total=8)) as r:
                if r.status in (401, 403):
                    return done({"windows": [], "plan": plan,
                                 "note": "Anthropic refuse la connexion : ouvre Claude Code une fois sur le PC, puis reviens ici."})
                if r.status != 200:
                    return done({"windows": [], "plan": plan, "note": f"Anthropic n’a pas donné les limites (erreur {r.status})."})
                d = await r.json(content_type=None)
    except Exception as exc:                          # noqa: BLE001
        log("limites claude", type(exc).__name__)
        return done({"windows": [], "plan": plan, "note": "Pas de réponse d’Anthropic (réseau ?)."})
    wins = []
    for key, label in _CLAUDE_WINS:
        w = d.get(key) if isinstance(d, dict) else None
        if isinstance(w, dict) and w.get("utilization") is not None:
            wins.append({"label": label, "used": round(float(w["utilization"]), 1), "resets": _iso_ts(w.get("resets_at"))})
    return done({"windows": wins, "plan": plan, "at": int(time.time()),
                 "note": None if wins else "Anthropic n’a pas indiqué de limite pour ce compte."})


_hermes_cache = {"at": 0.0, "note": None}


async def _hermes_note():
    if time.monotonic() - _hermes_cache["at"] < 300 and _hermes_cache["note"]:
        return _hermes_cache["note"]
    b = _agent_bin("hermes")
    note = "Pas de compteur de limites connu."
    if b:
        try:
            p = await asyncio.create_subprocess_exec(b, "usage", stdout=asyncio.subprocess.PIPE,
                                                     stderr=asyncio.subprocess.STDOUT, stdin=asyncio.subprocess.DEVNULL,
                                                     env=dict(os.environ, NO_COLOR="1", TERM="dumb", PATH=_AGENT_PATH))
            out, _ = await asyncio.wait_for(p.communicate(), 20)
            txt = out.decode(errors="replace").strip()
            if "No account usage available" in txt:
                note = "Son fournisseur ne donne pas de compteur de limites."
            elif txt:
                note = txt.splitlines()[0][:160]
        except Exception:                             # noqa: BLE001
            pass
    _hermes_cache.update(at=time.monotonic(), note=note)
    return note


async def agents_limits():
    out = []
    for a in agents_available():
        aid = a["id"]
        item = {"id": aid, "label": a["label"], "windows": [], "note": None, "at": None, "plan": None}
        if aid == "codex":
            item.update(_codex_limits())
        elif aid == "claude":
            item.update(await _claude_limits())
        elif aid == "hermes":
            item["note"] = await _hermes_note()
        else:
            item["note"] = "Pas de compteur de limites connu."
        out.append(item)
    return {"t": "agent-limits", "list": out, "now": int(time.time())}


async def run_cli_agent(aid, text, emit, session=None):
    d = next((x for x in AGENT_DEFS if x[0] == aid), None)
    b = _agent_bin(d[2]) if d else None
    if not d or not b:
        await emit({"t": "agent-done", "ok": False, "text": "Cet agent n'est pas installé sur ce PC."})
        return
    label, make = d[1], d[3]
    prompt = AGENT_SYS + "\n\nDemande de l'utilisateur : " + text[:800]
    argv, stdin_text = make(b, prompt)
    if session:
        resumed = resume_argv(aid, argv, session)
        if resumed is None:
            await emit({"t": "agent-done", "ok": False,
                        "text": f"{label} ne permet pas de reprendre une session depuis Control."})
            return
        argv = resumed
    AGENT_DIR.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ, NO_COLOR="1", TERM="dumb", PATH=_AGENT_PATH)
    try:
        p = await asyncio.create_subprocess_exec(
            *argv, cwd=str(AGENT_DIR), env=env, start_new_session=True, limit=1 << 20,
            stdin=asyncio.subprocess.PIPE if stdin_text else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    except OSError as exc:
        await emit({"t": "agent-done", "ok": False, "text": f"Impossible de lancer {label} : {exc}"})
        return
    if stdin_text:
        p.stdin.write(stdin_text.encode())
        await p.stdin.drain()
        p.stdin.close()
    # pas de ligne de statut : la bulle de l'appli montre déjà les points de réflexion
    out, err = [], []

    async def pull(stream, sink):
        async for raw in stream:
            line = _ANSI.sub("", raw.decode(errors="replace")).rstrip()
            if line.strip():
                sink.append(line)
                del sink[:-80]
    timed_out = False
    try:
        await asyncio.wait_for(asyncio.gather(pull(p.stdout, out), pull(p.stderr, err)), 240)
        await asyncio.wait_for(p.wait(), 10)
    except asyncio.TimeoutError:
        timed_out = True
        try:
            os.killpg(p.pid, 15)
        except (ProcessLookupError, PermissionError):
            pass
    ok = not timed_out and p.returncode == 0
    final = "\n".join(l for l in out if not l.lower().startswith(("session_id:", "session:"))).strip()
    if not final and not ok:
        final = "\n".join(err[-4:]).strip()
    if timed_out:
        final = (final + "\n" if final else "") + f"{label} a mis trop de temps et a été arrêté."
    log("agent", aid, "ok" if ok else "échec", text[:80])
    await emit({"t": "agent-done", "ok": ok, "text": final[-900:] or ("C'est fait." if ok else f"{label} n'a rien répondu.")})


# ================= 10.64 : sessions des agents du PC (historique + reprise) =================
# Hermes : base SQLite ~/.hermes/state.db. Claude Code : ~/.claude/projects/<dossier>/<id>.jsonl.
# Codex : ~/.codex/sessions/AAAA/MM/JJ/rollout-*.jsonl. Lecture seule partout.
import sqlite3 as _sqlite3  # noqa: E402

SESSION_LIMIT = 60
MSG_LIMIT = 60


def _iso(ts):
    """Horodatage ISO 8601 → secondes epoch (0 si illisible)."""
    try:
        from datetime import datetime
        return datetime.fromisoformat(str(ts).replace("Z", "+00:00")).timestamp()
    except Exception:                                 # noqa: BLE001
        return 0.0


def _num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return _iso(v)


def clean_text(t):
    """Texte lisible d'un message d'agent : sans JSON d'outil, sans codes d'échappement, sans markdown."""
    s = _ANSI.sub("", str(t or "")).strip()
    if not s:
        return ""
    if s[0] in "{[":
        try:
            o = json.loads(s)
        except ValueError:
            return ""
        if isinstance(o, dict):
            for k in ("text", "content", "output", "result", "message", "summary"):
                v = o.get(k)
                if isinstance(v, str) and v.strip():
                    s = v.strip()
                    break
            else:
                return ""
        elif isinstance(o, list):
            s = "\n".join(b["text"] for b in o
                           if isinstance(b, dict) and isinstance(b.get("text"), str)).strip()
            if not s:
                return ""
        else:
            return ""
    s = _re.sub(r"[`*_#>]+", "", s)
    s = _re.sub(r"\s+", " ", s).strip()
    return s[:1200]


def _msg_text(m):
    """Texte d'un message d'agent, quel que soit le format (chaîne ou liste de blocs)."""
    if not isinstance(m, dict):
        return ""
    c = m.get("content")
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        parts = []
        for b in c:
            if isinstance(b, str):
                parts.append(b)
            elif isinstance(b, dict) and b.get("type") in ("text", "input_text", "output_text") and b.get("text"):
                parts.append(str(b["text"]))
        return "\n".join(parts)
    return ""


def _hermes_sessions():
    out = []
    db = Path(_HOME) / ".hermes/state.db"
    if not db.is_file():
        return out
    try:
        c = _sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=2)
        try:
            rows = c.execute(
                "select s.id, coalesce(s.display_name,''), "
                "(select max(m.timestamp) from messages m where m.session_id = s.id), "
                "(select count(*) from messages m where m.session_id = s.id) "
                "from sessions s order by 3 desc limit ?", (SESSION_LIMIT,)).fetchall()
        finally:
            c.close()
    except Exception as exc:                          # noqa: BLE001
        log("sessions hermes", type(exc).__name__)
        return out
    for sid, name, ts, n in rows:
        out.append({"id": str(sid), "agent": "hermes", "title": (name or "Session Hermes")[:120],
                    "at": int(_num(ts) or 0), "cwd": "", "n": int(n or 0)})
    return out


def _claude_sessions():
    out = []
    root = Path(_HOME) / ".claude/projects"
    if not root.is_dir():
        return out
    for f in root.glob("*/*.jsonl"):
        try:
            st = f.stat()
        except OSError:
            continue
        sid, title, cwd, n, last = f.stem, "", "", 0, st.st_mtime
        try:
            with f.open("r", encoding="utf-8", errors="replace") as fh:
                for i, line in enumerate(fh):
                    if i > 6000:
                        break
                    try:
                        o = json.loads(line)
                    except ValueError:
                        continue
                    t = o.get("type")
                    if t == "last-prompt" and o.get("lastPrompt"):
                        title = str(o["lastPrompt"])[:120]
                    elif t in ("user", "assistant"):
                        n += 1
                        if not cwd and o.get("cwd"):
                            cwd = str(o["cwd"])
                        if o.get("timestamp"):
                            last = max(last, _iso(o["timestamp"]))
                        if not title and t == "user":
                            title = _msg_text(o.get("message"))[:120]
        except OSError:
            continue
        out.append({"id": sid, "agent": "claude", "title": title or "Session Claude Code",
                    "at": int(last), "cwd": cwd, "n": n})
    return out


def _codex_sessions():
    out = []
    root = Path(_HOME) / ".codex/sessions"
    if not root.is_dir():
        return out
    for f in root.glob("*/*/*/*.jsonl"):
        try:
            st = f.stat()
        except OSError:
            continue
        sid, title, cwd, n, last = "", "", "", 0, st.st_mtime
        try:
            with f.open("r", encoding="utf-8", errors="replace") as fh:
                for i, line in enumerate(fh):
                    if i > 8000:
                        break
                    try:
                        o = json.loads(line)
                    except ValueError:
                        continue
                    p = o.get("payload") if isinstance(o.get("payload"), dict) else {}
                    if o.get("type") == "session_meta":
                        sid = str(p.get("id") or sid)
                        cwd = str(p.get("cwd") or cwd)
                        last = max(last, _iso(o.get("timestamp") or p.get("timestamp")))
                    elif o.get("type") == "response_item" and p.get("type") == "message":
                        n += 1
                        if not title and p.get("role") == "user":
                            title = _msg_text(p)[:120]
        except OSError:
            continue
        if sid:
            out.append({"id": sid, "agent": "codex", "title": title or "Session Codex",
                        "at": int(last), "cwd": cwd, "n": n})
    return out


def agent_sessions():
    """Sessions récentes de tous les agents du PC, de la plus récente à la plus ancienne."""
    out = []
    for fn in (_hermes_sessions, _claude_sessions, _codex_sessions):
        try:
            out += fn()
        except Exception as exc:                      # noqa: BLE001
            log("sessions", type(exc).__name__, str(exc)[:80])
    out.sort(key=lambda s: -s.get("at", 0))
    return out[:SESSION_LIMIT]


def agent_session_msgs(agent, sid):
    """Derniers messages texte d'une session, du plus ancien au plus récent."""
    sid = str(sid or "")
    if not sid or "/" in sid or "\\" in sid or ".." in sid:
        return []
    if agent == "hermes":
        db = Path(_HOME) / ".hermes/state.db"
        if not db.is_file():
            return []
        try:
            c = _sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=2)
            try:
                rows = c.execute("select role, content, timestamp from messages where session_id=? "
                                 "order by id desc limit ?", (sid, MSG_LIMIT)).fetchall()
            finally:
                c.close()
        except Exception as exc:                      # noqa: BLE001
            log("messages hermes", type(exc).__name__)
            return []
        out = [{"role": "user" if r == "user" else "agent", "text": clean_text(t), "at": int(_num(ts) or 0)}
               for r, t, ts in reversed(rows) if r in ("user", "assistant")]
        return [m for m in out if m["text"]]
    path = None
    if agent == "claude":
        hits = sorted((Path(_HOME) / ".claude/projects").glob(f"*/{sid}.jsonl"))
        path = hits[0] if hits else None
    elif agent == "codex":
        hits = [f for f in (Path(_HOME) / ".codex/sessions").glob("*/*/*/*.jsonl") if sid in f.name]
        path = hits[0] if hits else None
    if not path or not path.is_file():
        return []
    out = []
    try:
        with path.open("r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                try:
                    o = json.loads(line)
                except ValueError:
                    continue
                if agent == "claude":
                    if o.get("type") not in ("user", "assistant"):
                        continue
                    txt = _msg_text(o.get("message"))
                    role = "user" if o.get("type") == "user" else "agent"
                    at = _iso(o.get("timestamp"))
                else:
                    p = o.get("payload") if isinstance(o.get("payload"), dict) else {}
                    if o.get("type") != "response_item" or p.get("type") != "message":
                        continue
                    txt = _msg_text(p)
                    role = "user" if p.get("role") == "user" else "agent"
                    at = _iso(o.get("timestamp"))
                txt = clean_text(txt)
                if txt:
                    out.append({"role": role, "text": txt, "at": int(at or 0)})
    except OSError:
        return []
    return out[-MSG_LIMIT:]


def resume_argv(aid, argv, session):
    """Ajoute la reprise de session à la ligne de commande d'un agent ; None si l'agent ne sait pas faire."""
    if not session:
        return argv
    s = str(session)[:80]
    if aid in ("hermes", "claude"):
        return argv + ["--resume", s]
    if aid == "codex" and len(argv) >= 3 and argv[1] == "exec":
        tail = argv[-1] if argv[-1] == "-" else None
        head = argv[2:-1] if tail else argv[2:]
        return [argv[0], argv[1], "resume", *head, s] + ([tail] if tail else [])
    return None


# ---- dossier partagé : ~/Control (le téléphone y dépose, et y voit tout ce que le PC y met) ----
SHARE = Path(os.environ.get("CONTROL_SHARE", os.path.join(_HOME, "Control")))
FROM_PHONE = set()          # noms reçus du téléphone : inutile de les lui annoncer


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
    return {"t": "files", "dir": "~/" + str(SHARE.relative_to(_HOME)) if str(SHARE).startswith(_HOME) else str(SHARE),
            "list": items[:300]}


def share_path(name):
    name = str(name or "")
    if not name or "/" in name or "\\" in name or name.startswith(".") or "\x00" in name:
        return None
    p = SHARE / name
    return p if p.is_file() else None


# ---- mise à jour de l'app : l'APK signé déposé dans ~/.local/share/phone-remote/updates ----
UPD_DIR = Path(_HOME) / ".local/share/phone-remote/updates"


def update_info():
    try:
        j = json.loads((UPD_DIR / "update.json").read_text(encoding="utf-8"))
        apk = UPD_DIR / "control.apk"
        if not apk.is_file():
            return None
        return {"code": int(j["code"]), "name": str(j["name"]), "notes": str(j.get("notes", ""))[:700],
                "size": apk.stat().st_size, "sha256": str(j.get("sha256", ""))}
    except (OSError, ValueError, KeyError, TypeError):
        return None


# ---- bascule automatique pavé -> clavier : fcitx5 sait quel champ de texte a le focus ----
_FIELD_RE = _re.compile(r"IC \[([0-9a-fA-F]+)\] program:(\S*) frontend:\S+ cap:([0-9a-fA-F]+) focus:1")
_CAP_SECRET = (1 << 3) | (1 << 36)          # Password | Sensitive (fcitx-utils/capabilityflags.h)


async def text_focus():
    """{"app", "pw"} du champ de texte qui a le focus sur le PC, sinon None."""
    out = await quick(["busctl", "--user", "call", "org.fcitx.Fcitx5", "/controller",
                       "org.fcitx.Fcitx.Controller1", "DebugInfo"], timeout=1.0)
    m = _FIELD_RE.search(out or "")
    if not m:
        return None
    return {"ic": m.group(1), "app": m.group(2)[:60], "pw": bool(int(m.group(3), 16) & _CAP_SECRET)}


# forme du curseur : deux captures 48x48 autour de la souris (avec et sans curseur), on garde la différence.
# Le « I » de texte est étroit, haut et centré sur le point chaud ; flèche, main, redimensionnement non.
_PPM = _re.compile(rb"P6\s+(\d+)\s+(\d+)\s+(\d+)\s")


def _ppm(raw):
    m = _PPM.match(raw or b"")
    if not m:
        return None
    w, h = int(m.group(1)), int(m.group(2))
    data = raw[m.end():m.end() + w * h * 3]
    return (w, h, data) if len(data) == w * h * 3 else None


def _is_ibeam(a, b, hx, hy):
    if not a or not b or a[:2] != b[:2]:
        return None
    w, da, db = a[0], a[2], b[2]
    xs, ys = [], []
    for i in range(0, len(da), 3):
        if abs(da[i] - db[i]) + abs(da[i + 1] - db[i + 1]) + abs(da[i + 2] - db[i + 2]) > 60:
            p = i // 3
            xs.append(p % w)
            ys.append(p // w)
    if len(xs) < 8 or len(xs) > 900:            # pas de curseur visible, ou l'image bouge (vidéo)
        return None
    x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
    bw, bh = x1 - x0 + 1, y1 - y0 + 1
    return bh >= 10 and bw <= bh * 0.5 and abs((x0 + x1) / 2 - hx) <= max(3, bw / 2 + 1) and y0 - 4 <= hy <= y1 + 4


async def cursor_is_text():
    pos = await hypr_json("cursorpos") or {}
    try:
        x, y = int(pos["x"]), int(pos["y"])
    except (KeyError, TypeError, ValueError):
        return None
    gx, gy = max(0, x - 24), max(0, y - 24)
    geo = f"{gx},{gy} 48x48"

    async def grab(cursor):
        argv = ["grim", "-t", "ppm", "-s", "1", "-g", geo] + (["-c"] if cursor else []) + ["-"]
        try:
            p = await asyncio.create_subprocess_exec(*argv, stdout=asyncio.subprocess.PIPE,
                                                     stderr=asyncio.subprocess.DEVNULL)
            out, _ = await asyncio.wait_for(p.communicate(), 2)
            return _ppm(out) if p.returncode == 0 else None
        except (OSError, asyncio.TimeoutError):
            return None
    a, b = await asyncio.gather(grab(True), grab(False))
    return _is_ibeam(a, b, x - gx, y - gy)



# ================= 10.27 : mode jeu =================
# Manette Xbox 360 virtuelle créée via /dev/uinput (mêmes boutons et axes que le pilote xpad) : les jeux,
# Steam et SDL la reconnaissent comme une vraie manette. Profil « clavier » pour les jeux sans manette :
# stick gauche = ZQSD (positions WASD), stick droit = souris, gâchettes = clics, etc.
import fcntl  # noqa: E402


def _iow(nr, size):
    return (1 << 30) | (size << 16) | (ord("U") << 8) | nr


UI_SET_EVBIT, UI_SET_KEYBIT, UI_SET_ABSBIT = _iow(100, 4), _iow(101, 4), _iow(103, 4)
UI_DEV_SETUP, UI_ABS_SETUP = _iow(3, 92), _iow(4, 28)
UI_DEV_CREATE, UI_DEV_DESTROY = 0x5501, 0x5502
EV_ABS_ = 3
# ordre des bits envoyés par l'app (champ b)
GP_BITS = ("a", "b", "x", "y", "lb", "rb", "back", "start", "guide", "ls", "rs", "up", "down", "left", "right")
GP_KEY = {"a": 0x130, "b": 0x131, "x": 0x133, "y": 0x134, "lb": 0x136, "rb": 0x137,
          "back": 0x13A, "start": 0x13B, "guide": 0x13C, "ls": 0x13D, "rs": 0x13E}
GP_AXES = ((0, -32768, 32767, 16, 128), (1, -32768, 32767, 16, 128), (3, -32768, 32767, 16, 128),
           (4, -32768, 32767, 16, 128), (2, 0, 255, 0, 0), (5, 0, 255, 0, 0), (0x10, -1, 1, 0, 0), (0x11, -1, 1, 0, 0))


def _pack(evs):
    return b"".join(struct.pack("qqHHi", 0, 0, t, c, v) for t, c, v in evs)


class VPad:
    """Une manette Xbox 360 virtuelle par téléphone."""

    def __init__(self):
        self.fd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
        try:
            fcntl.ioctl(self.fd, UI_SET_EVBIT, EV_KEY)
            fcntl.ioctl(self.fd, UI_SET_EVBIT, EV_ABS_)
            for code in GP_KEY.values():
                fcntl.ioctl(self.fd, UI_SET_KEYBIT, code)
            for code, lo, hi, fuzz, flat in GP_AXES:
                fcntl.ioctl(self.fd, UI_SET_ABSBIT, code)
                fcntl.ioctl(self.fd, UI_ABS_SETUP, struct.pack("H2xiiiiii", code, 0, lo, hi, fuzz, flat, 0))
            fcntl.ioctl(self.fd, UI_DEV_SETUP,
                        struct.pack("HHHH80sI", 0x03, 0x045E, 0x028E, 0x0110, b"Microsoft X-Box 360 pad", 0))
            fcntl.ioctl(self.fd, UI_DEV_CREATE, 0)
        except OSError:
            os.close(self.fd)
            raise
        self.keys = {}
        self.abs = {}
        log("gamepad on")

    def apply(self, b, lx, ly, rx, ry, lt, rt):
        ev = []
        for i, name in enumerate(GP_BITS[:11]):
            v = (b >> i) & 1
            if self.keys.get(name, 0) != v:
                self.keys[name] = v
                ev.append((EV_KEY, GP_KEY[name], v))
        hx = ((b >> 14) & 1) - ((b >> 13) & 1)
        hy = ((b >> 12) & 1) - ((b >> 11) & 1)
        k = 32.767
        for code, v in ((0, lx * k), (1, ly * k), (3, rx * k), (4, ry * k), (2, lt * .255), (5, rt * .255),
                        (0x10, hx), (0x11, hy)):
            v = int(round(v))
            if self.abs.get(code, 0) != v:
                self.abs[code] = v
                ev.append((EV_ABS_, code, v))
        if ev:
            os.write(self.fd, _pack(ev + [SYN]))

    def neutral(self):
        try:
            self.apply(0, 0, 0, 0, 0, 0, 0)
        except OSError:
            pass

    def close(self):
        self.neutral()
        try:
            fcntl.ioctl(self.fd, UI_DEV_DESTROY, 0)
        except OSError:
            pass
        os.close(self.fd)
        log("gamepad off")


# profil clavier : touches physiques (positions QWERTY, donc ZQSD sur un clavier AZERTY)
KB_BTN = {"a": 57, "b": 46, "x": 18, "y": 19, "lb": 34, "rb": 33, "back": 15, "start": 1,
          "ls": 42, "rs": 47, "up": 103, "down": 108, "left": 105, "right": 106}
KB_STICK = ((1, 1, 31), (1, -1, 17), (0, -1, 30), (0, 1, 32))   # (axe, sens, touche) : S, W, A, D


class KbPad:
    """Les gestes de la manette deviennent clavier + souris (via ydotoold)."""

    def __init__(self):
        self.down = set()
        self.rx = self.ry = 0
        self.mtask = None

    def apply(self, b, lx, ly, rx, ry, lt, rt):
        want = {KB_BTN[n] for i, n in enumerate(GP_BITS) if (b >> i) & 1 and n in KB_BTN}
        st = (lx, ly)
        for ax, sign, code in KB_STICK:
            if st[ax] * sign > 420:
                want.add(code)
        if lt > 500:
            want.add(273)                  # clic droit (viser)
        if rt > 500:
            want.add(272)                  # clic gauche (tirer)
        ev = [(EV_KEY, c, 0) for c in self.down - want] + [(EV_KEY, c, 1) for c in want - self.down]
        if ev:
            YDO.emit(*[e for x in ev for e in (x, SYN)])
        self.down = want
        self.rx, self.ry = rx, ry
        if (abs(rx) > 80 or abs(ry) > 80) and (self.mtask is None or self.mtask.done()):
            self.mtask = asyncio.ensure_future(self._mouse())

    async def _mouse(self):
        fx = fy = 0.0
        while abs(self.rx) > 80 or abs(self.ry) > 80:
            for v, acc in ((self.rx, "x"), (self.ry, "y")):
                m = 0.0 if abs(v) <= 80 else (1 if v > 0 else -1) * ((abs(v) - 80) / 920) ** 1.6 * 12
                if acc == "x":
                    fx += m
                else:
                    fy += m
            dx, dy = int(fx), int(fy)
            fx -= dx
            fy -= dy
            if dx or dy:
                YDO.emit(*[e for e in ((EV_REL, REL_X, dx), (EV_REL, REL_Y, dy)) if e[2]], SYN)
            await asyncio.sleep(0.01)

    def neutral(self):
        self.rx = self.ry = 0
        if self.down:
            YDO.emit(*[e for c in self.down for e in ((EV_KEY, c, 0), SYN)])
        self.down = set()

    def close(self):
        self.neutral()


_PADS = {}       # id du téléphone → {"dev", "mode", "t"}


def gp_get(cid, mode):
    ent = _PADS.get(cid)
    if ent and ent["mode"] == mode:
        if ent["t"]:
            ent["t"].cancel()
            ent["t"] = None
        return ent["dev"]
    if ent:
        ent["dev"].close()
        _PADS.pop(cid, None)
    if mode == "pad" and sum(1 for e in _PADS.values() if e["mode"] == "pad") >= 4:
        raise OSError(0, "4 manettes au maximum")
    dev = VPad() if mode == "pad" else KbPad()
    _PADS[cid] = {"dev": dev, "mode": mode, "t": None}
    return dev


def gp_player(cid):
    pads = [k for k, e in _PADS.items() if e["mode"] == "pad"]
    return pads.index(cid) + 1 if cid in pads else 0


def _gp_drop(cid):
    ent = _PADS.pop(cid, None)
    if ent:
        ent["dev"].close()


def gp_release(cid):
    """Relâche tout ; la manette virtuelle reste branchée 2 min (le jeu ne la perd pas si on revient vite)."""
    ent = _PADS.get(cid)
    if not ent:
        return
    if ent["mode"] == "kbd":
        _gp_drop(cid)
        return
    ent["dev"].neutral()
    if ent["t"]:
        ent["t"].cancel()
    ent["t"] = asyncio.get_event_loop().call_later(120, _gp_drop, cid)



# ================= bureaux par écran (Omarchy) =================
# Omarchy donne à chaque écran ses bureaux 1 à 10 : Hyprland les numérote par blocs de dix
# (écran du portable 1-10, écran suivant 11-20, …) et la barre affiche 1-10. L'appli parle donc
# en numéros de la barre et passe par les commandes d'Omarchy, les mêmes que Super + chiffre.
def _omarchy_mw():
    for root in (os.environ.get("OMARCHY_PATH"), "/usr/share/omarchy", str(Path.home() / ".local/share/omarchy")):
        if root and Path(root, "default/hypr/monitor-workspaces.lua").exists():
            return True
    return False


OMARCHY_MW = _omarchy_mw()


def ws_slot(i):
    """Numéro du bureau tel que la barre l'affiche."""
    try:
        i = int(i)
    except (TypeError, ValueError):
        return i
    if OMARCHY_MW and i > 0:
        return (i - 1) % 10 + 1
    return i


async def ws_dispatch(expr, fallback=None):
    """Lance une commande de bureau ; si celle d'Omarchy n'existe pas (autre config), repli sur Hyprland pur."""
    argv = ["hyprctl", "dispatch", expr]
    code, txt = await run_cap(argv) if (OMARCHY_MW or not fallback) else (1, "")
    if (code != 0 or "error" in txt) and fallback:
        argv = ["hyprctl", "dispatch", fallback]
        code, txt = await run_cap(argv)
    txt = txt.strip()
    head = "ok" if code == 0 and "error" not in txt else f"code {code}"
    log("action", head, " ".join(argv)[:90])
    return f"{head} — {' '.join(argv)}\n{txt}"[:2000]



# ================= 10.30 : Wi-Fi et Bluetooth du PC =================
import re  # noqa: E402

MAC_RE = re.compile(r"^([0-9A-F]{2}:){5}[0-9A-F]{2}$")


async def _cmd(argv, timeout=20):
    """(code, sortie+erreurs) sans le verrou des actions : une connexion Wi-Fi peut durer 30 s."""
    try:
        p = await asyncio.create_subprocess_exec(*argv, stdout=asyncio.subprocess.PIPE,
                                                 stderr=asyncio.subprocess.STDOUT, start_new_session=True)
    except FileNotFoundError:
        return 127, f"{argv[0]} introuvable"
    try:
        out, _ = await asyncio.wait_for(p.communicate(), timeout)
    except asyncio.TimeoutError:
        try:
            p.kill()
        except ProcessLookupError:
            pass
        return 124, "délai dépassé"
    return p.returncode, out.decode(errors="replace")


def _nm_split(line):
    """Découpe une ligne « nmcli -t » (les deux-points des valeurs y sont précédés d'une barre oblique inverse)."""
    out, cur, esc = [], [], False
    for ch in line:
        if esc:
            cur.append(ch)
            esc = False
        elif ch == "\\":
            esc = True
        elif ch == ":":
            out.append("".join(cur))
            cur = []
        else:
            cur.append(ch)
    out.append("".join(cur))
    return out


_WIFI_LAST = None
_wifi_profiles_cache = (0.0, {})


async def wifi_profiles():
    """SSID → nom du profil enregistré (le nom d'un profil peut différer du SSID)."""
    global _wifi_profiles_cache
    at, cache = _wifi_profiles_cache
    if time.monotonic() - at < 20:
        return cache
    _, out = await _cmd(["nmcli", "-t", "-f", "NAME,TYPE", "connection", "show"], 6)
    names = [f[0] for f in (_nm_split(l) for l in out.splitlines()) if len(f) >= 2 and f[1] == "802-11-wireless"]

    async def ssid_of(name):
        code, o = await _cmd(["nmcli", "-g", "802-11-wireless.ssid", "connection", "show", "id", name], 6)
        return (o.strip().replace("\\:", ":"), name) if code == 0 else (None, name)
    res = await asyncio.gather(*[ssid_of(n) for n in names[:30]])
    cache = {}
    for ssid, name in res:
        if ssid and ssid not in cache:
            cache[ssid] = name
    _wifi_profiles_cache = (time.monotonic(), cache)
    return cache


async def wifi_profile(ssid):
    return (await wifi_profiles()).get(ssid)


async def wifi_dev():
    _, out = await _cmd(["nmcli", "-t", "-f", "DEVICE,TYPE,STATE,CONNECTION", "device"], 5)
    for f in (_nm_split(l) for l in out.splitlines()):
        if len(f) >= 4 and f[1] == "wifi":
            return f[0], (f[3] if f[2].startswith("connected") else "")
    return "", ""


async def wifi_state(rescan=False):
    code, radio = await _cmd(["nmcli", "radio", "wifi"], 5)
    on = radio.strip() == "enabled"
    dev, active = await wifi_dev()
    nets = {}
    if on and dev:
        _, out = await _cmd(["nmcli", "-t", "-f", "IN-USE,SSID,SIGNAL,SECURITY", "device", "wifi", "list",
                             "--rescan", "yes" if rescan else "no"], 20 if rescan else 6)
        for f in (_nm_split(l) for l in out.splitlines()):
            if len(f) < 4 or not f[1]:
                continue
            try:
                q = int(f[2] or 0)
            except ValueError:
                q = 0
            cur = nets.get(f[1])
            use = f[0].strip() == "*"
            if cur is None or q > cur["q"] or use:
                nets[f[1]] = {"s": f[1], "q": max(q, cur["q"]) if cur else q,
                              "lock": f[3].strip() not in ("", "--"), "on": use or bool(cur and cur["on"])}
    prof = await wifi_profiles()
    for n in nets.values():
        n["known"] = n["s"] in prof
    cur_ssid = next((n["s"] for n in nets.values() if n["on"]), "")
    if not cur_ssid and active:
        cur_ssid = next((k for k, v in prof.items() if v == active), active)
    lst = sorted(nets.values(), key=lambda n: (not n["on"], not n["known"], -n["q"]))[:40]
    st = {"t": "wifi", "on": on, "dev": dev, "cur": cur_ssid, "list": lst}
    if _WIFI_LAST and time.time() - _WIFI_LAST["at"] < 180:
        st["last"] = {k: v for k, v in _WIFI_LAST.items() if k != "at"}
    return st


def _wifi_err(out):
    low = out.lower()
    if "secrets were required" in low or "802-11-wireless-security" in low or "password" in low or "psk" in low:
        return "Mot de passe refusé"
    if "no network with ssid" in low:
        return "Réseau introuvable (trop loin ?)"
    if "délai" in low or "timeout" in low:
        return "Le réseau ne répond pas"
    line = [l for l in out.strip().splitlines() if l.strip()]
    return (line[-1] if line else "Échec de la connexion").replace("Error: ", "")[:120]


async def wifi_connect(ssid, pw, emit):
    """Connexion au réseau choisi ; en cas d'échec, retour au réseau d'avant (le PC reste joignable)."""
    global _WIFI_LAST, _wifi_profiles_cache
    dev, prev = await wifi_dev()
    profile = await wifi_profile(ssid)
    if profile and pw:              # réseau enregistré mais mot de passe changé : on met à jour le profil
        await _cmd(["nmcli", "connection", "modify", "id", profile, "wifi-sec.psk", pw], 10)
    if profile:
        argv = ["nmcli", "--wait", "30", "connection", "up", "id", profile]
    else:
        argv = ["nmcli", "--wait", "30", "device", "wifi", "connect", ssid]
        if pw:
            argv += ["password", pw]
        if dev:
            argv += ["ifname", dev]
    code, out = await _cmd(argv, 40)
    ok = code == 0
    back = ""
    if not ok and prev and prev != profile:
        _, now = await wifi_dev()
        if not now:
            c2, _ = await _cmd(["nmcli", "--wait", "25", "connection", "up", "id", prev], 30)
            if c2 == 0:
                back = prev
    _wifi_profiles_cache = (0.0, {})
    _WIFI_LAST = {"s": ssid, "ok": ok, "err": "" if ok else _wifi_err(out), "back": back, "at": time.time()}
    log("wifi", "ok" if ok else "échec", ssid[:40], ("retour " + back[:30]) if back else "")
    await emit({"t": "wifi-done", **{k: v for k, v in _WIFI_LAST.items() if k != "at"}})
    await emit(await wifi_state())


_bt_lock = asyncio.Lock()
_bt_scanning = False


def _bt_parse(txt):
    out = []
    for l in (txt or "").splitlines():
        p = l.strip().split(" ", 2)
        if len(p) >= 2 and p[0] == "Device" and MAC_RE.match(p[1].upper()):
            out.append((p[1].upper(), p[2].strip() if len(p) > 2 else ""))
    return out


async def bt_state():
    show = (await _cmd(["bluetoothctl", "show"], 4))[1]
    on = "Powered: yes" in show
    allv = _bt_parse((await _cmd(["bluetoothctl", "devices"], 4))[1])
    paired = {m for m, _ in _bt_parse((await _cmd(["bluetoothctl", "devices", "Paired"], 4))[1])}
    conn = {m for m, _ in _bt_parse((await _cmd(["bluetoothctl", "devices", "Connected"], 4))[1])}
    items = []
    for mac, name in allv:
        nameless = not name or re.fullmatch(r"([0-9A-F]{2}[-:]){5}[0-9A-F]{2}", name.upper())
        if nameless and mac not in paired:
            continue
        items.append({"m": mac, "n": name or mac, "p": mac in paired, "c": mac in conn, "i": ""})
    items.sort(key=lambda d: (not d["c"], not d["p"], d["n"].lower()))
    items = items[:40]

    async def icon(d):
        o = (await _cmd(["bluetoothctl", "info", d["m"]], 4))[1]
        m = re.search(r"Icon: (\S+)", o)
        d["i"] = m.group(1) if m else ""
    await asyncio.gather(*[icon(d) for d in items[:24]])
    return {"t": "btd", "on": on, "scan": _bt_scanning, "list": items}


async def bt_scan(emit, secs=12):
    """Recherche des appareils à proximité ; la liste se met à jour pendant la recherche."""
    global _bt_scanning
    if _bt_scanning:
        return
    _bt_scanning = True
    try:
        task = asyncio.ensure_future(_cmd(["bluetoothctl", "--timeout", str(secs), "scan", "on"], secs + 6))
        for _ in range(secs // 4):
            await asyncio.sleep(4)
            await emit(await bt_state())
        await task
    finally:
        _bt_scanning = False
    await emit(await bt_state())


async def bt_device_op(op, mac):
    """pair / connect / disconnect / forget via la commande d'Omarchy, puis vérifie le résultat."""
    async with _bt_lock:
        await _cmd(["omarchy", "bluetooth", "device", op, mac], 50)
        info = (await _cmd(["bluetoothctl", "info", mac], 5))[1]
    log("bluetooth", op, mac[-5:])
    if op in ("pair", "connect"):
        return "Connected: yes" in info
    if op == "disconnect":
        return "Connected: yes" not in info
    return "Paired: yes" not in info



# ================= saisie par vraies touches =================
# Le texte est rejoué en touches du clavier physique, sur la disposition active de Hyprland : le
# même chemin qu'un vrai clavier (ydotoold), que fcitx5 et toutes les applis comprennent.
# xkbcli dit comment obtenir chaque caractère (touche + Maj / AltGr, ou touche morte puis lettre).
_KS = {}                 # caractère → [(modificateurs, touche), …] ou None
_KB = None               # (disposition, variante)
_ks_warm = False
_HOW_ROW = re.compile(r"^\s*(\d+)\s+(\S+)\s+(\d+)\s+(.+?)\s+(\d+)\s+\[(.*)\]\s*$")
_HOW_SEQ = re.compile(r"^(\d{2})?\s+(\S+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.+?)\s+(\d+)\s+\[(.*)\]\s*$")
KEY_LSHIFT, KEY_RALT = 42, 100           # AltGr = Alt droite (ISO_Level3_Shift) sur les dispositions européennes


def _mods(txt):
    toks = set(txt.split())
    if toks - {"Shift", "Mod5", "LevelThree"}:
        return None                      # Verr. Maj, Ctrl… : on écarte
    m = []
    if "Shift" in toks:
        m.append(KEY_LSHIFT)
    if toks & {"Mod5", "LevelThree"}:
        m.append(KEY_RALT)
    return tuple(m)


def _parse_how(out):
    direct, seqs, sec, cur = [], [], None, None
    for line in out.splitlines():
        if line.startswith("=== Direct"):
            sec = "d"
            continue
        if line.startswith("=== Access via Compose"):
            sec = "c"
            continue
        if sec == "d":
            m = _HOW_ROW.match(line)
            if m and m.group(3) == "1":
                mods, code = _mods(m.group(6)), int(m.group(1)) - 8
                if mods is not None and 0 < code < 249:
                    direct.append([(mods, code)])
        elif sec == "c":
            if line.startswith("---"):
                cur = None
                continue
            m = _HOW_SEQ.match(line)
            if not m:
                continue
            if m.group(1):
                cur = {"syms": [], "steps": [], "ok": True}
                seqs.append(cur)
            if cur is None:
                continue
            mods, code = _mods(m.group(8)), int(m.group(3)) - 8
            cur["syms"].append(m.group(2))
            if mods is None or m.group(5) != "1" or not 0 < code < 249:
                cur["ok"] = False
            else:
                cur["steps"].append((mods, code))
    if direct:
        return min(direct, key=lambda st: len(st[0][0]))
    for q in seqs:                       # touches mortes seulement (pas besoin de touche Compose)
        if q["ok"] and len(q["steps"]) <= 3 and q["syms"] and q["syms"][0].startswith("dead_"):
            return q["steps"]
    return None


async def _kb_layout():
    global _KB
    if _KB is None:
        def opt(txt):
            for line in (txt or "").splitlines():
                if line.startswith("str:"):
                    return line[4:].strip().split(",")[0].strip()
            return ""
        lay = opt(await quick(["hyprctl", "getoption", "input:kb_layout"], 2)) or os.environ.get("PR_LAYOUT") or "us"
        var = opt(await quick(["hyprctl", "getoption", "input:kb_variant"], 2))
        _KB = (lay, var)
    return _KB


async def key_steps(ch):
    if ch in _KS:
        return _KS[ch]
    if ch == "\n":
        st = [((), KEYS["enter"])]
    elif ch == "\t":
        st = [((), KEYS["tab"])]
    elif ord(ch) < 32:
        st = None
    else:
        lay, var = await _kb_layout()
        argv = ["xkbcli", "how-to-type", "--layout", lay] + (["--variant", var] if var else []) + [f"U+{ord(ch):04X}"]
        out = await quick(argv, 3)
        st = _parse_how(out) if out else None
    _KS[ch] = st
    return st


async def press_steps(steps):
    """Appuie la suite de touches (modificateurs tenus pendant la touche). False si ydotoold manque."""
    for mods, code in steps:
        down = [(EV_KEY, m, 1) for m in mods] + [(EV_KEY, code, 1), SYN]
        up = [(EV_KEY, code, 0)] + [(EV_KEY, m, 0) for m in reversed(mods)] + [SYN]
        if not YDO.emit(*down):
            return False
        await asyncio.sleep(0.003)
        if not YDO.emit(*up):
            return False
        await asyncio.sleep(0.002)
    return True


def _warm_keys():
    """Première saisie : les caractères courants sont calculés d'avance, en tâche de fond."""
    global _ks_warm
    if _ks_warm:
        return
    _ks_warm = True

    async def go():
        for ch in ("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,;:!?'\"-_()@&/*+=%€$#<>[]{}|\\~^`"
                   "éèêëàâäùûüîïôöçœæÉÈÊÀÇÔÎÛŒ’«»…"):
            await key_steps(ch)
    asyncio.ensure_future(go())



# ================= 10.36 : moins de processus =================
def _hypr_sock():
    base = Path(os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}") / "hypr"
    sig = os.environ.get("HYPRLAND_INSTANCE_SIGNATURE")
    if sig and (base / sig / ".socket.sock").exists():
        return str(base / sig / ".socket.sock")
    try:
        socks = sorted(base.glob("*/.socket.sock"), key=lambda p: p.stat().st_mtime, reverse=True)
    except OSError:
        socks = []
    return str(socks[0]) if socks else None


async def hypr_json(cmd):
    """Requête JSON à Hyprland par sa socket (comme hyprctl, sans lancer de processus) ; repli sur hyprctl."""
    path = _hypr_sock()
    if path:
        w = None
        try:
            r, w = await asyncio.wait_for(asyncio.open_unix_connection(path), 1.0)
            w.write(f"j/{cmd}".encode())
            await w.drain()
            data = await asyncio.wait_for(r.read(), 2.0)
            val = _json(data.decode(errors="replace"))
            if val is not None:
                return val
        except (OSError, asyncio.TimeoutError, ValueError):
            pass
        finally:
            if w is not None:
                try:
                    w.close()
                except Exception:                     # noqa: BLE001
                    pass
    return _json(await quick(["hyprctl", "-j", cmd]))


_addrs_cache = (0.0, [])


async def local_addrs():
    """Adresses IPv4 du PC (réseau local, Tailscale…), relues au plus toutes les 10 s."""
    global _addrs_cache
    at, val = _addrs_cache
    if time.monotonic() - at < 10:
        return val
    out = await quick(["ip", "-4", "-o", "addr", "show", "scope", "global"]) or ""
    val = [l.split()[3].split("/")[0] for l in out.splitlines() if len(l.split()) > 3][:8]
    _addrs_cache = (time.monotonic(), val)
    return val



# ================= 10.37 : historique du presse-papiers du PC =================
# wl-paste --watch relance une petite commande à chaque nouvelle copie : elle écrit le texte suivi
# d'un séparateur (0x1E). Rien n'est écrit sur le disque ; 25 textes au plus, 16 000 caractères chacun.
CLIP_HIST = []
_clip_seq = 0
_CLIP_CMD = ('wl-paste --list-types 2>/dev/null | grep -qiE "passwordmanagerhint|x-kde-passwordManagerHint|ConcealedType" '
             '&& exit 0; cat; printf "\\036"')


def clip_add(text):
    global _clip_seq
    if not text or not text.strip():
        return
    now = time.monotonic()
    for k in [k for k, t in _CLIP_QUIET.items() if t < now]:
        _CLIP_QUIET.pop(k, None)
    if text in _CLIP_QUIET or text.rstrip("\n") in _CLIP_QUIET:
        return                                     # texte collé par Control (saisie en arabe, émojis…)
    text = text[:16000]
    CLIP_HIST[:] = [e for e in CLIP_HIST if e["text"] != text]
    _clip_seq += 1
    CLIP_HIST.insert(0, {"id": _clip_seq, "text": text, "at": int(time.time())})
    del CLIP_HIST[25:]


def clip_list():
    return {"t": "cliphist", "list": [{"id": e["id"], "text": e["text"][:6000], "cut": len(e["text"]) > 6000, "at": e["at"]}
                                      for e in CLIP_HIST]}


async def clip_watch():
    while True:
        try:
            p = await asyncio.create_subprocess_exec("wl-paste", "--type", "text", "--watch", "sh", "-c", _CLIP_CMD,
                                                     stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        except FileNotFoundError:
            log("presse-papiers : wl-paste absent, pas d'historique")
            return
        buf = b""
        while True:
            chunk = await p.stdout.read(65536)
            if not chunk:
                break
            buf += chunk
            while b"\x1e" in buf:
                rec, buf = buf.split(b"\x1e", 1)
                clip_add(rec.decode(errors="replace"))
            if len(buf) > 1 << 20:
                buf = b""
        await p.wait()
        await asyncio.sleep(5)                  # wl-paste s'est arrêté (session, compositeur) : on relance
