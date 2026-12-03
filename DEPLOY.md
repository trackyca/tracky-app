# DEPLOY.md — Liste de lancement Tracky

## 1. Hébergement (au choix)

| Option | Coût estimé | Notes |
|---|---|---|
| Render (Web Service + disque persistant) | ~7 $ US/mois + ~0,25 $/Go de disque | Simple, HTTPS automatique |
| Railway | ~5 $ US/mois + usage | Volume persistant inclus selon le plan |
| VPS (ex. Hetzner CX22) | ~5–6 €/mois | Le plus de contrôle ; gérer Node + reverse proxy (Caddy/Nginx) soi-même |

## 2. Domaine

- Acheter le domaine (ex. `tracky.ca`) chez un registraire (Cloudflare Registrar, Porkbun…) : **~15–20 $ CAD/an**.
- Pointer le DNS vers l'hébergeur (enregistrement fourni par la plateforme) et activer HTTPS (automatique sur Render/Railway ; Let's Encrypt sur VPS).

## 3. Configuration de la plateforme

- **Build command** : `npm install`
- **Start command** : `npm start`
- **Volume persistant** monté, p. ex. sur `/data`, puis :
  - `DB_PATH=/data/tracky.db`
  - `UPLOAD_DIR=/data/uploads`
- **Variables d'environnement** :
  - `BASE_URL=https://votre-domaine.ca`
  - `SESSION_SECRET=` (chaîne aléatoire de 32+ caractères)
  - `ADMIN_KEY=` (clé forte, gardée secrète)
  - `PORT` est fourni automatiquement par la plupart des plateformes.

## 4. Vérifications après déploiement

- [ ] La page d'accueil s'ouvre en HTTPS sur le domaine.
- [ ] Créer un compte test, ajouter un logo et une **photo de produit** à une commande.
- [ ] Ouvrir `/suivi/CODE` dans une fenêtre privée : le logo, la photo du produit, les 4 étapes et le reste à payer s'affichent.
- [ ] Les boutons Texto / Courriel / WhatsApp ouvrent le bon message avec le lien du domaine public.
- [ ] Redéployer (ou redémarrer) : les données et les photos sont toujours là (disque persistant OK).
- [ ] `/admin` demande la clé et permet de passer un commerce à « actif ».

## 5. Coûts mensuels estimés au lancement

- Hébergement : ~7–12 $ CAD/mois
- Domaine : ~1,50 $ CAD/mois (annualisé)
- **Total : ≈ 10–14 $ CAD/mois** — couvert dès le premier commerce abonné à 19 $/mois.

## 6. Sauvegarde

- Copier régulièrement le fichier SQLite du volume (`tracky.db`) — c'est toute la base.
- Les photos et logos vivent dans le dossier d'uploads du même volume : le sauvegarder avec la base.
