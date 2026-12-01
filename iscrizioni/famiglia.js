/* Durata: LEGATO-A:area-iscrizioni-2027 (task S5 5.2)
   Profilo famiglia: dati del genitore titolare dell'account + secondo genitore facoltativo
   (solo dati, nessun accesso). Tabella `genitore`: colonne nome, cognome, codice_fiscale,
   telefono; il resto in `anagrafica` e `genitore2` (jsonb). RLS: ognuno legge e aggiorna
   solo la propria riga. Campi presi dal modulo cartaceo (analisi-modulo-pdf.md, APS §1-7).
   I valori arrivano nel DOM solo come .value o textContent. */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var db = null;
  var utenteId = null;
  var gen = 0;   // generazione: cambia a ogni ingresso e uscita di un utente
  var ANAG = ['data_nascita', 'luogo_nascita', 'provincia_nascita', 'indirizzo', 'cap', 'comune', 'provincia'];
  var COLONNE = ['nome', 'cognome', 'codice_fiscale', 'telefono'];
  var G2 = ['nome', 'cognome', 'telefono', 'email', 'codice_fiscale'];
  var OBBLIGATORI = COLONNE.concat(ANAG);

  // ---------------------------------------------------------------------------
  // Codice fiscale: forma e carattere di controllo (anche omocodici)
  // ---------------------------------------------------------------------------
  var CF_FORMA = /^[A-Z]{6}[0-9LMNPQRSTUV]{2}[ABCDEHLMPRST][0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{3}[A-Z]$/;
  var DISPARI = [1, 0, 5, 7, 9, 13, 15, 17, 19, 21, 2, 4, 18, 20, 11, 3, 6, 8, 12, 14, 16, 10, 22, 25, 24, 23];
  function valoreCf(c) { return /[0-9]/.test(c) ? c.charCodeAt(0) - 48 : c.charCodeAt(0) - 65; }
  function cfValido(cf) {
    if (!CF_FORMA.test(cf)) return false;
    var somma = 0;
    for (var i = 0; i < 15; i++) {
      var v = valoreCf(cf[i]);
      somma += (i % 2 === 0) ? DISPARI[v] : v;
    }
    return String.fromCharCode(65 + (somma % 26)) === cf[15];
  }

  function pulisci(v) { return String(v == null ? '' : v).trim().replace(/\s+/g, ' '); }
  function maiuscolo(v) { return pulisci(v).toUpperCase().replace(/\s/g, ''); }

  function messaggio(testo, tipo) {
    var el = $('msg-famiglia');
    el.className = 'isc-msg' + (testo && tipo ? ' isc-msg--' + tipo : '');
    el.textContent = testo || '';
  }

  function completo(riga) {
    if (!riga) return false;
    var a = riga.anagrafica || {};
    return COLONNE.every(function (k) { return pulisci(riga[k]); }) &&
      ANAG.every(function (k) { return pulisci(a[k]); });
  }

  function mostraStato(ok) {
    var badge = $('famiglia-stato');
    badge.textContent = ok ? 'Completo' : 'Da completare';
    badge.className = 'isc-badge ' + (ok ? 'isc-badge--accettata' : 'isc-badge--bozza');
    $('profilo-incompleto').hidden = ok;
    if (!ok) $('famiglia').open = true;
    document.dispatchEvent(new CustomEvent('isc:famiglia', { detail: { completo: ok } }));
  }

  function riempi(riga) {
    var f = $('form-famiglia');
    var a = (riga && riga.anagrafica) || {};
    var g2 = (riga && riga.genitore2) || {};
    COLONNE.forEach(function (k) { f[k].value = (riga && riga[k]) || ''; });
    ANAG.forEach(function (k) { f[k].value = a[k] || ''; });
    G2.forEach(function (k) { f['g2_' + k].value = g2[k] || ''; });
  }

  // ---------------------------------------------------------------------------
  // Validazione: restituisce { errore, campo } oppure { riga }
  // ---------------------------------------------------------------------------
  function leggi(f) {
    var riga = { anagrafica: {}, genitore2: {} };
    for (var i = 0; i < OBBLIGATORI.length; i++) {
      var k = OBBLIGATORI[i];
      if (!pulisci(f[k].value)) return { errore: 'Compila tutti i campi del genitore che segue l\'iscrizione.', campo: f[k] };
    }
    riga.nome = pulisci(f.nome.value);
    riga.cognome = pulisci(f.cognome.value);
    riga.telefono = pulisci(f.telefono.value);
    riga.codice_fiscale = maiuscolo(f.codice_fiscale.value);
    if (!cfValido(riga.codice_fiscale)) return { errore: 'Il codice fiscale non è valido: controlla le 16 lettere e cifre.', campo: f.codice_fiscale };
    if (!/^[0-9+ ()./-]{6,30}$/.test(riga.telefono)) return { errore: 'Il numero di telefono non è valido.', campo: f.telefono };

    var a = riga.anagrafica;
    a.data_nascita = f.data_nascita.value;
    var nascita = new Date(a.data_nascita + 'T00:00:00');
    var oggi = new Date();
    var eta = oggi.getFullYear() - nascita.getFullYear();
    if (isNaN(nascita.getTime()) || eta < 18 || eta > 100) return { errore: 'Controlla la data di nascita del genitore.', campo: f.data_nascita };
    a.luogo_nascita = pulisci(f.luogo_nascita.value);
    a.provincia_nascita = maiuscolo(f.provincia_nascita.value);
    a.indirizzo = pulisci(f.indirizzo.value);
    a.cap = pulisci(f.cap.value);
    a.comune = pulisci(f.comune.value);
    a.provincia = maiuscolo(f.provincia.value);
    if (!/^[A-Z]{2}$/.test(a.provincia_nascita)) return { errore: 'La provincia di nascita va scritta come sigla di 2 lettere (EE se all\'estero).', campo: f.provincia_nascita };
    if (!/^[0-9]{5}$/.test(a.cap)) return { errore: 'Il CAP deve avere 5 cifre.', campo: f.cap };
    if (!/^[A-Z]{2}$/.test(a.provincia)) return { errore: 'La provincia di residenza va scritta come sigla di 2 lettere.', campo: f.provincia };

    var g2 = riga.genitore2;
    G2.forEach(function (k) {
      var v = k === 'codice_fiscale' ? maiuscolo(f['g2_' + k].value) : pulisci(f['g2_' + k].value);
      if (v) g2[k] = v;
    });
    if (Object.keys(g2).length) {
      if (!g2.nome || !g2.cognome || !g2.telefono) return { errore: 'Per il secondo genitore servono almeno nome, cognome e telefono (oppure lascia vuoti tutti i suoi campi).', campo: f.g2_nome };
      if (!/^[0-9+ ()./-]{6,30}$/.test(g2.telefono)) return { errore: 'Il telefono del secondo genitore non è valido.', campo: f.g2_telefono };
      if (g2.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(g2.email)) return { errore: 'L\'email del secondo genitore non è valida.', campo: f.g2_email };
      if (g2.codice_fiscale && !cfValido(g2.codice_fiscale)) return { errore: 'Il codice fiscale del secondo genitore non è valido.', campo: f.g2_codice_fiscale };
    }
    return { riga: riga };
  }

  async function salva(ev) {
    ev.preventDefault();
    var f = ev.currentTarget;
    if (f.dataset.occupato) return;
    messaggio('');
    var esito = leggi(f);
    if (esito.errore) { messaggio(esito.errore, 'errore'); esito.campo.focus(); return; }
    var g = gen, id = utenteId;
    blocca(f, true);
    try {
      var r = await db.from('genitore').update(esito.riga).eq('id', id).select('nome, cognome, codice_fiscale, telefono, anagrafica, genitore2');
      if (g !== gen) return;
      if (r.error) throw r.error;
      if (!r.data || !r.data.length) throw new Error('nessuna riga aggiornata');
      riempi(r.data[0]);
      mostraStato(completo(r.data[0]));
      messaggio('Dati della famiglia salvati.', 'ok');
    } catch (e) {
      if (g === gen) messaggio('Salvataggio non riuscito. Riprova tra poco; se succede ancora scrivi a iscrizioni@campoalpinialmenno.it.', 'errore');
    } finally {
      if (g === gen) blocca(f, false);
    }
  }

  // Durante il salvataggio i campi sono in sola lettura: la risposta non cancella
  // quello che il genitore scriverebbe nel frattempo. Review E34 5.2 B7.
  function blocca(f, si) {
    Array.prototype.forEach.call(f.querySelectorAll('input'), function (i) { i.readOnly = si; });
    f.dataset.occupato = si ? '1' : '';
    f.querySelector('button[type=submit]').setAttribute('aria-disabled', si ? 'true' : 'false');
  }

  async function carica() {
    var g = gen;
    messaggio('');
    var r = await db.from('genitore').select('nome, cognome, codice_fiscale, telefono, anagrafica, genitore2').eq('id', utenteId).maybeSingle();
    if (g !== gen) return; // nel frattempo e' entrato un altro utente. Review E34 5.2 M1.
    if (r.error) {
      messaggio('Non riesco a caricare i dati della famiglia. Ricarica la pagina.', 'errore');
      $('famiglia').open = true;
      return;
    }
    riempi(r.data);
    mostraStato(completo(r.data));
  }

  function svuota() {
    gen++;
    utenteId = null;
    riempi(null);
    messaggio('');
    $('famiglia').open = false;
    $('profilo-incompleto').hidden = true;
    blocca($('form-famiglia'), false);
    var badge = $('famiglia-stato');
    badge.textContent = 'Da completare';
    badge.className = 'isc-badge isc-badge--bozza';
  }

  document.addEventListener('isc:area', function (ev) {
    // Stesso utente gia' caricato: non cancellare modifiche non salvate. Review E34 5.3 B10.
    if (utenteId === ev.detail.utente.id) return;
    svuota();
    db = ev.detail.db;
    utenteId = ev.detail.utente.id;
    carica();
  });
  document.addEventListener('isc:uscita', svuota);

  document.addEventListener('DOMContentLoaded', function () {
    var f = $('form-famiglia');
    if (f) f.addEventListener('submit', salva);
  });

  window.ISC_CF_VALIDO = cfValido; // usato anche dal modulo figli
})();
