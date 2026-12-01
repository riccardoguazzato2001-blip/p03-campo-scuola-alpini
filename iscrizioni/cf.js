/* Durata: LEGATO-A:area-iscrizioni-2027
   Codice fiscale: forma e carattere di controllo (anche omocodici). Condiviso da area genitori
   (famiglia.js, figli.js) e wizard di iscrizione (area-iscrizione.js). */
(function () {
  'use strict';
  var CF_FORMA = /^[A-Z]{6}[0-9LMNPQRSTUV]{2}[ABCDEHLMPRST][0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{3}[A-Z]$/;
  var DISPARI = [1, 0, 5, 7, 9, 13, 15, 17, 19, 21, 2, 4, 18, 20, 11, 3, 6, 8, 12, 14, 16, 10, 22, 25, 24, 23];
  function valoreCf(c) { return /[0-9]/.test(c) ? c.charCodeAt(0) - 48 : c.charCodeAt(0) - 65; }
  function cfValido(cf) {
    if (typeof cf !== 'string' || !CF_FORMA.test(cf)) return false;
    var somma = 0;
    for (var i = 0; i < 15; i++) {
      var v = valoreCf(cf[i]);
      somma += (i % 2 === 0) ? DISPARI[v] : v;
    }
    return String.fromCharCode(65 + (somma % 26)) === cf[15];
  }
  window.ISC_CF_VALIDO = cfValido;
})();
