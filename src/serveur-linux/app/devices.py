"""Télés et enceintes du réseau, pilotées depuis le PC pour le téléphone.

Trouvées en écoutant leurs annonces SSDP (aucun balayage de ports) :
- Samsung (Tizen, 2016+) : WebSocket sécurisé, la télé demande une fois d'autoriser Control (jeton gardé) ;
- LG (webOS) : la télé demande une fois d'autoriser Control (clé gardée) ;
- Roku : protocole ECP (HTTP, port 8060), aucun appairage ;
- Fire TV : ADB en réseau (débogage ADB à activer sur la Fire TV, accord une fois) ;
- Android TV / Google TV : protocole de l'appli Google TV (trouvée par mDNS), code à 6 caractères affiché
  une fois sur la télé ; le certificat de Control est gardé dans ~/.local/share/phone-remote/androidtv ;
- enceintes et télés DLNA/UPnP, Sonos : volume, muet, lecture, pause, pistes (SOAP).
Les jetons et appareils connus sont gardés dans ~/.local/share/phone-remote/devices.json (lisible par toi seul)."""
import asyncio
import json
import os
import re
import shutil
import socket
import time
import xml.etree.ElementTree as ET
from html import escape
from pathlib import Path
from urllib.parse import urljoin, urlparse

import aiohttp

STORE = Path.home() / ".local/share/phone-remote/devices.json"
KEYS = ("power", "home", "back", "menu", "source", "info", "up", "down", "left", "right", "ok",
        "volup", "voldown", "mute", "chup", "chdown", "play", "pause", "playpause", "stop", "rew", "ff", "next", "prev")
ROKU = {"power": "Power", "home": "Home", "back": "Back", "menu": "Info", "info": "Info", "source": "InputTV",
        "up": "Up", "down": "Down", "left": "Left", "right": "Right", "ok": "Select", "volup": "VolumeUp",
        "voldown": "VolumeDown", "mute": "VolumeMute", "chup": "ChannelUp", "chdown": "ChannelDown",
        "play": "Play", "pause": "Play", "playpause": "Play", "rew": "Rev", "ff": "Fwd", "next": "Fwd", "prev": "Rev"}
FIRE = {"power": 223, "home": 3, "back": 4, "menu": 82, "info": 165, "up": 19, "down": 20, "left": 21, "right": 22,
        "ok": 23, "volup": 24, "voldown": 25, "mute": 164, "play": 126, "pause": 127, "playpause": 85, "stop": 86,
        "rew": 89, "ff": 90, "next": 87, "prev": 88, "chup": 166, "chdown": 167}
SAMSUNG = {"power": "KEY_POWER", "home": "KEY_HOME", "back": "KEY_RETURN", "menu": "KEY_MENU", "source": "KEY_SOURCE",
           "info": "KEY_INFO", "up": "KEY_UP", "down": "KEY_DOWN", "left": "KEY_LEFT", "right": "KEY_RIGHT",
           "ok": "KEY_ENTER", "volup": "KEY_VOLUP", "voldown": "KEY_VOLDOWN", "mute": "KEY_MUTE", "chup": "KEY_CHUP",
           "chdown": "KEY_CHDOWN", "play": "KEY_PLAY", "pause": "KEY_PAUSE", "playpause": "KEY_PLAY", "stop": "KEY_STOP",
           "rew": "KEY_REWIND", "ff": "KEY_FF", "next": "KEY_FF", "prev": "KEY_REWIND"}
LG = {"home": "HOME", "back": "BACK", "menu": "MENU", "info": "INFO", "up": "UP", "down": "DOWN", "left": "LEFT",
      "right": "RIGHT", "ok": "ENTER", "volup": "VOLUMEUP", "voldown": "VOLUMEDOWN", "mute": "MUTE",
      "chup": "CHANNELUP", "chdown": "CHANNELDOWN", "play": "PLAY", "pause": "PAUSE", "playpause": "PLAY",
      "stop": "STOP", "rew": "REWIND", "ff": "FASTFORWARD", "next": "FASTFORWARD", "prev": "REWIND", "source": "INPUT"}
ANDROIDTV = {"power": "POWER", "home": "HOME", "back": "BACK", "menu": "MENU", "source": "TV_INPUT", "info": "INFO",
             "up": "DPAD_UP", "down": "DPAD_DOWN", "left": "DPAD_LEFT", "right": "DPAD_RIGHT", "ok": "DPAD_CENTER",
             "volup": "VOLUME_UP", "voldown": "VOLUME_DOWN", "mute": "VOLUME_MUTE", "chup": "CHANNEL_UP",
             "chdown": "CHANNEL_DOWN", "play": "MEDIA_PLAY", "pause": "MEDIA_PAUSE", "playpause": "MEDIA_PLAY_PAUSE",
             "stop": "MEDIA_STOP", "rew": "MEDIA_REWIND", "ff": "MEDIA_FAST_FORWARD", "next": "MEDIA_NEXT",
             "prev": "MEDIA_PREVIOUS"}
TV_KINDS = ("samsung", "lg", "roku", "firetv", "androidtv")
RANK = {"samsung": 0, "lg": 0, "roku": 0, "firetv": 0, "androidtv": 0, "sonos": 1, "upnp": 2}
ATV_DIR = Path.home() / ".local/share/phone-remote/androidtv"
_atv_pairing = {}                            # id → client Android TV en attente du code affiché sur la télé

DEVS = {}                                    # id → appareil trouvé
_conns = {}                                  # id → connexion ouverte (Samsung, LG), refermée après 2 min sans usage
_scan_lock = asyncio.Lock()
log = print


def _load():
    try:
        return json.loads(STORE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"tokens": {}, "known": {}}


_store = _load()


def _save():
    STORE.parent.mkdir(parents=True, exist_ok=True)
    tmp = STORE.with_suffix(".tmp")
    tmp.write_text(json.dumps(_store, ensure_ascii=False, indent=1), encoding="utf-8")
    os.chmod(tmp, 0o600)
    os.replace(tmp, STORE)


# ---------------------------------------------------------------- découverte
class _Collect(asyncio.DatagramProtocol):
    def __init__(self):
        self.found = {}

    def datagram_received(self, data, addr):
        txt = data[:4096].decode(errors="replace")
        h = {}
        for line in txt.split("\r\n")[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                h[k.strip().upper()] = v.strip()
        loc = h.get("LOCATION", "")
        if loc.startswith("http://"):
            self.found.setdefault(loc, {"ip": addr[0], "st": set(), "server": h.get("SERVER", "")})["st"].add(h.get("ST", ""))


async def ssdp(wait=2.6):
    loop = asyncio.get_running_loop()
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)
    sock.bind(("0.0.0.0", 0))
    tr, pr = await loop.create_datagram_endpoint(_Collect, sock=sock)
    try:
        for st in ("ssdp:all", "roku:ecp", "urn:schemas-upnp-org:device:MediaRenderer:1",
                   "urn:samsung.com:device:RemoteControlReceiver:1", "urn:lge-com:service:webos-second-screen:1",
                   "urn:dial-multiscreen-org:service:dial:1"):
            msg = ("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\n"
                   f"MX: 2\r\nST: {st}\r\n\r\n").encode()
            tr.sendto(msg, ("239.255.255.250", 1900))
        await asyncio.sleep(wait)
        return pr.found
    finally:
        tr.close()


def _strip_ns(root):
    for el in root.iter():
        if isinstance(el.tag, str) and "}" in el.tag:
            el.tag = el.tag.split("}", 1)[1]
    return root


async def _get(session, url, limit=262144, timeout=3):
    async with session.get(url, timeout=aiohttp.ClientTimeout(total=timeout)) as r:
        if r.status != 200:
            return None
        data = await r.content.read(limit)
        return data.decode(errors="replace")


async def _describe(session, loc):
    """Description UPnP : nom, fabricant, modèle, services (avec ceux des appareils imbriqués)."""
    try:
        txt = await _get(session, loc)
    except (aiohttp.ClientError, asyncio.TimeoutError, OSError):
        return None
    if not txt or "<!ENTITY" in txt:                      # pas d'entités XML venues du réseau
        return None
    try:
        root = _strip_ns(ET.fromstring(txt))
    except ET.ParseError:
        return None
    dev = root.find("device")
    if dev is None:
        return None
    base = (root.findtext("URLBase") or loc).strip()
    services = []
    for sv in root.iter("service"):
        st, cu = sv.findtext("serviceType") or "", sv.findtext("controlURL") or ""
        if st and cu:
            services.append((st, urljoin(base, cu)))
    return {"name": (dev.findtext("friendlyName") or "").strip()[:60], "maker": (dev.findtext("manufacturer") or "").strip(),
            "model": (dev.findtext("modelName") or "").strip()[:60], "type": dev.findtext("deviceType") or "",
            "services": services}


def _classify(info, d):
    mk, typ = info["maker"].lower(), info["type"].lower()
    sts = " ".join(d["st"]).lower()
    name = info["name"].lower()
    if "roku" in mk or "roku:ecp" in sts:
        return "roku"
    if "amazon" in mk and ("fire" in name or "aft" in info["model"].lower() or "dial" in sts or "dial" in typ):
        return "firetv"
    if "samsung" in mk and ("tv" in name or "tv" in info["model"].lower() or "remotecontrolreceiver" in sts or "dial" in sts):
        return "samsung"
    if ("lg electronics" in mk or "lge" in mk) and ("webos" in sts or "webos" in info["model"].lower() or "tv" in name):
        return "lg"
    if "sonos" in mk:
        return "sonos"
    if any("RenderingControl" in st for st, _ in info["services"]):
        return "upnp"
    return None


def _avahi_unescape(v):
    return re.sub(r"\\(\d{3})", lambda m: chr(int(m.group(1))), v).replace("\\.", ".")


async def mdns_androidtv(wait=3.5):
    """Android TV / Google TV : elles s'annoncent en mDNS (_androidtvremote2._tcp) ; avahi-browse les liste."""
    if not shutil.which("avahi-browse"):
        return []
    try:
        p = await asyncio.create_subprocess_exec("avahi-browse", "-rtp", "_androidtvremote2._tcp",
                                                 stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        out, _ = await asyncio.wait_for(p.communicate(), wait + 2)
    except (OSError, asyncio.TimeoutError):
        try:
            p.kill()
        except Exception:                                # noqa: BLE001
            pass
        return []
    seen = {}
    for line in out.decode(errors="replace").splitlines():
        f = line.split(";")
        if len(f) < 9 or f[0] != "=" or f[2] != "IPv4":
            continue
        ip = f[7]
        if re.fullmatch(r"\d{1,3}(\.\d{1,3}){3}", ip) and ip not in seen:
            seen[ip] = {"ip": ip, "name": _avahi_unescape(f[3]) or "Android TV", "port": int(f[8] or 6466)}
    return list(seen.values())


async def scan():
    """Annonces SSDP et mDNS → appareils pilotables ; une seule entrée par adresse (la plus capable)."""
    async with _scan_lock:
        found, atvs = await asyncio.gather(ssdp(), mdns_androidtv())
        best = {}
        async with aiohttp.ClientSession() as s:
            infos = await asyncio.gather(*[_describe(s, loc) for loc in found])
        for (loc, d), info in zip(found.items(), infos):
            if not info:
                continue
            kind = _classify(info, d)
            if not kind:
                continue
            ip = d["ip"]
            cur = best.get(ip)
            entry = {"id": f"{kind}:{ip}", "kind": kind, "ip": ip, "name": info["name"] or kind, "model": info["model"],
                     "maker": info["maker"], "loc": loc,
                     "rc": next((u for st, u in info["services"] if "RenderingControl" in st), None),
                     "av": next((u for st, u in info["services"] if "AVTransport" in st), None)}
            if cur is None or RANK[kind] < RANK[cur["kind"]]:
                if cur and not entry["rc"]:                 # une télé garde le volume UPnP qu'elle annonce aussi
                    entry["rc"], entry["av"] = cur.get("rc"), cur.get("av")
                best[ip] = entry
            elif not cur.get("rc") and entry["rc"]:
                cur["rc"], cur["av"] = entry["rc"], entry["av"]
        for a in atvs:                                     # Android TV : la télécommande Google TV prime sur l'UPnP
            ip, cur = a["ip"], best.get(a["ip"])
            entry = {"id": f"androidtv:{ip}", "kind": "androidtv", "ip": ip, "name": a["name"], "model": "Android TV",
                     "maker": "", "loc": "", "rc": cur.get("rc") if cur else None, "av": cur.get("av") if cur else None}
            if cur is None or RANK["androidtv"] <= RANK[cur["kind"]]:
                best[ip] = entry
        DEVS.clear()
        for e in best.values():
            DEVS[e["id"]] = e
            _store["known"][e["id"]] = {k: e[k] for k in ("kind", "ip", "name", "model", "maker", "loc", "rc", "av")}
            _store["known"][e["id"]]["seen"] = int(time.time())
        for kid, k in _store.get("known", {}).items():        # appareils déjà vus, pas encore réveillés
            if kid not in DEVS:
                DEVS[kid] = dict(k, id=kid, off=True)
        _save()
        return listing()


def listing():
    out = []
    for d in sorted(DEVS.values(), key=lambda x: (x.get("off", False), RANK[x["kind"]], x["name"].lower())):
        out.append({"id": d["id"], "kind": d["kind"], "name": d["name"], "model": d.get("model", ""), "ip": d["ip"],
                    "off": bool(d.get("off")), "tv": d["kind"] in TV_KINDS, "vol": bool(d.get("rc")),
                    "paired": d["id"] in _store.get("tokens", {}) or d["kind"] in ("roku", "upnp", "sonos")})
    return {"t": "devs", "list": out}


def forget(did):
    DEVS.pop(did, None)
    _store.get("known", {}).pop(did, None)
    _store.get("tokens", {}).pop(did, None)
    c = _conns.pop(did, None)
    if c:
        asyncio.ensure_future(_close(c))
    p = _atv_pairing.pop(did, None)
    if p:
        try:
            p.disconnect()
        except Exception:                                # noqa: BLE001
            pass
    _save()


# ---------------------------------------------------------------- commandes
async def _close(c):
    try:
        if c["kind"] == "samsung":
            await c["obj"].close()
        elif c["kind"] == "lg":
            await c["obj"].disconnect()
        elif c["kind"] == "androidtv":
            c["obj"].disconnect()
    except Exception:                                    # noqa: BLE001
        pass


def _touch(did):
    c = _conns.get(did)
    if not c:
        return
    c["used"] = time.monotonic()
    if c.get("timer"):
        c["timer"].cancel()

    def idle():
        cc = _conns.get(did)
        if cc and time.monotonic() - cc["used"] >= 119:
            _conns.pop(did, None)
            asyncio.ensure_future(_close(cc))
    c["timer"] = asyncio.get_event_loop().call_later(120, idle)


async def _samsung(dev, notify):
    c = _conns.get(dev["id"])
    if c:
        return c["obj"]
    from samsungtvws.async_remote import SamsungTVWSAsyncRemote
    tok = _store["tokens"].get(dev["id"])
    if not tok:
        await notify("Accepte « Control » sur la télé Samsung (une seule fois).")
    tv = SamsungTVWSAsyncRemote(host=dev["ip"], port=8002, token=tok, timeout=30 if not tok else 8, name="Control")
    await tv.start_listening()
    if getattr(tv, "token", None) and tv.token != tok:
        _store["tokens"][dev["id"]] = tv.token
        _save()
    _conns[dev["id"]] = {"kind": "samsung", "obj": tv}
    return tv


async def _lg(dev, notify):
    c = _conns.get(dev["id"])
    if c and c["obj"].is_connected():
        return c["obj"]
    from aiowebostv import WebOsClient
    key = _store["tokens"].get(dev["id"])
    if not key:
        await notify("Accepte « Control » sur la télé LG (une seule fois).")
    cl = WebOsClient(dev["ip"], client_key=key, connect_timeout=30 if not key else 6)
    await cl.connect()
    if cl.client_key and cl.client_key != key:
        _store["tokens"][dev["id"]] = cl.client_key
        _save()
    _conns[dev["id"]] = {"kind": "lg", "obj": cl}
    return cl


async def _atv_new(dev):
    from androidtvremote2 import AndroidTVRemote
    ATV_DIR.mkdir(parents=True, exist_ok=True)
    os.chmod(ATV_DIR, 0o700)
    c = AndroidTVRemote("Control", str(ATV_DIR / "cert.pem"), str(ATV_DIR / "key.pem"), dev["ip"], enable_ime=True)
    await c.async_generate_cert_if_missing()
    for f in ("key.pem", "cert.pem"):
        try:
            os.chmod(ATV_DIR / f, 0o600)
        except OSError:
            pass
    return c


async def atv_start_pairing(did, notify):
    """La télé affiche un code à 6 caractères ; l'appli le demande à l'utilisateur."""
    dev = DEVS.get(did)
    if not dev:
        return False
    old = _atv_pairing.pop(did, None)
    if old:
        try:
            old.disconnect()
        except Exception:                                # noqa: BLE001
            pass
    c = await _atv_new(dev)
    await asyncio.wait_for(c.async_start_pairing(), 10)
    _atv_pairing[did] = c
    await notify("Un code à 6 caractères s’affiche sur la télé : tape-le dans Control.", pair=True)
    return True


async def atv_pair(did, code, notify):
    from androidtvremote2 import InvalidAuth
    dev = DEVS.get(did)
    code = re.sub(r"[^0-9A-Fa-f]", "", code or "").upper()
    if not dev:
        return False
    c = _atv_pairing.get(did)
    if not c:
        return await atv_start_pairing(did, notify)
    if len(code) != 6:
        await notify("Le code a 6 caractères (chiffres et lettres A à F).", True, pair=True)
        return True
    try:
        await asyncio.wait_for(c.async_finish_pairing(code), 10)
    except InvalidAuth:
        _atv_pairing.pop(did, None)
        await notify("Code refusé par la télé : un nouveau code s’affiche, réessaie.", True)
        return await atv_start_pairing(did, notify)
    _atv_pairing.pop(did, None)
    try:
        c.disconnect()
    except Exception:                                    # noqa: BLE001
        pass
    _store["tokens"][did] = "paired"
    _save()
    obj = await _atv(dev, notify)
    if obj:
        await notify("Télé reliée : tu peux la piloter.")
    return True


async def _atv(dev, notify):
    from androidtvremote2 import InvalidAuth
    c = _conns.get(dev["id"])
    if c:
        return c["obj"]
    obj = await _atv_new(dev)
    try:
        await asyncio.wait_for(obj.async_connect(), 8)
    except InvalidAuth:
        _store["tokens"].pop(dev["id"], None)
        _save()
        await atv_start_pairing(dev["id"], notify)       # pas encore reliée (ou oubliée par la télé) : code à l'écran
        return None
    _conns[dev["id"]] = {"kind": "androidtv", "obj": obj}
    if _store["tokens"].get(dev["id"]) != "paired":
        _store["tokens"][dev["id"]] = "paired"
        _save()
    return obj


async def _atv_send(dev, notify, fn):
    """Envoie une commande ; si la connexion est tombée, on la refait une fois."""
    from androidtvremote2 import ConnectionClosed
    for attempt in (0, 1):
        obj = await _atv(dev, notify)
        if obj is None:
            return True                                    # l'appli demande le code : pas une erreur
        try:
            fn(obj)
            _touch(dev["id"])
            return True
        except ConnectionClosed:
            c = _conns.pop(dev["id"], None)
            if c:
                await _close(c)
    return False


async def _adb(*args, timeout=8):
    adb = shutil.which("adb")
    if not adb:
        return 127, "adb absent : installe android-tools"
    p = await asyncio.create_subprocess_exec(adb, *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
    try:
        out, _ = await asyncio.wait_for(p.communicate(), timeout)
    except asyncio.TimeoutError:
        p.kill()
        return 124, "délai dépassé"
    return p.returncode, out.decode(errors="replace")


async def _fire(dev, code, notify):
    serial = await _fire_ready(dev, notify)
    if not serial:
        return False
    code_, _ = await _adb("-s", serial, "shell", "input", "keyevent", str(code))
    return code_ == 0


async def _fire_ready(dev, notify):
    """Relie la Fire TV par ADB en réseau ; renvoie son nom ADB, ou None (avec la consigne à suivre)."""
    serial = f"{dev['ip']}:5555"
    _, devs = await _adb("devices")
    state = next((l.split()[1] for l in devs.splitlines() if l.startswith(serial)), None)
    if state != "device":
        _, out = await _adb("connect", serial, timeout=10)
        _, devs = await _adb("devices")
        state = next((l.split()[1] for l in devs.splitlines() if l.startswith(serial)), None)
        if state == "unauthorized":
            await notify("Accepte le débogage ADB sur la Fire TV (« Toujours autoriser »), puis réessaie.")
            return None
        if state != "device":
            await notify("Active le débogage ADB sur la Fire TV : Paramètres › Ma Fire TV › Options pour les développeurs.")
            return None
    return serial


async def soap(url, stype, action, args):
    body = ('<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
            's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>'
            f'<u:{action} xmlns:u="{stype}">' + "".join(f"<{k}>{escape(str(v))}</{k}>" for k, v in args.items())
            + f"</u:{action}></s:Body></s:Envelope>")
    headers = {"Content-Type": 'text/xml; charset="utf-8"', "SOAPACTION": f'"{stype}#{action}"'}
    async with aiohttp.ClientSession() as s:
        async with s.post(url, data=body.encode(), headers=headers, timeout=aiohttp.ClientTimeout(total=4)) as r:
            txt = (await r.content.read(131072)).decode(errors="replace")
            if r.status != 200:
                raise RuntimeError(f"{action} refusé ({r.status})")
    if "<!ENTITY" in txt:
        raise RuntimeError("réponse refusée")
    root = _strip_ns(ET.fromstring(txt))
    resp = root.find(f".//{action}Response")
    return {c.tag: (c.text or "") for c in (resp if resp is not None else [])}


RC = "urn:schemas-upnp-org:service:RenderingControl:1"
AVT = "urn:schemas-upnp-org:service:AVTransport:1"


async def upnp_state(dev):
    st = {"t": "dev-state", "id": dev["id"]}
    if dev.get("rc"):
        try:
            st["vol"] = int((await soap(dev["rc"], RC, "GetVolume", {"InstanceID": 0, "Channel": "Master"})).get("CurrentVolume") or 0)
            st["mute"] = (await soap(dev["rc"], RC, "GetMute", {"InstanceID": 0, "Channel": "Master"})).get("CurrentMute") in ("1", "true")
        except Exception:                                # noqa: BLE001
            pass
    if dev.get("av"):
        try:
            ti = await soap(dev["av"], AVT, "GetTransportInfo", {"InstanceID": 0})
            st["playing"] = ti.get("CurrentTransportState") == "PLAYING"
            pi = await soap(dev["av"], AVT, "GetPositionInfo", {"InstanceID": 0})
            meta = pi.get("TrackMetaData") or ""
            m = re.search(r"<dc:title>(.*?)</dc:title>", meta, re.S)
            if m:
                st["title"] = re.sub(r"<[^>]+>", "", m.group(1)).strip()[:120]
        except Exception:                                # noqa: BLE001
            pass
    return st


async def set_volume(did, v):
    dev = DEVS.get(did)
    if not dev or not dev.get("rc"):
        return False
    await soap(dev["rc"], RC, "SetVolume", {"InstanceID": 0, "Channel": "Master", "DesiredVolume": max(0, min(100, int(v)))})
    return True


async def press(did, key, notify):
    """Une touche de télécommande vers l'appareil. True si elle est partie."""
    dev = DEVS.get(did)
    if not dev or key not in KEYS:
        return False
    kind = dev["kind"]
    if kind == "roku":
        async with aiohttp.ClientSession() as s:
            async with s.post(f"http://{dev['ip']}:8060/keypress/{ROKU.get(key, 'Home')}", timeout=aiohttp.ClientTimeout(total=3)) as r:
                return r.status == 200
    if kind == "firetv":
        return await _fire(dev, FIRE.get(key, 3), notify)
    if kind == "samsung":
        from samsungtvws.remote import SendRemoteKey
        tv = await _samsung(dev, notify)
        await tv.send_command(SendRemoteKey.click(SAMSUNG.get(key, "KEY_HOME")))
        _touch(did)
        return True
    if kind == "androidtv":
        return await _atv_send(dev, notify, lambda o: o.send_key_command(ANDROIDTV.get(key, "HOME")))
    if kind == "lg":
        cl = await _lg(dev, notify)
        if key == "power":
            await cl.power_off()
        else:
            await cl.button(LG.get(key, "HOME"))
        _touch(did)
        return True
    # enceintes UPnP / Sonos : volume, muet, lecture
    if key in ("volup", "voldown") and dev.get("rc"):
        cur = int((await soap(dev["rc"], RC, "GetVolume", {"InstanceID": 0, "Channel": "Master"})).get("CurrentVolume") or 0)
        return await set_volume(did, cur + (4 if key == "volup" else -4))
    if key == "mute" and dev.get("rc"):
        m = (await soap(dev["rc"], RC, "GetMute", {"InstanceID": 0, "Channel": "Master"})).get("CurrentMute") in ("1", "true")
        await soap(dev["rc"], RC, "SetMute", {"InstanceID": 0, "Channel": "Master", "DesiredMute": 0 if m else 1})
        return True
    if dev.get("av"):
        if key in ("playpause", "play", "pause"):
            if key == "playpause":
                ti = await soap(dev["av"], AVT, "GetTransportInfo", {"InstanceID": 0})
                key = "pause" if ti.get("CurrentTransportState") == "PLAYING" else "play"
            if key == "play":
                await soap(dev["av"], AVT, "Play", {"InstanceID": 0, "Speed": 1})
            else:
                await soap(dev["av"], AVT, "Pause", {"InstanceID": 0})
            return True
        act = {"next": "Next", "prev": "Previous", "stop": "Stop", "ff": "Next", "rew": "Previous"}.get(key)
        if act:
            await soap(dev["av"], AVT, act, {"InstanceID": 0})
            return True
    return False


_SH_SPECIAL = set("()<>|;&*\\~\"'`$!?#[]{}")


async def send_text(did, txt, notify):
    """Texte vers le champ ouvert sur la télé (recherche, identifiant…). True s'il est parti."""
    dev = DEVS.get(did)
    txt = (txt or "").replace("\n", " ")[:200]
    if not dev or not txt:
        return False
    kind = dev["kind"]
    if kind == "roku":
        from urllib.parse import quote
        async with aiohttp.ClientSession() as s:
            for ch in txt:
                async with s.post(f"http://{dev['ip']}:8060/keypress/Lit_{quote(ch, safe='')}",
                                  timeout=aiohttp.ClientTimeout(total=3)) as r:
                    if r.status != 200:
                        return False
        return True
    if kind == "firetv":
        if not txt.isascii():
            await notify("La Fire TV n’accepte que les lettres sans accents par ce moyen.", True)
            txt = txt.encode("ascii", "ignore").decode()
            if not txt:
                return True
        serial = await _fire_ready(dev, notify)
        if not serial:
            return True                     # la consigne est déjà affichée
        arg = "".join("%s" if c == " " else ("\\" + c if c in _SH_SPECIAL else c) for c in txt)
        code_, _ = await _adb("-s", serial, "shell", "input", "text", arg)
        return code_ == 0
    if kind == "samsung":
        from samsungtvws.remote import ChannelEmitCommand, SendInputString
        tv = await _samsung(dev, notify)
        await tv.send_command(ChannelEmitCommand.text_received())
        await tv.send_command(SendInputString.send(txt))
        _touch(did)
        return True
    if kind == "androidtv":
        return await _atv_send(dev, notify, lambda o: o.send_text(txt))
    if kind == "lg":
        from aiowebostv import endpoints as ep
        cl = await _lg(dev, notify)
        await cl.request(ep.INSERT_TEXT, {"text": txt, "replace": 0})
        _touch(did)
        return True
    return False


async def add_manual(ip, kind):
    """Ajout à la main (quand l'appareil ne répond pas aux annonces) : adresse + type."""
    if kind not in RANK or not re.fullmatch(r"\d{1,3}(\.\d{1,3}){3}", ip or ""):
        return None
    did = f"{kind}:{ip}"
    DEVS[did] = {"id": did, "kind": kind, "ip": ip, "name": {"samsung": "Télé Samsung", "lg": "Télé LG", "roku": "Roku",
                 "firetv": "Fire TV", "androidtv": "Android TV", "sonos": "Sonos", "upnp": "Enceinte"}[kind],
                 "model": "", "maker": "", "loc": "",
                 "rc": None, "av": None}
    _store["known"][did] = {k: DEVS[did][k] for k in ("kind", "ip", "name", "model", "maker", "loc", "rc", "av")}
    _save()
    return did
