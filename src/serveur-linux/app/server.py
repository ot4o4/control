#!/usr/bin/env python3
"""phone-remote — use a phone browser as wireless trackpad + keyboard.

Serves a mobile web UI over the LAN and injects input into the Wayland
session through ydotool (uinput) and wtype (text, layout aware).
Token protected. Single client focus, no cloud.

Controls:  pad = move / tap-click / 2-finger scroll / long-press drag.
"""
import asyncio
import gzip
import mimetypes
import hmac
import json
import os
import secrets
import signal
import socket
import sys
import tempfile
import time
import urllib.parse
from pathlib import Path

from aiohttp import WSMsgType, web

import shutil

import engine
from engine import Session, log, quick

BASE = Path(__file__).resolve().parent
ROOT = BASE.parent                    # ~/.local/share/phone-remote
STATIC = BASE / "static"
CONF = ROOT / "config.json"
LOG = ROOT / "phone-remote.log"

PORT = int(os.environ.get("PR_PORT", "8765"))
DISCO_PORT = int(os.environ.get("PR_DISCO_PORT", "8766"))
LAYOUT = os.environ.get("PR_LAYOUT", "fr")     # xkb layout for text typing
TOKEN = ""
_lock = asyncio.Lock()
_clients = set()
_disc_transport = None

async def ws_handler(request):
    if not check_token(request):
        return web.Response(status=401, text="bad token")
    ws = web.WebSocketResponse(heartbeat=25, max_msg_size=64 * 1024)
    await ws.prepare(request)
    sock = request.transport.get_extra_info("socket") if request.transport else None
    if sock is not None:                      # pas d'algorithme de Nagle : chaque réponse part tout de suite
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
    sess = Session(ws)
    _clients.add(ws)
    log("client in", request.remote)
    task = asyncio.ensure_future(sess.pump())
    try:
        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                try:
                    await sess.q.put(json.loads(msg.data))
                except (ValueError, TypeError):
                    pass
            elif msg.type == WSMsgType.ERROR:
                break
    finally:
        await sess.q.put(None)
        task.cancel()
        _clients.discard(ws)
        log("client out", request.remote)
    return ws


def check_token(request):
    got = request.query.get("k") or request.cookies.get("pr_token") or ""
    return bool(got) and hmac.compare_digest(got, TOKEN)


@web.middleware
async def guard(request, handler):
    path = request.path
    if path in ("/healthz", "/manifest.webmanifest", "/apple-touch-icon.png", "/apple-touch-icon-precomposed.png",
                "/icon-192.png", "/icon-512.png", "/favicon.ico", "/fonts/Oxanium.ttf",
                "/pair/info", "/pair/start", "/pair/check"):
        return await handler(request)           # rien de secret : Safari les demande sans la clé
    if not check_token(request):
        if request.method == "GET" and path in ("/", "/index.html", "/pair"):
            return await pair_page(request)     # 10.53 : un iPhone se relie tout seul, par un code affiché sur le PC
        return web.Response(status=401, text="lien invalide : token manquant")
    resp = await handler(request)
    if path == "/" or path.endswith((".html", ".css", ".js", ".webmanifest", ".svg")):
        resp.headers.setdefault("Cache-Control", "no-cache")   # les assets changent souvent
    if request.query.get("k") and path == "/":
        resp.set_cookie("pr_token", TOKEN, max_age=31536000, httponly=True,
                        samesite="Lax")
    return resp


# ---- 10.53 : appairage d'un téléphone sans QR ni Android ----
# Sur l'iPhone, Safari ouvre l'adresse du PC (nom.local:8765) ; le PC affiche un code à 6 chiffres en notification ;
# le bon code donne la clé (et le cookie). Code valable 2 min, 5 essais par code, 15 erreurs en 10 min bloquent.
PAIR = {"code": None, "exp": 0.0, "tries": 0, "last": 0.0}
PAIR_FAILS = []
_TS_NAME = {"name": None, "at": 0.0}


async def _ts_name():
    now = time.monotonic()
    if now - _TS_NAME["at"] < 60:
        return _TS_NAME["name"]
    _TS_NAME["at"] = now
    try:
        p = await asyncio.create_subprocess_exec("tailscale", "status", "--json", stdout=asyncio.subprocess.PIPE,
                                                 stderr=asyncio.subprocess.DEVNULL)
        out, _ = await asyncio.wait_for(p.communicate(), 3)
        name = (json.loads(out or b"{}").get("Self") or {}).get("DNSName") or ""
        _TS_NAME["name"] = name.rstrip(".") or None
    except Exception:                                 # noqa: BLE001
        _TS_NAME["name"] = None
    return _TS_NAME["name"]


async def pair_page(request):
    return web.FileResponse(STATIC / "pair.html", headers={"Cache-Control": "no-store"})


async def pair_info(request):
    host = socket.gethostname()
    ts = await _ts_name()
    return web.json_response({"pc": host, "local": f"{host}.local:{PORT}", "ts": f"{ts}:{PORT}" if ts else None},
                             headers={"Cache-Control": "no-store"})


async def pair_start(request):
    now = time.monotonic()
    if not PAIR["code"] or now > PAIR["exp"]:
        PAIR.update(code=f"{secrets.randbelow(10 ** 6):06d}", exp=now + 120, tries=0)
    left = int(PAIR["exp"] - now)
    if now - PAIR["last"] < 4:                        # pas de rafale de notifications
        return web.json_response({"ok": True, "secs": left})
    PAIR["last"] = now
    code = PAIR["code"]
    who = request.remote or "?"
    log("appairage : code affiché sur le PC pour", who)
    asyncio.ensure_future(engine.quick(
        ["notify-send", "-a", "Control", "-u", "critical", "-t", "120000", "-i", "phone",
         f"Code Control : {code[:3]} {code[3:]}",
         f"Un téléphone ({who}) veut se relier à ce PC : tape ce code dessus. Si ce n’est pas toi, ignore ce message."], 4))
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
    asyncio.ensure_future(engine.quick(["notify-send", "-a", "Control", "-i", "phone", "Téléphone relié à Control",
                                        "Tu peux le piloter depuis ce téléphone."], 4))
    resp = web.json_response({"ok": True, "url": f"/?k={TOKEN}"})
    resp.set_cookie("pr_token", TOKEN, max_age=31536000, httponly=True, samesite="Lax")
    return resp


# ---- 10.59 : appli web plus légère : fichiers texte et polices compressés (gzip, gardés en mémoire tant que le
#      fichier ne change pas), app.js / style.css versionnés gardés un an par le téléphone, polices 30 jours ----
_GZ = {}
_CT = {".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml",
       ".webmanifest": "application/manifest+json", ".json": "application/json", ".ttf": "font/ttf"}


async def static_gz(request):
    rel = request.match_info.get("path") or "index.html"
    base = STATIC.resolve()
    f = (base / rel).resolve()
    if base not in f.parents or not f.is_file():
        raise web.HTTPNotFound()
    st = f.stat()
    etag = f'"{st.st_mtime_ns:x}-{st.st_size:x}"'
    ext = f.suffix.lower()
    if ext in (".js", ".css") and request.query.get("v"):
        cache = "public, max-age=31536000, immutable"
    elif ext in (".ttf", ".png"):
        cache = "public, max-age=2592000"
    else:
        cache = "no-cache"
    headers = {"ETag": etag, "Vary": "Accept-Encoding", "Cache-Control": cache}
    if request.headers.get("If-None-Match") == etag:
        return web.Response(status=304, headers=headers)
    key = str(f)
    hit = _GZ.get(key)
    if not hit or hit[0] != etag:
        raw = f.read_bytes()
        hit = (etag, raw, gzip.compress(raw, 6) if len(raw) > 1400 else None)
        _GZ[key] = hit
    _, raw, gz = hit
    body = raw
    if gz and "gzip" in request.headers.get("Accept-Encoding", ""):
        headers["Content-Encoding"] = "gzip"
        body = gz
    ctype = _CT.get(ext) or mimetypes.guess_type(f.name)[0] or "application/octet-stream"
    text = ctype.startswith("text/") or ctype.endswith(("json", "+xml"))
    return web.Response(body=body, headers=dict(headers, **{"Content-Type": ctype + ("; charset=utf-8" if text else "")}))


async def shot(request):
    """Aperçu de l'écran du PC (JPEG), protégé par la clé comme le reste."""
    try:
        w = int(request.query.get("w", "960"))
    except ValueError:
        w = 960
    data = await engine.screenshot(max(240, min(2560, w)))
    if not data:
        return web.Response(status=503, text="capture impossible")
    return web.Response(body=data, content_type="image/jpeg", headers={"Cache-Control": "no-store"})


async def stream(request):
    """Aperçu en direct à 30 ou 60 images/s : flux multipart d'images JPEG (lu par l'appli, image la plus récente)."""
    try:
        w = int(request.query.get("w", "720"))
        fps = int(request.query.get("fps", "30"))
    except ValueError:
        w, fps = 720, 30
    cors = {"Access-Control-Allow-Origin": "*", "Cache-Control": "no-store"}
    st = await engine.screen_stream(w, fps)
    if st is None:
        return web.Response(status=503, text="flux impossible (wf-recorder absent ?)", headers=cors)
    resp = web.StreamResponse(headers=dict(cors, **{"Content-Type": "multipart/x-mixed-replace; boundary=ctlframe"}))
    await resp.prepare(request)
    st.join()
    seq = 0
    try:
        while not st.dead:
            frame, seq = await st.next_frame(seq)
            if frame is None:
                continue
            await resp.write(b"--ctlframe\r\nContent-Type: image/jpeg\r\nContent-Length: %d\r\n\r\n" % len(frame)
                             + frame + b"\r\n")
    except (ConnectionError, asyncio.CancelledError, RuntimeError):
        pass
    finally:
        st.leave()
    return resp


async def cam(request):
    """Image de la caméra du PC (JPEG), protégée par la clé ; le PC affiche une notification à l'ouverture."""
    try:
        w = int(request.query.get("w", "640"))
    except ValueError:
        w = 640
    data = await engine.camera(w)
    if not data:
        return web.Response(status=503, text="caméra occupée ou absente")
    return web.Response(body=data, content_type="image/jpeg", headers={"Cache-Control": "no-store"})



def _human(n):
    for unit in ("o", "Ko", "Mo", "Go"):
        if n < 1024 or unit == "Go":
            return f"{n:.0f} {unit}" if unit == "o" else f"{n:.1f} {unit}".replace(".", ",")
        n /= 1024


def _safe_name(raw):
    n = str(raw or "").replace("\\", "/").split("/")[-1].strip().lstrip(".")
    n = "".join(ch for ch in n if ch >= " " and ch not in '<>:"|?*\x7f')[:180].strip()
    return n or "fichier"


def _unique(dirp, name):
    p = dirp / name
    if not p.exists():
        return p
    stem, suf = os.path.splitext(name)
    for i in range(1, 1000):
        p = dirp / f"{stem} ({i}){suf}"
        if not p.exists():
            return p
    return dirp / f"{stem}-{secrets.token_hex(3)}{suf}"


MAX_UP = 4 * 1024 ** 3


async def upload(request):
    """Fichier envoyé par le téléphone : écrit dans ~/Control, sans jamais écraser."""
    engine.SHARE.mkdir(parents=True, exist_ok=True)
    dest = _unique(engine.SHARE, _safe_name(request.query.get("name")))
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
    except Exception as exc:                          # noqa: BLE001
        try:
            tmp.unlink()
        except OSError:
            pass
        return web.json_response({"ok": False, "error": str(exc)[:200]}, status=400)
    engine.FROM_PHONE.add(dest.name)
    log("reçu", dest.name, size)
    asyncio.ensure_future(engine.quick(["notify-send", "-a", "Control", "-i", "document-save",
                                        "Reçu du téléphone", f"{dest.name} ({_human(size)}) dans ~/Control"]))
    return web.json_response({"ok": True, "name": dest.name, "size": size})


async def download(request):
    """Fichier du dossier partagé, pour le téléphone."""
    p = engine.share_path(request.query.get("n"))
    if not p:
        return web.Response(status=404, text="fichier introuvable")
    return web.FileResponse(p, headers={
        "Content-Disposition": "attachment; filename*=UTF-8''" + urllib.parse.quote(p.name),
        "Cache-Control": "no-store"})


async def update_apk(request):
    apk = engine.UPD_DIR / "control.apk"
    if not apk.is_file():
        return web.Response(status=404, text="aucune mise à jour")
    return web.FileResponse(apk, headers={"Content-Type": "application/vnd.android.package-archive",
                                          "Cache-Control": "no-store"})


async def share_watch():
    """Annonce au téléphone les fichiers que le PC dépose dans ~/Control."""
    known = engine.share_names()
    while True:
        await asyncio.sleep(2.5)
        if not _clients:                 # personne à prévenir : on ne lit pas le dossier
            known = None
            continue
        cur = engine.share_names()
        if known is None:                # un téléphone vient de se relier : on part de l'état actuel
            known = cur
            continue
        new = sorted(cur - known - engine.FROM_PHONE)
        known = cur
        if new and _clients:
            for ws in list(_clients):
                try:
                    await ws.send_json({"t": "files-new", "names": new[:20]})
                except Exception:                     # noqa: BLE001
                    pass



# ---- bouton vocal de l'agent sur le bureau du PC ----
ORB_WAV = Path(os.environ.get("XDG_RUNTIME_DIR", "/tmp")) / "control-orb.wav"
STT_URL = "http://127.0.0.1:8099/v1/audio/transcriptions"      # faster-whisper local (voxtype-stt)
_orb_rec = None


def _local(request):
    return request.remote in ("127.0.0.1", "::1")


async def orb_page(request):
    return web.FileResponse(Path(__file__).parent / "orb.html", headers={"Cache-Control": "no-store"})


async def _transcribe(path):
    import aiohttp
    form = aiohttp.FormData()
    form.add_field("file", path.read_bytes(), filename="voix.wav", content_type="audio/wav")
    form.add_field("model", "small")
    form.add_field("language", "fr")
    async with aiohttp.ClientSession() as s:
        async with s.post(STT_URL, data=form, timeout=aiohttp.ClientTimeout(total=90)) as r:
            j = await r.json(content_type=None)
    return str((j or {}).get("text") or "").strip()


async def orb_rec(request):
    """on=1 : le micro du PC enregistre ; on=0 : arrêt, transcription, texte rendu à la page."""
    global _orb_rec
    if not _local(request):                       # seulement depuis ce PC (le bouton du bureau)
        return web.json_response({"ok": False, "error": "local seulement"}, status=403)
    if request.query.get("on") == "1":
        if _orb_rec and _orb_rec.returncode is None:
            _orb_rec.terminate()
        try:
            ORB_WAV.unlink()
        except OSError:
            pass
        try:
            _orb_rec = await asyncio.create_subprocess_exec(
                "pw-record", "--rate", "16000", "--channels", "1", "--format", "s16", str(ORB_WAV),
                stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
        except FileNotFoundError:
            return web.json_response({"ok": False, "error": "pw-record introuvable"})
        return web.json_response({"ok": True})
    p, _orb_rec = _orb_rec, None
    if p and p.returncode is None:
        p.send_signal(signal.SIGINT)
        try:
            await asyncio.wait_for(p.wait(), 3)
        except asyncio.TimeoutError:
            p.kill()
    if not ORB_WAV.exists() or ORB_WAV.stat().st_size < 9000:      # moins de ~0,3 s : rien à transcrire
        return web.json_response({"ok": False, "text": ""})
    try:
        text = await _transcribe(ORB_WAV)
    except Exception as exc:                      # noqa: BLE001
        log("orb stt", type(exc).__name__, str(exc)[:120])
        text = ""
    finally:
        try:
            ORB_WAV.unlink()
        except OSError:
            pass
    if text:
        asyncio.ensure_future(engine.quick(["notify-send", "-a", "Control", "-i", "audio-input-microphone",
                                            "Agent · tu as dit", text[:300]]))
    return web.json_response({"ok": bool(text), "text": text})


async def orb_autostart():
    """Ouvre le bouton du bureau au démarrage du service (sauf si « phone-remote orb off »)."""
    await asyncio.sleep(6)
    try:
        conf = json.loads((ROOT / "config.json").read_text())
    except (OSError, ValueError):
        conf = {}
    if conf.get("orb", False) is False:
        return
    clients = await engine.quick(["hyprctl", "clients", "-j"], timeout=3) or ""
    if '"Control Orb"' in clients:
        return
    try:
        await asyncio.create_subprocess_exec(str(Path.home() / ".local/bin/phone-remote"), "orb",
                                             stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
                                             start_new_session=True)
    except OSError as exc:
        log("orb", exc)


async def link_qr(request):
    """QR du lien d'accès (adresse au choix parmi celles du PC) : on le scanne avec l'appareil photo
    d'un iPhone pour ouvrir Control dans Safari, puis l'ajouter à l'écran d'accueil."""
    out = await quick(["ip", "-4", "-o", "addr", "show", "scope", "global"]) or ""
    mine = [l.split()[3].split("/")[0] for l in out.splitlines() if len(l.split()) > 3]
    addr = request.query.get("a", "")
    if addr not in mine:
        return web.Response(status=400, text="adresse inconnue")
    link = f"http://{addr}:{PORT}/?k={TOKEN}"
    svg = await quick(["qrencode", "-t", "SVG", "-m", "2", "-l", "M", "-o", "-", link], timeout=4)
    if not svg:
        return web.Response(status=500, text="qrencode indisponible")
    return web.Response(text=svg, content_type="image/svg+xml", headers={"Cache-Control": "no-store"})


async def healthz(request):
    # aucun secret ici : l'app s'en sert pour retrouver le PC quand son adresse change
    return web.json_response({"ok": True, "app": "phone-remote", "clients": len(_clients)})


def route_src(peer):
    """Adresse locale que le noyau utiliserait pour joindre ce pair (la seule utile pour lui)."""
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect((peer, 9))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except OSError:
        return None


def lan_ips():
    out = []
    try:
        for line in os.popen("ip -4 -o addr show scope global").read().splitlines():
            parts = line.split()
            if len(parts) > 3:
                out.append(parts[3].split("/")[0])
    except OSError:
        pass
    return out


def load_token():
    if CONF.exists():
        try:
            return json.loads(CONF.read_text())["token"]
        except (ValueError, KeyError):
            pass
    tok = secrets.token_urlsafe(24)
    CONF.parent.mkdir(parents=True, exist_ok=True)
    CONF.write_text(json.dumps({"token": tok}, indent=2))
    CONF.chmod(0o600)
    return tok


def ensure_session_env():
    """Récupère la session Wayland/Hyprland même si le service systemd ne l'a pas (démarré avant Hyprland au
    boot, ou Hyprland relancé depuis) : sans elle, plus de capture d'écran ni d'actions. True si tout y est."""
    rt = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
    os.environ.setdefault("XDG_RUNTIME_DIR", rt)
    base = Path(rt)

    def newest(paths):
        try:
            return sorted(paths, key=lambda q: q.stat().st_mtime, reverse=True)
        except OSError:
            return []
    wd = os.environ.get("WAYLAND_DISPLAY")
    if not wd or not (base / wd).exists():
        socks = newest([q for q in base.glob("wayland-*") if not q.name.endswith(".lock")])
        if socks:
            if socks[0].name != wd:
                log("session Wayland trouvée :", socks[0].name)
            os.environ["WAYLAND_DISPLAY"] = socks[0].name
    sig = os.environ.get("HYPRLAND_INSTANCE_SIGNATURE")
    if not sig or not (base / "hypr" / sig / ".socket.sock").exists():
        dirs = newest([q for q in (base / "hypr").glob("*") if (q / ".socket.sock").exists()])
        if dirs:
            if dirs[0].name != sig:
                log("session Hyprland trouvée")
            os.environ["HYPRLAND_INSTANCE_SIGNATURE"] = dirs[0].name
    return bool(os.environ.get("WAYLAND_DISPLAY") and os.environ.get("HYPRLAND_INSTANCE_SIGNATURE"))


async def session_env_loop():
    """Revérifie la session toutes les 3 s (quelques appels stat : rien à côté du reste)."""
    while True:
        try:
            ensure_session_env()
        except Exception:                             # noqa: BLE001
            pass
        await asyncio.sleep(3)


class DiscoveryProtocol(asyncio.DatagramProtocol):
    """Répond aux broadcasts de l'app avec les URLs du serveur."""

    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, data, addr):
        if b"CONTROL_DISCOVER" not in data:
            return
        ips = lan_ips()
        best = route_src(addr[0])
        if best in ips:                      # l'adresse joignable par le téléphone d'abord
            ips = [best] + [i for i in ips if i != best]
        log("discover udp", addr[0], "->", best)
        urls = [f"http://{ip}:{PORT}/?k={TOKEN}" for ip in ips]
        try:
            self.transport.sendto(json.dumps({"urls": urls}).encode(), addr)
        except OSError:
            pass


# ---- câble USB : `adb reverse` dès qu'un téléphone autorisé est branché ----
ADB = shutil.which("adb") or next((p for p in ("/usr/bin/adb", str(Path.home() / "android-sdk/platform-tools/adb"))
                                   if Path(p).exists()), None)


async def usb_loop():
    """Le téléphone joint alors le PC par 127.0.0.1:PORT, par le câble (≈ 1 ms)."""
    if not ADB:
        log("usb : adb absent, mode câble indisponible")
        return
    seen = {}
    sig_prev, last = None, 0.0
    while True:
        # adb n'est relancé que si les appareils USB changent, si un téléphone attend l'autorisation,
        # ou toutes les 30 s (lien perdu sans débrancher)
        try:
            sig = tuple(sorted(os.listdir("/sys/bus/usb/devices")))
        except OSError:
            sig = None
        waiting = any(v == "unauthorized" for v in seen.values())
        if sig == sig_prev and not waiting and time.monotonic() - last < 30:
            await asyncio.sleep(3)
            continue
        sig_prev, last = sig, time.monotonic()
        out = await quick([ADB, "devices"], timeout=5) or ""
        for line in out.splitlines()[1:]:
            parts = line.split()
            if len(parts) < 2 or parts[0].startswith("emulator-") or ":" in parts[0]:   # Fire TV en réseau : pas un câble
                continue
            serial, state = parts[0], parts[1]
            if state == "unauthorized" and seen.get(serial) != state:
                log("usb : autorise le débogage USB sur le téléphone", serial)
            if state == "device":
                lst = await quick([ADB, "-s", serial, "reverse", "--list"], timeout=5) or ""
                if f"tcp:{PORT}" not in lst:
                    ok = await quick([ADB, "-s", serial, "reverse", f"tcp:{PORT}", f"tcp:{PORT}"], timeout=5)
                    log("usb : câble relié", serial, "ok" if ok is not None else "échec")
            seen[serial] = state
        await asyncio.sleep(3)


async def bt_start():
    """Pont Bluetooth RFCOMM dans le service (même protocole, clé vérifiée)."""
    try:
        import bt_bridge
        ch = bt_bridge.free_channel()
        mac = bt_bridge.adapter_mac()
        if ch is None or not mac:
            log("bt : pas d'adaptateur ou aucun canal libre")
            return
        engine.BT_INFO = {"mac": mac.upper(), "ch": ch}
        (ROOT / "bt.json").write_text(json.dumps(engine.BT_INFO))
        await bt_bridge.serve(ch)
    except Exception as exc:                          # noqa: BLE001
        log("bt indisponible :", type(exc).__name__, str(exc)[:120])


async def main():
    global TOKEN
    ensure_session_env()
    asyncio.ensure_future(session_env_loop())
    TOKEN = load_token()
    app = web.Application(middlewares=[guard])
    app.router.add_get("/healthz", healthz)
    app.router.add_get("/shot.jpg", shot)
    app.router.add_get("/stream.mjpg", stream)
    app.router.add_get("/pair/info", pair_info)
    app.router.add_post("/pair/start", pair_start)
    app.router.add_post("/pair/check", pair_check)
    app.router.add_get("/cam.jpg", cam)
    app.router.add_post("/up", upload)
    app.router.add_get("/dl", download)
    app.router.add_get("/update.apk", update_apk)
    app.router.add_get("/orb", orb_page)
    app.router.add_post("/orb/rec", orb_rec)
    app.router.add_get("/ws", ws_handler)
    app.router.add_get("/link-qr.svg", link_qr)
    app.router.add_get("/apple-touch-icon-precomposed.png", lambda r: web.FileResponse(STATIC / "apple-touch-icon.png"))
    app.router.add_get("/favicon.ico", lambda r: web.FileResponse(STATIC / "icon-192.png"))
    app.router.add_get("/", static_gz)
    app.router.add_get(r"/{path:[A-Za-z0-9_./-]+\.(?:html|js|css|svg|webmanifest|json|ttf)}", static_gz)
    app.router.add_static("/", STATIC, show_index=False, follow_symlinks=False)
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    site = web.TCPSite(runner, "0.0.0.0", PORT)
    await site.start()
    loop = asyncio.get_running_loop()
    global _disc_transport
    _disc_transport, _ = await loop.create_datagram_endpoint(
        DiscoveryProtocol, local_addr=("0.0.0.0", DISCO_PORT))
    asyncio.ensure_future(usb_loop())
    asyncio.ensure_future(bt_start())
    asyncio.ensure_future(share_watch())
    asyncio.ensure_future(engine.clip_watch())
    asyncio.ensure_future(orb_autostart())
    log(f"listening on 0.0.0.0:{PORT}")
    log(f"discovery udp {DISCO_PORT}")
    for ip in lan_ips():
        log(f"url http://{ip}:{PORT}/?k={TOKEN}")
    while True:
        await asyncio.sleep(3600)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
