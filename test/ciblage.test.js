import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';

const app = await setup({ ADMIN_EMAIL: 'admin@cdp.fr', CAMPAIGN_SENDING: 'on', SMTP_HOST: '127.0.0.1', SMTP_PORT: '2525', SMTP_SECURE: '0', SMTP_USER: 'contact@clientdirectpro.fr', SMTP_PASS: 'x' });
const { db } = app;
test.after(() => app.close());
const P = await import('../src/prospect.js');
const C = await import('../src/campaigns.js');
const E = await import('../src/enrich.js');

test('ciblage : site non analysé, réservation déjà en ligne, site récent ou injoignable jamais présentés', async () => {
  const base = { siret: '', naf: '', tpl: 'garage', city: 'CAYENNE', postal: '97300', address: '', created_on: '2024-01-01', dept: '973' };
  P.importProspects(db, [
    { ...base, siren: '910000001', name: 'OPTIQUE RDV' }, { ...base, siren: '910000002', name: 'BOUTIQUE MODERNE' },
    { ...base, siren: '910000003', name: 'SITE MORT' }, { ...base, siren: '910000004', name: 'GARAGE ANCIEN' }, { ...base, siren: '910000005', name: 'GARAGE SANS SITE' }]);
  const set = (s, email) => db.run('UPDATE prospects SET email=?, email_ok=1 WHERE siren=?', email, s);
  set('910000001', 'contact@optique-rdv.fr'); set('910000002', 'info@boutique-moderne.fr'); set('910000003', 'contact@site-mort.fr');
  set('910000004', 'garage@ancien-garage.fr'); set('910000005', 'garagesanssite@gmail.com');
  const one = (s) => db.one('SELECT * FROM prospects WHERE siren=?', s);
  assert.equal(C.siteBlocker(one('910000001')), 'à vérifier', 'adresse sur un nom de domaine propre : site à lire avant toute présentation');
  assert.equal(C.siteBlocker(one('910000005')), null, 'adresse gratuite sans site connu : présentable');
  const pages = {
    'https://optique-rdv.fr': '<html><head><meta name="viewport"></head><body>Prenez un rendez-vous en ligne © 2026</body></html>',
    'https://boutique-moderne.fr': '<html><head><meta name="viewport"></head><body>Boutique © 2026</body></html>',
    'https://ancien-garage.fr': '<html><body><font>Garage</font> © 2015</body></html>',
  };
  const r = await E.siteAuditPass(db, { fetchPage: async (u) => pages[u] || '' });
  assert.equal(r.lus, 3); assert.equal(r.reservation, 1); assert.equal(r.injoignables, 1, 'site qui répond sans page lisible : injoignable');
  assert.equal(C.siteBlocker(one('910000001')), 'réservation déjà proposée sur son site');
  assert.equal(C.siteBlocker(one('910000002')), null, 'site récent sans réservation ni devis : ciblé (directive du 30/11)');
  db.run("UPDATE prospects SET site_flags=? WHERE siren='910000002'", JSON.stringify({ status: 'récent', booking: false, quote: true }));
  assert.equal(C.siteBlocker(one('910000002')), 'site récent avec demande de devis déjà en place');
  assert.equal(C.siteBlocker(one('910000003')), 'site déclaré mais injoignable');
  assert.equal(C.siteBlocker(one('910000004')), null, 'site vieillissant sans réservation : présentable');
  assert.equal(one('910000004').website, 'https://ancien-garage.fr', 'site déduit de l’adresse e-mail et enregistré');
  const id = C.createCampaign(db, { channel: 'email', depts: ['973'], size: 10 });
  const names = db.all('SELECT p.name FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=?', id).map((x) => x.name).sort();
  assert.deepEqual(names, ['GARAGE ANCIEN', 'GARAGE SANS SITE']);
});

test('message validé affirmant « aucun site » alors qu’un site a été trouvé : jamais envoyé', async () => {
  const base = { siret: '', naf: '', tpl: 'garage', city: 'LILLE', postal: '59000', address: '', created_on: '2024-01-01', dept: '59' };
  P.importProspects(db, [{ ...base, siren: '920000001', name: 'GARAGE TROUVE' }]);
  db.run("UPDATE prospects SET email='garagetrouve@gmail.com', email_ok=1, site_status='aucun_probable', site_flags='{}', status='new' WHERE siren='920000001'");
  const id = C.createCampaign(db, { channel: 'email', depts: ['59'], size: 5 });
  assert.match(db.one('SELECT message FROM campaign_items WHERE campaign_id=?', id).message, /pas trouvé de site Internet/);
  db.run("UPDATE campaigns SET status='approved', approved_at=1 WHERE id=?", id);
  db.run("UPDATE prospects SET site_status='vieillissant', site_flags='{\"status\":\"vieillissant\",\"booking\":false}' WHERE siren='920000001'");
  let sent = 0; const r = await C.sendNext(db, { now: Date.parse('2026-12-01T09:30:00Z'), send: async () => { sent++; } });
  assert.equal(sent, 0, JSON.stringify(r));
  assert.match(db.one('SELECT error FROM campaign_items WHERE campaign_id=?', id).error, /site trouvé après validation/);
});

test('réponse d’un partenaire contacté : alerte immédiate à l’administrateur', async () => {
  const { processReplies } = await import('../src/imap.js');
  db.run("INSERT INTO partner_outreach(org,territoire,postal,email,subject,message,status,sent_at,created_at) VALUES('Cabinet Test','Guyane','97300','contact@cabinet-test.fr','s','m','sent',1,1)");
  const r = processReplies(db, [{ uid: 7, from: 'Expert <associe@cabinet-test.fr>', subject: 'Re: Partenariat', text: 'Bonjour, appelons-nous jeudi.' }]);
  assert.equal(r.partenaires, 1);
  const n = db.one("SELECT payload FROM outbox WHERE template='admin_prospect_reply' ORDER BY id DESC LIMIT 1");
  assert.match(n.payload, /Partenaire : Cabinet Test/);
});

test('répondeurs automatiques (CCI Toulouse, Ordre des experts-comptables) : pas d’alerte « opportunité », relances maintenues', async () => {
  const { processReplies, isAutoReply } = await import('../src/imap.js');
  db.run("INSERT INTO partner_outreach(org,territoire,postal,email,subject,message,status,sent_at,created_at) VALUES('CCI Auto','Métropole','31000','accueil@cci-auto.fr','s','m','sent',1,1)");
  db.run("INSERT INTO partner_outreach(org,territoire,postal,email,subject,message,status,sent_at,created_at) VALUES('Ordre Auto','Métropole','75000','communication@ordre-auto.org','s','m','sent',1,1)");
  const before = db.one("SELECT COUNT(*) n FROM outbox WHERE template='admin_prospect_reply'").n;
  const r = processReplies(db, [
    { uid: 21, from: 'CCI <accueil@cci-auto.fr>', subject: 'Réponse automatique : Atelier numérique gratuit', text: 'Bonjour, nous accusons réception de votre message. Orientation sous 48 heures ouvrées.' },
    { uid: 22, from: 'Ordre <communication@ordre-auto.org>', subject: 'Instructions pour compléter votre demande', text: 'Cette messagerie ne prend plus en compte les demandes d’assistance. Remplissez le formulaire en ligne.' }
  ]);
  assert.equal(r.automatiques, 2); assert.equal(r.partenaires || 0, 0);
  assert.equal(db.one("SELECT COUNT(*) n FROM outbox WHERE template='admin_prospect_reply'").n, before, 'aucune alerte pour un répondeur');
  assert.match(db.one("SELECT error FROM partner_outreach WHERE org='CCI Auto'").error, /réponse automatique/);
  assert.equal(isAutoReply({ subject: 'Re: Partenariat', autoHeader: true }), true, 'en-tête Auto-Submitted');
  assert.equal(isAutoReply({ subject: 'Re: Partenariat' }, 'Bonjour, appelons-nous jeudi.'), false, 'vraie réponse humaine');
});

test('validation du 30/11 : sans campagne n° 6 rien ne se passe (démarrage non retardé)', async () => {
  const B = await import('../src/bootops.js');
  assert.equal(await B.approveCampaign6AndGuyanePartners(db, { resolveMx: async () => { throw new Error('ne doit pas être appelé'); } }, () => {}), null);
});

test('offre de lancement : mise en service offerte jusqu’au 10e client payant réel, puis facturée', async () => {
  const L = await import('../src/launch.js');
  assert.equal(L.refreshLaunch(db).places, 10);
  const now = Date.now();
  for (let i = 0; i < 10; i++) {
    const id = Number(db.run("INSERT INTO tenants(slug,name,tpl,metier,status,created_at) VALUES(?,?,?,?,?,?)", `lancement-${i}`, `Client ${i}`, 'garage', 'Garage', 'active', now).lastInsertRowid);
    db.run("INSERT INTO invoices(tenant_id,stripe_invoice,amount_cents,currency,status,paid_at,created_at) VALUES(?,?,?,?,?,?,?)", id, `in_lanc_${i}`, 14900, 'eur', 'paid', now, now);
    if (i === 8) assert.deepEqual(L.refreshLaunch(db), { active: true, places: 1 });
  }
  assert.deepEqual(L.refreshLaunch(db), { active: false, places: 0 });
  const t = Number(db.run("INSERT INTO tenants(slug,name,tpl,metier,status,created_at) VALUES('lancement-11','Client 11','garage','Garage','trial',?)", now).lastInsertRowid);
  assert.equal(L.setupWaived(db, t), false, '11e client : mise en service facturée');
});

test('offre de lancement : paiements simultanés pour la dernière place, une seule mise en service offerte', async () => {
  const L = await import('../src/launch.js');
  const now = Date.now();
  db.run("DELETE FROM invoices WHERE stripe_invoice LIKE 'in_lanc_%'"); db.run('DELETE FROM launch_claims');
  const mk = (slug) => Number(db.run("INSERT INTO tenants(slug,name,tpl,metier,status,created_at) VALUES(?,?,?,?,?,?)", slug, slug, 'garage', 'Garage', 'trial', now).lastInsertRowid);
  for (let i = 0; i < 9; i++) { const id = mk(`conc-p${i}`); db.run("INSERT INTO invoices(tenant_id,stripe_invoice,amount_cents,currency,status,paid_at,created_at) VALUES(?,?,?,?,?,?,?)", id, `in_conc_${i}`, 14900, 'eur', 'paid', now, now); }
  assert.equal(L.refreshLaunch(db, now).places, 1);
  const a = mk('conc-a'), b = mk('conc-b');
  assert.equal(L.claimLaunchPlace(db, a, now), true, 'A réserve la dernière place');
  assert.equal(L.claimLaunchPlace(db, b, now + 1000), false, 'B, au même moment : mise en service facturée');
  assert.equal(L.claimLaunchPlace(db, a, now + 5000), true, 'A rouvre sa page de paiement : place conservée');
  assert.equal(L.refreshLaunch(db, now).places, 0);
  assert.equal(L.claimLaunchPlace(db, b, now + 25 * 36e5), true, 'réservation de A expirée sans paiement : la place revient à B');
  L.confirmLaunchPlace(db, b, now + 25 * 36e5);
  db.run("INSERT INTO invoices(tenant_id,stripe_invoice,amount_cents,currency,status,paid_at,created_at) VALUES(?,?,?,?,?,?,?)", b, 'in_conc_b', 14900, 'eur', 'paid', now, now);
  assert.equal(L.claimLaunchPlace(db, a, now + 26 * 36e5), false, 'A revient après le 10e paiement : offre terminée');
  assert.deepEqual(L.refreshLaunch(db, now + 26 * 36e5), { active: false, places: 0 });
});

test('inscription avec l’adresse du propriétaire (ou une variante +…) : compte interne, jamais compté comme inscription réelle', async () => {
  const { signup } = await import('./helpers.js');
  const { t } = await signup(app, { business: 'Controle Proprio', email: 'admin+essai30@cdp.fr' });
  assert.equal(db.one('SELECT internal FROM tenants WHERE id=?', t.id).internal, 1);
  const { t: t2 } = await signup(app, { business: 'Vrai Client', email: 'patron@garage-reel.fr' });
  assert.equal(db.one('SELECT internal FROM tenants WHERE id=?', t2.id).internal, 0);
});

test('envois : le territoire en retard (Outre-mer ou métropole) passe en premier, pour tendre vers 50/50', async () => {
  const base = { siret: '', naf: '', tpl: 'garage', address: '', created_on: '2024-01-01' };
  P.importProspects(db, [{ ...base, siren: '930000001', name: 'GARAGE METRO', city: 'LILLE', postal: '59000', dept: '59' }, { ...base, siren: '930000002', name: 'GARAGE CAYENNE', city: 'CAYENNE', postal: '97300', dept: '973' }]);
  db.run("UPDATE prospects SET email='metro930@gmail.com', email_ok=1, site_flags='{}', status='new' WHERE siren='930000001'");
  db.run("UPDATE prospects SET email='cayenne930@gmail.com', email_ok=1, site_flags='{}', status='new' WHERE siren='930000002'");
  db.run("UPDATE campaigns SET status='canceled' WHERE status IN ('draft','approved')");
  const id = C.createCampaign(db, { channel: 'email', depts: ['59', '973'], size: 100 });
  db.run("UPDATE campaign_items SET status='skipped' WHERE campaign_id=? AND to_addr NOT IN ('metro930@gmail.com','cayenne930@gmail.com')", id);
  db.run("UPDATE campaigns SET status='approved', approved_at=1 WHERE id=?", id);
  db.run("DELETE FROM meta WHERE k='campaign_last_send'");
  const to = []; const r = await C.sendNext(db, { now: Date.parse('2026-12-01T14:30:00Z'), send: async (o) => { to.push(o.to); } }); // mardi : 15 h 30 à Paris, 11 h 30 à Cayenne
  assert.ok(r.sent, JSON.stringify(r));
  const domSent = db.all("SELECT p.postal FROM campaign_sends s JOIN campaign_items i ON i.id=s.item_id JOIN prospects p ON p.id=i.prospect_id WHERE s.step=0").filter((x) => /^97/.test(x.postal)).length;
  const total = db.one('SELECT COUNT(*) n FROM campaign_sends WHERE step=0').n;
  // Outre-mer pas en avance (égalité ou retard) : l'entreprise de Cayenne est servie en premier
  assert.equal(to[0], 'cayenne930@gmail.com', `envoyé à ${to[0]} (Outre-mer ${domSent}/${total})`);
});

test('plafond d’envoi progressif : +20 par jour si la délivrabilité est bonne, mode prudent (30 par jour) si les rebonds dépassent 5 %', () => {
  db.run("DELETE FROM meta WHERE k='campaign_cap'"); db.run('DELETE FROM campaign_sends');
  const day = (d) => Date.parse(`2026-12-${String(d).padStart(2, '0')}T12:00:00Z`);
  assert.equal(C.dailyCap(db, day(2)), 60, 'départ à 60');
  const item = db.one("SELECT id FROM campaign_items LIMIT 1").id;
  for (let i = 0; i < 60; i++) db.run('INSERT INTO campaign_sends(item_id,step,sent_at) VALUES(?,0,?)', item, day(2) + i * 60e3);
  assert.equal(C.dailyCap(db, day(3)), 80, 'plafond utilisé, aucun rebond : 80');
  assert.equal(C.dailyCap(db, day(3) + 3600e3), 80, 'calculé une fois par jour');
  for (let i = 0; i < 10; i++) db.run("UPDATE prospects SET bounced_at=? WHERE id=(SELECT id FROM prospects WHERE bounced_at IS NULL LIMIT 1)", day(3));
  assert.equal(C.dailyCap(db, day(4)), 30, 'rebonds > 5 % sur au moins 50 envois : mode prudent, moitié du plafond de départ');
  assert.equal(C.deliverability(db, day(4)).bad, true);
  assert.ok(C.ISP_MAIL.test('garage@orange.fr') && !C.ISP_MAIL.test('garage@gmail.com'), 'boîtes de fournisseurs d’accès reportées en mode prudent');
  db.run('UPDATE prospects SET bounced_at=NULL');
  assert.equal(C.dailyCap(db, day(5)), 60, 'délivrabilité revenue sous les seuils : retour au plafond de départ');
  db.run('DELETE FROM campaign_sends');
  for (let i = 0; i < 60; i++) db.run('INSERT INTO campaign_sends(item_id,step,sent_at) VALUES(?,0,?)', item, day(5) + i * 60e3);
  assert.equal(C.dailyCap(db, day(5) + 7200e3), 60);
  for (let i = 0; i < 5; i++) db.run("UPDATE prospects SET bounced_at=? WHERE id=(SELECT id FROM prospects WHERE bounced_at IS NULL LIMIT 1)", day(5) + 7200e3);
  assert.equal(C.dailyCap(db, day(5) + 3 * 3600e3), 30, 'rebonds en cours de journée : mode prudent appliqué tout de suite, sans attendre minuit');
  assert.ok(C.gapMinutes(60) === 8 && C.gapMinutes(150) === 6, 'espacement adapté au plafond');
});

test('adresses : fictives ou sur un autre domaine que le site écartées ; retraits définitifs jamais reproposés', async () => {
  assert.equal(C.addressProblem({ email: '%20jean.dubois@domaine.com' }), 'adresse fictive ou mal formée');
  assert.equal(C.addressProblem({ email: 'support@webador.fr', website: 'https://mecapech31.fr' }), 'adresse sur un autre domaine que le site de l’entreprise');
  assert.equal(C.addressProblem({ email: 'ogo3@ogooptic.fr', website: 'https://www.ogooptic.com/' }), null, 'même nom, autre extension : accepté');
  assert.equal(C.addressProblem({ email: 'garage@gmail.com', website: 'https://garage.fr' }), null, 'messagerie gratuite : acceptée');
  const base = { siret: '', naf: '', tpl: 'garage', city: 'LILLE', postal: '59000', address: '', created_on: '2024-01-01', dept: '59' };
  P.importProspects(db, [{ ...base, siren: '940000001', name: 'RETIRE DEFINITIF' }, { ...base, siren: '940000002', name: 'RETIRE SITE RECENT' }]);
  db.run("UPDATE prospects SET email='retire1@gmail.com', email_ok=1, site_flags='{}', status='new' WHERE siren='940000001'");
  db.run("UPDATE prospects SET email='retire2@gmail.com', email_ok=1, site_flags='{}', status='new' WHERE siren='940000002'");
  db.run("UPDATE campaigns SET status='canceled' WHERE status IN ('draft','approved')");
  const old = C.createCampaign(db, { channel: 'email', depts: ['59'], size: 200 });
  db.run("UPDATE campaign_items SET status='skipped', error='retiré par l''administrateur (30/11)' WHERE campaign_id=? AND to_addr='retire1@gmail.com'", old);
  db.run("UPDATE campaign_items SET status='skipped', error='site récent déjà en place (contrôle avant envoi)' WHERE campaign_id=? AND to_addr='retire2@gmail.com'", old);
  db.run("UPDATE campaigns SET status='approved' WHERE id=?", old);
  db.run("UPDATE campaign_items SET status='sent' WHERE campaign_id=? AND status='ready'", old);
  const id = C.createCampaign(db, { channel: 'email', depts: ['59'], size: 200 });
  const to = db.all('SELECT to_addr FROM campaign_items WHERE campaign_id=?', id).map((x) => x.to_addr);
  assert.ok(!to.includes('retire1@gmail.com'), 'retrait décidé (administrateur, vérification) : définitif');
  assert.ok(to.includes('retire2@gmail.com'), 'retrait dû à l’ancienne règle « site récent » : reproposé');
});

test('erreur d’envoi passagère (délai SMTP dépassé) : le message validé reste à envoyer ; refus 5xx : adresse retirée', async () => {
  db.run("UPDATE campaigns SET status='canceled' WHERE status IN ('draft','approved')"); db.run('DELETE FROM campaign_sends'); db.run("DELETE FROM meta WHERE k IN ('campaign_cap','campaign_last_send')"); db.run('UPDATE prospects SET bounced_at=NULL');
  const base = { siret: '', naf: '', tpl: 'garage', city: 'LYON', postal: '69001', address: '', created_on: '2024-01-01', dept: '69' };
  P.importProspects(db, [{ ...base, siren: '950000001', name: 'GARAGE RETENTE' }]);
  db.run("UPDATE prospects SET email='garageretente@gmail.com', email_ok=1, site_status='aucun_probable', site_flags='{}', status='new' WHERE siren='950000001'");
  const id = C.createCampaign(db, { channel: 'email', depts: ['69'], size: 5 });
  db.run("UPDATE campaigns SET status='approved', approved_at=1 WHERE id=?", id);
  const now = Date.parse('2026-12-02T09:30:00Z');
  const r1 = await C.sendNext(db, { now, send: async () => { throw new Error('Délai SMTP dépassé'); } });
  assert.equal(r1.retry, true);
  assert.equal(db.one('SELECT status FROM campaign_items WHERE campaign_id=?', id).status, 'ready', 'toujours à envoyer');
  db.run("DELETE FROM meta WHERE k='campaign_last_send'");
  await C.sendNext(db, { now: now + 600e3, send: async () => { throw new Error('SMTP 550 : mailbox unavailable'); } });
  assert.equal(db.one('SELECT status FROM campaign_items WHERE campaign_id=?', id).status, 'skipped', 'refus définitif : retiré');
  assert.ok(db.one("SELECT bounced_at FROM prospects WHERE siren='950000001'").bounced_at, 'compté comme rebond');
});

test('remise en ordre du 01/12 : réponses automatiques reclassées, envois perdus sur erreur passagère remis à envoyer, une seule fois', async () => {
  const B = await import('../src/bootops.js');
  db.run("INSERT INTO partner_outreach(org,territoire,postal,email,subject,message,status,sent_at,created_at) VALUES('CCI Toulouse','Métropole','31000','accueil@toulouse.cci.fr','s','m','sent',1,1)");
  const p = db.one("SELECT id FROM prospects WHERE siren='950000001'").id;
  db.run("UPDATE prospects SET replied_at=1, bounced_at=NULL, status='contacted' WHERE id=?", p);
  db.run("INSERT INTO contacts(prospect_id,channel,outcome,note,created_at) VALUES(?,'email','reponse','Réponse automatique : absence\nJe suis absent, de retour le 5.',1)", p);
  const camp = db.one("SELECT campaign_id c FROM campaign_items WHERE prospect_id=?", p).c;
  db.run("UPDATE campaigns SET status='approved' WHERE id=?", camp);
  db.run("UPDATE campaign_items SET status='skipped', error='Délai SMTP dépassé' WHERE prospect_id=?", p);
  const logs = []; const r = await B.cleanupDeliverability(db, (x) => logs.push(x));
  assert.equal(r.partenaires, 1); assert.equal(r.prospects, 1); assert.equal(r.remisEnEnvoi, 1);
  assert.match(db.one("SELECT error FROM partner_outreach WHERE email='accueil@toulouse.cci.fr'").error, /réponse automatique/);
  assert.equal(db.one('SELECT replied_at FROM prospects WHERE id=?', p).replied_at, null, 'plus compté comme réponse');
  assert.equal(db.one('SELECT status FROM campaign_items WHERE prospect_id=?', p).status, 'ready');
  assert.match(logs[0], /origine des rebonds/);
  assert.equal(await B.cleanupDeliverability(db, () => {}), null, 'une seule fois');
});

test('adresse d’annuaire périmée : remplacée par l’adresse affichée aujourd’hui sur le site de l’entreprise', async () => {
  const base = { siret: '', naf: '', tpl: 'coiffeur', city: 'NANTES', postal: '44000', address: '', created_on: '2024-01-01', dept: '44' };
  P.importProspects(db, [{ ...base, siren: '960000001', name: 'SALON PERIME' }]);
  db.run("UPDATE prospects SET email='ancien@salon-perime.fr', email_ok=1, website='https://www.salon-perime.fr/', contact_source='OpenStreetMap' WHERE siren='960000001'");
  const r = await E.siteAuditPass(db, { fetchPage: async (u) => (u.includes('salon-perime') ? '<html><head><meta name="viewport"></head><body>Contact : <a href="mailto:contact@salon-perime.fr">contact@salon-perime.fr</a> © 2026</body></html>' : '') });
  assert.equal(r.adressesMisesAJour, 1);
  const p = db.one("SELECT email, email_ok, contact_source FROM prospects WHERE siren='960000001'");
  assert.equal(p.email, 'contact@salon-perime.fr'); assert.equal(p.email_ok, null, 'nouvelle adresse revérifiée avant tout envoi'); assert.match(p.contact_source, /lue sur le site/);
});

test('validation du 01/12 : campagne n° 9 limitée aux 2 messages présentés, une seule fois', async () => {
  const B = await import('../src/bootops.js');
  db.run("UPDATE campaigns SET status='canceled' WHERE status='draft'");
  const cid = Number(db.run("INSERT INTO campaigns(name,channel,size,status,created_at) VALUES('Campagne n° 9','email',3,'draft',1)").lastInsertRowid);
  const pids = db.all('SELECT id FROM prospects LIMIT 3').map((x) => x.id);
  ['go2drive13@gmail.com', 'zolaconduite@gmail.com', 'autre@gmail.com'].forEach((a, i) => db.run("INSERT INTO campaign_items(campaign_id,prospect_id,to_addr,message,status) VALUES(?,?,?,?,'ready')", cid, pids[i], a, 'm'));
  const r = await B.approveCampaign9(db, { resolveMx: async () => [{ exchange: 'mx.gmail.com' }] }, () => {});
  assert.equal(r.horsListe, 1); assert.equal(r.pretes, 2);
  assert.equal(db.one('SELECT status FROM campaigns WHERE id=?', cid).status, 'approved');
  assert.equal(await B.approveCampaign9(db, {}, () => {}), null);
});

test('accord du 04/12 : message validé à ECAM Guyane renvoyé tel quel à sa nouvelle adresse, une seule fois', () => {
  return import('../src/bootops.js').then((B) => {
    db.run("INSERT INTO partner_outreach(org,territoire,postal,email,subject,message,status,sent_at,created_at) VALUES('ECAM Guyane','Guyane','97300','ecam973@gmail.com','Partenariat','Texte validé','sent',1,1)");
    assert.equal(B.resendEcamNewAddress(db, () => {}), 1);
    const n = db.one("SELECT * FROM partner_outreach WHERE email='gleveque@ecam97.fr'");
    assert.equal(n.status, 'ready'); assert.equal(n.message, 'Texte validé'); assert.equal(n.subject, 'Partenariat');
    assert.equal(B.resendEcamNewAddress(db, () => {}), null);
  });
});

test('validation du 04/12 : campagne n° 10 = brouillon présenté, limité aux adresses présentées, même s’il a été remplacé entre-temps', async () => {
  const B = await import('../src/bootops.js');
  const cid = Number(db.run("INSERT INTO campaigns(name,channel,size,status,created_at) VALUES('Préparée automatiquement : e-mails (2026-12-04)','email',3,'canceled',1)").lastInsertRowid);
  const base = { siret: '', naf: '', tpl: 'garage', city: 'BREST', postal: '29200', address: '', created_on: '2024-01-01', dept: '29' };
  P.importProspects(db, [1, 2, 3].map((k) => ({ ...base, siren: `97000000${k}`, name: `GARAGE C10 ${k}` })));
  const pids = db.all("SELECT id FROM prospects WHERE siren LIKE '97000000%' ORDER BY siren").map((x) => x.id);
  ['ok1@gmail.com', 'ok2@gmail.com', 'hors@gmail.com'].forEach((a, i) => db.run("INSERT INTO campaign_items(campaign_id,prospect_id,to_addr,message,status) VALUES(?,?,?,?,'ready')", cid, pids[i], a, 'm'));
  const newer = Number(db.run("INSERT INTO campaigns(name,channel,size,status,created_at) VALUES('Préparée automatiquement : e-mails (2026-12-05)','email',1,'draft',2)").lastInsertRowid);
  db.run("INSERT INTO campaign_items(campaign_id,prospect_id,to_addr,message,status) VALUES(?,?,?,?,'ready')", newer, pids[0], 'ok1@gmail.com', 'm');
  const r = await B.approveCampaign10(db, { id: cid, valides: ['ok1@gmail.com', 'ok2@gmail.com'], resolveMx: async () => [{ exchange: 'mx.gmail.com' }] }, () => {});
  assert.equal(r.pretes, 2); assert.equal(r.horsListe, 1);
  const c = db.one('SELECT name, status FROM campaigns WHERE id=?', cid); assert.equal(c.status, 'approved'); assert.equal(c.name, 'Campagne n° 10');
  assert.equal(db.one('SELECT status FROM campaign_items WHERE campaign_id=?', newer).status, 'skipped', 'pas de doublon dans le brouillon suivant');
  assert.equal(await B.approveCampaign10(db, { id: cid, valides: [] }, () => {}), null);
});

test('résumé des incidents : seulement les vrais problèmes récents ; incidents réglés clos d’eux-mêmes', async () => {
  const { runJobs } = await import('../src/jobs.js');
  const now = Date.now();
  db.run('DELETE FROM incidents'); db.run("DELETE FROM audit WHERE action='digest'"); db.run("DELETE FROM outbox WHERE template='admin_digest'");
  const ins = (sev, msg, at) => db.run('INSERT INTO incidents(fingerprint,kind,severity,message,first_at,last_at) VALUES(?,?,?,?,?,?)', msg, 'test', sev, msg, at, at);
  ins('info', 'Lecture OpenStreetMap illisible', now - 3600e3);
  ins('warning', 'Problème ancien déjà réglé', now - 3 * 864e5);
  ins('warning', 'Problème réel du jour', now - 3600e3);
  await runJobs(db, now);
  const d = db.one("SELECT payload FROM outbox WHERE template='admin_digest' ORDER BY id DESC LIMIT 1");
  assert.ok(d); const p = JSON.parse(d.payload);
  assert.equal(p.count, 1); assert.match(p.lines[0], /Problème réel du jour/);
  assert.ok(db.one("SELECT resolved_at FROM incidents WHERE message='Problème ancien déjà réglé'").resolved_at, 'clos automatiquement');
});

test('brouillon numéroté vidé par une campagne validée : annulé, ne bloque plus la préparation suivante', async () => {
  const B = await import('../src/bootops.js');
  db.run("UPDATE campaigns SET status='canceled' WHERE status='draft'");
  const vide = Number(db.run("INSERT INTO campaigns(name,channel,size,status,created_at) VALUES('Campagne n° 77','email',1,'draft',1)").lastInsertRowid);
  const pid = db.one('SELECT id FROM prospects LIMIT 1').id;
  db.run("INSERT INTO campaign_items(campaign_id,prospect_id,to_addr,message,status) VALUES(?,?,?,?,'skipped')", vide, pid, 'x@gmail.com', 'm');
  B.freezeNextCampaign(db, () => {});
  assert.equal(db.one('SELECT status FROM campaigns WHERE id=?', vide).status, 'canceled');
});

test('disque saturé (06/12) : copies temporaires orphelines supprimées, base et autres fichiers intacts', async () => {
  const fs = await import('node:fs'); const path = await import('node:path'); const os = await import('node:os');
  const { cleanTempCopies } = await import('../src/disk.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-disk-')); const dbf = path.join(dir, 'clientdirect.db');
  const old = Date.now() / 1000 - 3600;
  for (const n of ['clientdirect.db', '.backup-12-1700000000000.db', '.verification-5-1700000000000.db', 'clientdirect.db.restauration', 'autre.txt', '.backup-99-1700000000000.db']) fs.writeFileSync(path.join(dir, n), 'x'.repeat(1000));
  for (const n of ['.backup-12-1700000000000.db', '.verification-5-1700000000000.db', 'clientdirect.db.restauration', 'clientdirect.db', 'autre.txt']) fs.utimesSync(path.join(dir, n), old, old);
  const r = cleanTempCopies(dbf, () => {});
  assert.deepEqual(r.removed.sort(), ['.backup-12-1700000000000.db', '.verification-5-1700000000000.db', 'clientdirect.db.restauration'].sort());
  assert.ok(fs.existsSync(dbf), 'base intacte'); assert.ok(fs.existsSync(path.join(dir, 'autre.txt')));
  assert.ok(fs.existsSync(path.join(dir, '.backup-99-1700000000000.db')), 'copie en cours (récente) conservée');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('incidents de sauvegarde et de disque clos dès que tout est revenu à la normale ; taille de la base journalisée', async () => {
  const { dbSizeReport } = await import('../src/disk.js');
  const r = dbSizeReport(db, () => {}); assert.ok(r && r.totalMo >= 0 && r.tables.length > 0);
  const { verifyBackup } = await import('../src/backup.js');
  assert.equal(typeof verifyBackup, 'function');
  const src = (await import('node:fs')).readFileSync(new URL('../src/backup.js', import.meta.url), 'utf8');
  assert.match(src, /kind IN \('backup','backup_age'\)/); assert.match(src, /kind='backup_verify' AND resolved_at IS NULL/);
});
