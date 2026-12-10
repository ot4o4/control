#!/bin/bash
# Control — double-clique ce fichier (la première fois : clic droit > Ouvrir).
cd "$(dirname "$0")"
if [ ! -x .venv/bin/python ]; then
  echo "Première installation de Control…"
  if ! command -v python3 >/dev/null; then
    echo "Python 3 est introuvable : installe-le depuis https://www.python.org/downloads/ puis relance."
    read -r -p "Entrée pour fermer"; exit 1
  fi
  python3 -m venv .venv && .venv/bin/python -m pip install -q --upgrade pip && .venv/bin/python -m pip install -q -r requirements.txt \
    || { read -r -p "Échec de l'installation. Entrée pour fermer"; exit 1; }
fi
exec .venv/bin/python control_server.py
