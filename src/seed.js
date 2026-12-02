const bcrypt = require('bcryptjs');
const { Company, User, Project, Task, Activity, DEFAULT_COLUMNS } = require('./models');

const DEMO_PASSWORD = 'TaskFlow2026!';

/** Jeu de démonstration : 2 entreprises distinctes pour illustrer l'isolation. Exécuté seulement si la base est vide. */
async function seed() {
  if (await Company.estimatedDocumentCount()) return false;
  const hash = await bcrypt.hash(DEMO_PASSWORD, 10);
  const day = 86400000;

  // ---------- Acme ----------
  const acme = await Company.create({ name: 'Acme Corp', slug: 'acme-corp', plan: 'pro', settings: { defaultColumns: DEFAULT_COLUMNS } });
  const [alice, bob, chloe] = await User.create([
    { companyId: acme._id, name: 'Alice Martin', email: 'alice@acme.test', passwordHash: hash, role: 'owner', jobTitle: 'CEO' },
    { companyId: acme._id, name: 'Bob Durand', email: 'bob@acme.test', passwordHash: hash, role: 'admin', jobTitle: 'Chef de projet' },
    { companyId: acme._id, name: 'Chloé Petit', email: 'chloe@acme.test', passwordHash: hash, role: 'member', jobTitle: 'Développeuse' },
  ]);
  const site = await Project.create({
    companyId: acme._id, name: 'Refonte du site web', description: 'Nouvelle version du site vitrine et du tunnel de commande.',
    color: '#6366f1', memberIds: [alice._id, bob._id, chloe._id], columns: DEFAULT_COLUMNS, createdBy: alice._id,
    startDate: new Date(Date.now() - 10 * day), endDate: new Date(Date.now() + 30 * day),
  });
  const app = await Project.create({
    companyId: acme._id, name: 'Application mobile', description: 'MVP de l’application iOS / Android.',
    color: '#ec4899', memberIds: [alice._id, bob._id], columns: DEFAULT_COLUMNS, createdBy: bob._id,
  });
  const t = (project, title, status, position, extra = {}) => ({
    companyId: acme._id, projectId: project._id, title, status, position, reporterId: bob._id,
    completedAt: status === 'done' ? new Date() : null, ...extra,
  });
  await Task.create([
    t(site, 'Maquettes de la page d’accueil', 'done', 0, { assigneeId: chloe._id, priority: 'high', tags: ['design'] }),
    t(site, 'Choisir l’hébergeur', 'done', 1, { assigneeId: bob._id, tags: ['infra'] }),
    t(site, 'Intégrer le header et le footer', 'in_progress', 0, {
      assigneeId: chloe._id, priority: 'medium', tags: ['front'], dueDate: new Date(Date.now() + 3 * day),
      checklist: [{ text: 'Header desktop', done: true }, { text: 'Header mobile', done: false }, { text: 'Footer', done: false }],
      comments: [{ authorId: bob._id, authorName: 'Bob Durand', text: 'Pense à reprendre les couleurs de la charte.' }],
    }),
    t(site, 'Tunnel de paiement Stripe', 'todo', 0, { assigneeId: bob._id, priority: 'urgent', tags: ['back', 'paiement'], dueDate: new Date(Date.now() - 1 * day) }),
    t(site, 'Rédaction des pages légales', 'todo', 1, { priority: 'low', tags: ['contenu'] }),
    t(site, 'Optimisation SEO', 'review', 0, { assigneeId: alice._id, priority: 'medium', tags: ['seo'] }),
    t(app, 'Choix du framework (Flutter / React Native)', 'in_progress', 0, { assigneeId: bob._id, priority: 'high' }),
    t(app, 'Écran de connexion', 'todo', 0, { assigneeId: alice._id }),
  ]);

  // ---------- Globex (autre locataire, invisible pour Acme) ----------
  const globex = await Company.create({ name: 'Globex', slug: 'globex', settings: { defaultColumns: DEFAULT_COLUMNS } });
  const dave = await User.create({ companyId: globex._id, name: 'Dave Leroy', email: 'dave@globex.test', passwordHash: hash, role: 'owner', jobTitle: 'Directeur' });
  const crm = await Project.create({
    companyId: globex._id, name: 'Migration CRM', description: 'Données confidentielles de Globex.', color: '#10b981',
    memberIds: [dave._id], columns: DEFAULT_COLUMNS, createdBy: dave._id,
  });
  await Task.create([
    { companyId: globex._id, projectId: crm._id, title: 'Export des contacts', status: 'todo', position: 0, assigneeId: dave._id, reporterId: dave._id },
    { companyId: globex._id, projectId: crm._id, title: 'Audit RGPD', status: 'in_progress', position: 0, reporterId: dave._id, priority: 'high' },
  ]);
  return true;
}

// ---------------------------------------------------------------------
//  Fixtures de charge : N entreprises fictives (utilisateurs, projets,
//  tâches, activité) pour observer la répartition des données entre shards.
//  Générateur pseudo-aléatoire à graine fixe : le jeu est reproductible.
// ---------------------------------------------------------------------
const SECTORS = ['Conseil', 'Industrie', 'Logistique', 'Santé', 'Banque', 'Énergie', 'Média', 'Retail', 'Édition', 'Transport'];
const FIRST = ['Lucas', 'Emma', 'Hugo', 'Léa', 'Nathan', 'Manon', 'Louis', 'Inès', 'Jules', 'Sarah', 'Paul', 'Camille'];
const LAST = ['Bernard', 'Thomas', 'Robert', 'Richard', 'Dubois', 'Moreau', 'Laurent', 'Simon', 'Michel', 'Garcia'];
const PROJECTS = ['Migration cloud', 'Refonte CRM', 'Application mobile', 'Portail client', 'Data lake', 'Audit sécurité', 'Site e-commerce'];
const VERBS = ['Rédiger', 'Tester', 'Déployer', 'Analyser', 'Corriger', 'Valider', 'Documenter', 'Optimiser', 'Préparer', 'Relire'];
const OBJECTS = ['le cahier des charges', 'l’API de facturation', 'le tableau de bord', 'la base clients', 'le module d’export', 'les maquettes', 'le pipeline CI', 'la recette', 'le plan de reprise', 'les accès'];
const PRIORITIES = ['low', 'medium', 'medium', 'high', 'urgent'];
const STATUSES = DEFAULT_COLUMNS.map((c) => c.key);

function prng(seed) {
  let x = seed >>> 0;
  return () => ((x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0) / 4294967296);
}

async function seedFixtures(count) {
  if (count <= 0 || (await Company.exists({ slug: 'fixture-001' }))) return 0;
  const hash = await bcrypt.hash(DEMO_PASSWORD, 10);
  const rnd = prng(2026);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const day = 86400000;
  const { Types } = require('mongoose');

  for (let c = 1; c <= count; c++) {
    const num = String(c).padStart(3, '0');
    const company = await Company.create({
      name: `${pick(SECTORS)} ${num}`, slug: `fixture-${num}`, plan: pick(['free', 'pro', 'enterprise']),
      settings: { defaultColumns: DEFAULT_COLUMNS },
    });
    const users = await User.insertMany(Array.from({ length: 3 + Math.floor(rnd() * 4) }, (_, i) => ({
      companyId: company._id, name: `${pick(FIRST)} ${pick(LAST)}`, email: `user${i + 1}@fixture-${num}.test`,
      passwordHash: hash, role: i === 0 ? 'owner' : i === 1 ? 'admin' : 'member', jobTitle: 'Collaborateur',
    })));
    const projects = await Project.insertMany(Array.from({ length: 2 + Math.floor(rnd() * 3) }, () => ({
      _id: new Types.ObjectId(), companyId: company._id, name: pick(PROJECTS), color: pick(['#6366f1', '#ec4899', '#10b981', '#f59e0b']),
      memberIds: users.map((u) => u._id), columns: DEFAULT_COLUMNS, createdBy: users[0]._id,
    })));
    const tasks = [];
    const activities = [];
    for (const p of projects) {
      const positions = Object.fromEntries(STATUSES.map((s) => [s, 0]));
      for (let t = 0; t < 15 + Math.floor(rnd() * 20); t++) {
        const status = pick(STATUSES);
        const assignee = rnd() < 0.8 ? pick(users)._id : null;
        const task = {
          _id: new Types.ObjectId(), companyId: company._id, projectId: p._id, title: `${pick(VERBS)} ${pick(OBJECTS)}`,
          status, position: positions[status]++, priority: pick(PRIORITIES), assigneeId: assignee, reporterId: users[0]._id,
          dueDate: rnd() < 0.5 ? new Date(Date.now() + Math.floor(rnd() * 40 - 10) * day) : null,
          completedAt: status === 'done' ? new Date() : null,
        };
        tasks.push(task);
        activities.push({
          companyId: company._id, projectId: p._id, taskId: task._id, actorId: users[0]._id, actorName: users[0].name,
          action: 'task.created', details: { title: task.title }, createdAt: new Date(),
        });
      }
    }
    await Task.insertMany(tasks, { ordered: false });
    await Activity.insertMany(activities, { ordered: false });
  }
  return count;
}

module.exports = { seed, seedFixtures, DEMO_PASSWORD };
