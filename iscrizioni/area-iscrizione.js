/* Durata: LEGATO-A:area-iscrizioni-2027 (task S5 5.4)
   Wizard di iscrizione al campo per un figlio: area-iscrizione.html?figlio=<uuid>.
   - 8 passi, campi nello stesso ordine del modulo cartaceo (analisi-modulo-pdf.md, 40 campi + APS 26).
   - Ogni campo ha data-campo="<dove>:<chiave>":
       f:  colonna di `figlio`            fa: chiave di figlio.anagrafica (resta tra le stagioni)
       d:  chiave di iscrizione.dati      i:  colonna di `iscrizione`
       s:  chiave di iscrizione_sanitario.dati (dati sanitari: SOLO li, lo staff li legge con audit)
   - Salvataggio automatico: un solo salvataggio in volo, sempre con lo stato piu' recente;
     0 righe aggiornate = la RLS ha rifiutato (stagione chiusa, pratica gia' presa in carico):
     la pagina passa in sola lettura e non dice mai "salvato".
   - Valori del DB e dell'utente nel DOM solo come .value o textContent. Niente dati in console o URL. */
(function () {
  'use strict';

  var cfg = window.ISC_CONFIG;
  var $ = function (id) { return document.getElementById(id); };
  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var ATTESA_SALVATAGGIO = 1200;
  var VISTE = ['vista-caricamento', 'vista-errore', 'vista-wizard'];
  var DOCUMENTI = [
    ['scansione_modulo', 'Modulo stampato e firmato a mano (scansione di tutte le pagine)'],
    ['certificato_sportivo', 'Certificato di attività ludico motoria o d\'idoneità sportiva non agonistica'],
    ['vaccinazioni', 'Certificato delle vaccinazioni'],
    ['tessera_sanitaria_allievo', 'Tessera sanitaria dell\'allievo'],
    ['carta_identita_allievo', 'Carta d\'identità dell\'allievo'],
    ['tessera_sanitaria_genitore', 'Tessera sanitaria del genitore'],
    ['carta_identita_genitore', 'Carta d\'identità del genitore'],
    ['foto', 'Foto recente dell\'allievo (facoltativa)']
  ];
  var STATI = {
    bozza: 'Bozza', inviata: 'Inviata', doc_da_rifare: 'Documento da rifare', accettata: 'Accettata',
    attesa: 'Lista d\'attesa', rifiutata: 'Rifiutata', ritirata: 'Ritirata'
  };
  // Colonne di `figlio` che il DB vuole sempre valide (not null / check): si mandano solo se lo sono.
  var FIGLIO_VALIDI = {
    nome: function (v) { return !!v && v.length <= 80; },
    cognome: function (v) { return !!v && v.length <= 80; },
    data_nascita: function (v) { return /^\d{4}-\d{2}-\d{2}$/.test(v || '') && v > '2000-01-01'; },
    codice_fiscale: function (v) { return v === null || /^[A-Z0-9]{16}$/.test(v); },
    sesso: function (v) { return v === null || v === 'M' || v === 'F'; }
  };

  var db = null;
  var utenteId = null;
  var utenteEmail = '';
  var stagione = null, turni = [], genitore = null, figlio = null, iscr = null, documenti = [];
  var modificabile = false;
  var passo = 1, nPassi = 0;
  var visitati = {};
  var st = { f: {}, fa: {}, d: {}, i: {}, s: {} };
  var sporco = { figlio: false, iscr: false, san: false };
  var timer = null, inVolo = null, rilancia = false, tentativi = 0, timerRiprova = null;

  // ---------------------------------------------------------------------------
  // Utilita'
  // ---------------------------------------------------------------------------
  function el(tag, attr, testo) {
    var n = document.createElement(tag);
    if (attr) Object.keys(attr).forEach(function (k) {
      if (k === 'class') n.className = attr[k]; else n.setAttribute(k, attr[k]);
    });
    if (testo != null) n.textContent = testo;
    return n;
  }
  function pulisci(v) { return String(v == null ? '' : v).trim().replace(/\s+/g, ' '); }
  function vuoto(v) { return v == null || v === false || pulisci(v) === ''; }
  function oggi() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function dataIt(iso) {
    if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return '';
    var p = iso.slice(0, 10).split('-');
    return p[2] + '/' + p[1] + '/' + p[0];
  }
  function euro(n) { return Number(n || 0).toFixed(2).replace('.', ','); }
  function etaAl(iso) {
    var n = new Date(iso + 'T00:00:00');
    if (isNaN(n.getTime())) return NaN;
    return (Date.now() - n.getTime()) / 31557600000;
  }
  function etichettaClasse(c) {
    var m = /^([1-5])\s*E$/i.exec(c);
    if (m) return m[1] + 'ª elementare';
    m = /^([1-3])\s*M$/i.exec(c);
    if (m) return m[1] + 'ª media';
    return c;
  }
  function campo(n) { var p = n.dataset.campo.split(':'); return { p: p[0], k: p[1] }; }
  function bersaglio(p) { return p === 'f' || p === 'fa' ? 'figlio' : p === 's' ? 'san' : 'iscr'; }

  function mostra(id) {
    VISTE.forEach(function (v) { $(v).hidden = v !== id; });
  }
  function errore(testo) {
    $('errore-testo').textContent = testo;
    mostra('vista-errore');
  }
  function messaggio(testo, tipo) {
    var m = $('msg-passo');
    m.className = 'isc-msg' + (testo && tipo ? ' isc-msg--' + tipo : '');
    m.textContent = testo || '';
  }
  function statoSalvataggio(testo) { $('stato-salvataggio').textContent = testo || ''; }

  // ---------------------------------------------------------------------------
  // Lettura e scrittura dei campi
  // ---------------------------------------------------------------------------
  function tuttiICampi() { return Array.prototype.slice.call($('form-iscrizione').querySelectorAll('[data-campo]')); }

  function leggiCampo(n) {
    if (n.type === 'radio') {
      var scelto = $('form-iscrizione').querySelector('input[type="radio"][name="' + n.name + '"]:checked');
      return scelto ? scelto.value : null;
    }
    if (n.type === 'checkbox') return n.checked;
    return n.value;
  }

  function scriviCampo(n, v) {
    if (n.type === 'radio') n.checked = v != null && n.value === v;
    else if (n.type === 'checkbox') n.checked = !!v;
    else {
      if (n.tagName === 'SELECT' && v && !Array.prototype.some.call(n.options, function (o) { return o.value === v; })) {
        n.appendChild(el('option', { value: v }, v)); // classe non piu' in elenco: non si perde
      }
      n.value = v == null ? '' : String(v);
    }
  }

  // Alla fine della digitazione (change): spazi tolti, maiuscole dove servono.
  function normalizza(n) {
    if (n.type === 'radio' || n.type === 'checkbox' || n.tagName === 'SELECT' || n.type === 'date') return;
    var v = n.tagName === 'TEXTAREA' ? String(n.value).trim() : pulisci(n.value);
    if (n.classList.contains('isc-maiuscolo')) v = v.toUpperCase().replace(/\s/g, '');
    if (v !== n.value) n.value = v;
  }

  function riempiForm() {
    tuttiICampi().forEach(function (n) {
      var c = campo(n);
      scriviCampo(n, st[c.p][c.k]);
    });
  }

  // Precompilazione: solo per le chiavi mai salvate (un campo svuotato dal genitore resta vuoto).
  var PRE = {
    oggi: function () { return oggi(); },
    gen_nome_cognome: function () { return pulisci((genitore.nome || '') + ' ' + (genitore.cognome || '')); },
    gen_cognome_nome: function () { return pulisci((genitore.cognome || '') + ' ' + (genitore.nome || '')); },
    gen_indirizzo: function () { return ga('indirizzo'); },
    gen_comune: function () { return ga('comune'); },
    gen_cap: function () { return ga('cap'); },
    gen_provincia: function () { return ga('provincia'); },
    gen_telefono: function () { return genitore.telefono || ''; },
    gen_email: function () { return utenteEmail; },
    gen_data_nascita: function () { return ga('data_nascita'); },
    gen_luogo_nascita: function () { return ga('luogo_nascita'); },
    gen_prov_nascita: function () { return ga('provincia_nascita'); },
    gen_cf: function () { return genitore.codice_fiscale || ''; },
    gen_residenza: function () { return residenza(ga('indirizzo'), ga('cap'), ga('comune'), ga('provincia')); },
    g2_telefono: function () { return g2('telefono'); },
    g2_nome_cognome: function () { return g2('nome') && g2('cognome') ? pulisci(g2('nome') + ' ' + g2('cognome')) : ''; },
    g2_oggi: function () { return g2('nome') ? oggi() : ''; },
    fig_cognome_nome: function () { return pulisci((st.f.cognome || '') + ' ' + (st.f.nome || '')); },
    fig_nome_cognome: function () { return pulisci((st.f.nome || '') + ' ' + (st.f.cognome || '')); },
    fig_luogo_nascita: function () { return st.f.luogo_nascita || ''; },
    fig_data_nascita: function () { return st.f.data_nascita || ''; },
    fig_residenza: function () { return residenza(st.fa.via, st.fa.cap, st.fa.citta, st.fa.provincia); }
  };
  function ga(k) { return (genitore.anagrafica && genitore.anagrafica[k]) || ''; }
  function g2(k) { return (genitore.genitore2 && genitore.genitore2[k]) || ''; }
  function residenza(via, cap, citta, prov) {
    if (!via || !citta) return '';
    return pulisci(via + ', ' + (cap || '') + ' ' + citta + (prov ? ' (' + prov + ')' : ''));
  }

  function precompila(sezione) {
    if (!modificabile) return;
    Array.prototype.forEach.call(sezione.querySelectorAll('[data-pre]'), function (n) {
      var c = campo(n);
      if (Object.prototype.hasOwnProperty.call(st[c.p], c.k)) return;
      var f = PRE[n.dataset.pre];
      var v = f ? f() : '';
      if (!v) return;
      scriviCampo(n, v);
      aggiornaStato(n);
    });
  }

  // ---------------------------------------------------------------------------
  // Stato in memoria + valori derivati (turno, compagni, socio APS)
  // ---------------------------------------------------------------------------
  function aggiornaStato(n) {
    var c = campo(n);
    var v = leggiCampo(n);
    if (c.p === 'f' && (c.k === 'codice_fiscale' || c.k === 'sesso') && v === '') v = null;
    st[c.p][c.k] = v;
    sporco[bersaglio(c.p)] = true;
    if (c.p === 'd' && c.k === 'classe') aggiornaTurno();
    if (c.p === 'd' && /^compagno_/.test(c.k)) aggiornaCompagni();
    if (c.p === 'd' && /^aps_/.test(c.k)) { st.i.socio_aps_confermato = erroriPasso(6).length === 0; sporco.iscr = true; }
    n.removeAttribute('aria-invalid');
  }

  function turnoDellaClasse(classe) {
    var c = String(classe || '').trim().toUpperCase();
    if (!c) return null;
    for (var i = 0; i < turni.length; i++) if ((turni[i].classi || []).indexOf(c) >= 0) return turni[i];
    return null;
  }

  function aggiornaTurno() {
    var t = turnoDellaClasse(st.d.classe);
    if ((t ? t.id : null) !== st.i.turno_id) { st.i.turno_id = t ? t.id : null; sporco.iscr = true; }
    mostraTurno();
  }

  function mostraTurno() {
    var t = turni.filter(function (x) { return x.id === st.i.turno_id; })[0];
    var p = $('turno-proposto');
    if (t) {
      p.textContent = 'Turno proposto per la classe scelta: ' + t.numero + '° turno, dal ' + dataIt(t.data_inizio) +
        ' al ' + dataIt(t.data_fine) + ', contributo € ' + euro(t.prezzo) + '. La conferma la dà la segreteria.';
      $('turno-org').value = t.numero + '° turno (proposto)';
    } else {
      p.textContent = st.d.classe ? 'Per la classe scelta non c\'è un turno quest\'anno. Scrivi a iscrizioni@campoalpinialmenno.it.' : '';
      $('turno-org').value = '';
    }
  }

  function aggiornaCompagni() {
    var lista = [1, 2].map(function (i) {
      return pulisci((st.d['compagno_' + i + '_cognome'] || '') + ' ' + (st.d['compagno_' + i + '_nome'] || ''));
    }).filter(Boolean);
    st.i.compagni_tenda = lista;
    sporco.iscr = true;
  }

  // ---------------------------------------------------------------------------
  // Salvataggio automatico
  // ---------------------------------------------------------------------------
  function datiFiglio() {
    var r = {};
    ['nome', 'cognome', 'data_nascita', 'sesso', 'luogo_nascita', 'nazionalita', 'codice_fiscale'].forEach(function (k) {
      if (!Object.prototype.hasOwnProperty.call(st.f, k)) return;
      var v = st.f[k];
      if (typeof v === 'string') v = k === 'data_nascita' ? v : pulisci(v);
      if (k === 'codice_fiscale' && v) v = v.toUpperCase().replace(/\s/g, '');
      if (FIGLIO_VALIDI[k] ? FIGLIO_VALIDI[k](v) : true) r[k] = (v === '' ? null : v);
    });
    r.anagrafica = Object.assign({}, st.fa);
    return r;
  }

  function datiIscrizione() {
    return {
      dati: Object.assign({}, st.d),
      turno_id: st.i.turno_id || null,
      pagamento_modalita: st.i.pagamento_modalita || null,
      album: !!st.i.album,
      fattura: !!st.i.fattura,
      socio_aps_confermato: !!st.i.socio_aps_confermato,
      compagni_tenda: (st.i.compagni_tenda || []).slice(0, 2)
    };
  }

  function programma() {
    if (!modificabile) return;
    clearTimeout(timer);
    statoSalvataggio('Modifiche da salvare…');
    timer = setTimeout(salva, ATTESA_SALVATAGGIO);
  }

  function daSalvare() { return sporco.figlio || sporco.iscr || sporco.san; }

  function salva() {
    clearTimeout(timer); timer = null;
    clearTimeout(timerRiprova); timerRiprova = null;
    if (!modificabile) return Promise.resolve();
    if (inVolo) { rilancia = true; return inVolo; }
    if (!daSalvare()) return Promise.resolve();
    inVolo = invia().finally(function () {
      inVolo = null;
      if (rilancia && modificabile) { rilancia = false; salva(); }
    });
    return inVolo;
  }

  async function invia() {
    var pezzi = [];
    if (sporco.figlio) pezzi.push(['figlio', 'figlio', figlio.id, datiFiglio()]);
    if (sporco.iscr) pezzi.push(['iscr', 'iscrizione', iscr.id, datiIscrizione()]);
    if (sporco.san) pezzi.push(['san', 'iscrizione_sanitario', iscr.id, { dati: Object.assign({}, st.s) }]);
    pezzi.forEach(function (p) { sporco[p[0]] = false; });   // le modifiche che arrivano adesso li rimettono a true
    statoSalvataggio('Salvataggio…');
    try {
      for (var i = 0; i < pezzi.length; i++) {
        var p = pezzi[i];
        var chiave = p[1] === 'iscrizione_sanitario' ? 'iscrizione_id' : 'id';
        var r = await db.from(p[1]).update(p[3]).eq(chiave, p[2]).select(chiave);
        if (r.error) throw r.error;
        if (!r.data || !r.data.length) {
          solaLettura('Non è più possibile modificare questa iscrizione: le iscrizioni potrebbero essere state sospese o la segreteria ha già preso in carico la pratica. Ricarica la pagina per vedere lo stato aggiornato.');
          return;
        }
        pezzi[i] = null;
      }
      tentativi = 0;
      var ora = new Date();
      statoSalvataggio(daSalvare() ? 'Modifiche da salvare…' : 'Salvato alle ' + String(ora.getHours()).padStart(2, '0') + ':' + String(ora.getMinutes()).padStart(2, '0'));
    } catch (e) {
      // Quello che non e' partito torna da salvare; si riprova con attesa crescente.
      pezzi.forEach(function (p) { if (p) sporco[p[0]] = true; });
      if (e && e.code === '42501') {
        solaLettura('Non hai più i permessi per modificare questa iscrizione. Ricarica la pagina.');
        return;
      }
      tentativi++;
      statoSalvataggio('Non salvato: riprovo tra poco. Controlla la connessione.');
      timerRiprova = setTimeout(salva, Math.min(30000, 2000 * Math.pow(2, tentativi)));
    }
  }

  // Aspetta che tutto sia salvato (cambio passo). Dopo 3 giri lascia proseguire comunque.
  async function svuotaCoda() {
    for (var i = 0; i < 3 && modificabile && (daSalvare() || inVolo); i++) await salva();
  }

  function solaLettura(testo) {
    modificabile = false;
    clearTimeout(timer); clearTimeout(timerRiprova);
    tuttiICampi().forEach(function (n) {
      if (n.type === 'radio' || n.type === 'checkbox' || n.tagName === 'SELECT') n.disabled = true;
      else n.readOnly = true;
    });
    var b = $('banner-sola-lettura');
    b.textContent = testo;
    b.hidden = false;
    statoSalvataggio('');
  }

  // ---------------------------------------------------------------------------
  // Controlli per passo
  // ---------------------------------------------------------------------------
  function etichetta(n) {
    if (n.getAttribute('aria-label')) return n.getAttribute('aria-label');
    if (n.type === 'radio') {
      var g = n.closest('[data-gruppo]');
      var lg = g && g.querySelector('legend');
      return lg ? pulisci(lg.textContent) : 'Scelta';
    }
    if (n.type === 'checkbox') return pulisci(n.closest('label').textContent);
    var l = n.id && document.querySelector('label[for="' + n.id + '"]');
    return l ? pulisci(l.textContent) : n.id;
  }

  function controllaTipo(n, v) {
    switch (n.dataset.tipo) {
      case 'cf': return window.ISC_CF_VALIDO(String(v).toUpperCase().replace(/\s/g, '')) ? '' : 'codice fiscale non valido';
      case 'cap': return /^[0-9]{5}$/.test(v) ? '' : 'servono 5 cifre';
      case 'prov': return /^[A-Za-z]{2}$/.test(v) ? '' : 'sigla di 2 lettere (EE se all\'estero)';
      case 'tel': return /^[0-9+ ()./-]{6,30}$/.test(v) ? '' : 'numero non valido';
      case 'email': return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? '' : 'indirizzo non valido';
      case 'nascita-allievo': var a = etaAl(v); return a >= 5 && a <= 19 ? '' : 'data da controllare';
      case 'nascita-genitore': var g = etaAl(v); return g >= 18 && g <= 100 ? '' : 'data da controllare';
      case 'data-firma': return /^\d{4}-\d{2}-\d{2}$/.test(v) && v >= '2020-01-01' && v <= oggi() ? '' : 'data da controllare';
      case 'classe': return turnoDellaClasse(v) ? '' : 'nessun turno per questa classe';
      default: return '';
    }
  }

  // Elenco degli errori di un passo: [{ n: campo, testo }]
  function erroriPasso(num) {
    var sez = document.querySelector('.isc-passo[data-passo="' + num + '"]');
    if (!sez) return [];
    var out = [], gruppiVisti = {};
    Array.prototype.forEach.call(sez.querySelectorAll('[data-campo]'), function (n) {
      if (n.type === 'radio') {
        if (gruppiVisti[n.name]) return;
        gruppiVisti[n.name] = true;
        if (n.hasAttribute('data-obbl') && leggiCampo(n) == null) out.push({ n: n, testo: etichetta(n) });
        return;
      }
      var v = leggiCampo(n);
      if (n.hasAttribute('data-obbl') && vuoto(v)) { out.push({ n: n, testo: etichetta(n) }); return; }
      if (n.type !== 'checkbox' && !vuoto(v) && n.dataset.tipo) {
        var t = controllaTipo(n, pulisci(v));
        if (t) out.push({ n: n, testo: etichetta(n) + ': ' + t });
      }
    });
    return out;
  }

  function mostraErrori(lista) {
    lista.forEach(function (e) { e.n.setAttribute('aria-invalid', 'true'); });
    var nomi = lista.slice(0, 4).map(function (e) { return e.testo; }).join('; ');
    messaggio((lista.length === 1 ? 'Manca o va corretto: ' : 'Mancano o vanno corretti ' + lista.length + ' dati: ') +
      nomi + (lista.length > 4 ? '…' : '') + '.', 'errore');
    lista[0].n.focus();
  }

  // ---------------------------------------------------------------------------
  // Passi
  // ---------------------------------------------------------------------------
  function sezioni() { return Array.prototype.slice.call(document.querySelectorAll('.isc-passo')); }

  function disegnaStepper() {
    var ol = $('stepper');
    var nodi = sezioni().map(function (s) {
      var n = Number(s.dataset.passo);
      var li = el('li');
      if (n === passo) li.setAttribute('aria-current', 'step');
      else if (visitati[n] && n <= 6 && erroriPasso(n).length === 0) li.className = 'fatto';
      var b = el('button', { type: 'button' }, s.dataset.titolo);
      b.addEventListener('click', function () { vai(n); });
      li.appendChild(b);
      return li;
    });
    ol.replaceChildren.apply(ol, nodi);
    var corrente = document.querySelector('.isc-passo[data-passo="' + passo + '"]');
    $('stepper-mobile').textContent = 'Passo ' + passo + ' di ' + nPassi + ' · ' + corrente.dataset.titolo;
  }

  var navigando = false;
  async function vai(n, daAvanti) {
    if (n < 1 || n > nPassi || navigando) return;
    navigando = true;
    try { await vaiOra(n, daAvanti); } finally { navigando = false; }
  }

  async function vaiOra(n, daAvanti) {
    messaggio('');
    await svuotaCoda();
    visitati[passo] = true;
    passo = n;
    sezioni().forEach(function (s) { s.hidden = Number(s.dataset.passo) !== n; });
    var sez = document.querySelector('.isc-passo[data-passo="' + n + '"]');
    precompila(sez);
    if (n === 7) disegnaDocumenti();
    if (n === 8) disegnaRiepilogo();
    disegnaStepper();
    $('btn-indietro').hidden = n === 1;
    $('btn-avanti').hidden = n === nPassi;
    var titolo = sez.querySelector('.isc-passo__titolo');
    if (titolo) titolo.focus({ preventScroll: true });
    $('vista-wizard').scrollIntoView({ block: 'start', behavior: daAvanti ? 'smooth' : 'auto' });
    if (daSalvare()) programma();
  }

  function avanti() {
    if (modificabile && passo <= 6) {
      var e = erroriPasso(passo);
      if (e.length) { mostraErrori(e); return; }
    }
    vai(passo + 1, true);
  }

  // ---------------------------------------------------------------------------
  // Documenti e riepilogo
  // ---------------------------------------------------------------------------
  function disegnaDocumenti() {
    var per = {};
    documenti.forEach(function (d) { per[d.tipo] = d; });
    var fatti = 0;
    var righe = DOCUMENTI.map(function (x) {
      var d = per[x[0]];
      var li = el('li', null);
      var stato = 'mancante';
      if (d && d.caricato) {
        if (d.stato_verifica === 'da_rifare') { li.className = 'rifare'; stato = 'da rifare'; }
        else if (d.stato_verifica === 'ok') { li.className = 'verificato'; stato = 'verificato'; }
        else { li.className = 'caricato'; stato = 'caricato'; }
        if (x[0] !== 'foto' && d.stato_verifica !== 'da_rifare') fatti++;
      }
      li.appendChild(el('span', null, x[1]));
      li.appendChild(el('span', { class: 'isc-aiuto' }, '(' + stato + ')'));
      if (d && d.stato_verifica === 'da_rifare' && d.nota) li.appendChild(el('span', { class: 'isc-nota' }, 'Nota della segreteria: ' + d.nota));
      return li;
    });
    $('documenti-lista').replaceChildren.apply($('documenti-lista'), righe);
    var prog = $('documenti-progress');
    var barra = el('div', { class: 'isc-progress__barra', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '7', 'aria-valuenow': String(fatti), 'aria-label': 'Documenti obbligatori caricati' });
    var riemp = el('span');
    riemp.style.setProperty('--valore', Math.round(fatti / 7 * 100) + '%');
    barra.appendChild(riemp);
    prog.replaceChildren(el('span', null, fatti + '/7 documenti obbligatori'), barra);
  }

  async function disegnaRiepilogo() {
    var box = $('riepilogo-turno');
    var t = turni.filter(function (x) { return x.id === st.i.turno_id; })[0];
    var righe = [];
    righe.push(el('p', null, 'Allievo/a: ' + pulisci((st.f.nome || '') + ' ' + (st.f.cognome || ''))));
    righe.push(el('p', null, 'Stato dell\'iscrizione: ' + (STATI[iscr.stato] || iscr.stato)));
    if (t) {
      var album = st.i.album ? Number(stagione.prezzo_album || 0) : 0;
      righe.push(el('p', null, 'Turno proposto: ' + t.numero + '° turno, dal ' + dataIt(t.data_inizio) + ' al ' + dataIt(t.data_fine) + '.'));
      righe.push(el('p', null, 'Contributo: € ' + euro(t.prezzo) + (album ? ' + album € ' + euro(album) + ' = € ' + euro(Number(t.prezzo) + album) : '') +
        (st.i.fattura ? ' (con fattura si aggiunge il 22% di IVA)' : '') + '.'));
    } else {
      righe.push(el('p', null, 'Turno: scegli la classe al passo 2.'));
    }
    box.replaceChildren.apply(box, righe);

    var cont = $('riepilogo-mancanze');
    var ul = el('ul', { class: 'isc-wiz__mancanze' });
    for (var n = 1; n <= 6; n++) {
      var e = erroriPasso(n);
      if (!e.length) continue;
      var s = document.querySelector('.isc-passo[data-passo="' + n + '"]');
      var li = el('li');
      var b = el('button', { type: 'button', class: 'isc-link-btn' }, 'Passo ' + n + ' · ' + s.dataset.titolo);
      (function (num) { b.addEventListener('click', function () { vai(num); }); })(n);
      li.appendChild(b);
      li.appendChild(el('span', null, ': ' + e.map(function (x) { return x.testo; }).join('; ')));
      ul.appendChild(li);
    }
    var nomi = {};
    DOCUMENTI.forEach(function (x) { nomi[x[0]] = x[1]; });
    var r = await db.rpc('documenti_mancanti', { p_iscrizione: iscr.id });
    if (!r.error && r.data && r.data.length) {
      var li2 = el('li');
      var b2 = el('button', { type: 'button', class: 'isc-link-btn' }, 'Passo 7 · Documenti');
      b2.addEventListener('click', function () { vai(7); });
      li2.appendChild(b2);
      li2.appendChild(el('span', null, ': ' + r.data.map(function (k) { return nomi[k] || k; }).join('; ')));
      ul.appendChild(li2);
    }
    if (ul.childNodes.length) cont.replaceChildren(ul);
    else cont.replaceChildren(el('p', { class: 'isc-msg isc-msg--ok' }, 'Non manca niente: tutti i dati e i documenti ci sono.'));
  }

  // ---------------------------------------------------------------------------
  // Testi della stagione, turni, classi, farmaci
  // ---------------------------------------------------------------------------
  function scriviTesti() {
    var iban = (stagione.iban || '').replace(/(.{4})/g, '$1 ').trim();
    var testi = {
      anno: String(stagione.anno),
      edizione: stagione.edizione ? String(stagione.edizione) : '',
      scadenza: stagione.scadenza_documenti ? dataIt(stagione.scadenza_documenti) : 'data da definire',
      presenza: stagione.pagamento_presenza || 'data da definire',
      firma_lettera: stagione.firma_lettera || 'Il Direttivo',
      iban: iban || 'in arrivo',
      prezzo_album: euro(stagione.prezzo_album),
      anno_scolastico: (stagione.anno - 1) + '/' + stagione.anno
    };
    Array.prototype.forEach.call(document.querySelectorAll('[data-testo]'), function (n) {
      n.textContent = testi[n.dataset.testo] || '';
    });
  }

  function disegnaTurni() {
    var tb = $('tabella-turni').querySelector('tbody');
    tb.replaceChildren.apply(tb, turni.map(function (t) {
      var tr = el('tr');
      tr.appendChild(el('td', null, t.numero + '° turno'));
      tr.appendChild(el('td', null, (t.classi || []).map(etichettaClasse).join(', ')));
      tr.appendChild(el('td', null, dataIt(t.data_inizio) + ' – ' + dataIt(t.data_fine)));
      tr.appendChild(el('td', null, '€ ' + euro(t.prezzo) + ' iva esclusa'));
      return tr;
    }));
    var sel = $('classe');
    turni.forEach(function (t) {
      (t.classi || []).forEach(function (c) {
        if (Array.prototype.some.call(sel.options, function (o) { return o.value === c; })) return;
        sel.appendChild(el('option', { value: c }, etichettaClasse(c)));
      });
    });
  }

  function creaFarmaci() {
    var tb = $('farmaci');
    for (var i = 1; i <= 4; i++) {
      var tr = el('tr');
      [['nome', 'nome del farmaco'], ['posologia', 'posologia'], ['note', 'note']].forEach(function (x) {
        var td = el('td');
        td.appendChild(el('input', { type: 'text', id: 'farmaco-' + i + '-' + x[0], maxlength: '200',
          'aria-label': 'Farmaco ' + i + ', ' + x[1], 'data-campo': 's:farmaco_' + i + '_' + x[0] }));
        tr.appendChild(td);
      });
      tb.appendChild(tr);
    }
  }

  // ---------------------------------------------------------------------------
  // Caricamento
  // ---------------------------------------------------------------------------
  function famigliaCompleta(g) {
    var a = (g && g.anagrafica) || {};
    return !!g && ['nome', 'cognome', 'codice_fiscale', 'telefono'].every(function (k) { return pulisci(g[k]); }) &&
      ['data_nascita', 'luogo_nascita', 'provincia_nascita', 'indirizzo', 'cap', 'comune', 'provincia'].every(function (k) { return pulisci(a[k]); });
  }

  var COLONNE_ISCR = 'id, stato, turno_id, dati, compagni_tenda, pagamento_modalita, album, fattura, socio_aps_confermato, tenda, posto_riservato';

  async function trovaOCreaIscrizione() {
    var q = function () {
      return db.from('iscrizione').select(COLONNE_ISCR).eq('figlio_id', figlio.id).eq('stagione_anno', stagione.anno).maybeSingle();
    };
    var r = await q();
    if (r.error) throw r.error;
    if (r.data || stagione.stato !== 'aperta') return r.data;
    var ins = await db.from('iscrizione').insert({ figlio_id: figlio.id, stagione_anno: stagione.anno }).select(COLONNE_ISCR).single();
    if (ins.error && ins.error.code === '23505') { r = await q(); if (r.error) throw r.error; return r.data; } // seconda scheda aperta
    if (ins.error) throw ins.error;
    return ins.data;
  }

  async function trovaOCreaSanitario() {
    var q = function () { return db.from('iscrizione_sanitario').select('dati').eq('iscrizione_id', iscr.id).maybeSingle(); };
    var r = await q();
    if (r.error) throw r.error;
    if (r.data || !modificabile) return r.data ? r.data.dati : {};
    var ins = await db.from('iscrizione_sanitario').insert({ iscrizione_id: iscr.id, dati: {} }).select('dati').single();
    if (ins.error && ins.error.code === '23505') { r = await q(); if (r.error) throw r.error; return r.data ? r.data.dati : {}; }
    if (ins.error) throw ins.error;
    return ins.data.dati;
  }

  function testoSolaLettura() {
    if (stagione.stato === 'in_revisione') return 'Le iscrizioni ' + stagione.anno + ' sono sospese per un aggiornamento: per ora puoi solo leggere. Riprova tra qualche giorno.';
    if (stagione.stato !== 'aperta') return 'Le iscrizioni ' + stagione.anno + ' sono chiuse: puoi solo leggere i dati inseriti.';
    if (iscr.stato === 'doc_da_rifare') return 'Un documento è da rifare: lo potrai ricaricare al passo Documenti. Gli altri dati non si cambiano più da qui; per correzioni scrivi a iscrizioni@campoalpinialmenno.it.';
    return 'Iscrizione ' + (STATI[iscr.stato] || iscr.stato).toLowerCase() + ': i dati non si cambiano più da qui. Per correzioni scrivi a iscrizioni@campoalpinialmenno.it.';
  }

  async function carica(idFiglio) {
    var rs = await Promise.all([
      db.from('stagione').select('anno, edizione, stato, iban, prezzo_album, scadenza_documenti, pagamento_presenza, firma_lettera').neq('stato', 'archiviata').maybeSingle(),
      db.from('genitore').select('nome, cognome, codice_fiscale, telefono, anagrafica, genitore2').eq('id', utenteId).maybeSingle(),
      db.from('figlio').select('id, nome, cognome, data_nascita, sesso, luogo_nascita, nazionalita, codice_fiscale, anagrafica').eq('id', idFiglio).maybeSingle()
    ]);
    rs.forEach(function (r) { if (r.error) throw r.error; });
    stagione = rs[0].data; genitore = rs[1].data; figlio = rs[2].data;
    if (!figlio) return errore('Questo figlio non risulta nel tuo account. Torna all\'area genitori e scegli il figlio da iscrivere.');
    if (!stagione) return errore('Le iscrizioni al campo non sono ancora aperte.');
    var t = await db.from('turno').select('id, numero, classi, data_inizio, data_fine, prezzo').eq('stagione_anno', stagione.anno).order('numero');
    if (t.error) throw t.error;
    turni = t.data || [];

    iscr = await trovaOCreaIscrizione();
    if (!iscr) {
      return errore(stagione.stato === 'bozza'
        ? 'Le iscrizioni ' + stagione.anno + ' apriranno a breve.'
        : stagione.stato === 'in_revisione'
          ? 'Le iscrizioni ' + stagione.anno + ' sono sospese per un aggiornamento. Riprova tra qualche giorno.'
          : 'Le iscrizioni ' + stagione.anno + ' sono chiuse.');
    }
    modificabile = iscr.stato === 'bozza' && stagione.stato === 'aperta';
    if (modificabile && !famigliaCompleta(genitore)) {
      return errore('Prima di iscrivere un figlio completa i dati della famiglia nell\'area genitori (sezione "Dati della famiglia").');
    }
    var sanitario = await trovaOCreaSanitario();
    var d = await db.from('documento').select('tipo, caricato, stato_verifica, nota').eq('iscrizione_id', iscr.id);
    if (d.error) throw d.error;
    documenti = d.data || [];

    st.f = {};
    ['nome', 'cognome', 'data_nascita', 'sesso', 'luogo_nascita', 'nazionalita', 'codice_fiscale'].forEach(function (k) { st.f[k] = figlio[k]; });
    st.fa = Object.assign({}, figlio.anagrafica || {});
    st.d = Object.assign({}, iscr.dati || {});
    st.i = { turno_id: iscr.turno_id, pagamento_modalita: iscr.pagamento_modalita, album: iscr.album, fattura: iscr.fattura,
      socio_aps_confermato: iscr.socio_aps_confermato, compagni_tenda: iscr.compagni_tenda || [] };
    st.s = Object.assign({}, sanitario || {});

    scriviTesti();
    disegnaTurni();
    creaFarmaci();
    nPassi = sezioni().length;
    riempiForm();
    mostraTurno();
    if (iscr.tenda) $('tenda-org').value = iscr.tenda;
    $('wiz-titolo').textContent = 'Iscrizione di ' + figlio.nome + ' al campo ' + stagione.anno;
    document.title = 'Iscrizione di ' + figlio.nome + ' — Campo Scuola Giovani Alpini';
    if (!modificabile) solaLettura(testoSolaLettura());
    else if (!Object.keys(st.d).length) $('lettera-guida').open = true;   // prima volta: la guida aperta
    mostra('vista-wizard');
    passo = 0;
    await vai(1);
    $('wiz-titolo').focus({ preventScroll: true });
  }

  // ---------------------------------------------------------------------------
  // Avvio
  // ---------------------------------------------------------------------------
  function collega() {
    var form = $('form-iscrizione');
    form.addEventListener('submit', function (e) { e.preventDefault(); });
    var su = function (ev) {
      var n = ev.target;
      if (!n || !n.dataset || !n.dataset.campo || !modificabile) return;
      if (ev.type === 'change') normalizza(n);
      aggiornaStato(n);
      programma();
    };
    form.addEventListener('input', su);
    form.addEventListener('change', su);
    $('btn-avanti').addEventListener('click', avanti);
    $('btn-indietro').addEventListener('click', function () { vai(passo - 1, true); });
    document.querySelectorAll('[data-vai-passo]').forEach(function (a) {
      a.addEventListener('click', function (e) { e.preventDefault(); vai(Number(a.dataset.vaiPasso)); });
    });
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') salva(); });
    window.addEventListener('pagehide', function () { salva(); });
    window.addEventListener('beforeunload', function (e) {
      if (modificabile && (daSalvare() || inVolo)) { salva(); e.preventDefault(); e.returnValue = ''; }
    });
  }

  async function avvia() {
    if (!cfg || !window.supabase) return errore('L\'area iscrizioni non è disponibile da questo indirizzo.');
    var idFiglio = new URLSearchParams(window.location.search).get('figlio') || '';
    if (!UUID.test(idFiglio)) return errore('Collegamento non valido. Torna all\'area genitori e scegli il figlio da iscrivere.');
    if (cfg.nome !== 'produzione') {
      var b = $('banner-ambiente');
      b.textContent = 'Ambiente di prova (' + cfg.nome + '): i dati inseriti qui non sono iscrizioni vere.';
      b.hidden = false;
    }
    db = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, {
      auth: { flowType: 'implicit', detectSessionInUrl: false, persistSession: true, autoRefreshToken: true }
    });
    var s = (await db.auth.getSession()).data.session;
    if (!s) { window.location.replace('area-genitori.html'); return; }
    var meta = s.user.app_metadata || {};
    if (meta.role === 'staff') return errore('Questo è l\'account della segreteria: le iscrizioni si gestiscono dal pannello di segreteria.');
    utenteId = s.user.id;
    utenteEmail = s.user.email || '';
    // Uscita o cambio di account (anche da un'altra scheda): la pagina non resta aperta sui dati.
    db.auth.onAuthStateChange(function (evento, sessione) {
      if (!sessione || sessione.user.id !== utenteId) {
        modificabile = false;
        setTimeout(function () { window.location.replace('area-genitori.html'); }, 0);
      }
    });
    collega();
    await carica(idFiglio);
  }

  function avviaSicuro() {
    avvia().catch(function () {
      errore('L\'iscrizione non si è caricata. Ricarica la pagina; se succede ancora scrivi a iscrizioni@campoalpinialmenno.it.');
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', avviaSicuro);
  else avviaSicuro();
})();
