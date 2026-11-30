// Offre de lancement validée par le propriétaire le 30/11/2026 : frais de mise en service offerts aux 10 premiers clients
// abonnés (toutes formules). Prix mensuel et engagement de 12 mois inchangés. L'offre s'arrête d'elle-même au 10e client.
export const LAUNCH_PLACES = 10;
let state = { active: true, places: LAUNCH_PLACES };

/** Clients réels ayant déjà payé (comptes de test, de contrôle et exemples exclus). */
export function payingClientsCount(db) {
  return db.one(`SELECT COUNT(DISTINCT i.tenant_id) n FROM invoices i JOIN tenants t ON t.id=i.tenant_id WHERE i.status='paid' AND i.amount_cents>0
    AND t.example=0 AND t.status!='demo' AND COALESCE(t.source,'')!='autotest' AND COALESCE(t.source,'') NOT LIKE 'utm:controle%'`).n;
}
/** Recalcule les places restantes (au démarrage, chaque heure et à chaque paiement reçu). */
export function refreshLaunch(db) {
  try { const places = Math.max(0, LAUNCH_PLACES - payingClientsCount(db)); state = { active: places > 0, places }; } catch { /* base incomplète : état précédent */ }
  return state;
}
export const launchState = () => state;
/** Le client a-t-il droit à la mise en service offerte ? (jamais s'il a déjà payé une facture) */
export const setupWaived = (db, tenantId) => refreshLaunch(db).active && !db.one("SELECT 1 FROM invoices WHERE tenant_id=? AND status='paid' AND amount_cents>0", tenantId);
