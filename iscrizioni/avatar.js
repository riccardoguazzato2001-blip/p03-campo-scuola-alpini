/* Durata: LEGATO-A:area-iscrizioni-2027 (task S4 4.2)
   Avatar del figlio: omino in stile Messenger (cerchio, busto e testa grigio-azzurri)
   con cappello alpino in feltro verde, nappina e penna nera.
   SVG inline, cosi' i colori arrivano dalle variabili CSS e cambiano per ogni fratello.
   Uso: el.innerHTML = avatarAlpino(indice, 96, 'Mario');
   indice = posizione del figlio (0, 1, 2...), sceglie la variante di colore. */
(function () {
  'use strict';

  // Varianti per i fratelli: [sfondo del cerchio, busto e testa]. Tutte grigio-azzurre
  // con una sfumatura diversa, cosi' restano della stessa famiglia.
  var VARIANTI = [
    ['#d5e1ea', '#7f98ad'], // azzurro
    ['#d3e4df', '#6f9488'], // salvia
    ['#dcdbec', '#8682a8'], // lavanda
    ['#e6ddd0', '#9a8670'], // sabbia
    ['#d9e6f2', '#5f87a8'], // cielo
    ['#e4d9de', '#977a87']  // malva
  ];

  var contatore = 0;

  function escapeXml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function avatarAlpino(indice, px, nome) {
    var v = VARIANTI[Math.abs(indice | 0) % VARIANTI.length];
    var size = (Number(px) | 0) || 96;
    var id = 'av-clip-' + (++contatore);
    var etichetta = nome ? 'Avatar di ' + escapeXml(nome) : 'Avatar';
    return '' +
      '<svg class="isc-avatar" width="' + size + '" height="' + size + '" viewBox="0 0 96 96" ' +
      'role="img" aria-label="' + etichetta + '" ' +
      'style="--av-bg:' + v[0] + ';--av-fg:' + v[1] + '">' +
      '<defs><clipPath id="' + id + '"><circle cx="48" cy="48" r="48"/></clipPath></defs>' +
      '<g clip-path="url(#' + id + ')">' +
        '<rect width="96" height="96" fill="var(--av-bg)"/>' +
        // busto
        '<path d="M14 100 C14 76 29 66 48 66 C67 66 82 76 82 100 Z" fill="var(--av-fg)"/>' +
        // testa
        '<circle cx="48" cy="46" r="16" fill="var(--av-fg)"/>' +
      '</g>' +
      // penna nera: dietro il cappello, inclinata all'indietro a sinistra.
      // Spessa abbastanza da leggersi anche a 40 px.
      '<path d="M37 30 C31 22 25 13 17 5 C24 9 33 18 41 28 Z" fill="#1c1f1a"/>' +
      // cupola del cappello
      '<path d="M32 33 C32 21 39 15 48 15 C58 15 64 21 64 33 Z" fill="#3e6e4a"/>' +
      // fascia
      '<path d="M32 30.5 H64 V33 H32 Z" fill="#2a4d33"/>' +
      // tesa
      '<ellipse cx="48" cy="33.5" rx="23" ry="4.5" fill="#2f5a3a"/>' +
      // nappina
      '<circle cx="35.5" cy="29.5" r="4" fill="#f1ede2" stroke="#2a4d33" stroke-width="1"/>' +
      '</svg>';
  }

  window.avatarAlpino = avatarAlpino;
  window.avatarAlpino.varianti = VARIANTI.length;
})();
