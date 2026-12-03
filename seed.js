'use strict';
/*
 * Données de démonstration (optionnel) : npm run seed
 * Crée un commerce de démonstration et deux commandes d'exemple.
 * NE PAS utiliser en production.
 */
process.env.DB_PATH = process.env.DB_PATH || require('path').join(__dirname, 'data', 'tracky.db');
// On charge server.js uniquement pour sa création de schéma… non : on duplique le minimum.
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');

const DB_PATH = process.env.DB_PATH;
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
// S'assurer que le schéma existe en important l'app (elle crée les tables au chargement)
require('./server.js');

const db = new Database(DB_PATH);
const email = 'demo@tracky.ca';
const existing = db.prepare('SELECT id FROM shops WHERE email = ?').get(email);
if (existing) {
  console.log('Le compte de démonstration existe déjà (id ' + existing.id + ').');
  process.exit(0);
}
const info = db.prepare(
  'INSERT INTO shops (email, password_hash, name, trade, mode, phone, address) VALUES (?, ?, ?, ?, ?, ?, ?)'
).run(email, bcrypt.hashSync('demo1234', 12), 'Atelier Démo', 'reparation', 'depot',
      '450 555 1234', '123 rue Principale, Salaberry-de-Valleyfield, QC');
const shopId = info.lastInsertRowid;

function addJob(code, client, desc, price, deposit, statusIdx) {
  const j = db.prepare(
    `INSERT INTO jobs (shop_id, code, client_name, client_phone, client_email, description, price_cents, deposit_cents, status_idx)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(shopId, code, client, '438 555 0000', '', desc, price, deposit, statusIdx);
  const labels = ['Reçu', 'En cours', 'Prêt', 'Livré'];
  for (let i = 0; i <= statusIdx; i++) {
    db.prepare('INSERT INTO status_history (job_id, status_idx, label) VALUES (?, ?, ?)').run(j.lastInsertRowid, i, labels[i]);
  }
}
db.prepare('UPDATE shops SET next_number = 1003 WHERE id = ?').run(shopId);
addJob('REP-1001', 'Karim Exemple', 'iPhone 12 — écran cassé', 12000, 0, 2);
addJob('REP-1002', 'Sara Exemple', 'Ordinateur portable — ne démarre plus', 8000, 2000, 0);
db.prepare('INSERT INTO parts (shop_id, name, qty, unit_price_cents) VALUES (?, ?, ?, ?)')
  .run(shopId, 'Écran iPhone 12', 5, 4500);

console.log('Démonstration créée :');
console.log('  Connexion : demo@tracky.ca / demo1234');
console.log('  Suivi public : /suivi/REP-1001 (prêt) et /suivi/REP-1002 (reçu)');
