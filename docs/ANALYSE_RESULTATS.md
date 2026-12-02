# TaskFlow — Analyse des résultats : réplication, sharding, pannes

## 1. Conditions de test

| Élément | Valeur |
|---|---|
| Machine | Windows 11, Docker Desktop 28.4 (VM : 12 vCPU, 7,3 Go de RAM) |
| MongoDB | 7.0.48 : 3 config servers, 2 shards × 3 nœuds, 2 `mongos` |
| Jeu de données | Fixtures automatiques : 42 entreprises, 201 utilisateurs, 128 projets, 2 405 tâches, 2 395 entrées d'activité |
| Démarrage | `docker compose up -d --build` depuis des volumes vides : application opérationnelle en **59 s**, aucune commande manuelle |

**Outils** (fournis dans le dépôt, procédure dans le README) :

- `status-replication.js` : état des membres de chaque replica set et nombre de documents lu **directement sur chaque nœud**.
- `status-sharding.js` : répartition des documents et des chunks par shard, localisation de chaque entreprise, `explain` des requêtes.
- `probe.js` : sonde `mongosh` passant par `mongos`. Toutes les 0,5 s, elle écrit (`w: majority`) puis relit un document **sur chaque shard**. Elle mesure les erreurs et les latences.
- `scripts/test_api.py` : 20 tests fonctionnels de l'API (`smoke`) et une sonde HTTP (`probe`) qui lit le Kanban et crée puis supprime une tâche toutes les 0,5 s **à travers l'application**, comme un utilisateur réel.

Les heures citées sont en UTC et proviennent des journaux des sondes et de MongoDB.

## 2. Fonctionnement de l'application

Les 20 tests fonctionnels passent sur le cluster :

- connexion ;
- CRUD des projets et des tâches ;
- déplacement Kanban (`bulkWrite`) ;
- commentaires ;
- statistiques (agrégations) ;
- journal d'activité ;
- inscription d'une nouvelle entreprise, puis sa suppression complète (`deleteMany` sur plusieurs shards) ;
- isolation entre entreprises (HTTP 404 pour Globex sur une tâche d'Acme).

L'interface web fonctionne à l'identique de la partie I.

**Observation.** Ces tests ont révélé un bug de la partie I, indépendant de MongoDB. La suppression d'un commentaire renvoyait une erreur 500 (variable `project` non définie dans `src/routes/tasks.js`). Il a été corrigé.

## 3. Réplication : présence de plusieurs copies

Nombre de documents lus **directement sur chaque nœud**, sans passer par `mongos` :

| Replica set | Nœud | État | Documents (`taskflow.tasks`) |
|---|---|---|---|
| shard1RS | shard1a | SECONDARY | 1 145 |
| | shard1b | PRIMARY | 1 145 |
| | shard1c | SECONDARY | 1 145 |
| shard2RS | shard2a | PRIMARY | 1 260 |
| | shard2b | SECONDARY | 1 260 |
| | shard2c | SECONDARY | 1 260 |
| cfgRS | cfg1 / cfg2 / cfg3 | S / P / S | 12 / 12 / 12 (`config.chunks`) |

**Analyse :**

- Chaque document existe en **3 exemplaires**, sur 3 serveurs distincts. Les 3 nœuds d'un shard sont strictement identiques : la réplication par oplog est complète.
- Les deux shards contiennent des données **différentes** (1 145 et 1 260 tâches, total 2 405) : la réplication copie les données à l'intérieur d'un shard, le sharding les partage entre les shards. Les deux mécanismes se combinent.
- Le « retard » affiché pour un SECONDARY oscille entre 0 et 10 s sur un cluster inactif. Ce n'est pas un vrai retard : le PRIMARY écrit une opération vide (*no-op*) dans l'oplog toutes les 10 s, et l'écart mesuré reflète simplement la date de la dernière opération répliquée. Pendant les tests de charge, l'écart est resté à 0 s.

## 4. Sharding : répartition effective

| Collection | Clé | shard1RS | shard2RS |
|---|---|---|---|
| `tasks` | `{ companyId: "hashed", projectId: 1 }` | 1 145 (47,6 %) | 1 260 (52,4 %) |
| `projects` | `{ companyId: "hashed" }` | 60 (46,9 %) | 68 (53,1 %) |
| `activities` | `{ companyId: "hashed", createdAt: 1 }` | 1 143 (47,7 %) | 1 252 (52,3 %) |
| `companies` / `users` | non shardées | — | 42 / 201 (shard primaire) |

Entreprises par shard : **21 / 21** (premier déploiement). Acme est sur shard2RS, Globex et `fixture-001` sur shard1RS.

**Analyse :**

- **Répartition.** Elle est effective dès l'insertion, sans migration : les collections ont été shardées vides, et le préfixe haché a pré-découpé l'espace des clés entre les 2 shards. La granularité de répartition est l'**entreprise**, ce qui est voulu.
- **Variabilité d'un déploiement à l'autre.** Un second démarrage à froid a donné **25 / 17 entreprises** et **60,5 / 39,5 %** des tâches, contre 21 / 21 et 52,4 / 47,6 % au premier. Les identifiants (`ObjectId`) des entreprises sont créés à l'insertion, donc leurs hash, et le shard de chaque entreprise, changent à chaque installation. Avec seulement 42 entreprises de tailles inégales (de 34 à 80 tâches), un tel écart est statistiquement normal, comme lorsqu'on lance 42 fois une pièce. Avec des milliers de clients, la répartition tend vers 50 / 50. Le balancer de MongoDB 7 ne rééquilibre qu'au-delà d'un écart de plusieurs centaines de Mo (3 × la taille d'un chunk, 128 Mo), donc pas à ce volume de démonstration ; il le ferait en production.
- **Ciblage** (`explain`) :
    - le Kanban d'Acme `{ companyId, projectId, status }` donne `SINGLE_SHARD → shard2RS` : un seul shard est interrogé ;
    - une requête sans `companyId` (`{ priority: "urgent" }`) donne `SHARD_MERGE → shard1RS, shard2RS` : tous les shards sont interrogés.
    - Comme 100 % des requêtes de TaskFlow contiennent `companyId`, ajouter un shard augmente la capacité sans alourdir chaque requête.
- **Chunks.** À la création, chaque collection comptait 4 chunks (2 par shard). Quelques minutes plus tard, il n'en restait que 2 (1 par shard) : le journal `config.changelog` montre 6 opérations `merge`. C'est l'*AutoMerger* de MongoDB 7, qui fusionne les chunks contigus d'un même shard. La répartition des **données** n'a pas changé ; seul le découpage logique est devenu plus compact.

## 5. Tests de panne

Pendant chaque test, les deux sondes (`probe.js` via `mongos` et `test_api.py probe` via l'application) tournent en continu. La panne est provoquée environ 10 s après leur démarrage.

### 5.1 Synthèse

| Test | Action | Élection | Effet côté base (sonde mongos) | Effet côté application (sonde HTTP) |
|---|---|---|---|---|
| **A** : crash du PRIMARY d'un shard | `docker compose kill -s SIGKILL shard2c` (PRIMARY de shard2RS) | shard2b élu **10,9 s** après le kill (élection : 31 ms) | Écritures sur shard2RS **suspendues 10,0 s puis réussies** ; **0 erreur**. shard1RS non affecté (54 ms au max) | 62 cycles, **0 erreur**, un seul cycle lent (10,0 s) |
| **B** : arrêt propre du PRIMARY | `docker compose stop shard1b` (PRIMARY de shard1RS) | shard1a élu **1,2 s** après la commande (*step-up*) | 0 erreur, latence max **94 ms** | 60 cycles, 0 erreur, latence max 0,3 s |
| **C** : crash d'un routeur | `docker compose kill -s SIGKILL mongos1` | — | sonde lancée via mongos2 : 0 erreur | 52 cycles, **0 erreur**, latence max 0,9 s |
| **D** : crash du PRIMARY des config servers | `docker compose kill -s SIGKILL cfg2` | cfg1 élu **11,0 s** après le kill | 0 erreur, latence max 69 ms | 69 cycles, 0 erreur, latence max 0,3 s |
| **E** : perte de la majorité d'un shard | `docker compose stop shard1a shard1b` | aucune (1 vote sur 3) | — | voir § 5.4 |

Dans **tous** les cas, le service est revenu à la normale **sans aucune intervention**.

### 5.2 Test A : perte du PRIMARY (exigence principale du sujet)

Le test a été répété **4 fois**, en tuant à chaque fois le PRIMARY du moment de shard2RS :

| Essai | Nœud tué | Délai avant le nouveau PRIMARY | Sonde HTTP |
|---|---|---|---|
| 1 | shard2a | 11,3 s | 2 requêtes de lecture en erreur 500, puis reprise automatique |
| 2 | shard2b | 11,9 s | (sonde HTTP inutilisable : bug d'encodage du script de test) |
| 3 | shard2a | 11,2 s | 74 cycles, 0 erreur, latence max 10,5 s |
| 4 | shard2c | 10,9 s | 62 cycles, 0 erreur, latence max 10,0 s |

**Analyse :**

1. **Détection.** Elle prend environ 10 s : c'est `electionTimeoutMillis` (10 s par défaut), plus un léger décalage aléatoire qui évite que deux SECONDARY se portent candidats en même temps. L'élection proprement dite ne prend que 20 à 30 ms.
2. **Écritures mises en attente.** Pendant ces ~10 s, les écritures vers le shard ne sont pas rejetées. Le `mongos` les retient jusqu'à l'apparition du nouveau PRIMARY, puis les exécute ; `retryWrites` rejoue en plus une écriture interrompue en cours de route. Pour l'utilisateur, cela se traduit par **une action lente de ~10 s, pas par une erreur**.
3. **Aucune perte de données.** Grâce à `w: majority`, toute écriture acquittée était déjà présente sur au moins un SECONDARY, qui est devenu le nouveau PRIMARY. Après le redémarrage de l'ancien PRIMARY, les 3 nœuds affichent le même nombre de documents.
4. **Isolation des pannes.** Seules les entreprises hébergées sur le shard en panne subissent le ralentissement. L'autre shard reste à quelques dizaines de millisecondes.
5. **Essai 1.** Il s'agit de la toute première bascule après le démarrage. Deux lectures ont échoué avec `NetworkInterfaceExceededTimeLimit` : le `mongos` attendait une connexion vers l'ancien PRIMARY, dont l'adresse IP avait disparu avec le conteneur, et MongoDB classe cette erreur comme non rejouable. Lors des 3 essais suivants, aucune erreur ne s'est reproduite. L'exigence est respectée (retour automatique à la normale), mais une bascule peut, rarement, faire échouer une requête en cours ; l'utilisateur n'a alors qu'à recharger.
6. **Retour de l'ancien PRIMARY.** Il redémarre comme **SECONDARY**, rattrape les écritures manquées via l'oplog en quelques secondes, et ne reprend pas sa place, puisque les priorités sont égales. Cela évite une seconde coupure.

**Leçon sur la clé de sharding.** Dans une première version de la sonde, la relecture se faisait par `_id`, qui ne fait pas partie de la clé de shard. Le `mongos` diffusait donc cette lecture à **tous** les shards, et la panne de shard2RS bloquait aussi la sonde de shard1RS (10,2 s). En ajoutant la clé de shard au filtre, la sonde de shard1RS n'est plus du tout affectée. C'est exactement ce que garantit TaskFlow : toutes ses requêtes contiennent `companyId`.

### 5.3 Tests B, C, D

- **B : arrêt propre.** Un PRIMARY arrêté proprement (signal SIGTERM, comme lors d'une maintenance ou d'une mise à jour) se retire de lui-même (*step-down*) et demande à un SECONDARY à jour de prendre le relais (*step-up*). L'élection a lieu en ~1 s, sans attendre le délai de 10 s. La bascule est **imperceptible** (94 ms au maximum). Pour une maintenance, on fait donc toujours un arrêt propre, ou un `rs.stepDown()`.
- **C : routeur.** Le pilote Node.js connaît les deux `mongos` (URI). Il cesse d'utiliser celui qui ne répond plus et passe tout le trafic par l'autre. Aucune erreur n'a été observée : le second `mongos` élimine le point unique de défaillance d'un routeur seul.
- **D : config servers.** Le cluster a mis 11 s à élire un nouveau PRIMARY de `cfgRS`, mais le trafic applicatif n'a rien vu, car les `mongos` routent à partir de leur table de routage en cache. Seules les opérations sur les métadonnées (migration de chunk, ajout de shard) auraient été retardées.

### 5.4 Test E : perte de la majorité d'un shard

Deux des trois nœuds de shard1RS ont été arrêtés. Le nœud restant (shard1c) reste SECONDARY : avec 1 vote sur 3, il ne peut pas devenir PRIMARY.

| Requête (entreprise `fixture-001`, hébergée sur shard1RS) | Résultat |
|---|---|
| `GET /api/projects` | 200 en 0,0 s |
| `GET /api/projects/:id/tasks` (Kanban) | 200 en 0,1 s |
| `POST /api/projects/:id/tasks` (création) | **500 après 18,0 s** (« *Could not find host matching read preference primary for set shard1RS* ») |
| Même parcours pour Acme (shard2RS) | lecture 200, écriture 201 en 0,6 s : **aucun impact** |

**Analyse :**

- C'est le comportement voulu. Sans majorité, MongoDB **refuse d'élire** un PRIMARY, ce qui empêche deux PRIMARY d'accepter des écritures contradictoires de part et d'autre d'une coupure réseau (*split-brain*). Le shard passe en **lecture seule** : grâce à `readPreference=primaryPreferred`, les utilisateurs concernés peuvent encore consulter leurs tableaux, mais pas les modifier.
- La panne reste **cantonnée** aux entreprises de ce shard : la moitié des clients ne voit rien.
- Au redémarrage des deux nœuds, un PRIMARY a été élu automatiquement et les écritures ont repris, toujours sans intervention.
- **Point d'amélioration.** L'écriture n'échoue qu'au bout de ~18 s, et lors d'un premier essai, un parcours complet (connexion + requêtes) a dépassé le délai de 60 s du client de test. Fixer un délai maximal côté application (option `timeoutMS` du pilote, ou `maxTimeMS` par requête) permettrait de renvoyer plus vite une erreur explicite (« service temporairement en lecture seule »).

## 6. Conclusion

| Exigence du sujet | Démontré par | Résultat |
|---|---|---|
| L'application fonctionne sur la nouvelle infrastructure | 20 tests fonctionnels + interface web | ✔ |
| Plusieurs copies des données (réplication) | Comptage direct sur chaque nœud | ✔ 3 copies identiques par shard |
| Répartition effective entre les shards | `$collStats` par shard, `explain` | ✔ 48 / 52 % puis 40 / 60 % selon le déploiement, requêtes ciblées sur un seul shard |
| Retour automatique à la normale après la perte du PRIMARY | Tests A (×4), B, D | ✔ ~10 s d'écritures retardées en cas de crash, ~1 s en cas d'arrêt propre, 0 perte de données |
| Initialisation entièrement automatisée | `docker compose up -d --build` à froid | ✔ 59 s, aucune commande manuelle |

Le délai de ~10 s en cas de crash est le principal levier d'amélioration. On pourrait réduire `electionTimeoutMillis` (5 s, par exemple), au prix d'un risque accru d'élections inutiles en cas de simple latence réseau. Sur un réseau local fiable, c'est un compromis raisonnable ; nous avons conservé la valeur par défaut de MongoDB, plus prudente.
