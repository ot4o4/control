# Contribuer à Control

Merci de vouloir améliorer Control ! Toutes les contributions sont bienvenues : corrections, traductions, nouvelles fonctions, tests sur d'autres systèmes.

## Où est le code

| Dossier | Contenu |
|---|---|
| `src/serveur-windows-macos/` | Serveur Python pour Windows et macOS (`control_server.py`) et l'interface web servie au téléphone (`web/`) |
| `src/serveur-linux/` | Serveur Linux complet (`app/server.py`, `app/engine.py`, `app/devices.py`), script `install.sh` et commande `phone-remote` |
| `index.html`, `img/`, `media/` | Page de présentation [control.ot404.com](https://control.ot404.com/) |

## Lancer en local

```bash
# Windows / macOS
cd src/serveur-windows-macos
pip install -r requirements.txt
python control_server.py

# Linux (Arch, Omarchy, Hyprland)
cd src/serveur-linux
./install.sh
```

Le serveur affiche un QR code : scannez-le avec l'appli Android ou ouvrez l'adresse affichée dans Safari.

## Proposer un changement

1. Forkez le dépôt et créez une branche (`git checkout -b ma-correction`).
2. Faites des commits courts et clairs.
3. Ouvrez une Pull Request en expliquant **quoi** et **pourquoi**, avec une capture ou une vidéo si l'interface change.

## Signaler un bug ou proposer une idée

Utilisez les [modèles d'issue](https://github.com/ot4o4/control/issues/new/choose). Indiquez la version de Control, le système de l'ordinateur et le téléphone.

## Sécurité

Ne publiez jamais un QR code ou un lien de connexion : ils contiennent la clé d'accès de l'ordinateur. Pour une faille, voir [SECURITY.md](SECURITY.md).

English contributions are welcome too.

## Licence des contributions

Control est sous [AGPL v3](LICENSE) et existe aussi en licence commerciale ([COMMERCIAL.md](COMMERCIAL.md)). En proposant une Pull Request, vous acceptez que votre contribution soit publiée sous AGPL v3 et puisse être incluse dans la version commerciale de Control.
