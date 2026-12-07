import fs from 'node:fs';
// Opérations ponctuelles d'administration au démarrage, pilotées par des variables d'environnement (hébergement sans console).
// Chacune est idempotente et journalisée ; une opération risquée refuse d'agir au moindre doute.
import { deleteTenant } from './privacy.js';
import { itemMessage, duplicateAddresses, isFranchise, siteBlocker } from './campaigns.js';
import { displayName } from './prospect.js';

const meta = (db, k) => db.one('SELECT v FROM meta WHERE k=?', k)?.v;
const setMeta = (db, k, v) => db.run('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, v);
const mask = (e) => String(e || '').replace(/^(.).*(@.*)$/, '$1***$2');

/** LAUNCH_DATE=AAAA-MM-JJ (et LAUNCH_AT=horodatage ISO facultatif) : date officielle de lancement commercial. */
export function applyLaunchDate(db, env = process.env, log = console.log) {
  const d = String(env.LAUNCH_DATE || '');
  if (!d) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) { log(`LAUNCH_DATE ignorée (format attendu AAAA-MM-JJ) : ${d}`); return null; }
  const at = env.LAUNCH_AT && !Number.isNaN(Date.parse(env.LAUNCH_AT)) ? new Date(Date.parse(env.LAUNCH_AT)).toISOString() : null;
  if (meta(db, 'launch_date') === d && (!at || meta(db, 'launch_at') === at)) return { inchange: d };
  setMeta(db, 'launch_date', d); if (at) setMeta(db, 'launch_at', at);
  db.run("INSERT INTO audit(action,detail,created_at) VALUES('lancement.date',?,?)", `${d}${at ? ` (${at})` : ''}`, Date.now());
  log(`Date de lancement officielle enregistrée : ${d}${at ? ` (${at})` : ''}`);
  return { date: d, at };
}

/**
 * CLOSE_TEST_ACCOUNT=<adresse du site> : supprime (anonymisation RGPD, parcours normal) UN compte de test, seulement si
 * toutes les vérifications passent : nom de test, essai gratuit, aucun lien de paiement, aucune demande d'un vrai client.
 */
export function closeTestAccount(db, env = process.env, log = console.log) {
  const slug = String(env.CLOSE_TEST_ACCOUNT || '').trim().toLowerCase();
  if (!slug) return null;
  const t = db.one('SELECT * FROM tenants WHERE slug=?', slug);
  if (!t) { log(`Compte de test « ${slug} » : introuvable (déjà supprimé ?)`); return { absent: slug }; }
  const owner = db.one('SELECT id, email FROM users WHERE id=?', t.owner_user_id);
  const counts = { rendezVous: db.one('SELECT COUNT(*) n FROM appointments WHERE tenant_id=?', t.id).n, devis: db.one('SELECT COUNT(*) n FROM quotes WHERE tenant_id=?', t.id).n, factures: db.one('SELECT COUNT(*) n FROM invoices WHERE tenant_id=?', t.id).n };
  const identite = { id: t.id, nom: t.name, site: t.slug, ville: t.city, email: mask(owner?.email), statut: t.status, formule: t.plan, origine: t.source || 'directe', cree: new Date(t.created_at).toISOString(), stripe: !!(t.stripe_customer || t.stripe_sub), ...counts };
  log(`Compte de test, identité vérifiée : ${JSON.stringify(identite)}`);
  const refus = [];
  if (!/contr[oô]le|test/i.test(t.name)) refus.push('le nom n’est pas celui d’un compte de test');
  if (t.status !== 'trial') refus.push(`statut ${t.status} (essai attendu)`);
  if (identite.stripe || counts.factures) refus.push('compte lié à un paiement');
  if (counts.rendezVous || counts.devis) refus.push('demandes de clients présentes');
  if (refus.length) { log(`Suppression REFUSÉE : ${refus.join(' ; ')}`); return { refus, identite }; }
  deleteTenant(db, t.id, owner?.id ?? null);
  db.run("INSERT INTO audit(action,detail,created_at) VALUES('compte.test.supprime',?,?)", JSON.stringify(identite), Date.now());
  log(`Compte de test supprimé (anonymisé) : ${t.name} (${t.slug})`);
  return { supprime: identite };
}

/**
 * Diagnostic du compte administrateur (lecture seule, aucun secret journalisé) : compare la base aux variables
 * ADMIN_LOGIN / ADMIN_PASSWORD / ADMIN_TOTP_SECRET. Ne modifie rien.
 */
export function adminDiagnostic(db, env = process.env, { verifyPassword, totpCode } = {}, log = console.log) {
  const login = String(env.ADMIN_LOGIN || '').trim().toLowerCase();
  const admins = db.all("SELECT id, email, created_at, failed_logins, locked_until, deleted_at, totp_secret IS NOT NULL AND totp_secret!='' has_totp FROM users WHERE role='superadmin'");
  const same = login ? db.one('SELECT id, role, deleted_at, pass_hash, totp_secret, failed_logins, locked_until FROM users WHERE email=?', login) : null;
  const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  const d = {
    variables: { ADMIN_LOGIN: !!login, ADMIN_PASSWORD: !!env.ADMIN_PASSWORD, ADMIN_TOTP_SECRET: !!env.ADMIN_TOTP_SECRET, ADMIN_LOGIN_espaces: login !== String(env.ADMIN_LOGIN || '').toLowerCase(), ADMIN_PASSWORD_espaces_debut_fin: !!env.ADMIN_PASSWORD && env.ADMIN_PASSWORD !== env.ADMIN_PASSWORD.trim() },
    administrateurs: admins.map((a) => ({ id: a.id, email: mask(a.email), cree: new Date(a.created_at).toISOString(), echecs: a.failed_logins, verrouille: a.locked_until > Date.now(), supprime: !!a.deleted_at, doubleAuth: !!a.has_totp, correspondAdminLogin: a.email === login })),
    compteAdminLogin: !same ? 'absent' : { id: same.id, role: same.role, supprime: !!same.deleted_at, echecs: same.failed_logins, verrouille: same.locked_until > Date.now(),
      motDePasseRenderCorrespond: !!(env.ADMIN_PASSWORD && verifyPassword?.(env.ADMIN_PASSWORD, same.pass_hash)),
      motDePasseRenderSansEspacesCorrespond: !!(env.ADMIN_PASSWORD && verifyPassword?.(env.ADMIN_PASSWORD.trim(), same.pass_hash)),
      cleDoubleAuthCorrespond: !!(env.ADMIN_TOTP_SECRET && same.totp_secret && totpCode?.(same.totp_secret) === totpCode?.(norm(env.ADMIN_TOTP_SECRET))) }
  };
  if (same) {
    // Historique des tentatives (7 jours) : où la connexion échoue-t-elle ? (adresses IP non journalisées)
    const since = Date.now() - 7 * 864e5; const iso = (t) => new Date(t).toISOString().slice(0, 16);
    d.tentatives = {
      echecsMotDePasse: db.all("SELECT created_at FROM audit WHERE action='connexion.echec' AND detail=? AND created_at>? ORDER BY created_at DESC LIMIT 15", login, since).map((r) => iso(r.created_at)),
      motDePasseAccepte: db.all("SELECT created_at FROM audit WHERE action='connexion' AND user_id=? AND created_at>? ORDER BY created_at DESC LIMIT 10", same.id, since).map((r) => iso(r.created_at)),
      echecsCode2fa: db.all("SELECT created_at FROM audit WHERE action='2fa.echec' AND user_id=? AND created_at>? ORDER BY created_at DESC LIMIT 15", same.id, since).map((r) => iso(r.created_at)),
      code2faAccepte: db.all("SELECT created_at FROM audit WHERE action='2fa.ok' AND user_id=? AND created_at>? ORDER BY created_at DESC LIMIT 5", same.id, since).map((r) => iso(r.created_at)),
      // Autres adresses refusées (masquées) : révèle une faute de frappe dans l'adresse saisie
      autresAdressesEssayees: db.all("SELECT detail, COUNT(*) n, MAX(created_at) t FROM audit WHERE action='connexion.echec' AND detail!=? AND created_at>? GROUP BY detail ORDER BY t DESC LIMIT 10", login, since).map((r) => `${mask(r.detail)} ×${r.n} (dernier ${iso(r.t)}, ${r.detail.length} car., ${r.detail.length === login.length ? 'même longueur' : 'longueur différente'})`)
    };
  }
  d.formatCleRender = totpFormat(env.ADMIN_TOTP_SECRET); d.formatCleBase = same ? totpFormat(same.totp_secret) : null;
  log(`Diagnostic administrateur : ${JSON.stringify(d)}`);
  return d;
}

/**
 * Format d'une clé TOTP pour Google Authenticator (saisie manuelle) : Base32 RFC 4648, alphabet A–Z et 2–7 uniquement,
 * au moins 16 caractères (80 bits). Ne renvoie que des caractéristiques, jamais la clé.
 */
export function totpFormat(raw) {
  const s = String(raw ?? '');
  const compact = s.replace(/\s+/g, '').toUpperCase();
  const bad = [...compact].filter((c) => !/[A-Z2-7]/.test(c));
  const kinds = [...new Set(bad.map((c) => (/[0189]/.test(c) ? 'chiffres 0, 1, 8 ou 9' : c === '=' ? 'signe = (remplissage)' : /["'`]/.test(c) ? 'guillemets' : /[-_]/.test(c) ? 'tiret ou soulignement' : 'autre caractère')))];
  const valid = compact.length > 0 && bad.length === 0;
  return {
    longueur: compact.length, espaces: /\s/.test(s), espacesDebutFin: s !== s.trim(), minuscules: /[a-z]/.test(s),
    caracteresInvalides: bad.length, typesInvalides: kinds, bits: valid ? compact.length * 5 : null,
    longueurMultipleDe8: compact.length % 8 === 0,
    compatibleGoogleAuthenticator: valid && compact.length >= 16
  };
}
/** Clé strictement conforme (celle qu'on accepte d'enregistrer) : Base32 majuscules, 32 caractères ou plus, multiple de 8. */
export const strictTotp = (raw) => { const c = String(raw ?? '').replace(/\s+/g, ''); return /^[A-Z2-7]+$/.test(c) && c.length >= 32 && c.length % 8 === 0 ? c : null; };

/**
 * ADMIN_TOTP_SYNC=1 : aligne la clé de double authentification de l'administrateur ADMIN_LOGIN sur ADMIN_TOTP_SECRET,
 * seulement si cette clé est strictement conforme. Ne touche ni à l'identifiant ni au mot de passe ; la double
 * authentification reste obligatoire. Idempotent.
 */
export function syncAdminTotp(db, env = process.env, log = console.log) {
  if (env.ADMIN_TOTP_SYNC !== '1') return null;
  const login = String(env.ADMIN_LOGIN || '').trim().toLowerCase();
  const key = strictTotp(env.ADMIN_TOTP_SECRET);
  if (!key) { log('Clé 2FA : synchronisation REFUSÉE, ADMIN_TOTP_SECRET non conforme (Base32 A–Z/2–7, 32 caractères)'); return { refus: 'clé non conforme' }; }
  const u = db.one("SELECT id, totp_secret FROM users WHERE email=? AND role='superadmin'", login);
  if (!u) { log('Clé 2FA : synchronisation REFUSÉE, administrateur ADMIN_LOGIN introuvable'); return { refus: 'administrateur introuvable' }; }
  if (u.totp_secret === key) { log('Clé 2FA : déjà alignée sur Render'); return { inchange: true }; }
  db.run('UPDATE users SET totp_secret=? WHERE id=?', key, u.id);
  db.run("INSERT INTO audit(user_id,action,detail,created_at) VALUES(?,'2fa.cle.alignee','clé alignée sur ADMIN_TOTP_SECRET',?)", u.id, Date.now());
  log('Clé 2FA : base de production alignée sur ADMIN_TOTP_SECRET (identifiant et mot de passe inchangés)');
  return { aligne: true };
}

/** Relevé d'audit (lecture seule) : facturation, incidents ouverts, dépenses, prospection. Adresses masquées. */
export function auditReport(db, log = console.log) {
  const iso = (t) => (t ? new Date(t).toISOString().slice(0, 16) : null);
  const facturation = db.all("SELECT t.id, t.slug, t.name, t.status, t.plan, t.source, t.example, t.created_at, t.stripe_customer, t.stripe_sub, t.current_period_end, u.email FROM tenants t LEFT JOIN users u ON u.id=t.owner_user_id WHERE t.status IN ('active','past_due','canceled','paused') OR t.stripe_customer IS NOT NULL OR t.stripe_sub IS NOT NULL OR EXISTS (SELECT 1 FROM invoices i WHERE i.tenant_id=t.id)")
    .map((t) => ({ id: t.id, site: t.slug, nom: t.name, statut: t.status, formule: t.plan, origine: t.source, exemple: t.example, cree: iso(t.created_at), email: mask(t.email), client: t.stripe_customer, abonnement: t.stripe_sub, finPeriode: iso(t.current_period_end),
      factures: db.all('SELECT stripe_invoice, amount_cents, status, paid_at FROM invoices WHERE tenant_id=?', t.id).map((i) => `${i.stripe_invoice} ${i.amount_cents / 100}€ ${i.status} ${iso(i.paid_at)}`) }));
  // Comptes en essai : le titulaire est-il l'administrateur lui-même (compte interne) ? Sans afficher d'adresse.
  const admin = String(process.env.ADMIN_LOGIN || '').trim().toLowerCase();
  log(`Audit essais : ${JSON.stringify(db.all("SELECT t.id, t.slug, t.name, t.source, t.internal, t.created_at, t.trial_ends_at, u.email, u.name owner, (SELECT COUNT(*) FROM appointments a WHERE a.tenant_id=t.id) rdv, (SELECT COUNT(*) FROM quotes q WHERE q.tenant_id=t.id) devis, (SELECT COUNT(*) FROM services s WHERE s.tenant_id=t.id) services FROM tenants t LEFT JOIN users u ON u.id=t.owner_user_id WHERE t.status='trial'").map((t) => ({ id: t.id, site: t.slug, nom: t.name, origine: t.source, interne: t.internal, cree: iso(t.created_at), finEssai: iso(t.trial_ends_at), titulaireEstAdministrateur: !!admin && String(t.email || '').toLowerCase() === admin, nomCompteTest: /contr[oô]le|test|autotest/i.test(t.name + ' ' + t.slug), emailTest: /example\.(org|com)|\+(cdp|ouverture|test)/i.test(t.email || ''), rdv: t.rdv, devis: t.devis, services: t.services })))}`);
  log(`Audit facturation : ${JSON.stringify(facturation)}`);
  const inc = db.all('SELECT id, kind, severity, count, message, first_at, last_at, tenant_id FROM incidents WHERE resolved_at IS NULL ORDER BY id');
  for (let i = 0; i < inc.length; i += 8) log(`Audit incidents ${i + 1}-${Math.min(i + 8, inc.length)}/${inc.length} : ${JSON.stringify(inc.slice(i, i + 8).map((x) => ({ id: x.id, type: x.kind, gravite: x.severity, nb: x.count, premier: iso(x.first_at), dernier: iso(x.last_at), client: x.tenant_id, message: x.message.slice(0, 170) })))}`);
  log(`Audit dépenses : ${JSON.stringify(db.all('SELECT label, amount_cents, month, category, recurring FROM expenses'))}`);
  const meta = Object.fromEntries(db.all("SELECT k, v FROM meta WHERE k LIKE 'prospect%' OR k LIKE 'job.%' OR k LIKE 'national%' OR k LIKE 'enrich%'").map((r) => [r.k, /^\d{12,}$/.test(r.v) ? iso(Number(r.v)) : String(r.v).slice(0, 120)]));
  log(`Audit prospection : ${JSON.stringify({ meta, prospects: db.one('SELECT COUNT(*) n, MAX(created_at) dernier FROM prospects').n, dernierAjout: iso(db.one('SELECT MAX(created_at) t FROM prospects').t), parJour: db.all("SELECT date(created_at/1000,'unixepoch') j, COUNT(*) n FROM prospects GROUP BY j ORDER BY j DESC LIMIT 5"), audits: db.all("SELECT action, detail, created_at FROM audit WHERE action LIKE 'prospection%' ORDER BY id DESC LIMIT 5").map((a) => `${iso(a.created_at)} ${a.action} ${a.detail.slice(0, 140)}`) })}`);
}

/**
 * CLEAN_STRIPE_TEST_DATA=1 : retire les données de facturation issues du MODE TEST de Stripe, après vérification une par
 * une auprès du compte Stripe RÉEL (clé live) : seules les factures et abonnements que Stripe déclare inexistants
 * (« No such … ») sont retirés. Un vrai paiement n'est jamais touché. Le compte du client repasse en essai gratuit.
 */
export async function cleanStripeTestData(db, env = process.env, { stripeGet, liveKey, now = Date.now() } = {}, log = console.log) {
  if (env.CLEAN_STRIPE_TEST_DATA !== '1') return null;
  if (!liveKey || !stripeGet) { log('Nettoyage Stripe REFUSÉ : clé Stripe réelle (live) requise pour vérifier chaque élément'); return { refus: 'clé live absente' }; }
  const missing = async (path) => { try { await stripeGet(path); return false; } catch (e) { if (/No such|resource_missing|404/.test(e.message)) return true; throw e; } };
  const out = { facturesRetirees: [], comptesRepasseEnEssai: [], incidentsClos: 0, conserves: [] };
  for (const inv of db.all('SELECT id, tenant_id, stripe_invoice, amount_cents FROM invoices WHERE stripe_invoice IS NOT NULL')) {
    if (await missing(`invoices/${inv.stripe_invoice}`)) { db.run('DELETE FROM invoices WHERE id=?', inv.id); out.facturesRetirees.push(`${inv.stripe_invoice} (${inv.amount_cents / 100} €, compte ${inv.tenant_id})`); }
    else out.conserves.push(inv.stripe_invoice);
  }
  for (const t of db.all("SELECT id, slug, status, stripe_customer, stripe_sub FROM tenants WHERE stripe_sub IS NOT NULL OR stripe_customer IS NOT NULL")) {
    const subGone = t.stripe_sub ? await missing(`subscriptions/${t.stripe_sub}`) : true;
    const cusGone = t.stripe_customer ? await missing(`customers/${t.stripe_customer}`) : true;
    if (!subGone || !cusGone) { out.conserves.push(t.slug); continue; }
    const toTrial = ['active', 'past_due'].includes(t.status);
    db.run(`UPDATE tenants SET stripe_customer=NULL, stripe_sub=NULL, current_period_end=NULL${toTrial ? ", status='trial', trial_ends_at=?" : ''} WHERE id=?`, ...(toTrial ? [now + 14 * 864e5, t.id] : [t.id]));
    out.comptesRepasseEnEssai.push(`${t.slug} (${t.status} → ${toTrial ? 'essai gratuit 14 jours' : t.status})`);
  }
  // Notifications Stripe reçues pendant les essais en mode test (aucune entreprise associée) : sans objet en production
  out.incidentsClos = Number(db.run("UPDATE incidents SET resolved_at=? WHERE resolved_at IS NULL AND kind='billing' AND message LIKE 'Événement % sans entreprise associée' AND first_at<?", now, Date.parse('2026-11-27T00:00:00Z')).changes);
  db.run("INSERT INTO audit(action,detail,created_at) VALUES('stripe.test.nettoye',?,?)", JSON.stringify(out), now);
  log(`Nettoyage des données de test Stripe (vérifiées auprès du compte réel) : ${JSON.stringify(out)}`);
  return out;
}

/**
 * FIXED_COSTS : dépenses fixes réelles, enregistrées comme dépenses récurrentes (idempotent, par libellé).
 * Format JSON : [{"label":"Hébergement Render","eur":6.70,"category":"technique"}]. Un montant modifié est mis à jour.
 */
export function syncFixedCosts(db, env = process.env, log = console.log, now = Date.now()) {
  if (!env.FIXED_COSTS) return null;
  let list; try { list = JSON.parse(env.FIXED_COSTS); } catch { log('FIXED_COSTS ignoré : JSON invalide'); return null; }
  const month = new Date(now).toISOString().slice(0, 7); const out = [];
  for (const c of Array.isArray(list) ? list : []) {
    const label = String(c.label || '').slice(0, 80); const cents = Math.round(Number(c.eur) * 100);
    if (!label || !(cents >= 0)) continue;
    const ex = db.one('SELECT id, amount_cents FROM expenses WHERE label=? AND recurring=1', label);
    if (!ex) { db.run('INSERT INTO expenses(label,amount_cents,month,category,recurring,created_at) VALUES(?,?,?,?,1,?)', label, cents, c.since || month, ['technique', 'commercial', 'administratif'].includes(c.category) ? c.category : 'technique', now); out.push(`${label} ajoutée`); }
    else if (ex.amount_cents !== cents) { db.run('UPDATE expenses SET amount_cents=? WHERE id=?', cents, ex.id); out.push(`${label} mise à jour`); }
  }
  if (out.length) log(`Dépenses fixes : ${out.join(' ; ')}`);
  return out;
}

/** Clôture des incidents passagers qui ne se reproduisent plus (réseau, enrichissement, prospection) depuis 24 h. */
export function autoResolveIncidents(db, now = Date.now()) {
  // Ancien format : un incident par métier et département pour une même panne réseau. Désormais une panne réseau
  // produit un seul incident « prospection_reseau » : les doublons de l'ancien format sont clos (remplacés).
  const dup = Number(db.run("UPDATE incidents SET resolved_at=? WHERE resolved_at IS NULL AND kind='prospection' AND message LIKE 'Campagne nationale (%) : fetch failed%'", now).changes);
  return dup + Number(db.run("UPDATE incidents SET resolved_at=? WHERE resolved_at IS NULL AND kind IN ('enrichissement','prospection','prospection_reseau','netprobe') AND severity!='critical' AND last_at<?", now, now - 864e5).changes);
}

/** Aperçu de la campagne e-mail préparée (pour validation) : entreprises, besoin constaté, objet. Adresses masquées. */
export function campaignPreview(db, log = console.log, only = null) {
  // Le brouillon à valider d'abord ; sinon la dernière campagne validée
  const c = db.one(`SELECT id, name, size, status FROM campaigns WHERE channel='email' AND status IN ('draft','approved') ${only ? 'AND id=' + Number(only) : ''} ORDER BY (status='draft') DESC, (name LIKE 'Préparée automatiquement%') ASC, id DESC LIMIT 1`);
  if (!c) return log('Aperçu campagne : aucune campagne e-mail préparée');
  log(`Contrôle des doublons d'adresse entre campagnes : ${duplicateAddresses(db)}`);
  const rows = db.all('SELECT p.name, p.city, p.dept, p.postal, p.tpl, p.activity, p.naf, p.site_status, p.site_flags, p.potential, p.email, i.subject FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=? AND i.status=\'ready\' ORDER BY p.potential DESC, i.id', c.id);
  log(`Aperçu campagne ${c.id} (${c.status}, ${rows.length} entreprises) : ${JSON.stringify(rows.map((r) => ({ ...r, email: c.status === 'draft' ? r.email : mask(r.email) })))}`);
  // Campagne complète à présenter avant validation : répartition, puis 3 messages intégraux (adresses masquées)
  const by = (col) => db.all(`SELECT p.${col} k, COUNT(*) n FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=? GROUP BY p.${col} ORDER BY n DESC`, c.id).map((x) => `${x.k} : ${x.n}`).join(', ');
  log(`Campagne ${c.id} « ${c.name} » — répartition par département : ${by('dept')} ; par métier : ${by('tpl')} ; potentiel moyen : ${db.one('SELECT ROUND(AVG(p.potential)) a FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=?', c.id).a}`);
  // Relances (J+4 et J+10) telles qu'elles partiront, pour la première entreprise de la liste
  { const p = db.one('SELECT p.* FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=? ORDER BY p.potential DESC LIMIT 1', c.id);
    if (p) for (const step of [1, 2]) { const m = itemMessage(db, p, 'email', step); log(`Relance ${step === 1 ? '1 (J+4)' : '2 (J+10, dernière)'} (campagne ${c.id}, ${p.name}) — Objet : ${m.subject} ⏎ ${String(m.text).replace(/\r?\n/g, ' ⏎ ')}`); } }
  if (c.status === 'draft') for (const m of db.all('SELECT p.name, p.city, i.to_addr, i.subject, i.message FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.status=\'ready\' AND i.campaign_id=? ORDER BY p.potential DESC LIMIT 300', c.id)) log(`Message complet (campagne ${c.id}, ${m.name}, ${m.city}) — À : ${c.status === 'draft' ? m.to_addr : mask(m.to_addr)} — Objet : ${m.subject} ⏎ ${String(m.message).replace(/\r?\n/g, ' ⏎ ').replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, (e) => mask(e))}`);
}

/** MARK_INTERNAL=<site>[,<site>] : classe en compte interne (exclu des statistiques clients). Réversible depuis la fiche. */
export function markInternal(db, env = process.env, log = console.log) {
  const slugs = String(env.MARK_INTERNAL || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean); if (!slugs.length) return null;
  const out = [];
  for (const s of slugs) {
    const t = db.one('SELECT id, internal FROM tenants WHERE slug=?', s); if (!t) { out.push(`${s} introuvable`); continue; }
    if (t.internal) continue;
    db.run('UPDATE tenants SET internal=1 WHERE id=?', t.id); db.run("INSERT INTO audit(tenant_id,action,detail,created_at) VALUES(?,'admin.interne','classé compte interne (compte d’essai du propriétaire, exclu des statistiques clients)',?)", t.id, Date.now()); out.push(`${s} classé interne`);
  }
  if (out.length) log(`Comptes internes : ${out.join(' ; ')}`);
  return out;
}

/**
 * APPROVE_CAMPAIGN=<jeton> : validation par l'administrateur de la campagne e-mail préparée automatiquement la plus récente.
 * Appliquée UNE seule fois par jeton (les brouillons des jours suivants ne sont jamais validés par ce moyen). Journalisée.
 */
export async function approveAutoCampaign(db, env = process.env, log = console.log, now = Date.now()) {
  const tok = String(env.APPROVE_CAMPAIGN || '').trim(); if (!tok) return null;
  if (db.one("SELECT v FROM meta WHERE k='campaign_approval_token'")?.v === tok) return { deja: tok };
  const { approveCampaign, AUTO_PREFIX } = await import('./campaigns.js');
  const c = db.one("SELECT id, name, size FROM campaigns WHERE channel='email' AND status='draft' AND name LIKE ? ORDER BY id DESC LIMIT 1", `${AUTO_PREFIX}%`);
  if (!c) { log('Validation de campagne : aucun brouillon e-mail à valider'); return { aucune: true }; }
  approveCampaign(db, c.id, now);
  db.run("INSERT INTO meta(k,v) VALUES('campaign_approval_token',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", tok);
  db.run("INSERT INTO audit(action,detail,created_at) VALUES('campagne.validee',?,?)", `campagne ${c.id} « ${c.name} » validée par l’administrateur (${tok})`, now);
  const n = db.one("SELECT COUNT(*) n FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id).n;
  log(`Campagne ${c.id} validée par l’administrateur : ${n} e-mail(s) prêts (oppositions retirées)`);
  return { validee: c.id, prets: n };
}

/** RENAME_CAMPAIGN=<id>=<nom> : renomme une campagne (affichage seulement). Idempotent. */
export function renameCampaign(db, env = process.env, log = console.log) {
  const m = /^(\d+)=(.{3,80})$/.exec(String(env.RENAME_CAMPAIGN || '').trim()); if (!m) return null;
  const c = db.one('SELECT name FROM campaigns WHERE id=?', Number(m[1])); if (!c || c.name === m[2]) return null;
  db.run('UPDATE campaigns SET name=? WHERE id=?', m[2], Number(m[1])); log(`Campagne ${m[1]} renommée : ${m[2]}`); return m[2];
}

/**
 * CAMPAIGN_CONTROL_COPY=<jeton> : envoie UNE copie de contrôle, à l'administrateur uniquement, du premier e-mail de campagne
 * réellement parti (même texte, même serveur d'envoi) pour vérifier sa livraison de façon indépendante. Une fois par jeton.
 */
export async function campaignControlCopy(db, env = process.env, { send, config, buildMessage }, log = console.log) {
  const tok = String(env.CAMPAIGN_CONTROL_COPY || '').trim(); if (!tok || !config.adminEmail) return null;
  if (db.one("SELECT v FROM meta WHERE k='campaign_control_copy'")?.v === tok) return { deja: tok };
  const it = db.one("SELECT i.*, p.name FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.status='sent' ORDER BY i.sent_at LIMIT 1");
  if (!it) { log('Copie de contrôle : aucun e-mail de campagne encore envoyé'); return { aucun: true }; }
  db.run("INSERT INTO meta(k,v) VALUES('campaign_control_copy',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", tok);
  const S = config.smtp;
  const data = buildMessage({ from: S.from, fromName: S.fromName, to: config.adminEmail, subject: it.subject || 'campagne', text: `${it.message.replace(/https?:\/\/\S+\/(demo|stop)\/[\w-]+/g, 'https://clientdirectpro.fr/').replace(/claim=[\w-]+/g, 'claim=0')}` });
  const r = await send({ ...S, to: config.adminEmail, data });
  log(`Copie de contrôle envoyée à l’administrateur (${mask(config.adminEmail)}) : ${String(r).slice(0, 80)}`);
  return { envoyee: true };
}

/** Avis de non-distribution reçus dans contact@ (lecture seule, 2 derniers jours) : expéditeur, objet, codes d'erreur. Adresses masquées. */
export async function bounceDiagnostic(db, { fetchSince, imap }, log = console.log) {
  const msgs = await fetchSince({ ...imap, lastUid: 0, sinceDays: 2, max: 60 });
  const bounces = msgs.filter((m) => /mailer-daemon|postmaster|mail delivery/i.test(m.from) || /undeliver|non remis|delivery status|[ée]chec|returned mail|failure notice|delay/i.test(m.subject));
  const maskAll = (s) => String(s).replace(/([\w.+-])[\w.+-]*@([\w-]+(\.[\w-]+)+)/g, '$1***@$2');
  log(`Boîte contact@ (2 jours) : ${msgs.length} message(s), dont ${bounces.length} avis de non-distribution${bounces.length ? ' : ' + JSON.stringify(bounces.map((m) => ({ de: maskAll(m.from), objet: maskAll(m.subject).slice(0, 90), codes: maskAll((String(m.text).match(/^.*(\b[245]\.\d{1,3}\.\d{1,3}\b|\b5[05]\d\b|blocked|spam|refus|rejected|policy|not accepted|quota).*$/gim) || []).slice(0, 4).join(' | ')).slice(0, 400) }))) : ''}`);
  return { total: msgs.length, rebonds: bounces.length };
}

/** ADMIN_DISPLAY_NAME : nom affiché de l'administrateur ADMIN_LOGIN (affichage seulement ; identifiants inchangés). */
export function setAdminDisplayName(db, env = process.env, log = console.log) {
  const name = String(env.ADMIN_DISPLAY_NAME || '').trim().slice(0, 80); const login = String(env.ADMIN_LOGIN || '').trim().toLowerCase();
  if (!name || !login) return null;
  const n = Number(db.run("UPDATE users SET name=? WHERE email=? AND role='superadmin' AND name!=?", name, login, name).changes);
  if (n) log(`Nom affiché de l’administrateur : ${name}`);
  return n;
}

/**
 * Campagne n° 2 (brouillon 15) : figée avec ses 10 entreprises, comme demandé, pour qu'elle ne soit plus remplacée par
 * la préparation automatique ; ses textes suivent les modèles actuels. Rien n'est validé ni envoyé ici.
 */
export function freezeCampaign2(db, log = console.log) {
  if (db.one("SELECT 1 FROM campaigns WHERE name='Campagne n° 2' AND status!='canceled'")) return null;
  // Le brouillon automatique qui contient les entreprises présentées à l'utilisateur (Guo et Bologo)
  const c = db.one(`SELECT c.id FROM campaigns c WHERE c.status='draft' AND c.channel='email' AND c.name LIKE 'Préparée automatiquement%'
    AND EXISTS (SELECT 1 FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=c.id AND p.name='GUO')
    AND EXISTS (SELECT 1 FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=c.id AND p.name='BOLOGO') ORDER BY c.id DESC LIMIT 1`);
  if (!c) return null;
  db.run("UPDATE campaigns SET name='Campagne n° 2' WHERE id=?", c.id); log(`Campagne ${c.id} figée sous le nom « Campagne n° 2 »`); return c.id;
}

/**
 * Validation de la campagne n° 2 donnée par l'utilisateur le 28/11/2026 : 9 entreprises, L'Antre Ducale écartée
 * (adresse e-mail à vérifier). Une seule fois. Les envois ne partent qu'en semaine, de 9 h à 18 h à l'heure locale
 * de chaque destinataire, donc au plus tôt le lundi 30 novembre 2026.
 */
export async function approveCampaign2(db, log = console.log, now = Date.now()) {
  if (db.one("SELECT 1 FROM meta WHERE k='campagne2_validee'")) return null;
  const c = db.one("SELECT id FROM campaigns WHERE name='Campagne n° 2' AND status='draft' AND channel='email'"); if (!c) return null;
  const { approveCampaign } = await import('./campaigns.js');
  db.run(`UPDATE campaign_items SET status='skipped', error='adresse e-mail à vérifier (écartée par l''administrateur)'
    WHERE campaign_id=? AND status='ready' AND prospect_id IN (SELECT id FROM prospects WHERE name LIKE '%ANTRE DUCALE%')`, c.id);
  approveCampaign(db, c.id, now);
  db.run("INSERT INTO meta(k,v) VALUES('campagne2_validee',?)", String(now));
  db.run("INSERT INTO audit(action,detail,created_at) VALUES('campagne.validee',?,?)", `campagne ${c.id} « Campagne n° 2 » validée par l’administrateur le 28/11/2026 : 9 entreprises, L’Antre Ducale écartée`, now);
  const n = db.one("SELECT COUNT(*) n FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id).n;
  log(`Campagne ${c.id} « Campagne n° 2 » validée : ${n} e-mail(s) prêts, envoi en semaine de 9 h à 18 h (heure locale), au plus tôt le lundi 30 novembre 2026`);
  return { validee: c.id, prets: n };
}

/**
 * Campagne n° 3 (validation demandée par l'utilisateur le 29/11/2026) : brouillon figé sous ce nom, sans les 4 enseignes
 * Ewigo, Avis, Franck Provost et Carrier Location. Rien n'est validé ni envoyé ici.
 */
export function freezeCampaign3(db, log = console.log) {
  let c = db.one("SELECT id FROM campaigns WHERE name='Campagne n° 3' AND status!='canceled'");
  if (!c) {
    c = db.one(`SELECT c.id FROM campaigns c WHERE c.status='draft' AND c.channel='email' AND c.name LIKE 'Préparée automatiquement%'
      AND EXISTS (SELECT 1 FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=c.id AND p.name='CE.JO')
      AND EXISTS (SELECT 1 FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=c.id AND p.name LIKE 'PATLOC%') ORDER BY c.id DESC LIMIT 1`);
    if (!c) return null;
    db.run("UPDATE campaigns SET name='Campagne n° 3' WHERE id=?", c.id); log(`Campagne ${c.id} figée sous le nom « Campagne n° 3 »`);
  }
  const n = db.run(`UPDATE campaign_items SET status='skipped', error='grande enseigne (retirée par l''administrateur)' WHERE campaign_id=? AND status='ready'
    AND prospect_id IN (SELECT id FROM prospects WHERE name LIKE '%EWIGO%' OR name LIKE '%(AVIS)%' OR name LIKE '%FRANCK PROVOST%' OR name LIKE '%CARRIER LOCATION%')`, c.id).changes;
  if (n) log(`Campagne n° 3 : ${n} grande(s) enseigne(s) retirée(s)`);
  // Deuxième tri demandé par l'utilisateur le 29/11 : réseaux A+ Glass, Mousquetaires, Delko, adresse sans rapport, réservation déjà en ligne
  const n2 = db.run(`UPDATE campaign_items SET status='skipped', error='retiré par l''administrateur (prospect non pertinent)' WHERE campaign_id=? AND status='ready'
    AND prospect_id IN (SELECT id FROM prospects WHERE name LIKE 'SARL CONDAMINE%' OR name='MAHETHO' OR name='GARAGE CHAUVET' OR name LIKE '%(MAISON K.A.)%' OR name LIKE 'PATLOC%')`, c.id).changes;
  if (n2) log(`Campagne n° 3 : ${n2} prospect(s) non pertinent(s) retiré(s)`);
  // Vérification publique du 29/11 : Dours (groupe concessionnaire Renault Trucks), Chrysalide Rodez (réservation déjà sur Planity)
  const n3 = db.run(`UPDATE campaign_items SET status='skipped', error='retiré après vérification (groupe ou réservation déjà en ligne)' WHERE campaign_id=? AND status='ready'
    AND prospect_id IN (SELECT id FROM prospects WHERE name LIKE 'DOURS LOCATION VEHICULE%' OR (name='ELISA FALGUIER' AND email='contact@chrysalide-beaute-bien-etre.com'))`, c.id).changes;
  if (n3) log(`Campagne n° 3 : ${n3} prospect(s) retiré(s) après vérification`);
  const r = db.run("UPDATE prospects SET name='PONSARD-LENOBLE (UN AIR DE FAMILLE)' WHERE name='PONSARD-LENOBLE' AND email='unairdefamille.restaurant@gmail.com'").changes;
  if (r) log('Campagne n° 3 : enseigne réelle utilisée (Un air de famille, Auxerre)');
  return c.id;
}

/** Campagne n° 4 : le brouillon automatique préparé le 29/11 après la n° 3, figé pour être présenté à l'utilisateur (rien n'est validé). */
export function freezeCampaign4(db, log = console.log) {
  let c = db.one("SELECT id FROM campaigns WHERE name='Campagne n° 4' AND status!='canceled'");
  if (!c) {
    c = db.one("SELECT id FROM campaigns WHERE status='draft' AND channel='email' AND name LIKE 'Préparée automatiquement%' AND id>33 ORDER BY id DESC LIMIT 1");
    if (!c) return null; db.run("UPDATE campaigns SET name='Campagne n° 4' WHERE id=?", c.id); log(`Campagne ${c.id} figée sous le nom « Campagne n° 4 »`);
  }
  // Tri avant présentation : adresse d'un réseau, d'un groupe ou d'une plateforme (pas celle de l'entreprise), ou réservation déjà en ligne
  let n = 0;
  for (const it of db.all(`SELECT i.id, p.name, p.email, p.site_flags FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=? AND i.status='ready'`, c.id)) {
    let booking = false; try { booking = !!JSON.parse(it.site_flags || '{}').booking; } catch {}
    const why = isFranchise(it) ? "adresse d''un réseau, d''un groupe ou d''une plateforme" : booking ? 'réservation déjà proposée sur son site' : null;
    if (why) { db.run(`UPDATE campaign_items SET status='skipped', error='${why} (retiré avant validation)' WHERE id=?`, it.id); n++; }
  }
  if (n) log(`Campagne n° 4 : ${n} prospect(s) non pertinent(s) retiré(s)`);
  // Décision de l'administrateur du 29/11 : retrait de Road Spirit, Business Pièces Auto, MR Investissement ; après vérification
  // publique, retrait de Carnot Coiffure (réservation déjà sur Planity), Max's (plusieurs salons à Amiens) et Le Spécial
  // (restauration rapide, réservation de table peu pertinente). Margherita et Pierre Bistrot : enseigne réelle utilisée.
  const n3 = db.run(`UPDATE campaign_items SET status='skipped', error='retiré après vérification (décision de l''administrateur du 29/11)' WHERE campaign_id=? AND status='ready'
    AND prospect_id IN (SELECT id FROM prospects WHERE name IN ('MR INVESTISSEMENT','ELDIA','LELOUP I C','MAX''S EXTERIEUR') OR name LIKE 'BOXER TRIPLE%' OR name LIKE 'BUSINESS (BUSINESS PIECES AUTO)%')`, c.id).changes;
  if (n3) log(`Campagne n° 4 : ${n3} prospect(s) retiré(s) après vérification`);
  const r1 = db.run("UPDATE prospects SET name='CGF (MARGHERITA)' WHERE name='CGF' AND email='margheritarouen@gmail.com'").changes;
  const r2 = db.run("UPDATE prospects SET name='FANANDE (PIERRE BISTROT)' WHERE name='FANANDE' AND email='contact@pierrebistrot.fr'").changes;
  if (r1 + r2) log(`Campagne n° 4 : enseigne réelle utilisée pour ${r1 + r2} restaurant(s) (Margherita, Pierre Bistrot)`);
  return c.id;
}

/** Incident Stripe du 28/11 à 12 h 40 : provoqué par un test de sécurité (envoi volontaire non signé), pas par Stripe. Clos une fois. */
export function closeStripeTestIncident(db, now = Date.now(), log = console.log) {
  const a = Date.parse('2026-11-28T12:40:00Z'), b = Date.parse('2026-11-28T12:41:30Z');
  const n = Number(db.run("UPDATE incidents SET resolved_at=? WHERE resolved_at IS NULL AND kind='webhook' AND count=1 AND message LIKE 'Notification Stripe refusée%' AND first_at BETWEEN ? AND ?", now, a, b).changes);
  if (n) log('Incident Stripe du 28/11 12:40 clos : test de sécurité volontaire (requête non signée), aucune notification Stripe réelle refusée');
  return n;
}

/**
 * DELIV_PROBE=<jeton> : test de délivrabilité, UNE fois par jeton, adressé UNIQUEMENT à l'administrateur (jamais à un prospect).
 * Quatre variantes envoyées par le même serveur que les campagnes, à 90 s d'intervalle, pour isoler ce qui fait disparaître
 * les e-mails commerciaux : A = message de campagne complet (liens personnels neutralisés), B = version courte avec un seul
 * lien, C = version courte sans aucun lien, D = message neutre. Chaque message porte une référence « Réf. <jeton>-X ».
 */
export async function deliverabilityProbe(db, env = process.env, { send, config, buildMessage, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }, log = console.log) {
  const tok = String(env.DELIV_PROBE || '').trim(); if (!tok || !config.adminEmail) return null;
  if (db.one("SELECT v FROM meta WHERE k='deliv_probe'")?.v === tok) return { deja: tok };
  db.run("INSERT INTO meta(k,v) VALUES('deliv_probe',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", tok);
  const it = db.one("SELECT i.subject, i.message FROM campaign_items i WHERE i.message IS NOT NULL AND i.message!='' ORDER BY (i.status='sent') DESC, i.id LIMIT 1");
  const full = String(it?.message || '').replace(/https?:\/\/\S+\/(demo|stop)\/[\w-]+/g, 'https://clientdirectpro.fr/').replace(/claim=[\w-]+/g, 'claim=0');
  const short = (link) => `Bonjour,\n\nJe m'appelle Walner Amantie, je suis le fondateur de ClientDirect Pro, en Guyane.\n\nJ'aide les artisans et commerçants indépendants à recevoir leurs rendez-vous et leurs demandes de devis directement sur un site à leur nom.\n\nEst-ce un sujet pour vous en ce moment ? Si oui, je peux vous montrer un exemple adapté à votre activité.${link ? `\n\nPour voir à quoi cela ressemble : ${link}` : ''}\n\nBien cordialement,\nWalner Amantie\n+594 694 09 91 68\n\nSi vous ne souhaitez pas être recontacté, répondez simplement STOP.`;
  const variants = [
    ['A', it?.subject || 'Votre site et vos réservations en ligne', full],
    ['B', 'Une question sur vos demandes de rendez-vous', short('https://clientdirectpro.fr/')],
    ['C', 'Une question sur vos demandes de rendez-vous', short('')],
    ['D', 'Point d’étape ClientDirect Pro', 'Bonjour,\n\nCeci est un message de vérification technique de la messagerie ClientDirect Pro.\n\nWalner']
  ];
  const S = config.smtp; const out = {};
  for (const [k, subject, text] of variants) {
    try { const r = await send({ ...S, to: config.adminEmail, data: buildMessage({ from: S.from, fromName: S.fromName, to: config.adminEmail, subject, text: `${text}\n\nRéf. ${tok}-${k}` }) }); out[k] = String(r).slice(0, 60); }
    catch (e) { out[k] = 'échec : ' + String(e.message).slice(0, 80); }
    if (k !== 'D') await wait(90000);
  }
  log(`Test de délivrabilité ${tok} (à l’administrateur uniquement) : ${JSON.stringify(out)}`);
  return out;
}

/**
 * Liste d'appels (lecture seule, journal) : entreprises joignables par téléphone professionnel public, qui ne sont ni en
 * opposition, ni clientes, ni des réseaux. Outre-mer en entier d'abord, puis la métropole sans e-mail, par potentiel.
 */
export function callList(db, log = console.log) {
  const base = `SELECT id, name, city, dept, postal, tpl, phone, website, potential, email FROM prospects p WHERE phone IS NOT NULL AND phone!='' AND status NOT IN ('optout')
    AND NOT EXISTS (SELECT 1 FROM tenants t WHERE t.prospect_id=p.id AND t.status!='demo')`;
  const rows = (sql) => db.all(sql).filter((p) => !isFranchise(p)).map((p) => ({ n: displayName(p.name), v: p.city, d: p.dept, m: p.tpl, t: p.phone, s: p.website || '', e: p.email ? 1 : 0, k: p.potential }));
  const dom = rows(`${base} AND dept IN ('971','972','973','974','976') ORDER BY dept, potential DESC`);
  const met = rows(`${base} AND dept NOT IN ('971','972','973','974','976') AND (email IS NULL OR email='') ORDER BY potential DESC LIMIT 60`);
  for (let i = 0; i < dom.length; i += 25) log(`Liste d'appels Outre-mer ${i + 1}-${Math.min(i + 25, dom.length)}/${dom.length} : ${JSON.stringify(dom.slice(i, i + 25))}`);
  for (let i = 0; i < met.length; i += 30) log(`Liste d'appels métropole ${i + 1}-${Math.min(i + 30, met.length)}/${met.length} : ${JSON.stringify(met.slice(i, i + 30))}`);
  return { outremer: dom.length, metropole: met.length };
}

/**
 * STRIPE_SELFTEST=<jeton> : vérification de bout en bout des notifications Stripe en production, SANS paiement. Une fois par
 * jeton. Le serveur ajoute temporairement « product.updated » à SON point de réception, modifie une étiquette interne d'un
 * produit ClientDirect Pro (Stripe envoie alors une notification signée), attend sa réception validée, puis remet tout en état.
 */
export async function stripeSelfTest(db, env = process.env, { stripe, config, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }, log = console.log) {
  const tok = String(env.STRIPE_SELFTEST || '').trim(); if (!tok || !config.stripeKey) return null;
  if (db.one("SELECT v FROM meta WHERE k='stripe_selftest'")?.v === tok) return { deja: tok };
  db.run("INSERT INTO meta(k,v) VALUES('stripe_selftest',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", tok);
  const url = `${config.baseUrl}/webhooks/stripe`; const out = { mode: /_live_/.test(config.stripeKey) ? 'réel' : 'test' };
  const we = ((await stripe('webhook_endpoints', { limit: 100 }, 'GET')).data || []).find((w) => w.url === url);
  if (!we) { log(`Test Stripe ${tok} : aucun point de réception pour ${url}`); return { erreur: 'point de réception absent' }; }
  out.pointDeReception = { id: we.id, statut: we.status, evenements: we.enabled_events.length };
  const orig = we.enabled_events.slice(); const prod = (await stripe('products/search', { query: "metadata['cdp_plan']:'essentiel'" }, 'GET')).data?.[0];
  if (!prod) { log(`Test Stripe ${tok} : produit Essentiel introuvable`); return { erreur: 'produit absent' }; }
  const before = Date.now();
  try {
    if (!orig.includes('product.updated')) await stripe(`webhook_endpoints/${we.id}`, { enabled_events: Object.fromEntries([...orig, 'product.updated'].map((e, i) => [i, e])) });
    await stripe(`products/${prod.id}`, { metadata: { cdp_verif_webhook: tok } });
    let got = null;
    for (let i = 0; i < 24 && !got; i++) { await wait(5000); got = db.one("SELECT id, received_at FROM webhook_events WHERE type='product.updated' AND received_at>=? ORDER BY received_at DESC LIMIT 1", before); }
    out.notificationRecue = !!got; if (got) { out.evenement = got.id; out.delaiSecondes = Math.round((got.received_at - before) / 1000); }
    const ev = (await stripe('events', { type: 'product.updated', limit: 1 }, 'GET')).data?.[0];
    if (ev) { out.evenementStripe = ev.id; out.envoisEnAttente = ev.pending_webhooks; }
  } catch (e) { out.erreur = String(e.message).slice(0, 160); }
  finally {
    try { if (!orig.includes('product.updated')) await stripe(`webhook_endpoints/${we.id}`, { enabled_events: Object.fromEntries(orig.map((e, i) => [i, e])) }); out.configurationRestauree = true; } catch (e) { out.configurationRestauree = 'échec : ' + e.message; }
    try { await stripe(`products/${prod.id}`, { metadata: { cdp_verif_webhook: '' } }); } catch { /* étiquette sans effet */ }
  }
  out.incidentsSignatureDepuisTest = db.one("SELECT COUNT(*) n FROM incidents WHERE kind='webhook' AND resolved_at IS NULL AND last_at>=?", before).n;
  log(`Test Stripe de bout en bout ${tok} (sans paiement) : ${JSON.stringify(out)}`);
  return out;
}

/**
 * Sondage (lecture seule) d'une source ouverte non encore exploitée : la base nationale Acceslibre (data.gouv.fr, Licence
 * Ouverte). Liste ses colonnes et compte, pour un échantillon de codes postaux d'Outre-mer, les établissements qui ont un
 * téléphone, un site ou un e-mail. Rien n'est enregistré : sert à décider si la source vaut d'être branchée. Une fois par jour.
 */
export async function acceslibreProbe(db, { fetch }, log = console.log) {
  const day = new Date().toISOString().slice(0, 10); if (db.one("SELECT v FROM meta WHERE k='acceslibre_probe'")?.v === day) return null;
  db.run("INSERT INTO meta(k,v) VALUES('acceslibre_probe',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", day);
  const out = {};
  try {
    const ds = await (await fetch('https://www.data.gouv.fr/api/1/datasets/acceslibre/', { signal: AbortSignal.timeout(20000) })).json();
    const res = (ds.resources || []).filter((r) => /csv/i.test(r.format || '') ); out.ressources = res.map((r) => ({ id: r.id, titre: String(r.title).slice(0, 60), taille: r.filesize }));
    const rid = res.sort((a, b) => (b.filesize || 0) - (a.filesize || 0))[0]?.id; if (!rid) { log('Acceslibre : aucune ressource CSV'); return out; }
    const first = await (await fetch(`https://tabular-api.data.gouv.fr/api/resources/${rid}/data/?page_size=1`, { signal: AbortSignal.timeout(20000) })).json();
    const cols = Object.keys(first.data?.[0] || {}); out.colonnes = cols;
    const pc = cols.find((c) => /postal/i.test(c)); const contact = cols.filter((c) => /mail|t[eé]l[eé]phone|site|web|url|contact/i.test(c));
    out.parCodePostal = {};
    for (const cp of ['97300', '97310', '97351', '97139', '97122', '97200', '97232', '97400', '97410', '97600']) {
      if (!pc) break;
      const r = await (await fetch(`https://tabular-api.data.gouv.fr/api/resources/${rid}/data/?${encodeURIComponent(pc)}__exact=${cp}&page_size=200`, { signal: AbortSignal.timeout(20000) })).json();
      const rows = r.data || []; const n = { total: r.meta?.total ?? rows.length };
      for (const c of contact) n[c] = rows.filter((x) => String(x[c] ?? '').trim()).length;
      out.parCodePostal[cp] = n;
    }
  } catch (e) { out.erreur = String(e.message).slice(0, 160); }
  log(`Sondage source Acceslibre (lecture seule) : ${JSON.stringify(out).slice(0, 3500)}`);
  return out;
}

/**
 * MAILTESTER=<jeton> : test de délivrabilité INDÉPENDANT (mail-tester.com, gratuit). Une fois par jeton. Le serveur obtient une
 * adresse de test, y envoie un vrai premier e-mail de campagne (liens personnels remplacés par des liens neutres) par le même
 * serveur OVH que les campagnes, puis récupère la note /10, les règles anti-spam déclenchées et les listes noires.
 */
export async function mailTesterProbe(db, env = process.env, { send, buildMessage, config, fetch, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }, log = console.log) {
  const tok = String(env.MAILTESTER || '').trim(); if (!tok) return null;
  if (db.one("SELECT v FROM meta WHERE k='mailtester'")?.v === tok) return { deja: tok };
  db.run("INSERT INTO meta(k,v) VALUES('mailtester',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", tok);
  const out = {};
  try {
    const home = await (await fetch('https://www.mail-tester.com/', { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20000) })).text();
    const addr = (home.match(/[a-z0-9-]+@srv\d*\.mail-tester\.com/i) || [])[0];
    if (!addr) { log(`Test mail-tester ${tok} : adresse de test introuvable`); return { erreur: 'adresse introuvable' }; }
    const id = addr.split('@')[0]; out.adresse = addr;
    const it = db.one("SELECT i.subject, i.message FROM campaign_items i JOIN campaigns c ON c.id=i.campaign_id WHERE c.status='draft' AND c.name LIKE 'Campagne n° %' AND i.status='ready' AND i.message!='' ORDER BY i.id LIMIT 1");
    const text = String(it.message).replace(/https?:\/\/\S+\/demo\/[\w-]+/g, `${config.baseUrl}/exemples`).replace(/(https?:\/\/\S+\/stop\/)[\w-]+/g, '$1test');
    const S = config.smtp; const msg = buildMessage({ from: S.from, fromName: S.fromName, to: addr, subject: it.subject, text, unsubscribeUrl: `${config.baseUrl}/stop/test` });
    out.envoi = String(await send({ ...S, to: addr, data: msg })).slice(0, 60);
    await wait(90000);
    let j = null;
    for (let i = 0; i < 4 && !j?.mark; i++) { try { j = await (await fetch(`https://www.mail-tester.com/${id}&format=json`, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20000) })).json(); } catch { j = null; } if (!j?.mark) await wait(30000); }
    if (!j) { out.erreur = 'résultat illisible'; }
    else {
      out.note = j.displayedMark || j.mark; out.titre = j.title;
      const sa = j.spamAssassin || {}; out.spamAssassin = { score: sa.score, regles: Object.values(sa.rules || {}).filter((r) => Number(r.score) !== 0).map((r) => `${r.code} (${r.score})`).slice(0, 15) };
      out.listesNoires = Object.entries(j.blacklists?.blacklists || {}).filter(([, v]) => v && v.status && v.status !== 'success').map(([k]) => k).slice(0, 10);
      out.authentification = { spf: j.signature?.subtests?.spf?.status, dkim: j.signature?.subtests?.dkim?.status, dmarc: j.signature?.subtests?.dmarc?.status };
      out.lien = `https://www.mail-tester.com/${id}`;
    }
  } catch (e) { out.erreur = String(e.message).slice(0, 160); }
  log(`Test de délivrabilité indépendant mail-tester ${tok} : ${JSON.stringify(out).slice(0, 3000)}`);
  return out;
}

/** Entonnoir du jour et de 7 jours au démarrage (visiteurs humains, robots, internes, étapes), pour un suivi sans attendre le bilan. */
export async function funnelLog(db, log = console.log) {
  const { funnelReport } = await import('./funnel.js');
  const d = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
  const r = (a, b) => { const x = funnelReport(db, a, b); return { trafic: x.trafic, etapes: x.etapes, canaux: x.canaux, erreurs: x.erreursParChamp }; };
  log(`Entonnoir (humains seulement dans les étapes) : ${JSON.stringify({ aujourdhui: r(d(0), d(0)), septJours: r(d(6), d(0)) })}`);
  try { const { commercialReport } = await import('./daily.js'); const c = commercialReport(db, Date.now()); log(`Tableau de bord commercial : ${JSON.stringify({ essentiel: c.essentiel, prospection: c.prospection, clients: c.clients, argent: c.argent, parTerritoire: c.parTerritoire })}`); } catch (e) { log('Tableau de bord commercial : ' + e.message); }
}

/** Contrôle des doublons et des envois prévus, toutes campagnes e-mail non annulées confondues (lecture seule). */
export function campaignAudit(db, log = console.log) {
  const camps = db.all(`SELECT c.id, c.name, c.status, SUM(i.status='ready') pretes, SUM(i.status='sent') envoyees, SUM(i.status='skipped') retirees
    FROM campaigns c JOIN campaign_items i ON i.campaign_id=c.id WHERE c.channel='email' AND c.status!='canceled' AND (c.name LIKE 'Campagne n° %' OR c.status IN ('approved','sending','running')) GROUP BY c.id ORDER BY c.id`);
  const live = "i.status IN ('ready','sent') AND c.channel='email' AND c.status!='canceled'";
  const memeAdresse = db.all(`SELECT LOWER(i.to_addr) a, GROUP_CONCAT(c.id) camps, COUNT(*) n FROM campaign_items i JOIN campaigns c ON c.id=i.campaign_id WHERE ${live} AND i.to_addr IS NOT NULL GROUP BY LOWER(i.to_addr) HAVING n>1`);
  const memeEntreprise = db.all(`SELECT i.prospect_id p, GROUP_CONCAT(c.id) camps, COUNT(*) n FROM campaign_items i JOIN campaigns c ON c.id=i.campaign_id WHERE ${live} GROUP BY i.prospect_id HAVING n>1`);
  const memeDomaine = db.all(`SELECT LOWER(SUBSTR(i.to_addr, INSTR(i.to_addr,'@')+1)) d, COUNT(*) n FROM campaign_items i JOIN campaigns c ON c.id=i.campaign_id WHERE ${live} AND i.to_addr NOT LIKE '%@gmail.%' AND i.to_addr NOT LIKE '%@orange.fr' AND i.to_addr NOT LIKE '%@hotmail.%' AND i.to_addr NOT LIKE '%@outlook.%' AND i.to_addr NOT LIKE '%@yahoo.%' AND i.to_addr NOT LIKE '%@live.%' AND i.to_addr NOT LIKE '%@wanadoo.fr' AND i.to_addr NOT LIKE '%@free.fr' AND i.to_addr NOT LIKE '%@sfr.fr' GROUP BY d HAVING n>1`);
  log(`Contrôle des campagnes : ${JSON.stringify({ campagnes: camps, doublonsAdresse: memeAdresse.length, doublonsEntreprise: memeEntreprise.length, memeDomaineProfessionnel: memeDomaine, detail: [...memeAdresse.slice(0, 5), ...memeEntreprise.slice(0, 5)] })}`);
  return { adresse: memeAdresse.length, entreprise: memeEntreprise.length };
}

/**
 * Validation donnée par l'administrateur le 29/11/2026 : campagnes n° 3 et n° 4, et les 54 messages aux partenaires,
 * « sous réserve de la vérification effective des destinataires avant l'envoi ». Une seule fois. Chaque adresse est
 * recontrôlée maintenant (format, adresse automatique, serveur de messagerie) ; une adresse invalide est écartée.
 * Ordre d'envoi : n° 1 et n° 2 (déjà validées), puis n° 3, puis n° 4, puis les partenaires (au plus tôt le mardi 1er décembre).
 */
export async function approveCampaigns34AndPartners(db, { resolveMx = null, now = Date.now() } = {}, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='campagnes34_partenaires_validees'")) return null;
  // Base sans ces campagnes (installation neuve, tests) : rien à valider, aucun contrôle réseau au démarrage
  if (!db.one("SELECT 1 FROM campaigns WHERE name IN ('Campagne n° 3','Campagne n° 4')")) return null;
  const { approveCampaign, mxCheck } = await import('./campaigns.js');
  const out = {};
  for (const [name, dt] of [['Campagne n° 3', 0], ['Campagne n° 4', 1000]]) {
    const c = db.one("SELECT id FROM campaigns WHERE name=? AND status='draft' AND channel='email'", name); if (!c) { out[name] = 'introuvable ou déjà validée'; continue; }
    const r = { verifiees: 0, ecartees: [], indeterminees: 0 };
    for (const it of db.all("SELECT id, to_addr FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id)) {
      r.verifiees++; const v = await mxCheck(it.to_addr, resolveMx);
      if (v === 'indéterminé') { r.indeterminees++; continue; } // adresse déjà vérifiée (MX) lors de la préparation ; recontrôlée à l'envoi par le serveur OVH
      if (v !== 'ok') { db.run("UPDATE campaign_items SET status='skipped', error=? WHERE id=?", `vérification avant envoi : ${v}`, it.id); r.ecartees.push(`${it.to_addr.replace(/^(.).*@/, '$1***@')} (${v})`); }
    }
    approveCampaign(db, c.id, now + dt);
    r.pretes = db.one("SELECT COUNT(*) n FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id).n;
    db.run("INSERT INTO audit(action,detail,created_at) VALUES('campagne.validee',?,?)", `campagne ${c.id} « ${name} » validée par l’administrateur le 29/11/2026 : ${r.pretes} e-mail(s) après vérification des destinataires`, now);
    out[name] = r;
  }
  const list = JSON.parse((await import('node:fs')).readFileSync(new URL('./partenaires-valides.json', import.meta.url), 'utf8'));
  const notBefore = Date.parse('2026-12-01T12:00:00Z'); // mardi 1er décembre, 9 h en Guyane
  const p = { chargees: 0, ecartees: [], dejaPresentes: 0 };
  for (const x of list) {
    if (db.one('SELECT 1 FROM partner_outreach WHERE email=?', x.email)) { p.dejaPresentes++; continue; }
    const v = await mxCheck(x.email, resolveMx);
    const st = v === 'ok' || v === 'indéterminé' ? 'ready' : 'skipped';
    db.run('INSERT INTO partner_outreach(org,territoire,postal,pertinence,email,subject,message,status,error,not_before,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', x.org, x.territoire, x.postal, x.pertinence, x.email, x.subject, x.text, st, st === 'skipped' ? `vérification avant envoi : ${v}` : null, notBefore, now);
    if (st === 'ready') p.chargees++; else p.ecartees.push(`${x.org} (${v})`);
  }
  db.run("INSERT INTO audit(action,detail,created_at) VALUES('partenaires.valides',?,?)", `${p.chargees} message(s) aux partenaires validés par l’administrateur le 29/11/2026, envoi à partir du 1er décembre`, now);
  db.run("INSERT INTO meta(k,v) VALUES('campagnes34_partenaires_validees',?)", String(now));
  out.partenaires = p;
  log(`Validation du 29/11 appliquée (destinataires vérifiés) : ${JSON.stringify(out)}`);
  return out;
}

/** Suivi des messages aux partenaires (lecture seule). */
export function partnerStatus(db, log = console.log) {
  const r = db.all('SELECT territoire, status, COUNT(*) n FROM partner_outreach GROUP BY territoire, status');
  if (r.length) log(`Messages aux partenaires : ${JSON.stringify(r)}`);
}

/** Diagnostic des rebonds (lecture seule) : entreprise, adresse masquée, date, erreur enregistrée lors de l'envoi. */
export function bounceDetails(db, log = console.log) {
  const rows = db.all(`SELECT p.name, p.email, p.bounced_at, (SELECT GROUP_CONCAT(COALESCE(i.error,''), ' | ') FROM campaign_items i WHERE i.prospect_id=p.id) err,
    (SELECT GROUP_CONCAT(c.name, ' | ') FROM campaign_items i JOIN campaigns c ON c.id=i.campaign_id WHERE i.prospect_id=p.id) camp FROM prospects p WHERE p.bounced_at IS NOT NULL`);
  log(`Rebonds enregistrés : ${JSON.stringify(rows.map((r) => ({ entreprise: r.name, adresse: String(r.email || '').replace(/^(.).*@/, '$1***@'), date: new Date(r.bounced_at).toISOString(), campagne: r.camp, erreur: String(r.err || '').slice(0, 300) })))}`);
}
/** Contrôle (sans envoi) d'une adresse candidate proposée à l'administrateur. */
export async function mxProbe(emails, log = console.log) {
  const { mxCheck } = await import('./campaigns.js');
  for (const e of emails) log(`Contrôle d'adresse candidate (aucun envoi) : ${e} → ${await mxCheck(e)}`);
}
/** CONTROL_SAMPLE=<jeton> : copie, à l'administrateur seul, du prochain premier e-mail de campagne qui partira (texte exact, liens neutres). Une fois par jeton. */
export async function controlSample(db, env = process.env, { send, buildMessage, config }, log = console.log) {
  const tok = String(env.CONTROL_SAMPLE || '').trim(); if (!tok || !config.adminEmail) return null;
  if (db.one("SELECT v FROM meta WHERE k='control_sample'")?.v === tok) return null;
  db.run("INSERT INTO meta(k,v) VALUES('control_sample',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", tok);
  const it = db.one("SELECT i.subject, i.message FROM campaign_items i JOIN campaigns c ON c.id=i.campaign_id WHERE c.name='Campagne n° 3' AND i.status='ready' ORDER BY i.id LIMIT 1");
  if (!it) return log('Copie de contrôle : aucun message prêt');
  const text = it.message.replace(/https?:\/\/\S+\/demo\/[\w-]+/g, `${config.baseUrl}/exemples`).replace(/(https?:\/\/\S+\/stop\/)[\w-]+/g, '$1controle');
  const S = config.smtp; const r = await send({ ...S, to: config.adminEmail, data: buildMessage({ from: S.from, fromName: S.fromName, to: config.adminEmail, subject: it.subject, text, unsubscribeUrl: `${config.baseUrl}/stop/controle` }) });
  log(`Copie de contrôle (texte exact de la campagne n° 3, administrateur seul) : objet « ${it.subject} » → ${String(r).slice(0, 60)}`);
}

/**
 * Exécution du 29/11 au soir (instruction de l'administrateur : « premier créneau autorisé », sans nouvelle validation) :
 * - messages aux partenaires disponibles dès maintenant (ils restent derrière les campagnes de prospection et sous le
 *   plafond quotidien commun ; seuls les horaires locaux et le plafond les retardent) ;
 * - Initiative Ouest Guyane : adresse officielle contact@initiative-ouestguyane.fr (document de l'État) utilisée si son
 *   domaine reçoit le courrier, à la place de l'ancienne adresse ; un seul message pour cet organisme.
 * - e-mail réel de vérification Brevo vers l'administrateur. Une seule fois.
 */
export async function executionDimanche(db, { sendTestEmail, adminEmail }, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='execution_2911_soir'")) return null;
  db.run("INSERT INTO meta(k,v) VALUES('execution_2911_soir',?)", String(Date.now()));
  const { mxCheck } = await import('./campaigns.js');
  const out = {};
  out.partenairesAvances = Number(db.run("UPDATE partner_outreach SET not_before=0 WHERE status='ready'").changes);
  const off = 'contact@initiative-ouestguyane.fr'; const v = await mxCheck(off); const old = db.one("SELECT id, email, status FROM partner_outreach WHERE org='Initiative Ouest Guyane'");
  const vOld = old ? await mxCheck(old.email) : null;
  out.initiativeOuestGuyane = { adresseOfficielle: `${off} → ${v}`, adresseProgrammee: old ? `${old.email} → ${vOld} (${old.status})` : 'absente', dejaProgrammee: !!old };
  if (old && old.status === 'ready' && v === 'ok' && !db.one('SELECT 1 FROM partner_outreach WHERE email=?', off)) { db.run('UPDATE partner_outreach SET email=? WHERE id=?', off, old.id); out.initiativeOuestGuyane.remplacee = true; }
  if (adminEmail) { try { const r = await sendTestEmail(adminEmail); out.testBrevo = r?.via === 'smtp' ? 'envoyé par OVH (repli : Brevo a refusé)' : r?.ok ? 'accepté par Brevo' : JSON.stringify(r).slice(0, 80); } catch (e) { out.testBrevo = 'échec : ' + String(e.message).slice(0, 120); } }
  log(`Exécution du 29/11 (soir) : ${JSON.stringify(out)}`);
  return out;
}

/** Brouillon automatique le plus récent figé sous le nom « Campagne n° 5 », trié comme la n° 4 (réseaux, groupes, plateformes, réservation déjà en ligne). Rien n'est validé. */
export function freezeCampaign5(db, log = console.log) {
  let c = db.one("SELECT id FROM campaigns WHERE name='Campagne n° 5' AND status!='canceled'");
  if (!c) {
    c = db.one("SELECT id FROM campaigns WHERE status='draft' AND channel='email' AND name LIKE 'Préparée automatiquement%' AND id>35 ORDER BY id DESC LIMIT 1");
    if (!c) return null; db.run("UPDATE campaigns SET name='Campagne n° 5' WHERE id=?", c.id); log(`Campagne ${c.id} figée sous le nom « Campagne n° 5 » (numéro interne ${c.id} : chaque brouillon automatique, e-mail ou appels, reçoit un numéro de base de données)`);
  }
  let n = 0;
  for (const it of db.all("SELECT i.id, p.name, p.email, p.site_flags FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=? AND i.status='ready'", c.id)) {
    let booking = false; try { booking = !!JSON.parse(it.site_flags || '{}').booking; } catch {}
    const why = isFranchise(it) ? "adresse d''un réseau, d''un groupe ou d''une plateforme" : booking ? 'réservation déjà proposée sur son site' : null;
    if (why) { db.run(`UPDATE campaign_items SET status='skipped', error='${why} (retiré avant validation)' WHERE id=?`, it.id); n++; }
  }
  if (n) log(`Campagne n° 5 : ${n} prospect(s) non pertinent(s) retiré(s)`);
  log(`Campagne n° 5, motifs de retrait : ${JSON.stringify(db.all("SELECT p.name, i.to_addr, i.error, p.website FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=? AND i.status='skipped'", c.id))}`);
  return c.id;
}
/** Page de paiement Stripe réellement accessible : la dernière session ouverte est demandée depuis le serveur (aucun paiement). */
export async function stripePageCheck(db, { stripe, fetch }, log = console.log) {
  try {
    const s = (await stripe('checkout/sessions', { limit: 5 }, 'GET')).data?.find((x) => x.status === 'open' && x.url);
    if (!s) return log('Page de paiement Stripe : aucune session ouverte à contrôler');
    const res = await fetch(s.url, { headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }, signal: AbortSignal.timeout(15000) });
    const html = await res.text();
    log(`Page de paiement Stripe (session ${s.id.slice(0, 14)}…, ${s.amount_total / 100} € ${String(s.currency).toUpperCase()}, statut ${s.status}) : HTTP ${res.status}, ${html.length} octets, ${/checkout|stripe/i.test(html) ? 'page Stripe Checkout servie' : 'contenu inattendu'}`);
  } catch (e) { log('Page de paiement Stripe : ' + e.message); }
}

/** Validation de la campagne n° 5 donnée par l'administrateur le 30/11/2026 (19 e-mails présentés). Destinataires recontrôlés ; une seule fois. */
export async function approveCampaign5(db, { resolveMx = null, now = Date.now() } = {}, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='campagne5_validee'")) return null;
  const c = db.one("SELECT id FROM campaigns WHERE name='Campagne n° 5' AND status='draft' AND channel='email'"); if (!c) return null;
  const { approveCampaign, mxCheck } = await import('./campaigns.js');
  const r = { verifiees: 0, ecartees: [] };
  for (const it of db.all("SELECT id, to_addr FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id)) {
    r.verifiees++; const v = await mxCheck(it.to_addr, resolveMx);
    if (v !== 'ok' && v !== 'indéterminé') { db.run("UPDATE campaign_items SET status='skipped', error=? WHERE id=?", `vérification avant envoi : ${v}`, it.id); r.ecartees.push(`${it.to_addr.replace(/^(.).*@/, '$1***@')} (${v})`); }
  }
  approveCampaign(db, c.id, now);
  r.pretes = db.one("SELECT COUNT(*) n FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id).n;
  db.run("INSERT INTO meta(k,v) VALUES('campagne5_validee',?)", String(now));
  db.run("INSERT INTO audit(action,detail,created_at) VALUES('campagne.validee',?,?)", `campagne ${c.id} « Campagne n° 5 » validée par l’administrateur le 30/11/2026 : ${r.pretes} e-mail(s) après vérification des destinataires`, now);
  log(`Campagne n° 5 validée (destinataires vérifiés) : ${JSON.stringify(r)}`);
  return r;
}

/**
 * Brouillon automatique e-mail le plus récent figé sous le prochain numéro (« Campagne n° 6 », puis 7…) dès qu'aucune
 * campagne numérotée n'attend de validation ; même tri que les n° 4 et 5. Rien n'est validé ni envoyé ici.
 */
export function freezeNextCampaign(db, log = console.log) {
  // Brouillon numéroté devenu vide (ses entreprises sont parties dans une campagne validée) : annulé, il ne bloque plus la suite
  const vides = Number(db.run("UPDATE campaigns SET status='canceled' WHERE status='draft' AND channel='email' AND name LIKE 'Campagne n° %' AND NOT EXISTS (SELECT 1 FROM campaign_items i WHERE i.campaign_id=campaigns.id AND i.status='ready')").changes);
  if (vides) log(`Brouillons numérotés vides annulés : ${vides}`);
  if (db.one("SELECT 1 FROM campaigns WHERE status='draft' AND channel='email' AND name LIKE 'Campagne n° %'")) return null;
  const last = db.one("SELECT MAX(CAST(substr(name, 13) AS INTEGER)) n FROM campaigns WHERE name LIKE 'Campagne n° %' AND status!='canceled'").n || 0;
  const c = db.one("SELECT id FROM campaigns WHERE status='draft' AND channel='email' AND name LIKE 'Préparée automatiquement%' ORDER BY id DESC LIMIT 1"); if (!c) return null;
  const name = `Campagne n° ${last + 1}`; db.run('UPDATE campaigns SET name=? WHERE id=?', name, c.id);
  let n = 0;
  for (const it of db.all("SELECT i.id, p.name, p.email, p.site_flags FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=? AND i.status='ready'", c.id)) {
    let booking = false; try { booking = !!JSON.parse(it.site_flags || '{}').booking; } catch {}
    const why = isFranchise(it) ? "adresse d''un réseau, d''un groupe ou d''une plateforme" : booking ? 'réservation déjà proposée sur son site' : null;
    if (why) { db.run(`UPDATE campaign_items SET status='skipped', error='${why} (retiré avant validation)' WHERE id=?`, it.id); n++; }
  }
  log(`Campagne ${c.id} figée sous le nom « ${name} » ; ${n} prospect(s) non pertinent(s) retiré(s)`);
  return c.id;
}

/** À chaque démarrage, les campagnes numérotées encore en brouillon sont retriées avec les règles en vigueur (réseaux, structures publiques, réservation déjà en ligne). */
export function cleanDraftCampaigns(db, log = console.log) {
  for (const c of db.all("SELECT id, name FROM campaigns WHERE status='draft' AND channel='email' AND name LIKE 'Campagne n° %'")) {
    const out = [];
    for (const it of db.all("SELECT i.id, p.name, p.email, p.website, p.site_status, p.site_flags FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=? AND i.status='ready'", c.id)) {
      const sb = siteBlocker(it);
      const why = isFranchise(it) ? "réseau, groupe, plateforme, structure publique ou adresse non valable" : sb && sb !== 'à vérifier' ? sb : null;
      if (why) { db.run(`UPDATE campaign_items SET status='skipped', error='${why.replace(/'/g, "''")} (retiré avant validation)' WHERE id=?`, it.id); out.push(`${it.name} (${why})`); continue; }
      // Site trouvé et analysé depuis la rédaction : le texte « aucun site identifié » est réécrit avant présentation
      if (it.site_flags && ['vieillissant', 'récent'].includes(it.site_status)) {
        const cur = db.one('SELECT message FROM campaign_items WHERE id=?', it.id);
        if (/identifier un site Internet|pas trouvé de site Internet/.test(cur?.message || '')) { const m = itemMessage(db, db.one('SELECT * FROM prospects WHERE id=(SELECT prospect_id FROM campaign_items WHERE id=?)', it.id), 'email', 0); db.run('UPDATE campaign_items SET message=?, subject=? WHERE id=?', m.text, m.subject, it.id); out.push(`${it.name} (message réécrit : site trouvé)`); }
      }
    }
    if (out.length) log(`${c.name} : ${out.length} retrait(s) avant présentation : ${JSON.stringify(out)}`);
  }
}

/**
 * Décision de l'administrateur du 30/11 : la campagne n° 6 (brouillon) reçoit les entreprises de Guyane déjà qualifiées
 * (adresse vérifiée, jamais contactées, hors réseaux et structures publiques) et Psy Régent en est retiré. Une seule fois.
 */
export function addGuyaneToCampaign6(db, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='campagne6_guyane'")) return null;
  const c = db.one("SELECT id FROM campaigns WHERE name='Campagne n° 6' AND status='draft' AND channel='email'"); if (!c) return null;
  db.run("UPDATE campaign_items SET status='skipped', error='retiré par l''administrateur (30/11)' WHERE campaign_id=? AND to_addr='psychologue.regent@gmail.com'", c.id);
  const cands = db.all(`SELECT p.* FROM prospects p WHERE p.dept='973' AND p.email_ok=1 AND p.status NOT IN ('optout') AND p.bounced_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM campaign_items i JOIN campaigns k ON k.id=i.campaign_id WHERE k.status!='canceled' AND k.channel='email' AND (i.prospect_id=p.id OR LOWER(i.to_addr)=LOWER(p.email)))
    AND NOT EXISTS (SELECT 1 FROM tenants t WHERE t.prospect_id=p.id AND t.status!='demo') ORDER BY p.potential DESC`);
  const added = [], skipped = [];
  for (const p of cands) {
    let booking = false; try { booking = !!JSON.parse(p.site_flags || '{}').booking; } catch {}
    if (isFranchise(p) || booking) { skipped.push(`${p.name} (${booking ? 'réservation déjà en ligne' : 'réseau, groupe ou structure publique'})`); continue; }
    const m = itemMessage(db, p, 'email', 0);
    db.run("INSERT OR IGNORE INTO campaign_items(campaign_id,prospect_id,to_addr,message,subject,status) VALUES(?,?,?,?,?,'ready')", c.id, p.id, p.email, m.text, m.subject);
    added.push(`${p.name} (${p.city})`);
  }
  db.run("INSERT INTO meta(k,v) VALUES('campagne6_guyane',?)", String(Date.now()));
  log(`Campagne n° 6 : ${added.length} entreprise(s) de Guyane ajoutée(s) ${JSON.stringify(added)} ; écartées ${JSON.stringify(skipped)} ; Psy Régent retiré`);
  return { added: added.length };
}

/** Campagne n° 6 : messages recalculés quand une forme juridique restait en fin de nom (ex. « Ogo Optic Sas »). Une seule fois. */
export function fixCampaign6Names(db, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='campagne6_noms'")) return null;
  const c = db.one("SELECT id FROM campaigns WHERE name='Campagne n° 6' AND status='draft' AND channel='email'"); if (!c) return null;
  const fixed = [];
  for (const it of db.all("SELECT p.*, i.id AS item_id FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=? AND i.status='ready' AND (i.subject LIKE '% Sas %' OR i.subject LIKE '% Sarl %')", c.id)) {
    const m = itemMessage(db, it, 'email', 0);
    db.run('UPDATE campaign_items SET message=?, subject=? WHERE id=?', m.text, m.subject, it.item_id); fixed.push(m.subject);
  }
  db.run("INSERT INTO meta(k,v) VALUES('campagne6_noms',?)", String(Date.now()));
  log(`Campagne n° 6 : ${fixed.length} objet(s) corrigé(s) ${JSON.stringify(fixed)}`);
  return fixed.length;
}

/**
 * Vérification du 30/11 sur les sites eux-mêmes (campagne n° 6) : retraits décidés une seule fois.
 * E.M.D.T.I.C : le site est celui d'une agence immobilière et l'adresse retenue (« accuil@ ») est mal orthographiée.
 * Un Temps pour Soi : le site indiqué n'existe plus, adresse non confirmable. Moody : exploite le restaurant La Villa,
 * qui a déjà un site complet avec page de réservation ; le message au nom « Moody » serait inadapté.
 * Ogo Optic : prise de rendez-vous en ligne déjà proposée. Prêt à Rouler : boutique en ligne complète ouverte en 2026.
 */
export function verifyCampaign6Sites(db, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='campagne6_sites'")) return null;
  const c = db.one("SELECT id FROM campaigns WHERE name='Campagne n° 6' AND status='draft' AND channel='email'"); if (!c) return null;
  const out = [];
  for (const [addr, why] of [['accuil@immojean.com', "site d'une agence immobilière, adresse mal orthographiée"], ['mcyftdevents@orange.fr', 'site indiqué inexistant, adresse non confirmable'],
    ['la.villa@wanadoo.fr', 'restaurant La Villa : site complet et page de réservation déjà en place'], ['ogo3@ogooptic.fr', 'prise de rendez-vous en ligne déjà proposée sur son site'],
    ['pretarouler973@gmail.com', 'boutique en ligne complète déjà en place']]) {
    const n = db.run("UPDATE campaign_items SET status='skipped', error=? WHERE campaign_id=? AND LOWER(to_addr)=? AND status='ready'", `${why} (vérifié sur le site le 30/11)`, c.id, addr).changes;
    if (n) out.push(`${addr} (${why})`);
  }
  db.run("INSERT INTO meta(k,v) VALUES('campagne6_sites',?)", String(Date.now()));
  log(`Campagne n° 6 : ${out.length} retrait(s) après vérification des sites ${JSON.stringify(out)}`);
  return out.length;
}

/**
 * Validation de l'administrateur du 30/11 : campagne n° 6 telle que présentée (8 e-mails, liste fermée) et 17 nouveaux partenaires
 * de Guyane (message déjà validé, ville adaptée). Destinataires vérifiés (serveur de messagerie) avant validation. Une seule fois.
 */
const C6_VALIDES = ['jrnmicroentreprise@gmail.com', 'sasmiovangnatilera@gmail.com', 'garage-alonzo@orange.fr', 'auto.eclair@orange.fr', 'hydrant.oi@hotmail.com', 'mirail53@free.fr', 'restaurantcotejardin@orange.fr', 'boubou38500@live.fr'];
export async function approveCampaign6AndGuyanePartners(db, { resolveMx = null, now = Date.now() } = {}, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='campagne6_partenaires2_valides'")) return null;
  const { approveCampaign, mxCheck } = await import('./campaigns.js');
  const out = {};
  const c = db.one("SELECT id FROM campaigns WHERE name='Campagne n° 6' AND status='draft' AND channel='email'");
  if (!c) return null; // base sans cette campagne (installation neuve, tests) : rien à faire, démarrage non retardé
  {
    const r = { verifiees: 0, ecartees: [], horsListe: [] };
    for (const it of db.all("SELECT id, to_addr FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id)) {
      if (!C6_VALIDES.includes(String(it.to_addr).toLowerCase())) { db.run("UPDATE campaign_items SET status='skipped', error='non présenté dans la version validée le 30/11' WHERE id=?", it.id); r.horsListe.push(it.to_addr.replace(/^(.).*@/, '$1***@')); continue; }
      r.verifiees++; const v = await mxCheck(it.to_addr, resolveMx);
      if (v !== 'ok' && v !== 'indéterminé') { db.run("UPDATE campaign_items SET status='skipped', error=? WHERE id=?", `vérification avant envoi : ${v}`, it.id); r.ecartees.push(`${it.to_addr.replace(/^(.).*@/, '$1***@')} (${v})`); }
    }
    approveCampaign(db, c.id, now);
    r.pretes = db.one("SELECT COUNT(*) n FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id).n;
    db.run("INSERT INTO audit(action,detail,created_at) VALUES('campagne.validee',?,?)", `campagne ${c.id} « Campagne n° 6 » validée par l’administrateur le 30/11/2026 : ${r.pretes} e-mail(s)`, now);
    out.campagne6 = r;
  }
  const list = JSON.parse((await import('node:fs')).readFileSync(new URL('./partenaires-guyane-lot2.json', import.meta.url), 'utf8'));
  const p = { chargees: 0, ecartees: [], dejaPresentes: 0 };
  for (const x of list) {
    if (db.one('SELECT 1 FROM partner_outreach WHERE LOWER(email)=?', x.email.toLowerCase())) { p.dejaPresentes++; continue; }
    const v = await mxCheck(x.email, resolveMx);
    const st = v === 'ok' || v === 'indéterminé' ? 'ready' : 'skipped';
    db.run('INSERT INTO partner_outreach(org,territoire,postal,pertinence,email,subject,message,status,error,not_before,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', x.org, x.territoire, x.postal, x.pertinence, x.email, x.subject, x.text, st, st === 'skipped' ? `vérification avant validation : ${v}` : null, 0, now);
    if (st === 'ready') p.chargees++; else p.ecartees.push(`${x.org} (${v})`);
  }
  db.run("INSERT INTO audit(action,detail,created_at) VALUES('partenaires.valides',?,?)", `${p.chargees} nouveau(x) partenaire(s) de Guyane validé(s) par l’administrateur le 30/11/2026`, now);
  out.partenairesGuyane = p;
  db.run("INSERT INTO meta(k,v) VALUES('campagne6_partenaires2_valides',?)", String(now));
  log(`Validation du 30/11 appliquée (destinataires vérifiés) : ${JSON.stringify(out)}`);
  return out;
}

/** Résultats réels de chaque campagne envoyée : envois, relances, démonstrations ouvertes (compteur anonyme), réponses, inscriptions, abonnés. */
export async function campaignResults(db, log = console.log) {
  const { campaignFunnel } = await import('./campaigns.js');
  const out = [];
  for (const c of db.all("SELECT id, name FROM campaigns WHERE channel='email' AND status='approved' ORDER BY id")) {
    const f = campaignFunnel(db, c.id);
    const demos = db.one("SELECT COALESCE(SUM(n),0) n FROM funnel WHERE step='demo_campagne' AND channel=?", `campagne:${c.id}`).n;
    out.push({ campagne: c.name, envoyes: f.steps[0] || 0, relance1: f.steps[1] || 0, relance2: f.steps[2] || 0, enAttente: f.waiting, demosOuvertes: demos, reponses: f.replied, refus: f.lost, oppositions: f.optout, rebonds: f.bounced, inscriptions: f.signups, abonnes: f.paying });
  }
  log(`Résultats des campagnes : ${JSON.stringify(out)}`);
  // Comptes comptés comme « inscriptions réelles » : vérification qu'aucun test ou contrôle n'y figure
  log(`Inscriptions comptées comme réelles : ${JSON.stringify(db.all("SELECT id, name, status, COALESCE(source,'') source, COALESCE(internal,0) internal, prospect_id, datetime(created_at/1000,'unixepoch') cree FROM tenants t WHERE t.example=0 AND COALESCE(t.internal,0)=0 AND t.status!='demo' AND COALESCE(t.source,'')!='autotest' AND COALESCE(t.source,'') NOT LIKE 'utm:controle%'"))}`);
  return out;
}

/** Campagne n° 7 (brouillon) : 3 entreprises retirées après vérification (30/11). Une seule fois. */
export function trimCampaign7(db, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='campagne7_retraits'")) return null;
  const c = db.one("SELECT id FROM campaigns WHERE name='Campagne n° 7' AND status='draft' AND channel='email'"); if (!c) return null;
  let n = 0;
  for (const [addr, why] of [['reservation@loccarro.fr', 'réservations déjà prises (annulation gratuite annoncée sur son site)'], ['contact@piecesenstock.gf', 'grossiste en pièces : rendez-vous sans intérêt pour lui'], ['contact@touletmedical.re', 'vente de matériel médical : rendez-vous sans intérêt pour lui']])
    n += db.run("UPDATE campaign_items SET status='skipped', error=? WHERE campaign_id=? AND LOWER(to_addr)=? AND status='ready'", `${why} (retiré avant validation)`, c.id, addr).changes;
  db.run("INSERT INTO meta(k,v) VALUES('campagne7_retraits',?)", String(Date.now()));
  log(`Campagne n° 7 : ${n} retrait(s) après vérification`);
  return n;
}

/**
 * Validation de l'administrateur du 30/11 : nouveau modèle d'e-mail, offre A et campagne n° 7 (9 e-mails, liste fermée).
 * Les textes de la campagne n° 7 sont réécrits avec le nouveau modèle, les adresses vérifiées, puis la campagne validée. Une seule fois.
 */
const C7_VALIDES = ['techauto.garage@gmail.com', 'contact@ellen-energy-center.com', 'contact@maison-rouge.fr', 'besc@besc.re', 'haut.ministere@hotmail.fr', 'londonpub@wanadoo.fr', 'hello@anyteas.fr', 'contact@le-taj.com', 'restaurant_sanpetrus@yahoo.fr'];
export async function approveCampaign7(db, { resolveMx = null, now = Date.now() } = {}, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='campagne7_validee'")) return null;
  const c = db.one("SELECT id FROM campaigns WHERE name='Campagne n° 7' AND status='draft' AND channel='email'"); if (!c) return null;
  const { approveCampaign, mxCheck } = await import('./campaigns.js');
  const r = { verifiees: 0, reecrites: 0, ecartees: [], horsListe: 0 };
  for (const it of db.all("SELECT id, to_addr, prospect_id FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id)) {
    if (!C7_VALIDES.includes(String(it.to_addr).toLowerCase())) { db.run("UPDATE campaign_items SET status='skipped', error='non présenté dans la version validée le 30/11' WHERE id=?", it.id); r.horsListe++; continue; }
    const p = db.one('SELECT * FROM prospects WHERE id=?', it.prospect_id);
    const m = itemMessage(db, p, 'email', 0); db.run('UPDATE campaign_items SET message=?, subject=? WHERE id=?', m.text, m.subject, it.id); r.reecrites++;
    r.verifiees++; const v = await mxCheck(it.to_addr, resolveMx);
    if (v !== 'ok' && v !== 'indéterminé') { db.run("UPDATE campaign_items SET status='skipped', error=? WHERE id=?", `vérification avant envoi : ${v}`, it.id); r.ecartees.push(`${it.to_addr.replace(/^(.).*@/, '$1***@')} (${v})`); }
  }
  approveCampaign(db, c.id, now);
  r.pretes = db.one("SELECT COUNT(*) n FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id).n;
  db.run("INSERT INTO meta(k,v) VALUES('campagne7_validee',?)", String(now));
  db.run("INSERT INTO audit(action,detail,created_at) VALUES('campagne.validee',?,?)", `campagne ${c.id} « Campagne n° 7 » validée par l’administrateur le 30/11/2026 (nouveau modèle) : ${r.pretes} e-mail(s)`, now);
  db.run("INSERT INTO audit(action,detail,created_at) VALUES('offre.lancement',?,?)", 'Offre A validée par l’administrateur le 30/11/2026 : mise en service offerte aux 10 premiers clients abonnés', now);
  log(`Campagne n° 7 validée avec le nouveau modèle (destinataires vérifiés) : ${JSON.stringify(r)}`);
  const one = db.one("SELECT to_addr, subject, message FROM campaign_items WHERE campaign_id=? AND status='ready' LIMIT 1", c.id);
  if (one) log(`Exemple réel du nouveau modèle (campagne n° 7) — À : ${one.to_addr} — Objet : ${one.subject} ⏎ ${String(one.message).replace(/\r?\n/g, ' ⏎ ')}`);
  return r;
}

/** Correction du 30/11 : le compte d'essai des e-mails créé le 27/11 (« Test E-mails », supprimé ensuite) est un test interne. */
export function fixTestSignup(db, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='test_signup_87_interne'")) return null;
  const n = db.run("UPDATE tenants SET internal=1 WHERE id=87 AND name='(supprimé)' AND status='canceled' AND created_at BETWEEN ? AND ?", Date.parse('2026-11-27T10:00:00Z'), Date.parse('2026-11-27T11:00:00Z')).changes;
  if (n) db.run("INSERT INTO audit(tenant_id,action,detail,created_at) VALUES(87,'admin.interne','compte de test des e-mails du 27/11 classé interne (aucune suppression)',?)", Date.now());
  db.run("INSERT INTO meta(k,v) VALUES('test_signup_87_interne',?)", String(Date.now()));
  log(`Compte de test du 27/11 classé interne : ${n}`);
  return n;
}

/** Directive du 30/11 (grande échelle) : un brouillon numéroté minuscule, jamais présenté, est annulé pour être refait en grand. Une seule fois. */
export function regroupSmallDraft(db, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='regroupement_brouillon_30_11'")) return null;
  db.run("INSERT INTO meta(k,v) VALUES('regroupement_brouillon_30_11',?)", String(Date.now()));
  const c = db.one("SELECT c.id, c.name, (SELECT COUNT(*) FROM campaign_items i WHERE i.campaign_id=c.id AND i.status='ready') n FROM campaigns c WHERE c.status='draft' AND c.channel='email' AND c.name LIKE 'Campagne n° %' ORDER BY c.id DESC LIMIT 1");
  if (!c || c.n >= 30) return null;
  db.run("UPDATE campaigns SET status='canceled' WHERE id=?", c.id);
  log(`${c.name} (${c.n} entreprises, jamais présentée) annulée : elle sera refaite en grand avec les règles du 30/11`);
  return c.id;
}

/** 30/11 : brouillon « Campagne n° 8 » (84 entreprises) refait après correction du ciblage (retraits définitifs, adresses fictives ou d'un autre domaine). Jamais présenté. */
export function rebuildCampaign8(db, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='refonte_campagne8'")) return null;
  db.run("INSERT INTO meta(k,v) VALUES('refonte_campagne8',?)", String(Date.now()));
  const c = db.one("SELECT id FROM campaigns WHERE name='Campagne n° 8' AND status='draft' AND channel='email'"); if (!c) return null;
  db.run("UPDATE campaigns SET status='canceled' WHERE id=?", c.id);
  db.run("UPDATE campaigns SET status='canceled' WHERE status='draft' AND channel='email' AND name LIKE 'Préparée automatiquement%'");
  log(`Campagne n° 8 (brouillon ${c.id}) annulée pour être refaite avec le ciblage corrigé`);
  return c.id;
}

/** Campagne n° 8 (brouillon) : 9 entreprises retirées après relecture du 30/11 (adresse d'une autre société ou d'une chaîne, activité sans besoin). Une seule fois. */
export function trimCampaign8(db, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='campagne8_retraits'")) return null;
  const c = db.one("SELECT id FROM campaigns WHERE name='Campagne n° 8' AND status='draft' AND channel='email'"); if (!c) return null;
  const out = [];
  for (const [a, w] of [['contact@booshb.com', 'adresse d’une autre société'], ['contact@restaurants-niort.com', 'adresse d’un groupe de restaurants'], ['mantes@soprano-restaurant.fr', 'restaurant d’une chaîne'],
    ['contact@whatiseat.com', 'adresse d’une plateforme'], ['lessavonsdhelene@gmail.com', 'adresse d’une autre activité (savonnerie)'], ['hugo-ruiz@vpn-autos.fr', 'adresse d’une autre société'],
    ['contact@graphismeensemble.fr', 'agence de graphisme : concurrente'], ['contact@dadymedical.fr', 'vente de matériel médical : pas de besoin de réservation'], ['contact@medicopack.fr', 'vente de matériel médical : pas de besoin de réservation']]) {
    if (db.run("UPDATE campaign_items SET status='skipped', error=? WHERE campaign_id=? AND LOWER(to_addr)=? AND status='ready'", `${w} (retiré avant validation, relecture du 30/11)`, c.id, a).changes) out.push(a);
  }
  db.run("INSERT INTO meta(k,v) VALUES('campagne8_retraits',?)", String(Date.now()));
  log(`Campagne n° 8 : ${out.length} retrait(s) après relecture ; restent ${db.one("SELECT COUNT(*) n FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id).n}`);
  return out.length;
}

/** Validation de l'administrateur du 30/11 : campagne n° 8 telle que présentée (59 e-mails, liste fermée, textes inchangés). Adresses vérifiées. Une seule fois. */
const C8_VALIDES = ["contact@thekourouenglishclub.fr", "arkanxenergies@gmail.com", "rksyconstruction@gmail.com", "tibatoburger@gmail.com", "otopssecurite@gmail.com", "drupa.angenieux@gmail.com", "richiccars@gmail.com", "combani@maylunettes.com", "contact@caressecream.com", "contact@technique-antilles.fr", "info@kreyolcare.com", "info@kazamariegalante.com", "contact@priscilocksart.fr", "groupesunov971@gmail.com", "contact@studioinov.fr", "contact@runscootlocation.fr", "contact@enbienmeme.re", "contact@ironforma.re", "contact@prepahub.re", "ote.flo430@gmail.com", "bureau@dubard-automatismes.re", "maisonvelihama@gmail.com", "contact@ileenglace.re", "resa@edenlocation.fr", "barestaurantlacigale@gmail.com", "lacrepesaffiche@gmail.com", "palaisdesrizieres@hotmail.fr", "contact.procar16@gmail.com", "andradekevin893@gmail.com", "rsp.reparate1@outlook.fr", "autoprovierzon@gmail.com", "merakibourges@gmail.com", "unairdefamille.restaurant@gmail.com", "contact@jupjup.fr", "2namaste.inde@gmail.com", "basilicandco.blois@gmail.com", "contact@espritdetente.com", "bda.direction@gmail.com", "mgodefroy@live.fr", "brasserie1901@orange.fr", "lacucina@sfr.fr", "info@la-belle-etoile.fr", "contact@yousushi.fr", "contact@restaurant-le-beauregard.fr", "info@ecrinsaveurs.com", "info@lerockefeller.fr", "contact@bar-le-cygne.fr", "elayachi.aziz@neuf.fr", "tacos.ermont@gmail.com", "lougesu@gmail.com", "christophe.gorbella@gmail.com", "contact@hippocampe-vichy.fr", "gregory@poncelet.fr", "htomayan@yahoo.com", "estelledu168@hotmail.com", "dsm.tribal@gmail.com", "marreemid@orange.fr", "contact@lebhv.com", "sidiahmedselles@gmail.com"];
export async function approveCampaign8(db, { resolveMx = null, now = Date.now() } = {}, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='campagne8_validee'")) return null;
  const c = db.one("SELECT id FROM campaigns WHERE name='Campagne n° 8' AND status='draft' AND channel='email'"); if (!c) return null;
  const { approveCampaign, mxCheck } = await import('./campaigns.js');
  const r = { verifiees: 0, ecartees: [], horsListe: 0 };
  for (const it of db.all("SELECT id, to_addr FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id)) {
    if (!C8_VALIDES.includes(String(it.to_addr).toLowerCase())) { db.run("UPDATE campaign_items SET status='skipped', error='non présenté dans la version validée le 30/11' WHERE id=?", it.id); r.horsListe++; continue; }
    r.verifiees++; const v = await mxCheck(it.to_addr, resolveMx);
    if (v !== 'ok' && v !== 'indéterminé') { db.run("UPDATE campaign_items SET status='skipped', error=? WHERE id=?", `vérification avant envoi : ${v}`, it.id); r.ecartees.push(`${it.to_addr.replace(/^(.).*@/, '$1***@')} (${v})`); }
  }
  approveCampaign(db, c.id, now);
  r.pretes = db.one("SELECT COUNT(*) n FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id).n;
  db.run("INSERT INTO meta(k,v) VALUES('campagne8_validee',?)", String(now));
  db.run("INSERT INTO audit(action,detail,created_at) VALUES('campagne.validee',?,?)", `campagne ${c.id} « Campagne n° 8 » validée par l’administrateur le 30/11/2026 : ${r.pretes} e-mail(s)`, now);
  log(`Campagne n° 8 validée (destinataires vérifiés) : ${JSON.stringify(r)}`);
  return r;
}

/**
 * Décision du propriétaire du 30/11 : abonnement sans engagement. Les e-mails validés mais pas encore envoyés sont mis en
 * cohérence (seule la mention de l'engagement change ; le reste du texte validé est intact). Une seule fois.
 */
export function removeCommitmentFromPending(db, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='sans_engagement_messages'")) return null;
  const subs = [
    [', engagement de 12 mois.', ', sans engagement.'],
    ["c'est à partir de 79 € HT par mois ; les frais de mise en service et l'engagement sont indiqués clairement avant tout paiement.", "c'est à partir de 79 € HT par mois, sans engagement ; les frais de mise en service sont indiqués clairement avant tout paiement."],
    ['puis abonnement avec engagement de 12 mois ;', 'puis abonnement mensuel sans engagement, résiliable à tout moment ;'],
  ];
  let n = 0;
  for (const it of db.all("SELECT id, message FROM campaign_items WHERE status='ready' AND (message LIKE '%engagement%')")) {
    let m = it.message; for (const [a, b] of subs) m = m.split(a).join(b);
    if (m !== it.message) { db.run('UPDATE campaign_items SET message=? WHERE id=?', m, it.id); n++; }
  }
  const reste = db.one("SELECT COUNT(*) n FROM campaign_items WHERE status='ready' AND message LIKE '%engagement de 12 mois%'").n;
  db.run("INSERT INTO meta(k,v) VALUES('sans_engagement_messages',?)", String(Date.now()));
  db.run("INSERT INTO audit(action,detail,created_at) VALUES('offre.sans_engagement',?,?)", `Abonnement sans engagement (décision du propriétaire du 30/11/2026) : ${n} e-mail(s) en attente mis en cohérence`, Date.now());
  log(`Sans engagement : ${n} e-mail(s) en attente mis en cohérence ; mentions « engagement de 12 mois » restantes : ${reste}`);
  return n;
}

/** Suite du 30/11 : formulations plus anciennes de l'engagement dans les messages en attente (e-mails, appels, SMS). Une seule fois. */
export function removeCommitmentVariants(db, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='sans_engagement_variantes'")) return null;
  const rules = [
    [/,? ?avec (un )?engagement de 12 mois seulement si vous continuez après l[’']essai/g, ', sans engagement'],
    [/,? ?avec (un )?engagement de 12 mois/g, ', sans engagement'],
    [/ et (un )?engagement de 12 mois/g, ', sans engagement'],
    [/,? ?engagement de 12 mois/g, ', sans engagement'],
    [/Engagement de 12 mois/g, 'Sans engagement'],
  ];
  let n = 0; const exemples = [];
  for (const it of db.all("SELECT id, message FROM campaign_items WHERE status='ready' AND message LIKE '%ngagement de 12 mois%'")) {
    let m = it.message; for (const [re, b] of rules) m = m.replace(re, b);
    if (m !== it.message) { db.run('UPDATE campaign_items SET message=? WHERE id=?', m, it.id); n++; }
  }
  for (const it of db.all("SELECT message FROM campaign_items WHERE status='ready' AND message LIKE '%12 mois%' LIMIT 3")) exemples.push((/.{0,80}12 mois.{0,40}/s.exec(it.message) || [''])[0]);
  const reste = db.one("SELECT COUNT(*) n FROM campaign_items WHERE status='ready' AND message LIKE '%12 mois%'").n;
  db.run("INSERT INTO meta(k,v) VALUES('sans_engagement_variantes',?)", String(Date.now()));
  log(`Sans engagement (variantes) : ${n} message(s) corrigé(s) ; mentions « 12 mois » restantes : ${reste} ${JSON.stringify(exemples)}`);
  return n;
}
/**
 * 01/12 : remise en ordre après analyse.
 * 1. Réponses automatiques déjà reçues (CCI Toulouse, Ordre des experts-comptables, et toute réponse de prospect qui en est une) :
 *    reclassées « automatique », jamais comptées comme réponses commerciales ; relances rétablies pour les prospects concernés.
 * 2. Messages validés retirés à tort sur une erreur passagère (délai SMTP dépassé, 4xx) : remis à envoyer.
 * 3. Rebonds : origine de chaque adresse journalisée pour corriger la source.
 */
export async function cleanupDeliverability(db, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='nettoyage_delivrabilite_0112'")) return null;
  const { isAutoReply } = await import('./imap.js');
  const out = { partenaires: 0, prospects: 0, remisEnEnvoi: 0 };
  for (const [email, txt] of [['accueil@toulouse.cci.fr', 'accusé de réception automatique (orientation sous 48 h ouvrées)'], ['communication@experts-comptables.org', 'réponse automatique : adresse qui ne traite plus les demandes, passer par le formulaire en ligne']]) {
    out.partenaires += Number(db.run("UPDATE partner_outreach SET error=? WHERE LOWER(email)=? AND status='sent'", `réponse automatique : ${txt}`, email).changes);
  }
  for (const c of db.all("SELECT c.id, c.prospect_id, c.note FROM contacts c WHERE c.channel='email' AND c.outcome='reponse'")) {
    if (!isAutoReply({ subject: c.note.split('\n')[0] || '' }, c.note)) continue;
    db.run("UPDATE contacts SET outcome='automatique' WHERE id=?", c.id); out.prospects++;
    if (!db.one("SELECT 1 FROM contacts WHERE prospect_id=? AND channel='email' AND outcome IN ('reponse','refus','opposition')", c.prospect_id)) {
      db.run('UPDATE prospects SET replied_at=NULL WHERE id=?', c.prospect_id);
      db.run("UPDATE campaign_items SET next_at=COALESCE(next_at, ?) WHERE prospect_id=? AND status='sent' AND step<2", Date.now() + 864e5, c.prospect_id);
    }
  }
  out.remisEnEnvoi = Number(db.run(`UPDATE campaign_items SET status='ready', error='remis à envoyer : erreur passagère le premier jour' WHERE status='skipped' AND (error LIKE 'Délai SMTP%' OR error LIKE 'SMTP 4%' OR error LIKE '%ECONNRESET%' OR error LIKE '%ETIMEDOUT%' OR error LIKE '%socket%')
    AND NOT EXISTS (SELECT 1 FROM campaign_sends s WHERE s.item_id=campaign_items.id) AND campaign_id IN (SELECT id FROM campaigns WHERE status='approved')
    AND prospect_id IN (SELECT id FROM prospects WHERE status NOT IN ('optout','converted','lost') AND bounced_at IS NULL)`).changes);
  const rebonds = db.all("SELECT p.name, p.website, p.contact_source, p.email, p.site_status FROM prospects p WHERE p.bounced_at IS NOT NULL ORDER BY p.bounced_at DESC LIMIT 20")
    .map((p) => ({ entreprise: p.name, domaine: String(p.email || '').split('@')[1] || '', site: p.website || '', source: p.contact_source || '', siteStatut: p.site_status || '' }));
  db.run("INSERT INTO meta(k,v) VALUES('nettoyage_delivrabilite_0112',?)", JSON.stringify(out));
  log(`Délivrabilité (01/12) : ${JSON.stringify(out)} ; origine des rebonds : ${JSON.stringify(rebonds)}`);
  return out;
}
/** Validation du propriétaire du 01/12 (« Je valide ») : campagne n° 9, exactement les 2 messages présentés dans le dossier du jour. */
const C9_VALIDES = ['go2drive13@gmail.com', 'zolaconduite@gmail.com'];
export async function approveCampaign9(db, { resolveMx = null, now = Date.now() } = {}, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='campagne9_validee'")) return null;
  const c = db.one("SELECT id FROM campaigns WHERE name='Campagne n° 9' AND status='draft' AND channel='email'"); if (!c) return null;
  const { approveCampaign, mxCheck } = await import('./campaigns.js');
  const r = { verifiees: 0, ecartees: [], horsListe: 0 };
  for (const it of db.all("SELECT id, to_addr FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id)) {
    if (!C9_VALIDES.includes(String(it.to_addr).toLowerCase())) { db.run("UPDATE campaign_items SET status='skipped', error='non présenté dans la version validée le 01/12' WHERE id=?", it.id); r.horsListe++; continue; }
    r.verifiees++; const v = await mxCheck(it.to_addr, resolveMx);
    if (v !== 'ok' && v !== 'indéterminé') { db.run("UPDATE campaign_items SET status='skipped', error=? WHERE id=?", `vérification avant envoi : ${v}`, it.id); r.ecartees.push(`${it.to_addr.replace(/^(.).*@/, '$1***@')} (${v})`); }
  }
  approveCampaign(db, c.id, now);
  r.pretes = db.one("SELECT COUNT(*) n FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id).n;
  db.run("INSERT INTO meta(k,v) VALUES('campagne9_validee',?)", String(now));
  db.run("INSERT INTO audit(action,detail,created_at) VALUES('campagne.validee',?,?)", `campagne ${c.id} « Campagne n° 9 » validée par l’administrateur le 01/12/2026 : ${r.pretes} e-mail(s)`, now);
  log(`Campagne n° 9 validée (destinataires vérifiés) : ${JSON.stringify(r)}`);
  return r;
}
/**
 * Accord du propriétaire du 04/12 (« Ok pour ECAM ») : ECAM Guyane a changé d'adresse. Le message de partenariat déjà validé
 * et envoyé à l'ancienne adresse est renvoyé, sans aucune modification, à la nouvelle adresse indiquée par l'associé. Une seule fois.
 */
export function resendEcamNewAddress(db, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='ecam_nouvelle_adresse'")) return null;
  const old = db.one("SELECT * FROM partner_outreach WHERE LOWER(email)='ecam973@gmail.com'"); if (!old) return null;
  db.run("UPDATE partner_outreach SET error='adresse remplacée par gleveque@ecam97.fr (réponse du 03/12)' WHERE id=?", old.id);
  const r = db.run("INSERT OR IGNORE INTO partner_outreach(org,territoire,postal,pertinence,email,subject,message,status,created_at) VALUES(?,?,?,?,?,?,?,'ready',?)",
    old.org, old.territoire, old.postal, old.pertinence, 'gleveque@ecam97.fr', old.subject, old.message, Date.now());
  db.run("INSERT INTO meta(k,v) VALUES('ecam_nouvelle_adresse',?)", String(Date.now()));
  db.run("INSERT INTO audit(action,detail,created_at) VALUES('partenaire.valide',?,?)", 'ECAM Guyane : message validé renvoyé à la nouvelle adresse (accord du propriétaire du 04/12)', Date.now());
  log(`ECAM Guyane : message de partenariat validé programmé vers la nouvelle adresse (${Number(r.changes)} ajout)`);
  return Number(r.changes);
}
/**
 * Validation du propriétaire du 04/12 (« Je valide la campagne numéro 10 ») : le brouillon 253 présenté dans le dossier du jour,
 * limité aux 300 adresses présentées (liste figée). Si la préparation automatique l'a remplacé entre-temps, c'est bien lui
 * (et ses textes) qui est validé ; les mêmes entreprises sont retirées des brouillons plus récents (jamais deux envois).
 */
export async function approveCampaign10(db, { resolveMx = null, now = Date.now(), id = 253, valides = null } = {}, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='campagne10_validee'")) return null;
  const c = db.one("SELECT id, status FROM campaigns WHERE id=? AND channel='email' AND status IN ('draft','canceled')", id); if (!c) return null;
  const list = new Set(valides || JSON.parse(fs.readFileSync(new URL('./campagne10-valides.json', import.meta.url), 'utf8')));
  const { approveCampaign, mxCheck } = await import('./campaigns.js');
  const r = { verifiees: 0, ecartees: [], horsListe: 0, dejaAilleurs: 0 };
  for (const it of db.all("SELECT id, to_addr, prospect_id FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id)) {
    const a = String(it.to_addr || '').toLowerCase();
    if (!list.has(a)) { db.run("UPDATE campaign_items SET status='skipped', error='non présenté dans la version validée le 04/12' WHERE id=?", it.id); r.horsListe++; continue; }
    if (db.one("SELECT 1 FROM campaign_items i JOIN campaigns k ON k.id=i.campaign_id WHERE k.status='approved' AND i.id!=? AND (LOWER(i.to_addr)=? OR i.prospect_id=?) AND i.status IN ('ready','sent')", it.id, a, it.prospect_id)) { db.run("UPDATE campaign_items SET status='skipped', error='déjà dans une campagne validée' WHERE id=?", it.id); r.dejaAilleurs++; continue; }
    r.verifiees++; const v = await mxCheck(it.to_addr, resolveMx);
    if (v !== 'ok' && v !== 'indéterminé') { db.run("UPDATE campaign_items SET status='skipped', error=? WHERE id=?", `vérification avant envoi : ${v}`, it.id); r.ecartees.push(`${a.replace(/^(.).*@/, '$1***@')} (${v})`); }
  }
  db.run("UPDATE campaigns SET status='draft', name='Campagne n° 10' WHERE id=?", c.id);
  approveCampaign(db, c.id, now);
  // Les mêmes entreprises ne restent pas dans un brouillon plus récent
  db.run("UPDATE campaign_items SET status='skipped', error='déjà dans la campagne n° 10' WHERE status='ready' AND campaign_id IN (SELECT id FROM campaigns WHERE status='draft' AND channel='email') AND prospect_id IN (SELECT prospect_id FROM campaign_items WHERE campaign_id=? AND status='ready')", c.id);
  r.pretes = db.one("SELECT COUNT(*) n FROM campaign_items WHERE campaign_id=? AND status='ready'", c.id).n;
  db.run("INSERT INTO meta(k,v) VALUES('campagne10_validee',?)", String(now));
  db.run("INSERT INTO audit(action,detail,created_at) VALUES('campagne.validee',?,?)", `campagne ${c.id} « Campagne n° 10 » validée par l’administrateur le 04/12/2026 : ${r.pretes} e-mail(s)`, now);
  log(`Campagne n° 10 validée (destinataires vérifiés) : ${JSON.stringify(r)}`);
  return r;
}
/** 04/12 : incidents déjà corrigés (lecture OpenStreetMap, délais passagers) et état « mode prudent » clos, une seule fois. */
export function closeFixedIncidents(db, log = console.log) {
  if (db.one("SELECT 1 FROM meta WHERE k='incidents_corriges_0412'")) return null;
  const n = Number(db.run(`UPDATE incidents SET resolved_at=? WHERE resolved_at IS NULL AND (message LIKE 'Unexpected token%' OR message LIKE '%aborted due to timeout%' OR message LIKE 'Envoi refusé : Délai SMTP%' OR message LIKE 'Plafond d''envoi ramené%')`, Date.now()).changes);
  db.run("INSERT INTO meta(k,v) VALUES('incidents_corriges_0412',?)", String(n));
  log(`Incidents déjà corrigés clos : ${n}`);
  return n;
}
