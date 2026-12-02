# TaskFlow — Spécification technique : architecture distribuée (Partie II)

## 1. Objectifs

TaskFlow devient une *scale-up* : l'architecture MongoDB doit répondre à deux besoins, **sans modifier les fonctionnalités** de l'application.

| Besoin | Réponse technique |
|---|---|
| **Haute disponibilité** : le service continue en cas de panne d'un serveur | Chaque groupe de données est un **replica set de 3 nœuds** ; élection automatique d'un nouveau PRIMARY ; 2 routeurs `mongos` |
| **Montée en charge** : accueillir davantage d'entreprises et d'utilisateurs | Données réparties sur **2 shards** (extensible à N) ; requêtes routées par `mongos` vers le seul shard concerné |

Le code applicatif n'a pas été réécrit : seule la chaîne de connexion change (`MONGODB_URI` pointe vers les `mongos`). Trois ajustements mineurs ont été faits dans le code : l'option `shardKey` des schémas Mongoose (ciblage des écritures), un générateur de fixtures (§ 9) et la correction d'un bug de la partie I (suppression d'un commentaire).

## 2. Vue d'ensemble

```
                    Navigateur (SPA)
                          │ HTTP + WebSocket, TCP 3000 (seul port publié)
 ═════════════════════════╪═══════════════════════════  réseau « front »
                  ┌───────┴────────┐
                  │ app (Node.js)  │
                  └───────┬────────┘
 ═════════════════════════╪═══════════════════════════  réseau « mongo-cluster »
                          │ protocole MongoDB, TCP 27017   (internal : aucun
              ┌───────────┴───────────┐                   accès extérieur)
        ┌─────┴─────┐           ┌─────┴─────┐
        │  mongos1  │           │  mongos2  │   routeurs (sans données)
        └─────┬─────┘           └─────┬─────┘
              ├───────────────────────┴──── métadonnées, TCP 27019 ───┐
              │                                ┌──────────────────────┴─┐
              │                                │ cfgRS : cfg1 cfg2 cfg3 │
              │ requêtes routées, TCP 27018    └────────────────────────┘
      ┌───────┴────────────────────┐
┌─────┴────────────────────┐ ┌─────┴────────────────────┐
│ shard1RS                 │ │ shard2RS                 │
│ shard1a shard1b shard1c  │ │ shard2a shard2b shard2c  │
│ PRIMARY + 2 SECONDARY    │ │ PRIMARY + 2 SECONDARY    │
└──────────────────────────┘ └──────────────────────────┘
       ◄── migrations de chunks (balancer), TCP 27018 ──►

 mongo-init (one-shot) : initialise les 3 replica sets,
                         ajoute les shards, shard les collections
```

**13 conteneurs** au total : 9 `mongod` (3 config + 2 × 3 shard), 2 `mongos`, 1 conteneur d'initialisation, 1 application, sur 2 réseaux Docker.

## 3. Inventaire des serveurs

| Service | Rôle | Replica set | Port | Volume | Image |
|---|---|---|---|---|---|
| `cfg1`, `cfg2`, `cfg3` | Config servers : métadonnées du cluster (liste des shards, chunks, table de routage) | `cfgRS` | 27019 | `cfgN-data` → `/data/configdb` | `mongo:7.0` |
| `shard1a`, `shard1b`, `shard1c` | Shard n° 1 : données métier | `shard1RS` | 27018 | `shard1x-data` → `/data/db` | `mongo:7.0` |
| `shard2a`, `shard2b`, `shard2c` | Shard n° 2 : données métier | `shard2RS` | 27018 | `shard2x-data` → `/data/db` | `mongo:7.0` |
| `mongos1`, `mongos2` | Routeurs : point d'entrée unique de l'application | — | 27017 | aucun (sans état) | `mongo:7.0` |
| `mongo-init` | Initialisation automatique du cluster, puis s'arrête (code 0) | — | — | — | `mongo:7.0` |
| `app` | API REST + WebSocket + front-end | — | 3000 (publié) | — | build local (`node:22-alpine`) |

Paramètres communs des `mongod` : `--bind_ip_all` (écoute sur le réseau interne), `--wiredTigerCacheSizeGB 0.25` (9 `mongod` partagent la même machine de démonstration ; en production chaque nœud aurait sa propre machine et la valeur par défaut, 50 % de la RAM). Consommation mesurée de l'ensemble : **≈ 2,3 Go de RAM**.

Chaque replica set est en topologie **PSS** (1 PRIMARY + 2 SECONDARY porteurs de données), sans arbitre : on obtient 3 copies réelles des données, et la majorité (2 sur 3) reste atteignable après la perte d'un nœud, ce qui permet à la fois l'élection et les écritures `w: majority`. Un arbitre aurait économisé un nœud mais ne porte pas de données, et MongoDB déconseille les arbitres avec `w: majority`.

## 4. Flux réseaux

### 4.1 Réseaux Docker

| Réseau | Type | Membres | Rôle |
|---|---|---|---|
| `front` | bridge | `app` | Exposition de l'application : seul le port **3000** est publié sur l'hôte |
| `mongo-cluster` | bridge **`internal: true`** | tous les `mongod`, `mongos`, `mongo-init`, `app` | Trafic du cluster. Aucun port publié, aucune sortie vers Internet : la base n'est joignable que depuis les conteneurs |

La résolution des noms (`shard1a`, `cfg2`…) est assurée par le DNS interne de Docker. Les membres des replica sets sont déclarés par **nom d'hôte** et non par IP : un conteneur recréé change d'IP mais garde son nom.

### 4.2 Matrice des flux

| # | Source | Destination | Port | Nature du flux |
|---|---|---|---|---|
| 1 | Navigateur | `app` | TCP 3000 | HTTP (API REST JSON, fichiers statiques) et WebSocket `/ws` (Kanban temps réel) |
| 2 | `app` | `mongos1`, `mongos2` | TCP 27017 | Protocole MongoDB : toutes les requêtes de l'application. Le pilote répartit les connexions entre les 2 routeurs et bascule si l'un tombe |
| 3 | `mongos` | `cfg1-3` (`cfgRS`) | TCP 27019 | Lecture de la table de routage (mise en cache dans le `mongos`), clés de signature du temps de cluster |
| 4 | `mongos` | `shard1*`, `shard2*` | TCP 27018 | Requêtes routées vers le PRIMARY (écritures, lectures) ou un SECONDARY (lectures `primaryPreferred` si le PRIMARY est indisponible) |
| 5 | Membres d'un replica set | Autres membres du même RS | TCP 27018 / 27019 | **Heartbeats** toutes les 2 s (détection de panne) ; **réplication** : chaque SECONDARY tire l'oplog de sa source de synchronisation ; votes lors des élections |
| 6 | Shards | `cfgRS` | TCP 27019 | Métadonnées de filtrage (quels chunks le shard possède), validation des migrations |
| 7 | Shard donneur ↔ shard receveur | — | TCP 27018 | Migration de chunks par le balancer (le receveur copie les documents du donneur) |
| 8 | `mongo-init` | tous les `mongod` et `mongos` | 27017-27019 | Une seule fois au démarrage : `replSetInitiate`, `addShard`, `shardCollection` |
| 9 | Docker (healthcheck) | chaque conteneur, en local | — | `mongosh --eval ping` / `wget /api/health` : conditionne l'ordre de démarrage |

### 4.3 Parcours d'une requête : affichage du Kanban d'Acme

1. Le navigateur appelle `GET /api/projects/:id/tasks` (flux 1).
2. L'application exécute `Task.find({ companyId, projectId })` sur un `mongos` (flux 2).
3. Le `mongos` calcule le hash de `companyId`, consulte sa table de routage en cache et identifie **un seul chunk**, donc un seul shard (pas d'accès aux config servers tant que le cache est valide).
4. Il envoie la requête au PRIMARY de ce shard uniquement (flux 4) et renvoie le résultat.

Vérification (`explain`) : la requête Kanban est `SINGLE_SHARD`, alors qu'une requête sans `companyId` serait `SHARD_MERGE` (interrogation de tous les shards).

## 5. Réplication

| Paramètre | Valeur | Effet |
|---|---|---|
| Membres par replica set | 3 (PSS) | 3 copies des données ; tolère la perte d'1 nœud |
| Priorités | égales (1) | Après une panne, l'ancien PRIMARY revient comme SECONDARY : pas de seconde bascule inutile |
| `electionTimeoutMillis` | 10 000 (défaut) | Un SECONDARY déclenche une élection après 10 s sans nouvelles du PRIMARY |
| `heartbeatIntervalMillis` | 2 000 (défaut) | Fréquence de surveillance mutuelle des membres |
| Écritures (`w=majority`) | dans l'URI | Une écriture n'est acquittée qu'une fois présente sur 2 nœuds sur 3 : elle **survit** à la perte du PRIMARY (pas de rollback) |
| `retryWrites=true` / `retryReads=true` | dans l'URI | Une opération interrompue par une bascule est rejouée une fois, de façon idempotente |
| `readPreference=primaryPreferred` | dans l'URI | Lecture sur le PRIMARY (cohérence forte) ; si aucun PRIMARY n'est disponible, lecture sur un SECONDARY : l'application reste **consultable** pendant une élection ou une perte de majorité |

Déroulé d'une panne du PRIMARY :

1. Le PRIMARY ne répond plus aux heartbeats.
2. Au bout de `electionTimeoutMillis`, un SECONDARY à jour se porte candidat et obtient la majorité des votes (2 sur 3). L'élection elle-même dure quelques dizaines de millisecondes.
3. Les `mongos` détectent le nouveau PRIMARY et y routent les écritures. Les écritures arrivées entre-temps ont été mises en attente, pas rejetées.
4. Au redémarrage, l'ancien PRIMARY rejoint le replica set comme SECONDARY et rattrape son retard via l'oplog.

Aucune intervention manuelle n'est nécessaire. Mesures : voir `ANALYSE_RESULTATS.md`.

## 6. Sharding et choix de la clé

### 6.1 Collections shardées

| Collection | Clé de sharding | Volume attendu |
|---|---|---|
| `tasks` | `{ companyId: "hashed", projectId: 1 }` | Le plus fort (des milliers de tâches par entreprise, commentaires imbriqués) |
| `activities` | `{ companyId: "hashed", createdAt: 1 }` | Fort en écriture (une entrée par action) |
| `projects` | `{ companyId: "hashed" }` | Modéré |
| `users`, `companies` | **non shardées** | Faible ; stockées sur le *shard primaire* de la base |

### 6.2 Critères d'une bonne clé de sharding

| Critère | Question | `companyId` (haché) + `projectId` |
|---|---|---|
| **Isolation des requêtes** | Les requêtes contiennent-elles la clé ? | **Oui, 100 %** : l'isolation multi-entreprise (partie I) impose `companyId` dans *toutes* les requêtes via `req.tenant()`. Le Kanban filtre en plus sur `projectId` : ciblage d'un seul chunk |
| **Cardinalité** | Assez de valeurs distinctes pour découper finement ? | Une valeur par entreprise, qui croît avec le nombre de clients ; le suffixe `projectId` permet de découper les données d'une même entreprise |
| **Fréquence** | Une valeur est-elle sur-représentée ? | Un gros client peut peser beaucoup plus que les autres : sans `projectId`, son chunk serait indivisible (*jumbo chunk*). Avec `projectId`, il peut être découpé et réparti par projet |
| **Monotonie** | Les nouvelles valeurs sont-elles toujours croissantes ? | Un `ObjectId` commence par un horodatage, il est donc **croissant**. Une clé `companyId` à intervalles enverrait toutes les nouvelles entreprises sur le dernier chunk (point chaud). **Le hachage supprime ce problème** |
| **Immuabilité** | La valeur change-t-elle ? | Non : une tâche ne change jamais d'entreprise ni de projet, donc la clé n'est jamais modifiée |
| **Isolation multi-tenant** | Les données d'un client sont-elles regroupées ? | Oui : toutes les tâches d'une entreprise sont sur le même shard (sauf découpage d'un très gros client). Une panne de shard ne touche qu'une partie des clients |

Le hachage a une contrepartie : on ne peut plus cibler une *plage* de `companyId` (requêtes `$gt` / `$lt`). TaskFlow n'en fait jamais, puisque toutes ses requêtes sont des égalités sur `companyId`.

### 6.3 Alternatives étudiées

| Clé | Avantage | Inconvénient | Décision |
|---|---|---|---|
| `{ _id: "hashed" }` | Répartition parfaite | Aucune requête ciblée : chaque Kanban interroge **tous** les shards (scatter-gather), le coût croît avec le nombre de shards | Rejetée |
| `{ companyId: 1 }` (intervalles) | Requêtes ciblées | `ObjectId` croissant : les nouvelles entreprises s'accumulent sur le dernier shard (point chaud) ; gros client = *jumbo chunk* | Rejetée |
| `{ companyId: 1, projectId: 1 }` (intervalles, envisagée en partie I) | Ciblée et divisible | Même problème de monotonie ; tant qu'un chunk ne dépasse pas 128 Mo, toutes les données restent sur un seul shard | Rejetée après analyse |
| `{ companyId: "hashed" }` | Répartition homogène des entreprises, requêtes ciblées | Données d'un client indivisibles | Retenue pour `projects` (peu de documents par entreprise) |
| **`{ companyId: "hashed", projectId: 1 }`** | Répartie, ciblée **et** divisible par projet | — | **Retenue pour `tasks`** |

Pour `activities`, le suffixe `createdAt` joue le même rôle que `projectId` : il permet de découper l'historique d'un gros client, et il est toujours renseigné à l'insertion (horodatage Mongoose).

### 6.4 Collections non shardées

`users` porte un index **unique sur `email`** (identifiant de connexion) et `companies` un index unique sur `slug`. Sur une collection shardée, MongoDB n'accepte un index unique que s'il commence par la clé de sharding. Sharder ces collections sur `companyId` rendrait donc impossible la garantie d'unicité globale de l'e-mail. Leur volume étant faible (quelques centaines d'octets par utilisateur), elles restent sur le **shard primaire** de la base `taskflow`, choisi par MongoDB à la création. Le script `status-sharding.js` l'affiche.

### 6.5 Pré-découpage et répartition

Les collections sont shardées **vides**, par `mongo-init`, avant le démarrage de l'application. Avec une clé à préfixe haché, MongoDB découpe d'emblée l'espace des hash en chunks et les répartit sur les shards : la répartition est donc effective dès la première insertion, sans attendre que le balancer migre des données. Le balancer reste actif pour les futurs déséquilibres (ajout d'un 3ᵉ shard, par exemple).

### 6.6 Côté application

Le schéma Mongoose de `tasks` déclare `shardKey: { companyId: 1, projectId: 1 }` (et `{ companyId: 1 }` pour `projects`). Mongoose ajoute alors ces champs au filtre des `save()` et `deleteOne()` : chaque mise à jour d'une tâche est **ciblée sur un seul shard** au lieu d'être diffusée à tous. C'est la seule modification du modèle ; les requêtes, routes et index sont inchangés, car ils commençaient déjà par `companyId` depuis la partie I.

## 7. Routeurs mongos

L'application ne connaît que les routeurs, jamais les shards :

```dotenv
MONGODB_URI=mongodb://mongos1:27017,mongos2:27017/taskflow?readPreference=primaryPreferred&w=majority&retryWrites=true&retryReads=true
```

Les `mongos` sont **sans état** : leurs informations viennent des config servers et sont mises en cache. Deux instances suppriment le point unique de défaillance. Le pilote Node.js surveille les deux, répartit les connexions et cesse d'utiliser un routeur qui ne répond plus. On peut en ajouter sans aucune autre modification que l'URI.

## 8. Config servers

`cfgRS` (3 nœuds, `--configsvr`) stocke la base `config` : la liste des shards, les collections shardées et leur clé, les chunks et leur shard propriétaire, ainsi que l'état du balancer. C'est un replica set pour la même raison que les shards : sans config servers, le cluster ne peut plus modifier ses métadonnées (ajout de shard, migration). Les `mongos` gardent toutefois la table de routage en cache, ce qui permet aux opérations CRUD de continuer pendant une élection des config servers.

## 9. Automatisation du démarrage

Une seule commande, sans aucune intervention : `docker compose up -d --build`.

```
1. cfg1-3, shard1a-c, shard2a-c démarrent        → healthcheck « ping » OK
2. mongos1, mongos2 démarrent                     (attendent les config servers)
3. mongo-init  (mongo/scripts/init-cluster.js)
     a. replSetInitiate cfgRS  (configsvr: true)  → attend l'élection d'un PRIMARY
     b. replSetInitiate shard1RS                  → attend l'élection d'un PRIMARY
     c. replSetInitiate shard2RS                  → attend l'élection d'un PRIMARY
     d. addShard shard1RS, shard2RS               (via mongos1)
     e. enableSharding taskflow + shardCollection tasks / projects / activities
     f. vérifie que les 2 mongos voient les 2 shards → exit 0
4. app démarre (condition : mongo-init terminé avec succès ET mongos sains)
     a. connexion aux mongos (30 tentatives × 2 s)
     b. création des index (Mongoose autoIndex)
     c. fixtures : 2 entreprises de démonstration + 40 entreprises générées
```

- **Idempotence** : chaque étape vérifie l'état avant d'agir (replica set déjà initialisé ? shard déjà ajouté ?). Un `docker compose up` sur un cluster existant relance `mongo-init`, qui constate que tout est en place et se termine en moins d'une seconde.
- **Portabilité** : le script d'initialisation est en JavaScript `mongosh`, pas en shell. Il fonctionne quel que soit l'OS de l'hôte, y compris avec des fins de ligne Windows (CRLF), qui casseraient un script bash monté dans un conteneur Linux.
- **Fixtures** : `SEED_FIXTURE_COMPANIES=40` génère 40 entreprises (3 à 6 utilisateurs, 2 à 4 projets, 15 à 35 tâches par projet, soit environ 2 400 tâches au total). Le générateur pseudo-aléatoire utilise une graine fixe, donc le *contenu* est reproductible. Les `ObjectId`, eux, sont créés à l'insertion : le shard de chaque entreprise, et donc la proportion exacte entre les shards, varie d'une installation à l'autre (observé : 21/21 puis 25/17 entreprises). Ce volume suffit à rendre la répartition visible. Les comptes générés (`user1@fixture-001.test`, …) utilisent le même mot de passe que les comptes de démonstration.
- Durée mesurée d'un démarrage à froid (images déjà téléchargées) : **≈ 1 minute** jusqu'à l'application opérationnelle.

## 10. Tolérance aux pannes

| Composant perdu | Conséquence | Reprise |
|---|---|---|
| 1 SECONDARY d'un shard | Aucune | Automatique au redémarrage (rattrapage via l'oplog) |
| PRIMARY d'un shard (crash) | Écritures de ce shard suspendues ≈ 10 s, puis reprises ; lectures continues | Élection automatique |
| PRIMARY d'un shard (arrêt propre) | Imperceptible : le PRIMARY se retire et déclenche l'élection immédiatement | Automatique |
| 1 `mongos` | Aucune : le pilote utilise l'autre | — |
| PRIMARY des config servers | Aucune sur le CRUD ; métadonnées figées ≈ 10 s | Élection automatique |
| 2 nœuds d'un même shard | Pas de majorité, donc pas de PRIMARY : ce shard passe en **lecture seule** ; les autres shards ne sont pas touchés | Dès qu'un nœud revient |
| Le shard primaire (`users`) en lecture seule | Nouvelle connexion impossible (la connexion écrit `lastLoginAt`) ; navigation possible avec une session déjà ouverte (déduit du code, non mesuré) | Dès qu'un nœud revient |
| L'hôte Docker | Tout le service | En production : 1 nœud par machine ou par zone de disponibilité |

## 11. Sécurité

- La base n'est **pas exposée** : aucun port MongoDB publié, réseau `mongo-cluster` en `internal: true`. Seul le port 3000 de l'application est accessible.
- Les principes de la partie I restent valables (JWT, bcrypt, isolation par `companyId`, utilisateur non root dans le conteneur `app`).
- **Limite assumée** : l'authentification interne du cluster (`--keyFile` ou certificats x.509 entre nœuds) et les comptes MongoDB ne sont pas activés, afin de garder un démarrage entièrement automatique et reproductible pour la démonstration. En production, on ajouterait un *keyFile* partagé (ou x.509), un compte applicatif aux droits limités à la base `taskflow`, et TLS sur toutes les connexions.

## 12. Limites et évolutions

| Limite | Évolution proposée |
|---|---|
| Tous les nœuds tournent sur une même machine : la redondance est logique, pas physique | Un nœud de chaque replica set par machine ou par zone de disponibilité (ex. 3 zones) |
| `users` et `companies` sur un seul shard : chaque requête authentifiée dépend de ce shard | Sharder `users` sur `{ email: 1 }` (compatible avec l'index unique) ; mettre en cache le profil utilisateur côté application |
| Pas de sauvegarde | Sauvegardes cohérentes du cluster (`mongodump` sur un SECONDARY dédié, ou snapshots de volumes coordonnés) |
| Pas de supervision | Exporter les métriques (`serverStatus`, `rs.status()`) vers Prometheus/Grafana ; alertes sur le retard de réplication et l'absence de PRIMARY |
| Une seule instance `app` | L'API est sans état (JWT) : plusieurs instances derrière un répartiteur de charge sont possibles, avec un bus de messages (Redis, par ex.) pour diffuser les événements WebSocket entre instances |
| Localisation des données | *Zone sharding* : épingler les entreprises d'une région (ex. UE) sur des shards situés dans cette région (RGPD) |
