# OpenCode V2 pour VS Code

**Français** · [![Switch to English](https://img.shields.io/badge/Language-English-2563eb?style=for-the-badge)](./README.md)

Utilisez l’agent de programmation OpenCode directement dans VS Code. L’extension ajoute un chat dans la barre latérale secondaire, se connecte au serveur OpenCode Desktop v2 et vous permet de reprendre les mêmes sessions dans l’éditeur ou dans OpenCode Desktop. Elle ne s’appuie pas sur une interface de terminal et n’embarque pas de modèle d’IA.

[Télécharger le VSIX stable](https://github.com/Rwanbt/opencode-vscode-harness/releases/latest) · [Signaler un problème](https://github.com/Rwanbt/opencode-vscode-harness/issues)

## Prérequis

- **VS Code :** le manifeste stable déclare la version 1.94 ou une version 1.x ultérieure. Le test d’installation en profil vierge utilise VS Code 1.150.0.
- **Serveur OpenCode :** OpenCode Desktop v2 est recommandé. Vous pouvez aussi utiliser un serveur existant ou une CLI OpenCode compatible. Le VSIX n’installe pas OpenCode Desktop.
- **Accès aux modèles :** configurez un fournisseur ou un abonnement pris en charge par votre serveur. La disponibilité dépend du fournisseur, du compte et de la version du serveur.

La CI compile, teste et vérifie le paquet sur Linux, macOS et Windows. Sous Linux, elle vérifie aussi l’installation et l’activation dans un profil VS Code vierge. Ce test ne couvre pas toutes les fonctionnalités sur chaque système.

## Installation et premier démarrage

1. Téléchargez le fichier `.vsix` stable depuis les [versions GitHub](https://github.com/Rwanbt/opencode-vscode-harness/releases/latest). N’utilisez pas la variante expérimentale pour une installation standard.
2. Dans la palette de commandes, lancez **Extensions : Installer à partir de VSIX…** et sélectionnez le fichier téléchargé. Rechargez la fenêtre si VS Code le demande.
3. Démarrez OpenCode Desktop, ouvrez un espace de travail de confiance dans VS Code, puis lancez **OpenCode: Focus Chat**.
4. Ouvrez ou créez une session, choisissez un modèle et envoyez un message. Si le panneau de droite est masqué, affichez la barre latérale secondaire. Pour utiliser la barre d’activité à la place, réglez `opencode.noSecondarySidebar` sur `true`.

Vous pouvez aussi installer le paquet depuis un terminal : `code --install-extension ./opencode-harness-0.1.2.vsix`. Pour une autre version, remplacez le nom par celui du fichier téléchargé.

## Captures d’écran

Toutes les captures montrent un espace de travail de démonstration avec des données fictives. Le QR code d’exemple ne permet pas de se connecter à un serveur réel.

![Chat OpenCode V2 à côté d’un fichier TypeScript dans VS Code](docs/screenshots/1-chat.png)

| Quotas d’abonnement | Inspecteur de contexte | Appairage mobile |
| :---: | :---: | :---: |
| ![Panneau des quotas avec des données d’abonnement fictives](docs/screenshots/2-quotas.png) | ![Panneau de contexte avec la barre cumulée et le prompt système déplié](docs/screenshots/3-context.png) | ![Panneau d’appairage mobile avec un QR code de démonstration non fonctionnel](docs/screenshots/4-mobile.png) |

## Fonctionnalités

| Domaine | Possibilités |
| --- | --- |
| Chat et sessions | Suivre les réponses en direct, consulter les appels d’outils, interrompre une exécution et ouvrir la session active dans OpenCode Desktop. |
| Contexte et quotas | Survoler ou cliquer sur l’anneau de contexte pour afficher une barre cumulée et des sections repliables pour le prompt système, les outils et les messages, selon les données exposées par le serveur. Le panneau de quotas affiche séparément les données d’abonnement disponibles. |
| Modèles et comptes | Choisir le modèle et, si disponible, le niveau de raisonnement. Gérer les favoris, la visibilité, les fournisseurs et plusieurs comptes OpenCode. La connexion aux abonnements Claude et Codex dépend de l’environnement. |
| Zone de saisie | Utiliser `/` pour les commandes, `@` pour les fichiers ou les agents, et joindre un fichier ou une sélection au prochain message. |
| Sous-agents | Mentionner un sous-agent disponible et ouvrir sa session enfant depuis la carte de l’outil lorsque le serveur la signale. |
| MCP et permissions | Consulter et gérer les serveurs MCP disponibles, et répondre aux demandes d’autorisation des outils. |
| Blocs de code | Ouvrir le fichier associé et consulter les informations au survol ou les diagnostics si VS Code trouve le fichier et dispose d’un fournisseur de langage. Les extraits sans fichier associé ne bénéficient pas de ces résultats. |
| Copilot Chat | Invoquer `@opencode` dans le chat de VS Code lorsque les participants au chat sont pris en charge. La version stable ne nécessite aucune API proposée. |
| Appairage mobile | Ouvrir le panneau OpenTunnel avec le bouton du téléphone et scanner le QR code temporaire avec l’application mobile OpenCode. Voir le [guide d’appairage](docs/tunnel.md). |

## Connexion au serveur et réglages

En mode `auto`, l’extension utilise l’URL du serveur explicitement configurée si elle existe. Sinon, elle essaie le service OpenCode Desktop en cours d’exécution, puis la CLI fournie par Desktop, puis une CLI OpenCode configurée ou détectée. La connexion au service Desktop existant permet de réutiliser ses sessions et sa configuration. La compatibilité avec les anciens serveurs varie selon la fonctionnalité.

| Réglage | Utilisation |
| --- | --- |
| `opencode.serverLocation` | Choisir `auto`, `desktop`, `binary` ou `none`. Par défaut : `auto`. |
| `opencode.serverUrl` | Indiquer l’URL d’un serveur précis. Utilisez l’interface de bouclage en local ou HTTPS pour un serveur distant. |
| `opencode.serverPassword` | Authentification facultative. Ne commitez pas d’identifiants dans les réglages de l’espace de travail. |
| `opencode.binaryPath`, `opencode.desktopCliPath` | Indiquer le chemin de la CLI ou de la CLI fournie par Desktop. |
| `opencode.model`, `opencode.agent` | Définir le modèle (`fournisseur/modèle`) et l’agent par défaut. |
| `opencode.autoApprove` | Définir la politique d’autorisation des outils. Par défaut : `reject`. |
| `opencode.noSecondarySidebar` | Utiliser la barre d’activité plutôt que la barre latérale secondaire. |
| `opencode.showDiagnostics` | Activer ou désactiver les diagnostics des extraits associés à un fichier. |

Commandes utiles : **OpenCode: New Session**, **OpenCode: Add Selection to OpenCode Context**, **OpenCode: Inspect Context**, **OpenCode: Open in Desktop** et **OpenCode: Show Logs**. Si la connexion échoue, consultez le canal de sortie OpenCode. Vérifiez que Desktop est lancé ou que l’URL configurée est correcte avant de lancer **OpenCode: Restart Server**.

## Sécurité et confidentialité

Utilisez l’extension uniquement dans des espaces de travail de confiance. Le serveur OpenCode peut exécuter des outils, et les messages et pièces jointes peuvent être envoyés au fournisseur de modèles configuré. Vérifiez les demandes d’autorisation avant de les accepter. Gardez les codes d’appairage et les identifiants confidentiels, et désactivez l’accès distant dès qu’il n’est plus nécessaire. Consultez la [politique de sécurité](SECURITY.md) pour le signalement et la gestion des identifiants.

## Développement

Utilisez Node.js 24 et la version de pnpm spécifiée dans le manifeste.

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run typecheck
pnpm run test:unit
pnpm run check:secrets
pnpm run check:secrets:history
pnpm run package:verified
```

Le VSIX stable est généré à la racine du dépôt. Les tests graphiques doivent être activés explicitement : définissez `OPENCODE_ALLOW_GUI_TESTS=1` avant de lancer `pnpm run smoke:install` ou `pnpm run test:integration`. La suite d’intégration complète nécessite aussi un serveur OpenCode compatible. Consultez le [protocole hôte](docs/host-protocol.md) et la [liste de vérification multiplateforme](docs/CROSS-PLATFORM.md) pour la maintenance.

### Sessions de chat natives expérimentales

Les sessions natives du chat VS Code sont distinctes du panneau stable et du participant `@opencode`. Créez le paquet expérimental avec `pnpm run package:proposed`. Utilisez une version de VS Code qui autorise `chatSessionsProvider` pour `rwanbt.opencode-harness`, lancez-la avec `--enable-proposed-api=rwanbt.opencode-harness`, puis activez `opencode.experimental.agentSessions`. Cette variante est réservée au développement et peut ne pas s’activer sur les versions incompatibles.

## Assistance et licence

Pour [signaler un problème](https://github.com/Rwanbt/opencode-vscode-harness/issues), indiquez les versions du système, de VS Code, de l’extension et du serveur OpenCode si vous la connaissez. Retirez les identifiants, les chemins privés et les URL de tunnel des journaux avant de les partager.

Distribué sous [licence MIT](LICENSE).
