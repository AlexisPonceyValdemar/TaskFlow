# TaskFlow — Gestion de projet SaaS multi-entreprises

**Auteurs** : PONCEY VALDEMAR Alexis et SUEUR Mathieu — groupe DEV 2.2

Outil de gestion de projet inspiré de Trello / Notion / ClickUp : entreprises, utilisateurs, projets, tâches et tableau **Kanban** avec glisser-déposer. Chaque entreprise est strictement isolée des autres.

**Stack** : Node.js 22 · Express · Mongoose · MongoDB 7 (cluster shardé et répliqué) · front-end HTML/CSS/JS sans framework · Docker Compose.

**Partie II** : l'application tourne désormais sur un **cluster MongoDB distribué** de 2 shards répliqués (3 nœuds chacun), avec 3 config servers et 2 routeurs `mongos`. Tout est initialisé automatiquement.

---

## 1. Démarrage

Seuls **Docker** et **Docker Compose** (v2.24 ou plus récent) sont nécessaires. Prévoir environ **2,5 Go de RAM** libres pour le cluster. À la racine du projet :

```bash
docker compose up -d --build
```

Puis ouvrir **http://localhost:3000**.

Le démarrage est **entièrement automatique** : les replica sets sont initialisés, les shards ajoutés au cluster, les collections shardées, puis les données de test insérées. Il faut compter **environ 1 minute** (plus le téléchargement de l'image `mongo:7.0` la première fois). Pour suivre l'initialisation :

```bash
docker compose logs -f mongo-init app
```

> Si la partie I a déjà été lancée sur cette machine, ajouter `--remove-orphans` à la première commande pour supprimer l'ancien conteneur `mongo`.

### Comptes de démonstration

Créés automatiquement au premier lancement. Mot de passe pour tous : **`TaskFlow2026!`** (conforme à la politique de sécurité ANSSI : $\ge$ 12 caractères, majuscule, minuscule, chiffre, symbole).

| Entreprise | E-mail | Rôle |
|---|---|---|
| Acme Corp | `alice@acme.test` | Propriétaire |
| Acme Corp | `bob@acme.test` | Administrateur |
| Acme Corp | `chloe@acme.test` | Membre (ne voit que ses projets) |
| Globex | `dave@globex.test` | Propriétaire |
| 40 entreprises générées | `user1@fixture-001.test` … `user1@fixture-040.test` | Propriétaire (`user2` : admin, `user3` et suivants : membres) |

Se connecter avec Alice puis avec Dave permet de constater l'isolation : aucun des deux ne voit les données de l'autre entreprise. Le shard qui héberge chaque entreprise dépend du hash de son identifiant ; `status-sharding.js` l'affiche (§ 4.2).

### Commandes utiles

```bash
docker compose ps                 # état des 13 services (mongo-init doit être « Exited (0) »)
docker compose logs -f app        # logs de l'application
docker compose down               # arrêt (les données sont conservées)
docker compose down -v            # arrêt + suppression des données (cluster réinitialisé au prochain démarrage)
```

---

## 2. Architecture (partie II)

```
 navigateur ──3000──► app ──27017──► mongos1 / mongos2   (routeurs, point d'entrée unique)
                                        │
                                        ├──27019──► cfgRS    : cfg1, cfg2, cfg3            (config servers)
                                        ├──27018──► shard1RS : shard1a, shard1b, shard1c   (PRIMARY + 2 SECONDARY)
                                        └──27018──► shard2RS : shard2a, shard2b, shard2c   (PRIMARY + 2 SECONDARY)
```

| Composant | Rôle |
|---|---|
| **Replica sets** (`cfgRS`, `shard1RS`, `shard2RS`) | 3 copies de chaque donnée ; élection automatique d'un nouveau PRIMARY en cas de panne |
| **2 shards** | Les tâches, projets et activités sont répartis entre les shards selon l'entreprise |
| **2 routeurs `mongos`** | Seul point d'accès de l'application au cluster ; deux instances pour ne pas créer de point unique de défaillance |
| **Config servers** | Métadonnées du cluster (shards, chunks, table de routage) |
| **`mongo-init`** | Conteneur qui initialise tout le cluster au démarrage puis s'arrête ([mongo/scripts/init-cluster.js](mongo/scripts/init-cluster.js)) |

**Clé de sharding** : `{ companyId: "hashed", projectId: 1 }` pour les tâches. Toutes les requêtes de l'application filtrent par entreprise, donc chacune ne touche qu'un shard. Le hachage répartit uniformément les entreprises, même si leurs identifiants sont croissants. Justification complète : [docs/SPECIFICATION_TECHNIQUE_PARTIE2.md](docs/SPECIFICATION_TECHNIQUE_PARTIE2.md) § 6.

Le cluster est sur un réseau Docker **interne** : aucun port MongoDB n'est exposé sur l'hôte. On y accède avec `docker compose exec`.

---

## 3. Configuration

La configuration de l'application est dans **`.env.example`** (valeurs par défaut, toujours chargé). Un fichier **`.env`**, s'il existe, le surcharge : `cp .env.example .env` puis modifier `.env`. La topologie du cluster est définie dans `compose.yml` et `mongo/scripts/init-cluster.js`.

| Variable | Défaut | Rôle |
|---|---|---|
| `MONGODB_URI` | `mongodb://mongos1:27017,mongos2:27017/taskflow?readPreference=primaryPreferred&w=majority&retryWrites=true&retryReads=true` | Connexion au cluster via les 2 routeurs |
| `MONGODB_DB_NAME` | *(celui de l'URI)* | Force le nom de la base |
| `MONGODB_MAX_POOL_SIZE` | `20` | Taille du pool de connexions |
| `MONGODB_SERVER_SELECTION_TIMEOUT_MS` | `15000` | Délai de sélection d'un routeur |
| `MONGODB_CONNECT_RETRIES` / `_RETRY_DELAY_MS` | `30` / `2000` | Tentatives de connexion au démarrage |
| `MONGODB_AUTO_INDEX` | `true` | Création automatique des index |
| `PORT` / `APP_PORT` | `3000` / `3000` | Port interne / port publié sur l'hôte |
| `JWT_SECRET` | — | Clé de signature des sessions (**à changer**) |
| `JWT_EXPIRES_IN` | `8h` | Durée de validité d'une session |
| `SEED_DEMO` | `true` | Comptes de démonstration si la base est vide |
| `SEED_FIXTURE_COMPANIES` | `40` | Entreprises générées en plus (fixtures pour observer le sharding), `0` pour désactiver |

Options de l'URI : `w=majority` (écriture confirmée sur 2 nœuds sur 3), `retryWrites`/`retryReads` (rejeu automatique après une bascule), `primaryPreferred` (lectures possibles sur un SECONDARY pendant une élection).

---

## 4. Démonstrations

Les scripts de [mongo/scripts/](mongo/scripts/) s'exécutent **dans un conteneur mongos**. Ces commandes fonctionnent à l'identique sous PowerShell, bash et zsh.

### 4.1 Réplication : plusieurs copies des données

```bash
docker compose exec mongos1 mongosh --quiet --file status-replication.js
```

Pour chaque replica set : rôle de chaque nœud (PRIMARY / SECONDARY) et nombre de documents lu **directement sur chaque nœud**. Les 3 nœuds d'un shard affichent le même nombre de tâches.

### 4.2 Sharding : répartition des données

```bash
docker compose exec mongos1 mongosh --quiet --file status-sharding.js
```

Affiche les shards, les clés de sharding, la répartition des documents et des chunks par shard, le shard de chaque entreprise, ainsi que l'`explain` d'une requête Kanban (`SINGLE_SHARD`, un seul shard interrogé) comparé à celui d'une requête sans `companyId` (`SHARD_MERGE`, tous les shards interrogés).

### 4.3 Panne du PRIMARY : bascule automatique

1. Lancer la sonde (écritures et lectures sur chaque shard toutes les 0,5 s, pendant 90 s) :
   ```bash
   docker compose exec mongos1 mongosh --quiet --file probe.js
   ```
   Optionnel, dans un autre terminal, une sonde qui passe par l'application (Python 3, sans dépendance) :
   ```bash
   python scripts/test_api.py probe 90
   ```
2. Dans un autre terminal, repérer le PRIMARY d'un shard puis le **tuer brutalement** :
   ```bash
   docker compose exec shard2b mongosh --port 27018 --quiet --eval "rs.status().members.find(m => m.stateStr == 'PRIMARY').name"
   docker compose kill -s SIGKILL shard2a        # remplacer par le PRIMARY affiché
   ```
3. Observer : les écritures sur ce shard sont **suspendues environ 10 s** (délai de détection), puis reprennent seules sur le nouveau PRIMARY, sans erreur. L'autre shard n'est pas affecté. L'application reste utilisable.
4. Vérifier le nouveau PRIMARY, puis redémarrer l'ancien : il revient comme SECONDARY et rattrape son retard.
   ```bash
   docker compose exec mongos1 mongosh --quiet --file status-replication.js
   docker compose start shard2a
   ```

Variante « maintenance » : `docker compose stop <primary>` (arrêt propre), et la bascule prend environ 1 s. Les mesures détaillées sont dans [docs/ANALYSE_RESULTATS.md](docs/ANALYSE_RESULTATS.md).

### 4.4 Tests fonctionnels de l'API

```bash
python scripts/test_api.py smoke
```

20 vérifications : CRUD, Kanban, commentaires, statistiques, isolation entre entreprises, inscription et suppression d'une entreprise.

---

## 5. Fonctionnalités

- Création d'entreprise (inscription), modification, suppression complète
- Gestion des utilisateurs avec rôles : propriétaire, administrateur, membre ; désactivation de compte
- Projets : création, modification, archivage, suppression, couleur, dates, membres
- Colonnes du Kanban personnalisables par projet (ajout, renommage, couleur, ordre)
- Tâches : titre, description, statut, priorité, assigné, échéance, étiquettes, checklist, commentaires
- Tableau Kanban avec glisser-déposer (changement de statut et d'ordre)
- Filtres du Kanban : recherche, membre, priorité
- Tableau de bord : statistiques, avancement des projets, tâches à venir, activité récente
- Vue « Mes tâches », journal d'activité par projet
- Isolation stricte des données entre entreprises

Détails : `docs/SPECIFICATION_FONCTIONNELLE.md`.

---

## 6. API REST (résumé)

Toutes les routes sauf `/api/auth/register`, `/api/auth/login` et `/api/health` exigent l'en-tête `Authorization: Bearer <jeton>`.

| Méthode | Route | Description |
|---|---|---|
| POST | `/api/auth/register` | Créer une entreprise + son propriétaire |
| POST | `/api/auth/login` | Connexion, renvoie un jeton JWT |
| GET / PUT | `/api/auth/me` | Profil courant |
| GET / PUT / DELETE | `/api/company` | Entreprise courante (DELETE : `{"confirm":"SUPPRIMER"}`) |
| GET | `/api/company/activity` | Journal d'activité |
| GET / POST | `/api/users` | Liste / création d'utilisateurs |
| GET / PUT / DELETE | `/api/users/:id` | Détail / modification / suppression |
| GET / POST | `/api/projects` | Liste (`?status=archived`) / création |
| GET / PUT / DELETE | `/api/projects/:id` | Détail / modification / suppression |
| GET | `/api/projects/:id/stats` | Statistiques du projet |
| GET | `/api/projects/:id/activity` | Activité du projet |
| GET / POST | `/api/projects/:id/tasks` | Tâches du projet (`?q=&assigneeId=&priority=&tag=`) / création |
| GET | `/api/tasks/mine` | Tâches assignées à l'utilisateur |
| GET / PUT / DELETE | `/api/tasks/:id` | Détail / modification / suppression |
| PATCH | `/api/tasks/:id/move` | Déplacement Kanban `{status, index}` |
| POST | `/api/tasks/:id/comments` | Ajouter un commentaire |
| DELETE | `/api/tasks/:id/comments/:commentId` | Supprimer un commentaire |

Exemple :

```bash
TOKEN=$(curl -s -X POST localhost:3000/api/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"alice@acme.test","password":"TaskFlow2026!"}' | sed 's/.*"token":"\([^"]*\)".*/\1/')
curl -s localhost:3000/api/projects -H "Authorization: Bearer $TOKEN"
```

---

## 7. Arborescence

```
.
├── compose.yml            # cluster MongoDB (9 mongod, 2 mongos, init) + application
├── Dockerfile             # image de l'application
├── .env.example           # configuration par défaut (surchargée par .env s'il existe)
├── package.json / package-lock.json
├── mongo/scripts/
│   ├── init-cluster.js        # initialisation automatique : replica sets, shards, clés de sharding
│   ├── status-replication.js  # démonstration : copies des données sur chaque nœud
│   ├── status-sharding.js     # démonstration : répartition entre les shards, ciblage des requêtes
│   └── probe.js               # sonde de disponibilité pour les tests de panne
├── src/
│   ├── server.js          # point d'entrée Express
│   ├── config.js          # lecture de la configuration (variables d'environnement)
│   ├── db.js              # connexion MongoDB avec tentatives
│   ├── models.js          # schémas Mongoose + index + clés de shard
│   ├── lib.js             # authentification, isolation multi-entreprise, utilitaires
│   ├── seed.js            # données de démonstration + fixtures (entreprises générées)
│   └── routes/            # auth, company, users, projects, tasks
├── public/                # front-end (index.html, app.js, style.css)
├── scripts/
│   ├── test_api.py        # tests fonctionnels + sonde HTTP de disponibilité
│   └── generate_pdf.py    # génération des PDF de la documentation
└── docs/
    ├── SPECIFICATION_TECHNIQUE_PARTIE2.md / .pdf   # architecture des serveurs, flux réseaux, clé de sharding
    ├── ANALYSE_RESULTATS.md / .pdf                 # observations des tests de réplication, sharding et panne
    ├── SPECIFICATION_TECHNIQUE.md / .pdf           # partie I : modèle de données, sécurité
    └── SPECIFICATION_FONCTIONNELLE.md / .pdf
```
