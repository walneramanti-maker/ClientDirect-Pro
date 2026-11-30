// Vitrine du professionnel : photos (logo, couverture, galerie), atouts, présentation, réseaux sociaux et avis de vrais clients.
// Aucun service externe : les photos sont redimensionnées dans le navigateur puis conservées dans la base (sauvegardée).
import crypto from 'node:crypto';
import { config } from './config.js';
import { t as tr } from './i18n.js';
import { clampStr } from './util.js';

const safeEq = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// ---------- atouts, présentation, réseaux ----------
export const DEFAULT_ATOUTS = [
  ['Réservation en ligne 24 h/24', 'Choisissez votre créneau quand vous voulez, même le soir et le week-end.'],
  ['Réponse rapide', 'Votre demande arrive directement sur notre téléphone.'],
  ['Devis gratuit', 'Décrivez votre besoin : nous vous répondons avec un prix clair.']
];
const SOCIAL = { facebook: /^https:\/\/(www\.|m\.|web\.)?(facebook|fb)\.com\/\S+$/i, instagram: /^https:\/\/(www\.)?instagram\.com\/\S+$/i, tiktok: /^https:\/\/(www\.)?tiktok\.com\/@?\S+$/i };
const socialUrl = (k, v) => { let s = clampStr(v, 200).trim(); if (!s) return ''; if (!/^https?:\/\//i.test(s)) s = 'https://' + s.replace(/^@/, k === 'tiktok' ? 'www.tiktok.com/@' : k === 'instagram' ? 'www.instagram.com/' : 'www.facebook.com/'); s = s.replace(/^http:/i, 'https:'); return SOCIAL[k].test(s) ? s : null; };

/** Atouts (3), présentation et réseaux du professionnel ; valeurs par défaut traduites tant qu'il ne les a pas personnalisés. */
export function extras(t) {
  let e = {}; try { e = JSON.parse(t.extras || '{}') || {}; } catch { e = {}; }
  const atouts = Array.isArray(e.atouts) && e.atouts.some((a) => a && a.t) ? e.atouts.filter((a) => a && a.t).slice(0, 3) : DEFAULT_ATOUTS.map(([a, b]) => ({ t: tr(a), d: tr(b), def: true }));
  return { atouts, custom: Array.isArray(e.atouts) && e.atouts.some((a) => a && a.t), about: e.about || '', facebook: e.facebook || '', instagram: e.instagram || '', tiktok: e.tiktok || '' };
}
/** Vérifie et enregistre les champs de la vitrine envoyés avec les réglages. Renvoie la liste des erreurs. */
export function updateExtras(db, tenantId, f) {
  if (f.atout_t_0 === undefined && f.about === undefined) return [];
  const errors = []; const out = { atouts: [] };
  for (let i = 0; i < 3; i++) { const a = clampStr(f[`atout_t_${i}`], 60).trim(); if (a) out.atouts.push({ t: a, d: clampStr(f[`atout_d_${i}`], 160).trim() }); }
  out.about = clampStr(f.about, 1200).trim();
  for (const k of ['facebook', 'instagram', 'tiktok']) { const u = socialUrl(k, f[k]); if (u === null) errors.push(tr('Lien {k} invalide : copiez l’adresse de votre page (https://…).', { k: k[0].toUpperCase() + k.slice(1) })); else out[k] = u; }
  if (errors.length) return errors;
  db.run('UPDATE tenants SET extras=?, updated_at=? WHERE id=?', JSON.stringify(out), Date.now(), tenantId);
  return [];
}

// ---------- photos ----------
const MAX = { logo: 1, cover: 1, gallery: 8 };
const MAX_BYTES = 700 * 1024;
const magic = (b) => (b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : b[0] === 0x89 && b[1] === 0x50 ? 'image/png' : b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP' ? 'image/webp' : null);
export const listMedia = (db, tenantId) => db.all('SELECT id, kind, pos FROM media WHERE tenant_id=? ORDER BY kind, pos, id', tenantId);
export function mediaOf(db, tenantId) {
  const all = listMedia(db, tenantId);
  return { logo: all.find((m) => m.kind === 'logo') || null, cover: all.find((m) => m.kind === 'cover') || null, gallery: all.filter((m) => m.kind === 'gallery') };
}
/** Ajoute une photo (image déjà redimensionnée par le navigateur, en data URL). Le logo et la couverture remplacent les précédents. */
export function addMedia(db, tenantId, kind, dataUrl) {
  if (!MAX[kind]) return { ok: false, msg: tr('Type de photo inconnu.') };
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) return { ok: false, msg: tr('Format non reconnu : utilisez une photo JPEG, PNG ou WebP.') };
  const buf = Buffer.from(m[2], 'base64'); const mime = magic(buf);
  if (!mime) return { ok: false, msg: tr('Format non reconnu : utilisez une photo JPEG, PNG ou WebP.') };
  if (buf.length > MAX_BYTES) return { ok: false, msg: tr('Photo trop lourde (700 Ko au plus après réduction).') };
  return db.tx(() => {
    if (kind !== 'gallery') db.run('DELETE FROM media WHERE tenant_id=? AND kind=?', tenantId, kind);
    else if (db.one("SELECT COUNT(*) n FROM media WHERE tenant_id=? AND kind='gallery'", tenantId).n >= MAX.gallery) return { ok: false, msg: tr('8 photos au plus dans la galerie : supprimez-en une avant d’en ajouter.') };
    const pos = db.one('SELECT COALESCE(MAX(pos),0)+1 p FROM media WHERE tenant_id=? AND kind=?', tenantId, kind).p;
    const id = Number(db.run('INSERT INTO media(tenant_id,kind,mime,data,pos,created_at) VALUES(?,?,?,?,?,?)', tenantId, kind, mime, buf, pos, Date.now()).lastInsertRowid);
    db.run('UPDATE tenants SET updated_at=? WHERE id=?', Date.now(), tenantId);
    return { ok: true, id };
  });
}
export const deleteMedia = (db, tenantId, id) => Number(db.run('DELETE FROM media WHERE id=? AND tenant_id=?', id, tenantId).changes) > 0;
export const getMedia = (db, tenantId, id) => db.one('SELECT mime, data, created_at FROM media WHERE id=? AND tenant_id=?', id, tenantId);

// ---------- avis de vrais clients ----------
/** Lien d'avis signé, lié à un rendez-vous terminé : un seul avis par rendez-vous, impossible à fabriquer. */
export const reviewToken = (apptId) => `v${apptId}-${crypto.createHmac('sha256', config.secret).update(`avis:${apptId}`).digest('hex').slice(0, 20)}`;
export function apptForReview(db, tenantId, token) {
  const m = /^v(\d+)-[0-9a-f]{20}$/.exec(String(token || ''));
  if (!m || !safeEq(token, reviewToken(Number(m[1])))) return null;
  return db.one("SELECT * FROM appointments WHERE id=? AND tenant_id=? AND status='done'", Number(m[1]), tenantId);
}
export function submitReview(db, t, token, f) {
  const a = apptForReview(db, t.id, token); if (!a) return { ok: false, msg: tr('Ce lien d’avis n’est pas valable.') };
  if (db.one('SELECT 1 FROM reviews WHERE appt_id=?', a.id)) return { ok: false, done: true, msg: tr('Merci, votre avis est déjà enregistré.') };
  const rating = Number(f.rating); if (!(Number.isInteger(rating) && rating >= 1 && rating <= 5)) return { ok: false, msg: tr('Choisissez une note de 1 à 5 étoiles.') };
  const name = clampStr(f.name, 40).trim() || String(a.customer_name || '').split(/\s+/)[0] || tr('Client');
  db.run('INSERT INTO reviews(tenant_id,appt_id,name,rating,comment,status,created_at) VALUES(?,?,?,?,?,?,?)', t.id, a.id, name, rating, clampStr(f.comment, 600).trim(), 'published', Date.now());
  return { ok: true, rating };
}
export const listReviews = (db, tenantId, { all = false, limit = 20 } = {}) => db.all(`SELECT * FROM reviews WHERE tenant_id=? ${all ? '' : "AND status='published'"} ORDER BY id DESC LIMIT ?`, tenantId, limit);
export function reviewStats(db, tenantId) { const r = db.one("SELECT COUNT(*) n, AVG(rating) avg FROM reviews WHERE tenant_id=? AND status='published'", tenantId); return { n: r.n, avg: r.n ? Math.round(r.avg * 10) / 10 : 0 }; }
export const setReviewStatus = (db, tenantId, id, status) => ['published', 'hidden'].includes(status) && Number(db.run('UPDATE reviews SET status=? WHERE id=? AND tenant_id=?', status, id, tenantId).changes) > 0;

// ---------- démarrage guidé ----------
/** Étapes de mise en route du site, cochées automatiquement d'après les réglages réels. */
export function onboarding(db, t) {
  const m = mediaOf(db, t.id); const e = extras(t);
  const steps = [
    { k: 'prix', done: !!t.prices_confirmed, label: 'Vérifier vos prestations et vos prix', href: '/pro/reglages#prestations' },
    { k: 'photos', done: !!(m.logo || m.cover || m.gallery.length), label: 'Ajouter votre logo et vos photos', href: '/pro/reglages#photos' },
    { k: 'atouts', done: e.custom || !!e.about, label: 'Présenter votre entreprise et vos atouts', href: '/pro/reglages#vitrine' },
    { k: 'whatsapp', done: !!t.phone, label: 'Ajouter votre numéro WhatsApp', href: '/pro/reglages#infos' },
    { k: 'partage', done: !!db.one("SELECT 1 FROM audit WHERE tenant_id=? AND action IN ('partage','affiche') LIMIT 1", t.id), label: 'Partager votre site ou imprimer votre affiche', href: '/pro/affiche' }
  ];
  return { steps, done: steps.filter((s) => s.done).length, total: steps.length };
}
