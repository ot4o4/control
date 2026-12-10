# Control — serveur pour Windows et macOS

L'appli Control (Android, ou iPhone/iPad via Safari) pilote ton ordinateur grâce à ce petit
serveur. Chaque ordinateur crée sa propre clé d'accès au premier lancement.

## Installation (une fois)

1. **Python 3.10 ou plus récent** : https://www.python.org/downloads/
   (Windows : coche « Add python.exe to PATH » pendant l'installation).
2. **Windows** : double-clique « Lancer Control (Windows).bat ».
   **macOS** : clic droit sur « Lancer Control (macOS).command » > Ouvrir (la première fois).
   La première fois, les composants s'installent tout seuls (une minute).
3. **macOS** : Réglages Système > Confidentialité et sécurité :
   - **Accessibilité** : autorise le Terminal (sinon clics et touches sont ignorés) ;
   - **Enregistrement de l'écran** : autorise le Terminal (pour l'aperçu de l'écran).
4. **Windows** : au premier lancement, accepte la demande du pare-feu pour les **réseaux privés**.

## Relier le téléphone

La fenêtre affiche un QR et un lien.

- **Android** : installe l'appli Control (APK), puis « Rechercher le PC » (même Wi-Fi) ou
  « Scanner le QR ».
- **iPhone / iPad** : scanne le QR avec l'appareil photo. Control s'ouvre dans Safari :
  Partager > « Sur l'écran d'accueil ». L'icône garde le lien avec ton ordinateur.

Le lien contient la clé de ton ordinateur : ne le donne à personne. Pour l'utiliser hors de chez
toi, installe Tailscale (gratuit) sur l'ordinateur et sur le téléphone, avec le même compte.

## Ce qui marche

| Fonction | Windows | macOS |
|---|---|---|
| Pavé, clics, défilement, glisser-déposer | oui | oui |
| Texte et touches (Win / ⌘ Cmd, Alt / ⌥ Option) | oui | oui |
| Raccourcis (copier, coller, fenêtres, bureaux, captures…) | oui | oui |
| Presse-papiers dans les deux sens | oui | oui |
| Lecture, pistes, volume (touches média) | oui | oui |
| Fichiers dans les deux sens (dossier « Control » de ton dossier personnel) | oui | oui |
| Aperçu de l'écran | oui | oui (autorisation requise) |
| Mode jeu, profil clavier + souris | oui | oui |
| Mode jeu, manette Xbox virtuelle | avec `vgamepad` (*) | non |
| Gestionnaire des tâches | oui | oui |
| Appli iPhone / iPad | oui | oui |
| Mise à jour de l'appli Android | oui | oui |
| Agent, Wi-Fi et Bluetooth du PC, bureaux Hyprland | non (Linux) | non (Linux) |

(*) Manette Xbox sous Windows : dans ce dossier, `.venv\Scripts\python -m pip install vgamepad`
(installe aussi le pilote ViGEmBus), puis relance Control.

Pour arrêter Control, ferme sa fenêtre. Pour le lancer au démarrage, mets un raccourci du
fichier de lancement dans le dossier Démarrage (Windows) ou dans Ouverture (macOS).
