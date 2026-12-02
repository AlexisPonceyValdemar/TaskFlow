// =====================================================================
//  Sonde de disponibilité pour le TEST DE PANNE
//  docker compose exec mongos1 mongosh --quiet --file probe.js
//
//  Toutes les 500 ms, via mongos (même chemin que l'application) :
//    - une écriture (w: majority) puis une lecture sur CHAQUE shard
//  Affiche les erreurs et mesure la durée d'indisponibilité en écriture
//  pendant l'élection d'un nouveau PRIMARY. Durée : PROBE_SECONDS (90 s par défaut).
//  Les documents de test sont écrits dans taskflow_probe (base séparée).
// =====================================================================

const DURATION_S = Number(process.env.PROBE_SECONDS || 90);
const INTERVAL_MS = 500;

const probeDb = db.getSiblingDB('taskflow_probe');
const admin = db.getSiblingDB('admin');
const coll = probeDb.getCollection('heartbeat');

// Collection shardée sur { shard: 1 } avec un chunk par shard : on sonde chaque shard séparément
const shards = db.getSiblingDB('config').shards.find().toArray().map((s) => s._id).sort();
function quiet(command) {
  try {
    const res = admin.runCommand(command);
    return res;
  } catch (e) {
    return null; // déjà configuré (split existant, chunk déjà en place…)
  }
}
quiet({ shardCollection: 'taskflow_probe.heartbeat', key: { shard: 1 } });
for (let i = 1; i < shards.length; i++) quiet({ split: 'taskflow_probe.heartbeat', middle: { shard: shards[i] } });
for (const s of shards) quiet({ moveChunk: 'taskflow_probe.heartbeat', find: { shard: s }, to: s, _waitForDelete: true });

const ts = () => new Date().toISOString().slice(11, 23);
const state = Object.fromEntries(shards.map((s) => [s, { downSince: null, outages: [], maxLatency: 0 }]));

print(`[${ts()}] sonde démarrée sur ${shards.join(', ')} pour ${DURATION_S}s — arrêtez un PRIMARY maintenant`);
const end = Date.now() + DURATION_S * 1000;
let seq = 0;
while (Date.now() < end) {
  seq++;
  for (const s of shards) {
    const st = state[s];
    const t0 = Date.now();
    try {
      const w = coll.insertOne({ shard: s, seq, at: new Date() }, { writeConcern: { w: 'majority', wtimeout: 5000 } });
      // La clé de shard { shard } est dans le filtre : lecture ciblée sur ce seul shard
      // (un filtre sur _id seul serait diffusé à TOUS les shards et attendrait le shard en panne)
      const r = coll.findOne({ shard: s, _id: w.insertedId });
      if (!r) throw new Error('lecture vide');
      const latency = Date.now() - t0;
      st.maxLatency = Math.max(st.maxLatency, latency);
      if (latency > 1000) print(`[${ts()}] ${s} ⚠ opération réussie mais lente : ${(latency / 1000).toFixed(1)} s (débutée à ${new Date(t0).toISOString().slice(11, 23)})`);
      if (st.downSince) {
        const d = (Date.now() - st.downSince) / 1000;
        st.outages.push(d);
        print(`[${ts()}] ${s} ✔ RÉTABLI — écritures indisponibles pendant ${d.toFixed(1)} s`);
        st.downSince = null;
      } else if (seq % 20 === 0) {
        print(`[${ts()}] ${s} ok (${latency} ms)`);
      }
    } catch (e) {
      if (!st.downSince) {
        st.downSince = t0;
        print(`[${ts()}] ${s} ✖ ÉCHEC après ${((Date.now() - t0) / 1000).toFixed(1)} s : ${e.codeName || ''} ${e.message.split('\n')[0]}`);
      }
    }
  }
  sleep(INTERVAL_MS);
}

print(`\n[${ts()}] fin de la sonde`);
console.table(shards.map((s) => ({
  shard: s,
  coupures: state[s].outages.length,
  'durée(s)': state[s].outages.map((d) => d.toFixed(1)).join(', ') || '—',
  'latence max (ms)': state[s].maxLatency,
  'en cours': state[s].downSince ? 'OUI' : 'non',
})));
