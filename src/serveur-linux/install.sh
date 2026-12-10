#!/usr/bin/env bash
# Control — installation du serveur sur Linux (Omarchy, Arch et dérivées, sous Hyprland).
# Lance-le dans ce dossier :  ./install.sh
# Il installe les paquets manquants (sudo pacman), donne l'accès au clavier virtuel, copie le serveur
# dans ~/.local/share/phone-remote, crée le service utilisateur et affiche le QR à scanner.
set -euo pipefail
cd "$(dirname "$0")"
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/phone-remote"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ask() { local r; read -r -p "$1 [O/n] " r; [[ -z "$r" || "$r" =~ ^[oOyY] ]]; }

say "Control — installation du serveur"

# 1. paquets
need=(python ydotool wtype wl-clipboard qrencode libxkbcommon grim wf-recorder)
extra=(networkmanager bluez-utils wireplumber ffmpeg android-tools)
if command -v pacman >/dev/null; then
  missing=()
  for p in "${need[@]}"; do pacman -Qq "$p" >/dev/null 2>&1 || missing+=("$p"); done
  if ((${#missing[@]})); then
    say "Paquets nécessaires : ${missing[*]}"
    sudo pacman -S --needed "${missing[@]}"
  fi
  opt=()
  for p in "${extra[@]}"; do pacman -Qq "$p" >/dev/null 2>&1 || opt+=("$p"); done
  if ((${#opt[@]})) && ask "Paquets utiles en plus (Wi-Fi, Bluetooth, volume, caméra, câble USB) : ${opt[*]}. Les installer ?"; then
    sudo pacman -S --needed "${opt[@]}"
  fi
else
  say "Système non Arch : installe toi-même python3, ydotool, wtype, wl-clipboard, qrencode, xkbcli (libxkbcommon) et grim."
fi

# 2. clavier, souris et manette virtuels : accès à /dev/uinput pour ta session
if [ ! -w /dev/uinput ]; then
  say "Accès à /dev/uinput (clavier, souris et manette virtuels)"
  echo 'KERNEL=="uinput", SUBSYSTEM=="misc", TAG+="uaccess", OPTIONS+="static_node=uinput"' \
    | sudo tee /etc/udev/rules.d/80-control-uinput.rules >/dev/null
  sudo udevadm control --reload-rules
  sudo udevadm trigger --name-match=uinput || true
  [ -w /dev/uinput ] || echo "Si le pavé ne bouge pas la souris, déconnecte-toi puis reconnecte-toi une fois."
fi

# 3. fichiers du serveur
say "Copie du serveur dans $DEST"
mkdir -p "$DEST" "$HOME/.local/bin"
if [ -d "$DEST/app" ]; then
  mv "$DEST/app" "$DEST/app.ancien-$(date +%Y%m%d-%H%M%S)"
fi
cp -a app "$DEST/app"
mkdir -p "$DEST/updates"
cp -a updates/. "$DEST/updates/"
[ -x "$DEST/.venv/bin/python" ] || python3 -m venv "$DEST/.venv"
"$DEST/.venv/bin/python" -m pip install -q --upgrade pip aiohttp "samsungtvws[async]" aiowebostv androidtvremote2   # télés Samsung et LG
install -m755 phone-remote "$HOME/.local/bin/phone-remote"

# 4. services utilisateur
layout="$(hyprctl getoption input:kb_layout 2>/dev/null | awk '/^str:/{print $2; exit}' | cut -d, -f1)"
mkdir -p "$UNIT_DIR"
cat > "$UNIT_DIR/phone-remote.service" <<EOF
[Unit]
Description=Control : pilote ce PC depuis le téléphone
Wants=ydotool.service
After=ydotool.service

[Service]
Type=simple
WorkingDirectory=$DEST
Environment=OMARCHY_PATH=/usr/share/omarchy
Environment=PR_PORT=8765
Environment=PR_LAYOUT=${layout:-us}
ExecStart=$DEST/.venv/bin/python $DEST/app/server.py
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
if systemctl --user list-unit-files ydotool.service >/dev/null 2>&1; then
  systemctl --user enable --now ydotool.service
else
  echo "ydotool.service introuvable : lance « ydotoold » au démarrage de ta session."
fi
systemctl --user enable --now phone-remote.service
systemctl --user restart phone-remote.service

# 5. pare-feu (Omarchy active ufw)
if command -v ufw >/dev/null; then
  if sudo ufw status 2>/dev/null | grep -q "Status: active"; then
    if ask "Le pare-feu est actif. Ouvrir les ports 8765 (TCP) et 8766 (UDP) pour le téléphone ?"; then
      sudo ufw allow 8765/tcp comment "Control"
      sudo ufw allow 8766/udp comment "Control (découverte)"
    fi
  fi
fi

# 6. lien à scanner
say "C'est prêt."
sleep 2
"$HOME/.local/bin/phone-remote" qr 2>/dev/null || "$HOME/.local/bin/phone-remote" url
cat <<'EOF'

Android : installe l'appli Control, puis « Rechercher le PC » (même Wi-Fi) ou scanne ce QR.
iPhone / iPad : scanne ce QR avec l'appareil photo, puis Partager > « Sur l'écran d'accueil ».
Plus tard : « phone-remote qr » réaffiche ce code, « phone-remote status » montre l'état du service.
Ce lien contient la clé de ton PC : ne le donne à personne.
EOF
