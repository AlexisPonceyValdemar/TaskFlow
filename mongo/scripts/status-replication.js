// =====================================================================
//  Démonstration de la RÉPLICATION
//  docker compose exec mongos1 mongosh --quiet --file status-replication.js
//
//  Pour chaque replica set : rôle de chaque membre (PRIMARY / SECONDARY),
//  retard de réplication, et nombre de documents lu DIRECTEMENT sur chaque
//  nœud → les 3 nœuds d'un shard contiennent la même copie des données.
// =====================================================================

const SETS = [
  { name: 'cfgRS', hosts: ['cfg1:27019', 'cfg2:27019', 'cfg3:27019'], count: { db: 'config', coll: 'chunks' } },
  { name: 'shard1RS', hosts: ['shard1a:27018', 'shard1b:27018', 'shard1c:27018'], count: { db: 'taskflow', coll: 'tasks' } },
  { name: 'shard2RS', hosts: ['shard2a:27018', 'shard2b:27018', 'shard2c:27018'], count: { db: 'taskflow', coll: 'tasks' } },
];

function direct(host) {
  const conn = new Mongo(`mongodb://${host}/?directConnection=true&serverSelectionTimeoutMS=2000&readPreference=secondaryPreferred`);
  return conn;
}

for (const set of SETS) {
  print(`\n━━━ Replica set ${set.name} ━━━`);
  let status = null;
  for (const h of set.hosts) {
    try {
      const st = direct(h).getDB('admin').runCommand({ replSetGetStatus: 1 });
      status = st;
      break;
    } catch (e) {
      /* nœud arrêté : on essaie le suivant */
    }
  }
  if (!status) {
    print('  aucun membre joignable');
    continue;
  }
  const primary = status.members.find((m) => m.stateStr === 'PRIMARY');
  const rows = [];
  for (const m of status.members) {
    let docs = '—';
    if (m.health === 1) {
      try {
        const n = direct(m.name).getDB(set.count.db).getCollection(set.count.coll).countDocuments({});
        docs = n;
      } catch (e) {
        docs = 'injoignable';
      }
    }
    const lag = primary && m.optimeDate && primary.optimeDate ? `${(primary.optimeDate - m.optimeDate) / 1000}s` : '—';
    rows.push({
      membre: m.name,
      etat: m.health === 1 ? m.stateStr : 'HORS LIGNE',
      retard: m.stateStr === 'SECONDARY' ? lag : '',
      [`${set.count.db}.${set.count.coll}`]: docs,
    });
  }
  console.table(rows);
}
