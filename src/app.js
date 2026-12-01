// Routeur HTTP de ClientDirect Pro. Aucune dépendance externe.
import { launchState } from './launch.js';
import { potentialOf } from './potential.js';
import { backupHealth } from './backup.js';
import { readiness } from './readiness.js';
import { applyOptout } from './suppression.js';
import { keepAwake } from './jobs.js';
import { logContact, salesData, OUTCOMES, CHANNELS as CONTACT_CHANNELS } from './sales.js';
import { config, PLANS, planHas } from './config.js';
import { parseCookies, cookie, readBody, parseForm, html, json, redirect, serveStatic, send } from './http.js';
import * as V from './views.js';
import { TEMPLATES } from './templates.js';
import { ACTIVITIES } from './activities.js';
import { TERRITOIRES } from './territoires.js';
import { GUIDES } from './guides.js';
import { indexNowKey } from './indexnow.js';
const BOOT_AT = Date.now();
const dirCheck = { at: 0 };
import { emailOk, randomId, safeEq, clampStr, nowIn, intlPhone, phoneOk, phoneFmt, sha256, csvCell } from './util.js';
import { isDial, toE164, domCountryOf, phoneValid } from './phone.js';
import { hashPassword, passwordProblem, createSession, readSession, destroySession, destroyUserSessions, csrfOk, issueToken, useToken, totpOk, rateLimit, login, audit } from './security.js';
import { createTenant, loadTenant, siteState, updateSettings, userTenants } from './tenants.js';
import { freeSlots, openDays, book, createQuote, setAppointmentStatus, cancelByCustomer } from './booking.js';
import { notifyAppointment, enqueue, emit, sampleEmails, renderEmail, esc, emailsSentToday } from './notify.js';
import { answer, aiAvailable, ruleAnswer, aiCostEur, aiSpentEur } from './ai.js';
import { billingConfigured, createCheckout, createPortal, requestCancellation, verifyStripeSignature, handleStripeEvent, useDb, isTestKey } from './billing.js';
import { safeSearch, importProspects, prepareDemo, outreachMessage, demoTenantByToken, recordDemoView, prospectStats, PIPELINE, runNationalCampaign, campaignStatus, demoTokenFor, displayName } from './prospect.js';
import { DEPARTEMENTS } from './france.js';
import { enrichBatch, enrichStatus } from './enrich.js';
import { heartbeat as jobsHeartbeat } from './jobs.js';
import { createCampaign, campaignDetail, approveCampaign, cancelCampaign } from './campaigns.js';
import { applyPartner, approvePartner, partnerByToken, partnerStats, referralStats, PROGRAM } from './rewards.js';
import { supportAnswer, openTicket, replyTicket } from './support.js';
import { recordIncident, openIncidents, resolveIncident } from './incidents.js';
import { t as tr, withLang, detectLang, regionFromAccept, LANGS, setLang, currentLang, setQuery } from './i18n.js';
import { COUNTRIES, country as countryOf, billingOpen, validTz, PRICES, countryByTz, countryFromDial } from './markets.js';
import { exampleTenant, exampleDashboardData, EXAMPLE_TPLS } from './examples.js';
import { siteHead, siteUrl, sitemap, robots, publicTenants } from './seo.js';
import { setDomain, tenantByDomain } from './domains.js';
import { track, isBot, last30, daily } from './stats.js';
import { tenantCosts } from './costs.js';
import { KIND_SQL, territoryStats, clientFilters, listClients, clientsCsv, clientDetail, clientAction } from './adminClients.js';
import { optoutLink, optout, exportTenant, deleteTenant, purgeTestTenant } from './privacy.js';
import { maintenanceOn, setMaintenance, MAINTENANCE_ALLOWED } from './maintenance.js';
import { diskUsage } from './disk.js';
import { extras as vitrineExtras, updateExtras, mediaOf, addMedia, deleteMedia, getMedia, submitReview, apptForReview, listReviews, reviewStats, setReviewStatus, reviewToken, onboarding } from './vitrine.js';
import { qrSvg } from './qr.js';
import { verifyPassword } from './security.js';

const SESSION = 'cdp_s', PRE = 'cdp_pre';
const month = () => new Date().toISOString().slice(0, 7);
const HttpError = (status, msg) => Object.assign(new Error(msg), { status });

// Adresses de Cloudflare (https://www.cloudflare.com/ips/) : seul Cloudflare peut fournir l'adresse réelle du visiteur.
const CF_V4 = ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'];
const CF_V6 = ['2400:cb00:', '2606:4700:', '2803:f800:', '2405:b500:', '2405:8100:', '2a06:98c', '2c0f:f248:'];
const v4n = (ip) => ip.split('.').reduce((a, x) => a * 256 + Number(x), 0);
export const isCloudflare = (ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? CF_V4.some((r) => { const [b, m] = r.split('/'); const sz = 2 ** (32 - Number(m)); return Math.floor(v4n(ip) / sz) === Math.floor(v4n(b) / sz); }) : CF_V6.some((p) => ip.toLowerCase().startsWith(p));
const privateIp = (ip) => /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd]|fe80)/i.test(ip);
/**
 * Adresse du visiteur. La valeur la plus à gauche de X-Forwarded-For est choisie par le client et donc falsifiable :
 * on part de la droite (ajoutée par l'hébergeur), en sautant les relais internes, et on ne croit CF-Connecting-IP
 * que si la connexion vient réellement de Cloudflare.
 */
export function clientIp(req, prod = config.env === 'production') {
  const sock = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (!prod) return sock;
  const chain = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim().replace(/^::ffff:/, '')).filter(Boolean);
  let i = chain.length - 1; while (i > 0 && privateIp(chain[i])) i--;
  const hop = chain[i] || sock;
  if (isCloudflare(hop)) { const cf = String(req.headers['cf-connecting-ip'] || '').trim(); return cf || chain[i - 1] || hop; }
  return hop;
}
/** Les appels JSON publics doivent venir du site lui-même (protection contre les formulaires d'autres sites). */
function sameOrigin(req) {
  const o = req.headers.origin; if (!o) return true;
  try { const u = new URL(o); return u.host === req.headers.host || o === new URL(config.baseUrl).origin; } catch { return false; }
}

const method0 = (req) => (req.method === 'HEAD' ? 'GET' : req.method);
/** Canal d'acquisition d'une visite : lien de recommandation, campagne, page métier, sinon rien. */
import * as F from './funnel.js';
export function sourceFrom(url, path) {
  const clean = (v) => String(v || '').toLowerCase().replace(/[^\w.-]/g, '').slice(0, 40);
  const ref = clean(url.searchParams.get('ref')); if (ref) return ref.startsWith('p-') ? `partner:${ref.slice(2)}` : `site:${ref}`;
  const utm = clean(url.searchParams.get('utm_source')); if (utm) return `utm:${utm}`;
  if (path.startsWith('/metiers/')) return `metier:${clean(path.split('/')[2])}`;
  if (path === '/' || path === '/exemples' || path.startsWith('/exemple/')) return 'direct';
  return '';
}
function countVisit(db, source) {
  const day = new Date().toISOString().slice(0, 10);
  try { db.run('INSERT INTO visits_source(day,source,n) VALUES(?,?,1) ON CONFLICT(day,source) DO UPDATE SET n=n+1', day, source.startsWith('site:') ? 'site' : source); } catch { /* jamais bloquant */ }
}

export function createApp(db) {
  useDb(db);
  const routes = [];
  const on = (method, pattern, handler) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '/?$'), handler });

  // ---------- contexte et garde-fous ----------
  function csrfToken(c) { return c.session ? c.session.csrf : c.pre; }
  function checkCsrf(c) {
    const sent = c.form.csrf;
    const ok = c.session ? csrfOk(c.session, sent) : !!sent && !!c.cookies[PRE] && safeEq(c.cookies[PRE], sent);
    if (!ok) throw HttpError(403, 'Formulaire expiré. Rechargez la page et recommencez.');
  }
  function limit(c, key, max, windowMs) { if (!rateLimit(`${key}:${c.ip}`, max, windowMs)) throw HttpError(429, 'Trop de tentatives. Patientez quelques minutes.'); }
  function requirePro(c) {
    if (!c.session) throw Object.assign(new Error('auth'), { redirect: '/connexion' });
    if (c.session.role === 'superadmin') throw Object.assign(new Error('admin'), { redirect: '/admin' });
    const list = userTenants(db, c.session.user_id); if (!list.length) throw HttpError(403, 'Aucune entreprise associée à ce compte.');
    c.tenant = loadTenant(db, 'id', list[0].id);
    c.user = { id: c.session.user_id, email: c.session.email, name: c.session.name, email_verified: c.session.email_verified, lang: c.session.lang };
    if (!c.url.searchParams.get('lang')) c.setLang(c.session.lang || c.tenant.lang || 'fr');
    else if (LANGS[c.url.searchParams.get('lang')]) db.run('UPDATE users SET lang=? WHERE id=?', c.url.searchParams.get('lang'), c.session.user_id);
  }
  function requireAdmin(c) {
    if (!c.session || c.session.role !== 'superadmin') throw Object.assign(new Error('auth'), { redirect: '/connexion' });
    if (!c.session.totp_ok) throw Object.assign(new Error('2fa'), { redirect: '/connexion/2fa' });
    V.setAdminContext({ name: db.one('SELECT name FROM users WHERE id=?', c.session.user_id)?.name, alerts: db.one('SELECT COUNT(*) n FROM incidents WHERE resolved_at IS NULL').n + db.one("SELECT COUNT(*) n FROM tickets WHERE status='open'").n });
  }
  const proEmail = (t) => db.one('SELECT email FROM users WHERE id=?', t.owner_user_id)?.email || t.email;
  const notifyPro = (t, kind, summary) => enqueue(db, { tenantId: t.id, channel: 'email', to: proEmail(t), template: 'pro_new_request', payload: { lang: t.lang, kind, tenant: t.name, summary, dashUrl: `${config.baseUrl}/pro` } });

  // ---------- site public ClientDirect Pro ----------
  /** Pays probable du visiteur : choix explicite, région du navigateur, sinon France. */
  const guessCountry = (c) => { const q = c.url.searchParams.get('pays'); if (COUNTRIES[q]) return q; if (COUNTRIES[c.cookies.pays]) return c.cookies.pays; const r = regionFromAccept(c.req.headers['accept-language']); return COUNTRIES[r] ? r : (c.lang === 'en' ? 'US' : 'FR'); };
  /**
   * Pays et indicatif à l'inscription. Un choix explicite (différent de la proposition affichée) est toujours respecté.
   * Sinon : territoire d'Outre-mer du numéro WhatsApp, puis fuseau horaire de l'appareil, puis langue du navigateur.
   * La proposition faite par le serveur (country_guess) n'est jamais prise pour un choix de l'utilisateur.
   */
  const signupCountry = (f, fallback) => {
    const proposed = COUNTRIES[f.country_guess] ? f.country_guess : null;
    const explicit = COUNTRIES[f.country] && (f.country !== proposed || f.country_set === '1') ? f.country : null;
    const ccChosen = isDial(f.phone_cc) && f.phone_cc !== (COUNTRIES[proposed]?.dial ?? null) ? String(f.phone_cc) : null;
    if (explicit) return { country: explicit, phoneCc: ccChosen || COUNTRIES[explicit].dial || (isDial(f.phone_cc) ? String(f.phone_cc) : '') };
    const tzC = countryByTz(f.tz); const base = COUNTRIES[f.country] ? f.country : fallback;
    // Indicatif sous lequel le numéro est valide : celui choisi, sinon celui du fuseau, de la proposition, puis le plan français
    const tries = ccChosen ? [ccChosen] : [...new Set([COUNTRIES[tzC]?.dial, COUNTRIES[base]?.dial, '33'].filter(Boolean))];
    const ccOk = f.phone ? tries.find((x) => phoneValid(f.phone, x)) : null;
    const dom = ccOk ? domCountryOf(toE164(f.phone, ccOk)) : null;
    const viaPhone = ccOk && !ccChosen && ccOk !== COUNTRIES[base]?.dial ? countryFromDial(ccOk) : null;
    const country = dom || tzC || (viaPhone && viaPhone !== 'OTHER' ? viaPhone : null) || base;
    return { country, phoneCc: ccChosen || ccOk || COUNTRIES[country].dial || (isDial(f.phone_cc) ? String(f.phone_cc) : '') };
  };
  on('GET', '/', (c) => { const ctry = guessCountry(c); const cur = PRICES[c.url.searchParams.get('devise')] ? c.url.searchParams.get('devise') : countryOf(ctry).cur; html(c.res, V.marketing({ csrf: csrfToken(c), cur: PRICES[cur] ? cur : 'EUR', country: ctry })); });
  // ---------- programme partenaires ----------
  on('GET', '/partenaires', (c) => html(c.res, V.partnersPage({ csrf: csrfToken(c) })));
  on('POST', '/partenaires', (c) => {
    checkCsrf(c); limit(c, 'partner', 5, 3600e3);
    const f = { name: clampStr(c.form.name, 80), company: clampStr(c.form.company, 120), email: clampStr(c.form.email, 190).toLowerCase(), phone: clampStr(c.form.phone, 30), siret: String(c.form.siret || '').replace(/\D/g, '').slice(0, 14), activity: clampStr(c.form.activity, 80), certify: c.form.certify };
    const errors = [];
    if (!f.name) errors.push(tr('Indiquez votre nom.')); if (!f.company) errors.push(tr('Indiquez le nom de l’entreprise.')); if (!emailOk(f.email)) errors.push(tr('Adresse e-mail invalide.')); if (c.form.cgu !== 'on') errors.push(tr('Vous devez accepter les conditions du programme.'));
    if (errors.length) return html(c.res, V.partnersPage({ csrf: csrfToken(c), errors, f }), 400);
    const id = applyPartner(db, f);
    if (config.adminEmail) enqueue(db, { channel: 'email', to: config.adminEmail, template: 'pro_new_request', payload: { kind: 'candidature partenaire', tenant: f.company, summary: `${f.name} · ${f.activity} · ${f.email} ${f.phone}`, dashUrl: `${config.baseUrl}/admin/partenaires` } });
    emit(db, 'partenaire', { entreprise: f.company, nom: f.name, activite: f.activity, id });
    html(c.res, V.partnersPage({ csrf: csrfToken(c), sent: true }));
  });
  on('GET', '/partenaires/conditions', (c) => html(c.res, V.partnerTerms()));
  on('GET', '/partenaire/:token', (c) => {
    const p = partnerByToken(db, c.params.token); if (!p) throw HttpError(404, 'Page introuvable');
    html(c.res, V.partnerDashboard(p, partnerStats(db, p), `${config.baseUrl}/?ref=p-${p.code}`));
  });
  // ---------- pages par métier (référencement naturel) ----------
  on('GET', '/metiers', (c) => html(c.res, V.metiersIndex()));
  on('GET', '/metiers/:tpl', (c) => {
    if (!TEMPLATES[c.params.tpl] && !ACTIVITIES[c.params.tpl]) throw HttpError(404, 'Page introuvable');
    const ctry = guessCountry(c); const cur = countryOf(ctry).cur; html(c.res, V.metierPage(c.params.tpl, { cur: PRICES[cur] ? cur : 'EUR', country: ctry }));
  });
  // ---------- exemples à tester sans inscription ----------
  on('GET', '/exemples', (c) => html(c.res, V.examplesPage()));
  on('GET', '/exemple/espace-pro', (c) => { const d = exampleDashboardData(db, c.lang); html(c.res, V.proDashboard(d.tenant, d.user, '', { ...d, example: true })); });
  on('GET', '/exemple/:tpl', (c) => {
    if (!EXAMPLE_TPLS.includes(c.params.tpl)) throw HttpError(404, 'Page introuvable');
    const tn = exampleTenant(db, c.params.tpl, c.lang);
    { const cur = countryOf(guessCountry(c)).cur; if (PRICES[cur]) tn.currency = cur; } // devise du pays du visiteur (affichage seulement)
    renderSite(c, tn, `/exemple/${c.params.tpl}`, 'example');
  });
  on('GET', '/guides', (c) => { setLang('fr'); c.lang = 'fr'; html(c.res, V.guidesIndex(GUIDES)); });
  on('GET', '/guides/:g', (c) => { const G = GUIDES[c.params.g]; if (!G) throw HttpError(404, 'Page introuvable'); setLang('fr'); c.lang = 'fr'; html(c.res, V.guidePage(c.params.g, G, GUIDES)); });
  on('GET', '/tarifs', (c) => send(c.res, 301, '', { Location: '/#formules' }));
  on('GET', '/territoires/:t/:v', (c) => { const T = TERRITOIRES[c.params.t]; const v = T && T.code !== 'FR' && T.villes.find((x) => V.villeSlug(x) === c.params.v); if (!v) throw HttpError(404, 'Page introuvable'); setLang('fr'); c.lang = 'fr'; html(c.res, V.villePage(c.params.t, T, v, { cur: 'EUR' })); });
  on('GET', '/territoires/:t', (c) => { const T = TERRITOIRES[c.params.t]; if (!T) throw HttpError(404, 'Page introuvable'); setLang('fr'); c.lang = 'fr'; html(c.res, V.territoirePage(c.params.t, T, { cur: 'EUR' })); });
  on('GET', '/indexnow-:k', (c) => { const k = indexNowKey(db); if (c.params.k !== `${k}.txt`) throw HttpError(404, 'Page introuvable'); send(c.res, 200, k, { 'Content-Type': 'text/plain; charset=utf-8' }); });
  on('GET', '/favicon.svg', (c) => { if (!serveStatic(c.res, 'favicon.svg', c.req)) throw HttpError(404, 'Page introuvable'); });
  on('GET', '/favicon.ico', (c) => send(c.res, 301, '', { Location: '/favicon.svg', 'Cache-Control': 'public, max-age=86400' }));
  // Présentation pour les assistants IA (ChatGPT, Claude, Perplexity…) : principale source de visiteurs extérieurs au 30/11/2026
  on('GET', '/llms.txt', (c) => { const b = config.baseUrl; send(c.res, 200, `# ClientDirect Pro

> Création de sites internet pour artisans, commerçants et indépendants de France métropolitaine et d'Outre-mer (Guyane, Guadeloupe, Martinique, La Réunion, Mayotte). Le site est créé en quelques minutes avec prise de rendez-vous en ligne, demandes de devis, bouton WhatsApp et rappels automatiques ; chaque demande arrive sur le téléphone du professionnel. Essai gratuit de 14 jours, sans carte bancaire.

Entreprise guyanaise (Pop Chity High-Tech, entreprise individuelle, SIRET 944 602 226 00010). Contact : contact@clientdirectpro.fr, +594 694 09 91 68.

## Formules (prix HT, sans engagement, résiliables à tout moment ; frais de mise en service affichés avant tout paiement)
- Essentiel : 79 € par mois, mise en service 199 € : site, demandes de devis, WhatsApp.
- Pro : 149 € par mois, mise en service 399 € : en plus, prise de rendez-vous en ligne, rappels automatiques, tableau de bord, nom de domaine.
- Premium : 249 € par mois, mise en service 599 € : en plus, assistant intelligent (bientôt disponible).
${launchState().active ? `- Offre de lancement : mise en service offerte aux 10 premiers clients abonnés (encore ${launchState().places} place(s)).\n` : ''}
## Pages utiles
- [Accueil et formules](${b}/): présentation, fonctionnement, tarifs
- [Exemples à tester](${b}/exemples): sites d'exemple (garage, coiffeur, restaurant, institut de beauté, location, artisan, sécurité)
- [Créer mon site](${b}/inscription): inscription à l'essai gratuit de 14 jours
- [Métiers](${b}/metiers/garage): pages par métier
- [Guyane](${b}/territoires/guyane): offre adaptée à la Guyane (indicatif +594, heure de Cayenne)
- [Guides](${b}/guides/prix-site-internet-artisan-commercant): prix d'un site pour artisan ou commerçant
- [Partenaires](${b}/partenaires): programme de recommandation (20 % pendant 12 mois)
`, { 'Content-Type': 'text/plain; charset=utf-8' }); });
  on('GET', '/robots.txt', (c) => send(c.res, 200, robots(`${config.baseUrl}/sitemap.xml`, { allow: config.isProd }), { 'Content-Type': 'text/plain; charset=utf-8' }));
  on('GET', '/sitemap.xml', (c) => {
    // Seules les adresses du même domaine sont acceptées par Google dans un sitemap ; les domaines propres ont le leur.
    const own = publicTenants(db).filter((t) => !(t.custom_domain && t.domain_status === 'verified'));
    // lastmod = date de dernière mise en production (pas « aujourd'hui » à chaque passage du robot). Annuaire seulement s'il contient des sites.
    const B = config.baseUrl, R = BOOT_AT;
    const entries = [{ loc: `${B}/`, lastmod: R }, { loc: `${B}/metiers`, lastmod: R }, { loc: `${B}/partenaires`, lastmod: R }, ...Object.keys(TERRITOIRES).map((k) => ({ loc: `${B}/territoires/${k}`, lastmod: R })), ...Object.entries(TERRITOIRES).filter(([, T]) => T.code !== 'FR').flatMap(([k, T]) => T.villes.map((v) => ({ loc: `${B}/territoires/${k}/${V.villeSlug(v)}`, lastmod: R }))), { loc: `${B}/guides`, lastmod: R }, ...Object.keys(GUIDES).map((k) => ({ loc: `${B}/guides/${k}`, lastmod: R })), ...[...new Set([...Object.keys(TEMPLATES), ...Object.keys(ACTIVITIES)])].map((k) => ({ loc: `${B}/metiers/${k}`, lastmod: R }))];
    if (own.length) entries.push({ loc: `${B}/annuaire`, lastmod: Math.max(...own.map((t) => t.updated_at || t.created_at || 0)) || R });
    if (!config.rootDomain) for (const t of own) entries.push({ loc: `${config.baseUrl}/s/${t.slug}`, lastmod: t.updated_at || t.created_at });
    send(c.res, 200, sitemap(entries), { 'Content-Type': 'application/xml; charset=utf-8' });
  });
  on('GET', '/annuaire', (c) => html(c.res, V.directoryPage(publicTenants(db), (t) => siteUrl({ ...t, services: [] }))));
  for (const k of ['cgu', 'cgv', 'confidentialite', 'mentions-legales']) on('GET', `/${k}`, (c) => html(c.res, V.legalPage(k)));
  on('GET', '/stop/:token', (c) => html(c.res, V.confirmPage('Ne plus être contacté', 'Confirmez-vous ne plus vouloir recevoir de message de ClientDirect Pro ? La démonstration préparée pour votre entreprise sera supprimée.', 'Oui, ne plus me contacter', csrfToken(c))));
  on('POST', '/stop/:token', (c) => {
    // Désinscription « en un clic » depuis la messagerie (RFC 8058) : pas de jeton de formulaire possible
    if (!/List-Unsubscribe=One-Click/.test(c.raw)) checkCsrf(c);
    limit(c, 'stop', 20, 3600e3);
    const p = optout(db, c.params.token);
    if (p) audit(db, { action: 'prospect.opposition', detail: String(p.id), ip: c.ip });
    html(c.res, V.messagePage('C’est noté', 'Vous ne serez plus contacté par ClientDirect Pro et la démonstration a été supprimée. Merci et bonne continuation.'));
  });
  // Santé : utilisé par Render et par un service de surveillance externe (UptimeRobot, gratuit). 503 si les tâches automatiques sont bloquées.
  on('GET', '/health', (c) => {
    db.one('SELECT 1 x');
    const hb = jobsHeartbeat.at;
    const jobsOk = config.disableJobs || !hb || Date.now() - hb < 15 * 60e3;
    // En production, le détail interne n'est montré qu'à l'administrateur connecté (double authentification) ; la surveillance externe n'a besoin que du code 200/503
    const local = !c.req.headers['x-forwarded-for'] && /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(c.req.socket.remoteAddress || '');
    if (config.isProd && !local && !(c.session?.role === 'superadmin' && c.session.totp_ok)) return json(c.res, { ok: jobsOk, time: new Date().toISOString() }, jobsOk ? 200 : 503);
    // État de la configuration (sans aucun secret) : permet de vérifier la mise en production
    const lastBackup = db.one("SELECT created_at FROM backups WHERE status='ok' ORDER BY id DESC LIMIT 1")?.created_at || null;
    const ready = { backups: !!(config.supabaseUrl && config.supabaseServiceKey), lastBackup: lastBackup ? new Date(lastBackup).toISOString() : null, restoredFrom: db.one("SELECT v FROM meta WHERE k='restored_from'")?.v || null, stripe: !!config.stripeKey, stripeWebhook: !!(config.stripeWebhookSecret || db.one("SELECT 1 FROM meta WHERE k='stripe_webhook_secret'")), firecrawl: !!config.firecrawlKey, emailSending: !!(config.campaignSending && config.smtp.host) };
    // Compteurs anonymes pour vérifier les tests d'inscription et de paiement (aucune donnée personnelle)
    ready.comptes = Object.fromEntries(db.all("SELECT status, COUNT(*) n FROM tenants WHERE example=0 AND status!='demo' AND COALESCE(source,'')!='autotest' AND COALESCE(source,'') NOT LIKE 'utm:controle%' GROUP BY status").map((r) => [r.status, r.n]));
    { const w = db.one('SELECT type, received_at FROM webhook_events ORDER BY received_at DESC LIMIT 1'); ready.dernierEvenementStripe = w ? { type: w.type, at: new Date(w.received_at).toISOString() } : null; }
    ready.facturesPayees = db.one("SELECT COUNT(*) n FROM invoices WHERE status='paid'").n;
    ready.disque = diskUsage();
    ready.emails = { cleBrevo: !!config.brevoKey, expediteur: config.mailFrom.replace(/^.*<|>$/g, ''), envoyesAujourdhui: emailsSentToday(db), plafondJour: config.emailDailyMax,
      enAttente: db.one("SELECT COUNT(*) n FROM outbox WHERE channel='email' AND status='pending'").n, echecs24h: db.one("SELECT COUNT(*) n FROM outbox WHERE channel='email' AND status='failed' AND created_at>?", Date.now() - 864e5).n, listeBlanche: config.emailAllowlist.length > 0 };
    if (!config.isProd) { let a = null; try { a = JSON.parse(db.one("SELECT v FROM meta WHERE k='autotest_last'")?.v || 'null'); } catch { a = null; } ready.autotest = a ? { at: a.at, ok: a.ok, formules: a.formules.map((f) => `${f.formule} : ${f.ok ? 'réussi' : 'échec'}`) } : null; }
    { const b = backupHealth(db); ready.sauvegardes = { ok: b.ok, problemes: b.problems, echecsDepuisDerniereReussite: b.failedSince, testRestauration: b.verified ? { ok: b.verified.ok, at: b.verified.at, fichier: b.verified.name, erreur: b.verified.error || null, contenu: b.verified.backup || null } : null }; }
    { const pot = db.all("SELECT CASE WHEN potential>=75 THEN 'A' WHEN potential>=50 THEN 'B' ELSE 'C' END cl, COUNT(*) n FROM prospects WHERE status='new' AND (phone IS NOT NULL OR email IS NOT NULL) GROUP BY cl"); ready.potentielJoignables = Object.fromEntries(pot.map((r) => [r.cl, r.n])); }
    ready.maintenance = maintenanceOn(db);
    ready.alertesEmail = !!(config.adminEmail && (config.brevoKey || config.smtp.host));
    ready.incidentsOuverts = db.one('SELECT COUNT(*) n FROM incidents WHERE resolved_at IS NULL').n;
    ready.veille = { maintienEveil: config.keepAwake, dernierAppel: keepAwake.last ? { at: new Date(keepAwake.last.at).toISOString(), statut: keepAwake.last.status || keepAwake.last.error } : null };
    { const rd = readiness(db); ready.lancement = { faits: rd.done, total: rd.total, restants: rd.items.filter((i) => !i.ok).map((i) => i.key) }; }
    { const e = enrichStatus(db); ready.prospection = { prospects: db.one("SELECT COUNT(*) n FROM prospects WHERE status!='optout'").n, departements: db.one("SELECT COUNT(DISTINCT dept) n FROM prospects WHERE dept!=''").n, coordonnees: { actif: e.enabled, plafond: e.cap, creditsMois: e.used, joignablesMois: e.reachableMonth, creditsParJoignable: e.creditsPerReachable != null ? Math.round(e.creditsPerReachable * 100) / 100 : null, telephones: e.phones || 0, emails: e.emails || 0 } }; }
    json(c.res, { ok: jobsOk, env: config.appEnv, jobs: hb ? new Date(hb).toISOString() : null, time: new Date().toISOString(), ready }, jobsOk ? 200 : 503);
  });

  // Surveillance externe des sauvegardes (UptimeRobot gratuit) : 503 dès qu'un problème est détecté
  on('GET', '/health/sauvegardes', (c) => { const b = backupHealth(db); json(c.res, { ok: b.ok, problemes: b.problems, derniere: b.lastOk, test: b.verified ? { ok: b.verified.ok, at: b.verified.at } : null }, b.ok ? 200 : 503); });

  // ---------- inscription ----------
  // Balise discrète envoyée au premier champ rempli (aucune donnée saisie n'est transmise)
  on('POST', '/f/vu', (c) => { if (sameOrigin(c.req) && c.vu) c.vu(); send(c.res, 204, ''); });
  on('POST', '/f/commence', (c) => { if (sameOrigin(c.req) && c.funnel) F.count(db, 'formulaire_commence'); send(c.res, 204, ''); });
  on('GET', '/inscription', (c) => {
    const claim = c.url.searchParams.get('claim'); const demo = claim ? demoTenantByToken(db, claim) : null;
    if (claim && !demo) return html(c.res, V.messagePage('Lien expiré', 'Cette démonstration a déjà été activée ou n’existe plus.', ['Créer un site', '/inscription']), 404);
    const plan = c.url.searchParams.get('formule'); const tpl = c.url.searchParams.get('tpl');
    const act = c.url.searchParams.get('activite');
    html(c.res, V.signupPage({ csrf: csrfToken(c), f: { plan: PLANS[plan] ? plan : 'pro', activity: ACTIVITIES[act] ? act : (ACTIVITIES[tpl] ? tpl : undefined), tpl: demo?.tpl || (TEMPLATES[tpl] ? tpl : undefined), country: demo?.country || guessCountry(c), lang: c.lang }, claim: demo ? claim : null, demo }));
  });
  on('POST', '/inscription', (c) => {
    checkCsrf(c); limit(c, 'signup', 10, 3600e3);
    const f = c.form; const errors = [];
    const demo = f.claim ? demoTenantByToken(db, f.claim) : null;
    if (f.claim && !demo) errors.push(tr('Cette démonstration a déjà été activée.'));
    const email = clampStr(f.email, 190).toLowerCase(); const name = clampStr(f.name, 80);
    if (!demo && !f.activity && ACTIVITIES[f.tpl]) f.activity = f.tpl; // compatibilité : anciens formulaires (champ « tpl »)
    if (!demo) { if (!clampStr(f.business, 80)) errors.push(tr("Indiquez le nom de l'entreprise.")); if (!ACTIVITIES[f.activity] && f.activity !== 'autre') errors.push(tr('Choisissez votre activité.')); if (f.activity === 'autre' && clampStr(f.activity_other, 60).length < 2) errors.push(tr('Précisez votre activité.')); if (f.country && !COUNTRIES[f.country]) errors.push(tr('Pays inconnu.')); }
    if (!demo && f.phone) { const { phoneCc } = signupCountry(f, guessCountry(c)); if (!phoneOk(f.phone, phoneCc)) errors.push(tr('Numéro WhatsApp invalide.')); }
    if (!name) errors.push(tr('Indiquez votre nom.'));
    if (!emailOk(email)) errors.push(tr('Adresse e-mail invalide.'));
    const pw = passwordProblem(f.password); if (pw) errors.push(tr(pw));
    if (f.cgu !== 'on') errors.push(tr("Vous devez accepter les conditions d'utilisation."));
    if (!PLANS[f.plan]) errors.push(tr('Formule inconnue.'));
    if (emailOk(email) && db.one('SELECT 1 FROM users WHERE email=?', email)) errors.push(tr('Un compte existe déjà avec cette adresse. Connectez-vous.'));
    if (c.funnel) { F.count(db, 'envoi'); for (const e of errors) F.count(db, 'erreur:' + F.errorField(e)); }
    if (errors.length) return html(c.res, V.signupPage({ csrf: csrfToken(c), f, errors, claim: demo ? f.claim : null, demo }), 400);
    const now = Date.now();
    const ulang = LANGS[f.lang] ? f.lang : c.lang;
    const userId = Number(db.run('INSERT INTO users(email,pass_hash,name,role,created_at,lang) VALUES(?,?,?,?,?,?)', email, hashPassword(f.password), name, 'pro', now, ulang).lastInsertRowid);
    let tenantId;
    if (demo) {
      db.tx(() => {
        db.run("UPDATE tenants SET status='trial', trial_ends_at=?, owner_user_id=?, email=?, plan=?, demo_token_hash=NULL, source=? WHERE id=? AND status='demo'", now + config.trialDays * 864e5, userId, email, f.plan, demo.prospect_id ? 'prospection' : (c.source || 'direct'), demo.id);
        db.run('INSERT INTO memberships(user_id,tenant_id,role) VALUES(?,?,?)', userId, demo.id, 'owner');
        if (demo.prospect_id) db.run("UPDATE prospects SET status='converted' WHERE id=?", demo.prospect_id);
      });
      tenantId = demo.id;
    } else {
      const { country: ctry, phoneCc } = signupCountry(f, guessCountry(c));
      tenantId = createTenant(db, { name: f.business, tpl: ACTIVITIES[f.activity]?.base || 'artisan', activity: f.activity, activityOther: clampStr(f.activity_other, 60), city: f.city, phone: f.phone, phoneCc, email, country: ctry, tz: validTz(f.tz) ? f.tz : null, lang: ulang, plan: f.plan, status: 'trial', ownerId: userId }).id;
      db.run('UPDATE tenants SET source=? WHERE id=?', c.source || 'direct', tenantId);
      // Inscription directe d'une entreprise prospectée (même adresse e-mail) : comptée comme conversion de la campagne
      { const pr = db.one("SELECT id FROM prospects WHERE email=? AND status NOT IN ('optout','converted')", email); if (pr) { db.run("UPDATE tenants SET prospect_id=?, source=CASE WHEN source IN ('','direct') THEN 'prospection' ELSE source END WHERE id=?", pr.id, tenantId); db.run("UPDATE prospects SET status='converted' WHERE id=?", pr.id); } }
      // Parrainage et partenariat : rattachement à l'inscription, récompense seulement après paiement
      if (c.source.startsWith('site:')) { const r = db.one("SELECT t.id, u.email FROM tenants t JOIN users u ON u.id=t.owner_user_id WHERE t.slug=? AND t.status IN ('trial','active','past_due')", c.source.slice(5)); if (r && r.email !== email) db.run('UPDATE tenants SET referred_by_tenant_id=? WHERE id=?', r.id, tenantId); }
      if (c.source.startsWith('partner:')) { const pa = db.one("SELECT id, email FROM partners WHERE code=? AND status='active'", c.source.slice(8)); if (pa && pa.email !== email) db.run('UPDATE tenants SET partner_id=? WHERE id=?', pa.id, tenantId); }
    }
    // Compte créé avec l'adresse du propriétaire (ou une variante « +… ») : test interne, jamais compté comme inscription réelle
    const ownerAddr = (x) => String(x || '').toLowerCase().replace(/\+[^@]*@/, '@').replace(/^([^@]+)@gmail\.com$/, (m, u) => `${u.replace(/\./g, '')}@gmail.com`);
    if (config.adminEmail && ownerAddr(email) === ownerAddr(config.adminEmail)) db.run('UPDATE tenants SET internal=1 WHERE id=?', tenantId);
    const t = loadTenant(db, 'id', tenantId);
    const vt = issueToken(db, 'verify', { userId, hours: 48 });
    enqueue(db, { tenantId, channel: 'email', to: email, template: 'verify_email', payload: { lang: ulang, url: `${config.baseUrl}/verifier/${vt}` } });
    enqueue(db, { tenantId, channel: 'email', to: email, template: 'welcome', payload: { lang: ulang, tenant: t.name, siteUrl: `${config.baseUrl}/s/${t.slug}`, dashUrl: `${config.baseUrl}/pro`, trialEnd: new Date(t.trial_ends_at).toLocaleDateString(ulang === 'fr' ? 'fr-FR' : 'en-US') } });
    audit(db, { userId, tenantId, action: demo ? 'inscription.demo' : 'inscription', ip: c.ip });
    if (config.adminEmail && !/^(autotest|utm:controle)/.test(c.source || '')) enqueue(db, { channel: 'email', to: config.adminEmail, template: 'admin_new_signup', key: `inscription:${tenantId}`, payload: { lang: 'fr', tenant: t.name, metier: t.metier, city: t.city, plan: t.plan, source: c.source, at: new Date().toLocaleString('fr-FR', { timeZone: 'America/Cayenne' }) + ' (Guyane)', siteUrl: `${config.baseUrl}/s/${t.slug}`, adminUrl: `${config.baseUrl}/admin` } });
    emit(db, 'inscription', { entreprise: t.name, metier: t.metier, ville: t.city, formule: t.plan, email, nom: name, depuis_demo: !!demo, site: `${config.baseUrl}/s/${t.slug}` }, tenantId);
    const s = createSession(db, userId);
    if (c.funnel) F.count(db, 'inscrit');
    redirect(c.res, '/pro?bienvenue=1', { 'Set-Cookie': cookie(SESSION, s.token, { maxAge: 30 * 86400 }) });
  });

  // ---------- connexion ----------
  on('GET', '/connexion', (c) => html(c.res, V.loginPage({ csrf: csrfToken(c), info: c.url.searchParams.get('ok') === 'mdp' ? tr('Mot de passe modifié. Connectez-vous.') : '' })));
  on('POST', '/connexion', (c) => {
    checkCsrf(c); limit(c, 'login', 20, 15 * 60e3);
    const email = clampStr(c.form.email, 190).toLowerCase();
    // Par compte ET par adresse : un tiers ne peut pas bloquer la connexion d'un client en se trompant exprès
    if (!rateLimit(`login-mail:${email}:${c.ip}`, 8, 15 * 60e3) || !rateLimit(`login-mail:${email}`, 100, 15 * 60e3)) throw HttpError(429, 'Trop de tentatives pour ce compte. Patientez 15 minutes.');
    const r = login(db, email, c.form.password);
    if (!r.ok) { audit(db, { action: 'connexion.echec', detail: email, ip: c.ip }); return html(c.res, V.loginPage({ csrf: csrfToken(c), email, error: tr(r.locked ? 'Compte verrouillé 15 minutes après plusieurs échecs.' : 'E-mail ou mot de passe incorrect.') }), 401); }
    if (c.session) destroySession(db, c.cookies[SESSION]);
    const s = createSession(db, r.user.id);
    audit(db, { userId: r.user.id, action: 'connexion', ip: c.ip });
    redirect(c.res, r.user.role === 'superadmin' ? '/connexion/2fa' : '/pro', { 'Set-Cookie': cookie(SESSION, s.token, { maxAge: 30 * 86400 }) });
  });
  on('GET', '/connexion/2fa', (c) => {
    if (!c.session || c.session.role !== 'superadmin') return redirect(c.res, '/connexion');
    if (!c.session.totp_secret) return html(c.res, V.messagePage('Double authentification non configurée', 'Lancez « npm run create-admin » sur le serveur pour générer la clé.'), 403);
    html(c.res, V.totpPage({ csrf: csrfToken(c) }));
  });
  on('POST', '/connexion/2fa', (c) => {
    if (!c.session || c.session.role !== 'superadmin') return redirect(c.res, '/connexion');
    checkCsrf(c); limit(c, 'totp', 10, 15 * 60e3);
    if (!rateLimit(`totp-user:${c.session.user_id}`, 10, 15 * 60e3)) throw HttpError(429, 'Trop de tentatives. Patientez 15 minutes.');
    if (!totpOk(c.session.totp_secret, c.form.code, Date.now(), c.session.user_id)) { audit(db, { userId: c.session.user_id, action: '2fa.echec', ip: c.ip }); return html(c.res, V.totpPage({ csrf: csrfToken(c), error: tr('Code incorrect.') }), 401); }
    // Nouvelle session après la double authentification (l'identifiant d'avant n'est plus valable), durée limitée à 7 jours
    destroySession(db, c.cookies[SESSION]);
    const s = createSession(db, c.session.user_id, { days: 7 });
    db.run('UPDATE sessions SET totp_ok=1 WHERE id_hash=?', sha256(s.token));
    audit(db, { userId: c.session.user_id, action: '2fa.ok', ip: c.ip });
    redirect(c.res, '/admin', { 'Set-Cookie': cookie(SESSION, s.token, { maxAge: 7 * 86400 }) });
  });
  on('POST', '/deconnexion', (c) => { if (c.session) { checkCsrf(c); destroySession(db, c.cookies[SESSION]); } redirect(c.res, '/connexion', { 'Set-Cookie': cookie(SESSION, '', { maxAge: 0 }) }); });
  on('GET', '/verifier/:token', (c) => {
    const tk = useToken(db, 'verify', c.params.token);
    if (!tk) return html(c.res, V.messagePage('Lien expiré', 'Ce lien de confirmation n’est plus valable.', ['Espace pro', '/pro']), 400);
    db.run('UPDATE users SET email_verified=1 WHERE id=?', tk.user_id);
    html(c.res, V.messagePage('Adresse confirmée', 'Merci, votre adresse e-mail est confirmée.', ['Aller à mon espace', '/pro']));
  });
  on('GET', '/mot-de-passe-oublie', (c) => html(c.res, V.forgotPage({ csrf: csrfToken(c) })));
  on('POST', '/mot-de-passe-oublie', (c) => {
    checkCsrf(c); limit(c, 'forgot', 5, 3600e3);
    const u = db.one('SELECT id,email,lang FROM users WHERE email=?', clampStr(c.form.email, 190).toLowerCase());
    if (u) { const t = issueToken(db, 'reset', { userId: u.id, hours: 2 }); enqueue(db, { channel: 'email', to: u.email, template: 'reset_password', payload: { lang: u.lang, url: `${config.baseUrl}/reinitialiser/${t}` } }); }
    html(c.res, V.forgotPage({ csrf: csrfToken(c), sent: true }));
  });
  on('GET', '/reinitialiser/:token', (c) => {
    if (!useToken(db, 'reset', c.params.token, { consume: false })) return html(c.res, V.messagePage('Lien expiré', 'Demandez un nouveau lien.', ['Mot de passe oublié', '/mot-de-passe-oublie']), 400);
    html(c.res, V.resetPage({ csrf: csrfToken(c), token: c.params.token }));
  });
  on('POST', '/reinitialiser/:token', (c) => {
    checkCsrf(c);
    const p = passwordProblem(c.form.password);
    if (p) return html(c.res, V.resetPage({ csrf: csrfToken(c), token: c.params.token, error: tr(p) }), 400);
    const tk = useToken(db, 'reset', c.params.token);
    if (!tk) return html(c.res, V.messagePage('Lien expiré', 'Demandez un nouveau lien.', ['Mot de passe oublié', '/mot-de-passe-oublie']), 400);
    db.run('UPDATE users SET pass_hash=?, failed_logins=0, locked_until=0 WHERE id=?', hashPassword(c.form.password), tk.user_id);
    destroyUserSessions(db, tk.user_id); audit(db, { userId: tk.user_id, action: 'mdp.reinitialise', ip: c.ip });
    redirect(c.res, '/connexion?ok=mdp', { 'Set-Cookie': cookie(SESSION, '', { maxAge: 0 }) });
  });

  // ---------- annulation par le client ----------
  on('GET', '/annuler/:token', (c) => html(c.res, V.confirmPage('Annuler mon rendez-vous', 'Voulez-vous vraiment annuler ce rendez-vous ?', 'Oui, annuler', csrfToken(c))));
  on('POST', '/annuler/:token', (c) => {
    checkCsrf(c); limit(c, 'cancel', 20, 3600e3);
    const r = cancelByCustomer(db, c.params.token);
    if (r.late) return html(c.res, V.messagePage('Trop tard pour annuler en ligne', 'Le rendez-vous a lieu dans moins de 2 heures : contactez directement le professionnel.'), 400);
    if (!r.ok) return html(c.res, V.messagePage('Lien expiré', 'Ce rendez-vous est déjà annulé ou n’existe pas.'), 404);
    const t = loadTenant(db, 'id', r.appt.tenant_id);
    notifyPro(t, 'annulation', `${r.appt.customer_name} a annulé son rendez-vous du ${r.appt.date} à ${r.appt.time} (${r.appt.service_name}).`);
    html(c.res, V.messagePage('Rendez-vous annulé', tr('Votre rendez-vous chez {n} est annulé. Le professionnel est prévenu.', { n: t.name })));
  });

  // ---------- sites des entreprises ----------
  const firstSvc = (t) => t.services[0]?.id || null;
  function renderSite(c, t, base, mode, demoClaim = null) {
    c.setLang(t.lang || 'fr');
    if (mode === 'live' && !isBot(c.req.headers['user-agent'])) track(db, t, 'views');
    html(c.res, V.tenantSite(t, { base, mode, days: openDays(db, t, 10, firstSvc(t)), aiMode: mode === 'live' && aiAvailable(t) ? 'ia' : 'simple', demoClaim, head: siteHead(t, { mode, path: base }), vitrine: vitrineOf(t, mode) }));
  }
  // Vitrine : photos, atouts, avis publiés (jamais d'avis inventé sur le site d'une vraie entreprise)
  function vitrineOf(t, mode) {
    if (mode === 'demo' || mode === 'example' || !t.id) return { extras: vitrineExtras(t), media: { logo: null, cover: null, gallery: [] }, reviews: [], rstats: { n: 0, avg: 0 } };
    return { extras: vitrineExtras(t), media: mediaOf(db, t.id), reviews: listReviews(db, t.id, { limit: 12 }), rstats: reviewStats(db, t.id) };
  }
  function liveTenant(slug, c = null) {
    const t = loadTenant(db, 'slug', slug);
    if (!t || t.status === 'demo') throw HttpError(404, 'Site introuvable.');
    if (c) c.setLang(t.lang || 'fr');
    return t;
  }
  on('GET', '/s/:slug', (c) => {
    const t = liveTenant(c.params.slug);
    if (siteState(t) !== 'live') return html(c.res, V.pausedPage(t), 503);
    renderSite(c, t, c.base ?? `/s/${t.slug}`, 'live');
  });
  on('GET', '/s/:slug/m/:id', (c) => {
    const t = liveTenant(c.params.slug); const m = getMedia(db, t.id, Number(c.params.id));
    if (!m) throw HttpError(404, 'Photo introuvable');
    c.res.writeHead(200, { 'Content-Type': m.mime, 'Content-Length': m.data.length, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' }); c.res.end(c.req.method === 'HEAD' ? undefined : Buffer.from(m.data));
  });
  on('GET', '/s/:slug/avis/:token', (c) => {
    const t = liveTenant(c.params.slug, c); const a = apptForReview(db, t.id, c.params.token);
    if (!a) return html(c.res, V.messagePage('Lien non valable', 'Ce lien d’avis n’est pas valable ou a expiré.'), 404);
    const done = db.one('SELECT rating FROM reviews WHERE appt_id=?', a.id);
    html(c.res, V.reviewPage(t, { token: c.params.token, appt: a, done: !!done, base: c.base ?? `/s/${t.slug}` }));
  });
  on('POST', '/s/:slug/avis/:token', (c) => {
    if (!sameOrigin(c.req)) throw HttpError(403, 'Origine refusée');
    const t = liveTenant(c.params.slug, c); limit(c, 'review', 10, 3600e3);
    const r = submitReview(db, t, c.params.token, c.form);
    if (!r.ok && !r.done) { const a = apptForReview(db, t.id, c.params.token); if (!a) throw HttpError(404, r.msg); return html(c.res, V.reviewPage(t, { token: c.params.token, appt: a, error: r.msg, base: c.base ?? `/s/${t.slug}` }), 400); }
    if (r.ok) notifyPro(t, 'nouvel avis', `${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)} · ${clampStr(c.form.name, 40)} · ${clampStr(c.form.comment, 300)}`);
    html(c.res, V.reviewPage(t, { thanks: true, base: c.base ?? `/s/${t.slug}` }));
  });
  on('GET', '/s/:slug/robots.txt', (c) => { const t = liveTenant(c.params.slug); const u = siteUrl(t); send(c.res, 200, robots(`${u.replace(/\/$/, '')}/sitemap.xml`, { allow: config.isProd }), { 'Content-Type': 'text/plain; charset=utf-8' }); });
  on('GET', '/s/:slug/sitemap.xml', (c) => { const t = liveTenant(c.params.slug); send(c.res, 200, sitemap([{ loc: siteUrl(t), lastmod: t.updated_at || t.created_at }]), { 'Content-Type': 'application/xml; charset=utf-8' }); });
  // API publique (JSON) d'un site
  function siteApi(prefix, resolve) {
    on('GET', `${prefix}/wa`, (c) => {
      const { t, demo } = resolve(c, { html: true }); if (!t.phone) throw HttpError(404, 'Pas de numéro WhatsApp');
      if (!demo && !isBot(c.req.headers['user-agent'])) track(db, t, 'wa_clicks');
      redirect(c.res, `https://wa.me/${t.phone}?text=${encodeURIComponent(`Bonjour ${t.name}, `)}`);
    });
    on('GET', `${prefix}/creneaux`, (c) => {
      const { t } = resolve(c); limit(c, 'slots', 120, 60e3);
      const svc = c.url.searchParams.get('service'); const date = c.url.searchParams.get('date');
      json(c.res, { slots: freeSlots(db, t, date, svc), days: date ? undefined : openDays(db, t, 10, svc) });
    });
    on('POST', `${prefix}/rdv`, (c) => {
      const { t, demo } = resolve(c); limit(c, 'book', config.rateBookMax, 600e3);
      if (demo) return json(c.res, { ok: true, demo: true, msg: tr('Démonstration : sur le site activé, ce créneau serait réservé et le professionnel prévenu. Rien n’a été enregistré.') });
      const r = book(db, t, { ...c.form, source: 'site' });
      if (!r.ok) return json(c.res, { ok: false, code: r.code, msg: r.msg }, r.code === 'taken' ? 409 : 400);
      const a = db.one('SELECT * FROM appointments WHERE id=?', r.id);
      notifyAppointment(db, t, a, 'appt_customer', r.cancelToken);
      notifyPro(t, r.status === 'confirmed' ? 'réservation' : 'demande de rendez-vous', `${a.customer_name} (+${a.customer_phone}) · ${a.service_name} · ${a.date} à ${a.time} · ${a.staff_name}`);
      emit(db, 'rdv', { entreprise: t.name, statut: r.status, client: a.customer_name, telephone: '+' + a.customer_phone, email: a.customer_email, prestation: a.service_name, date: a.date, heure: a.time, debut_utc: new Date(a.starts_at).toISOString(), duree_min: a.dur, poste: a.staff_name, fuseau: t.tz }, t.id);
      json(c.res, { ok: true, status: r.status, msg: r.msg });
    });
    on('POST', `${prefix}/devis`, (c) => {
      const { t, demo } = resolve(c); limit(c, 'quote', 10, 600e3);
      if (demo) return json(c.res, { ok: true, demo: true, msg: tr('Démonstration : sur le site activé, cette demande arriverait dans l’espace du professionnel. Rien n’a été enregistré.') });
      const r = createQuote(db, t, c.form);
      if (!r.ok) return json(c.res, { ...r, msg: tr(r.msg) }, 400);
      notifyPro(t, 'demande de devis', `${clampStr(c.form.name, 80)} (+${intlPhone(c.form.phone, isDial(c.form.cc) ? c.form.cc : t.cc)}) · ${clampStr(c.form.service, 80)} · ${clampStr(c.form.message, 300)}`);
      emit(db, 'devis', { entreprise: t.name, client: clampStr(c.form.name, 80), telephone: '+' + intlPhone(c.form.phone, isDial(c.form.cc) ? c.form.cc : t.cc), prestation: clampStr(c.form.service, 80), message: clampStr(c.form.message, 500) }, t.id);
      const qe = clampStr(c.form.email, 190);
      if (qe && emailOk(qe)) enqueue(db, { tenantId: t.id, channel: 'email', to: qe, template: 'quote_ack', key: `devis:${r.id}`, payload: { lang: t.lang, tenant: t.name, replyTo: t.email || '', color: t.color || '', name: clampStr(c.form.name, 80), service: clampStr(c.form.service, 80), phone: t.phone ? phoneFmt(t.phone) : '' } });
      json(c.res, { ok: true, msg: tr('Demande envoyée à {n}. Vous serez recontacté rapidement.', { n: t.name }) });
    });
    on('POST', `${prefix}/chat`, async (c) => {
      const { t, demo } = resolve(c); limit(c, 'chat', 30, 60e3);
      const q = clampStr(c.form.q, 600); if (!q) return json(c.res, { text: '', mode: 'simple' }, 400);
      if (demo) return json(c.res, { text: ruleAnswer(db, t, q), mode: 'simple' });
      track(db, t, 'chats');
      json(c.res, await answer(db, t, c.form.conv, q));
    });
  }
  siteApi('/s/:slug', (c) => {
    if (!sameOrigin(c.req)) throw HttpError(403, 'Origine refusée');
    const t = liveTenant(c.params.slug, c); if (siteState(t) !== 'live') throw HttpError(503, 'Site indisponible');
    return { t, demo: false };
  });
  const demoResolve = (c) => {
    if (!sameOrigin(c.req)) throw HttpError(403, 'Origine refusée');
    const row = demoTenantByToken(db, c.params.token); if (!row) throw HttpError(404, 'Démonstration introuvable');
    c.setLang(row.lang || 'fr');
    return { t: loadTenant(db, 'id', row.id), demo: true };
  };
  siteApi('/exemple/:tpl', (c) => {
    if (!sameOrigin(c.req)) throw HttpError(403, 'Origine refusée');
    if (!EXAMPLE_TPLS.includes(c.params.tpl)) throw HttpError(404, 'Page introuvable');
    const tn = exampleTenant(db, c.params.tpl, c.lang); c.setLang(tn.lang); return { t: tn, demo: true };
  });
  on('GET', '/demo/:token', (c) => {
    const row = demoTenantByToken(db, c.params.token);
    if (!row) return html(c.res, V.messagePage('Démonstration terminée', 'Ce site a été activé ou la démonstration n’existe plus.', ['Découvrir ClientDirect Pro', '/']), 404);
    // Consultation par l'administrateur (connecté), un robot ou un logiciel de vérification de liens : jamais comptée
    // Ouverture brute du lien (y compris les antivirus de messagerie qui « cliquent » chaque lien) : comptée à part, jamais comme
    // démonstration consultée. La consultation réelle est comptée par la balise du navigateur (/f/vu), voir demoSeen.
    if (!c.session && !F.isBot(c.req) && c.cookies.cdp_audit !== '1') F.count(db, 'demo_lien');
    renderSite(c, loadTenant(db, 'id', row.id), `/demo/${c.params.token}`, 'demo', c.params.token);
  });
  siteApi('/demo/:token', demoResolve);

  // ---------- espace professionnel ----------
  const msgFrom = (c) => { const k = c.url.searchParams.get('bienvenue') ? 'bienvenue' : c.url.searchParams.get('m'); const m = { bienvenue: 'Votre site est en ligne ! Vérifiez vos prestations et horaires dans Réglages.', ok: 'Modification enregistrée.', avis: 'Merci pour votre avis !' }[k]; return m ? tr(m) : ''; };
  on('POST', '/pro/avis', (c) => {
    requirePro(c); checkCsrf(c);
    const score = Number(c.form.score); if (!(score >= 1 && score <= 5)) throw HttpError(400, 'Note invalide');
    db.run('INSERT INTO feedback(tenant_id,user_id,score,comment,created_at) VALUES(?,?,?,?,?)', c.tenant.id, c.user.id, score, clampStr(c.form.comment, 1000), Date.now());
    emit(db, 'avis', { entreprise: c.tenant.name, note: score, commentaire: clampStr(c.form.comment, 300) }, c.tenant.id);
    redirect(c.res, '/pro?m=avis');
  });
  on('GET', '/pro', (c) => {
    requirePro(c); const t = c.tenant; const today = nowIn(t.tz).date;
    const appts = db.all("SELECT * FROM appointments WHERE tenant_id=? AND date>=? AND status IN ('pending','confirmed') ORDER BY date, time LIMIT 200", t.id, today);
    const quotes = db.all("SELECT * FROM quotes WHERE tenant_id=? ORDER BY CASE status WHEN 'new' THEN 0 ELSE 1 END, id DESC LIMIT 50", t.id);
    const stats = { pending: appts.filter((a) => a.status === 'pending').length, upcoming: appts.length, quotes: quotes.filter((q) => q.status === 'new').length, revenue: appts.filter((a) => a.status === 'confirmed').reduce((s, a) => s + a.price, 0) };
    // Avis demandé après 7 jours d'utilisation, puis au plus une fois par mois
    const askFeedback = Date.now() - t.created_at > 7 * 864e5 && !db.one('SELECT 1 FROM feedback WHERE tenant_id=? AND created_at>?', t.id, Date.now() - 30 * 864e5);
    const done = db.all("SELECT * FROM appointments WHERE tenant_id=? AND status='done' AND id NOT IN (SELECT appt_id FROM reviews WHERE appt_id IS NOT NULL) ORDER BY date DESC, time DESC LIMIT 5", t.id);
    html(c.res, V.proDashboard(t, c.user, csrfToken(c), { appts, quotes, stats, msg: msgFrom(c), perf: last30(db, t), curve: daily(db, t, 30), askFeedback, onboarding: onboarding(db, t), share: { url: siteUrl(t), qr: qrSvg(siteUrl(t), { size: 160, label: tr('QR code de votre site') }) }, done, reviews: listReviews(db, t.id, { all: true, limit: 10 }), rstats: reviewStats(db, t.id), referral: ['trial', 'active', 'past_due'].includes(t.status) ? referralStats(db, t) : null }));
  });
  on('POST', '/pro/rdv/:id/statut', (c) => {
    requirePro(c); checkCsrf(c); const t = c.tenant;
    const r = setAppointmentStatus(db, t.id, Number(c.params.id), c.form.status);
    if (!r.ok) throw HttpError(400, r.msg);
    const tpl = { confirmed: 'appt_confirmed', refused: 'appt_refused', canceled: 'appt_refused' }[c.form.status];
    if (tpl) notifyAppointment(db, t, r.appt, tpl, null);
    // Rendez-vous terminé : le client reçoit un lien pour laisser un avis (un seul par rendez-vous)
    if (c.form.status === 'done' && r.appt.customer_email && emailOk(r.appt.customer_email)) enqueue(db, { tenantId: t.id, channel: 'email', to: r.appt.customer_email, template: 'review_request', key: `avis:${r.appt.id}`, payload: { lang: t.lang, tenant: t.name, replyTo: t.email || '', color: t.color || '', name: String(r.appt.customer_name || '').split(/\s+/)[0], service: r.appt.service_name, url: `${siteUrl(t).replace(/\/$/, '')}/avis/${reviewToken(r.appt.id)}` } });
    audit(db, { userId: c.user.id, tenantId: t.id, action: `rdv.${c.form.status}`, detail: String(r.appt.id), ip: c.ip });
    redirect(c.res, '/pro?m=ok');
  });
  on('POST', '/pro/devis/:id/statut', (c) => {
    requirePro(c); checkCsrf(c);
    if (!['handled', 'refused'].includes(c.form.status)) throw HttpError(400, 'Statut inconnu');
    const ch = db.run('UPDATE quotes SET status=? WHERE id=? AND tenant_id=?', c.form.status, Number(c.params.id), c.tenant.id).changes;
    if (!Number(ch)) throw HttpError(404, 'Demande introuvable');
    redirect(c.res, '/pro?m=ok');
  });
  const settingsPage = (c, extra = {}, status = 200) => html(c.res, V.proSettings(c.tenant, c.user, csrfToken(c), { dnsTarget: config.renderHostname, media: mediaOf(db, c.tenant.id), extras: vitrineExtras(c.tenant), ...extra }), status);
  on('GET', '/pro/reglages', (c) => { requirePro(c); settingsPage(c, { saved: c.url.searchParams.get('m') === 'ok' }); });
  on('POST', '/pro/domaine', async (c) => {
    requirePro(c); checkCsrf(c); limit(c, 'domain', 10, 3600e3);
    if (!planHas(c.tenant.plan, 'domaine')) throw HttpError(403, 'Disponible avec les formules Pro et Premium.');
    const r = await setDomain(db, c.tenant, c.form.domain);
    audit(db, { userId: c.user.id, tenantId: c.tenant.id, action: 'domaine', detail: String(c.form.domain || '').slice(0, 120), ip: c.ip });
    c.tenant = loadTenant(db, 'id', c.tenant.id);
    settingsPage(c, r.ok ? { domainMsg: tr(r.msg) } : { errors: [tr(r.msg)] }, r.ok ? 200 : 400);
  });
  on('GET', '/pro/donnees/export', (c) => {
    requirePro(c); audit(db, { userId: c.user.id, tenantId: c.tenant.id, action: 'export', ip: c.ip });
    send(c.res, 200, JSON.stringify(exportTenant(db, c.tenant.id, c.user.id), null, 2), { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="clientdirect-${c.tenant.slug}.json"`, 'Cache-Control': 'no-store' });
  });
  on('POST', '/pro/compte/supprimer', (c) => {
    requirePro(c); checkCsrf(c); limit(c, 'delete', 5, 3600e3);
    const u = db.one('SELECT pass_hash FROM users WHERE id=?', c.user.id);
    if (!verifyPassword(c.form.password || '', u.pass_hash)) return settingsPage(c, { errors: [tr('Mot de passe incorrect : compte non supprimé.')] }, 400);
    deleteTenant(db, c.tenant.id, c.user.id, c.ip);
    redirect(c.res, '/?compte=supprime', { 'Set-Cookie': cookie(SESSION, '', { maxAge: 0 }) });
  });
  on('POST', '/pro/reglages', (c) => {
    requirePro(c); checkCsrf(c);
    const errors = [...updateSettings(db, c.tenant.id, c.form), ...updateExtras(db, c.tenant.id, c.form)];
    if (errors.length) { c.tenant = loadTenant(db, 'id', c.tenant.id); return settingsPage(c, { errors }, 400); }
    audit(db, { userId: c.user.id, tenantId: c.tenant.id, action: 'reglages', ip: c.ip });
    redirect(c.res, '/pro/reglages?m=ok');
  });
  // Photos de la vitrine (déjà réduites dans le navigateur)
  on('POST', '/pro/photos', (c) => {
    requirePro(c); checkCsrf(c); limit(c, 'photo', 60, 3600e3);
    const r = addMedia(db, c.tenant.id, String(c.form.kind || ''), c.form.data);
    if (r.ok) audit(db, { userId: c.user.id, tenantId: c.tenant.id, action: 'photo', detail: String(c.form.kind), ip: c.ip });
    json(c.res, r.ok ? { ok: true, id: r.id, url: `/s/${c.tenant.slug}/m/${r.id}` } : r, r.ok ? 200 : 400);
  });
  on('POST', '/pro/photos/:id/supprimer', (c) => {
    requirePro(c); checkCsrf(c);
    if (!deleteMedia(db, c.tenant.id, Number(c.params.id))) throw HttpError(404, 'Photo introuvable');
    redirect(c.res, '/pro/reglages?m=ok#photos');
  });
  on('POST', '/pro/avis/:id/statut', (c) => {
    requirePro(c); checkCsrf(c);
    if (!setReviewStatus(db, c.tenant.id, Number(c.params.id), c.form.status)) throw HttpError(400, 'Avis introuvable');
    redirect(c.res, '/pro?m=ok#avis');
  });
  // Partage du site et affiche à imprimer avec QR code
  on('POST', '/pro/partage', (c) => { requirePro(c); checkCsrf(c); if (!db.one("SELECT 1 FROM audit WHERE tenant_id=? AND action='partage'", c.tenant.id)) audit(db, { userId: c.user.id, tenantId: c.tenant.id, action: 'partage', detail: clampStr(c.form.via, 20), ip: c.ip }); json(c.res, { ok: true }); });
  on('GET', '/pro/affiche', (c) => {
    requirePro(c); const t = c.tenant; const u = siteUrl(t);
    if (!db.one("SELECT 1 FROM audit WHERE tenant_id=? AND action='affiche'", t.id)) audit(db, { userId: c.user.id, tenantId: t.id, action: 'affiche', ip: c.ip });
    html(c.res, V.proPoster(t, { url: u, qr: qrSvg(u, { size: 420, label: tr('QR code de votre site') }), logo: mediaOf(db, t.id).logo }));
  });
  on('GET', '/pro/qr.svg', (c) => { requirePro(c); send(c.res, 200, qrSvg(siteUrl(c.tenant), { size: 1024 }), { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Content-Disposition': `attachment; filename="qr-${c.tenant.slug}.svg"`, 'Cache-Control': 'no-store' }); });
  on('GET', '/pro/abonnement', (c) => {
    requirePro(c); const q = c.url.searchParams;
    const msg = q.get('ok') ? 'Paiement reçu. Votre abonnement s’active dès la confirmation de Stripe (quelques secondes).' : q.get('annule') ? 'Paiement annulé, rien n’a été débité.' : '';
    const rd = q.get('resiliation'); const msg2 = rd && /^[\d/]{8,10}$/.test(rd) ? tr('Résiliation enregistrée : elle prendra effet le {d}. Une confirmation vous a été envoyée par e-mail.', { d: rd }) : '';
    html(c.res, V.proBilling(c.tenant, c.user, csrfToken(c), { configured: billingConfigured(), open: billingOpen(c.tenant.country), msg: msg2 || tr(msg), invoices: db.all('SELECT * FROM invoices WHERE tenant_id=? ORDER BY id DESC LIMIT 24', c.tenant.id) }));
  });
  on('POST', '/pro/abonnement/checkout', async (c) => {
    requirePro(c); checkCsrf(c);
    if (!billingConfigured()) throw HttpError(503, 'Le paiement en ligne n’est pas encore activé.');
    if (!billingOpen(c.tenant.country)) throw HttpError(403, 'Les abonnements payants ne sont pas encore ouverts dans votre pays.');
    // Acceptation expresse des CGV avant le paiement, gardée comme preuve
    if (c.form.cgv !== 'on') throw HttpError(400, 'Cochez l’acceptation des CGV pour continuer.');
    // Abonnement déjà en cours (y compris impayé) : on passe par l'espace client Stripe, jamais un second abonnement
    if (c.tenant.stripe_sub && ['active', 'past_due'].includes(c.tenant.status)) { if (c.tenant.stripe_customer) return redirect(c.res, await createPortal(c.tenant)); throw HttpError(409, 'Un abonnement est déjà en cours. Contactez-nous pour le modifier.'); }
    if (!PLANS[c.form.plan]) throw HttpError(400, 'Formule inconnue.');
    const { claimLaunchPlace } = await import('./launch.js');
    const offert = claimLaunchPlace(db, c.tenant.id); // offre de lancement : mise en service offerte aux 10 premiers clients
    const setupPaid = offert || !!db.one("SELECT 1 FROM invoices WHERE tenant_id=? AND status='paid' AND amount_cents>0", c.tenant.id);
    if (offert) audit(db, { userId: c.user.id, tenantId: c.tenant.id, action: 'offre.lancement', detail: `mise en service offerte (formule ${c.form.plan})`, ip: c.ip });
    let url; try { url = await createCheckout(c.tenant, c.user.email, c.form.plan, { setupPaid, setupOffert: offert }); }
    catch (e) { if (e.unpriced) { recordIncident(db, { kind: 'billing', severity: 'warning', message: `Pas de tarif Stripe en ${c.tenant.currency} pour ${c.tenant.name}`, tenantId: c.tenant.id }); throw HttpError(503, 'Le paiement en ligne n’est pas encore disponible dans votre devise. Écrivez-nous : nous activons votre abonnement sous 24 h.'); } throw e; }
    audit(db, { userId: c.user.id, tenantId: c.tenant.id, action: 'cgv.acceptees', detail: `CGV du 30 novembre 2026 (sans engagement), formule ${c.form.plan}`, ip: c.ip });
    audit(db, { userId: c.user.id, tenantId: c.tenant.id, action: 'checkout', detail: c.form.plan, ip: c.ip });
    redirect(c.res, url);
  });
  // Demande de résiliation : date d'effet calculée selon les CGV et programmée chez Stripe ; confirmation écrite au client et à l'administrateur
  on('POST', '/pro/abonnement/resiliation', async (c) => {
    requirePro(c); checkCsrf(c);
    if (!c.tenant.stripe_sub || !['active', 'past_due'].includes(c.tenant.status)) return redirect(c.res, '/pro/abonnement');
    if (c.form.confirm !== 'on') throw HttpError(400, 'Cochez la case de confirmation pour demander la résiliation.');
    let r; try { r = await requestCancellation(c.tenant); } catch (e) { recordIncident(db, { kind: 'billing', severity: 'warning', message: `Résiliation impossible à programmer pour ${c.tenant.name} : ${String(e.message).slice(0, 120)}`, tenantId: c.tenant.id }); throw HttpError(503, 'La résiliation n’a pas pu être programmée. Votre demande est transmise : nous vous confirmons la date d’effet par e-mail.'); }
    const d = new Date(r.effect).toLocaleDateString('fr-FR', { timeZone: 'UTC' });
    audit(db, { userId: c.user.id, tenantId: c.tenant.id, action: 'resiliation.demandee', detail: `effet le ${d}${r.during ? ' (fin de la période d’engagement de 12 mois)' : ' (fin du mois en cours)'}`, ip: c.ip });
    enqueue(db, { tenantId: c.tenant.id, channel: 'email', to: c.user.email, template: 'cancel_confirm', payload: { lang: c.tenant.lang, tenant: c.tenant.name, date: d, during: r.during } });
    if (config.adminEmail) enqueue(db, { channel: 'email', to: config.adminEmail, template: 'pro_new_request', payload: { kind: 'demande de résiliation', tenant: c.tenant.name, summary: `Effet le ${d}${r.during ? ' (terme de l’engagement de 12 mois)' : ' (fin du mois en cours)'} · ${c.user.email}`, dashUrl: `${config.baseUrl}/admin` } });
    redirect(c.res, `/pro/abonnement?resiliation=${encodeURIComponent(d)}`);
  });
  on('POST', '/pro/abonnement/portail', async (c) => { requirePro(c); checkCsrf(c); if (!c.tenant.stripe_customer) return redirect(c.res, '/pro/abonnement'); redirect(c.res, await createPortal(c.tenant)); });
  const proTickets = (c) => db.all('SELECT * FROM tickets WHERE tenant_id=? ORDER BY id DESC LIMIT 20', c.tenant.id).map((tk) => ({ ...tk, messages: db.all('SELECT * FROM ticket_messages WHERE ticket_id=? ORDER BY id', tk.id) }));
  on('GET', '/pro/aide', (c) => { requirePro(c); html(c.res, V.proHelp(c.tenant, c.user, csrfToken(c), { tickets: proTickets(c), msg: c.url.searchParams.get('m') === 'ticket' ? 'Ticket envoyé. Nous vous répondons par e-mail.' : '' })); });
  on('POST', '/pro/aide/question', async (c) => {
    requirePro(c); checkCsrf(c); limit(c, 'support', 30, 3600e3);
    const q = clampStr(c.form.q, 800); const a = q ? await supportAnswer(q) : null; if (a && a.mode !== 'ia') a.text = tr(a.text);
    html(c.res, V.proHelp(c.tenant, c.user, csrfToken(c), { q, answer: a, tickets: proTickets(c) }));
  });
  on('POST', '/pro/aide/ticket', async (c) => {
    requirePro(c); checkCsrf(c); limit(c, 'ticket', 10, 3600e3);
    const body = clampStr(c.form.body, 4000); if (!body) throw HttpError(400, 'Décrivez votre demande.');
    const id = openTicket(db, { tenantId: c.tenant.id, userId: c.user.id, email: c.user.email, subject: c.form.subject, body });
    const a = await supportAnswer(body);
    if (a.articles.length) db.run('INSERT INTO ticket_messages(ticket_id,author,body,created_at) VALUES(?,?,?,?)', id, 'bot', `Réponse automatique : ${a.text}`, Date.now());
    if (config.adminEmail) enqueue(db, { channel: 'email', to: config.adminEmail, template: 'pro_new_request', payload: { kind: 'ticket d’assistance', tenant: c.tenant.name, summary: body.slice(0, 500), dashUrl: `${config.baseUrl}/admin/tickets/${id}` } });
    emit(db, 'ticket', { entreprise: c.tenant.name, email: c.user.email, sujet: clampStr(c.form.subject, 140), message: body.slice(0, 500), lien: `${config.baseUrl}/admin/tickets/${id}` }, c.tenant.id);
    redirect(c.res, '/pro/aide?m=ticket');
  });

  // ---------- administration générale ----------
  function adminData(c, msg = '') {
    const m = month(); const start = Date.parse(m + '-01T00:00:00Z');
    const terr = territoryStats(db);
    // Filtres géographiques de l'accueil : territoire, pays, ville (entreprises récentes)
    const sp = c.url.searchParams; const tf = sp.get('terr'); const terrFilter = ['GF', 'FR', 'MQ', 'GP', 'RE', 'YT', 'XX'].includes(tf) ? tf : '';
    const countryFilter = COUNTRIES[sp.get('pays')] ? sp.get('pays') : ''; const cityFilter = clampStr(sp.get('ville') || '', 60);
    const geo = []; const geoArgs = [];
    if (terrFilter === 'XX') geo.push("t.country NOT IN ('GF','FR','MQ','GP','RE','YT')"); else if (terrFilter) { geo.push('t.country=?'); geoArgs.push(terrFilter); }
    if (countryFilter) { geo.push('t.country=?'); geoArgs.push(countryFilter); }
    if (cityFilter) { geo.push("t.city LIKE ? ESCAPE '\\'"); geoArgs.push(`%${cityFilter.replace(/[\\%_]/g, (x) => `\\${x}`)}%`); }
    const recent = db.all(`SELECT t.*, (SELECT MAX(paid_at) FROM invoices i WHERE i.tenant_id=t.id AND i.status='paid') last_paid FROM tenants t WHERE (${KIND_SQL})='client'${geo.map((g) => ` AND ${g}`).join('')} ORDER BY t.created_at DESC LIMIT 8`, ...geoArgs); const tenants = recent;
    const recentTotal = db.one(`SELECT COUNT(*) n FROM tenants t WHERE (${KIND_SQL})='client'${geo.map((g) => ` AND ${g}`).join('')}`, ...geoArgs).n;
    const byPlan = Object.keys(PLANS).map((k) => ({ plan: k, name: PLANS[k].name, monthly: PLANS[k].monthly, payants: db.one(`SELECT COUNT(*) n FROM tenants t WHERE (${KIND_SQL})='client' AND t.plan=? AND t.status IN ('active','past_due')`, k).n, essais: db.one(`SELECT COUNT(*) n FROM tenants t WHERE (${KIND_SQL})='client' AND t.plan=? AND t.status='trial'`, k).n }));
    const cities = db.all(`SELECT t.city, COUNT(*) n FROM tenants t WHERE (${KIND_SQL})='client' AND t.city!='' GROUP BY t.city ORDER BY n DESC LIMIT 200`).map((r) => r.city);
    const countries = db.all(`SELECT DISTINCT t.country FROM tenants t WHERE (${KIND_SQL})='client'`).map((r) => r.country).filter((k) => COUNTRIES[k]);
    const clientCount = (where, ...a) => db.one(`SELECT COUNT(*) n FROM tenants t WHERE (${KIND_SQL})='client' AND ${where}`, ...a).n;
    const ai = db.one('SELECT COALESCE(SUM(calls),0) calls, COALESCE(SUM(in_tokens),0) i, COALESCE(SUM(out_tokens),0) o FROM ai_usage WHERE month=?', m);
    const expenses = db.all('SELECT * FROM expenses WHERE month=? OR (recurring=1 AND month<=?) ORDER BY id DESC', m, m);
    const aiCost = aiCostEur(ai.i, ai.o);
    const count = (s) => db.one(`SELECT COUNT(*) n FROM tenants t WHERE t.status=? AND (${KIND_SQL})='client'`, s).n;
    return { canPurge: !config.isProd && (!config.stripeKey || isTestKey()),
      msg, tenants, expenses, aiCost, aiCalls: ai.calls,
      counts: { active: count('active'), trial: count('trial'), pastDue: count('past_due') }, terrFilter, countryFilter, cityFilter, recentTotal, byPlan, cities, countries, updatedAt: Date.now(),
      trialsEnding: clientCount("t.status='trial' AND t.trial_ends_at BETWEEN ? AND ?", Date.now(), Date.now() + 3 * 864e5), openTickets: db.one("SELECT COUNT(*) n FROM tickets WHERE status='open'").n,
      mrr: terr.totals.mrr, terr, recent,
      revenueMonth: db.one("SELECT COALESCE(SUM(amount_cents),0) c FROM invoices WHERE status='paid' AND paid_at>=?", start).c / 100,
      expensesMonth: expenses.reduce((s, e) => s + e.amount_cents, 0) / 100 + aiCost + (() => { const p = db.one("SELECT COALESCE(SUM(amount_cents),0) c, COUNT(*) n FROM invoices WHERE status='paid' AND paid_at>=?", start); return p.n ? (p.c / 100) * config.costs.stripePct + p.n * config.costs.stripeFixed : 0; })(),
      incidents: openIncidents(db),
      lastBackup: db.one("SELECT * FROM backups WHERE status='ok' ORDER BY id DESC LIMIT 1"),
      pendingOutbox: db.one("SELECT COUNT(*) n FROM outbox WHERE status='pending'").n,
      tickets: db.all("SELECT * FROM tickets WHERE status!='closed' ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, updated_at DESC LIMIT 30")
    };
  }
  on('GET', '/admin/paiements', (c) => {
    requireAdmin(c); const page = Math.max(1, Math.floor(Number(c.url.searchParams.get('page')) || 1)); const st = ['paid', 'open', 'void', 'uncollectible', 'refunded'].includes(c.url.searchParams.get('statut')) ? c.url.searchParams.get('statut') : '';
    const w = st ? 'WHERE i.status=?' : ''; const a = st ? [st] : []; const total = db.one(`SELECT COUNT(*) n FROM invoices i ${w}`, ...a).n;
    const rows = db.all(`SELECT i.*, t.name, t.slug, t.country, t.plan, t.id tid FROM invoices i LEFT JOIN tenants t ON t.id=i.tenant_id ${w} ORDER BY COALESCE(i.paid_at, i.created_at) DESC LIMIT 50 OFFSET ?`, ...a, (page - 1) * 50);
    const m = month(); const start = Date.parse(m + '-01T00:00:00Z');
    const sums = db.one("SELECT COALESCE(SUM(CASE WHEN status='paid' AND paid_at>=? THEN amount_cents END),0) mois, COALESCE(SUM(CASE WHEN status='paid' THEN amount_cents END),0) total, COALESCE(SUM(CASE WHEN status='open' THEN amount_cents END),0) attente FROM invoices", start);
    html(c.res, V.adminPayments(csrfToken(c), { rows, total, page, pages: Math.max(1, Math.ceil(total / 50)), st, sums, pastDue: db.all(`SELECT t.id, t.name, t.current_period_end FROM tenants t WHERE t.status='past_due' AND (${KIND_SQL})='client' ORDER BY t.current_period_end`) }));
  });
  on('GET', '/admin/tickets', (c) => {
    requireAdmin(c); const st = ['open', 'answered', 'closed'].includes(c.url.searchParams.get('statut')) ? c.url.searchParams.get('statut') : '';
    html(c.res, V.adminTickets(csrfToken(c), { st, rows: db.all(`SELECT k.*, t.name tenant_name, t.id tid FROM tickets k LEFT JOIN tenants t ON t.id=k.tenant_id ${st ? 'WHERE k.status=?' : ''} ORDER BY CASE k.status WHEN 'open' THEN 0 WHEN 'answered' THEN 1 ELSE 2 END, k.updated_at DESC LIMIT 200`, ...(st ? [st] : [])) }));
  });
  on('GET', '/admin/parametres', (c) => { requireAdmin(c); html(c.res, V.adminSettings(csrfToken(c), { r: readiness(db), env: config.appEnv, sending: config.campaignSending, lastBackup: db.one("SELECT * FROM backups WHERE status='ok' ORDER BY id DESC LIMIT 1") })); });
  on('GET', '/admin/clients', (c) => { requireAdmin(c); const f = clientFilters(c.url.searchParams); html(c.res, V.adminClients(csrfToken(c), f, listClients(db, f))); });
  on('GET', '/admin/clients.csv', (c) => { requireAdmin(c); audit(db, { userId: c.session.user_id, action: 'admin.export.clients', ip: c.ip }); send(c.res, 200, clientsCsv(db, clientFilters(c.url.searchParams)), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="clients-clientdirectpro.csv"', 'Cache-Control': 'no-store' }); });
  on('GET', '/admin/clients/:id', (c) => { requireAdmin(c); const d = clientDetail(db, Number(c.params.id)); if (!d) throw HttpError(404, 'Entreprise introuvable'); const m = c.url.searchParams.get('m'); html(c.res, V.adminClient(csrfToken(c), d, m ? decodeURIComponent(m).slice(0, 200) : '')); });
  on('POST', '/admin/clients/:id/:action', (c) => {
    requireAdmin(c); checkCsrf(c); limit(c, 'admin-action', 60, 15 * 60e3);
    const id = Number(c.params.id);
    if (c.form.confirm !== '1') { const d = clientDetail(db, id); if (!d) throw HttpError(404, 'Entreprise introuvable'); return html(c.res, V.adminClient(csrfToken(c), d, '', 'Cochez « Je confirme » pour valider l’action.'), 400); }
    try { const msg = clientAction(db, id, c.params.action, c.form, { adminId: c.session.user_id, issueToken, enqueue }); redirect(c.res, `/admin/clients/${id}?m=${encodeURIComponent(msg)}`); }
    catch (e) { const d = clientDetail(db, id); if (!d) throw HttpError(404, 'Entreprise introuvable'); html(c.res, V.adminClient(csrfToken(c), d, '', e.message), 400); }
  });
  // Indicateurs en temps réel (actualisés par la page toutes les 60 secondes)
  on('GET', '/admin/live.json', (c) => {
    requireAdmin(c); const d = adminData(c);
    json(c.res, { at: d.updatedAt, active: d.counts.active, trial: d.counts.trial, pastDue: d.counts.pastDue, mrr: d.mrr, revenue: d.revenueMonth, expenses: d.expensesMonth, result: Math.round((d.revenueMonth - d.expensesMonth) * 100) / 100, signupsMonth: d.terr.totals.inscritsMois, prospects: d.terr.prospects.n || 0, incidents: d.incidents.length, tickets: d.openTickets, alerts: d.incidents.length + d.openTickets + d.counts.pastDue + d.trialsEnding, byPlan: d.byPlan });
  });
  on('GET', '/admin', (c) => { requireAdmin(c); html(c.res, V.adminDashboard(csrfToken(c), adminData(c, c.url.searchParams.get('m') === 'ok' ? 'Enregistré.' : ''))); });
  // Bilan d'une période : inscriptions, abonnements, revenus, dépenses, canaux, territoires, avis
  function reviewData(fromIso, toIso) {
    const from = Date.parse(fromIso + 'T00:00:00Z'), to = Date.parse(toIso + 'T23:59:59Z');
    const T = db.all("SELECT id, plan, status, country, source, created_at FROM tenants WHERE status NOT IN ('demo') AND example=0 AND COALESCE(source,'')!='autotest' AND COALESCE(source,'') NOT LIKE 'utm:controle%' AND created_at BETWEEN ? AND ?", from, to);
    const paid = db.all("SELECT i.tenant_id, i.amount_cents FROM invoices i JOIN tenants t ON t.id=i.tenant_id WHERE i.status='paid' AND COALESCE(t.source,'')!='autotest' AND COALESCE(t.source,'') NOT LIKE 'utm:controle%' AND i.paid_at BETWEEN ? AND ?", from, to);
    const revBy = new Map(); for (const i of paid) revBy.set(i.tenant_id, (revBy.get(i.tenant_id) || 0) + i.amount_cents / 100);
    const isPaying = (t) => ['active', 'past_due'].includes(t.status);
    const months = []; for (let d = new Date(fromIso + 'T00:00:00Z'); d <= new Date(to); d.setUTCMonth(d.getUTCMonth() + 1, 1)) months.push(d.toISOString().slice(0, 7));
    const exp = months.reduce((sum, m) => sum + db.all('SELECT amount_cents FROM expenses WHERE month=? OR (recurring=1 AND month<=?)', m, m).reduce((a, e) => a + e.amount_cents, 0) / 100, 0);
    const ai = months.reduce((sum, m) => { const r = db.one('SELECT COALESCE(SUM(in_tokens),0) i, COALESCE(SUM(out_tokens),0) o FROM ai_usage WHERE month=?', m); return sum + aiCostEur(r.i, r.o); }, 0);
    const label = (src) => !src || src === 'direct' ? 'Accès direct' : src === 'prospection' ? 'Prospection (démo activée)' : src === 'site' || src.startsWith('site:') ? 'Recommandation (site client)' : src.startsWith('partner:') ? 'Partenaires prescripteurs' : src.startsWith('metier:') ? 'Pages métiers (Google)' : src.startsWith('utm:') ? `Campagne ${src.slice(4)}` : src;
    const groups = new Map();
    const add = (key, lab) => { if (!groups.has(key)) groups.set(key, { label: lab, visits: 0, signups: 0, paying: 0, revenue: 0 }); return groups.get(key); };
    for (const v of db.all('SELECT source, SUM(n) n FROM visits_source WHERE day BETWEEN ? AND ? GROUP BY source', fromIso, toIso)) add(label(v.source), label(v.source)).visits += v.n;
    for (const t of T) { const g = add(label(t.source), label(t.source)); g.signups++; if (isPaying(t)) g.paying++; g.revenue += revBy.get(t.id) || 0; }
    const ter = new Map();
    for (const t of T) { const lab = COUNTRIES[t.country]?.fr || t.country; if (!ter.has(lab)) ter.set(lab, { label: lab, signups: 0, paying: 0, revenue: 0 }); const g = ter.get(lab); g.signups++; if (isPaying(t)) g.paying++; g.revenue += revBy.get(t.id) || 0; }
    const fbl = db.all('SELECT f.*, t.name FROM feedback f LEFT JOIN tenants t ON t.id=f.tenant_id WHERE f.created_at BETWEEN ? AND ? ORDER BY f.id DESC LIMIT 100', from, to);
    const pr = db.one("SELECT COUNT(*) found, SUM(demo_views>0) viewed, SUM(status='converted') converted, SUM(status='optout') optout, COUNT(DISTINCT NULLIF(dept,'')) depts FROM prospects WHERE created_at BETWEEN ? AND ?", from, to);
    return {
      from: fromIso, to: toIso, signups: T.length, trials: T.filter((t) => t.status === 'trial').length, paying: T.filter(isPaying).length,
      revenue: paid.reduce((a, i) => a + i.amount_cents, 0) / 100, expenses: exp + ai,
      mrr: db.all("SELECT plan FROM tenants WHERE status IN ('active','past_due')").reduce((a, r) => a + PLANS[r.plan].monthly, 0),
      churn: T.filter((t) => ['canceled', 'paused'].includes(t.status)).length,
      bySource: [...groups.values()].sort((a, b) => b.signups - a.signups || b.visits - a.visits),
      byTerritory: [...ter.values()].sort((a, b) => b.signups - a.signups),
      feedback: { list: fbl, count: fbl.length, avg: fbl.length ? Math.round((fbl.reduce((a, f) => a + f.score, 0) / fbl.length) * 10) / 10 : null },
      tickets: db.one("SELECT COUNT(*) total, SUM(status='open') open FROM tickets WHERE created_at BETWEEN ? AND ?", from, to),
      prospects: { found: pr.found || 0, viewed: db.one("SELECT COALESCE(SUM(n),0) n FROM visits_source WHERE source='demo' AND day BETWEEN ? AND ?", fromIso, toIso).n, converted: pr.converted || 0, optout: pr.optout || 0, depts: pr.depts || 0 }
    };
  }
  // Aperçu des e-mails (modèles avec un contenu d'exemple) : validation de la présentation sans aucun envoi
  on('GET', '/admin/emails', (c) => { requireAdmin(c); const list = Object.keys(sampleEmails()); html(c.res, `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Aperçu des e-mails</title><link rel="stylesheet" href="/static/app.css"></head><body><main class="wrap"><h1>Aperçu des e-mails</h1><p class="muted">Contenu d'exemple, aucun envoi. Expéditeur : ${esc(config.mailFrom)} · réponse : ${esc(config.mailReplyTo || '—')} · plafond : ${config.emailDailyMax}/jour${config.emailAllowlist.length ? ` · liste blanche : ${esc(config.emailAllowlist.join(', '))}` : ''}</p><ul>${list.map((k) => `<li><a href="/admin/emails/${k}">${k}</a></li>`).join('')}</ul></main></body></html>`); });
  on('GET', '/admin/emails/:tpl', (c) => { requireAdmin(c); const p = sampleEmails()[c.params.tpl]; if (!p) throw HttpError(404, 'Modèle inconnu'); const m = renderEmail(c.params.tpl, p); html(c.res, m.html.replace('<body', `<body data-subject="${esc(m.subject)}" data-from="${esc(m.fromName || 'ClientDirect Pro')}"`)); });
  on('GET', '/admin/campagnes', (c) => { requireAdmin(c); html(c.res, V.adminCampaigns(csrfToken(c), { list: db.all('SELECT * FROM campaigns ORDER BY id DESC LIMIT 200') })); });
  on('POST', '/admin/campagnes', (c) => {
    requireAdmin(c); checkCsrf(c);
    const depts = String(c.form.depts || '').split(/[\s,;]+/).map((x) => x.trim().toUpperCase()).filter(Boolean);
    const tpls = Object.keys(TEMPLATES).filter((k) => c.form[`tpl_${k}`] === 'on');
    try { const id = createCampaign(db, { name: c.form.name, channel: c.form.channel, depts, tpls, minScore: c.form.minScore, minPotential: c.form.minPotential, size: c.form.size }); audit(db, { action: 'campagne.preparee', detail: String(id), ip: c.ip }); redirect(c.res, `/admin/campagnes/${id}`); }
    catch (e) { html(c.res, V.adminCampaigns(csrfToken(c), { list: db.all('SELECT * FROM campaigns ORDER BY id DESC LIMIT 200'), msg: e.message }), 400); }
  });
  on('GET', '/admin/campagnes/:id', (c) => { requireAdmin(c); const d = campaignDetail(db, Number(c.params.id)); if (!d) throw HttpError(404, 'Campagne introuvable'); html(c.res, V.adminCampaign(csrfToken(c), d)); });
  on('POST', '/admin/campagnes/:id/valider', (c) => { requireAdmin(c); checkCsrf(c); approveCampaign(db, Number(c.params.id)); audit(db, { action: 'campagne.validee', detail: String(c.params.id), ip: c.ip }); redirect(c.res, `/admin/campagnes/${Number(c.params.id)}`); });
  on('POST', '/admin/campagnes/:id/annuler', (c) => { requireAdmin(c); checkCsrf(c); cancelCampaign(db, Number(c.params.id)); redirect(c.res, '/admin/campagnes'); });
  on('GET', '/admin/campagnes/:id/export.csv', (c) => {
    requireAdmin(c); const id = Number(c.params.id);
    const cmp = db.one("SELECT * FROM campaigns WHERE id=? AND status='approved'", id); if (!cmp) throw HttpError(404, 'Campagne non validée');
    const rows = db.all("SELECT i.*, p.name, p.city, p.dept, p.siren FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=? AND i.status='ready' AND p.status!='optout' ORDER BY i.id", id);
    const q = (v) => csvCell(v);
    send(c.res, 200, '\ufeff' + [['Entreprise', 'Ville', 'Département', 'SIREN', 'Destinataire', 'Message'].map(q).join(';'), ...rows.map((r) => [displayName(r.name), displayName(r.city), r.dept, r.siren, r.to_addr, r.message].map(q).join(';'))].join('\r\n'), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="campagne-${id}.csv"` });
  });
  on('GET', '/admin/partenaires', (c) => {
    requireAdmin(c);
    const partners = db.all('SELECT * FROM partners ORDER BY status, id DESC').map((p) => ({ ...p, st: p.code ? partnerStats(db, p) : null }));
    const rewards = db.all(`SELECT r.*, s.name source_name, b.name beneficiary_name, p.company partner_name FROM rewards r LEFT JOIN tenants s ON s.id=r.source_tenant_id LEFT JOIN tenants b ON b.id=r.beneficiary_tenant_id LEFT JOIN partners p ON p.id=r.partner_id ORDER BY r.id DESC LIMIT 300`);
    html(c.res, V.adminPartners(csrfToken(c), { partners, rewards, program: PROGRAM, created: c.url.searchParams.get('lien') ? { link: c.url.searchParams.get('lien'), dashboard: c.url.searchParams.get('espace') } : null }));
  });
  on('POST', '/admin/partenaires/:id/valider', (c) => {
    requireAdmin(c); checkCsrf(c); const r = approvePartner(db, Number(c.params.id));
    audit(db, { action: 'partenaire.valide', detail: String(c.params.id), ip: c.ip });
    redirect(c.res, `/admin/partenaires?lien=${encodeURIComponent(r.link)}&espace=${encodeURIComponent(r.dashboard)}`);
  });
  on('POST', '/admin/partenaires/:id/arreter', (c) => { requireAdmin(c); checkCsrf(c); db.run("UPDATE partners SET status='stopped' WHERE id=?", Number(c.params.id)); redirect(c.res, '/admin/partenaires'); });
  on('POST', '/admin/recompenses/:id/verse', (c) => {
    requireAdmin(c); checkCsrf(c);
    db.run("UPDATE rewards SET status='paid', updated_at=? WHERE id=? AND kind='commission' AND status='approved'", Date.now(), Number(c.params.id));
    audit(db, { action: 'commission.versee', detail: String(c.params.id), ip: c.ip }); redirect(c.res, '/admin/partenaires');
  });
  on('GET', '/admin/commercial', async (c) => {
    requireAdmin(c);
    const { commercialReport } = await import('./daily.js'); const { campaignFunnel } = await import('./campaigns.js');
    const rep = commercialReport(db, Date.now());
    const camps = db.all("SELECT id, name FROM campaigns WHERE channel='email' AND status='approved' ORDER BY id DESC").map((k) => { const f = campaignFunnel(db, k.id); return { campagne: k.name, envoyes: f.steps[0] || 0, relances: (f.steps[1] || 0) + (f.steps[2] || 0), enAttente: f.waiting, rebonds: f.bounced, demos: db.one("SELECT COALESCE(SUM(n),0) n FROM funnel WHERE step='demo_campagne' AND channel=?", `campagne:${k.id}`).n, reponses: f.replied, inscriptions: f.signups, abonnes: f.paying }; });
    html(c.res, V.adminCommercial(csrfToken(c), rep, camps));
  });
  on('GET', '/admin/journal', async (c) => { requireAdmin(c); const { dailyReport } = await import('./daily.js'); html(c.res, V.adminDaily(csrfToken(c), dailyReport(db))); });
  on('GET', '/admin/pret', (c) => { requireAdmin(c); html(c.res, V.adminReadiness(csrfToken(c), readiness(db), c.url.searchParams.get('msg') || '', maintenanceOn(db))); });
  // Migration sans perte : 1) maintenance (plus aucune écriture), 2) dernière sauvegarde, 3) test de restauration de CETTE sauvegarde
  on('POST', '/admin/maintenance', async (c) => {
    requireAdmin(c); checkCsrf(c);
    let msg;
    if (c.form.on === '1') {
      setMaintenance(db, true);
      try {
        const { createBackup, verifyBackup, remoteConfigured } = await import('./backup.js');
        if (!remoteConfigured()) msg = 'Maintenance activée. Sauvegarde hors serveur non configurée : migration à ne pas lancer.';
        else {
          const b = await createBackup(db); const v = await verifyBackup(db);
          const okSame = v.ok && v.name === b.name && JSON.stringify(v.backup) === JSON.stringify(v.live); // écritures bloquées : copie identique exigée
          msg = okSame ? `Maintenance activée. Dernière sauvegarde ${b.name} créée et restauration vérifiée (${JSON.stringify(v.backup || {})}). Vous pouvez migrer.` : `Maintenance activée, mais la vérification de la dernière sauvegarde a échoué (${v.error || v.name || 'inconnue'}) : NE PAS migrer.`;
        }
      } catch (e) { msg = `Maintenance activée, mais la sauvegarde a échoué : ${String(e.message).slice(0, 160)}. NE PAS migrer.`; }
    } else { setMaintenance(db, false); msg = 'Maintenance désactivée : les clients peuvent de nouveau écrire.'; }
    audit(db, { action: 'admin.maintenance', detail: msg.slice(0, 200), ip: c.ip });
    redirect(c.res, '/admin/pret?msg=' + encodeURIComponent(msg));
  });
  // Tests réels déclenchés par l'administrateur : une question à l'assistant IA, un WhatsApp vers son propre numéro
  on('POST', '/admin/test-ia', async (c) => {
    requireAdmin(c); checkCsrf(c); limit(c, 'test-ia', 10, 3600e3);
    let msg;
    if (!config.anthropicKey) msg = 'Assistant IA non activé : ANTHROPIC_API_KEY absente dans Render.';
    else {
      const tn = exampleTenant(db, 'garage', 'fr'); const before = aiSpentEur(db);
      const r = await answer(db, tn, `test-admin-${Date.now()}`, clampStr(c.form.q, 200) || 'Bonjour, vous ouvrez à quelle heure ?');
      const cost = aiSpentEur(db) - before;
      msg = r.mode === 'ia' ? `Assistant IA OK (${config.aiModel}, ${cost.toFixed(4)} €) : « ${r.text.slice(0, 300)} »` : `Échec : réponse en mode simple (voir les incidents) : « ${r.text.slice(0, 200)} »`;
    }
    audit(db, { action: 'admin.test_ia', detail: msg.slice(0, 300), ip: c.ip });
    redirect(c.res, '/admin/pret?msg=' + encodeURIComponent(msg));
  });
  on('POST', '/admin/test-whatsapp', async (c) => {
    requireAdmin(c); checkCsrf(c); limit(c, 'test-wa', 5, 3600e3);
    const to = toE164(c.form.phone || '', '594');
    let msg;
    if (!config.waToken || !config.waPhoneId) msg = 'WhatsApp non activé : WHATSAPP_TOKEN et WHATSAPP_PHONE_ID absents dans Render.';
    else if (!to) msg = 'Numéro invalide : indiquez-le au format international (+594…, +33…).';
    else {
      const { sendWhatsApp, WA } = await import('./notify.js');
      const tpl = WA.appt_confirmed({ lang: 'fr', name: 'Test', tenant: 'ClientDirect Pro', service: 'Rendez-vous de test', when: 'aujourd’hui · test' });
      try { const r = await sendWhatsApp(to, tpl); msg = r.ok ? `WhatsApp envoyé à +${to} (modèle ${tpl.name}). Vérifiez votre téléphone.` : `Non envoyé : ${r.skipped}`; }
      catch (e) { msg = `Échec WhatsApp : ${String(e.message).slice(0, 220)}`; }
    }
    audit(db, { action: 'admin.test_whatsapp', detail: msg.slice(0, 300), ip: c.ip });
    redirect(c.res, '/admin/pret?msg=' + encodeURIComponent(msg));
  });
  on('POST', '/admin/test-email', async (c) => {
    requireAdmin(c); checkCsrf(c);
    let msg;
    if (!config.adminEmail) msg = 'ADMIN_EMAIL absent : indiquez votre adresse dans Render.';
    else { try { const { sendTestEmail } = await import('./notify.js'); const r = await sendTestEmail(config.adminEmail); msg = r.ok ? `E-mail de test envoyé à ${config.adminEmail}${r.via === 'smtp' ? ' (SMTP)' : ' (Brevo)'}. Vérifiez votre boîte (et les indésirables).` : r.skipped; } catch (e) { msg = `Échec : ${String(e.message).slice(0, 200)}`; } }
    audit(db, { action: 'admin.test_email', detail: msg.slice(0, 200), ip: c.ip });
    redirect(c.res, '/admin/pret?msg=' + encodeURIComponent(msg));
  });
  on('GET', '/admin/bilan', (c) => {
    requireAdmin(c);
    const iso = (d) => d.toISOString().slice(0, 10); const ok = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '') && !Number.isNaN(Date.parse(v));
    // Le bilan du mois 1 couvre les 30 jours qui suivent le lancement commercial officiel
    const launch = db.one("SELECT v FROM meta WHERE k='launch_date'")?.v || null;
    const defTo = launch ? iso(new Date(Date.parse(launch) + 29 * 864e5)) : iso(new Date());
    const to = ok(c.url.searchParams.get('au')) ? c.url.searchParams.get('au') : defTo;
    const from = ok(c.url.searchParams.get('du')) ? c.url.searchParams.get('du') : (launch || iso(new Date(Date.parse(to) - 29 * 864e5)));
    html(c.res, V.adminReview(csrfToken(c), { ...reviewData(from, to), sales: salesData(db, from, to), launch, reviewDay: launch ? iso(new Date(Date.parse(launch) + 30 * 864e5)) : null }));
  });
  on('POST', '/admin/lancement', (c) => {
    requireAdmin(c); checkCsrf(c);
    const d = String(c.form.date || '');
    if (d && !(/^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)))) throw HttpError(400, 'Date invalide');
    if (d) db.run("INSERT INTO meta(k,v) VALUES('launch_date',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", d); else db.run("DELETE FROM meta WHERE k='launch_date'");
    audit(db, { action: 'lancement.date', detail: d || 'effacée', ip: c.ip }); redirect(c.res, '/admin/bilan');
  });
  on('GET', '/admin/rentabilite', (c) => { requireAdmin(c); const m = /^\d{4}-\d{2}$/.test(c.url.searchParams.get('mois') || '') ? c.url.searchParams.get('mois') : undefined; html(c.res, V.adminProfit(csrfToken(c), tenantCosts(db, m))); });
  on('POST', '/admin/depenses', (c) => {
    requireAdmin(c); checkCsrf(c);
    const amount = Math.round(Number(String(c.form.amount).replace(',', '.')) * 100); const label = clampStr(c.form.label, 80);
    if (!label || !(amount > 0 && amount < 1e8)) throw HttpError(400, 'Libellé ou montant invalide.');
    db.run('INSERT INTO expenses(label,amount_cents,month,category,recurring,created_at) VALUES(?,?,?,?,?,?)', label, amount, month(), ['technique', 'commercial', 'administratif'].includes(c.form.category) ? c.form.category : 'technique', c.form.recurring === 'on' ? 1 : 0, Date.now());
    redirect(c.res, '/admin?m=ok');
  });
  on('POST', '/admin/depenses/:id/supprimer', (c) => { requireAdmin(c); checkCsrf(c); db.run('DELETE FROM expenses WHERE id=?', Number(c.params.id)); redirect(c.res, '/admin?m=ok'); });
  on('POST', '/admin/incidents/:id/resoudre', (c) => { requireAdmin(c); checkCsrf(c); resolveIncident(db, Number(c.params.id)); redirect(c.res, '/admin?m=ok'); });
  on('POST', '/admin/entreprises/:id/purger-test', async (c) => {
    requireAdmin(c); checkCsrf(c);
    let m; try { const r = await purgeTestTenant(db, Number(c.params.id)); m = r ? `Compte de test « ${r.slug} » supprimé entièrement.` : 'Compte introuvable.'; } catch (e) { m = e.message; }
    audit(db, { action: 'admin.purge_test', detail: m.slice(0, 200), ip: c.ip });
    redirect(c.res, '/admin?m=ok');
  });
  on('POST', '/admin/entreprises/:id/statut', (c) => {
    requireAdmin(c); checkCsrf(c);
    if (!['paused', 'active'].includes(c.form.status)) throw HttpError(400, 'Statut inconnu');
    // Remettre « actif » un compte sans abonnement Stripe le rendrait gratuit sans fin : seulement s'il a un abonnement
    if (c.form.status === 'active' && !db.one('SELECT 1 FROM tenants WHERE id=? AND stripe_sub IS NOT NULL', Number(c.params.id))) throw HttpError(400, 'Compte sans abonnement : utilisez « Réactiver » ou « Prolonger l’essai » depuis la fiche de l’entreprise.');
    db.run("UPDATE tenants SET status=? WHERE id=? AND status!='demo'", c.form.status, Number(c.params.id));
    audit(db, { userId: c.session.user_id, tenantId: Number(c.params.id), action: `admin.statut.${c.form.status}`, ip: c.ip });
    redirect(c.res, '/admin?m=ok');
  });
  on('GET', '/admin/tickets/:id', (c) => {
    requireAdmin(c); const tk = db.one('SELECT * FROM tickets WHERE id=?', Number(c.params.id)); if (!tk) throw HttpError(404, 'Ticket introuvable');
    html(c.res, V.adminTicket(csrfToken(c), tk, db.all('SELECT * FROM ticket_messages WHERE ticket_id=? ORDER BY id', tk.id)));
  });
  on('POST', '/admin/tickets/:id', (c) => {
    requireAdmin(c); checkCsrf(c); const body = clampStr(c.form.body, 4000); if (!body) throw HttpError(400, 'Réponse vide');
    if (!replyTicket(db, Number(c.params.id), body, 'admin')) throw HttpError(404, 'Ticket introuvable');
    redirect(c.res, `/admin/tickets/${Number(c.params.id)}`);
  });
  function prospectPage(c, { msg = '', demo = null, status = 200 } = {}) {
    const filter = PIPELINE[c.url.searchParams.get('statut')] ? c.url.searchParams.get('statut') : '';
    const dept = DEPARTEMENTS[c.url.searchParams.get('dept')] ? c.url.searchParams.get('dept') : '';
    const where = []; const args = [];
    if (filter) { where.push('status=?'); args.push(filter); } else where.push("status!='optout'");
    if (dept) { where.push('dept=?'); args.push(dept); }
    const list = db.all(`SELECT * FROM prospects WHERE ${where.join(' AND ')} ORDER BY potential DESC, score DESC, id DESC LIMIT 300`, ...args);
    const byDept = db.all("SELECT dept, COUNT(*) n, COALESCE(SUM(demo_views),0) v, SUM(status='converted') c FROM prospects WHERE dept!='' AND status!='optout' GROUP BY dept ORDER BY n DESC");
    html(c.res, V.adminProspects(csrfToken(c), { list, stats: prospectStats(db), filter, msg, demo, campaign: campaignStatus(db), byDept, dept, enrich: enrichStatus(db) }), status);
  }
  on('GET', '/admin/prospection', (c) => { requireAdmin(c); prospectPage(c); });
  on('POST', '/admin/prospection/recherche', async (c) => {
    requireAdmin(c); checkCsrf(c);
    try { const q = DEPARTEMENTS[c.form.departement] ? { tpl: c.form.tpl, departement: c.form.departement } : { tpl: c.form.tpl, commune: c.form.commune }; const found = await safeSearch(db, q); const added = importProspects(db, found); prospectPage(c, { msg: `${found.length} entreprise(s) trouvée(s), ${added} nouvelle(s) ajoutée(s).` }); }
    catch (e) { prospectPage(c, { msg: `Recherche impossible : ${e.message}`, status: 502 }); }
  });
  on('POST', '/admin/prospection/campagne', async (c) => {
    requireAdmin(c); checkCsrf(c);
    const r = await runNationalCampaign(db, { quota: 50, maxCalls: 25 });
    prospectPage(c, { msg: `Campagne nationale : ${r.added} nouvelle(s) entreprise(s) repérée(s) en ${r.calls} recherche(s)${r.stopped ? ` (${r.stopped})` : ''}. Aucun message envoyé.` });
  });
  on('POST', '/admin/prospection/reglages', (c) => {
    requireAdmin(c); checkCsrf(c);
    const daily = Math.max(0, Math.min(20000, Math.floor(Number(c.form.daily) || 0)));
    const cap = Math.max(0, Math.min(1000000, Math.floor(Number(c.form.cap) || 0)));
    db.run("INSERT INTO meta(k,v) VALUES('prospect_daily',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", String(daily));
    db.run("INSERT INTO meta(k,v) VALUES('enrich_monthly_credits',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", String(cap));
    audit(db, { action: 'prospect.reglages', detail: JSON.stringify({ daily, cap }), ip: c.ip });
    prospectPage(c, { msg: `Enregistré : ${daily} entreprises par jour, plafond de ${cap} crédits par mois pour les coordonnées.` });
  });
  on('POST', '/admin/prospection/enrichir', async (c) => {
    requireAdmin(c); checkCsrf(c);
    const r = await enrichBatch(db, { maxSearches: 5 });
    prospectPage(c, { msg: r.stopped === 'désactivé' ? 'Recherche de coordonnées arrêtée : ajoutez la clé Firecrawl et un plafond mensuel.' : `Coordonnées : ${r.matched} entreprise(s) complétée(s), ${r.emails} e-mail(s), ${r.credits} crédit(s) utilisés${r.stopped ? ` (${r.stopped})` : ''}. Aucun message envoyé.` });
  });
  // Export des messages à valider : rien n'est envoyé, le fichier sert à relire et à contacter à la main
  on('GET', '/admin/prospection/export.csv', (c) => {
    requireAdmin(c);
    const st = PIPELINE[c.url.searchParams.get('statut')] ? c.url.searchParams.get('statut') : 'new';
    const dept = DEPARTEMENTS[c.url.searchParams.get('dept')] ? c.url.searchParams.get('dept') : '';
    const rows = db.all(`SELECT * FROM prospects WHERE status=?${dept ? ' AND dept=?' : ''} ORDER BY (phone IS NOT NULL OR email IS NOT NULL) DESC, potential DESC, score DESC, id LIMIT 5000`, ...(dept ? [st, dept] : [st]));
    const q = (v) => csvCell(v);
    const head = ['Entreprise', 'Métier', 'Ville', 'Département', 'Potentiel (0-100)', 'Pourquoi', 'SIREN', 'Téléphone', 'E-mail', 'Site', 'Source des coordonnées', 'Démo (non officielle)', "Lien d'opposition", 'Message proposé (NON ENVOYÉ)'];
    const lines = rows.map((p) => { const demoUrl = `${config.baseUrl}/demo/${demoTokenFor(p.siren)}`; const stop = optoutLink(db, p.id); return [displayName(p.name), TEMPLATES[p.tpl]?.label || p.naf, displayName(p.city), p.dept, p.potential, potentialOf(p).why.join(' ; '), p.siren, p.phone, p.email, p.website, p.contact_source, demoUrl, stop, outreachMessage(p, demoUrl, stop)].map(q).join(';'); });
    send(c.res, 200, '\ufeff' + [head.map(q).join(';'), ...lines].join('\r\n'), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="prospects-${st}${dept ? '-' + dept : ''}.csv"` });
  });
  on('POST', '/admin/prospection/:id/demo', (c) => {
    requireAdmin(c); checkCsrf(c);
    const r = prepareDemo(db, Number(c.params.id)); const p = db.one('SELECT * FROM prospects WHERE id=?', Number(c.params.id));
    prospectPage(c, { demo: { name: p.name, url: r.demoUrl, message: outreachMessage(p, r.demoUrl, optoutLink(db, p.id)) } });
  });
  on('POST', '/admin/prospection/:id/contact', (c) => {
    requireAdmin(c); checkCsrf(c);
    try { logContact(db, Number(c.params.id), { outcome: c.form.outcome, channel: c.form.channel, note: c.form.note || '' }); } catch (e) { throw HttpError(400, e.message); }
    redirect(c.res, '/admin/prospection');
  });
  on('GET', '/admin/bilan/contacts.csv', (c) => {
    requireAdmin(c);
    const q = (v) => csvCell(v);
    const rows = db.all('SELECT c.created_at, c.channel, c.outcome, c.note, p.name, p.tpl, p.dept, p.potential, p.phone FROM contacts c JOIN prospects p ON p.id=c.prospect_id ORDER BY c.id DESC LIMIT 20000');
    const lines = rows.map((r) => [new Date(r.created_at).toLocaleString('fr-FR', { timeZone: 'America/Cayenne' }), CONTACT_CHANNELS[r.channel] || r.channel, OUTCOMES[r.outcome]?.label || r.outcome, r.note, displayName(r.name), TEMPLATES[r.tpl]?.label || r.tpl, r.dept, r.potential, r.phone].map(q).join(';'));
    send(c.res, 200, '\ufeff' + [['Date (heure de Guyane)', 'Canal', 'Résultat', 'Note', 'Entreprise', 'Métier', 'Département', 'Potentiel', 'Téléphone'].map(q).join(';'), ...lines].join('\r\n'), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="contacts.csv"' });
  });
  on('POST', '/admin/prospection/:id/statut', (c) => {
    requireAdmin(c); checkCsrf(c); if (!PIPELINE[c.form.status]) throw HttpError(400, 'Statut inconnu');
    if (c.form.status === 'optout') applyOptout(db, Number(c.params.id), 'opposition saisie par l’administrateur');
    else db.run('UPDATE prospects SET status=?, last_contact_at=? WHERE id=?', c.form.status, Date.now(), Number(c.params.id));
    redirect(c.res, '/admin/prospection');
  });

  // ---------- paiement : notifications Stripe ----------
  on('POST', '/webhooks/stripe', (c) => {
    if (!verifyStripeSignature(c.raw, c.req.headers['stripe-signature'])) { recordIncident(db, { kind: 'webhook', severity: 'warning', message: 'Notification Stripe refusée (signature invalide)' }); return json(c.res, { error: 'signature' }, 400); }
    let ev; try { ev = JSON.parse(c.raw); } catch { return json(c.res, { error: 'json' }, 400); }
    json(c.res, handleStripeEvent(db, ev));
  });

  /** Démonstration réellement affichée par un navigateur (balise JavaScript : les antivirus de messagerie ne l'exécutent pas). */
  function demoSeen(token) {
    const row = demoTenantByToken(db, token); if (!row) return;
    recordDemoView(db, row); F.count(db, 'demo_vue');
    // Compteur anonyme par campagne (aucune donnée sur l'entreprise) : mesure des résultats réels de chaque campagne
    const camp = row.prospect_id && db.one("SELECT i.campaign_id c FROM campaign_items i WHERE i.prospect_id=? AND i.status='sent' ORDER BY i.id DESC LIMIT 1", row.prospect_id);
    if (camp) F.count(db, 'demo_campagne', `campagne:${camp.c}`);
    if (row.prospect_id && config.trackDemoViews) emit(db, 'demo_vue', { entreprise: row.name, prospect_id: row.prospect_id }, row.id);
  }
  // ---------- point d'entrée ----------
  return async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    let path = url.pathname; let base;
    if (path.startsWith('/static/')) { if (!serveStatic(res, path.slice(8), req)) send(res, 404, 'Introuvable', { 'Content-Type': 'text/plain; charset=utf-8' }); return; }
    // Sous-domaine : garage-x.<ROOT_DOMAIN>/  =>  /s/garage-x/
    const host = String(req.headers.host || '').split(':')[0].toLowerCase();
    const mainHost = new URL(config.baseUrl).hostname;
    let siteSlug = null;
    if (config.rootDomain && host.endsWith('.' + config.rootDomain)) {
      const sub = host.slice(0, -config.rootDomain.length - 1);
      if (sub && !['www', 'app'].includes(sub) && !sub.includes('.')) siteSlug = sub;
    } else if (host && host !== mainHost && host !== config.rootDomain && host !== 'localhost' && host !== '127.0.0.1') {
      siteSlug = tenantByDomain(db, host)?.slug || null; // domaine propre d'une entreprise
    }
    if (siteSlug) { path = `/s/${siteSlug}${path === '/' ? '' : path}`; base = ''; }
    const cookies = parseCookies(req.headers.cookie);
    const session = readSession(db, cookies[SESSION]);
    const qLang = url.searchParams.get('lang');
    const lang = detectLang({ query: qLang, cookie: cookies.lang, accept: req.headers['accept-language'] });
    if (Date.now() - dirCheck.at > 5 * 60e3) { dirCheck.at = Date.now(); try { V.setDirectoryHasSites(publicTenants(db).length > 0); } catch { /* base indisponible */ } }
    const c = { req, res, url, cookies, session, ip: clientIp(req), base, form: {}, raw: '', lang, setLang: (l) => { setLang(l); c.lang = currentLang(); } };
    const extra = [];
    if (!session) { c.pre = cookies[PRE] && /^[\w-]{20,}$/.test(cookies[PRE]) ? cookies[PRE] : randomId(18); if (c.pre !== cookies[PRE]) extra.push(cookie(PRE, c.pre, { maxAge: 86400 })); }
    if (qLang && LANGS[qLang] && qLang !== cookies.lang) extra.push(cookie('lang', qLang, { maxAge: 365 * 86400, httpOnly: false }));
    { const qp = url.searchParams.get('pays'); if (qp && COUNTRIES[qp] && qp !== cookies.pays) extra.push(cookie('pays', qp, { maxAge: 365 * 86400, httpOnly: false })); }
    // Origine du visiteur (premier contact, 90 jours) : sert uniquement à mesurer les canaux d'acquisition, sans pistage tiers
    const newSrc = !siteSlug && method0(req) === 'GET' ? sourceFrom(url, path) : '';
    c.source = cookies.cdp_src && /^[\w:.-]{1,60}$/.test(cookies.cdp_src) ? cookies.cdp_src : newSrc;
    if (newSrc && !cookies.cdp_src) extra.push(cookie('cdp_src', newSrc, { maxAge: 90 * 86400 }));
    if (newSrc && (path === '/' || path.startsWith('/metiers/'))) countVisit(db, newSrc);
    // Entonnoir : visiteurs réels (hors robots et comptes connectés), une fois par jour et par navigateur
    // Les contrôles automatiques (marqueur cdp_audit) ne sont jamais comptés comme visiteurs réels
    c.funnel = !siteSlug && !session && !F.isBot(req) && cookies.cdp_audit !== '1';
    // Visites et pages vues : comptées par la balise /f/vu (navigateur réel), plus à la requête (robots sans cookie)
    // Répartition du trafic des pages publiques : robots déclarés, contrôles internes / comptes connectés (comptés à la requête)
    if (!siteSlug && method0(req) === 'GET' && (path === '/' || /^\/(metiers|territoires|exemple|tarifs|demo|guides|inscription)(\/|$)/.test(path) || path === '/exemples'))
      { if (F.isBot(req)) F.count(db, 'trafic:robot', ''); else if (session || cookies.cdp_audit === '1') F.count(db, 'trafic:interne', ''); }
    if (!siteSlug && method0(req) === 'POST' && path === '/f/vu' && !c.funnel && !F.isBot(req)) c.vu = () => {};
    if (c.funnel && method0(req) === 'POST' && path === '/f/vu') {
      c.vu = () => {
        const f = c.form || {}; const p = String(f.p || '').slice(0, 200);
        // Navigateur piloté par un programme (navigator.webdriver) : jamais compté comme visiteur humain
        if (f.w === '1') { F.count(db, 'trafic:automatise', ''); return; }
        F.count(db, 'trafic:humain', ''); let u; try { u = new URL(p + String(f.s || '').slice(0, 300), config.baseUrl); } catch { return; }
        const today = new Date().toISOString().slice(0, 10); const own = [mainHost, config.rootDomain].filter(Boolean);
        const r = { headers: { ...req.headers, referer: String(f.r || '').slice(0, 300) } };
        if (p === '/inscription') F.count(db, 'page_inscription', F.channelOf(r, u, own));
        { const dm = /^\/demo\/([A-Za-z0-9_-]{8,80})$/.exec(p); if (dm) demoSeen(dm[1]); }
        if (!(p === '/' || /^\/(metiers|territoires|exemple|tarifs|demo|guides)(\/|$)/.test(p) || p === '/exemples')) return;
        F.count(db, 'page:' + (p === '/' ? 'accueil' : p.split('/')[1]), '');
        if (cookies.cdp_v !== today) { F.count(db, 'visite', F.channelOf(r, u, own)); extra.push(cookie('cdp_v', today, { maxAge: 86400 })); }
      };
    }
    { const orig = res.writeHead.bind(res); res.writeHead = (st, h = {}) => { const sc = h['Set-Cookie']; if (extra.length) h['Set-Cookie'] = [...extra, ...(sc ? [].concat(sc) : [])]; return orig(st, h); }; }
    return withLang(lang, async () => {
      { const q = new URLSearchParams(url.search); q.delete('lang'); setQuery(q.toString()); }
    try {
      const method = req.method === 'HEAD' ? 'GET' : req.method;
      let found = null, methodMismatch = false;
      for (const r of routes) { const m = r.re.exec(path); if (!m) continue; if (r.method !== method) { methodMismatch = true; continue; } found = r; c.params = Object.fromEntries(Object.entries(m.groups || {}).map(([k, v]) => [k, decodeURIComponent(v)])); break; }
      if (!found) throw HttpError(methodMismatch ? 405 : 404, methodMismatch ? 'Méthode non autorisée' : 'Page introuvable');
      if (method === 'POST' && !MAINTENANCE_ALLOWED.has(path) && maintenanceOn(db)) { res.setHeader('Retry-After', '300'); throw HttpError(503, 'Maintenance en cours : réessayez dans quelques minutes. Rien n’a été enregistré.'); }
      if (method === 'POST') { c.raw = await readBody(req); c.form = parseForm(c.raw, String(req.headers['content-type'] || '')); }
      await found.handler(c);
    } catch (e) {
      if (res.headersSent) return;
      if (e.redirect) return redirect(res, e.redirect);
      const status = e.status || 500;
      if (status >= 500 && status !== 503) { recordIncident(db, { kind: 'http', severity: 'critical', message: `${req.method} ${path} : ${String(e.message).slice(0, 160)}` }); if (config.env !== 'test') console.error(e); }
      const msg = tr(status >= 500 && status !== 503 && status !== 502 ? 'Une erreur est survenue. Elle a été signalée automatiquement.' : e.message);
      const wantsJson = String(req.headers.accept || '').includes('application/json') || String(req.headers['content-type'] || '').includes('application/json');
      if (wantsJson) json(res, { ok: false, msg }, status); else html(res, V.messagePage(status === 404 ? 'Page introuvable' : 'Oups', msg, ['Accueil', '/']), status);
    }
    });
  };
}
