#!/bin/sh
# Réglages d'affichage du pc, appelés par phone-remote.
#   tweaks.sh text  up|down|reset     taille de texte globale (9–20 px)
#   tweaks.sh scale up|down|reset     échelle du moniteur principal (1.0–2.0)
set -eu

main_monitor() {
  hyprctl monitors -j | python3 -c 'import json,sys; d=json.load(sys.stdin)[0]; print(d["name"], d["scale"])'
}

cur_px() {
  omarchy display text size | awk '/text size:/{print $3; exit}'
}

set_scale() {
  hyprctl eval "hl.monitor({ output = \"$1\", mode = \"preferred\", position = \"auto\", scale = $2 })" >/dev/null
}

kind=${1:-}
action=${2:-}

case "$kind" in
  text)
    case "$action" in
      up) n=$(( $(cur_px) + 1 )) ;;
      down) n=$(( $(cur_px) - 1 )) ;;
      reset) exec omarchy display text size reset ;;
      *) echo "usage: tweaks.sh text up|down|reset"; exit 2 ;;
    esac
    [ "$n" -lt 9 ] && n=9
    [ "$n" -gt 20 ] && n=20
    omarchy display text size "$n"
    ;;
  scale)
    set -- $(main_monitor)
    name=$1
    cur=$2
    case "$action" in
      up) new=$(awk -v s="$cur" 'BEGIN{v=s+0.1; if(v>2)v=2; printf "%.2f", v}') ;;
      down) new=$(awk -v s="$cur" 'BEGIN{v=s-0.1; if(v<1)v=1; printf "%.2f", v}') ;;
      reset) new=1 ;;
      *) echo "usage: tweaks.sh scale up|down|reset"; exit 2 ;;
    esac
    set_scale "$name" "$new"
    ;;
  *)
    echo "usage: tweaks.sh text|scale up|down|reset"
    exit 2
    ;;
esac
