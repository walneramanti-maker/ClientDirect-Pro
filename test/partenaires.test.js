import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { config } from '../src/config.js';
import { sendPartnerNext, sentToday } from '../src/campaigns.js';

test('messages aux partenaires : après les prospects, heures ouvrées locales, adresse recontrôlée, plafond commun, une seule fois', async () => {
  const db = openDb(':memory:');
  Object.assign(config, { campaignSending: true, campaignDailyMax: 40, campaignGapMin: 0 });
  Object.assign(config.smtp, { host: 'ssl0.ovh.net', user: 'u', pass: 'p', from: 'contact@clientdirectpro.fr' });
  const add = (email, postal, pert) => db.run("INSERT INTO partner_outreach(org,territoire,postal,pertinence,email,subject,message,not_before,created_at) VALUES('Org','T',?,?,?,'Objet','Texte',0,0)", postal, pert, email);
  add('contact@cci-guyane.fr', '97300', 3); add('x@domaine-mort.fr', '97300', 3); add('y@cabinet.fr', '75001', 1);
  const mx = async (d) => { if (d === 'domaine-mort.fr') { const e = new Error('x'); e.code = 'ENOTFOUND'; throw e; } return [{ exchange: 'mx.' + d }]; };
  const sent = []; const send = async (o) => { sent.push(o.to); return '250 OK'; };
  // Prospects encore à envoyer : les partenaires attendent
  db.run("INSERT INTO campaigns(id,name,channel,size,status,created_at) VALUES(1,'C','email',1,'approved',0)");
  db.run("INSERT INTO prospects(id,siren,name,created_at) VALUES(1,'1','P',0)");
  db.run("INSERT INTO campaign_items(campaign_id,prospect_id,status,to_addr,message) VALUES(1,1,'ready','p@p.fr','m')");
  const mardi10hGuyane = Date.parse('2026-12-01T13:00:00Z');
  // Prospects en attente : un envoi sur trois pour les partenaires (le premier de la journée peut partir)
  db.run("INSERT INTO campaign_sends(item_id,step,sent_at) VALUES(1,0,?),(1,0,?)", mardi10hGuyane - 1000, mardi10hGuyane - 2000);
  const r0 = await sendPartnerNext(db, { now: mardi10hGuyane, send, resolveMx: mx }); assert.ok(r0.partenaire, 'part des partenaires respectée, pas de report indéfini');
  assert.match((await sendPartnerNext(db, { now: mardi10hGuyane + 30e3, send, resolveMx: mx })).skipped, /part des partenaires/);
  db.run("DELETE FROM campaign_sends"); db.run("DELETE FROM meta WHERE k='campaign_last_send'"); db.run("UPDATE partner_outreach SET status='ready', sent_at=NULL"); sent.length = 0;
  db.run("UPDATE campaign_items SET status='sent'");
  // Dimanche : rien
  assert.match((await sendPartnerNext(db, { now: Date.parse('2026-11-29T15:00:00Z'), send, resolveMx: mx })).skipped, /aucun/);
  const r = await sendPartnerNext(db, { now: mardi10hGuyane, send, resolveMx: mx });
  assert.ok(r.partenaire); assert.deepEqual(sent, ['contact@cci-guyane.fr']);
  await sendPartnerNext(db, { now: mardi10hGuyane + 60e3, send, resolveMx: mx });
  assert.equal(db.one("SELECT status FROM partner_outreach WHERE email='x@domaine-mort.fr'").status, 'skipped', 'domaine sans messagerie écarté');
  assert.deepEqual(sent, ['contact@cci-guyane.fr', 'y@cabinet.fr']);
  assert.equal(sentToday(db, mardi10hGuyane + 120e3), 2, 'compté dans le plafond commun');
  await sendPartnerNext(db, { now: mardi10hGuyane + 180e3, send, resolveMx: mx }); assert.equal(sent.length, 2, 'un seul message par partenaire');
});
