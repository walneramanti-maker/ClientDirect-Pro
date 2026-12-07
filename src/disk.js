// Espace disque de la base de données (disque permanent en production) : affiché dans /health, alerte de saturation.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

/** Occupation du système de fichiers qui contient la base. null si indisponible. */
export function diskUsage(file = config.dbPath) {
  try {
    const s = fs.statfsSync(path.dirname(path.resolve(file)));
    const total = s.blocks * s.bsize, free = s.bavail * s.bsize;
    const dbBytes = fs.existsSync(file) ? fs.statSync(file).size : 0;
    return { totalMo: Math.round(total / 1048576), libreMo: Math.round(free / 1048576), utilisePct: total ? Math.round((1 - free / total) * 100) : 0, baseMo: Math.round(dbBytes / 1048576 * 10) / 10, alerte: total ? (1 - free / total) * 100 >= config.diskAlertPct : false };
  } catch { return null; }
}

/**
 * Copies temporaires laissées par une sauvegarde ou un test de restauration interrompus (redémarrage pendant l'opération) :
 * chacune fait la taille de la base et remplissait le disque (saturé le 06/12). Ce ne sont jamais des données réelles :
 * la base elle-même et les sauvegardes chiffrées hors serveur ne sont pas touchées. Inventaire journalisé.
 */
export function cleanTempCopies(file = config.dbPath, log = console.log) {
  const dir = path.dirname(path.resolve(file)); const base = path.basename(file);
  const TEMP = new RegExp(`^(\\.backup-\\d+-\\d+\\.db(\\.gz)?|\\.verification-\\d+-\\d+\\.db|${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(restauration|migration))(-wal|-shm|-journal)?$`);
  const before = diskUsage(file); let freed = 0; const removed = []; const inventory = [];
  try {
    for (const n of fs.readdirSync(dir)) {
      const f = path.join(dir, n); let st; try { st = fs.statSync(f); } catch { continue; }
      if (st.isFile()) inventory.push(`${n} ${Math.round(st.size / 1048576)} Mo`);
      if (st.isFile() && TEMP.test(n) && Date.now() - st.mtimeMs > 10 * 60e3) { fs.rmSync(f, { force: true }); freed += st.size; removed.push(n); }
    }
  } catch (e) { log(`Nettoyage du disque impossible : ${e.message}`); return null; }
  const after = diskUsage(file);
  log(`Disque : ${removed.length} copie(s) temporaire(s) supprimée(s) (${Math.round(freed / 1048576)} Mo libérés) ; libre avant ${before?.libreMo ?? '?'} Mo, après ${after?.libreMo ?? '?'} Mo ; contenu : ${inventory.join(', ')}`);
  return { removed, freedMo: Math.round(freed / 1048576) };
}

/** Ce qui occupe la base (taille par table si disponible, sinon nombre de lignes) et place récupérable : journalisé au démarrage. */
export function dbSizeReport(db, log = console.log) {
  try {
    const pg = db.raw.prepare('PRAGMA page_size').get().page_size; const pages = db.raw.prepare('PRAGMA page_count').get().page_count; const free = db.raw.prepare('PRAGMA freelist_count').get().freelist_count;
    let tables = [];
    try { tables = db.raw.prepare("SELECT name, SUM(pgsize) b FROM dbstat GROUP BY name ORDER BY b DESC LIMIT 8").all().map((t) => `${t.name} ${Math.round(t.b / 1048576)} Mo`); }
    catch { tables = db.raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((t) => ({ t: t.name, n: db.raw.prepare(`SELECT COUNT(*) n FROM "${t.name}"`).get().n })).sort((a, b) => b.n - a.n).slice(0, 8).map((x) => `${x.t} ${x.n} lignes`); }
    const r = { totalMo: Math.round(pg * pages / 1048576), recuperableMo: Math.round(pg * free / 1048576), tables };
    log(`Base : ${r.totalMo} Mo dont ${r.recuperableMo} Mo récupérables ; principales tables : ${tables.join(', ')}`);
    return r;
  } catch (e) { log(`Taille de la base : ${e.message}`); return null; }
}
