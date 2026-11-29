// Mesure d'audience sans pistage tiers : une balise par page réellement affichée par un navigateur (les robots qui
// n'exécutent pas les scripts ne sont plus comptés). Aucune donnée personnelle : chemin, paramètres d'origine, site d'où l'on vient.
(function () {
  try {
    var d = new URLSearchParams({ p: location.pathname, s: location.search, r: document.referrer || '', w: navigator.webdriver ? '1' : '0' });
    if (navigator.sendBeacon) navigator.sendBeacon('/f/vu', d); else fetch('/f/vu', { method: 'POST', body: d, keepalive: true, credentials: 'same-origin' });
  } catch (e) { /* sans importance */ }
})();
