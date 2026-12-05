'use strict';
/*
 * Tracky — suivi de commandes pour petits commerces et artisans.
 * Application autonome : Node.js + Express + SQLite (better-sqlite3).
 * Aucune étape de build. Lancer avec : npm install && npm start
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const Database = require('better-sqlite3');

// ---------------------------------------------------------------- config
const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.BASE_URL || '').replace(/\/+$/, '');
const SESSION_SECRET = process.env.SESSION_SECRET || 'tracky-dev-secret-changez-moi';
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'tracky.db');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
const TRIAL_DAYS = 30;

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------------------------------------------------------------- base de données
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS shops (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name          TEXT NOT NULL DEFAULT '',
  trade         TEXT NOT NULL DEFAULT 'reparation',
  mode          TEXT NOT NULL DEFAULT 'depot',
  currency      TEXT NOT NULL DEFAULT 'CAD',
  phone         TEXT NOT NULL DEFAULT '',
  address       TEXT NOT NULL DEFAULT '',
  logo          TEXT,
  plan          TEXT NOT NULL DEFAULT 'essai',   -- essai | actif | expire
  plan_start    TEXT NOT NULL DEFAULT (datetime('now')),
  next_number   INTEGER NOT NULL DEFAULT 1001,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  shop_id    INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS jobs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id       INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  code          TEXT NOT NULL,
  client_name   TEXT NOT NULL,
  client_phone  TEXT NOT NULL DEFAULT '',
  client_email  TEXT NOT NULL DEFAULT '',
  description   TEXT NOT NULL DEFAULT '',
  photo         TEXT,
  price_cents   INTEGER NOT NULL DEFAULT 0,
  deposit_cents INTEGER NOT NULL DEFAULT 0,
  status_idx    INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (shop_id, code)
);
CREATE TABLE IF NOT EXISTS status_history (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id     INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  status_idx INTEGER NOT NULL,
  label      TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS parts (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id          INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  qty              INTEGER NOT NULL DEFAULT 0,
  unit_price_cents INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS job_parts (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id  INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  part_id INTEGER NOT NULL REFERENCES parts(id) ON DELETE CASCADE,
  qty     INTEGER NOT NULL DEFAULT 1
);
`);
// Migration douce : colonne currency pour les bases créées avant son ajout
try { db.exec("ALTER TABLE shops ADD COLUMN currency TEXT NOT NULL DEFAULT 'CAD'"); } catch (e) { /* déjà présente */ }
try { db.exec('ALTER TABLE shops ADD COLUMN plan_months INTEGER'); } catch (e) { /* déjà présente */ }

// ---------------------------------------------------------------- constantes métier
const TRADES = {
  reparation:   { label: 'Réparation',   prefix: 'REP' },
  mecanique:    { label: 'Mécanique',    prefix: 'MEC' },
  lavage:       { label: 'Lavage auto',  prefix: 'LAV' },
  couture:      { label: 'Couture',      prefix: 'COU' },
  cordonnerie:  { label: 'Cordonnerie',  prefix: 'COR' },
  boulangerie:  { label: 'Boulangerie',  prefix: 'BOU' },
  restaurant:   { label: 'Restaurant',   prefix: 'RES' },
  autre:        { label: 'Autre',        prefix: 'TRK' },
};
const STATUSES = {
  depot:     ['Reçu', 'En cours', 'Prêt', 'Livré'],
  livraison: ['Commande reçue', 'En préparation', 'En livraison', 'Livrée'],
};
// Textes affichés au client sous chaque étape du suivi (indexés par étape)
function stepTexts(mode) {
  if (mode === 'livraison') {
    return [
      { sub: 'Votre commande a été confirmée le %DATE%.' },
      { sub: "Notre équipe prépare votre commande." },
      { sub: '', notice: 'Votre commande est en route — en attente de livraison.' },
      { sub: '', pending: 'En attente : cette étape se complétera à la livraison de votre commande.' },
    ];
  }
  return [
    { sub: 'Votre commande a été confirmée le %DATE%.' },
    { sub: 'Notre équipe travaille sur votre commande.' },
    { sub: '', notice: 'Tout est prêt ! Vous pouvez venir récupérer votre commande dès maintenant.' },
    { sub: '', pending: 'En attente : cette étape se complétera quand vous récupérerez votre commande.' },
  ];
}

// ---------------------------------------------------------------- utilitaires
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
const CURRENCIES = {
  CAD: { label: 'Dollar canadien ($)',   symbol: '$' },
  EUR: { label: 'Euro (€)',              symbol: '€' },
  MAD: { label: 'Dirham marocain (Dh)', symbol: 'Dh' },
};
function money(cents, currency) {
  const sym = (CURRENCIES[currency] || CURRENCIES.CAD).symbol;
  return (Number(cents || 0) / 100).toFixed(2).replace('.', ',') + ' ' + sym;
}
// Tarifs d'abonnement (en cents) : prix mensuel, et prix mensuel réduit dès 3 mois
const PRICING = {
  CAD: { monthly: 799,  discounted: 599 },
  EUR: { monthly: 599,  discounted: 399 },
  MAD: { monthly: 2499, discounted: 2299 },
};
function priceFor(currency, months) {
  const p = PRICING[currency] || PRICING.CAD;
  return months === 1 ? p.monthly : p.discounted * months;
}
function durationLabel(m) {
  return m === 1 ? '1 mois' : m === 12 ? '1 an' : m + ' mois';
}
function toCents(v) {
  const n = parseFloat(String(v || '0').replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
}
function fmtDate(sql) {
  if (!sql) return '';
  const d = new Date(String(sql).replace(' ', 'T') + 'Z');
  if (isNaN(d)) return esc(sql);
  const date = d.toLocaleDateString('fr-CA', { day: 'numeric', month: 'short', timeZone: 'America/Toronto' });
  const time = d.toLocaleTimeString('fr-CA', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/Toronto' });
  return `${date}, ${time.replace(':', ' h ')}`;
}
function todayStr() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' }); // YYYY-MM-DD
}
function planStart(shop) { return new Date(String(shop.plan_start).replace(' ', 'T') + 'Z'); }
// Date de fin du plan courant : essai = début + 30 j ; actif payé = début + durée achetée (mois)
function planExpiry(shop) {
  const start = planStart(shop);
  if (shop.plan === 'essai') return new Date(start.getTime() + TRIAL_DAYS * 86400000);
  if (shop.plan === 'actif' && shop.plan_months) {
    const d = new Date(start);
    d.setMonth(d.getMonth() + Number(shop.plan_months));
    return d;
  }
  if (shop.plan === 'expire') return start;
  return null;
}
function trialInfo(shop) {
  const start = planStart(shop);
  const elapsed = Math.floor((Date.now() - start.getTime()) / 86400000);
  const remaining = Math.max(0, TRIAL_DAYS - elapsed);
  let plan = shop.plan;
  const expiry = planExpiry(shop);
  if ((plan === 'essai' && remaining <= 0) || (plan === 'actif' && expiry && Date.now() > expiry.getTime())) plan = 'expire';
  return { plan, remaining, elapsed, expiry };
}
function fmtDateObj(d) {
  return d ? d.toLocaleDateString('fr-CA', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : '';
}
// Délai de grâce après l'expiration, puis suspension du compte (données conservées)
const GRACE_DAYS = 5;
function accessInfo(shop) {
  const ti = trialInfo(shop);
  let expiredAt = null;
  if (ti.plan === 'expire') expiredAt = ti.expiry || planStart(shop);
  let graceLeft = null, blocked = false;
  if (expiredAt) {
    const msLeft = expiredAt.getTime() + GRACE_DAYS * 86400000 - Date.now();
    graceLeft = Math.max(0, Math.ceil(msLeft / 86400000));
    blocked = msLeft <= 0;
  }
  return { plan: ti.plan, expiredAt, graceLeft, blocked, expiry: ti.expiry };
}
// Contact d'activation (WhatsApp du propriétaire de la plateforme)
const WHATSAPP_NUMBER = '14385318380';
function waLink(shop) {
  const text = shop && shop.name
    ? `Bonjour Tracky, je suis ${shop.name}, je veux activer mon abonnement.`
    : 'Bonjour Tracky, je veux activer mon abonnement.';
  return `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(text)}`;
}
function publicBase(req) {
  if (BASE_URL) return BASE_URL;
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0];
  return `${proto}://${req.get('host')}`;
}
function waNumber(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.length === 10) d = '1' + d; // Amérique du Nord
  return d;
}

// ---------------------------------------------------------------- application
const app = express();
app.disable('x-powered-by');
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
app.use('/static', express.static(path.join(__dirname, 'public'), { maxAge: '1d' }));
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '1d' }));

// Cookies (lecture minimale, sans dépendance)
function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function signToken(token) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(token).digest('hex').slice(0, 32);
}
function currentShop(req) {
  const c = parseCookies(req).tracky_session;
  if (!c) return null;
  const [token, sig] = c.split('.');
  if (!token || sig !== signToken(token)) return null;
  const row = db.prepare(
    'SELECT s.* FROM sessions ss JOIN shops s ON s.id = ss.shop_id WHERE ss.token = ?'
  ).get(token);
  return row || null;
}
function requireAuth(req, res, next) {
  const shop = currentShop(req);
  if (!shop) return res.redirect('/connexion');
  req.shop = shop;
  if (accessInfo(shop).blocked) {
    return res.status(403).send(layout({
      title: 'Compte suspendu', shop,
      body: `
  <section class="card narrow">
    <h2>Compte suspendu</h2>
    <p>Votre période d'essai (ou votre abonnement) est terminée depuis plus de ${GRACE_DAYS} jours.</p>
    <p><strong>Vos données sont conservées</strong> — vos commandes et vos clients vous attendent. Dès le paiement reçu, votre compte est réactivé.</p>
    <p><a class="btn big block" href="${waLink(shop)}" target="_blank" rel="noopener">Activer sur WhatsApp</a></p>
    <form method="post" action="/deconnexion"><button class="btn ghost block" type="submit">Se déconnecter</button></form>
  </section>`,
    }));
  }
  next();
}
function startSession(res, shopId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, shop_id) VALUES (?, ?)').run(token, shopId);
  res.setHeader('Set-Cookie',
    `tracky_session=${token}.${signToken(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}`);
}
function endSession(req, res) {
  const c = parseCookies(req).tracky_session;
  if (c) db.prepare('DELETE FROM sessions WHERE token = ?').run(c.split('.')[0]);
  res.setHeader('Set-Cookie', 'tracky_session=; Path=/; HttpOnly; Max-Age=0');
}

// Téléversements : images seulement, 5 Mo max
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase().replace(/[^.a-z0-9]/g, '');
      cb(null, crypto.randomBytes(12).toString('hex') + (ext || '.jpg'));
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(png|jpe?g|webp|gif)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error('Seules les images (PNG, JPG, WEBP, GIF) sont acceptées.'));
  },
});

// ---------------------------------------------------------------- gabarits
const LOGO_SVG = `<svg viewBox="0 0 48 48" width="30" height="30" aria-hidden="true"><path fill="#0e7c86" d="M24 3C15.7 3 9 9.6 9 17.9 9 29.6 24 45 24 45s15-15.4 15-27.1C39 9.6 32.3 3 24 3z"/><circle cx="24" cy="18" r="10.5" fill="#fff"/><path fill="none" stroke="#0e7c86" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" d="M18.6 18.2l3.8 3.8 6.8-7.4"/></svg>`;

function layout({ title, shop, body, pub }) {
  const nav = shop ? `
    <nav class="topnav">
      <a href="/app">Accueil</a>
      <a href="/commandes">Commandes</a>
      ${shop.mode === 'depot' ? '<a href="/stock">Stock</a>' : ''}
      <a href="/compte">Compte</a>
    </nav>` : '';
  const brand = shop && shop.logo
    ? `<img class="brandlogo" src="/uploads/${esc(shop.logo)}" alt="">`
    : LOGO_SVG;
  return `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — Tracky</title>
<meta name="theme-color" content="#0e7c86">
<link rel="manifest" href="/static/manifest.json">
<link rel="icon" href="/static/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/static/style.css">
</head>
<body>
<header class="topbar">
  <a class="brand" href="${shop ? '/app' : '/'}">${pub ? brand : LOGO_SVG}<span>${esc(shop && pub ? shop.name : 'Tracky')}</span></a>
  ${nav}
</header>
<main class="wrap">${body}</main>
<footer class="foot">Tracky — le suivi simple pour les petits commerces</footer>
</body>
</html>`;
}
function flash(msg, err) {
  if (!msg && !err) return '';
  return `<div class="flash ${err ? 'err' : 'ok'}">${esc(err || msg)}</div>`;
}

// ---------------------------------------------------------------- pages publiques
app.get('/', (req, res) => {
  if (currentShop(req)) return res.redirect('/app');
  const body = `
  <section class="hero">
    <h1>Vos clients suivent leur commande.<br>Vous, vous travaillez.</h1>
    <p>Tracky donne à chaque réparation ou commande un code de suivi. Le client voit l'avancement en ligne — fini les appels « c'est prêt ? ».</p>
    <div class="cta">
      <a class="btn big" href="/inscription">Créer mon compte gratuit</a>
      <a class="btn ghost big" href="/connexion">Se connecter</a>
    </div>
    <p class="tiny">Essai gratuit de 30 jours. Aucune carte requise.</p>
  </section>
  <section class="card">
    <h2>Suivre ma commande</h2>
    <form method="get" action="/suivi" class="row">
      <input name="code" placeholder="Code de suivi (ex. REP-1001)" required>
      <button class="btn" type="submit">Suivre</button>
    </form>
  </section>
  <section class="card">
    <h2>Tarifs simples</h2>
    <p class="muted">Après l'essai gratuit de 30 jours. Dès 3 mois, le prix par mois baisse de 2.</p>
    <table class="prices">
      <tr><th>Durée</th><th>CAD</th><th>EUR</th><th>MAD</th></tr>
      ${[1, 3, 6, 12].map(m => `<tr><td>${durationLabel(m)}</td><td>${esc(money(priceFor('CAD', m), 'CAD'))}</td><td>${esc(money(priceFor('EUR', m), 'EUR'))}</td><td>${esc(money(priceFor('MAD', m), 'MAD'))}</td></tr>`).join('')}
    </table>
    <p><a class="btn" href="${waLink(null)}" target="_blank" rel="noopener">Activer sur WhatsApp</a></p>
  </section>`;
  res.send(layout({ title: 'Accueil', body }));
});

app.get('/suivi', (req, res) => {
  const code = String(req.query.code || '').trim();
  if (code) return res.redirect('/suivi/' + encodeURIComponent(code.toUpperCase()));
  res.redirect('/');
});

// Page publique de suivi — aucun login requis
app.get('/suivi/:code', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const job = db.prepare('SELECT * FROM jobs WHERE code = ?').get(code);
  if (!job) {
    return res.status(404).send(layout({
      title: 'Suivi',
      body: `<section class="card"><h2>Code introuvable</h2>
        <p>Le code « ${esc(code)} » ne correspond à aucune commande. Vérifiez le code reçu et réessayez.</p>
        <form method="get" action="/suivi" class="row"><input name="code" placeholder="Code de suivi" required><button class="btn">Suivre</button></form></section>`,
    }));
  }
  const shop = db.prepare('SELECT * FROM shops WHERE id = ?').get(job.shop_id);
  const statuses = STATUSES[shop.mode];
  const texts = stepTexts(shop.mode);
  const hist = db.prepare('SELECT * FROM status_history WHERE job_id = ? ORDER BY status_idx').all(job.id);
  const histByIdx = {};
  for (const h of hist) histByIdx[h.status_idx] = h;
  const balance = Math.max(0, job.price_cents - job.deposit_cents);

  const steps = statuses.map((label, i) => {
    const done = i <= job.status_idx;
    const h = histByIdx[i];
    const t = texts[i] || {};
    let inner = `<div class="step ${done ? 'done' : 'todo'}">
      <div class="dot">${done ? '✓' : ''}</div>
      <div class="stepbody">
        <div class="steplabel">${esc(label)}</div>`;
    if (done && t.notice) {
      inner += `<div class="notice">${esc(t.notice)}</div>`;
    } else if (done) {
      const sub = (t.sub || '').replace('%DATE%', h ? fmtDate(h.created_at) : '');
      if (sub) inner += `<div class="stepsub">${esc(sub)}</div>`;
      if (h) inner += `<div class="steptime">${esc(fmtDate(h.created_at))}</div>`;
    } else if (t.pending) {
      inner += `<div class="stepsub muted">${esc(t.pending)}</div>`;
    }
    inner += `</div></div>`;
    return inner;
  }).join('\n');

  const body = `
  <section class="card shopcard">
    ${shop.logo ? `<img class="shoplogo" src="/uploads/${esc(shop.logo)}" alt="">` : ''}
    <h2>${esc(shop.name)}</h2>
    ${shop.address ? `<p class="muted">${esc(shop.address)}</p>` : ''}
    ${shop.phone ? `<p><a class="btn ghost" href="tel:${esc(shop.phone.replace(/[^+\d]/g, ''))}">📞 Appeler le commerce</a></p>` : ''}
  </section>
  <section class="card">
    <p class="muted">Commande <strong>${esc(job.code)}</strong> — ${esc(job.description)}</p>
    ${job.photo ? `<figure class="trackphoto-wrap"><img class="trackphoto" src="/uploads/${esc(job.photo)}" alt="Photo de votre ${shop.mode === 'livraison' ? 'commande' : 'article'}"><figcaption>${shop.mode === 'livraison' ? 'Votre commande' : 'Votre article'}</figcaption></figure>` : ''}
    <div class="stepper">${steps}</div>
    ${balance > 0
      ? `<p class="balance">Reste à payer : <strong>${esc(money(balance, shop.currency))}</strong></p>`
      : `<p class="balance ok">Montant réglé. Merci !</p>`}
  </section>`;
  res.send(layout({ title: 'Suivi ' + code, shop, pub: true, body }));
});

// ---------------------------------------------------------------- inscription / connexion
function authForm(mode, err, values = {}) {
  const isSignup = mode === 'signup';
  const tradeOpts = Object.entries(TRADES)
    .map(([k, v]) => `<option value="${k}" ${values.trade === k ? 'selected' : ''}>${esc(v.label)}</option>`).join('');
  const currencyOpts = Object.entries(CURRENCIES)
    .map(([k, v]) => `<option value="${k}" ${values.currency === k ? 'selected' : ''}>${esc(v.label)}</option>`).join('');
  const body = `
  <section class="card narrow">
    <h2>${isSignup ? 'Créer le compte de votre commerce' : 'Se connecter'}</h2>
    ${flash(null, err)}
    <form method="post" action="${isSignup ? '/inscription' : '/connexion'}">
      ${isSignup ? `
      <label>Nom du commerce / de l'atelier
        <input name="name" required value="${esc(values.name || '')}" placeholder="Ex. Atelier Simon, Pizzeria Napoli…">
      </label>
      <label>Votre métier
        <select name="trade">${tradeOpts}</select>
      </label>
      <label>Type de fonctionnement
        <select name="mode">
          <option value="depot" ${values.mode === 'livraison' ? '' : 'selected'}>Dépôt / service — le client dépose un bien</option>
          <option value="livraison" ${values.mode === 'livraison' ? 'selected' : ''}>Commande / livraison — le client commande à livrer</option>
        </select>
      </label>
      <label>Devise
        <select name="currency">${currencyOpts}</select>
      </label>` : ''}
      <label>Courriel
        <input name="email" type="email" required value="${esc(values.email || '')}" autocomplete="email">
      </label>
      <label>Mot de passe
        <input name="password" type="password" required minlength="8" autocomplete="${isSignup ? 'new-password' : 'current-password'}">
      </label>
      <button class="btn big block" type="submit">${isSignup ? 'Créer mon compte (30 jours gratuits)' : 'Se connecter'}</button>
    </form>
    <p class="tiny">${isSignup
      ? 'Déjà un compte ? <a href="/connexion">Se connecter</a>'
      : 'Pas encore de compte ? <a href="/inscription">Créer un compte gratuit</a>'}</p>
  </section>`;
  return layout({ title: isSignup ? 'Inscription' : 'Connexion', body });
}

app.get('/inscription', (req, res) => res.send(authForm('signup')));
app.post('/inscription', (req, res) => {
  const { name, trade, mode, currency, email, password } = req.body;
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return res.status(400).send(authForm('signup', "Le courriel n'est pas valide.", req.body));
  }
  if (String(password || '').length < 8) {
    return res.status(400).send(authForm('signup', 'Le mot de passe doit contenir au moins 8 caractères.', req.body));
  }
  if (db.prepare('SELECT id FROM shops WHERE email = ?').get(cleanEmail)) {
    return res.status(400).send(authForm('signup', 'Un compte existe déjà avec ce courriel.', req.body));
  }
  const hash = bcrypt.hashSync(String(password), 12);
  const info = db.prepare(
    'INSERT INTO shops (email, password_hash, name, trade, mode, currency) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(cleanEmail, hash, String(name || '').trim(),
        TRADES[trade] ? trade : 'reparation', mode === 'livraison' ? 'livraison' : 'depot',
        CURRENCIES[currency] ? currency : 'CAD');
  startSession(res, info.lastInsertRowid);
  res.redirect('/app');
});

app.get('/connexion', (req, res) => res.send(authForm('login')));
app.post('/connexion', (req, res) => {
  const cleanEmail = String(req.body.email || '').trim().toLowerCase();
  const shop = db.prepare('SELECT * FROM shops WHERE email = ?').get(cleanEmail);
  if (!shop || !bcrypt.compareSync(String(req.body.password || ''), shop.password_hash)) {
    return res.status(401).send(authForm('login', 'Courriel ou mot de passe incorrect.', req.body));
  }
  startSession(res, shop.id);
  res.redirect('/app');
});
app.post('/deconnexion', (req, res) => { endSession(req, res); res.redirect('/'); });

// ---------------------------------------------------------------- tableau de bord
app.get('/app', requireAuth, (req, res) => {
  const shop = req.shop;
  const today = todayStr();
  const active = db.prepare(
    "SELECT COUNT(*) c FROM jobs WHERE shop_id = ? AND status_idx < 3 AND date(created_at) = ?"
  ).get(shop.id, today).c;
  const ready = db.prepare(
    'SELECT COUNT(*) c FROM jobs WHERE shop_id = ? AND status_idx = 2'
  ).get(shop.id).c;
  const collected = db.prepare(
    "SELECT COALESCE(SUM(deposit_cents),0) s FROM jobs WHERE shop_id = ? AND date(created_at) = ?"
  ).get(shop.id, today).s;
  // ---- Vue d'ensemble du commerce (activité) ----
  const month = today.slice(0, 7);
  const collectedExpr = 'CASE WHEN status_idx = 3 THEN price_cents ELSE deposit_cents END';
  const totalCollected = db.prepare(
    `SELECT COALESCE(SUM(${collectedExpr}),0) s FROM jobs WHERE shop_id = ?`
  ).get(shop.id).s;
  const monthCollected = db.prepare(
    `SELECT COALESCE(SUM(${collectedExpr}),0) s FROM jobs WHERE shop_id = ? AND strftime('%Y-%m', created_at) = ?`
  ).get(shop.id, month).s;
  const todayCollected = db.prepare(
    `SELECT COALESCE(SUM(${collectedExpr}),0) s FROM jobs WHERE shop_id = ? AND date(created_at) = ?`
  ).get(shop.id, today).s;
  const outstanding = db.prepare(
    'SELECT COALESCE(SUM(price_cents - deposit_cents),0) s FROM jobs WHERE shop_id = ? AND status_idx < 3'
  ).get(shop.id).s;
  const totalJobs = db.prepare('SELECT COUNT(*) c FROM jobs WHERE shop_id = ?').get(shop.id).c;
  const delivered = db.prepare('SELECT COUNT(*) c FROM jobs WHERE shop_id = ? AND status_idx = 3').get(shop.id).c;
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    const dj = db.prepare('SELECT COUNT(*) c FROM jobs WHERE shop_id = ? AND date(created_at) = ?').get(shop.id, d).c;
    const dc = db.prepare(
      `SELECT COALESCE(SUM(${collectedExpr}),0) s FROM jobs WHERE shop_id = ? AND date(created_at) = ?`
    ).get(shop.id, d).s;
    days.push({ d, dj, dc });
  }
  const maxDay = Math.max(1, ...days.map(x => x.dc));
  const activityRows = days.map(x => `
    <div class="dayrow"><span class="daydate">${esc(x.d.slice(5))}</span>
      <span class="daybar"><i style="width:${Math.round(x.dc / maxDay * 100)}%"></i></span>
      <span class="daynums">${x.dj} cmd · ${esc(money(x.dc, shop.currency))}</span></div>`).join('');
  const recent = db.prepare(
    'SELECT * FROM jobs WHERE shop_id = ? ORDER BY id DESC LIMIT 8'
  ).all(shop.id);
  const statuses = STATUSES[shop.mode];
  const ti = trialInfo(shop);
  const ai = accessInfo(shop);
  const planNote = ti.plan === 'actif'
    ? `<div class="flash ok">Abonnement actif${ti.expiry ? ` jusqu'au ${esc(fmtDateObj(ti.expiry))}` : ''}. Merci !</div>`
    : ti.plan === 'expire'
      ? `<div class="flash err">${shop.plan === 'actif' ? 'Votre abonnement est terminé.' : 'Votre essai gratuit est terminé.'} Il vous reste <strong>${ai.graceLeft} jour(s)</strong> pour activer avant la suspension du compte (vos données seront conservées). <a href="${waLink(shop)}" target="_blank" rel="noopener"><strong>Activer sur WhatsApp</strong></a></div>`
      : `<div class="flash ok">Essai gratuit : il vous reste <strong>${ti.remaining} jour(s)</strong>.</div>`;
  const rows = recent.map(j => `
    <a class="jobrow" href="/commandes/${j.id}">
      <span><strong>${esc(j.code)}</strong> — ${esc(j.client_name)}<br><small class="muted">${esc(j.description)}</small></span>
      <span class="badge">${esc(statuses[j.status_idx])}</span>
    </a>`).join('');
  const body = `
  <h1>${esc(shop.name)}</h1>
  ${planNote}
  <div class="stats">
    <div class="stat"><strong>${esc(money(totalCollected, shop.currency))}</strong><span>total encaissé</span></div>
    <div class="stat"><strong>${esc(money(monthCollected, shop.currency))}</strong><span>encaissé ce mois</span></div>
    <div class="stat"><strong>${esc(money(todayCollected, shop.currency))}</strong><span>encaissé aujourd'hui</span></div>
    <div class="stat"><strong>${esc(money(outstanding, shop.currency))}</strong><span>reste à encaisser</span></div>
  </div>
  <div class="stats">
    <div class="stat"><strong>${totalJobs}</strong><span>commandes au total</span></div>
    <div class="stat"><strong>${active}</strong><span>actives aujourd'hui</span></div>
    <div class="stat"><strong>${ready}</strong><span>${shop.mode === 'livraison' ? 'en livraison' : 'prêtes'}</span></div>
    <div class="stat"><strong>${delivered}</strong><span>${shop.mode === 'livraison' ? 'livrées' : 'terminées'}</span></div>
  </div>
  <section class="card"><h2>Activité — 7 derniers jours</h2>${activityRows}</section>
  <p><a class="btn big" href="/commandes/nouvelle">+ Nouvelle ${shop.mode === 'livraison' ? 'commande' : 'commande / dépôt'}</a></p>
  <section class="card"><h2>Récentes</h2>${rows || '<p class="muted">Aucune commande pour le moment.</p>'}
    <p><a href="/commandes">Toutes les commandes →</a></p></section>
  <form method="post" action="/deconnexion"><button class="btn ghost" type="submit">Se déconnecter</button></form>`;
  res.send(layout({ title: 'Accueil', shop, body }));
});

// ---------------------------------------------------------------- commandes
function jobForm(shop, err, v = {}) {
  const body = `
  <section class="card narrow">
    <h2>Nouvelle ${shop.mode === 'livraison' ? 'commande' : 'commande / dépôt'}</h2>
    ${flash(null, err)}
    <form method="post" action="/commandes" enctype="multipart/form-data">
      <label>Nom du client <input name="client_name" required value="${esc(v.client_name || '')}"></label>
      <label>Téléphone du client <input name="client_phone" value="${esc(v.client_phone || '')}" placeholder="Pour lui envoyer le code par texto"></label>
      <label>Courriel du client (optionnel) <input name="client_email" type="email" value="${esc(v.client_email || '')}"></label>
      <label>${shop.mode === 'livraison' ? 'Commande / articles' : 'Appareil / service'} <input name="description" required value="${esc(v.description || '')}" placeholder="${shop.mode === 'livraison' ? 'Ex. 2 pizzas moyennes…' : 'Ex. iPhone 12 — écran cassé'}"></label>
      <div class="photofield">
        <label>📷 Photo du produit ${shop.mode === 'livraison' ? '(la commande préparée)' : '(l\'article à réparer)'}
          <input name="photo" type="file" accept="image/*">
        </label>
        <p class="tiny">Prenez une photo avec votre téléphone au moment de la réception : votre client la verra en haut de sa page de suivi et reconnaîtra son ${shop.mode === 'livraison' ? 'produit' : 'article'}.</p>
      </div>
      <label>Prix total (${esc(CURRENCIES[shop.currency].symbol)}) <input name="price" inputmode="decimal" value="${esc(v.price || '')}" placeholder="0,00"></label>
      <label>Acompte payé (${esc(CURRENCIES[shop.currency].symbol)}) <input name="deposit" inputmode="decimal" value="${esc(v.deposit || '')}" placeholder="0,00"></label>
      <button class="btn big block" type="submit">Enregistrer</button>
    </form>
  </section>`;
  return layout({ title: 'Nouvelle commande', shop, body });
}
app.get('/commandes/nouvelle', requireAuth, (req, res) => res.send(jobForm(req.shop)));
app.post('/commandes', requireAuth, upload.single('photo'), (req, res) => {
  const shop = req.shop;
  const b = req.body;
  if (!String(b.client_name || '').trim() || !String(b.description || '').trim()) {
    return res.status(400).send(jobForm(shop, 'Le nom du client et la description sont requis.', b));
  }
  if (b.client_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(b.client_email).trim())) {
    return res.status(400).send(jobForm(shop, "Le courriel du client n'est pas valide.", b));
  }
  const prefix = TRADES[shop.trade].prefix;
  const create = db.transaction(() => {
    const s = db.prepare('SELECT next_number FROM shops WHERE id = ?').get(shop.id);
    const code = `${prefix}-${s.next_number}`;
    db.prepare('UPDATE shops SET next_number = next_number + 1 WHERE id = ?').run(shop.id);
    const info = db.prepare(
      `INSERT INTO jobs (shop_id, code, client_name, client_phone, client_email, description, photo, price_cents, deposit_cents)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(shop.id, code, String(b.client_name).trim(), String(b.client_phone || '').trim(),
          String(b.client_email || '').trim(), String(b.description).trim(),
          req.file ? req.file.filename : null, toCents(b.price), toCents(b.deposit));
    const label = STATUSES[shop.mode][0];
    db.prepare('INSERT INTO status_history (job_id, status_idx, label) VALUES (?, 0, ?)')
      .run(info.lastInsertRowid, label);
    return info.lastInsertRowid;
  });
  const id = create();
  res.redirect(`/commandes/${id}?cree=1`);
});

app.get('/commandes', requireAuth, (req, res) => {
  const shop = req.shop;
  const statuses = STATUSES[shop.mode];
  const filter = req.query.statut !== undefined && req.query.statut !== '' ? Number(req.query.statut) : null;
  const jobs = filter === null
    ? db.prepare('SELECT * FROM jobs WHERE shop_id = ? ORDER BY id DESC').all(shop.id)
    : db.prepare('SELECT * FROM jobs WHERE shop_id = ? AND status_idx = ? ORDER BY id DESC').all(shop.id, filter);
  const tabs = ['Toutes', ...statuses].map((label, i) => {
    const val = i === 0 ? '' : String(i - 1);
    const on = (filter === null && i === 0) || filter === i - 1;
    return `<a class="tab ${on ? 'on' : ''}" href="/commandes${val === '' ? '' : '?statut=' + val}">${esc(label)}</a>`;
  }).join('');
  const rows = jobs.map(j => `
    <a class="jobrow" href="/commandes/${j.id}">
      <span><strong>${esc(j.code)}</strong> — ${esc(j.client_name)}<br><small class="muted">${esc(j.description)}</small></span>
      <span class="badge">${esc(statuses[j.status_idx])}</span>
    </a>`).join('');
  res.send(layout({
    title: 'Commandes', shop,
    body: `<h1>Commandes</h1><div class="tabs">${tabs}</div>
      <p><a class="btn" href="/commandes/nouvelle">+ Nouvelle commande</a></p>
      <section class="card">${rows || '<p class="muted">Aucune commande.</p>'}</section>`,
  }));
});

app.get('/commandes/:id', requireAuth, (req, res) => {
  const shop = req.shop;
  const job = db.prepare('SELECT * FROM jobs WHERE id = ? AND shop_id = ?').get(req.params.id, shop.id);
  if (!job) return res.status(404).send(layout({ title: 'Introuvable', shop, body: '<section class="card"><h2>Commande introuvable</h2></section>' }));
  const statuses = STATUSES[shop.mode];
  const balance = Math.max(0, job.price_cents - job.deposit_cents);
  const link = `${publicBase(req)}/suivi/${job.code}`;
  const msg = encodeURIComponent(
    `Bonjour ${job.client_name}, suivez l'avancement de votre commande ${job.code} chez ${shop.name} : ${link}`);
  const wa = waNumber(job.client_phone);
  const hist = db.prepare('SELECT * FROM status_history WHERE job_id = ? ORDER BY id').all(job.id);
  const usedParts = db.prepare(
    'SELECT p.name, jp.qty FROM job_parts jp JOIN parts p ON p.id = jp.part_id WHERE jp.job_id = ?'
  ).all(job.id);
  const parts = shop.mode === 'depot'
    ? db.prepare('SELECT * FROM parts WHERE shop_id = ? AND qty > 0 ORDER BY name').all(shop.id) : [];
  const next = job.status_idx < statuses.length - 1 ? statuses[job.status_idx + 1] : null;
  const body = `
  ${req.query.cree ? `<div class="flash ok">Commande créée — code de suivi : <strong>${esc(job.code)}</strong>. Envoyez ce code au client par texto, courriel ou WhatsApp.</div>` : ''}
  <section class="card">
    <h2>${esc(job.code)} — ${esc(job.client_name)}</h2>
    <p class="muted">${esc(job.description)}</p>
    ${job.photo ? `<h3>Photo du produit</h3><img class="jobphoto" src="/uploads/${esc(job.photo)}" alt="Photo du produit">` : ''}
    <p>Prix : <strong>${esc(money(job.price_cents, shop.currency))}</strong> · Acompte : <strong>${esc(money(job.deposit_cents, shop.currency))}</strong> · Reste à payer : <strong>${esc(money(balance, shop.currency))}</strong></p>
    <p>Statut actuel : <span class="badge big">${esc(statuses[job.status_idx])}</span></p>
    ${next ? `<form method="post" action="/commandes/${job.id}/statut"><button class="btn big" type="submit">Passer à « ${esc(next)} »</button></form>` : '<p class="flash ok">Commande terminée.</p>'}
    <h3>Avertir le client</h3>
    <div class="notify">
      ${job.client_phone ? `<a class="btn ghost" href="sms:${esc(job.client_phone.replace(/[^+\d]/g, ''))}?&body=${msg}">💬 Texto (SMS)</a>` : ''}
      ${job.client_email ? `<a class="btn ghost" href="mailto:${esc(job.client_email)}?subject=${encodeURIComponent('Suivi de votre commande ' + job.code)}&body=${msg}">✉️ Courriel</a>` : ''}
      ${wa ? `<a class="btn ghost" href="https://wa.me/${wa}?text=${msg}" target="_blank" rel="noopener">WhatsApp</a>` : ''}
    </div>
    <p class="tiny">Lien de suivi : <a href="${esc(link)}">${esc(link)}</a></p>
    ${usedParts.length ? `<h3>Pièces utilisées</h3><ul>${usedParts.map(p => `<li>${esc(p.name)} × ${p.qty}</li>`).join('')}</ul>` : ''}
    ${parts.length ? `<h3>Utiliser une pièce du stock</h3>
      <form method="post" action="/commandes/${job.id}/piece" class="row">
        <select name="part_id">${parts.map(p => `<option value="${p.id}">${esc(p.name)} (en stock : ${p.qty})</option>`).join('')}</select>
        <input name="qty" type="number" value="1" min="1" style="max-width:90px">
        <button class="btn" type="submit">Utiliser</button>
      </form>` : ''}
    <h3>Historique</h3>
    <ul class="hist">${hist.map(h => `<li>${esc(h.label)} — <span class="muted">${esc(fmtDate(h.created_at))}</span></li>`).join('')}</ul>
    <p>
      ${job.client_phone ? `<a href="tel:${esc(job.client_phone.replace(/[^+\d]/g, ''))}">📞 Appeler le client</a>` : ''}
    </p>
  </section>`;
  res.send(layout({ title: job.code, shop, body }));
});

app.post('/commandes/:id/statut', requireAuth, (req, res) => {
  const shop = req.shop;
  const job = db.prepare('SELECT * FROM jobs WHERE id = ? AND shop_id = ?').get(req.params.id, shop.id);
  if (!job) return res.status(404).send('Introuvable');
  const statuses = STATUSES[shop.mode];
  if (job.status_idx < statuses.length - 1) {
    const ni = job.status_idx + 1;
    db.prepare('UPDATE jobs SET status_idx = ? WHERE id = ?').run(ni, job.id);
    db.prepare('INSERT INTO status_history (job_id, status_idx, label) VALUES (?, ?, ?)')
      .run(job.id, ni, statuses[ni]);
  }
  res.redirect(`/commandes/${job.id}`);
});

app.post('/commandes/:id/piece', requireAuth, (req, res) => {
  const shop = req.shop;
  const job = db.prepare('SELECT * FROM jobs WHERE id = ? AND shop_id = ?').get(req.params.id, shop.id);
  if (!job) return res.status(404).send('Introuvable');
  const part = db.prepare('SELECT * FROM parts WHERE id = ? AND shop_id = ?').get(req.body.part_id, shop.id);
  const qty = Math.max(1, parseInt(req.body.qty, 10) || 1);
  if (part && part.qty >= qty) {
    db.prepare('UPDATE parts SET qty = qty - ? WHERE id = ?').run(qty, part.id);
    db.prepare('INSERT INTO job_parts (job_id, part_id, qty) VALUES (?, ?, ?)').run(job.id, part.id, qty);
  }
  res.redirect(`/commandes/${job.id}`);
});

// ---------------------------------------------------------------- stock (mode dépôt)
app.get('/stock', requireAuth, (req, res) => {
  const shop = req.shop;
  if (shop.mode !== 'depot') return res.redirect('/app');
  const parts = db.prepare('SELECT * FROM parts WHERE shop_id = ? ORDER BY name').all(shop.id);
  const rows = parts.map(p => `
    <div class="jobrow"><span><strong>${esc(p.name)}</strong><br><small class="muted">${esc(money(p.unit_price_cents, shop.currency))} / unité</small></span>
      <span class="qtyctl">
        <form method="post" action="/stock/${p.id}/qte"><input type="hidden" name="delta" value="-1"><button class="btn ghost sm">−</button></form>
        <strong>${p.qty}</strong>
        <form method="post" action="/stock/${p.id}/qte"><input type="hidden" name="delta" value="1"><button class="btn ghost sm">+</button></form>
      </span></div>`).join('');
  const body = `
  <h1>Stock de pièces</h1>
  <section class="card"><h2>Ajouter une pièce</h2>
    <form method="post" action="/stock" class="row">
      <input name="name" required placeholder="Nom de la pièce">
      <input name="qty" type="number" min="0" value="1" style="max-width:90px">
      <input name="unit_price" inputmode="decimal" placeholder="Prix (${esc(CURRENCIES[shop.currency].symbol)})" style="max-width:110px">
      <button class="btn" type="submit">Ajouter</button>
    </form></section>
  <section class="card">${rows || '<p class="muted">Aucune pièce en stock.</p>'}</section>`;
  res.send(layout({ title: 'Stock', shop, body }));
});
app.post('/stock', requireAuth, (req, res) => {
  const shop = req.shop;
  if (String(req.body.name || '').trim()) {
    db.prepare('INSERT INTO parts (shop_id, name, qty, unit_price_cents) VALUES (?, ?, ?, ?)')
      .run(shop.id, String(req.body.name).trim(), Math.max(0, parseInt(req.body.qty, 10) || 0), toCents(req.body.unit_price));
  }
  res.redirect('/stock');
});
app.post('/stock/:id/qte', requireAuth, (req, res) => {
  const delta = parseInt(req.body.delta, 10) || 0;
  db.prepare('UPDATE parts SET qty = MAX(0, qty + ?) WHERE id = ? AND shop_id = ?')
    .run(delta, req.params.id, req.shop.id);
  res.redirect('/stock');
});

// ---------------------------------------------------------------- compte / profil
app.get('/compte', requireAuth, (req, res) => {
  const shop = req.shop;
  const ti = trialInfo(shop);
  const planLabel = {
    essai: `Essai gratuit — ${ti.remaining} jour(s) restant(s)`,
    actif: shop.plan_months && ti.expiry ? `Actif — jusqu'au ${fmtDateObj(ti.expiry)}` : 'Actif',
    expire: 'Expiré',
  }[ti.plan];
  const tradeOpts = Object.entries(TRADES)
    .map(([k, v]) => `<option value="${k}" ${shop.trade === k ? 'selected' : ''}>${esc(v.label)}</option>`).join('');
  const currencyOpts = Object.entries(CURRENCIES)
    .map(([k, v]) => `<option value="${k}" ${shop.currency === k ? 'selected' : ''}>${esc(v.label)}</option>`).join('');
  const body = `
  <h1>Mon compte</h1>
  ${flash(req.query.ok ? 'Profil enregistré.' : null, req.query.err)}
  <section class="card">
    <h2>Abonnement</h2>
    <p>Plan : <strong>${esc(planLabel)}</strong></p>
    <p class="muted">Début du plan : ${esc(fmtDate(shop.plan_start))} · Membre depuis le ${esc(fmtDate(shop.created_at))}</p>
    <table class="prices">
      <tr><th>Durée</th><th>Prix (${esc((CURRENCIES[shop.currency] || CURRENCIES.CAD).symbol)})</th></tr>
      ${[1, 3, 6, 12].map(m => `<tr><td>${durationLabel(m)}</td><td>${esc(money(priceFor(shop.currency, m), shop.currency))}</td></tr>`).join('')}
    </table>
    <p><a class="btn" href="${waLink(shop)}" target="_blank" rel="noopener">Activer sur WhatsApp</a></p>
    <p class="flash warn">Après le paiement, l'activation se fait sous 24 h. Après la fin de l'essai, vous avez ${GRACE_DAYS} jours pour activer avant la suspension du compte — vos données sont toujours conservées.</p>
  </section>
  <section class="card">
    <h2>Profil du commerce</h2>
    <p class="muted">Ces informations apparaissent sur la page de suivi de vos clients.</p>
    <form method="post" action="/compte" enctype="multipart/form-data">
      <label>Photo ou logo du commerce ${shop.logo ? `(actuel : ${esc(shop.logo)})` : ''}
        <input name="logo" type="file" accept="image/*"></label>
      <label>Nom du commerce <input name="name" required value="${esc(shop.name)}"></label>
      <label>Métier <select name="trade">${tradeOpts}</select></label>
      <label>Devise <select name="currency">${currencyOpts}</select></label>
      <label>Type de fonctionnement
        <select name="mode">
          <option value="depot" ${shop.mode === 'depot' ? 'selected' : ''}>Dépôt / service</option>
          <option value="livraison" ${shop.mode === 'livraison' ? 'selected' : ''}>Commande / livraison</option>
        </select></label>
      <label>Téléphone <input name="phone" value="${esc(shop.phone)}"></label>
      <label>Courriel du commerce <input value="${esc(shop.email)}" disabled></label>
      <label>Adresse <input name="address" value="${esc(shop.address)}"></label>
      <button class="btn big block" type="submit">Enregistrer</button>
    </form>
  </section>`;
  res.send(layout({ title: 'Compte', shop, body }));
});
app.post('/compte', requireAuth, upload.single('logo'), (req, res) => {
  const shop = req.shop;
  const b = req.body;
  db.prepare(`UPDATE shops SET name = ?, trade = ?, mode = ?, currency = ?, phone = ?, address = ?
              ${req.file ? ', logo = ?' : ''} WHERE id = ?`)
    .run(...(req.file
      ? [String(b.name || '').trim() || shop.name, TRADES[b.trade] ? b.trade : shop.trade,
         b.mode === 'livraison' ? 'livraison' : 'depot', CURRENCIES[b.currency] ? b.currency : shop.currency,
         String(b.phone || '').trim(), String(b.address || '').trim(), req.file.filename, shop.id]
      : [String(b.name || '').trim() || shop.name, TRADES[b.trade] ? b.trade : shop.trade,
         b.mode === 'livraison' ? 'livraison' : 'depot', CURRENCIES[b.currency] ? b.currency : shop.currency,
         String(b.phone || '').trim(), String(b.address || '').trim(), shop.id]));
  res.redirect('/compte?ok=1');
});

// ---------------------------------------------------------------- administration
function adminAuthed(req) {
  if (!ADMIN_KEY) return false;
  const c = parseCookies(req).tracky_admin;
  return c && c === signToken('admin:' + ADMIN_KEY);
}
app.get('/admin', (req, res) => {
  if (!ADMIN_KEY) return res.status(404).send('Page inexistante.');
  if (!adminAuthed(req)) {
    return res.send(layout({ title: 'Admin', body: `
      <section class="card narrow"><h2>Administration Tracky</h2>
      <form method="post" action="/admin/connexion"><label>Clé d'administration
      <input name="key" type="password" required></label>
      <button class="btn big block">Entrer</button></form></section>` }));
  }
  const shops = db.prepare('SELECT * FROM shops ORDER BY id').all();
  const planOpts = [
    ['essai', 'essai (30 j)'], ['actif', 'actif (sans date)'],
    ['actif1', 'actif — 1 mois'], ['actif3', 'actif — 3 mois'],
    ['actif6', 'actif — 6 mois'], ['actif12', 'actif — 1 an'], ['expire', 'expire'],
  ];
  const rows = shops.map(s => {
    const ti = trialInfo(s);
    const curVal = s.plan === 'actif' && s.plan_months ? `actif${s.plan_months}` : s.plan;
    const until = ti.expiry && s.plan !== 'expire' ? ` · jusqu'au ${esc(fmtDateObj(ti.expiry))}` : '';
    return `<div class="jobrow"><span><strong>${esc(s.name)}</strong> — ${esc(s.email)}<br>
      <small class="muted">${esc(TRADES[s.trade].label)} · ${esc(s.mode)} · plan effectif : ${esc(ti.plan)}${s.plan === 'essai' ? ` (${ti.remaining} j d'essai restants)` : ''}${until}${accessInfo(s).blocked ? ' · <strong>SUSPENDU</strong>' : ''}</small></span>
      <form method="post" action="/admin/plan" class="row">
        <input type="hidden" name="shop_id" value="${s.id}">
        <select name="plan">
          ${planOpts.map(([v, l]) => `<option value="${v}" ${curVal === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
        <button class="btn sm">Appliquer</button>
      </form></div>`;
  }).join('');
  res.send(layout({ title: 'Admin', body: `<h1>Commerces inscrits</h1><section class="card">${rows || '<p>Aucun commerce.</p>'}</section>` }));
});
app.post('/admin/connexion', (req, res) => {
  if (ADMIN_KEY && String(req.body.key || '') === ADMIN_KEY) {
    res.setHeader('Set-Cookie', `tracky_admin=${signToken('admin:' + ADMIN_KEY)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`);
  }
  res.redirect('/admin');
});
app.post('/admin/plan', (req, res) => {
  if (!adminAuthed(req)) return res.status(403).send('Interdit');
  const v = String(req.body.plan || 'essai');
  let plan = 'essai', months = null;
  if (v === 'expire') plan = 'expire';
  else if (v.startsWith('actif')) {
    plan = 'actif';
    const n = Number(v.slice(5));
    months = [1, 3, 6, 12].includes(n) ? n : null;
  }
  db.prepare("UPDATE shops SET plan = ?, plan_months = ?, plan_start = datetime('now') WHERE id = ?")
    .run(plan, months, req.body.shop_id);
  res.redirect('/admin');
});

// ---------------------------------------------------------------- erreurs & démarrage
app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).send(layout({ title: 'Erreur', body: '<section class="card"><h2>Fichier trop volumineux</h2><p>La taille maximale est de 5 Mo.</p></section>' }));
  }
  if (err) {
    console.error(err);
    return res.status(400).send(layout({ title: 'Erreur', body: `<section class="card"><h2>Une erreur est survenue</h2><p>${esc(err.message || '')}</p></section>` }));
  }
  next();
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Tracky écoute sur http://localhost:${PORT}`);
    if (BASE_URL) console.log(`URL publique configurée : ${BASE_URL}`);
    if (!ADMIN_KEY) console.log('ADMIN_KEY non définie : la page /admin est désactivée.');
  });
}
module.exports = app;
