/* Durata: LEGATO-A:area-iscrizioni-2027 (task S5 5.5)
   Caricamento dei documenti dal passo 7 del wizard (area-iscrizione.js).
   - Parte pura (pianifica, passaggi, messaggioErrore, eHeic): nessun DOM, testata in Node
     da _interno/test-upload.js.
   - Parte browser: decodifica con <img> (l'orientamento EXIF lo applica il browser), HEIC con
     heic2any solo se il browser non lo sa leggere, ridimensionamento su canvas, piu' foto unite
     in un PDF A4 con jsPDF, invio al Worker (POST /upload) e download (GET /file).
   - Il Worker riconosce il formato dai byte e rifiuta oltre 5 MB: qui si controlla prima per
     non far aspettare un upload lungo da telefono. Il token va solo nell'header Authorization. */
(function () {
  'use strict';

  var MAX_BYTES = 5 * 1024 * 1024;
  var OBIETTIVO_PDF = Math.floor(4.8 * 1024 * 1024);
  var MAX_FOTO = 12;
  var PASSAGGI_DOC = [[2000, 0.8], [1600, 0.7], [1300, 0.6]];
  var PASSAGGI_FOTO = [[1200, 0.8]];

  // ---------------------------------------------------------------------------
  // Parte pura
  // ---------------------------------------------------------------------------
  function estensione(file) {
    var m = /\.([a-z0-9]+)$/i.exec(file.name || '');
    return m ? m[1].toLowerCase() : '';
  }
  function eHeic(file) {
    var t = (file.type || '').toLowerCase();
    return t === 'image/heic' || t === 'image/heif' || /^(heic|heif)$/.test(estensione(file));
  }
  function ePdf(file) {
    var t = (file.type || '').toLowerCase();
    return t === 'application/pdf' || (!t && estensione(file) === 'pdf');
  }
  function eImmagine(file) {
    var t = (file.type || '').toLowerCase();
    if (t.indexOf('image/') === 0) return true;
    return /^(jpe?g|png|webp|heic|heif)$/.test(estensione(file));
  }
  function mb(n) { return (n / 1024 / 1024).toFixed(1).replace('.', ','); }

  // Cosa fare con i file scelti per un documento: {modo} oppure {errore}.
  function pianifica(files, tipo) {
    files = Array.prototype.slice.call(files || []);
    if (!files.length) return { errore: 'Scegli almeno un file.' };
    for (var i = 0; i < files.length; i++) {
      if (!ePdf(files[i]) && !eImmagine(files[i])) {
        return { errore: 'Il file "' + files[i].name + '" non è in un formato accettato: servono foto (JPG, PNG, HEIC) oppure un PDF.' };
      }
    }
    var pdf = files.filter(ePdf);
    if (tipo === 'foto') {
      if (pdf.length) return { errore: 'Per la foto dell\'allievo serve una foto (JPG, PNG o HEIC), non un PDF.' };
      if (files.length > 1) return { errore: 'Per la foto dell\'allievo scegli una sola foto.' };
      return { modo: 'jpeg' };
    }
    if (pdf.length) {
      if (files.length > 1) return { errore: 'Un PDF va caricato da solo: non si può unire ad altri file. Per più pagine scegli solo foto, le uniamo noi in un PDF.' };
      if (pdf[0].size > MAX_BYTES) return { errore: 'Il PDF pesa ' + mb(pdf[0].size) + ' MB: il limite è 5 MB. Prova a fotografare le pagine e a caricare le foto: le comprimiamo noi.' };
      return { modo: 'pdf-diretto' };
    }
    if (files.length > MAX_FOTO) return { errore: 'Al massimo ' + MAX_FOTO + ' foto per documento.' };
    return { modo: files.length === 1 ? 'jpeg' : 'pdf-foto' };
  }

  function passaggi(tipo) { return tipo === 'foto' ? PASSAGGI_FOTO : PASSAGGI_DOC; }

  function messaggioErrore(status) {
    if (status === 401) return 'La sessione è scaduta: accedi di nuovo e ricarica il documento.';
    if (status === 403) return 'In questo momento non è possibile caricare questo documento (pratica già inviata o iscrizioni chiuse).';
    if (status === 413) return 'Il file supera i 5 MB.';
    if (status === 415) return 'Formato non accettato: servono JPG, PNG o PDF.';
    if (status === 400) return 'Richiesta non valida: ricarica la pagina e riprova.';
    if (status === 0) return 'Problema di connessione: controlla la rete e riprova.';
    return 'Il servizio non risponde: riprova tra qualche minuto.';
  }

  window.ISC_UPLOAD = {
    MAX_BYTES: MAX_BYTES, OBIETTIVO_PDF: OBIETTIVO_PDF, MAX_FOTO: MAX_FOTO,
    pianifica: pianifica, passaggi: passaggi, messaggioErrore: messaggioErrore, eHeic: eHeic
  };
})();
