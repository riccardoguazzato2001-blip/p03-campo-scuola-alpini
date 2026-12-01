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
  // Errore con un testo pensato per il genitore: si mostra cosi' com'e'. Ogni altra eccezione
  // (jsPDF, memoria, rete di Supabase) diventa un messaggio generico in italiano. Review E34 5.5 M3.
  function ErroreUtente(testo) {
    var e = new Error(testo);
    e.utente = true;
    return e;
  }
  function testoErrore(e) {
    if (e && e.utente) return e.message;
    if (e && typeof e.status === 'number') return messaggioErrore(e.status);
    return 'Il telefono non è riuscito a preparare o inviare il file: riprova, magari con meno foto.';
  }
  // Con molte foto il primo passaggio non sta mai sotto i 4,8 MB: si parte dal secondo (review E34 B6).
  function passoIniziale(nFoto) { return nFoto > 8 ? 1 : 0; }
  function tipoAmmesso(t) { return t === 'application/pdf' || t === 'image/jpeg' || t === 'image/png'; }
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

  // ---------------------------------------------------------------------------
  // Parte browser
  // ---------------------------------------------------------------------------
  // Cartella di questo script: le librerie stanno in vendor/ accanto (CSP: solo 'self').
  var BASE = (typeof document !== 'undefined' && document.currentScript)
    ? document.currentScript.src.replace(/[^/]*$/, '') : '';
  var JSPDF = 'vendor/jspdf-2.5.2.umd.min.js';
  var JSPDF_SRI = 'sha384-en/ztfPSRkGfME4KIm05joYXynqzUgbsG5nMrj/xEFAHXkeZfO3yMK8QQ+mP7p1/';   // stesso hash di script.js
  var TEMPO_LIBRERIA = 30000;
  var A4 = [210, 297];
  var MARGINE = 5;
  var TEMPO_SERVER = 90000;  // dopo l'ultimo byte: il Worker scrive su R2 e registra nel DB (avvio a freddo)
  var TEMPO_FERMO = 30000;   // invio annullato dopo 30 s senza avanzamento (non a tempo totale: reti lente)
  var TEMPO_DOWNLOAD = 60000;

  var promessaJsPdf = null;
  function caricaJsPdf() {
    if (window.jspdf) return Promise.resolve(window.jspdf.jsPDF);
    if (!promessaJsPdf) {
      promessaJsPdf = new Promise(function (risolvi, rifiuta) {
        var s = document.createElement('script');
        var t = setTimeout(function () { rifiuta(new Error('jsPDF')); }, TEMPO_LIBRERIA);
        s.src = BASE + JSPDF;
        s.integrity = JSPDF_SRI;
        s.onload = function () { clearTimeout(t); window.jspdf ? risolvi(window.jspdf.jsPDF) : rifiuta(new Error('jsPDF')); };
        s.onerror = function () { clearTimeout(t); rifiuta(new Error('jsPDF')); };
        document.head.appendChild(s);
      }).catch(function () {
        promessaJsPdf = null;
        throw new ErroreUtente('Non riesco a preparare il PDF: controlla la connessione e riprova.');
      });
    }
    return promessaJsPdf;
  }

  // <img> invece di createImageBitmap: l'orientamento EXIF lo applica il browser ovunque (Baseline).
  function decodifica(file) {
    var url = URL.createObjectURL(file);
    var img = new Image();
    img.decoding = 'async';
    img.src = url;
    return img.decode().then(function () {
      return { img: img, libera: function () { URL.revokeObjectURL(url); img.src = ''; } };
    }, function () {
      URL.revokeObjectURL(url);
      if (eHeic(file)) {
        throw new ErroreUtente('La foto "' + file.name + '" è in formato HEIC e questo browser non la sa leggere. ' +
          'Salvala come JPG (sul PC: aprila con Foto e usa "Salva con nome"), oppure nelle impostazioni della ' +
          'fotocamera scegli "Più compatibile" o JPG e rifai la foto.');
      }
      throw new ErroreUtente('Non riesco a leggere il file "' + file.name + '": potrebbe essere danneggiato. Prova a rifare la foto.');
    });
  }

  // Ridimensiona (mai ingrandisce) e ricodifica in JPEG su sfondo bianco (i PNG trasparenti).
  function aJpeg(img, px, q) {
    var w = img.naturalWidth, h = img.naturalHeight;
    var k = Math.min(1, px / Math.max(w, h));
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k));
    c.height = Math.max(1, Math.round(h * k));
    var g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    return new Promise(function (risolvi, rifiuta) {
      c.toBlob(function (b) {
        var dim = { w: c.width, h: c.height };
        c.width = 0; c.height = 0;   // libera subito la memoria del canvas (telefoni con 12 foto)
        b ? risolvi({ blob: b, w: dim.w, h: dim.h }) : rifiuta(new ErroreUtente('Il telefono non ha memoria sufficiente: prova con meno foto.'));
      }, 'image/jpeg', q);
    });
  }

  function jpegDaFile(file, px, q) {
    return decodifica(file).then(function (d) {
      return aJpeg(d.img, px, q).then(function (r) { d.libera(); return r; }, function (e) { d.libera(); throw e; });
    });
  }

  async function pdfDaFoto(files, px, q, JsPDF, fase) {
    var doc = null;
    for (var i = 0; i < files.length; i++) {
      if (fase) fase('Preparo la pagina ' + (i + 1) + ' di ' + files.length + '…');
      var j = await jpegDaFile(files[i], px, q);
      var byte = new Uint8Array(await j.blob.arrayBuffer());
      var orizz = j.w > j.h;
      var pw = orizz ? A4[1] : A4[0], ph = orizz ? A4[0] : A4[1];
      if (!doc) doc = new JsPDF({ unit: 'mm', format: 'a4', orientation: orizz ? 'l' : 'p', compress: true });
      else doc.addPage('a4', orizz ? 'l' : 'p');
      var s = Math.min((pw - 2 * MARGINE) / j.w, (ph - 2 * MARGINE) / j.h);
      var w = j.w * s, h = j.h * s;
      doc.addImage(byte, 'JPEG', (pw - w) / 2, (ph - h) / 2, w, h, undefined, 'NONE');
    }
    if (fase) fase('Creo il PDF…');
    return doc.output('blob');
  }

  // files: File[] scelti per un documento. Restituisce il file da inviare o lancia un Error col messaggio.
  async function prepara(files, tipo, fase) {
    files = Array.prototype.slice.call(files || []);
    var p = pianifica(files, tipo);
    if (p.errore) throw new ErroreUtente(p.errore);
    if (p.modo === 'pdf-diretto') return { blob: files[0], mime: 'application/pdf', pagine: null };
    var passi = passaggi(tipo);
    if (p.modo === 'jpeg') {
      if (fase) fase('Preparo la foto…');
      for (var i = 0; i < passi.length; i++) {
        var j = await jpegDaFile(files[0], passi[i][0], passi[i][1]);
        if (j.blob.size <= MAX_BYTES) return { blob: j.blob, mime: 'image/jpeg', pagine: 1 };
      }
      throw new ErroreUtente('La foto supera i 5 MB anche compressa: prova a rifarla.');
    }
    var JsPDF = await caricaJsPdf();
    for (var k = passoIniziale(files.length); k < passi.length; k++) {
      var pdf = await pdfDaFoto(files, passi[k][0], passi[k][1], JsPDF, fase);
      if (pdf.size <= OBIETTIVO_PDF) return { blob: pdf, mime: 'application/pdf', pagine: files.length };
      if (fase) fase('Il PDF è troppo pesante, lo alleggerisco…');
    }
    throw new ErroreUtente('Il PDF supera i 5 MB anche compresso: carica meno pagine o foto meno pesanti.');
  }

  // XHR e non fetch: serve l'avanzamento dell'upload. status 0 = rete, timeout o annullato.
  function invia(o) {
    return new Promise(function (risolvi) {
      var x = new XMLHttpRequest();
      x.open('POST', o.workerUrl + '/upload?iscrizione=' + encodeURIComponent(o.iscrizione) + '&tipo=' + encodeURIComponent(o.tipo));
      x.setRequestHeader('Authorization', 'Bearer ' + o.token);
      var fermo = null;
      var arma = function (ms) { clearTimeout(fermo); fermo = setTimeout(function () { x.abort(); }, ms || TEMPO_FERMO); };
      x.upload.onprogress = function (e) { arma(); if (o.onProgresso && e.lengthComputable) o.onProgresso(e.loaded / e.total); };
      x.upload.onload = function () { arma(TEMPO_SERVER); };   // review E34 5.5 N3
      x.onloadend = function () { clearTimeout(fermo); };
      x.onload = function () {
        var corpo = null;
        try { corpo = JSON.parse(x.responseText); } catch (e) { /* corpo non JSON: basta lo status */ }
        risolvi({ status: x.status, corpo: corpo });
      };
      x.onerror = x.ontimeout = x.onabort = function () { risolvi({ status: 0, corpo: null }); };
      arma();
      x.send(o.blob);
    });
  }

  // Lancia {status} se il Worker rifiuta; status 0 = rete o timeout.
  async function scarica(o) {
    var ac = new AbortController();
    var t = setTimeout(function () { ac.abort(); }, TEMPO_DOWNLOAD);
    try {
      var r = await fetch(o.workerUrl + '/file?documento=' + encodeURIComponent(o.documento), {
        headers: { Authorization: 'Bearer ' + o.token }, cache: 'no-store', signal: ac.signal
      });
      if (!r.ok) throw { status: r.status };
      var b = await r.blob();
      var tipo = (r.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
      if (!tipoAmmesso(tipo)) throw { status: 415 };
      return new Blob([b], { type: tipo });
    } catch (e) {
      throw (e && typeof e.status === 'number') ? e : { status: 0 };
    } finally { clearTimeout(t); }
  }

  window.ISC_UPLOAD = {
    MAX_BYTES: MAX_BYTES, OBIETTIVO_PDF: OBIETTIVO_PDF, MAX_FOTO: MAX_FOTO,
    pianifica: pianifica, passaggi: passaggi, messaggioErrore: messaggioErrore, eHeic: eHeic,
    ErroreUtente: ErroreUtente, testoErrore: testoErrore, passoIniziale: passoIniziale, tipoAmmesso: tipoAmmesso,
    prepara: prepara, invia: invia, scarica: scarica
  };
})();
