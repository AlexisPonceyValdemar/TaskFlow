// =====================================================================
//  Initialisation automatique du cluster MongoDB shardé de TaskFlow.
//  Exécuté par le conteneur one-shot « mongo-init » :
//    mongosh --nodb --quiet --file /scripts/init-cluster.js
//
//  Étapes (toutes idempotentes : relancer le script ne casse rien) :
//    1. Initialisation des replica sets cfgRS, shard1RS, shard2RS
//    2. Attente de l'élection d'un PRIMARY dans chacun
//    3. Ajout des deux shards au cluster via mongos
//    4. Activation du sharding sur la base et sharding des collections
// =====================================================================

const DB_NAME = 'taskflow';

const REPLICA_SETS = [
  { _id: 'cfgRS', configsvr: true, members: ['cfg1:27019', 'cfg2:27019', 'cfg3:27019'] },
  { _id: 'shard1RS', members: ['shard1a:27018', 'shard1b:27018', 'shard1c:27018'] },
  { _id: 'shard2RS', members: ['shard2a:27018', 'shard2b:27018', 'shard2c:27018'] },
];

const MONGOS = ['mongos1:27017', 'mongos2:27017'];

// Clés de sharding (justification : docs/SPECIFICATION_TECHNIQUE_PARTIE2.md §4)
const SHARDED_COLLECTIONS = [
  { ns: `${DB_NAME}.tasks`, key: { companyId: 'hashed', projectId: 1 } },
  { ns: `${DB_NAME}.projects`, key: { companyId: 'hashed' } },
  { ns: `${DB_NAME}.activities`, key: { companyId: 'hashed', createdAt: 1 } },
];

const log = (msg) => print(`[init] ${new Date().toISOString()} ${msg}`);

/** Répète fn() jusqu'à ce qu'elle renvoie une valeur « vraie » (ou lève une erreur fatale après timeout). */
function retry(label, fn, { tries = 60, delayMs = 2000 } = {}) {
  let lastErr;
  for (let i = 1; i <= tries; i++) {
    try {
      const res = fn();
      if (res) return res;
    } catch (e) {
      lastErr = e;
    }
    if (i % 5 === 0) log(`  … ${label} (essai ${i}/${tries})${lastErr ? ' : ' + lastErr.message : ''}`);
    sleep(delayMs);
  }
  throw new Error(`Échec : ${label}${lastErr ? ' — ' + lastErr.message : ''}`);
}

/** runCommand qui renvoie la réponse { ok: 0, code, errmsg } au lieu de lever une exception (comportement de mongosh). */
function cmd(db, command) {
  try {
    // Affectation explicite : mongosh attend ainsi le résultat DANS le try (sinon l'erreur lui échappe)
    const res = db.runCommand(command);
    return res;
  } catch (e) {
    return { ok: 0, code: e.code, codeName: e.codeName, errmsg: e.message };
  }
}

function connect(host) {
  return retry(`connexion à ${host}`, () => {
    const conn = new Mongo(`mongodb://${host}/?directConnection=true&serverSelectionTimeoutMS=3000`);
    return conn;
  });
}

// ---------- 1 & 2. Replica sets ----------
function initReplicaSet(rs) {
  const admin = connect(rs.members[0]).getDB('admin');
  const status = cmd(admin, { replSetGetStatus: 1 });

  if (status.ok === 1) {
    log(`${rs._id} : déjà initialisé`);
  } else if (status.code === 94 /* NotYetInitialized */) {
    const config = {
      _id: rs._id,
      members: rs.members.map((host, i) => ({ _id: i, host })),
    };
    if (rs.configsvr) config.configsvr = true;
    const res = cmd(admin, { replSetInitiate: config });
    if (res.ok !== 1) throw new Error(`replSetInitiate ${rs._id} : ${res.errmsg}`);
    log(`${rs._id} : initialisé avec ${rs.members.join(', ')}`);
  } else {
    throw new Error(`${rs._id} : statut inattendu (${status.codeName} — ${status.errmsg})`);
  }

  const primary = retry(`élection d'un PRIMARY dans ${rs._id}`, () => {
    const s = cmd(admin, { replSetGetStatus: 1 });
    const p = s.ok === 1 && s.members.find((m) => m.stateStr === 'PRIMARY');
    return p ? p.name : null;
  });
  log(`${rs._id} : PRIMARY = ${primary}`);
}

// ---------- 3 & 4. Sharding via mongos ----------
function configureSharding() {
  const admin = retry('mongos prêt', () => {
    const a = connect(MONGOS[0]).getDB('admin');
    return cmd(a, { ping: 1 }).ok === 1 && cmd(a, { listShards: 1 }).ok === 1 ? a : null;
  });

  const existing = cmd(admin, { listShards: 1 }).shards.map((s) => s._id);
  for (const rs of REPLICA_SETS.filter((r) => !r.configsvr)) {
    if (existing.includes(rs._id)) {
      log(`shard ${rs._id} : déjà présent dans le cluster`);
      continue;
    }
    retry(`ajout du shard ${rs._id}`, () => {
      const res = cmd(admin, { addShard: `${rs._id}/${rs.members.join(',')}`, name: rs._id });
      if (res.ok !== 1) throw new Error(res.errmsg);
      return true;
    });
    log(`shard ${rs._id} : ajouté au cluster`);
  }

  const enable = cmd(admin, { enableSharding: DB_NAME });
  if (enable.ok !== 1) throw new Error(`enableSharding : ${enable.errmsg}`);
  log(`base « ${DB_NAME} » : sharding activé`);

  for (const { ns, key } of SHARDED_COLLECTIONS) {
    // Collection vide + préfixe haché ⇒ MongoDB pré-découpe les chunks et les répartit sur les shards
    const res = cmd(admin, { shardCollection: ns, key });
    if (res.ok !== 1) throw new Error(`shardCollection ${ns} : ${res.errmsg}`);
    log(`collection ${ns} : shardée sur ${JSON.stringify(key)}`);
  }

  cmd(admin, { balancerStart: 1 });

  // Vérification : les deux mongos voient bien les deux shards
  for (const host of MONGOS) {
    retry(`${host} voit les 2 shards`, () => (cmd(connect(host).getDB('admin'), { listShards: 1 }).shards || []).length >= 2);
  }
}

try {
  log('démarrage de l\'initialisation du cluster');
  for (const rs of REPLICA_SETS) initReplicaSet(rs);
  configureSharding();
  log('cluster prêt ✔');
} catch (e) {
  log(`ERREUR : ${e.message}`);
  quit(1);
}
