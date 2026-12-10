# Sécurité

Control donne le contrôle complet d'un ordinateur : la sécurité passe avant tout.

## Signaler une faille

Merci de **ne pas ouvrir d'issue publique**. Utilisez plutôt [« Report a vulnerability »](https://github.com/ot4o4/control/security/advisories/new) dans l'onglet Security du dépôt. Une réponse est donnée dès que possible et le correctif sort dans une nouvelle version.

## Fonctionnement

- Le téléphone parle directement à l'ordinateur (Wi‑Fi local, USB, Bluetooth ou Tailscale). Aucun serveur extérieur.
- Chaque installation génère sa propre clé d'accès aléatoire, stockée sur l'ordinateur.
- L'appairage par code à 6 chiffres expire au bout de 2 minutes et limite les essais.
