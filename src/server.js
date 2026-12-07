import http from 'node:http';
import { config, envProblems } from './config.js';
import { openDb } from './db.js';
import { createApp } from './app.js';
import fs from 'node:fs';
import { startScheduler } from './jobs.js';
import { restore, migrateFrom, createBackup, remoteConfigured } from './backup.js';

const problems = envProblems();
if (problems.length) { console.error(`Configuration refusée (${config.appEnv}) :\n- ` + problems.join('\n- ')); process.exit(1); }

// Serveur neuf (disque vide) : on repart automatiquement de la dernière sauvegarde.
let restoredFrom = null;
if (config.restoreOnBoot && !fs.existsSync(config.dbPath)) {
  try { const r = await restore(config.dbPath); restoredFrom = r.restored; console.log(`Base restaurée depuis ${r.restored}`); }
  catch (e) {
    // Aucune sauvegarde : premier démarrage, on part d'une base neuve. Toute autre erreur (réseau, clé, fichier altéré) :
    // on refuse de démarrer, pour ne jamais remplacer les bonnes sauvegardes par une base vide.
    if (e.message !== 'Aucune sauvegarde disponible') { console.error(`Restauration impossible, démarrage refusé : ${e.message}`); process.exit(1); }
    if (process.env.MIGRATE_FROM_ENV) {
      // Premier démarrage de la production : reprise de la sauvegarde vérifiée de la recette (MIGRATE_FROM_ENV + MIGRATE_FROM_BACKUP)
      try { const m = await migrateFrom(config.dbPath, { fromEnv: process.env.MIGRATE_FROM_ENV.trim(), name: (process.env.MIGRATE_FROM_BACKUP || '').trim() }); restoredFrom = m.migrated; console.log(`Migration réussie depuis ${m.migrated} : ${JSON.stringify(m.counts)}`); }
      catch (e2) { console.error(`Migration impossible, démarrage refusé : ${e2.message}`); process.exit(1); }
    } else if (config.isProd && remoteConfigured() && process.env.FRESH_START !== '1') {
      // Production sans sauvegarde ni migration : jamais de base vide implicite (données perdues sans que personne ne le voie)
      console.error('Production : aucune sauvegarde et aucune migration configurée, démarrage refusé (FRESH_START=1 pour une base neuve volontaire).'); process.exit(1);
    } else console.log('Aucune sauvegarde : nouvelle base.');
  }
}
{ const { cleanTempCopies } = await import('./disk.js'); cleanTempCopies(config.dbPath); }
const db = openDb(config.dbPath, { appEnv: config.appEnv });
try { db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) { console.log('Point de contrôle du journal : ' + e.message); }
{ const { dbSizeReport } = await import('./disk.js'); dbSizeReport(db); }
// Trace de la dernière restauration, visible dans /health (preuve que la reprise après redémarrage fonctionne)
if (restoredFrom) db.run("INSERT INTO meta(k,v) VALUES('restored_from',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", `${restoredFrom} @ ${new Date().toISOString()}`);
// Après une migration : première sauvegarde de l'environnement cible IMMÉDIATEMENT, avant d'accepter le trafic.
// Sans elle, un redéploiement (ou la maintenance, qui suspend les sauvegardes) laisserait l'espace de sauvegarde vide :
// le serveur suivant repartirait d'une base neuve. En cas d'échec, démarrage refusé (l'ancien serveur reste en service).
if (restoredFrom && process.env.MIGRATE_FROM_ENV && restoredFrom.startsWith(`${process.env.MIGRATE_FROM_ENV.trim()}/`) && remoteConfigured()) {
  try { const b = await createBackup(db); console.log(`Première sauvegarde « ${config.appEnv} » après migration : ${b?.name || 'ok'}`); }
  catch (e) { console.error(`Sauvegarde après migration impossible, démarrage refusé : ${e.message}`); db.close(); process.exit(1); }
}
// Opérations ponctuelles pilotées par variables (date de lancement, suppression vérifiée d'un compte de test)
{ const { applyLaunchDate, closeTestAccount } = await import('./bootops.js');
  try { applyLaunchDate(db); } catch (e) { console.error('Date de lancement :', e.message); }
  try { closeTestAccount(db); } catch (e) { console.error('Compte de test :', e.message); } }
// Premier démarrage sans accès console (hébergement sans terminal) : création du compte administrateur depuis les variables
// ADMIN_LOGIN, ADMIN_PASSWORD et ADMIN_TOTP_SECRET, uniquement s'il n'existe encore aucun administrateur.
if (process.env.ADMIN_LOGIN && process.env.ADMIN_PASSWORD && process.env.ADMIN_TOTP_SECRET && !db.one("SELECT 1 FROM users WHERE role='superadmin'")) {
  const { hashPassword } = await import('./security.js');
  db.run("INSERT INTO users(email,pass_hash,name,role,email_verified,totp_secret,created_at) VALUES(?,?,'Administrateur','superadmin',1,?,?)", process.env.ADMIN_LOGIN.trim().toLowerCase(), hashPassword(process.env.ADMIN_PASSWORD), process.env.ADMIN_TOTP_SECRET.trim().toUpperCase(), Date.now());
  console.log('Compte administrateur créé à partir des variables d’environnement.');
}
import('./bootops.js').then(({ approveAutoCampaign }) => approveAutoCampaign(db)).catch((e) => console.error('Validation de campagne :', e.message));
import('./bootops.js').then(({ renameCampaign }) => renameCampaign(db)).catch((e) => console.error('Campagne :', e.message));
setTimeout(() => Promise.all([import('./bootops.js'), import('./imap.js')]).then(([B, I]) => I.imapReady() && B.bounceDiagnostic(db, { fetchSince: I.fetchSince, imap: config.imap })).catch((e) => console.error('Boîte contact@ :', e.message)), 15000).unref?.();
setTimeout(() => Promise.all([import('./bootops.js'), import('./net.js')]).then(([B, N]) => B.acceslibreProbe(db, { fetch: N.net.fetch })).catch((e) => console.error('Sondage Acceslibre :', e.message)), 40000).unref?.();
if (process.env.MAILTESTER) setTimeout(() => Promise.all([import('./bootops.js'), import('./smtp.js'), import('./net.js')]).then(([B, M, N]) => B.mailTesterProbe(db, process.env, { send: M.sendMail, buildMessage: M.buildMessage, config, fetch: N.net.fetch })).catch((e) => console.error('Test mail-tester :', e.message)), 35000).unref?.();
setTimeout(() => import('./bootops.js').then((B) => B.funnelLog(db)).catch(() => {}), 20000).unref?.();
setTimeout(() => import('./billing.js').then(async (S) => { if (!S.billingConfigured()) return; const id = await S.portalConfig(); const c = await S.stripe(`billing_portal/configurations/${id}`, null, 'GET'); console.log(`Portail Stripe ClientDirect Pro : ${id} · résiliation en un clic ${c.features?.subscription_cancel?.enabled ? 'ACTIVÉE (anomalie)' : 'désactivée'} · factures ${c.features?.invoice_history?.enabled ? 'oui' : 'non'} · carte ${c.features?.payment_method_update?.enabled ? 'oui' : 'non'}`); }).catch((e) => console.error('Portail Stripe :', e.message)), 45000).unref?.();
if (process.env.CONTROL_SAMPLE) setTimeout(() => Promise.all([import('./bootops.js'), import('./smtp.js')]).then(([B, M]) => B.controlSample(db, process.env, { send: M.sendMail, buildMessage: M.buildMessage, config })).catch((e) => console.error('Copie de contrôle :', e.message)), 30000).unref?.();
setTimeout(() => Promise.all([import('./bootops.js'), import('./notify.js')]).then(([B, N]) => B.executionDimanche(db, { sendTestEmail: N.sendTestEmail, adminEmail: config.adminEmail })).catch((e) => console.error('Exécution du soir :', e.message)), 35000).unref?.();
setTimeout(() => Promise.all([import('./bootops.js'), import('./billing.js'), import('./net.js')]).then(([B, S, N]) => S.billingConfigured() && B.stripePageCheck(db, { stripe: S.stripe, fetch: N.net.fetch })).catch(() => {}), 50000).unref?.();
setTimeout(() => import('./enrich.js').then(async (E) => console.log(`Firecrawl (solde réel, lecture seule) : ${JSON.stringify(await E.firecrawlCredits(db))}`)).catch((e) => console.error('Firecrawl solde :', e.message)), 25000).unref?.();
if (process.env.STRIPE_SELFTEST) setTimeout(() => Promise.all([import('./bootops.js'), import('./billing.js')]).then(([B, S]) => B.stripeSelfTest(db, process.env, { stripe: S.stripe, config })).catch((e) => console.error('Test Stripe :', e.message)), 30000).unref?.();
if (process.env.DELIV_PROBE) setTimeout(() => Promise.all([import('./bootops.js'), import('./smtp.js')]).then(([B, M]) => B.deliverabilityProbe(db, process.env, { send: M.sendMail, buildMessage: M.buildMessage, config })).catch((e) => console.error('Test de délivrabilité :', e.message)), 25000).unref?.();
if (process.env.CAMPAIGN_CONTROL_COPY) setTimeout(() => Promise.all([import('./bootops.js'), import('./smtp.js')]).then(([B, M]) => B.campaignControlCopy(db, process.env, { send: M.sendMail, buildMessage: M.buildMessage, config })).catch((e) => console.error('Copie de contrôle :', e.message)), 20000).unref?.();
{ const { setAdminDisplayName } = await import('./bootops.js'); try { setAdminDisplayName(db); } catch (e) { console.error('Nom affiché :', e.message); } }
{ const { markInternal } = await import('./bootops.js'); try { markInternal(db); } catch (e) { console.error('Comptes internes :', e.message); } }
{ const { syncFixedCosts } = await import('./bootops.js'); try { syncFixedCosts(db); } catch (e) { console.error('Dépenses fixes :', e.message); } }
if (process.env.CLEAN_STRIPE_TEST_DATA === '1') import('./bootops.js').then(async ({ cleanStripeTestData }) => { const { stripe } = await import('./billing.js'); return cleanStripeTestData(db, process.env, { stripeGet: (p) => stripe(p, null, 'GET'), liveKey: /^(sk|rk)_live_/.test(config.stripeKey || '') }); }).catch((e) => console.error('Nettoyage Stripe :', e.message));
{ const B = await import('./bootops.js'); const { auditReport, campaignPreview, freezeCampaign2, approveCampaign2, freezeCampaign3 } = B; const { refreshDraftTexts } = await import('./campaigns.js'); try { freezeCampaign2(db); freezeCampaign3(db); B.freezeCampaign4(db); B.freezeCampaign5(db); B.cleanDraftCampaigns(db); B.addGuyaneToCampaign6(db); B.fixCampaign6Names(db); B.verifyCampaign6Sites(db); B.trimCampaign7(db); B.fixTestSignup(db); B.regroupSmallDraft(db); B.rebuildCampaign8(db); B.trimCampaign8(db); B.removeCommitmentFromPending(db); B.removeCommitmentVariants(db); await B.cleanupDeliverability(db).catch((e) => console.log('Délivrabilité (01/12) : ' + e.message)); try { const { prepareDrafts } = await import('./campaigns.js'); if (!db.one("SELECT 1 FROM campaigns WHERE status='draft' AND channel='email' AND name LIKE 'Campagne n° %'")) { const r = prepareDrafts(db); const id = B.freezeNextCampaign(db); if (id) B.campaignPreview(db, console.log, id); console.log('Campagnes préparées au démarrage :', JSON.stringify(r)); } } catch (e) { console.log('Préparation au démarrage impossible :', e.message); } (await import('./launch.js')).refreshLaunch(db); B.closeStripeTestIncident(db); B.callList(db); B.campaignAudit(db); B.campaignResults(db).catch(() => {}); console.log('Textes des campagnes à valider mis à jour :', refreshDraftTexts(db)); await approveCampaign2(db); await B.approveCampaigns34AndPartners(db); await B.approveCampaign5(db); await B.approveCampaign6AndGuyanePartners(db); await B.approveCampaign7(db); await B.approveCampaign8(db); B.resendEcamNewAddress(db); B.closeFixedIncidents(db); await B.approveCampaign10(db).catch((e) => console.log("Campagne n° 10 : " + e.message)); await B.approveCampaign9(db).catch((e) => console.log("Campagne n° 9 : " + e.message)); B.partnerStatus(db); B.bounceDetails(db); B.mxProbe(['contact@initiative-ceguyane.fr', 'contact@initiative-guyane.fr']).catch(() => {}); auditReport(db); campaignPreview(db); for (const d of db.all("SELECT id FROM campaigns WHERE status='draft' AND channel='email' AND name LIKE 'Campagne n° %' ORDER BY id")) campaignPreview(db, console.log, d.id); } catch (e) { console.error('Audit :', e.message); } }
{ const { syncAdminTotp } = await import('./bootops.js'); try { syncAdminTotp(db); } catch (e) { console.error('Clé 2FA :', e.message); } }
{ const { adminDiagnostic } = await import('./bootops.js'); const S = await import('./security.js'); try { adminDiagnostic(db, process.env, S); } catch (e) { console.error('Diagnostic administrateur :', e.message); } }
const server = http.createServer(createApp(db));
server.headersTimeout = 20_000; server.requestTimeout = 30_000;
const stopJobs = config.disableJobs ? () => {} : startScheduler(db);
server.listen(config.port, () => console.log(`ClientDirect Pro sur ${config.baseUrl} (port ${config.port})`));
// Référencement gratuit : IndexNow reçoit la liste des pages du plan du site, une minute après le démarrage (si elle a changé)
setTimeout(async () => { try { const xml = await (await fetch(`http://127.0.0.1:${config.port}/sitemap.xml`)).text(); const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]); const { submitIndexNow } = await import('./indexnow.js'); console.log('IndexNow :', JSON.stringify(await submitIndexNow(db, urls))); } catch (e) { console.error('IndexNow impossible :', e.message); } }, 60e3).unref();
// Fonctions dépendant d'une clé externe : présence seulement, jamais la valeur
console.log(`Fonctions payantes : assistant IA ${config.anthropicKey ? 'ACTIVÉ' : `NON ACTIVÉ (clé ${config.anthropicKeyPresent ? 'présente' : 'absente'}, autorisation AUTORISER_IA_PAYANTE ${config.paidAiAuthorized ? 'donnée' : 'non donnée'})`} · WhatsApp automatique ${config.waToken && config.waPhoneId ? 'ACTIVÉ' : `NON ACTIVÉ (clé ${config.waTokenPresent ? 'présente' : 'absente'}, autorisation AUTORISER_WHATSAPP_PAYANT ${config.paidWaAuthorized ? 'donnée' : 'non donnée'})`} · plafonds : IA ${config.aiMonthlyBudgetEur} €/mois, WhatsApp ${config.waMonthlyBudgetEur} €/mois`);
// Prospects préparés à l'avance (liens de démonstration stables)
if (process.env.PROSPECT_SEED) import('./prospect.js').then(({ seedProspects }) => seedProspects(db, process.env.PROSPECT_SEED.split(','))).then((r) => console.log('Prospects :', JSON.stringify(r))).catch((e) => console.error('Prospects :', e.message));
// Stripe (mode test) : produits, prix et webhook créés automatiquement à partir de la seule clé secrète
import('./potential.js').then(({ refreshPotentials }) => refreshPotentials(db)).then(() => import('./readiness.js')).then(({ readiness }) => { const r = readiness(db); console.log(`Préparation du lancement : ${r.done}/${r.total} — restant : ${r.items.filter((i) => !i.ok).map((i) => `${i.key} (${i.detail})`).join(' ; ')}`); }).catch((e) => console.error('Préparation :', e.message));
import('./suppression.js').then(({ cleanContacts }) => console.log('Qualité des coordonnées :', JSON.stringify(cleanContacts(db)))).catch((e) => console.error('Qualité :', e.message));
// Messagerie contact@ : test réel d'authentification SMTP et IMAP (aucun e-mail envoyé, boîte en lecture seule)
if (config.smtp.host && config.smtp.pass) import('./smtp.js').then(({ verifySmtp }) => verifySmtp(config.smtp)).then((r) => console.log(`SMTP ${config.smtp.host}:${config.smtp.port} : ${r}`)).catch((e) => console.error(`SMTP ${config.smtp.host}:${config.smtp.port} : ÉCHEC ${e.message}`));
else console.log(`SMTP : ${config.smtp.host ? 'mot de passe SMTP_PASS absent' : 'non configuré'}`);
import('./imap.js').then(async ({ fetchSince, imapReady }) => { if (!imapReady()) return console.log('IMAP : non configuré (IMAP_HOST, SMTP_USER/SMTP_PASS)'); const m = await fetchSince({ ...config.imap, max: 0 }); console.log(`IMAP ${config.imap.host}:${config.imap.port} : connexion réussie (lecture seule), ${m.length} message(s) lu(s)`); }).catch((e) => console.error(`IMAP ${config.imap.host}:${config.imap.port} : ÉCHEC ${e.message}`));
import('./netprobe.js').then(({ probeNetwork }) => probeNetwork()).then((r) => { console.log('Réseau :', JSON.stringify(r)); db.run("INSERT INTO meta(k,v) VALUES('netprobe',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", JSON.stringify({ ...r, at: new Date().toISOString() })); }).catch((e) => console.error('Réseau :', e.message));
// Comptes de test à supprimer entièrement (PURGE_TEST_ACCOUNTS : adresses e-mail ou noms de site, séparés par des virgules)
setTimeout(() => import('./privacy.js').then(async ({ purgeTestTenant }) => {
  const keys = (process.env.PURGE_TEST_ACCOUNTS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const ids = db.all("SELECT t.id FROM tenants t LEFT JOIN users u ON u.id=t.owner_user_id WHERE t.source='autotest'" + (keys.length ? ` OR LOWER(t.slug) IN (${keys.map(() => '?').join(',')}) OR LOWER(u.email) IN (${keys.map(() => '?').join(',')})` : ''), ...keys, ...keys).map((r) => r.id);
  for (const id of ids) { try { const r = await purgeTestTenant(db, id); if (r) console.log(`Compte de test supprimé entièrement : ${r.slug}`); } catch (e) { console.log('Suppression du compte de test refusée :', e.message); break; } }
}).catch((e) => console.error('Purge :', e.message)), 5000).unref?.();
// Autotest de bout en bout des 3 formules (mode test Stripe, hors production) : AUTOTEST=1, au plus toutes les 6 heures
if (process.env.AUTOTEST === '1' || process.env.AUTOTEST === 'force') setTimeout(() => import('./selftest.js').then(async ({ runSelfTest, selfTestAllowed }) => {
  if (!selfTestAllowed()) return console.log('Autotest : refusé (clé Stripe réelle ou production)');
  const last = db.one("SELECT MAX(created_at) at FROM audit WHERE action='job.autotest'").at || 0;
  if (process.env.AUTOTEST !== 'force' && Date.now() - last < 6 * 36e5) return console.log('Autotest : déjà effectué il y a moins de 6 h');
  const r = await runSelfTest(db);
  for (const f of r.formules || []) console.log(`Autotest ${f.formule} : ${f.ok ? 'RÉUSSI' : 'ÉCHEC'} — ${f.etapes.map((e) => `${e.ok ? '✓' : '✗'} ${e.etape}${e.detail ? ' (' + e.detail + ')' : ''}`).join(' ; ')}`);
}).catch((e) => console.error('Autotest :', e.message)), 25000).unref?.();
import('./billing.js').then(({ ensureStripe }) => ensureStripe(db)).then((r) => r && console.log('Stripe :', JSON.stringify(r))).catch((e) => { console.error('Stripe :', e.message); import('./incidents.js').then(({ recordIncident }) => recordIncident(db, { kind: 'stripe_setup', severity: 'warning', message: `Configuration Stripe impossible : ${String(e.message).slice(0, 160)}` })); });

// Arrêt (mise à jour, redémarrage) : dernière sauvegarde avant de fermer.
const shutdown = async () => {
  stopJobs(); setTimeout(() => process.exit(0), 25000).unref();
  if (remoteConfigured()) { try { const b = await createBackup(db); console.log(`Arrêt : sauvegarde finale envoyée (${b?.name || 'ok'})`); } catch (e) { console.error(`Arrêt : sauvegarde finale impossible : ${e.message}`); } }
  server.close(() => { db.close(); process.exit(0); });
};
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
// Historique des visites déjà mesurées (compteurs agrégés, sans donnée personnelle)
try {
  const rows = db.all("SELECT source, SUM(n) n, MIN(day) d0, MAX(day) d1 FROM visits_source GROUP BY source ORDER BY n DESC");
  const T = db.one("SELECT COUNT(*) n FROM tenants WHERE example=0 AND status!='demo'").n;
  const tot = rows.reduce((x, r) => x + r.n, 0);
  console.log('Visites mesurées (historique, robots compris avant le 28/11) :', tot, '· principales sources :', rows.slice(0, 6).map((r) => `${r.source}=${r.n}`).join(' · ') || 'aucune', '· comptes créés hors démo :', T);
} catch (e) { console.error('Visites :', e.message); }

// État des sauvegardes au démarrage (preuve lisible dans les journaux)
import('./backup.js').then(({ remoteConfigured }) => {
  const b = db.one("SELECT COUNT(*) n, MAX(created_at) at FROM backups WHERE status='ok'"); const ko = db.one("SELECT COUNT(*) n FROM backups WHERE status!='ok' AND created_at > ?", Date.now() - 7 * 864e5).n;
  const v = db.one("SELECT detail, created_at FROM audit WHERE action='job.backup_verify' ORDER BY id DESC LIMIT 1");
  const age = b.at ? Math.round((Date.now() - b.at) / 60e3) : null;
  console.log(`Sauvegardes : ${b.n} réussie(s), dernière il y a ${age === null ? '—' : age + ' min'}, échecs sur 7 jours : ${ko}, copie hors serveur : ${remoteConfigured() ? 'oui' : 'NON'}, dernier test de restauration : ${v ? new Date(v.created_at).toISOString().slice(0, 16) + ' ' + String(v.detail).slice(0, 120) : 'aucun'}`);
}).catch((e) => console.error('Sauvegardes :', e.message));
// État des notifications au démarrage : une file qui grossit ou des échecs se voient tout de suite
try {
  const o = db.one(`SELECT SUM(status='pending') attente, SUM(status='failed') echecs, SUM(status='sent' AND sent_at > ?) envoyes24h FROM outbox WHERE channel='email'`, Date.now() - 864e5);
  const last = db.one("SELECT last_error error FROM outbox WHERE channel='email' AND last_error IS NOT NULL AND created_at > ? ORDER BY id DESC LIMIT 1", Date.now() - 864e5);
  console.log(`E-mails transactionnels : ${o.envoyes24h || 0} envoyé(s) en 24 h, ${o.attente || 0} en attente, ${o.echecs || 0} en échec${last ? ` (dernière erreur : ${String(last.error).slice(0, 120)})` : ''}`);
} catch (e) { console.error('E-mails :', e.message); }
// Stock de prospects par territoire : ce qui limite la taille des prochaines campagnes
try {
  const DOM = { '973': 'Guyane', '971': 'Guadeloupe', '972': 'Martinique', '974': 'La Réunion', '976': 'Mayotte' };
  const rows = db.all(`SELECT CASE WHEN dept IN ('971','972','973','974','976') THEN dept ELSE 'FR' END t, COUNT(*) total,
    SUM(status='new') nouveaux, SUM(email IS NOT NULL AND email!='') emails, SUM(email_ok=1 AND bounced_at IS NULL) fiables,
    SUM(email_ok=1 AND bounced_at IS NULL AND status='new' AND NOT EXISTS (SELECT 1 FROM campaign_items i JOIN campaigns c ON c.id=i.campaign_id WHERE i.prospect_id=prospects.id AND c.status!='canceled')) disponibles,
    SUM(email_ok=1 AND bounced_at IS NULL AND status='new' AND potential>=50 AND NOT EXISTS (SELECT 1 FROM campaign_items i JOIN campaigns c ON c.id=i.campaign_id WHERE i.prospect_id=prospects.id AND c.status!='canceled')) disponibles_ab,
    SUM(phone IS NOT NULL AND phone!='') telephones, SUM(website IS NOT NULL AND website!='') sites FROM prospects WHERE status!='optout' GROUP BY t`);
  console.log('Stock de prospects :', rows.map((r) => `${DOM[r.t] || 'Métropole'} : ${r.total} (nouveaux ${r.nouveaux}, e-mails ${r.emails}, fiables ${r.fiables}, à contacter ${r.disponibles} dont potentiel A/B ${r.disponibles_ab}, téléphones ${r.telephones}, sites ${r.sites})`).join(' · '));
} catch (e) { console.error('Stock :', e.message); }
// Délivrabilité : enregistrements anti-spam du domaine d'envoi (SPF, DKIM, DMARC) ; leur absence envoie les e-mails en indésirables
import('node:dns').then(async ({ promises: dns }) => {
  const from = String(config.smtp?.from || config.mailFrom || '').replace(/.*</, '').replace(/>.*/, ''); const dom = from.split('@')[1] || new URL(config.baseUrl).hostname;
  const txt = async (n) => (await dns.resolveTxt(n).catch(() => [])).map((x) => x.join(''));
  const spf = (await txt(dom)).find((x) => /^v=spf1/i.test(x)) || null; const dmarc = (await txt('_dmarc.' + dom)).find((x) => /^v=DMARC1/i.test(x)) || null;
  const mx = (await dns.resolveMx(dom).catch(() => [])).map((m) => m.exchange).join(', ');
  const sels = ['ovhmo-selector-1', 'ovhmo-selector-2', 'default', 'mail', 'dkim', 'google', 'k1', 's1', 'selector1', 'selector2', 'hostingermail1', 'hostingermail2', 'hostingermail3', 'mailo', 'ovh', 'zoho', 'protonmail', 'brevo', 'mail1'];
  const dkim = []; for (const s of sels) if ((await txt(`${s}._domainkey.${dom}`)).some((x) => /p=/.test(x))) dkim.push(s);
  console.log(`Délivrabilité ${dom} : serveur d'envoi ${config.smtp?.host || '—'} · MX ${mx || 'AUCUN'} · SPF ${spf || 'ABSENT'} · DKIM ${dkim.join(', ') || 'non trouvé (sélecteurs courants)'} · DMARC ${dmarc || 'ABSENT'}`);
}).catch((e) => console.error('Délivrabilité :', e.message));
