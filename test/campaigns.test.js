import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';

const app = await setup({ ADMIN_EMAIL: 'admin@cdp.fr' });
const { db } = app;
// Dans ces tests, les adresses sont considérées comme déjà vérifiées (le contrôle DNS est testé à part)
db.raw.exec("CREATE TRIGGER IF NOT EXISTS t_email_ok_i AFTER INSERT ON prospects WHEN NEW.email IS NOT NULL AND NEW.email_ok IS NULL BEGIN UPDATE prospects SET email_ok=1 WHERE id=NEW.id; END; CREATE TRIGGER IF NOT EXISTS t_email_ok_u AFTER UPDATE OF email ON prospects WHEN NEW.email IS NOT NULL AND NEW.email_ok IS NULL BEGIN UPDATE prospects SET email_ok=1 WHERE id=NEW.id; END;");
// Données de test : site considéré comme déjà analysé (sans réservation en ligne), comme après siteAuditPass
db.raw.exec("CREATE TRIGGER IF NOT EXISTS t_site_i AFTER INSERT ON prospects WHEN NEW.email IS NOT NULL AND NEW.site_flags IS NULL BEGIN UPDATE prospects SET site_flags='{}' WHERE id=NEW.id; END; CREATE TRIGGER IF NOT EXISTS t_site_u AFTER UPDATE OF email ON prospects WHEN NEW.email IS NOT NULL AND NEW.site_flags IS NULL BEGIN UPDATE prospects SET site_flags='{}' WHERE id=NEW.id; END;");
test.after(() => app.close());
const P = await import('../src/prospect.js');
const C = await import('../src/campaigns.js');

async function makeAdmin() {
  const { hashPassword, newTotpSecret, totpCode } = app.sec; const secret = newTotpSecret();
  db.run("INSERT INTO users(email,pass_hash,name,role,email_verified,totp_secret,created_at) VALUES('boss@cdp.fr',?,'Boss','superadmin',1,?,?)", hashPassword('AdminTresLong2026'), secret, Date.now());
  app.sec.resetRateLimits(); const c = app.client();
  await c.submit('/connexion', '/connexion', { email: 'boss@cdp.fr', password: 'AdminTresLong2026' });
  await c.submit('/connexion/2fa', '/connexion/2fa', { code: totpCode(secret) });
  return c;
}
let n = 600000000;
function seed(count, { dept, tpl, email = true, phone = true, score = 5 }) {
  for (let i = 0; i < count; i++) {
    const siren = String(n++); const postal = dept.length === 3 ? dept + '10' : dept + '100';
    P.importProspects(db, [{ siren, siret: '', name: `ENTREPRISE ${siren}`, naf: '', tpl, city: 'VILLE', postal, address: '', created_on: '2025-01-01', dept }]);
    db.run('UPDATE prospects SET score=?, email=?, phone=? WHERE siren=?', score, email ? `contact@e${siren}.fr` : null, phone ? '+33100000000' : null, siren);
  }
}

test('campagne : sélection par critères, message conforme, validation groupée sans envoi', async () => {
  seed(30, { dept: '59', tpl: 'garage' }); seed(10, { dept: '62', tpl: 'coiffeur' }); seed(5, { dept: '59', tpl: 'garage', email: false }); seed(4, { dept: '973', tpl: 'garage', score: 2 });
  assert.equal(C.countEligible(db, { channel: 'email', depts: ['59'], tpls: ['garage'], minScore: 3 }), 30);
  const admin = await makeAdmin();
  const page = await admin.get('/admin/campagnes'); assert.match(page.text, /Rien ne part sans vous/); assert.match(page.text, /jamais par Brevo/);
  const r = await admin.post('/admin/campagnes', { csrf: admin.csrf(page.text), name: 'Garages Nord', channel: 'email', depts: '59', tpl_garage: 'on', minScore: '3', size: '1000' });
  assert.equal(r.status, 303); const id = Number(r.location.split('/').pop());
  const cmp = db.one('SELECT * FROM campaigns WHERE id=?', id); assert.equal(cmp.size, 30, 'seules les entreprises avec e-mail');
  const det = await admin.get(`/admin/campagnes/${id}`);
  assert.match(det.text, /Valider les 30 messages/); assert.match(det.text, /formule Pro, 149 € HT\/mois \+ 399 € HT de mise en service/); assert.match(det.text, /dès 79 € HT\/mois/); assert.match(det.text, /engagement de 12 mois/); assert.match(det.text, /Essai gratuit de 14 jours, sans carte bancaire/);
  assert.match(det.text, /démonstration non officielle, lien personnel, non référencée sur Google/); assert.doesNotMatch(det.text, /visible seulement par vous/);
  assert.match(det.text, /SIRET/);
  // une opposition arrive entre la préparation et la validation
  const one = db.one('SELECT prospect_id FROM campaign_items WHERE campaign_id=? LIMIT 1', id).prospect_id;
  db.run("UPDATE prospects SET status='optout' WHERE id=?", one);
  const outbox = db.one('SELECT COUNT(*) n FROM outbox').n;
  await admin.post(`/admin/campagnes/${id}/valider`, { csrf: admin.csrf(det.text) });
  assert.equal(db.one('SELECT status FROM campaigns WHERE id=?', id).status, 'approved');
  assert.equal(db.one('SELECT COUNT(*) n FROM outbox').n, outbox, 'validation ≠ envoi');
  assert.equal(db.one("SELECT status FROM campaign_items WHERE prospect_id=?", one).status, 'skipped');
  const csv = await admin.get(`/admin/campagnes/${id}/export.csv`); assert.equal((csv.text.match(/contact@e/g) || []).length, 29);
  // pas de double sollicitation : ces entreprises ne peuvent pas entrer dans une autre campagne
  assert.throws(() => C.createCampaign(db, { channel: 'email', depts: ['59'], tpls: ['garage'], minScore: 3 }), /Aucune entreprise/);
  // SMS et appel : téléphone requis, message court ou script
  const sms = C.createCampaign(db, { channel: 'sms', depts: ['62'], tpls: ['coiffeur'], size: 3 });
  const m = db.one('SELECT message FROM campaign_items WHERE campaign_id=? LIMIT 1', sms).message; assert.ok(m.length < 320); assert.match(m, /STOP/);
  const call = C.createCampaign(db, { channel: 'appel', depts: ['59'], tpls: ['garage'], minScore: 0, size: 5 });
  assert.match(db.one('SELECT message FROM campaign_items WHERE campaign_id=? LIMIT 1', call).message, /je ne vous rappellerai pas/);
  assert.equal((await app.client().get('/admin/campagnes')).status === 200, false, 'réservé à l’administrateur');
});

test('campagnes préparées automatiquement : brouillons régénérés chaque jour, jamais validés ni envoyés, campagne validée intacte', async () => {
  db.run("UPDATE prospects SET potential=80 WHERE dept='62'"); db.run("UPDATE prospects SET email=NULL WHERE dept='62' AND id IN (SELECT id FROM prospects WHERE dept='62' ORDER BY id LIMIT 5)"); db.run("UPDATE prospects SET potential=55 WHERE dept='973'");
  const before = db.one("SELECT COUNT(*) n FROM campaign_items WHERE sent_at IS NOT NULL").n;
  const r1 = C.prepareDrafts(db, Date.UTC(2026, 10, 26));
  assert.ok(r1.email.brouillon && r1.appel.brouillon, JSON.stringify(r1));
  const d1 = db.all("SELECT id, status, channel FROM campaigns WHERE name LIKE ?", `${C.AUTO_PREFIX}%`);
  assert.deepEqual(d1.map((x) => x.status), ['draft', 'draft'], 'brouillons uniquement');
  const msg = db.one('SELECT message FROM campaign_items WHERE campaign_id=? LIMIT 1', r1.email.brouillon).message; assert.match(msg, /\/demo\//);
  // Le lendemain : anciens brouillons annulés et remplacés (liens et prospects à jour), toujours aucun envoi
  const r2 = C.prepareDrafts(db, Date.UTC(2026, 10, 27));
  assert.notEqual(r2.email.brouillon, r1.email.brouillon); assert.equal(r2.email.entreprises, r1.email.entreprises, 'mêmes entreprises reprises'); assert.equal(r2.appel.entreprises, r1.appel.entreprises);
  const both = db.one('SELECT COUNT(*) n FROM campaign_items a JOIN campaign_items b ON a.prospect_id=b.prospect_id WHERE a.campaign_id=? AND b.campaign_id=?', r2.email.brouillon, r2.appel.brouillon).n; assert.equal(both, 0, 'jamais sollicitée deux fois');
  assert.equal(db.one('SELECT status FROM campaigns WHERE id=?', r1.email.brouillon).status, 'canceled');
  assert.equal(db.one("SELECT COUNT(*) n FROM campaigns WHERE name LIKE ? AND status='draft'", `${C.AUTO_PREFIX}%`).n, 2);
  // Une campagne validée par l'administrateur n'est jamais touchée
  C.approveCampaign(db, r2.appel.brouillon); C.prepareDrafts(db, Date.UTC(2026, 10, 28));
  assert.equal(db.one('SELECT status FROM campaigns WHERE id=?', r2.appel.brouillon).status, 'approved');
  assert.equal(db.one("SELECT COUNT(*) n FROM campaign_items WHERE sent_at IS NOT NULL").n, before, 'aucun envoi');
});

test('campagnes : jamais deux fois la même adresse e-mail, textes des brouillons mis à jour', () => {
  seed(3, { dept: '74', tpl: 'garage' });
  db.run("UPDATE prospects SET email='meme@exemple.fr' WHERE dept='74'");
  const id = C.createCampaign(db, { channel: 'email', depts: ['74'], size: 10 });
  assert.equal(db.one('SELECT COUNT(*) n FROM campaign_items WHERE campaign_id=?', id).n, 1, 'une seule fois la même adresse');
  assert.equal(C.duplicateAddresses(db), 0);
  db.run("UPDATE campaign_items SET message='ancien' WHERE campaign_id=?", id);
  assert.ok(C.refreshDraftTexts(db) >= 1); assert.notEqual(db.one('SELECT message FROM campaign_items WHERE campaign_id=?', id).message, 'ancien');
});

test('campagne n° 2 : le brouillon présenté est figé et n’est plus remplacé par la préparation automatique', async () => {
  const { freezeCampaign2 } = await import('../src/bootops.js');
  seed(2, { dept: '76', tpl: 'restaurant' });
  const [a, b] = db.all("SELECT id FROM prospects WHERE dept='76'");
  db.run("UPDATE prospects SET name='GUO' WHERE id=?", a.id); db.run("UPDATE prospects SET name='BOLOGO' WHERE id=?", b.id);
  const id = C.createCampaign(db, { name: 'Préparée automatiquement : test', channel: 'email', depts: ['76'], size: 5 });
  assert.equal(freezeCampaign2(db, () => {}), id);
  assert.equal(db.one('SELECT name FROM campaigns WHERE id=?', id).name, 'Campagne n° 2');
  C.prepareDrafts(db); assert.equal(db.one('SELECT status FROM campaigns WHERE id=?', id).status, 'draft', 'non annulée');
  assert.equal(freezeCampaign2(db, () => {}), null, 'une seule fois');
});

test('campagne n° 2 : validée une seule fois, L’Antre Ducale écartée, textes prudents sur l’absence de site', async () => {
  const { approveCampaign2 } = await import('../src/bootops.js');
  seed(1, { dept: '80', tpl: 'restaurant' });
  const x = db.one("SELECT id FROM prospects WHERE dept='80'"); db.run("UPDATE prospects SET name='RESTO LOTUS (L''ANTRE DUCALE)' WHERE id=?", x.id);
  const c2 = db.one("SELECT id FROM campaigns WHERE name='Campagne n° 2'").id;
  db.run("INSERT INTO campaign_items(campaign_id,prospect_id,to_addr,message,subject,status) VALUES(?,?,?,?,?,'ready')", c2, x.id, 'a@b.fr', 'm', 's');
  const r = await approveCampaign2(db, () => {});
  assert.equal(r.validee, c2); assert.equal(db.one('SELECT status FROM campaigns WHERE id=?', c2).status, 'approved');
  assert.equal(db.one('SELECT status FROM campaign_items WHERE campaign_id=? AND prospect_id=?', c2, x.id).status, 'skipped');
  assert.equal(await approveCampaign2(db, () => {}), null, 'une seule fois');
  assert.match(db.one("SELECT message FROM campaign_items WHERE campaign_id=? AND status='ready' LIMIT 1", c2).message, /Mes recherches ne m’ont pas permis d’identifier un site Internet|Si votre site ne permet pas encore/);
});

test('campagnes : moitié Outre-mer, moitié métropole, métiers variés ; bilan par territoire', async () => {
  const { territoryReport } = await import('../src/daily.js');
  seed(10, { dept: '973', tpl: 'garage' }); seed(10, { dept: '972', tpl: 'coiffeur' }); seed(20, { dept: '31', tpl: 'restaurant' }); seed(20, { dept: '31', tpl: 'beaute' });
  const rows = C.balanced(db.all("SELECT * FROM prospects WHERE dept IN ('973','972','31')"), 20);
  assert.equal(rows.length, 20);
  assert.equal(rows.filter((p) => C.OUTREMER.includes(p.dept)).length, 10, '50 % Outre-mer');
  assert.ok(new Set(rows.filter((p) => p.dept === '31').map((p) => p.tpl)).size === 2, 'métiers alternés en métropole');
  const few = C.balanced([...db.all("SELECT * FROM prospects WHERE dept='973' LIMIT 2"), ...db.all("SELECT * FROM prospects WHERE dept='31'")], 10);
  assert.equal(few.length, 10, 'la métropole complète quand l’Outre-mer manque de prospects');
  const t = territoryReport(db); assert.ok(t.guyane.prospects >= 10 && t.martinique.prospects >= 10 && t.metropole.prospects >= 40); assert.ok('beneficeNetMois' in t.mayotte);
});

test('prospection : grandes enseignes exclues ; sites retrouvés seulement s’ils citent la ville ou le code postal', async () => {
  const E = await import('../src/enrich.js');
  assert.ok(C.isFranchise({ name: 'AUTOCONFIANCE91 (EWIGO)' })); assert.ok(C.isFranchise({ name: 'EMELINE BESCOU (FRANCK PROVOST)' })); assert.ok(!C.isFranchise({ name: 'GARAGE CHAUVET' }));
  const p = { id: 1, name: "TI' BATO BURGER (TI BATO BURGER SAS)", city: 'CAYENNE', postal: '97300', dept: '973' };
  const c = E.siteCandidates(p); assert.ok(c[0].endsWith('.gf/'), 'extension du territoire d’abord'); assert.ok(c.some((u) => /tibatoburger/.test(u)));
  assert.equal(E.siteCandidates({ name: 'REMI FRANCOIS', city: 'ROUEN' }).length, 0, 'pas de devinette pour un nom de personne');
  assert.ok(E.siteMatches('<p>Contact : 12 rue X, 97300 Cayenne</p>', p)); assert.ok(!E.siteMatches('<p>Burger à Lyon</p>', p));
  seed(1, { dept: '973', tpl: 'restaurant' }); const q = db.one("SELECT * FROM prospects WHERE dept='973' ORDER BY id DESC LIMIT 1");
  db.run("UPDATE prospects SET name='TI BATO BURGER', city='CAYENNE', postal='97300', website=NULL, email=NULL WHERE id=?", q.id);
  const r = await E.guessSitePass(db, { max: 50, fetchPage: async (u) => (u.includes('tibatoburger.gf') ? '<html>Cayenne 97300</html>' : '') });
  assert.ok(r.found >= 1); assert.match(db.one('SELECT website FROM prospects WHERE id=?', q.id).website, /tibatoburger\.gf/);
});

test('adresses qui ne sont pas celles de l’entreprise : réseau, groupe, plateforme, service RH', async () => {
  const C = await import('../src/campaigns.js');
  for (const e of ['help.fr@booksy.com', 'rh@groupeandreanne.fr', 'vulco.hbm@orange.fr', 'belfort@depiltech.com', 'x@saint-algue.com']) assert.equal(C.isFranchise({ name: 'Salon', email: e }), true, e);
  for (const e of ['contact@g-15.fr', 'loic-coiffure@orange.fr', 'elise@elisebeaute.fr']) assert.equal(C.isFranchise({ name: 'Salon', email: e }), false, e);
});
