// Vitrine des sites (photos, atouts, avis, itinéraire, réseaux), page d'avis, affiche QR code et démarrage guidé de l'espace pro.
import { esc, nowIn } from './util.js';
import { t, fmtDay, fmtDate, dayName, fmtTime } from './i18n.js';
import { reviewToken } from './vitrine.js';

const ic = (d) => `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const I = {
  check: ic('<path d="M20 6 9 17l-5-5"/>'), star: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8L12 17.8 5.8 21l1.2-6.8-5-4.9 6.9-1z"/></svg>',
  map: ic('<path d="M12 21s-7-6.2-7-11a7 7 0 1 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>'), clock: ic('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  fb: ic('<path d="M15 3h-2a4 4 0 0 0-4 4v3H7v4h2v7h4v-7h3l1-4h-4V7a1 1 0 0 1 1-1h2z"/>'), ig: ic('<rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><path d="M17.5 6.5h.01"/>'),
  tk: ic('<path d="M14 3v11.5a3.5 3.5 0 1 1-3.5-3.5"/><path d="M14 3c.5 2.5 2.5 4.5 5 5"/>'), cal: ic('<rect x="3" y="4" width="18" height="17" rx="2"/><path d="M3 9h18M8 2v4M16 2v4"/>'),
  touch: ic('<path d="M9 11V5a2 2 0 1 1 4 0v6"/><path d="M13 9a2 2 0 1 1 4 0v3"/><path d="M17 11a2 2 0 1 1 4 0v4a7 7 0 0 1-7 7h-1a7 7 0 0 1-6-3.4L4.3 15a2 2 0 0 1 3.4-2.1L9 15"/>'), ok: ic('<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>'),
  share: ic('<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.6 13.5 6.8 4M15.4 6.5l-6.8 4"/>'), print: ic('<path d="M6 9V2h12v7M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/>')
};
const stars = (n) => `<span class="stars" aria-label="${t('{n} sur 5', { n: String(n).replace('.', ',') })}">${[1, 2, 3, 4, 5].map((i) => `<i class="${i <= Math.round(n) ? 'on' : ''}">${I.star}</i>`).join('')}</span>`;
const avg = (n) => String(n).replace('.', ',');

// Avis d'exemple : uniquement sur les sites d'exemple, présentés comme fictifs (bandeau « Site d'exemple fictif »)
const EXAMPLE_REVIEWS = [['Sandra', 5, 'Réservation en deux minutes, accueil au top. Je recommande !'], ['Marc', 5, 'Très pratique de pouvoir réserver le soir. Travail sérieux et prix clairs.'], ['Nadia', 4, 'Réponse rapide à ma demande de devis. Je reviendrai.']];

/** Ouvert maintenant ? D'après les horaires et le fuseau de l'entreprise. */
export function openNow(tn, at = new Date()) {
  const n = nowIn(tn.tz, at); const h = tn.hours[n.dow];
  const toM = (s) => { const [a, b] = String(s).split(':').map(Number); return a * 60 + b; };
  if (h && n.min >= toM(h[0]) && n.min < toM(h[1])) return { open: true, label: t('Ouvert · ferme à {h}', { h: fmtTime(h[1]) }) };
  for (let k = 0; k < 7; k++) { const d = (n.dow + k) % 7; const hh = tn.hours[d]; if (!hh) continue; if (k === 0 && n.min >= toM(hh[0])) continue; return { open: false, label: k === 0 ? t('Fermé · ouvre à {h}', { h: fmtTime(hh[0]) }) : k === 1 ? t('Fermé · ouvre demain à {h}', { h: fmtTime(hh[0]) }) : t('Fermé · ouvre {d} à {h}', { d: dayName(d).toLowerCase(), h: fmtTime(hh[0]) }) }; }
  return { open: false, label: t('Fermé') };
}

/** Éléments de vitrine du site public. mode : live, demo (prospect réel, rien d'inventé) ou example (site fictif). */
export function vitrineParts(tn, { base, mode, vitrine }) {
  const v = vitrine || { extras: { atouts: [], about: '' }, media: { logo: null, cover: null, gallery: [] }, reviews: [], rstats: { n: 0, avg: 0 } };
  const m = v.media; const src = (x) => `${esc(base)}/m/${x.id}`;
  const reviews = mode === 'example' ? EXAMPLE_REVIEWS.map(([name, rating, comment]) => ({ name, rating, comment: t(comment) })) : v.reviews;
  const rs = mode === 'example' ? { n: 3, avg: 4.7 } : v.rstats;
  const on = openNow(tn);
  const heroStyle = m.cover ? ` style="--cover:url('${src(m.cover)}')"` : '';
  const logo = m.logo ? `<img class="site-logo" src="${src(m.logo)}" alt="${esc(tn.name)}" width="72" height="72">` : '';
  const badges = `<div class="badges">${rs.n ? `<a class="badge" href="#avis">${stars(rs.avg)} <b>${avg(rs.avg)}</b> · ${t('{n} avis', { n: rs.n })}</a>` : ''}<span class="badge ${on.open ? 'open' : 'closed'}">${I.clock} ${esc(on.label)}</span><span class="badge">${I.cal} ${t('Réservation en ligne 24 h/24')}</span></div>`;
  const atouts = v.extras.atouts?.length ? `<section class="band"><div class="wrap"><h2>${t('Pourquoi nous choisir')}</h2><div class="atouts">${v.extras.atouts.map((a) => `<div class="atout"><span class="ai">${I.check}</span><div><h3>${esc(a.t)}</h3>${a.d ? `<p class="muted">${esc(a.d)}</p>` : ''}</div></div>`).join('')}</div></div></section>` : '';
  const about = v.extras.about ? `<section class="band alt"><div class="wrap narrow"><h2>${t('À propos')}</h2>${esc(v.extras.about).split(/\n+/).map((p) => `<p>${p}</p>`).join('')}</div></section>` : '';
  const gallery = m.gallery.length ? `<section class="band"><div class="wrap"><h2>${t('En images')}</h2><div class="gallery">${m.gallery.map((g) => `<a href="${src(g)}" target="_blank" rel="noopener"><img src="${src(g)}" alt="${esc(tn.name)}" loading="lazy" decoding="async"></a>`).join('')}</div></div></section>` : '';
  const how = `<section class="band how"><div class="wrap"><h2>${t('Comment ça marche')}</h2><ol class="hsteps"><li><span>${I.touch}</span><b>${t('Choisissez')}</b><p class="muted">${t('Votre prestation, en un coup d’œil, avec la durée.')}</p></li><li><span>${I.cal}</span><b>${t('Réservez')}</b><p class="muted">${t('Le jour et l’heure qui vous arrangent, même le soir ou le dimanche.')}</p></li><li><span>${I.ok}</span><b>${t('C’est confirmé')}</b><p class="muted">${t('Vous recevez la confirmation, et un lien pour annuler si besoin.')}</p></li></ol></div></section>`;
  const revs = reviews.length ? `<section class="band alt" id="avis"><div class="wrap"><div class="rev-head"><h2>${t('Avis clients')}</h2><p>${stars(rs.avg)} <b>${avg(rs.avg)}/5</b> · ${t('{n} avis', { n: rs.n })}${mode === 'live' ? ` · <span class="muted small">${t('avis laissés après un rendez-vous')}</span>` : ''}</p></div><div class="reviews">${reviews.map((r) => `<figure class="rev">${stars(r.rating)}${r.comment ? `<blockquote>${esc(r.comment)}</blockquote>` : ''}<figcaption>${esc(r.name)}${r.created_at ? ` · <span class="muted">${esc(fmtDate(r.created_at))}</span>` : ''}</figcaption></figure>`).join('')}</div></div></section>` : '';
  const q = [tn.name, tn.address || '', tn.city || ''].filter(Boolean).join(', ');
  const route = tn.address || tn.city ? `<p><a class="btn sm ghost" href="https://www.google.com/maps/search/?api=1&amp;query=${encodeURIComponent(q)}" target="_blank" rel="noopener">${I.map} ${t('Itinéraire')}</a></p>` : '';
  const soc = [['facebook', 'Facebook', I.fb], ['instagram', 'Instagram', I.ig], ['tiktok', 'TikTok', I.tk]].filter(([k]) => v.extras[k]);
  const social = soc.length ? `<p class="social">${soc.map(([k, l, i]) => `<a href="${esc(v.extras[k])}" target="_blank" rel="noopener" aria-label="${l}">${i}<span>${l}</span></a>`).join('')}</p>` : '';
  return { heroStyle, heroClass: m.cover ? ' has-cover' : '', logo, badges, atouts, about, gallery, how, revs, route, social };
}

/** Page publique où le client laisse son avis (lien signé reçu après le rendez-vous). */
export function reviewPage(tn, { token = '', appt = null, done = false, thanks = false, error = '', base = '' }, layout) {
  const head = '<meta name="robots" content="noindex">';
  if (thanks || done) return layout(tn.name, `<main class="auth rv"><h1>${t('Merci pour votre avis !')}</h1><p>${t('Il aide d’autres clients à choisir {n}.', { n: esc(tn.name) })}</p><p><a class="btn" href="${esc(base || '/')}">${t('Retour au site')}</a></p></main>`, { brand: tn.color, head });
  return layout(t('Votre avis sur {n}', { n: tn.name }), `<main class="auth rv"><h1>${t('Votre avis sur {n}', { n: esc(tn.name) })}</h1><p class="muted">${esc(appt.service_name)} · ${esc(fmtDay(appt.date))}</p>${error ? `<div class="flash err" role="alert">${esc(error)}</div>` : ''}
  <form method="post" action="${esc(base)}/avis/${esc(token)}"><fieldset class="rate"><legend>${t('Votre note')}</legend>${[5, 4, 3, 2, 1].map((n) => `<input type="radio" id="r${n}" name="rating" value="${n}" ${n === 5 ? 'checked' : ''}><label for="r${n}" title="${n}/5">${I.star}<span class="sr">${n}/5</span></label>`).join('')}</fieldset>
  <label for="rv-name">${t('Votre prénom (affiché avec l’avis)')}</label><input id="rv-name" name="name" maxlength="40" value="${esc(String(appt.customer_name || '').split(/\s+/)[0])}">
  <label for="rv-c">${t('Votre commentaire (facultatif)')}</label><textarea id="rv-c" name="comment" maxlength="600" placeholder="${t('Accueil, qualité, ponctualité…')}"></textarea>
  <button class="btn wide" type="submit">${t('Publier mon avis')}</button><p class="note">${t('Votre avis est publié sur le site de {n} avec votre prénom uniquement.', { n: esc(tn.name) })}</p></form></main>`, { brand: tn.color, head });
}

/** Affiche A4 à imprimer : QR code du site, pour la vitrine, le comptoir ou le véhicule. */
export function proPoster(tn, { url, qr, logo }, layout) {
  const disp = url.replace(/^https?:\/\//, '').replace(/\/$/, '');
  return layout(t('Affiche à imprimer'), `<div class="poster-tools noprint"><a class="btn sm ghost" href="/pro">← ${t('Retour')}</a><button type="button" class="btn sm" data-print>${I.print} ${t('Imprimer l’affiche')}</button><a class="btn sm ghost" href="/pro/qr.svg" download>${t('Télécharger le QR code')}</a></div>
  <main class="poster" style="--brand:${/^#[0-9a-f]{6}$/i.test(tn.color || '') ? tn.color : '#ffcf33'}"><div class="poster-top">${logo ? `<img src="/s/${esc(tn.slug)}/m/${logo.id}" alt="" width="90" height="90">` : ''}<h1>${esc(tn.name)}</h1><p>${esc(tn.metier || '')}${tn.city ? ` · ${esc(tn.city)}` : ''}</p></div>
  <h2>${t('Réservez en ligne, 24 h/24')}</h2><div class="poster-qr">${qr}</div><p class="poster-how">${t('Scannez avec l’appareil photo de votre téléphone')}</p><p class="poster-url">${esc(disp)}</p>
  <ul class="poster-list"><li>${I.check} ${t('Rendez-vous')}</li><li>${I.check} ${t('Demande de devis')}</li>${tn.phone ? `<li>${I.check} WhatsApp</li>` : ''}</ul></main><script src="/static/pro.js" defer></script>`, { bodyClass: 'poster-page', head: '<meta name="robots" content="noindex">' });
}

/** Démarrage guidé, partage du site (lien, WhatsApp, Facebook, QR code) et avis clients dans l'espace pro. */
export function proHomeCards(tn, csrf, { onboarding = null, share = null, done = [], reviews = [], rstats = { n: 0, avg: 0 }, example = false }) {
  if (example || !share) return { top: '', bottom: '' };
  const csrfF = `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
  const ob = onboarding && onboarding.done < onboarding.total ? `<section class="card onb"><div class="onb-head"><h2>${t('Mettez votre site en valeur')}</h2><span class="muted">${t('{d} sur {n} étapes', { d: onboarding.done, n: onboarding.total })}</span></div><div class="bar"><i style="width:${Math.round((onboarding.done / onboarding.total) * 100)}%"></i></div>
    <ol class="onb-list">${onboarding.steps.map((s) => `<li class="${s.done ? 'ok' : ''}"><span class="dot">${s.done ? I.check : ''}</span>${s.done ? `<span>${t(s.label)}</span>` : `<a href="${s.href}">${t(s.label)}</a>`}</li>`).join('')}</ol><p class="note">${t('Un site complet (photos, présentation, avis) inspire confiance : vos visiteurs réservent plus volontiers.')}</p></section>` : '';
  const wa = `https://wa.me/?text=${encodeURIComponent(t('Prenez rendez-vous en ligne chez {n} : {u}', { n: tn.name, u: share.url }))}`;
  const fb = `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(share.url)}`;
  const sh = `<section class="card share" id="partage"><h2>${t('Faites connaître votre site')}</h2><div class="share-grid"><div><p class="muted">${t('Votre adresse à donner à vos clients :')}</p><div class="copy"><input readonly value="${esc(share.url)}" aria-label="${t('Adresse de votre site')}" id="share-url"><button type="button" class="btn sm" data-copy="#share-url" data-share-via="lien">${t('Copier')}</button></div>
    <div class="share-btns"><a class="btn sm wa" href="${esc(wa)}" target="_blank" rel="noopener" data-share-via="whatsapp">WhatsApp</a><a class="btn sm fb" href="${esc(fb)}" target="_blank" rel="noopener" data-share-via="facebook">Facebook</a><button type="button" class="btn sm ghost" data-native-share="${esc(share.url)}" data-share-title="${esc(tn.name)}" data-share-via="partage" hidden>${I.share} ${t('Partager')}</button></div>
    <p class="note">${t('Idées : votre statut WhatsApp, votre page Facebook, votre fiche Google, la signature de vos e-mails.')}</p></div>
    <div class="qr-box">${share.qr}<a class="btn sm" href="/pro/affiche">${I.print} ${t('Affiche à imprimer')}</a></div></div><form id="share-form" method="post" action="/pro/partage" hidden>${csrfF}</form></section>`;
  const waReq = (a) => `https://wa.me/${a.customer_phone}?text=${encodeURIComponent(t('Bonjour {n}, merci pour votre visite chez {t} ! Votre avis nous aiderait beaucoup (30 secondes) : {u}', { n: String(a.customer_name || '').split(/\s+/)[0], t: tn.name, u: `${share.url.replace(/\/$/, '')}/avis/${reviewToken(a.id)}` }))}`;
  const ask = done.length ? `<h3>${t('Demander un avis')}</h3><p class="muted">${t('Les clients qui ont laissé leur e-mail reçoivent automatiquement la demande quand vous marquez le rendez-vous « Terminé ». Pour les autres, envoyez-la sur WhatsApp :')}</p><ul class="plain">${done.map((a) => `<li><b>${esc(a.customer_name)}</b> <span class="muted">${esc(a.service_name)} · ${esc(fmtDay(a.date))}</span> ${a.customer_phone ? `<a class="btn sm wa" href="${esc(waReq(a))}" target="_blank" rel="noopener">${t('Demander sur WhatsApp')}</a>` : ''}</li>`).join('')}</ul>` : '';
  const list = reviews.length ? `<div class="reviews">${reviews.map((r) => `<figure class="rev ${r.status === 'hidden' ? 'off' : ''}">${stars(r.rating)}${r.comment ? `<blockquote>${esc(r.comment)}</blockquote>` : ''}<figcaption>${esc(r.name)} · <span class="muted">${esc(fmtDate(r.created_at))}</span>${r.status === 'hidden' ? ` · <b>${t('masqué')}</b>` : ''}</figcaption><form method="post" action="/pro/avis/${r.id}/statut" class="inline">${csrfF}<input type="hidden" name="status" value="${r.status === 'hidden' ? 'published' : 'hidden'}"><button class="linkbtn small" type="submit">${r.status === 'hidden' ? t('Afficher sur le site') : t('Masquer du site')}</button></form></figure>`).join('')}</div>` : `<p class="muted">${t('Aucun avis pour l’instant. Marquez vos rendez-vous « Terminé » : vos clients reçoivent un lien pour donner leur avis, publié sur votre site.')}</p>`;
  const rv = `<section class="card" id="avis"><h2>${t('Avis clients')}${rstats.n ? ` <span class="small muted">${stars(rstats.avg)} ${avg(rstats.avg)}/5 · ${t('{n} avis', { n: rstats.n })}</span>` : ''}</h2>${list}${ask}</section>`;
  return { top: ob, bottom: sh + rv };
}

/** Réglages : photos (logo, couverture, galerie), présentation, atouts et réseaux sociaux. */
export function photosCard(tn, csrf, media) {
  const csrfF = `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
  const img = (x, cls = '') => `<figure class="ph ${cls}"><img src="/s/${esc(tn.slug)}/m/${x.id}" alt="" loading="lazy"><form method="post" action="/pro/photos/${x.id}/supprimer">${csrfF}<button class="linkbtn small" type="submit">${t('Supprimer')}</button></form></figure>`;
  const up = (kind, label, hint) => `<label class="upl"><input type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif" data-kind="${kind}" data-csrf="${esc(csrf)}" ${kind === 'gallery' ? 'multiple' : ''}><span class="btn sm ghost">${label}</span></label><span class="note">${hint}</span>`;
  return `<section class="card" id="photos"><h2>${t('Logo et photos')}</h2><p class="muted">${t('Les photos rendent votre site vivant et rassurent vos clients. Elles sont réduites automatiquement : prenez-les directement avec votre téléphone.')}</p>
  <div class="ph-grid"><div><h3>${t('Logo')}</h3>${media.logo ? img(media.logo, 'logo') : ''}${up('logo', media.logo ? t('Changer le logo') : t('Ajouter mon logo'), t('Carré de préférence.'))}</div>
  <div><h3>${t('Photo de couverture')}</h3>${media.cover ? img(media.cover, 'cover') : ''}${up('cover', media.cover ? t('Changer la photo') : t('Ajouter une photo de couverture'), t('Votre devanture, votre atelier, votre équipe…'))}</div></div>
  <h3>${t('Galerie')} <span class="muted small">(${media.gallery.length}/8)</span></h3><div class="ph-list">${media.gallery.map((g) => img(g)).join('')}</div>${media.gallery.length < 8 ? up('gallery', t('Ajouter des photos'), t('Vos réalisations, vos plats, vos locaux…')) : ''}<p class="upl-msg" role="status" aria-live="polite"></p></section>`;
}
export function vitrineCard(ex) {
  const a = ex.custom ? ex.atouts : ex.atouts.map((x) => ({ t: x.t, d: x.d }));
  return `<section class="card" id="vitrine"><h2>${t('Présentation et atouts')}</h2><label for="about">${t('À propos de votre entreprise')}</label><textarea id="about" name="about" maxlength="1200" placeholder="${t('Votre histoire, votre savoir-faire, ce qui vous distingue…')}">${esc(ex.about)}</textarea>
  <p class="muted">${t('Vos 3 atouts, affichés sous « Pourquoi nous choisir » :')}</p>${[0, 1, 2].map((i) => `<div class="g2 atout-in"><div><label for="atout_t_${i}">${t('Atout {n}', { n: i + 1 })}</label><input id="atout_t_${i}" name="atout_t_${i}" maxlength="60" value="${esc(a[i]?.t || '')}"></div><div><label for="atout_d_${i}">${t('Détail')}</label><input id="atout_d_${i}" name="atout_d_${i}" maxlength="160" value="${esc(a[i]?.d || '')}"></div></div>`).join('')}
  <h3>${t('Réseaux sociaux')}</h3><div class="g2"><div><label for="facebook">Facebook</label><input id="facebook" name="facebook" inputmode="url" placeholder="https://www.facebook.com/…" value="${esc(ex.facebook)}" maxlength="200"></div><div><label for="instagram">Instagram</label><input id="instagram" name="instagram" inputmode="url" placeholder="https://www.instagram.com/…" value="${esc(ex.instagram)}" maxlength="200"></div></div><label for="tiktok">TikTok</label><input id="tiktok" name="tiktok" inputmode="url" placeholder="https://www.tiktok.com/@…" value="${esc(ex.tiktok)}" maxlength="200"></section>`;
}
