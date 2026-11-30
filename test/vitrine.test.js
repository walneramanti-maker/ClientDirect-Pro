// Vitrine du professionnel : photos, présentation, avis de vrais clients, démarrage guidé, affiche avec QR code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, signup } from './helpers.js';

const app = await setup();
test.after(() => app.close());
const { qrMatrix } = await import('../src/qr.js');
const { openNow } = await import('../src/views-vitrine.js');
// Plus petite image JPEG valide (1 × 1 pixel)
const JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

test('QR code : matrice conforme (taille, motifs de repérage), texte trop long refusé', () => {
  const m = qrMatrix('https://clientdirectpro.fr/s/garage-alpha');
  assert.equal(m.length % 4, 1); assert.ok(m.length >= 25);
  for (const [x, y] of [[0, 0], [m.length - 7, 0], [0, m.length - 7]]) { assert.equal(m[y][x], true); assert.equal(m[y + 3][x + 3], true); assert.equal(m[y + 1][x + 1], false); }
  assert.throws(() => qrMatrix('x'.repeat(400)));
});

test('photos : ajout, affichage sur le site, contrôle du format, isolation entre professionnels', async () => {
  const A = await signup(app, { business: 'Garage Photo', email: 'photo@test.fr' });
  const page = await A.c.get('/pro/reglages'); const csrf = A.c.csrf(page.text);
  assert.match(page.text, /id="photos"/); assert.match(page.text, /id="vitrine"/);
  const r = await A.c.post('/pro/photos', { csrf, kind: 'cover', data: JPEG }); const j = JSON.parse(r.text);
  assert.equal(r.status, 200); assert.ok(j.ok);
  const bad = await A.c.post('/pro/photos', { csrf, kind: 'gallery', data: 'data:image/jpeg;base64,PHN2Zz4=' }); assert.equal(bad.status, 400, 'contenu qui n’est pas une image refusé');
  const site = await app.client().get(`/s/${A.t.slug}`);
  assert.match(site.text, /has-cover/); assert.match(site.text, new RegExp(`/s/${A.t.slug}/m/${j.id}`));
  const img = await app.client().get(`/s/${A.t.slug}/m/${j.id}`); assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/jpeg');
  const B = await signup(app, { business: 'Garage Autre', email: 'autre@test.fr' });
  assert.equal((await app.client().get(`/s/${B.t.slug}/m/${j.id}`)).status, 404, 'photo d’un autre professionnel introuvable');
  const pb = await B.c.get('/pro/reglages');
  assert.equal((await B.c.post(`/pro/photos/${j.id}/supprimer`, { csrf: B.c.csrf(pb.text) })).status, 404);
  assert.equal((await A.c.post(`/pro/photos/${j.id}/supprimer`, { csrf })).status, 303);
  assert.equal((await app.client().get(`/s/${A.t.slug}/m/${j.id}`)).status, 404);
});

test('présentation, atouts et réseaux : enregistrés avec les réglages et affichés sur le site', async () => {
  const A = await signup(app, { business: 'Salon Atout', email: 'atout@test.fr', tpl: 'coiffeur' });
  const site0 = await app.client().get(`/s/${A.t.slug}`);
  assert.match(site0.text, /Pourquoi nous choisir/); assert.match(site0.text, /Comment ça marche/); assert.doesNotMatch(site0.text, /id="avis"/, 'aucun avis inventé sur le site d’un vrai professionnel');
  const page = await A.c.get('/pro/reglages');
  const form = { csrf: A.c.csrf(page.text), name: 'Salon Atout', country: 'GF', currency: 'EUR', lang: 'fr', tz: 'America/Cayenne', phone: '0694998877', color: '#123456', city: 'Cayenne', address: '', lead: 'Bienvenue', faq: '', svc_name_0: 'Coupe', svc_price_0: '20', svc_dur_0: '30', svc_desc_0: '', staff_name_0: 'Poste 1', open_2: 'on', from_2: '09:00', to_2: '18:00',
    about: 'Salon familial depuis 2010.', atout_t_0: 'Coiffeuses diplômées', atout_d_0: '15 ans d’expérience', atout_t_1: '', atout_t_2: '', instagram: 'instagram.com/salonatout', facebook: '', tiktok: '' };
  const bad = await A.c.post('/pro/reglages', { ...form, facebook: 'https://exemple.com/pas-facebook' }); assert.equal(bad.status, 400);
  const r = await A.c.post('/pro/reglages', form); assert.equal(r.status, 303, (/flash err[^>]*>([^<]*(<br>[^<]*)*)/.exec(r.text) || [])[1]);
  const site = await app.client().get(`/s/${A.t.slug}`);
  assert.match(site.text, /Coiffeuses diplômées/); assert.match(site.text, /Salon familial depuis 2010/); assert.match(site.text, /https:\/\/(www\.)?instagram\.com\/salonatout/);
  assert.doesNotMatch(site.text, /Devis gratuit/, 'atouts par défaut remplacés');
});

test('avis : demandé après un rendez-vous terminé, publié une seule fois, lien infalsifiable, masquable', async () => {
  const A = await signup(app, { business: 'Garage Avis', email: 'avis@test.fr' });
  const id = Number(app.db.run("INSERT INTO appointments(tenant_id,service_name,date,time,start_min,dur,staff_id,staff_name,customer_name,customer_phone,customer_email,status,starts_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,'confirmed',?,?)", A.t.id, 'Vidange', '2030-01-01', '09:00', 540, 60, 1, 'Pont 1', 'Marie Durand', '594694112233', 'marie@client.fr', Date.now(), Date.now()).lastInsertRowid);
  const page = await A.c.get('/pro'); const csrf = A.c.csrf(page.text);
  assert.equal((await A.c.post(`/pro/rdv/${id}/statut`, { csrf, status: 'done' })).status, 303);
  const mail = app.db.one("SELECT * FROM outbox WHERE template='review_request' AND to_addr='marie@client.fr'"); assert.ok(mail, 'demande d’avis envoyée au client');
  const url = JSON.parse(mail.payload).url; const path = new URL(url).pathname;
  assert.equal((await app.client().get(path.replace(/-[0-9a-f]+$/, '-0000000000aaaaaaaaaa'))).status, 404, 'lien modifié refusé');
  const form = await app.client().get(path); assert.equal(form.status, 200); assert.match(form.text, /Votre avis sur Garage Avis/);
  const c = app.client();
  assert.equal((await c.post(path, { rating: '9', name: 'Marie' })).status, 400);
  assert.equal((await c.post(path, { rating: '5', name: 'Marie', comment: 'Rapide et sérieux' })).status, 200);
  await c.post(path, { rating: '1', name: 'Marie', comment: 'doublon' });
  assert.equal(app.db.one('SELECT COUNT(*) n FROM reviews WHERE tenant_id=?', A.t.id).n, 1, 'un seul avis par rendez-vous');
  let site = await app.client().get(`/s/${A.t.slug}`);
  assert.match(site.text, /Rapide et sérieux/); assert.match(site.text, /5\/5/);
  const rv = app.db.one('SELECT id FROM reviews WHERE tenant_id=?', A.t.id);
  const dash = await A.c.get('/pro'); assert.match(dash.text, /Masquer du site/);
  await A.c.post(`/pro/avis/${rv.id}/statut`, { csrf: A.c.csrf(dash.text), status: 'hidden' });
  site = await app.client().get(`/s/${A.t.slug}`); assert.doesNotMatch(site.text, /Rapide et sérieux/);
});

test('démarrage guidé, partage et affiche : étapes cochées d’après les réglages réels', async () => {
  const A = await signup(app, { business: 'Resto Guide', email: 'guide@test.fr', tpl: 'restaurant' });
  const d = await A.c.get('/pro');
  assert.match(d.text, /Mettez votre site en valeur/); assert.match(d.text, /Faites connaître votre site/); assert.match(d.text, /<svg[^>]+QR code de votre site/);
  const poster = await A.c.get('/pro/affiche'); assert.equal(poster.status, 200); assert.match(poster.text, /Réservez en ligne, 24 h\/24/);
  const qr = await A.c.get('/pro/qr.svg'); assert.match(qr.headers.get('content-type'), /image\/svg\+xml/);
  assert.ok(app.db.one("SELECT 1 FROM audit WHERE tenant_id=? AND action='affiche'", A.t.id), 'étape « partager » cochée');
  assert.equal((await app.client().get('/pro/affiche')).status, 303, 'affiche réservée au professionnel connecté');
});

test('site d’exemple : avis d’exemple affichés (site fictif) ; ouvert / fermé selon les horaires', async () => {
  const ex = await app.client().get('/exemple/garage');
  if (ex.status === 200) { assert.match(ex.text, /Site d’exemple fictif/); assert.match(ex.text, /Avis clients/); }
  const tn = { tz: 'UTC', hours: { 1: ['08:00', '17:00'] } };
  assert.equal(openNow(tn, new Date('2030-01-07T10:00:00Z')).open, true);
  assert.equal(openNow(tn, new Date('2030-01-07T18:00:00Z')).open, false);
  assert.match(openNow(tn, new Date('2030-01-06T18:00:00Z')).label, /demain|tomorrow/i);
});
