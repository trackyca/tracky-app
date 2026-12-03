# Tracky

**Le suivi de commandes pour les petits commerces et artisans.**
Chaque commerce (réparation, mécanique, couture, cordonnerie, boulangerie, restaurant…) enregistre ses commandes/dépôts, et chaque client suit l'avancement en ligne avec un simple code — fini les appels « c'est prêt ? ».

## Fonctionnalités

- **Comptes multi-commerces** : inscription/connexion par courriel + mot de passe (haché bcrypt). Chaque commerce ne voit que ses propres données.
- **Profil du commerce** : nom, métier, mode (Dépôt/service ou Commande/livraison), téléphone, adresse, **logo** — affichés sur la page de suivi du client.
- **Commandes** : client, téléphone, courriel, description, **photo du produit** (prise au téléphone à la réception — visible par le commerçant ET par le client en haut de sa page de suivi), prix, acompte. Code de suivi automatique par métier (REP-1001, RES-1002…).
- **Statuts** : Dépôt → Reçu → En cours → Prêt → Livré · Livraison → Commande reçue → En préparation → En livraison → Livrée. Historique horodaté.
- **Page publique de suivi** `/suivi/:code` (aucun compte requis) : identité du commerce (logo, adresse, bouton d'appel), **photo du produit**, ligne du temps verticale en 4 étapes avec horodatage, et **reste à payer**.
- **Avertir le client** en un toucher : texto (SMS), courriel ou WhatsApp — le message s'ouvre pré-rempli dans l'application du téléphone du commerçant, avec le lien de suivi.
- **Stock** (mode dépôt) : pièces avec quantité et prix, contrôles +/−, utilisation d'une pièce sur une commande (décrémente le stock).
- **Abonnement** : essai gratuit de 30 jours à l'inscription ; activation manuelle par l'administrateur (page `/admin`, protégée par `ADMIN_KEY`). Aucun paiement en ligne intégré.
- **Tableau de bord** : commandes actives du jour, prêtes/en livraison, argent encaissé aujourd'hui.
- Interface en français, pensée pour le téléphone, installable (« Ajouter à l'écran d'accueil » via `manifest.json`).

## Démarrage local

```bash
npm install
cp .env.example .env   # ajustez les valeurs
npm start              # http://localhost:3000
```

Données de démonstration (optionnel, à ne pas utiliser en production) :

```bash
npm run seed           # crée demo@tracky.ca / demo1234 et 2 commandes
```

## Variables d'environnement

| Variable | Défaut | Rôle |
|---|---|---|
| `PORT` | `3000` | Port d'écoute |
| `BASE_URL` | (déduite de la requête) | URL publique utilisée dans les liens de suivi envoyés aux clients |
| `SESSION_SECRET` | (dev) | Secret de signature des sessions — **long et aléatoire en production** |
| `ADMIN_KEY` | (vide = /admin désactivée) | Clé de la page d'administration |
| `DB_PATH` | `./data/tracky.db` | Fichier SQLite |
| `UPLOAD_DIR` | `./uploads` | Logos et photos téléversés |

## Déploiement

Voir [DEPLOY.md](DEPLOY.md). En résumé (Render/Railway et équivalents) :

- **Build command** : `npm install`
- **Start command** : `npm start`
- **Disque persistant obligatoire** : la base SQLite (`DB_PATH`) et les téléversements (`UPLOAD_DIR`) doivent vivre sur un volume persistant, sinon les données disparaissent à chaque redéploiement.
- Définir `BASE_URL` sur l'URL publique finale (domaine), plus `SESSION_SECRET` et `ADMIN_KEY`.

## Sécurité

Requêtes SQL paramétrées, mots de passe hachés (bcrypt), cookies de session signés (HMAC) et `HttpOnly`, téléversements limités aux images (5 Mo max), échappement HTML de tout contenu utilisateur dans les pages.
