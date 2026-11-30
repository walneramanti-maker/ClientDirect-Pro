// Offre de lancement validée par le propriétaire le 30/11/2026 : frais de mise en service offerts aux 10 premiers clients
// abonnés (toutes formules). Prix mensuels inchangés ; abonnement sans engagement depuis le 30/11/2026. L'offre s'arrête d'elle-même au 10e client.
// Décompte fiable même avec des paiements simultanés : une place est RÉSERVÉE au moment où la page de paiement est ouverte
// (vérification et réservation dans une même transaction), puis confirmée au paiement. Une réservation non payée expire
// après 24 h, comme la page de paiement Stripe.
export const LAUNCH_PLACES = 10;
export const CLAIM_TTL = 24 * 36e5;
let state = { active: true, places: LAUNCH_PLACES };

const REAL = "t.example=0 AND t.status!='demo' AND COALESCE(t.source,'')!='autotest' AND COALESCE(t.source,'') NOT LIKE 'utm:controle%'";
/** Clients réels ayant déjà payé (comptes de test, de contrôle et exemples exclus). */
export function payingClientsCount(db) {
  return db.one(`SELECT COUNT(DISTINCT i.tenant_id) n FROM invoices i JOIN tenants t ON t.id=i.tenant_id WHERE i.status='paid' AND i.amount_cents>0 AND ${REAL}`).n;
}
/** Places occupées : clients payants réels + réservations en cours (non payées, de moins de 24 h) d'autres entreprises. */
function used(db, now, exceptTenant = 0) {
  const pending = db.one(`SELECT COUNT(*) n FROM launch_claims c JOIN tenants t ON t.id=c.tenant_id WHERE c.paid_at IS NULL AND c.created_at>? AND c.tenant_id!=? AND ${REAL}
    AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.tenant_id=c.tenant_id AND i.status='paid' AND i.amount_cents>0)`, now - CLAIM_TTL, exceptTenant).n;
  return payingClientsCount(db) + pending;
}
/** Recalcule les places restantes affichées (au démarrage, chaque heure, à chaque paiement et à chaque réservation). */
export function refreshLaunch(db, now = Date.now()) {
  try { const places = Math.max(0, LAUNCH_PLACES - used(db, now)); state = { active: places > 0, places }; } catch { /* base incomplète : état précédent */ }
  return state;
}
export const launchState = () => state;
/**
 * Réserve (ou confirme) une place pour cette entreprise et indique si la mise en service est offerte.
 * Jamais pour une entreprise qui a déjà payé une facture. Vérification + réservation atomiques.
 */
export function claimLaunchPlace(db, tenantId, now = Date.now()) {
  let ok = false;
  db.tx(() => {
    if (db.one("SELECT 1 FROM invoices WHERE tenant_id=? AND status='paid' AND amount_cents>0", tenantId)) return;
    const mine = db.one('SELECT created_at FROM launch_claims WHERE tenant_id=?', tenantId);
    if (mine && mine.created_at > now - CLAIM_TTL) { ok = true; return; } // réservation encore valable : même page de paiement rouverte
    if (used(db, now, tenantId) >= LAUNCH_PLACES) return;
    db.run('INSERT INTO launch_claims(tenant_id,created_at) VALUES(?,?) ON CONFLICT(tenant_id) DO UPDATE SET created_at=excluded.created_at, paid_at=NULL', tenantId, now);
    ok = true;
  });
  refreshLaunch(db, now);
  return ok;
}
/** Paiement reçu : la réservation devient définitive. */
export function confirmLaunchPlace(db, tenantId, now = Date.now()) {
  try { db.run('UPDATE launch_claims SET paid_at=COALESCE(paid_at, ?) WHERE tenant_id=?', now, tenantId); } catch { /* table absente : rien à confirmer */ }
  return refreshLaunch(db, now);
}
/** Nom historique : réserve la place et indique si la mise en service est offerte. */
export const setupWaived = claimLaunchPlace;
