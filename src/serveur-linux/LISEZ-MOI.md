# Control — serveur pour Linux (Omarchy, Arch et dérivées, sous Hyprland)

L'appli Control (Android, ou iPhone/iPad via Safari) pilote ton ordinateur grâce à ce serveur.
Chaque ordinateur crée sa propre clé d'accès à la première installation.

## Installation

Dans ce dossier, ouvre un terminal et lance :

```
./install.sh
```

Le script installe les paquets manquants (il demande ton mot de passe pour `sudo pacman`),
donne à ta session l'accès au clavier et à la souris virtuels, copie le serveur dans
`~/.local/share/phone-remote`, crée le service `phone-remote` (lancé à chaque connexion) et
affiche le QR à scanner. Si le pare-feu est actif, il propose d'ouvrir les ports 8765 et 8766.

## Relier le téléphone

- **Android** : installe l'appli Control (APK), puis « Rechercher le PC » ou « Scanner le QR ».
- **iPhone / iPad** : scanne le QR avec l'appareil photo, puis Partager > « Sur l'écran d'accueil ».

`phone-remote qr` réaffiche le code, `phone-remote status` montre l'état du service,
`phone-remote logs` le journal. Le lien contient la clé de ton PC : ne le donne à personne.
Pour l'utiliser hors de chez toi : Tailscale sur le PC et le téléphone, même compte.

## Ce qui marche

Tout : pavé, clavier (accents compris), raccourcis, presse-papiers, fichiers, aperçu de l'écran (jusqu'à 60 images/s)
et de la caméra, agent (Claude Code, Codex, Hermes… s'ils sont installés), Wi-Fi et Bluetooth du
PC, télés et enceintes du réseau (Samsung, LG, Roku, Fire TV, Sonos, DLNA), bureaux d'Omarchy, mode jeu (manette Xbox virtuelle ou clavier + souris), mises à jour de
l'appli Android. Les actions propres à Omarchy (menus, thèmes…) demandent Omarchy.
