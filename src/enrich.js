// Recherche automatique des coordonnées professionnelles publiques (téléphone, site, e-mail générique).
// Source : fiches d'établissement publiques (Maps) via l'API Firecrawl, puis la page contact du site de l'entreprise.
// Désactivée tant qu'aucune clé n'est fournie et qu'aucun plafond mensuel de crédits n'est autorisé.
import { config } from './config.js';
import { net } from './net.js';
import { emailOk } from './util.js';
import { recordIncident } from './incidents.js';
import { TEMPLATES } from './templates.js';
import { ACTIVITIES } from './activities.js';
import { displayName, isPersonName, fromSirene, importProspects, sireneBySiren } from './prospect.js';
import { tplFromNaf } from './templates.js';
import { isSuppressed } from './suppression.js';
// Types d'établissements OpenStreetMap correspondant aux métiers ciblés
const OSM_KIND_TPL = (k) => /^(hairdresser|beauty|massage|cosmetics|restaurant|fast_food|cafe|car_repair|car|tyres|motorcycle|car_rental|electrician|plumber|carpenter|builder|painter|roofer|hvac|locksmith|tiler|plasterer|glaziery|stonemason|metal_construction|gardener|security)$/.test(String(k || ''));
import { deptOf } from './france.js';
import { analyzeSite, isPlatform, refreshPotentials } from './potential.js';
import { osmPlaces, OSM_SOURCE } from './osm.js';
import { cleanContacts } from './suppression.js';

const API = () => (config.firecrawlApi || 'https://api.firecrawl.dev').replace(/\/$/, '');
const month = (now = Date.now()) => new Date(now).toISOString().slice(0, 7);
const meta = (db, k) => db.one('SELECT v FROM meta WHERE k=?', k)?.v;
const setMeta = (db, k, v) => db.run('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(v));

/** Plafond mensuel : réglé dans l'administration (prioritaire) ou par ENRICH_MONTHLY_CREDITS. 0 = arrêté. */
export function enrichCap(db) { const v = meta(db, 'enrich_monthly_credits'); return v != null ? Number(v) : config.enrichMonthlyCredits; }
export function creditsUsed(db, now = Date.now()) { return Number(meta(db, `enrich_credits_${month(now)}`) || 0); }
const day = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
function spend(db, n, now) { setMeta(db, `enrich_credits_${month(now)}`, creditsUsed(db, now) + n); setMeta(db, `enrich_credits_day_${day(now)}`, usedToday(db, now) + n); }
export function usedToday(db, now = Date.now()) { return Number(meta(db, `enrich_credits_day_${day(now)}`) || 0); }
/** Plafond effectif du jour : le reste du mois réparti sur les jours restants (aujourd'hui compris). */
export function effectiveCap(db, now = Date.now()) {
  const cap = enrichCap(db); if (!config.enrichPacing) return cap;
  const d = new Date(now); const daysLeft = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate() - d.getUTCDate() + 1;
  const before = creditsUsed(db, now) - usedToday(db, now);
  return Math.min(cap, before + Math.ceil(Math.max(0, cap - before) / daysLeft));
}
// Garde-fou « aucune dépense » : si le solde de crédits Firecrawl connu tombe sous 20, l'enrichissement s'arrête de lui-même
// (jamais de dépassement ni de rechargement). Le solde est relevé au démarrage et chaque jour.
export function enrichEnabled(db) { const rem = meta(db, 'firecrawl_remaining'); return !!config.firecrawlKey && enrichCap(db) > 0 && (rem == null || Number(rem) > 20); }
/** Solde réel du compte Firecrawl (lecture seule) : crédits restants et crédits du forfait. */
export async function firecrawlCredits(db) {
  if (!config.firecrawlKey) return { cle: false };
  const res = await net.fetch(`${API()}/v2/team/credit-usage`, { headers: { authorization: `Bearer ${config.firecrawlKey}` }, signal: AbortSignal.timeout(20000) });
  const j = await res.json().catch(() => ({})); const d = j.data || j;
  const out = { http: res.status, restants: d.remaining_credits ?? d.remainingCredits ?? null, forfait: d.plan_credits ?? d.planCredits ?? null, debutPeriode: d.billing_period_start ?? d.billingPeriodStart ?? null, finPeriode: d.billing_period_end ?? d.billingPeriodEnd ?? null };
  if (out.restants != null) setMeta(db, 'firecrawl_remaining', String(out.restants));
  return { ...out, plafondMensuelApplication: enrichCap(db), utilisesCeMois: creditsUsed(db), enrichissementActif: enrichEnabled(db) };
}

/** Mots significatifs d'un nom d'entreprise, sans formes juridiques ni mots vides. */
const STOP = new Set(['guyane', 'guadeloupe', 'martinique', 'reunion', 'mayotte', 'france', 'saint', 'sainte', 'st', 'ste', 'sur', 'en', 'centre', 'ville', 'sarl', 'sas', 'sasu', 'eurl', 'ei', 'snc', 'sci', 'et', 'de', 'du', 'des', 'la', 'le', 'les', 'l', 'd', 'a', 'au', 'aux', 'chez', 'garage', 'auto', 'automobile', 'restaurant', 'snack', 'salon', 'coiffure', 'institut', 'beaute', 'location', 'multiservice', 'multiservices', 'services', 'service']);
export const words = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length > 1 && !STOP.has(w));
/** Une fiche correspond-elle à l'entreprise du registre ? Même code postal (ou même ville) et un nom proche. */
export function matches(place, p) {
  const addr = String(place.address || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const city = String(p.city || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  const sameArea = (p.postal && addr.includes(p.postal)) || (city && addr.replace(/[^a-z]+/g, ' ').includes(city));
  if (!sameArea) return false;
  const cityWords = new Set(words(p.city));
  const clean = (arr) => arr.filter((w) => !cityWords.has(w));
  const trade = clean(words(displayName(p.name))); const a = new Set(trade.length ? trade : clean(words(p.name))); const b = clean(words(place.name));
  if (!a.size || !b.length) return false;
  const common = b.filter((w) => a.has(w)).length;
  return common >= Math.min(2, a.size) || (common >= 1 && a.size === 1);
}

let lastCall = 0;
async function paced() { const wait = lastCall + config.firecrawlPauseMs - Date.now(); if (wait > 0) await new Promise((ok) => setTimeout(ok, wait)); lastCall = Date.now(); }
async function alexandria(db, provider, capability, options, credits, now) {
  await paced();
  const res = await net.fetch(`${API()}/v2/scrape`, { method: 'POST', signal: AbortSignal.timeout(90000), headers: { authorization: `Bearer ${config.firecrawlKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ alexandria: { provider, capability, options } }) });
  spend(db, credits, now);
  if (res.status === 402) throw Object.assign(new Error('Crédits Firecrawl épuisés'), { stop: true });
  if (res.status === 429) throw Object.assign(new Error('Limite de requêtes Firecrawl'), { stop: true });
  if (!res.ok) throw new Error(`Firecrawl ${res.status}`);
  const j = await res.json();
  const item = [].concat(j.data?.alexandria || [])[0] || {};
  if (item.error) throw new Error(`Firecrawl : ${item.error.code || item.error.message || 'erreur'}`);
  const d = item.data || {};
  return Array.isArray(d.results) ? d.results : Array.isArray(item.records) ? item.records : Array.isArray(d) ? d : [];
}
/** Cherche les fiches d'un métier dans une ville (20 par page, 10 crédits). */
export async function searchPlaces(db, { query, postal }, now = Date.now()) {
  return alexandria(db, 'firecrawl-maps', 'businesses/search', { query, country: 'fr', language: 'fr', locality: postal || undefined, include_opening_hours: false }, 10, now);
}
/** Adresse e-mail publique sur la page contact du site (1 crédit). Les adresses génériques (contact@…) sont préférées. */
// Pages qui ne sont pas le site de l'entreprise (leur e-mail serait celui de la plateforme) : voir potential.js
async function pageOn(db, url, now) {
  await paced();
  const res = await net.fetch(`${API()}/v2/scrape`, { method: 'POST', signal: AbortSignal.timeout(90000), headers: { authorization: `Bearer ${config.firecrawlKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ url, formats: ['markdown', 'rawHtml'], onlyMainContent: false }) });
  spend(db, 1, now);
  if (!res.ok) return null;
  const j = await res.json(); if (Number(j.data?.metadata?.statusCode) >= 400) return null;
  const md = String(j.data?.markdown || ''); const html = String(j.data?.rawHtml || '');
  const emails = [...new Set((md.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || []).map((e) => e.toLowerCase()))].filter((e) => !/\.(png|jpe?g|gif|webp|svg)$/.test(e) && !/(example|sentry|wixpress|domain|godaddy|ovh)\./.test(e));
  return { md, html, emails };
}
/**
 * Lit le site de l'entreprise : page d'accueil (analyse du site + e-mail), puis page contact si l'e-mail manque.
 * 2 crédits au maximum. Adresses génériques préférées. Renvoie { email, site }.
 */
export async function inspectSite(db, website, now = Date.now(), cap = Infinity, { needEmail = true } = {}) {
  let url; try { url = new URL(website); } catch { return { email: null, site: null }; }
  if (!/^https?:$/.test(url.protocol) || isPlatform(website)) return { email: null, site: null };
  const host = url.hostname.replace(/^www\./, '');
  const pick = (list) => list.find((e) => /^(contact|info|bonjour|hello|accueil|devis|rdv|reservation|commande|admin|secretariat)@/.test(e)) || list.find((e) => e.endsWith('@' + host)) || list[0] || null;
  let site = null; let email = null;
  for (const [i, page] of [url.origin + '/', url.origin + '/contact'].entries()) {
    if (creditsUsed(db, now) + 1 > cap) break;
    if (i > 0 && (!needEmail || email)) break;
    const got = await pageOn(db, page, now).catch(() => null);
    if (!got) continue;
    if (i === 0) site = analyzeSite({ url: website, html: got.html, md: got.md });
    email = email || pick(got.emails);
  }
  return { email, site };
}
export async function findEmail(db, website, now = Date.now(), cap = Infinity) { return (await inspectSite(db, website, now, cap)).email; }
function saveSite(db, id, site, now) {
  if (site) db.run('UPDATE prospects SET site_status=?, site_flags=?, site_checked_at=? WHERE id=?', site.status, JSON.stringify(site), now, id);
}
/** Statut du site connu sans lecture : aucun, ou simple page sur une plateforme. */
function siteFromListing(website, confirmed) { return !website ? (confirmed ? 'aucun' : 'aucun_probable') : isPlatform(website) ? 'plateforme' : null; }
const phoneOk = (s) => /^\+?[\d\s.()-]{8,20}$/.test(String(s || ''));
/**
 * Vérifie une fiche Maps dans le registre public (gratuit) : entreprise active, même code postal, nom proche,
 * sans opposition à la prospection, petite taille. Renvoie le prospect à importer, ou null.
 */
export async function verifyInSirene(place, { postal, city, tpl }) {
  // La fiche peut être dans une commune voisine : on prend le code postal de SA propre adresse
  const own = (String(place.address || '').match(/\b(97[1-6]\d{2}|[0-9]{2}\d{3})\b/) || [])[1] || postal;
  const q = words(place.name).filter((w) => !words(city).includes(w)).slice(0, 4).join(' ');
  if (!q) return null;
  const res = await net.fetch(`${config.sireneApi}/search?q=${encodeURIComponent(q)}&code_postal=${own}&etat_administratif=A&per_page=5`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) return null;
  postal = own;
  for (const r of (await res.json()).results || []) {
    const ens = [...(r.siege?.liste_enseignes || []), ...((r.matching_etablissements || []).flatMap((e) => e.liste_enseignes || []))];
    const label = ens.length ? `${r.nom_complet} (${ens[0]})` : r.nom_complet;
    if (!matches(place, { name: label, postal, city })) continue;
    const p = fromSirene(r, tpl, null, deptOf(postal));
    if (!p || !['NN', '00', '01', '02', '03', '11'].includes(p.staff)) return null; // opposition, non-diffusion ou trop grande
    return p;
  }
  return null;
}

/**
 * Coordonnées gratuites d'abord : OpenStreetMap, une requête par code postal et métier.
 * Les entreprises trouvées n'ont plus besoin de Firecrawl ; les autres restent pour la recherche Maps.
 */
export async function osmPass(db, { maxGroups = 25, now = Date.now(), pause = config.prospectPauseMs } = {}) {
  const r = { groups: 0, found: 0, stopped: '' };
  if (!config.osmEnrich) { r.stopped = 'désactivé'; return r; }
  const groups = db.all(`SELECT postal, MIN(city) city FROM prospects p WHERE status='new' AND enriched_at IS NULL AND osm_checked_at IS NULL AND postal!='' GROUP BY postal ORDER BY (MIN(p.dept) IN ('971','972','973','974','976')) DESC, (SELECT COUNT(*) FROM prospects q WHERE q.dept=MIN(p.dept) AND q.osm_checked_at IS NOT NULL) ASC, MAX(score) DESC, COUNT(*) DESC LIMIT ?`, maxGroups);
  for (const g of groups) {
    let places = [];
    try { places = await osmPlaces(g.postal, g.city); r.groups++; }
    catch (e) { r.groups++; if (e.stop) { r.stopped = e.message; break; } recordIncident(db, { kind: 'enrichissement', severity: 'info', message: String(e.message).slice(0, 160) }); continue; }
    const used = new Set();
    for (const p of db.all("SELECT * FROM prospects WHERE status='new' AND enriched_at IS NULL AND postal=?", g.postal)) {
      // Correspondance exacte par numéro SIRET quand la fiche OpenStreetMap l'indique, sinon par nom et adresse
      let i = places.findIndex((x, j) => !used.has(j) && x.siren && x.siren === p.siren);
      if (i < 0) i = places.findIndex((x, j) => !used.has(j) && !x.siren && matches(x, p));
      if (i < 0) { db.run('UPDATE prospects SET osm_checked_at=? WHERE id=?', now, p.id); continue; }
      used.add(i); const pl = places[i];
      const phone = phoneOk(pl.phone) ? pl.phone : null;
      db.run('UPDATE prospects SET phone=?, website=?, email=?, contact_source=?, enriched_at=?, osm_checked_at=?, site_status=COALESCE(?, site_status) WHERE id=?',
        phone, pl.website || null, pl.email || null, OSM_SOURCE, phone || pl.email ? now : null, now, siteFromListing(pl.website, false), p.id);
      if (phone || pl.email) r.found++;
    }
    // Découverte gratuite : établissements des métiers ciblés présents sur OpenStreetMap avec leur SIRET,
    // vérifiés au registre public (actif, sans opposition, 20 salariés au plus) avant import
    let checked = 0;
    for (const [j, pl] of places.entries()) {
      if (used.has(j) || !pl.siren || !OSM_KIND_TPL(pl.kind) || checked >= 15) continue;
      if (db.one('SELECT 1 FROM prospects WHERE siren=?', pl.siren) || isSuppressed(db, { siren: pl.siren, phone: pl.phone, email: pl.email })) continue;
      checked++;
      let p = null; try { p = await sireneBySiren(pl.siren); } catch { p = null; }
      if (pause) await new Promise((ok) => setTimeout(ok, pause));
      if (!p || !['NN', '00', '01', '02', '03', '11'].includes(p.staff) || !tplFromNaf(p.naf)) continue;
      importProspects(db, [p]);
      const phone = phoneOk(pl.phone) ? pl.phone : null;
      db.run('UPDATE prospects SET phone=?, website=?, email=?, contact_source=?, enriched_at=?, osm_checked_at=?, site_status=? WHERE siren=?', phone, pl.website || null, pl.email || null, OSM_SOURCE + ', SIRET vérifié au registre', phone || pl.email ? now : null, now, siteFromListing(pl.website, false), pl.siren);
      r.discovered = (r.discovered || 0) + 1; if (phone || pl.email) r.found++;
    }
    if (r.groups % 5 === 0 && config.appEnv !== 'test') console.log(`Coordonnées (OpenStreetMap) : ${r.groups}/${groups.length} codes postaux, ${r.found} trouvées`);
    if (pause) await new Promise((ok) => setTimeout(ok, Math.max(pause, 1000))); // usage raisonnable du service public
  }
  return r;
}

/**
 * Complète les prospects « À contacter » sans coordonnées, groupés par ville et métier :
 * 1. OpenStreetMap (gratuit) ; 2. fiches Maps via Firecrawl (10 crédits la recherche) pour ce qui manque ;
 * 3. lecture des sites (1 à 2 crédits) pour l'e-mail et l'analyse du site. Les entreprises SANS site sont gardées :
 * ce sont les prospects prioritaires, joignables par téléphone. S'arrête au plafond mensuel de crédits.
 */
export async function enrichBatch(db, { maxSearches = 20, now = Date.now(), emails = true, discover = true, pause = config.prospectPauseMs, osm = config.osmEnrich } = {}) {
  const r = { osm: null, searches: 0, matched: 0, discovered: 0, unverified: 0, emails: 0, sites: 0, reachable: 0, credits: 0, stopped: '' };
  if (osm) { r.osm = await osmPass(db, { now, pause }).catch((e) => ({ error: e.message })); r.reachable += r.osm.found || 0; }
  if (!enrichEnabled(db)) { r.stopped = 'désactivé'; finish(db, r, now); return r; }
  const start = creditsUsed(db, now); const cap = effectiveCap(db, now);
  const siteFor = async (id, website, needEmail = true) => {
    if (!website || creditsUsed(db, now) + 1 > cap || isPlatform(website)) return null;
    try { const { email, site } = await inspectSite(db, website, now, cap, { needEmail: emails && needEmail }); saveSite(db, id, site, now); if (site) r.sites++; if (email) r.emails++; return email; } catch { return null; }
  };
  // Sites connus pas encore lus (trouvés via OpenStreetMap ou anciens passages) : analyse + e-mail
  for (const p of db.all("SELECT id, website, email FROM prospects WHERE website IS NOT NULL AND site_checked_at IS NULL AND status='new' LIMIT 10")) {
    if (isPlatform(p.website)) { db.run("UPDATE prospects SET site_status='plateforme', site_checked_at=? WHERE id=?", now, p.id); continue; }
    if (creditsUsed(db, now) + 2 > cap) break;
    const e = await siteFor(p.id, p.website, !p.email);
    db.run("UPDATE prospects SET email=COALESCE(email,?), site_checked_at=COALESCE(site_checked_at,?) WHERE id=?", e, now, p.id);
  }
  // Répartition nationale : d'abord les départements les moins couverts, pour ne pas privilégier un territoire
  const groups = db.all(`SELECT tpl, COALESCE(activity,'') activity, postal, MIN(city) city, MIN(dept) dept, COUNT(*) n FROM prospects p WHERE status='new' AND enriched_at IS NULL AND postal!='' GROUP BY tpl, COALESCE(activity,''), postal ORDER BY (MIN(dept) IN ('971','972','973','974','976')) DESC, (SELECT COUNT(*) FROM prospects q WHERE q.dept=MIN(p.dept) AND q.enriched_at IS NOT NULL) ASC, MAX(score) DESC, n DESC LIMIT ?`, maxSearches);
  for (const g of groups) {
    if (creditsUsed(db, now) + 10 > cap) { r.stopped = cap < enrichCap(db) ? 'quota du jour atteint (crédits répartis sur le mois)' : 'plafond mensuel atteint'; break; }
    const pending = db.all("SELECT * FROM prospects WHERE status='new' AND enriched_at IS NULL AND tpl=? AND COALESCE(activity,'')=? AND postal=?", g.tpl, g.activity, g.postal);
    const label = (ACTIVITIES[g.activity]?.label || TEMPLATES[g.tpl]?.metier || g.tpl).toLowerCase();
    let places = [];
    try { places = await searchPlaces(db, { query: `${label} ${g.postal} ${g.city}`, postal: g.postal }, now); r.searches++; }
    catch (e) { r.searches++; if (e.stop) { r.stopped = e.message; break; } recordIncident(db, { kind: 'enrichissement', severity: 'info', message: String(e.message).slice(0, 160) }); }
    const used = new Set();
    // 1. Entreprises déjà repérées dans le registre
    for (const p of pending) {
      const pl = places.find((x, i) => !used.has(i) && x.business_status !== 'permanently_closed' && matches(x, p));
      if (!pl) { db.run('UPDATE prospects SET enriched_at=?, contact_source=? WHERE id=?', now, 'non trouvé', p.id); continue; }
      used.add(places.indexOf(pl));
      const phone = phoneOk(pl.phone_e164 || pl.phone) ? (pl.phone_e164 || pl.phone) : null;
      db.run('UPDATE prospects SET phone=?, website=?, contact_source=?, enriched_at=?, maps_closed=?, site_status=? WHERE id=?', phone, pl.website || null, 'fiche publique (Maps) + site', now, pl.business_status === 'temporarily_closed' ? 1 : 0, siteFromListing(pl.website, true), p.id);
      const email = await siteFor(p.id, pl.website); if (email) db.run('UPDATE prospects SET email=? WHERE id=?', email, p.id);
      if (pl.website) db.run('UPDATE prospects SET site_checked_at=COALESCE(site_checked_at,?) WHERE id=?', now, p.id);
      r.matched++; if (phone || email) r.reachable++;
    }
    // 2. Autres établissements ouverts de la fiche, avec ou sans site : vérifiés dans le registre (gratuit) avant tout import
    if (discover) for (const [i, pl] of places.entries()) {
      if (used.has(i) || pl.business_status === 'permanently_closed' || !(pl.phone || pl.phone_e164 || pl.website)) continue;
      let p = null; try { p = await verifyInSirene(pl, { postal: g.postal, city: g.city, tpl: g.tpl }); } catch { p = null; }
      if (pause) await new Promise((ok) => setTimeout(ok, pause));
      if (!p) { r.unverified++; continue; }
      if (db.one('SELECT 1 FROM prospects WHERE siren=?', p.siren)) continue;
      importProspects(db, [p]);
      const id = db.one('SELECT id FROM prospects WHERE siren=?', p.siren).id;
      const phone = phoneOk(pl.phone_e164 || pl.phone) ? (pl.phone_e164 || pl.phone) : null;
      db.run('UPDATE prospects SET phone=?, website=?, contact_source=?, enriched_at=?, site_status=? WHERE id=?', phone, pl.website || null, 'fiche publique (Maps) vérifiée au registre', now, siteFromListing(pl.website, true), id);
      const email = await siteFor(id, pl.website); if (email) db.run('UPDATE prospects SET email=? WHERE id=?', email, id);
      if (pl.website) db.run('UPDATE prospects SET site_checked_at=COALESCE(site_checked_at,?) WHERE id=?', now, id);
      r.discovered++; if (phone || email) r.reachable++;
    }
  }
  r.credits = creditsUsed(db, now) - start;
  finish(db, r, now);
  return r;
}
function finish(db, r, now) {
  r.qualite = cleanContacts(db); // format international, doublons, oppositions
  setMeta(db, `enrich_reachable_${month(now)}`, Number(meta(db, `enrich_reachable_${month(now)}`) || 0) + r.reachable);
  refreshPotentials(db);
  db.run("INSERT INTO audit(action,detail,created_at) VALUES('job.enrich',?,?)", JSON.stringify(r), now);
}
export function enrichStatus(db, now = Date.now()) {
  const c = db.one("SELECT COUNT(*) total, SUM(enriched_at IS NOT NULL) done, SUM(phone IS NOT NULL) phones, SUM(email IS NOT NULL) emails FROM prospects WHERE status!='optout'");
  const reach = Number(meta(db, `enrich_reachable_${month(now)}`) || 0); const used = creditsUsed(db, now);
  // Coût par prospect réellement joignable (téléphone ou e-mail trouvé), en crédits et en euros selon le prix du crédit
  const perReach = reach ? used / reach : null;
  return { enabled: enrichEnabled(db), keySet: !!config.firecrawlKey, cap: enrichCap(db), used, today: usedToday(db, now), todayCap: effectiveCap(db, now) - (used - usedToday(db, now)), reachableMonth: reach, creditsPerReachable: perReach, eurPerReachable: perReach != null ? perReach * config.enrichEurPerCredit : null, ...c };
}

// ---------- Recherche gratuite d'e-mails publics sur le site de l'entreprise (sans service payant) ----------
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const BAD_EMAIL = /\.(png|jpe?g|gif|webp|svg|css|js)$|(example|sentry|wixpress|domain|godaddy|ovh|wordpress|w3\.org|schema\.org)\./i;
async function fetchPublic(url) {
  const res = await net.fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'Mozilla/5.0 (compatible; ClientDirectPro/1.0; +https://clientdirectpro.fr)', accept: 'text/html' } });
  if (!res.ok || !/html/i.test(res.headers.get('content-type') || '')) return '';
  return (await res.text()).slice(0, 600000);
}
/**
 * Lit la page d'accueil puis la page contact du site public de l'entreprise (2 pages au plus, lecture simple, gratuite)
 * et retient l'adresse e-mail professionnelle affichée. Ne touche qu'aux entreprises qui ont un site et pas encore d'e-mail.
 */
export async function freeEmailPass(db, { max = 60, now = Date.now() } = {}) {
  const r = { checked: 0, found: 0, sansReponse: 0, erreurs: {} };
  // Version 2 : les visites qui avaient échoué faute de réseau sont oubliées une fois, pour être refaites
  if (!db.one("SELECT 1 FROM meta WHERE k='free_email_v2'")) { db.run("DELETE FROM meta WHERE k LIKE 'free_email_%'"); db.run("INSERT OR IGNORE INTO meta(k,v) VALUES('free_email_v2','1')"); }
  const rows = db.all("SELECT id, website FROM prospects WHERE website IS NOT NULL AND website!='' AND (email IS NULL OR email='') AND status NOT IN ('optout') AND id NOT IN (SELECT CAST(substr(k, 12) AS INTEGER) FROM meta WHERE k LIKE 'free_email_%') ORDER BY (dept IN ('971','972','973','974','976')) DESC, potential DESC LIMIT ?", max);
  for (const p of rows) {
    r.checked++;
    let url; try { url = new URL(/^https?:\/\//i.test(p.website) ? p.website : `https://${p.website}`); } catch { db.run('INSERT OR IGNORE INTO meta(k,v) VALUES(?,?)', `free_email_${p.id}`, String(now)); continue; }
    // Page Facebook, Instagram ou plateforme de réservation : pas de site propre à lire ; marquée vue pour ne pas bloquer les suivantes
    if (!/^https?:$/.test(url.protocol) || isPlatform(p.website)) { r.plateformes = (r.plateformes || 0) + 1; db.run('INSERT OR IGNORE INTO meta(k,v) VALUES(?,?)', `free_email_${p.id}`, String(now)); continue; }
    const host = url.hostname.replace(/^www\./, ''); let found = []; let answered = false; let home = null;
    for (const page of [url.origin + '/', url.origin + '/contact']) {
      const html = await fetchPublic(page).then((h) => { answered = true; if (home === null) home = h; return h; }).catch((e) => { const k = String(e.cause?.code || e.name || 'erreur'); r.erreurs[k] = (r.erreurs[k] || 0) + 1; return ''; });
      found = [...new Set((html.replace(/&#64;|\[at\]|\(at\)/gi, '@').match(EMAIL_RE) || []).map((e) => e.toLowerCase()))].filter((e) => !BAD_EMAIL.test(e));
      if (found.length) break;
    }
    // Le site n'a pas répondu (réseau) : nouvel essai plus tard ; sinon, visite enregistrée pour ne jamais revenir
    if (!answered) {
      r.sansReponse++; const k = `free_email_try_${p.id}`; const tries = Number(db.one('SELECT v FROM meta WHERE k=?', k)?.v || 0) + 1;
      db.run('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(tries));
      if (tries >= 3) db.run('INSERT OR IGNORE INTO meta(k,v) VALUES(?,?)', `free_email_${p.id}`, String(now)); // site injoignable : abandon après 3 essais
      continue;
    }
    db.run('INSERT OR IGNORE INTO meta(k,v) VALUES(?,?)', `free_email_${p.id}`, String(now));
    if (home) saveSite(db, p.id, analyzeSite({ url: url.href, html: home }), now); // page d'accueil déjà lue : analyse sans coût
    const email = found.find((e) => e.endsWith('@' + host)) || found.find((e) => /^(contact|info|bonjour|hello|accueil|devis|rdv|reservation|commande|secretariat)@/.test(e)) || found[0];
    if (email && emailOk(email)) { db.run("UPDATE prospects SET email=?, contact_source=COALESCE(contact_source,'site_public'), enriched_at=? WHERE id=? AND (email IS NULL OR email='')", email, now, p.id); r.found++; }
  }
  return r;
}

/**
 * Source gratuite supplémentaire : retrouver le site d'une entreprise qui n'en a pas de connu, en essayant les adresses les plus
 * probables (nom de l'enseigne + .fr, .com ou l'extension du territoire). Un site n'est retenu que s'il mentionne la ville ou le
 * code postal de l'entreprise (évite les homonymes). L'Outre-mer passe en premier. Les adresses e-mail sont ensuite lues
 * gratuitement sur ces sites par freeEmailPass.
 */
const TLD_DOM = { '973': ['gf'], '971': ['gp'], '972': ['mq'], '974': ['re'], '976': ['yt'] };
const plain = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
export function siteCandidates(p) {
  const name = displayName(p.name); if (!name || isPersonName(name)) return [];
  const words = plain(name).replace(/&/g, ' et ').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w && !['sarl', 'sas', 'eurl', 'sasu', 'snc', 'ei', 'le', 'la', 'les', 'de', 'du', 'des', 'l', 'd'].includes(w));
  if (!words.length || words.join('').length < 4) return [];
  const slugs = [...new Set([words.join(''), words.join('-')])];
  const tlds = [...(TLD_DOM[p.dept] || []), 'fr', 'com'];
  // Variantes avec la ville (« pizzeriamadeleine-remire.fr », « garagedupontcayenne.com »), fréquentes chez les indépendants
  const city = plain(p.city || '').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w && !['le', 'la', 'les', 'de', 'du', 'des', 'sur', 'saint', 'sainte'].includes(w))[0] || '';
  const withCity = city && city.length >= 4 ? [`${words.join('')}${city}`, `${words.join('-')}-${city}`] : [];
  return [...slugs.flatMap((sl) => tlds.map((t) => `https://www.${sl}.${t}/`)).slice(0, 6), ...withCity.flatMap((sl) => ['fr', 'com'].map((t) => `https://www.${sl}.${t}/`))].slice(0, 10);
}
export function siteMatches(html, p) {
  const h = plain(html); const city = plain(p.city).replace(/[^a-z0-9]+/g, ' ').trim();
  return (!!p.postal && h.includes(p.postal)) || (city.length >= 4 && h.replace(/[^a-z0-9]+/g, ' ').includes(city));
}
export async function guessSitePass(db, { max = 240, now = Date.now(), fetchPage = fetchPublic, parallel = 8 } = {}) {
  const r = { checked: 0, found: 0, outremer: 0, trouvesOutremer: 0, parTerritoire: {} };
  // Tous les territoires en parallèle (une part par territoire d'Outre-mer, la Guyane en plus grande part, puis la métropole),
  // et, en Guyane, les communes prioritaires d'abord (Saint-Laurent-du-Maroni, Mana, Cayenne, Matoury, Kourou, Rémire-Montjoly)
  const base = `SELECT id, name, city, postal, dept FROM prospects WHERE (website IS NULL OR website='') AND (email IS NULL OR email='') AND status='new'
    AND id NOT IN (SELECT CAST(substr(k, 12) AS INTEGER) FROM meta WHERE k LIKE 'guess_site_%')`;
  const parts = [['973', 0.25], ['971', 0.15], ['972', 0.15], ['974', 0.15], ['976', 0.1]];
  let rows = [];
  for (const [d, share] of parts) rows.push(...db.all(`${base} AND dept=? ORDER BY CASE WHEN postal IN ('97320','97360','97300','97351','97310','97354') THEN 0 ELSE 1 END, potential DESC LIMIT ?`, d, Math.round(max * share)));
  rows.push(...db.all(`${base} AND dept NOT IN ('971','972','973','974','976') ORDER BY potential DESC LIMIT ?`, max - rows.length));
  // Mélange des territoires dans la file de travail : chacun avance en même temps
  const byDept = {}; for (const x of rows) (byDept[x.dept] ||= []).push(x);
  rows = []; for (let i = 0, more = true; more; i++) { more = false; for (const k of Object.keys(byDept)) if (byDept[k][i]) { rows.push(byDept[k][i]); more = true; } }
  // Plusieurs entreprises testées en parallèle (requêtes simples et gratuites ; 8 à la fois au plus)
  const queue = rows.slice(); const dom = (p) => ['971', '972', '973', '974', '976'].includes(p.dept);
  const worker = async () => { for (let p = queue.shift(); p; p = queue.shift()) await one(p); };
  const one = async (p) => {
    r.checked++; if (dom(p)) r.outremer++; db.run('INSERT OR IGNORE INTO meta(k,v) VALUES(?,?)', `guess_site_${p.id}`, String(now));
    for (const url of siteCandidates(p)) {
      const html = await fetchPage(url).catch(() => ''); if (!html) continue;
      if (siteMatches(html, p) && !isPlatform(url)) { db.run("UPDATE prospects SET website=?, contact_source=COALESCE(contact_source,'site_retrouve') WHERE id=? AND (website IS NULL OR website='')", url, p.id); if (dom(p)) r.trouvesOutremer++; r.found++; r.parTerritoire[p.dept] = (r.parTerritoire[p.dept] || 0) + 1; break; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, parallel) }, worker));
  return r;
}

/**
 * Analyse gratuite (lecture directe de la page d'accueil, sans service payant) du site des entreprises joignables par e-mail
 * dont le site n'a jamais été lu : site connu, ou adresse e-mail sur leur propre nom de domaine. Détecte la réservation en ligne
 * déjà proposée et l'âge du site, pour ne présenter que des entreprises réellement intéressées. Entreprises déjà placées dans
 * une campagne d'abord, puis l'Outre-mer. Site sans réponse après 3 essais : « injoignable » (écarté des campagnes).
 */
const FREE_DOMAINS = /^(gmail|googlemail|hotmail|outlook|live|yahoo|orange|wanadoo|free|sfr|neuf|laposte|icloud|me|aol|gmx|bbox|numericable|msn)\./i;
export async function siteAuditPass(db, { max = 80, now = Date.now(), fetchPage = fetchPublic, parallel = 6 } = {}) {
  const rows = db.all(`SELECT p.id, p.website, p.email FROM prospects p WHERE p.site_flags IS NULL AND p.email IS NOT NULL AND p.email!='' AND p.status NOT IN ('optout','converted','lost')
    ORDER BY EXISTS (SELECT 1 FROM campaign_items i JOIN campaigns c ON c.id=i.campaign_id WHERE i.prospect_id=p.id AND i.status='ready' AND c.status IN ('approved','draft')) DESC,
      CASE WHEN p.dept IN ('973','971','972','974','976') THEN 0 ELSE 1 END, p.potential DESC LIMIT 2000`);
  const todo = [];
  for (const p of rows) {
    if (todo.length >= max) break;
    let site = p.website && !isPlatform(/^https?:/i.test(p.website) ? p.website : `https://${p.website}`) ? (/^https?:/i.test(p.website) ? p.website : `https://${p.website}`) : null;
    const dom = String(p.email).split('@')[1] || '';
    if (!site && dom && !FREE_DOMAINS.test(dom)) site = `https://${dom}`;
    if (site) todo.push({ ...p, site });
  }
  const r = { lus: 0, reservation: 0, recents: 0, vieillissants: 0, injoignables: 0, sansReponse: 0 };
  const one = async (p) => {
    let html = ''; let answered = false;
    for (const u of [p.site, p.site.replace('://', '://www.')]) {
      html = await fetchPage(u).then((h) => { answered = true; return h; }).catch(() => '');
      if (html) break;
      if (p.site.includes('://www.')) break;
    }
    if (html) {
      const s = analyzeSite({ url: p.site, html });
      saveSite(db, p.id, s, now); if (!p.website) db.run("UPDATE prospects SET website=? WHERE id=? AND (website IS NULL OR website='')", p.site, p.id);
      // Adresse publiée aujourd'hui par l'entreprise sur son propre site : prioritaire sur une adresse recopiée d'un annuaire
      // (les 4 rebonds de novembre venaient d'adresses OpenStreetMap périmées, dont 2 alors que le site affichait une autre adresse)
      const siteDom = (() => { try { return new URL(p.site).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } })();
      const shown = [...new Set((html.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/g) || []).map((e) => e.toLowerCase()))].filter((e) => siteDom && e.endsWith('@' + siteDom) && !/\.(png|jpe?g|gif|webp|svg)$/.test(e) && !/^(noreply|no-reply|wordpress|example|exemple)@/.test(e));
      if (shown.length && !shown.includes(String(p.email).toLowerCase())) {
        db.run("UPDATE prospects SET email=?, email_ok=NULL, email_checked_at=NULL, contact_source=TRIM(COALESCE(contact_source,'') || ' ; adresse lue sur le site de l''entreprise') WHERE id=?", shown[0], p.id);
        r.adressesMisesAJour = (r.adressesMisesAJour || 0) + 1;
      }
      r.lus++; if (s.booking) r.reservation++; if (s.status === 'récent') r.recents++; else r.vieillissants++;
      return;
    }
    const k = `site_audit_try_${p.id}`; const tries = Number(db.one('SELECT v FROM meta WHERE k=?', k)?.v || 0) + 1;
    db.run('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(tries));
    if (tries >= 3 || answered) { db.run("UPDATE prospects SET site_status='injoignable', site_flags=?, site_checked_at=? WHERE id=?", JSON.stringify({ status: 'injoignable' }), now, p.id); r.injoignables++; } else r.sansReponse++;
  };
  for (let i = 0; i < todo.length; i += parallel) await Promise.all(todo.slice(i, i + parallel).map(one));
  return r;
}
