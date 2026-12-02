// =====================================================================
//  Démonstration du SHARDING
//  docker compose exec mongos1 mongosh --quiet --file status-sharding.js
//
//  - shards du cluster et collections shardées (clé de sharding)
//  - répartition des documents et des chunks par shard
//  - preuve du ciblage : une requête filtrée par companyId ne touche qu'un shard
// =====================================================================

const config = db.getSiblingDB('config');
const app = db.getSiblingDB('taskflow');

print('\n━━━ Shards du cluster ━━━');
console.table(config.shards.find().toArray().map((s) => ({ shard: s._id, hote: s.host, etat: s.state === 1 ? 'actif' : s.state })));

print('━━━ Collections shardées ━━━');
const colls = config.collections.find({ _id: /^taskflow\./ }).toArray();
console.table(colls.map((c) => ({ collection: c._id, cle: JSON.stringify(c.key) })));

print('━━━ Répartition des documents et des chunks par shard ━━━');
const rows = [];
for (const c of colls) {
  const name = c._id.split('.')[1];
  const perShard = app.getCollection(name).aggregate([{ $collStats: { count: {} } }]).toArray();
  const chunks = config.chunks.aggregate([{ $match: { uuid: c.uuid } }, { $group: { _id: '$shard', n: { $sum: 1 } } }]).toArray();
  const total = perShard.reduce((s, x) => s + x.count, 0);
  for (const s of perShard.sort((a, b) => a.shard.localeCompare(b.shard))) {
    rows.push({
      collection: name,
      shard: s.shard,
      documents: s.count,
      part: total ? `${((100 * s.count) / total).toFixed(1)} %` : '—',
      chunks: (chunks.find((x) => x._id === s.shard) || { n: 0 }).n,
    });
  }
}
console.table(rows);

print('━━━ Collections non shardées (stockées sur le shard primaire de la base) ━━━');
const dbInfo = config.databases.findOne({ _id: 'taskflow' });
console.table(['companies', 'users'].map((n) => ({ collection: n, documents: app.getCollection(n).countDocuments(), shard: dbInfo.primary })));

print('━━━ Localisation des entreprises (tâches par shard) ━━━');
const companies = app.companies.find({}, { name: 1, slug: 1 }).sort({ slug: 1 }).toArray();
const byCompany = [];
for (const co of companies) {
  // explain() indique quel(s) shard(s) mongos interroge pour les tâches de cette entreprise
  const explain = app.tasks.find({ companyId: co._id }).explain('queryPlanner');
  const shards = (explain.queryPlanner.winningPlan.shards || []).map((x) => x.shardName);
  byCompany.push({ entreprise: co.name, slug: co.slug, taches: app.tasks.countDocuments({ companyId: co._id }), shard: shards.join(', ') });
}
const summary = {};
for (const r of byCompany) summary[r.shard] = (summary[r.shard] || 0) + 1;
console.table(byCompany.slice(0, 12));
print(`… ${byCompany.length} entreprises au total. Nombre d'entreprises par shard : ${JSON.stringify(summary)}`);

print('\n━━━ Ciblage des requêtes (explain) ━━━');
const acme = app.companies.findOne({ slug: 'acme-corp' });
if (acme) {
  const proj = app.projects.findOne({ companyId: acme._id });
  const kanban = app.tasks.find({ companyId: acme._id, projectId: proj._id, status: 'todo' }).explain('queryPlanner');
  const scatter = app.tasks.find({ priority: 'urgent' }).explain('queryPlanner');
  const describe = (e) => `${e.queryPlanner.winningPlan.stage} → ${(e.queryPlanner.winningPlan.shards || []).map((s) => s.shardName).join(', ')}`;
  print(`Kanban d'Acme   { companyId, projectId, status } : ${describe(kanban)}   (requête ciblée sur 1 shard)`);
  print(`Sans companyId  { priority: "urgent" }            : ${describe(scatter)}   (scatter-gather sur tous les shards)`);
}
