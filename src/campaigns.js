// Campagnes commerciales : sélection par filtres, aperçu, validation groupée en un clic.
// Une campagne validée n'envoie RIEN : aucun canal d'envoi n'est branché tant que vous ne l'avez pas autorisé.
import { isSuppressed } from './suppression.js';
import { isPlatform } from './potential.js';
import { config } from './config.js';
import { demoTokenFor, displayName } from './prospect.js';
import { optoutLink } from './privacy.js';
import { TEMPLATES } from './templates.js';
import { DEPARTEMENTS, territoryOf } from './france.js';
import { country as countryOf } from './markets.js';
import { sendMail, buildMessage } from './smtp.js';
import { recordIncident } from './incidents.js';
import { sequenceEmail, sequenceSms, callPitch, nextDelayMs, LAST_STEP, SEQUENCE } from './outreach.js';

export const CHANNELS = { email: 'E-mail', sms: 'SMS', appel: 'Appel téléphonique' };
export const MAX_CAMPAIGN = 5000;

// Accroche d'appel selon l'analyse (jamais envoyée : aide pour la personne qui appelle). Formulée sans affirmer ce qui n'est pas vérifié.
const OPENERS = {
  aucun: "Je n'ai pas trouvé de site Internet pour votre entreprise : vos clients ne peuvent pas vous trouver ni réserver en ligne.",
  aucun_probable: "Je n'ai pas trouvé de site Internet à votre nom (à confirmer avec la personne).",
  plateforme: 'Vous êtes présent sur une plateforme ou un réseau social, mais sans site à votre nom.',
  vieillissant: 'Votre site existe, mais il est ancien',
  'récent': 'Votre site est récent'
};
export function callOpener(p) {
  const st = p.site_status || (p.website ? null : 'aucun_probable');
  let f = {}; try { f = JSON.parse(p.site_flags || '{}'); } catch { f = {}; }
  let o = OPENERS[st] || '';
  if (st === 'vieillissant') o += f.reasons?.length ? ` (${f.reasons.join(', ')}).` : '.';
  if (st === 'vieillissant' || st === 'récent') o += `${st === 'récent' ? ' ; ' : ' '}${[!f.booking && 'pas de réservation en ligne', !f.quote && 'pas de formulaire de devis'].filter(Boolean).join(', ') || 'il a déjà l’essentiel : proposer plutôt l’assistant 24 h/24 (Premium)'}.`;
  return o;
}
export function callScript(p, demoUrl) {
  const opener = callOpener(p);
  return `${opener ? `[Accroche, après la présentation : ${opener}] ` : ''}${callPitch(p, { name: displayName(p.name), demoUrl })}`;
}

/** Message personnalisé d'une étape (métier, besoin constaté, liens personnels de démonstration, d'essai et d'opposition). */
export function itemMessage(db, p, channel, step = 0) {
  const token = demoTokenFor(p.siren); const demoUrl = `${config.baseUrl}/demo/${token}`; const stopUrl = optoutLink(db, p.id); const name = displayName(p.name);
  if (channel === 'appel') return { subject: null, text: callScript(p, demoUrl) };
  if (channel === 'sms') return { subject: null, text: sequenceSms(p, { name, demoUrl, stopUrl }) };
  return sequenceEmail(p, { name, demoUrl, token, stopUrl, step });
}

/** Entreprises éligibles : à contacter, coordonnée présente pour le canal, ouvertes, pas déjà dans une campagne. */
function eligibleSql({ channel, depts = [], tpls = [], minScore = 0, minPotential = 0 }) {
  const w = ["p.status='new'", 'p.maps_closed=0', 'p.score>=?', 'p.potential>=?', "NOT EXISTS (SELECT 1 FROM campaign_items i JOIN campaigns c ON c.id=i.campaign_id WHERE i.prospect_id=p.id AND c.status!='canceled' AND (i.status IN ('ready','sent') OR (i.status='skipped' AND COALESCE(i.error,'') NOT LIKE 'site récent déjà en place%')))"];
  const a = [Number(minScore) || 0, Math.max(0, Math.min(100, Number(minPotential) || 0))];
  w.push(channel === 'email' ? 'p.email IS NOT NULL AND p.email_ok=1 AND p.bounced_at IS NULL' : 'p.phone IS NOT NULL'); // e-mail : adresse vérifiée (domaine qui reçoit le courrier), jamais en rebond
  const d = depts.filter((x) => DEPARTEMENTS[x]); if (d.length) { w.push(`p.dept IN (${d.map(() => '?').join(',')})`); a.push(...d); }
  const t = tpls.filter((x) => TEMPLATES[x]); if (t.length) { w.push(`p.tpl IN (${t.map(() => '?').join(',')})`); a.push(...t); }
  return { where: w.join(' AND '), args: a };
}
export function countEligible(db, f) { const q = eligibleSql(f); return db.one(`SELECT COUNT(*) n FROM prospects p WHERE ${q.where}`, ...q.args).n; }

export const OUTREMER = ['971', '972', '973', '974', '976'];
/** Grandes enseignes et réseaux (franchises) : ils ont déjà un site national ; on cible les indépendants. */
export const FRANCHISE = /\b(EWIGO|AVIS|HERTZ|EUROPCAR|SIXT|ADA|RENT ?A ?CAR|CARRIER LOCATION|UCAR|SPEEDY|MIDAS|NORAUTO|FEU VERT|POINT S|EUROMASTER|VULCO|FIRST STOP|AD GARAGE|MOTRIO|EUROREPAR|FRANCK PROVOST|JEAN LOUIS DAVID|MOD'?S HAIR|AU BUREAU|RAPID PARE-?BRISE|ALBAX|DESSANGE|SAINT ALGUE|TCHIP|CAMILLE ALBANE|COIFF ?& ?CO|SPORTIFF|MCDONALD|BURGER KING|KFC|QUICK|DOMINO|SUBWAY|O'?TACOS|BUFFALO GRILL|COURTEPAILLE|DEL ARTE|FLUNCH|LA MIE CALINE|BRIOCHE DOREE|PAUL|CARGLASS|FRANCE PARE-?BRISE|MONDIAL PARE-?BRISE|ORPI|CENTURY 21|LAFORET|GUY HOQUET|ERA IMMOBILIER|STEPHANE PLAZA|SECURITAS|CASINO|CARREFOUR|LECLERC|INTERMARCHE|SUPER U|LIDL|ALDI|FRANPRIX|SPAR)\b/i;
// Adresse qui n'est pas celle de l'entreprise : réseau ou groupe (domaine ou préfixe), plateforme de réservation, service RH
export const NOT_OWN_EMAIL = /^(votre|your)[._-]?(adresse|email|mail|nom)@|@(urssaf|prestashop|districlubmedical|inovie|webador|readymag|wix|wixsite|jimdo|site123|weebly|squarespace|godaddy|ionos|hostinger|o2switch|soprano-restaurant|whatiseat|booshb|vpn-autos|restaurants-niort)\.|(@(ewigo|avis|hertz|europcar|sixt|franckprovost|carrier|aplusglass|mousquetaires|delko|carglass|speedy|norauto|midas|feuvert|euromaster|vulco|pointsfrance|depiltech|saint-algue|saintalgue|tchip|groupe[a-z-]*|booksy|planity|treatwell|kiute|zenchef|thefork|lafourchette|doctolib|resalib)\.)|^(vulco|speedy|midas|norauto)[._-]|^(rh|recrutement|jobs?|candidature)@|^help\.|@(modshair|aubureau[a-z-]*)\.|^rpb[a-z0-9]*@|^(jean\.dupont|john\.doe|exemple|example|test|nom|prenom\.nom)@|-@|@ac-[a-z-]+\.fr$|\.local\.fr$|@(etre-visible|autobernard|agencycar)\.|^(president|presidence|mairie|secretariat)@|@[a-z0-9-]*(mairie|ville-|cc-|agglo|hopital|ch-)[a-z0-9-]*\./i;
// Structures publiques, hospitalières, scolaires et associatives : jamais clientes d'un abonnement commercial
export const PUBLIC_ENTITY = /^(COMMUNE|MAIRIE|VILLE D[EU']|CENTRE HOSPITALIER|CHU|CENTRE COMMUNAL|CCAS|ASSOCIATION|ASS |COLLEGE|LYCEE|ECOLE|SYNDICAT|COMMUNAUTE|DEPARTEMENT|REGION|COLLECTIVITE|ETABLISSEMENT PUBLIC|OFFICE|SERVICE)\b/i;
const FREE_MAIL = /@(gmail|googlemail|hotmail|outlook|live|yahoo|orange|wanadoo|free|sfr|neuf|laposte|icloud|me|aol|gmx|bbox|numericable|msn)\./i;
/**
 * Ciblage (30/11) : n'est présentée ou contactée qu'une entreprise à qui le site ClientDirect Pro apporte quelque chose.
 * Écartées : réservation déjà en ligne, site récent déjà en place, site déclaré mais injoignable. Une entreprise qui a un site
 * (adresse du site connue ou e-mail sur son propre nom de domaine) n'est retenue qu'une fois ce site lu et analysé.
 * Renvoie le motif d'exclusion ; « à vérifier » signifie : attendre l'analyse gratuite du site (siteAuditPass).
 */
const label = (host) => { const parts = String(host || '').toLowerCase().replace(/^www\./, '').split('.'); return parts.length >= 2 ? parts[parts.length - 2] : parts[0] || ''; };
/** Adresse fictive, ou adresse sur un nom de domaine différent du site de l'entreprise (éditeur de site, réseau, autre société). */
export function addressProblem(p) {
  const e = String(p.email || '').toLowerCase().trim();
  if (!e) return null; // pas d'adresse (appels, SMS) : rien à contrôler ici
  if (/%[0-9a-f]{2}|\s|@(domaine|domain|example|exemple|email|mail|votredomaine|monsite)\.(com|fr)$/.test(e)) return 'adresse fictive ou mal formée';
  const dom = e.split('@')[1] || '';
  if (!p.website || FREE_MAIL.test(e)) return null;
  let host = ''; try { host = new URL(/^https?:/i.test(p.website) ? p.website : `https://${p.website}`).hostname; } catch { return null; }
  if (isPlatform(`https://${host}`)) return null;
  return label(dom) && label(host) && label(dom) !== label(host) ? 'adresse sur un autre domaine que le site de l’entreprise' : null;
}
export function siteBlocker(p) {
  const ap = addressProblem(p); if (ap) return ap;
  let f = {}; try { f = JSON.parse(p.site_flags || '{}') || {}; } catch { f = {}; }
  if (f.booking) return 'réservation déjà proposée sur son site';
  if (p.site_status === 'récent' && f.quote) return 'site récent avec demande de devis déjà en place'; // récent sans réservation ni devis : ciblé (directive du 30/11)
  if (p.site_status === 'injoignable') return 'site déclaré mais injoignable';
  const hasSite = (p.website && !isPlatform(/^https?:/i.test(p.website) ? p.website : `https://${p.website}`)) || (/@/.test(p.email || '') && !FREE_MAIL.test(p.email));
  if (hasSite && !p.site_flags) return 'à vérifier';
  return null;
}
export const isFranchise = (p) => FRANCHISE.test(String(p.name || '')) || NOT_OWN_EMAIL.test(String(p.email || '')) || PUBLIC_ENTITY.test(String(p.name || '').trim());
/**
 * Sélection équilibrée : moitié Outre-mer, moitié métropole quand il y a assez de prospects qualifiés (sinon l'autre moitié
 * complète), et métiers alternés (restaurants, coiffeurs, garages, artisans, beauté, commerces…) pour ne pas viser un seul secteur.
 */
export function balanced(rows, size) {
  const byTrade = (list) => { const g = new Map(); for (const p of list) { const k = p.activity || p.tpl; if (!g.has(k)) g.set(k, []); g.get(k).push(p); }
    const out = []; const qs = [...g.values()]; while (qs.some((x) => x.length)) for (const x of qs) if (x.length) out.push(x.shift()); return out; };
  const dom = byTrade(rows.filter((p) => OUTREMER.includes(p.dept))); const met = byTrade(rows.filter((p) => !OUTREMER.includes(p.dept)));
  const half = Math.ceil(size / 2); const d = dom.slice(0, half); const m = met.slice(0, size - d.length); const d2 = d.length + m.length < size ? dom.slice(d.length, d.length + size - d.length - m.length) : [];
  return [...d, ...d2, ...m];
}
export function createCampaign(db, { name, channel, depts = [], tpls = [], minScore = 0, minPotential = 0, size = 500, balance = false }, now = Date.now()) {
  if (!CHANNELS[channel]) throw new Error('Canal inconnu');
  size = Math.max(1, Math.min(MAX_CAMPAIGN, Math.floor(Number(size) || 0)));
  const q = eligibleSql({ channel, depts, tpls, minScore, minPotential });
  // Jamais deux fois la même adresse : ni dans cette campagne, ni déjà présente dans une autre campagne en cours ou passée
  const used = new Set(db.all("SELECT LOWER(i.to_addr) a FROM campaign_items i JOIN campaigns c ON c.id=i.campaign_id WHERE c.status!='canceled' AND c.channel='email' AND i.to_addr IS NOT NULL AND (i.status IN ('ready','sent') OR (i.status='skipped' AND COALESCE(i.error,'') NOT LIKE 'site récent déjà en place%'))").map((r) => r.a)); // un retrait passé (ciblage, vérification) ne bannit pas l'entreprise pour toujours ; jamais deux envois à la même adresse
  const rows0 = db.all(`SELECT p.* FROM prospects p WHERE ${q.where} ORDER BY p.potential DESC, p.score DESC, p.id LIMIT ?`, ...q.args, balance ? 5000 : size * 2).filter((p) => !isSuppressed(db, p))
    .filter((p) => !isFranchise(p) && !siteBlocker(p))
    .filter((p) => { if (channel !== 'email') return true; const k = String(p.email || '').toLowerCase(); if (!k || used.has(k)) return false; used.add(k); return true; });
  const rows = balance ? balanced(rows0, size) : rows0.slice(0, size);
  if (!rows.length) throw new Error('Aucune entreprise ne correspond à ces critères (coordonnées requises pour ce canal).');
  let id;
  db.tx(() => {
    id = Number(db.run("INSERT INTO campaigns(name,channel,filters,size,status,created_at) VALUES(?,?,?,?,'draft',?)", String(name || '').slice(0, 80) || `Campagne ${new Date(now).toLocaleDateString('fr-FR')}`, channel, JSON.stringify({ depts, tpls, minScore }), rows.length, now).lastInsertRowid);
    for (const p of rows) {
      const m = itemMessage(db, p, channel, 0);
      db.run("INSERT INTO campaign_items(campaign_id,prospect_id,to_addr,message,subject,status) VALUES(?,?,?,?,?,'ready')", id, p.id, channel === 'email' ? p.email : p.phone, m.text, m.subject);
    }
  });
  return id;
}
export function campaignDetail(db, id) {
  const c = db.one('SELECT * FROM campaigns WHERE id=?', id); if (!c) return null;
  return {
    ...c, filters: JSON.parse(c.filters || '{}'),
    byDept: db.all('SELECT p.dept, COUNT(*) n FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=? GROUP BY p.dept ORDER BY n DESC', id),
    byTpl: db.all('SELECT p.tpl, COUNT(*) n FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=? GROUP BY p.tpl ORDER BY n DESC', id),
    // Échantillon réparti sur toute la campagne, pour relire avant de valider
    sample: db.all('SELECT i.*, p.name, p.city, p.dept FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=? ORDER BY (i.id * 7919) % 1000 LIMIT 5', id),
    funnel: campaignFunnel(db, id),
    // Séquence complète (premier message et relances) pour une entreprise de l'échantillon
    sequence: c.channel === 'email' ? (() => { const it = db.one('SELECT prospect_id FROM campaign_items WHERE campaign_id=? ORDER BY id LIMIT 1', id); const p = it && db.one('SELECT * FROM prospects WHERE id=?', it.prospect_id); return p ? SEQUENCE.map((s) => ({ ...s, ...itemMessage(db, p, 'email', s.step), name: p.name })) : []; })() : [],
    optedOut: db.one("SELECT COUNT(*) n FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=? AND p.status='optout'", id).n
  };
}
export function approveCampaign(db, id, now = Date.now()) {
  // Les entreprises qui se sont opposées entre-temps sont retirées au moment de la validation
  db.run("UPDATE campaign_items SET status='skipped' WHERE campaign_id=? AND prospect_id IN (SELECT id FROM prospects WHERE status='optout')", id);
  return Number(db.run("UPDATE campaigns SET status='approved', approved_at=? WHERE id=? AND status='draft'", now, id).changes);
}
export function cancelCampaign(db, id) { return Number(db.run("UPDATE campaigns SET status='canceled' WHERE id=? AND status='draft'", id).changes); }

/** Heure locale du prospect (métropole ou Outre-mer) : envoi en semaine, de 9 h à 18 h, uniquement. */
function businessHours(p, now) {
  const tz = countryOf(territoryOf(p.postal)).tz || 'Europe/Paris';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', hour: 'numeric', hour12: false }).formatToParts(new Date(now)).map((x) => [x.type, x.value]));
  const h = Number(parts.hour) % 24; return !['Sat', 'Sun'].includes(parts.weekday) && h >= 9 && h < 18;
}
/** Les campagnes de prospection ne passent JAMAIS par Brevo (règles anti-spam de Brevo : contacts sans consentement
 * interdits ; un blocage du compte toucherait aussi les e-mails transactionnels et les autres projets du compte). */
export const brevoRelay = (host) => /(^|\.)brevo\.com$|sendinblue/i.test(String(host || ''));
export function sendingReady() { const s = config.smtp; return config.campaignSending && !!(s.host && s.user && s.pass && s.from) && !brevoRelay(s.host); }
export function sentToday(db, now = Date.now()) { const d0 = now - (now % 864e5); return db.one('SELECT COUNT(*) n FROM campaign_sends WHERE sent_at>=?', d0).n + db.one("SELECT COUNT(*) n FROM partner_outreach WHERE status='sent' AND sent_at>=?", d0).n; }
/**
 * Plafond quotidien progressif (directive du propriétaire du 30/11) : départ à CAMPAIGN_DAILY_MAX (40), +10 par jour tant que
 * la délivrabilité est bonne (rebonds < 3 % et oppositions < 2 % sur 7 jours) et que le plafond de la veille a servi,
 * jusqu'à CAMPAIGN_DAILY_CEILING (150). Rebonds > 5 % ou oppositions > 3 % : retour immédiat au plafond de départ.
 * Recalculé une fois par jour ; l'historique est journalisé.
 */
export function dailyCap(db, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  const st = (() => { try { return JSON.parse(db.one("SELECT v FROM meta WHERE k='campaign_cap'")?.v || 'null'); } catch { return null; } })();
  const floor = config.campaignDailyMax, ceil = Math.max(floor, config.campaignDailyCeiling);
  const prudentCap = Math.max(20, Math.floor(floor / 2));
  // Déjà calculé aujourd'hui : réutilisé, sauf si la délivrabilité s'est dégradée depuis (contrôle à chaque passage, pas seulement à minuit)
  if (st?.day === day && (st.prudent || st.cap >= floor)) { if (st.prudent || !deliverability(db, now).bad) return st.cap; }
  const prev = st?.cap || floor; const w0 = now - 7 * 864e5; const y0 = now - (now % 864e5) - 864e5;
  const sends7 = db.one('SELECT COUNT(*) n FROM campaign_sends WHERE sent_at>=?', w0).n;
  const bounces7 = db.one('SELECT COUNT(*) n FROM prospects WHERE bounced_at>=?', w0).n;
  const optouts7 = db.one("SELECT COUNT(*) n FROM contacts WHERE outcome='opposition' AND created_at>=?", w0).n;
  const sentYesterday = db.one('SELECT COUNT(*) n FROM campaign_sends WHERE sent_at>=? AND sent_at<?', y0, y0 + 864e5).n + db.one("SELECT COUNT(*) n FROM partner_outreach WHERE status='sent' AND sent_at>=? AND sent_at<?", y0, y0 + 864e5).n;
  const br = sends7 ? bounces7 / sends7 : 0, orr = sends7 ? optouts7 / sends7 : 0;
  let cap = prev; let why = 'inchangé';
  let prudent = false;
  // Délivrabilité dégradée : le plafond de départ (60) ne suffit pas à protéger la boîte d'envoi. Mode prudent : moitié du plafond
  // de départ, et premiers messages réservés aux adresses les plus sûres (voir sendNext), tant que les rebonds dépassent 5 %.
  if (sends7 >= 50 && (br > 0.05 || orr > 0.03)) { prudent = true; cap = prudentCap; why = `mode prudent : rebonds ${(br * 100).toFixed(1)} %, oppositions ${(orr * 100).toFixed(1)} % sur 7 jours (seuils 5 % et 3 %)`; if (!st?.prudent || st.day !== day) recordIncident(db, { kind: 'campagne', severity: 'warning', message: `Plafond d'envoi ramené à ${cap} par jour : ${why}` }); }
  else if (st?.prudent) { cap = floor; why = 'délivrabilité revenue sous les seuils : retour au plafond de départ'; }
  else if (br < 0.03 && orr < 0.02 && sentYesterday >= Math.floor(prev * 0.8)) { cap = Math.min(ceil, prev + 20); why = cap > prev ? 'délivrabilité bonne et plafond utilisé : +20' : 'plafond maximal atteint'; }
  else why = sentYesterday < Math.floor(prev * 0.8) ? 'plafond de la veille non utilisé : pas de hausse' : 'rebonds ou oppositions au-dessus du seuil de hausse';
  cap = prudent ? prudentCap : Math.max(floor, Math.min(ceil, cap));
  db.run("INSERT INTO meta(k,v) VALUES('campaign_cap',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", JSON.stringify({ day, cap, why, prudent, sends7, bounces7, optouts7, sentYesterday }));
  console.log(`Plafond d'envoi du jour : ${cap} (${why} ; 7 j : ${sends7} envois, ${bounces7} rebonds, ${optouts7} oppositions ; veille : ${sentYesterday})`);
  return cap;
}
/** Taux de rebonds et d'oppositions sur 7 jours (au moins 50 envois pour conclure). */
export function deliverability(db, now = Date.now()) {
  const w0 = now - 7 * 864e5;
  const sends = db.one('SELECT COUNT(*) n FROM campaign_sends WHERE sent_at>=?', w0).n;
  const bounces = db.one('SELECT COUNT(*) n FROM prospects WHERE bounced_at>=?', w0).n;
  const optouts = db.one("SELECT COUNT(*) n FROM contacts WHERE outcome='opposition' AND created_at>=?", w0).n;
  const br = sends ? bounces / sends : 0, orr = sends ? optouts / sends : 0;
  return { sends, bounces, optouts, br, orr, bad: sends >= 50 && (br > 0.05 || orr > 0.03) };
}
/** Boîtes de fournisseurs d'accès : souvent recopiées d'anciens annuaires et abandonnées (3 des 4 rebonds de novembre). */
export const ISP_MAIL = /@(orange|wanadoo|bbox|free|sfr|neuf|club-internet|aliceadsl|numericable|laposte|voila|cegetel|noos|9online|libertysurf|tiscali)\.(fr|net)$/i;
/** Espacement adapté au plafond : 8 min à 40 envois par jour, jusqu'à 5 min au plafond maximal (fenêtre de 9 h à 18 h dans 4 fuseaux). */
export const gapMinutes = (cap) => Math.min(config.campaignGapMin, Math.max(5, Math.floor(900 / Math.max(1, cap))));
/** Une relance s'arrête dès que l'entreprise a répondu, s'est opposée, s'est inscrite, a refusé ou si l'adresse est invalide. */
const FOLLOWUP_OK = "p.status IN ('contacted','demo') AND p.replied_at IS NULL AND p.bounced_at IS NULL AND NOT EXISTS (SELECT 1 FROM tenants t WHERE t.prospect_id=p.id AND t.status!='demo')";
/**
 * Envoie AU PLUS UN e-mail par passage, espacés d'au moins CAMPAIGN_GAP_MIN minutes, sous le plafond quotidien,
 * uniquement depuis des campagnes e-mail validées, jamais à une entreprise qui s'est opposée.
 * Les relances dues (J+4 puis J+10) passent avant les premiers messages ; 3 messages au plus par entreprise.
 */
export async function sendNext(db, { now = Date.now(), send = sendMail } = {}) {
  if (!sendingReady()) return { skipped: 'envoi désactivé' };
  const cap = dailyCap(db, now); if (sentToday(db, now) >= cap) return { skipped: 'plafond quotidien' };
  const last = Number(db.one("SELECT v FROM meta WHERE k='campaign_last_send'")?.v || 0);
  if (now - last < gapMinutes(cap) * 60e3) return { skipped: 'espacement' };
  const base = "SELECT i.*, p.name, p.postal, p.siren, p.status pstatus FROM campaign_items i JOIN campaigns c ON c.id=i.campaign_id JOIN prospects p ON p.id=i.prospect_id WHERE c.status='approved' AND c.channel='email'";
  // Relances qui ne sont plus d'actualité : arrêtées définitivement
  db.run(`UPDATE campaign_items SET next_at=NULL WHERE status='sent' AND next_at IS NOT NULL AND prospect_id IN (SELECT p.id FROM prospects p WHERE NOT (${FOLLOWUP_OK}))`);
  const due = db.all(`${base} AND i.status='sent' AND i.next_at IS NOT NULL AND i.next_at<=? AND ${FOLLOWUP_OK} ORDER BY i.next_at LIMIT 50`, now).map((x) => ({ ...x, follow: true }));
  // Équilibre 50 % métropole / 50 % Outre-mer (directive du 30/11) : le groupe en retard sur l'ensemble des envois passe en premier
  const dom = (postal) => /^97[1-6]/.test(String(postal || ''));
  const sentBy = db.all("SELECT p.postal FROM campaign_sends s JOIN campaign_items i ON i.id=s.item_id JOIN prospects p ON p.id=i.prospect_id WHERE s.step=0");
  const domSent = sentBy.filter((r) => dom(r.postal)).length; const favorDom = domSent * 2 <= sentBy.length; // à égalité, l'Outre-mer (Guyane prioritaire) passe d'abord
  const fresh = db.all(`${base} AND i.status='ready' ORDER BY c.approved_at, i.id LIMIT 200`).sort((a, b) => (favorDom ? Number(dom(b.postal)) - Number(dom(a.postal)) : Number(dom(a.postal)) - Number(dom(b.postal))));
  const prudent = !!JSON.parse(db.one("SELECT v FROM meta WHERE k='campaign_cap'")?.v || '{}').prudent;
  for (const it of [...due, ...fresh]) {
    // Mode prudent : premiers messages aux boîtes de fournisseurs d'accès reportés (pas retirés) jusqu'au retour d'une bonne délivrabilité
    if (prudent && !it.follow && ISP_MAIL.test(it.to_addr || '')) continue;
    if (it.pstatus === 'optout' || isSuppressed(db, { siren: it.siren, email: it.to_addr })) { db.run(`UPDATE campaign_items SET ${it.follow ? 'next_at=NULL' : "status='skipped'"}, error='opposition' WHERE id=?`, it.id); continue; }
    if (!businessHours(it, now)) continue;
    const step = it.follow ? it.step + 1 : 0;
    const p = db.one('SELECT * FROM prospects WHERE id=?', it.prospect_id);
    // Contrôle du ciblage juste avant le premier envoi : jamais d'e-mail à une entreprise qui a déjà ce que nous proposons
    const why = it.follow ? null : siteBlocker(p);
    if (why === 'à vérifier') continue; // le site sera lu par l'analyse gratuite horaire, puis l'envoi reprendra
    if (why) { db.run("UPDATE campaign_items SET status='skipped', error=? WHERE id=?", `${why} (contrôle avant envoi)`, it.id); continue; }
    // Message validé qui affirme l'absence de site alors que l'analyse en a trouvé un : jamais envoyé (affirmation devenue fausse)
    if (!it.follow && p.site_flags && ['vieillissant', 'récent'].includes(p.site_status) && /identifier un site Internet|pas trouvé de site Internet/.test(it.message || '')) { db.run("UPDATE campaign_items SET status='skipped', error='site trouvé après validation : message à réécrire (contrôle avant envoi)' WHERE id=?", it.id); continue; }
    const m = step === 0 && it.subject ? { subject: it.subject, text: it.message } : itemMessage(db, p, 'email', step);
    db.run("INSERT INTO meta(k,v) VALUES('campaign_last_send',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", String(now));
    const stop = (/\/stop\/[A-Za-z0-9_-]+/.exec(m.text) || [''])[0];
    const data = buildMessage({ from: config.smtp.from, fromName: config.smtp.fromName, to: it.to_addr, subject: m.subject || `Un exemple de site pour ${displayName(it.name)}`, text: m.text, unsubscribeUrl: stop ? config.baseUrl + stop : null });
    try {
      await send({ ...config.smtp, to: it.to_addr, data });
      const next = step < LAST_STEP ? now + nextDelayMs(step) : null;
      db.run(`UPDATE campaign_items SET status='sent', step=?, next_at=?${step === 0 ? ', sent_at=?' : ''} WHERE id=?`, ...(step === 0 ? [step, next, now, it.id] : [step, next, it.id]));
      db.run('INSERT INTO campaign_sends(item_id,step,sent_at) VALUES(?,?,?)', it.id, step, now);
      db.run("UPDATE prospects SET status=CASE WHEN status='new' THEN 'contacted' ELSE status END, last_contact_at=? WHERE id=?", now, it.prospect_id);
      return { sent: it.id, step };
    } catch (e) {
      // Erreur passagère (délai dépassé, serveur occupé 4xx, coupure) : le message validé reste à envoyer, il sera retenté.
      // Seul un refus définitif (5xx) retire l'adresse.
      if (!/^SMTP 5/.test(e.message)) { db.run('UPDATE campaign_items SET error=? WHERE id=?', `nouvel essai prévu : ${String(e.message).slice(0, 150)}`, it.id); recordIncident(db, { kind: 'campagne', severity: 'info', message: `Envoi reporté (erreur passagère) : ${String(e.message).slice(0, 140)}` }); return { error: e.message, retry: true }; }
      db.run(`UPDATE campaign_items SET ${it.follow ? 'next_at=NULL' : "status='skipped'"}, error=? WHERE id=?`, String(e.message).slice(0, 200), it.id);
      if (/^SMTP 55[0-3]/.test(e.message)) db.run('UPDATE prospects SET bounced_at=? WHERE id=?', now, it.prospect_id);
      recordIncident(db, { kind: 'campagne', severity: /^SMTP 5|auth/i.test(e.message) ? 'warning' : 'info', message: `Envoi refusé : ${String(e.message).slice(0, 140)}` });
      return { error: e.message };
    }
  }
  return { skipped: 'rien à envoyer à cette heure' };
}

/** Suivi des conversions d'une campagne : envois par étape, démonstrations ouvertes, réponses, inscriptions, paiements, oppositions. */
export function campaignFunnel(db, id) {
  const steps = Object.fromEntries(SEQUENCE.map((s) => [s.step, db.one('SELECT COUNT(*) n FROM campaign_sends s JOIN campaign_items i ON i.id=s.item_id WHERE i.campaign_id=? AND s.step=?', id, s.step).n]));
  const q = (w) => db.one(`SELECT COUNT(*) n FROM campaign_items i JOIN prospects p ON p.id=i.prospect_id WHERE i.campaign_id=? AND i.status='sent' AND ${w}`, id).n;
  const contacted = q('1');
  const r = {
    contacted, steps,
    demoOpened: q("(p.demo_views>0 OR p.status IN ('demo','converted') OR EXISTS (SELECT 1 FROM tenants t WHERE t.prospect_id=p.id))"),
    replied: q('p.replied_at IS NOT NULL'),
    signups: q("EXISTS (SELECT 1 FROM tenants t WHERE t.prospect_id=p.id AND t.status!='demo')"),
    paying: q("EXISTS (SELECT 1 FROM tenants t WHERE t.prospect_id=p.id AND t.status IN ('active','past_due'))"),
    optout: q("p.status='optout'"), bounced: q('p.bounced_at IS NOT NULL'), lost: q("p.status='lost'"),
    pendingFollowups: db.one("SELECT COUNT(*) n FROM campaign_items WHERE campaign_id=? AND status='sent' AND next_at IS NOT NULL", id).n,
    waiting: db.one("SELECT COUNT(*) n FROM campaign_items WHERE campaign_id=? AND status='ready'", id).n
  };
  const pct = (a) => (contacted ? Math.round((a / contacted) * 1000) / 10 : 0);
  r.rates = { demo: pct(r.demoOpened), reply: pct(r.replied), signup: pct(r.signups), paying: pct(r.paying), optout: pct(r.optout) };
  return r;
}

/** Préfixe des campagnes préparées automatiquement (régénérées chaque jour tant qu'elles ne sont pas validées). */
export const AUTO_PREFIX = 'Préparée automatiquement';
/**
 * Prépare les campagnes en brouillon, sans jamais les valider ni les envoyer : e-mail (potentiel ≥ 50) et appels (potentiel ≥ 75).
 * Les brouillons automatiques encore non validés sont recréés à chaque passage : prospects à jour, opposition respectée,
 * liens de démonstration construits sur l'adresse actuelle du site (ex. après le passage au nom de domaine définitif).
 * Une campagne validée par l'administrateur n'est jamais modifiée.
 */
export function prepareDrafts(db, now = Date.now()) {
  // Une entreprise n'est que dans une campagne à la fois : l'e-mail d'abord (envoi et relances automatiques),
  // les appels pour les entreprises de potentiel A joignables seulement par téléphone
  const plans = [
    { channel: 'email', minPotential: 0, size: 300, balance: true, label: 'e-mails, métropole et Outre-mer' },
    { channel: 'appel', minPotential: 75, size: 300, label: 'appels, potentiel A' }
  ];
  const out = {};
  db.run("UPDATE campaigns SET status='canceled' WHERE status='draft' AND name LIKE ?", `${AUTO_PREFIX}%`);
  for (const p of plans) {
    try {
      const id = createCampaign(db, { name: `${AUTO_PREFIX} : ${p.label} (${new Date(now).toISOString().slice(0, 10)})`, channel: p.channel, minPotential: p.minPotential, size: p.size, balance: p.balance }, now);
      out[p.channel] = { brouillon: id, entreprises: db.one('SELECT COUNT(*) n FROM campaign_items WHERE campaign_id=?', id).n };
    } catch (e) { out[p.channel] = { aucune: e.message }; }
  }
  return out;
}

/** Textes des campagnes non encore validées remis à jour avec les modèles actuels (mêmes destinataires, mêmes liens). */
export function refreshDraftTexts(db) {
  let n = 0;
  for (const it of db.all("SELECT i.id, i.prospect_id, c.channel FROM campaign_items i JOIN campaigns c ON c.id=i.campaign_id WHERE c.status='draft' AND i.status='ready'")) {
    const p = db.one('SELECT * FROM prospects WHERE id=?', it.prospect_id); if (!p) continue;
    const m = itemMessage(db, p, it.channel, 0); db.run('UPDATE campaign_items SET message=?, subject=? WHERE id=?', m.text, m.subject, it.id); n++;
  }
  return n;
}
/** Doublons d'adresse entre campagnes en cours ou passées (doit rester à 0). */
export function duplicateAddresses(db) {
  return db.all("SELECT LOWER(i.to_addr) a, COUNT(DISTINCT i.prospect_id) n FROM campaign_items i JOIN campaigns c ON c.id=i.campaign_id WHERE c.status!='canceled' AND c.channel='email' AND i.to_addr IS NOT NULL GROUP BY LOWER(i.to_addr) HAVING n>1").length;
}

/** Contrôle d'une adresse juste avant l'envoi : format, adresse non automatique, domaine doté d'un serveur de messagerie (MX). */
export async function mxCheck(email, resolveMx = null) {
  const e = String(email || '').trim().toLowerCase();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(e)) return 'format invalide';
  if (/^(no-?reply|ne-?pas-?repondre|donotreply|mailer-daemon|postmaster)@/.test(e)) return 'adresse automatique';
  const mx = resolveMx || (async (d) => new (await import('node:dns')).promises.Resolver({ timeout: 4000, tries: 2 }).resolveMx(d));
  return mx(e.split('@')[1]).then((l) => (Array.isArray(l) && l.some((x) => x && x.exchange && x.exchange !== '.') ? 'ok' : 'aucun serveur de messagerie'), (err) => (/ENOTFOUND|ENODATA|NXDOMAIN/.test(String(err.code)) ? 'domaine sans messagerie' : 'indéterminé'));
}
/**
 * Messages aux partenaires validés par l'administrateur (un seul message, aucune relance). Ils passent APRÈS les campagnes
 * de prospection validées (plus aucun premier message prêt), sous le même plafond quotidien, le même espacement et les
 * mêmes heures ouvrées (heure locale du territoire du destinataire). Adresse recontrôlée juste avant l'envoi.
 */
export async function sendPartnerNext(db, { now = Date.now(), send = sendMail, resolveMx = null, libre = false } = {}) {
  if (!sendingReady()) return { skipped: 'envoi désactivé' };
  const cap = dailyCap(db, now); if (sentToday(db, now) >= cap) return { skipped: 'plafond quotidien' };
  const last = Number(db.one("SELECT v FROM meta WHERE k='campaign_last_send'")?.v || 0);
  if (now - last < gapMinutes(cap) * 60e3) return { skipped: 'espacement' };
  // Un envoi sur trois au plus pour les partenaires tant que des campagnes de prospection attendent : ni l'un ni l'autre n'est repoussé indéfiniment
  const d0 = now - (now % 864e5); const pToday = db.one("SELECT COUNT(*) n FROM partner_outreach WHERE status='sent' AND sent_at>=?", d0).n;
  // libre : aucun message de prospection n'est envoyable à cette heure (heures locales, sites en cours de vérification) : le créneau ne reste pas vide
  if (!libre && db.one("SELECT 1 FROM campaign_items i JOIN campaigns c ON c.id=i.campaign_id WHERE c.status='approved' AND c.channel='email' AND i.status='ready' LIMIT 1") && (pToday + 1) * 3 > sentToday(db, now) + 1) return { skipped: 'part des partenaires atteinte pour le moment' };
  for (const it of db.all("SELECT * FROM partner_outreach WHERE status='ready' AND not_before<=? ORDER BY pertinence DESC, id LIMIT 60", now)) {
    if (isSuppressed(db, { email: it.email })) { db.run("UPDATE partner_outreach SET status='skipped', error='opposition' WHERE id=?", it.id); continue; }
    if (!businessHours({ postal: it.postal }, now)) continue;
    const v = await mxCheck(it.email, resolveMx);
    if (v === 'indéterminé') continue; // panne DNS passagère : nouvel essai au passage suivant
    if (v !== 'ok') { db.run("UPDATE partner_outreach SET status='skipped', error=? WHERE id=?", `vérification avant envoi : ${v}`, it.id); continue; }
    db.run("INSERT INTO meta(k,v) VALUES('campaign_last_send',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", String(now));
    const data = buildMessage({ from: config.smtp.from, fromName: config.smtp.fromName, to: it.email, subject: it.subject, text: it.message });
    try { await send({ ...config.smtp, to: it.email, data }); db.run("UPDATE partner_outreach SET status='sent', sent_at=? WHERE id=?", now, it.id); return { partenaire: it.id }; }
    catch (e) { db.run("UPDATE partner_outreach SET status='skipped', error=? WHERE id=?", String(e.message).slice(0, 200), it.id); recordIncident(db, { kind: 'campagne', severity: 'info', message: `Envoi partenaire refusé : ${String(e.message).slice(0, 140)}` }); return { error: e.message }; }
  }
  return { skipped: 'aucun message partenaire à cette heure' };
}
