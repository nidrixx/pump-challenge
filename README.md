# POUSSE. ENCORE.

Application de challenges de pompes (365 jours, Débutant, Avancé / Confirmé, 3 défis Pro)
avec comptes sécurisés, abonnements Stripe ou PayPal, parrainage contrôlé côté serveur et
connexion Google / Apple.

Le serveur est la seule source de vérité : plan, abonnement, jour du challenge, progression
et récompenses de parrainage sont calculés et stockés en base. Le client ne peut modifier que
ses préférences (objectif, variante, consentement cookies).

---

## Démarrage

Aucune dépendance npm : uniquement Node.js (>= 22.5, pour `node:sqlite`).

## Déploiement gratuit sur Cloudflare Workers

GitHub reste le dépôt du code; Cloudflare exécute l'interface et l'API sur la même origine.
Le Worker sert les fichiers `public/`, relaie les routes `/api/*` et conserve les données
dans un SQLite Durable Object. L'application devient accessible à l'adresse
`https://pousse-encore.<sous-domaine-compte>.workers.dev` attribuée par Cloudflare.

Connecte le dépôt à **Workers & Pages → Create application → Workers → Connect to Git**.
Cloudflare détecte `wrangler.jsonc`; configure `npx wrangler deploy` comme commande de
déploiement. Dans les paramètres du Worker, ajoute comme secrets les valeurs nécessaires de
`.env.example`, sans publier `.env`. Génère `OAUTH_STATE_SECRET` et `MIGRATION_SECRET` avec
`openssl rand -hex 32`.

Après le premier déploiement, remplace les URI de callback Google/Apple et les URL webhook
Stripe/PayPal avec l'adresse `workers.dev` affichée par Cloudflare. Sans ces clés et callbacks,
les parcours de paiement ou OAuth restent désactivés. Le forfait gratuit impose ses quotas.

Pour transférer une base SQLite existante, ajoute temporairement `MIGRATION_SECRET` dans
Cloudflare, puis, sur la machine qui détient le fichier de base, lance :

```powershell
$env:CLOUDFLARE_MIGRATION_TOKEN = Read-Host "Token MIGRATION_SECRET"
node scripts/migrate-sqlite-to-cloudflare.mjs .\pousse-encore.db https://<worker>.workers.dev
Remove-Item Env:\CLOUDFLARE_MIGRATION_TOKEN
```

Le transfert utilise HTTPS, ne copie pas les sessions (les utilisateurs devront se reconnecter)
et refuse toute base Cloudflare déjà remplie. Après confirmation des comptes, séances et
abonnements, supprime `MIGRATION_SECRET` des paramètres du Worker puis redéploie.

L'ancienne adresse `github.io` ne peut pas exécuter `/api/*`; utilise l'adresse Worker pour
la version complète du SaaS.

```bash
cd pump
cp .env.example .env      # puis renseigne tes clés (voir plus bas)
npm start                 # http://localhost:3000
```

En développement :

```bash
npm run dev               # redémarrage automatique
npm run check             # syntaxe du JS inline + doublons d'id dans le HTML
```

La base SQLite est créée automatiquement dans `data/pousse-encore.db`.

```bash
npm run db:reset -- --yes # remet la base à zéro
```

---

## Comptes et sécurité

- Mots de passe hachés en scrypt (sel aléatoire, comparaison à temps constant).
- Sessions opaques en cookie `HttpOnly` + `SameSite=Lax` (+ `Secure` en HTTPS).
- Vérification de l'origine sur toutes les requêtes mutantes, limitation de débit par IP / compte.
- Les routes de facturation refusent toute valeur de plan ou de statut envoyée par le client.

### Compte fondateur (Max gratuit à vie)

Un compte avec `role = 'founder'` obtient l'offre **Max à vie**, sans prélèvement :
`effectivePlan()` renvoie `max` et l'abonnement est exposé avec `status: "founder"` et
`lifetime: true`. Aucun paiement, aucune date de fin.

Créer un compte fondateur :

```bash
npm run founder -- --email=moi@example.com
# génère un mot de passe solide et l'affiche une seule fois
```

Options :

| Option | Effet |
| --- | --- |
| `--email=...` | obligatoire, adresse du compte |
| `--password=...` | mot de passe imposé (sinon généré) |
| `--name=...` | nom affiché (défaut : `Fondateur`) |
| `--reset-password` | remplace le mot de passe d'un compte existant |

Si l'email existe déjà, le compte est simplement promu fondateur (le mot de passe n'est pas
touché, sauf avec `--reset-password`).

---

## Connexion Google et Apple

Les boutons **Continuer avec Google / Apple** sont toujours visibles dans la fenêtre de
connexion. Si les clés ne sont pas renseignées, le bouton explique quoi configurer au lieu de
rediriger vers une erreur.

Le rattachement de compte est automatique et sans doublon :

1. une identité déjà liée reconnecte son compte ;
2. sinon, si l'email est **vérifié** par le fournisseur et correspond à un compte existant,
   l'identité est rattachée à ce compte ;
3. sinon, un compte est créé sans mot de passe (`password_set = 0`). L'utilisateur peut
   ensuite définir un mot de passe depuis son compte, sans saisir d'ancien mot de passe.

L'état OAuth est signé en HMAC (anti-CSRF) et expire au bout de 10 minutes.

### Google

1. [Google Cloud Console](https://console.cloud.google.com/apis/credentials) > **Créer des
   identifiants** > **ID client OAuth 2.0** > *Application Web*.
2. URI de redirection autorisée :
   `http://localhost:3000/api/auth/google/callback`
   (en production : `https://ton-domaine/api/auth/google/callback`).
3. Renseigne dans `.env` :

```env
GOOGLE_CLIENT_ID=....apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=...
```

### Apple

1. Apple Developer > **Identifiers** > *Services IDs* : crée un Services ID, active
   *Sign in with Apple*, et déclare l'URL de retour
   `http://localhost:3000/api/auth/apple/callback`
   (Apple exige **HTTPS** en production).
2. Apple Developer > **Keys** : crée une clé *Sign in with Apple* (`.p8`) et note son Key ID.
3. Renseigne dans `.env` :

```env
APPLE_CLIENT_ID=com.example.pousseencore.web   # le Services ID
APPLE_TEAM_ID=ABCDE12345
APPLE_KEY_ID=XYZ9876543
APPLE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
```

`APPLE_PRIVATE_KEY` accepte le PEM brut (avec `\n` échappés) ou son contenu encodé en base64.
Le secret client Apple est un JWT ES256 signé à la volée ; l'`id_token` renvoyé par Apple est
vérifié contre les clés publiques JWKS d'Apple (algorithme, émetteur, audience, expiration).

---

## Paiements Stripe et PayPal

Deux prestataires sont supportés, au choix de l'utilisateur, sans SDK (API REST uniquement).
Stripe gère les cartes, PayPal le solde PayPal ou une carte enregistrée chez PayPal.

```env
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
PAYPAL_CLIENT_ID=...
PAYPAL_CLIENT_SECRET=...
PAYPAL_MODE=sandbox
PAYPAL_WEBHOOK_ID=...
APP_URL=http://localhost:3000
```

- `POST /api/billing/checkout` accepte `provider: "paypal"` (sinon Stripe par défaut) et renvoie
  l'URL de paiement.
- Stripe : Checkout pour la souscription, portail de facturation pour la carte et les factures,
  crédits de parrainage via le solde client.
- PayPal : produits et plans créés automatiquement puis mis en cache ; abonnement mensuel,
  retour vérifié côté serveur (`/api/billing/paypal/return`), webhooks signés vérifiés auprès de
  l'API PayPal avant toute mise à jour.
- Aucun plan, statut ou montant envoyé par le client n'est accepté : tout est relu chez le
  prestataire.

### Stripe en local

```bash
stripe listen --forward-to localhost:3000/api/webhooks/stripe
# copie le whsec_... affiché dans STRIPE_WEBHOOK_SECRET, puis redémarre le serveur
```

Événements à écouter : `checkout.session.completed`, `customer.subscription.updated`,
`customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`, `charge.refunded`.

### PayPal

1. [Dashboard développeur PayPal](https://developer.paypal.com/dashboard/applications) : crée une
   application (mode sandbox pour tester, live pour encaisser).
2. Déclare un webhook sur `https://ton-domaine/api/billing/paypal/webhook` (en local :
   `http://localhost:3000/api/billing/paypal/webhook`) avec les événements
   `BILLING.SUBSCRIPTION.ACTIVATED`, `UPDATED`, `CANCELLED`, `EXPIRED`, `SUSPENDED`,
   `PAYMENT.SALE.COMPLETED`, `PAYMENT.SALE.REFUNDED`.
3. Renseigne `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_MODE` et `PAYPAL_WEBHOOK_ID`.

Les webhooks sont authentifiés par appel à `verify-webhook-signature` : une requête forgée est
refusée avant toute écriture en base.

### Mode caisse d'essai

Sans clé Stripe ni PayPal, `ALLOW_SANDBOX_BILLING=1` permet de dérouler tout le parcours
d'abonnement sur `/paiement-test.html`. Les abonnements créés sont marqués **test**, aucun débit
n'a lieu, et l'interface l'indique clairement. Dès qu'une clé est présente, le prestataire réel
prend le dessus.

---

## Abonnements et droit de rétractation

| Offre | Prix | Accès |
| --- | --- | --- |
| Base | gratuit | challenge 365, Débutant, parrainage |
| Avancé | 9,99 € / mois | + niveau Avancé / Confirmé, Mini Coach |
| Max | 19,99 € / mois | + les 3 défis Pro |

Paiement par carte (Stripe) ou PayPal, au choix de l'utilisateur.

- Annulation possible à tout moment : l'accès reste actif jusqu'à la fin de la période payée.
- Rétractation de 14 jours : remboursement déclenché côté serveur, puis retour au plan Base.
- Un compte fondateur n'a ni prélèvement, ni annulation, ni remboursement à demander.

---

## API (résumé)

| Méthode | Route | Rôle |
| --- | --- | --- |
| `GET` | `/api/config` | plans, emails de support, disponibilité Google / Apple |
| `POST` | `/api/auth/register` | création de compte email + mot de passe |
| `POST` | `/api/auth/login` | connexion |
| `POST` | `/api/auth/logout` | déconnexion |
| `GET` | `/api/auth/google/start` | redirection Google |
| `GET` | `/api/auth/google/callback` | retour Google |
| `GET` | `/api/auth/apple/start` | redirection Apple |
| `POST` | `/api/auth/apple/callback` | retour Apple (`form_post`) |
| `POST` | `/api/auth/password` | définir / changer le mot de passe |
| `GET` | `/api/me` | compte + état complet |
| `PATCH` | `/api/state` | préférences uniquement |
| `DELETE` | `/api/me` | suppression du compte |
| `POST` | `/api/workouts` | validation d'une séance (contrôlée serveur) |
| `GET` | `/api/workouts` | historique |
| `GET` | `/api/referral` | filleuls et récompenses |
| `POST` | `/api/referral/apply` | appliquer un code de parrainage |
| `POST` | `/api/billing/checkout` | ouvrir Stripe Checkout ou PayPal |
| `POST` | `/api/billing/portal` | portail de facturation Stripe |
| `POST` | `/api/billing/cancel` | annuler en fin de période |
| `POST` | `/api/billing/refund` | rétractation 14 jours |
| `GET` | `/api/billing/paypal/return` | retour après approbation PayPal |
| `GET` | `/api/billing/paypal/cancel` | abandon du paiement PayPal |
| `POST` | `/api/billing/paypal/webhook` | webhooks PayPal vérifiés |
| `POST` | `/api/webhooks/stripe` | webhooks Stripe signés |

---

## Tests

```bash
node server.js              # dans un terminal
node scripts/smoke-test.mjs # dans un autre
```

La suite couvre inscription / connexion, validation des séances, refus des plans forgés,
parcours d'abonnement d'essai, repli PayPal non configuré, règles de parrainage, annulation,
remboursement, suppression de compte et **concurrence** (une seule validation du défi 365 par
jour, même en double envoi).

---

## Structure

```
pump/
├── server.js                 # routeur HTTP, OAuth, API
├── src/
│   ├── app.js                # catalogue des défis, état, validation des séances
│   ├── auth.js               # utilisateurs, sessions, OAuth, plan effectif
│   ├── billing.js            # Stripe REST, webhooks, caisse d'essai
│   ├── config.js             # lecture .env, plans
│   ├── db.js                 # schéma SQLite et migrations
│   ├── http.js               # helpers HTTP, en-têtes de sécurité, statique
│   ├── oauth.js              # Google / Apple (state signé, JWT ES256, JWKS)
│   ├── paypal.js             # abonnements PayPal (produits, plans, webhooks)
│   └── security.js           # scrypt, jetons, validation, rate limit
├── scripts/                  # smoke test, check JS, reset base, fondateur
├── public/                   # SPA (index.html) + page de paiement d'essai
└── data/                     # base SQLite (non versionnée)
```
