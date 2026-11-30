// Espace pro sur téléphone : Rendez-vous / Devis en onglets, demandes compactes dépliables au toucher.
(function () {
  var phone = window.matchMedia('(max-width: 699px)');
  // 1. Onglets segmentés au-dessus des deux listes
  var wrap = document.querySelector('.seg-panels');
  if (wrap) {
    var panels = Array.prototype.slice.call(wrap.querySelectorAll('[data-seg]'));
    var seg = document.createElement('div'); seg.className = 'segctl'; seg.setAttribute('role', 'tablist');
    var show = function (i) { panels.forEach(function (p, k) { p.classList.toggle('seg-off', k !== i); seg.children[k].setAttribute('aria-selected', k === i ? 'true' : 'false'); }); try { sessionStorage.setItem('cdp_seg', String(i)); } catch (e) { /* stockage indisponible */ } };
    panels.forEach(function (p, i) { var b = document.createElement('button'); b.type = 'button'; b.setAttribute('role', 'tab'); b.textContent = p.getAttribute('data-seg'); b.addEventListener('click', function () { show(i); }); seg.appendChild(b); });
    wrap.parentNode.insertBefore(seg, wrap);
    var start = 0; try { start = Number(sessionStorage.getItem('cdp_seg') || 0) || 0; } catch (e) { start = 0; }
    show(start < panels.length ? start : 0);
  }
  // 2. Demandes compactes : un toucher sur l'en-tête affiche coordonnées, message et toutes les actions
  document.addEventListener('click', function (e) {
    if (!phone.matches) return;
    var rh = e.target.closest && e.target.closest('.req .rh'); if (!rh || e.target.closest('a,button,input,select')) return;
    var r = rh.parentNode; r.classList.toggle('open'); rh.setAttribute('aria-expanded', r.classList.contains('open') ? 'true' : 'false');
  });
  Array.prototype.forEach.call(document.querySelectorAll('.req .rh'), function (rh) { rh.setAttribute('role', 'button'); rh.setAttribute('tabindex', '0'); rh.setAttribute('aria-expanded', 'false'); });
  // 3. Effet de pression au toucher
  document.addEventListener('touchstart', function () {}, { passive: true });
})();
// Photos de la vitrine : réduites dans le navigateur (aucun service externe), envoyées une par une
(function () {
  var MAXW = { logo: 512, cover: 1920, gallery: 1600 };
  var msg = document.querySelector('.upl-msg');
  var say = function (t, err) { if (msg) { msg.textContent = t; msg.className = 'upl-msg' + (err ? ' err' : ''); } };
  var shrink = function (file, kind) {
    return new Promise(function (ok, ko) {
      var url = URL.createObjectURL(file); var img = new Image();
      img.onload = function () {
        var m = MAXW[kind] || 1600; var s = Math.min(1, m / Math.max(img.naturalWidth, img.naturalHeight));
        var c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * s); c.height = Math.round(img.naturalHeight * s);
        var x = c.getContext('2d'); var png = kind === 'logo' && file.type === 'image/png';
        if (!png) { x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); }
        x.drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
        var q = 0.82, d = c.toDataURL(png ? 'image/png' : 'image/jpeg', q);
        while (!png && d.length > 700000 && q > 0.4) { q -= 0.12; d = c.toDataURL('image/jpeg', q); }
        ok(d);
      };
      img.onerror = function () { URL.revokeObjectURL(url); ko(new Error('format')); };
      img.src = url;
    });
  };
  Array.prototype.forEach.call(document.querySelectorAll('input[type=file][data-kind]'), function (inp) {
    inp.addEventListener('change', function () {
      var files = Array.prototype.slice.call(inp.files || []); if (!files.length) return;
      var kind = inp.getAttribute('data-kind'); var n = 0;
      var next = function () {
        if (!files.length) { say(n ? (document.documentElement.lang === 'en' ? 'Saved. Updating…' : 'Enregistré. Mise à jour…') : '', false); if (n) location.reload(); return; }
        var f = files.shift(); say((document.documentElement.lang === 'en' ? 'Sending ' : 'Envoi de ') + f.name + '…');
        shrink(f, kind).then(function (data) {
          var body = 'csrf=' + encodeURIComponent(inp.getAttribute('data-csrf')) + '&kind=' + encodeURIComponent(kind) + '&data=' + encodeURIComponent(data);
          return fetch('/pro/photos', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body, credentials: 'same-origin' }).then(function (r) { return r.json(); });
        }).then(function (r) { if (r && r.ok) { n++; next(); } else { say((r && r.msg) || 'Erreur', true); if (n) setTimeout(function () { location.reload(); }, 1500); } })
          .catch(function () { say(document.documentElement.lang === 'en' ? 'This photo could not be read: try a JPEG or PNG photo.' : 'Photo illisible : essayez une photo JPEG ou PNG.', true); });
      };
      next();
    });
  });
  // Partage : copie du lien, partage natif du téléphone, mémorisation de l'étape « partager »
  var sf = document.getElementById('share-form');
  var mark = function (via) { if (!sf) return; var b = new URLSearchParams(new FormData(sf)); b.set('via', via || ''); fetch('/pro/partage', { method: 'POST', body: b, credentials: 'same-origin' }).catch(function () {}); };
  Array.prototype.forEach.call(document.querySelectorAll('[data-share-via]'), function (el) { el.addEventListener('click', function () { mark(el.getAttribute('data-share-via')); }); });
  Array.prototype.forEach.call(document.querySelectorAll('[data-copy]'), function (b) {
    b.addEventListener('click', function () {
      var i = document.querySelector(b.getAttribute('data-copy')); if (!i) return; i.select();
      var done = function () { var o = b.textContent; b.textContent = document.documentElement.lang === 'en' ? 'Copied ✓' : 'Copié ✓'; setTimeout(function () { b.textContent = o; }, 1800); };
      if (navigator.clipboard) navigator.clipboard.writeText(i.value).then(done, function () { document.execCommand('copy'); done(); }); else { document.execCommand('copy'); done(); }
    });
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-native-share]'), function (b) {
    if (!navigator.share) return; b.hidden = false;
    b.addEventListener('click', function () { navigator.share({ title: b.getAttribute('data-share-title'), url: b.getAttribute('data-native-share') }).catch(function () {}); });
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-print]'), function (b) { b.addEventListener('click', function () { window.print(); }); });
})();
