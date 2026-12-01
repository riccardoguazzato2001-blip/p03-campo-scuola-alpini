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
  // Colonne di `figlio` che il DB vuole sempre valide (not null / check): si mandano solo se lo sono,
  // altrimenti restano "da salvare" e la pagina lo dice (mai "Salvato"). Il CF vuoto non cancella quello
  // registrato: e' obbligatorio, si salva solo quando e' valido. Review E34 5.4 M2.
  var FIGLIO_VALIDI = {
    nome: function (v) { return !!v && v.length <= 80; },
    cognome: function (v) { return !!v && v.length <= 80; },
    data_nascita: function (v) { return /^\d{4}-\d{2}-\d{2}$/.test(v || '') && v > '2000-01-01'; },
    codice_fiscale: function (v) { return window.ISC_CF_VALIDO(v || ''); },
    sesso: function (v) { return v === 'M' || v === 'F'; }
  };
  var TENTATIVI_MAX = 8;
  var TIMEOUT_RETE = 15000;

  var db = null;
  var utenteId = null;
  var utenteEmail = '';
  var stagione = null, turni = [], genitore = null, figlio = null, iscr = null, documenti = [];
  var modificabile = false;
  var passo = 1, nPassi = 0;
  var visitati = {};
  var st = { f: {}, fa: {}, d: {}, i: {}, s: {} };
  // Chiavi cambiate e non ancora salvate, per parte. Si manda solo questo: il DB le unisce (salva_bozza).
  var cambiati = { f: {}, fa: {}, d: {}, i: {}, s: {} };
  var timer = null, inVolo = null, rilancia = false, tentativi = 0, timerRiprova = null;
  var paginaNascosta = false;   // fetch con keepalive mentre la pagina va via (M5)
  var ultimoGiroRete = false;   // l'ultimo salvataggio e' fallito per la rete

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
    st[c.p][c.k] = v;
    cambiati[c.p][c.k] = true;
    if (c.p === 'd' && c.k === 'classe') aggiornaTurno();
    if (c.p === 'd' && /^compagno_/.test(c.k)) aggiornaCompagni();
    if (c.p === 'd' && /^aps_/.test(c.k)) { st.i.socio_aps_confermato = erroriPasso(6).length === 0; cambiati.i.socio_aps_confermato = true; }
    // Gruppi radio: lo stato di errore va tolto a tutto il gruppo (B4).
    gruppoDi(n).forEach(function (x) { x.removeAttribute('aria-invalid'); descrittoDa(x, false); });
  }

  // Aggiunge o toglie solo il riferimento a #msg-passo, senza perdere gli altri (es. avviso genitore 2).
  function descrittoDa(n, si) {
    var t = (n.getAttribute('aria-describedby') || '').split(/\s+/).filter(function (x) { return x && x !== 'msg-passo'; });
    if (si) t.push('msg-passo');
    if (t.length) n.setAttribute('aria-describedby', t.join(' ')); else n.removeAttribute('aria-describedby');
  }

  function gruppoDi(n) {
    if (n.type !== 'radio') return [n];
    return Array.prototype.slice.call($('form-iscrizione').querySelectorAll('input[type="radio"][name="' + n.name + '"]'));
  }

  function turnoDellaClasse(classe) {
    var c = String(classe || '').trim().toUpperCase();
    if (!c) return null;
    for (var i = 0; i < turni.length; i++) if ((turni[i].classi || []).indexOf(c) >= 0) return turni[i];
    return null;
  }

  function aggiornaTurno() {
    var t = turnoDellaClasse(st.d.classe);
    if ((t ? t.id : null) !== st.i.turno_id) { st.i.turno_id = t ? t.id : null; cambiati.i.turno_id = true; }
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
    cambiati.i.compagni_tenda = true;
  }

  // ---------------------------------------------------------------------------
  // Salvataggio automatico
  // ---------------------------------------------------------------------------
  // Valore di una colonna di figlio come lo vuole il DB.
  function valoreFiglio(k) {
    var v = st.f[k];
    if (typeof v !== 'string') return v;
    if (k === 'codice_fiscale') return v.toUpperCase().replace(/\s/g, '');
    if (k === 'data_nascita') return v;
    v = pulisci(v);
    return v === '' ? null : v;   // un solo modo di dire "vuoto" per lo staff e gli export (E34 giro 2 B-f)
  }

  // Colonne di figlio cambiate ma non salvabili perche' non valide (restano da salvare).
  function figlioNonValidi() {
    return Object.keys(cambiati.f).filter(function (k) { return FIGLIO_VALIDI[k] && !FIGLIO_VALIDI[k](valoreFiglio(k)); });
  }

  // Le parti da mandare adesso: { b: bersaglio, prese: [[parte, chiave]], colonne, toppa }.
  function preparaParti() {
    var parti = [];
    var nonValidi = figlioNonValidi();
    var col = {}, toppa = {}, prese = [];
    Object.keys(cambiati.f).forEach(function (k) {
      if (nonValidi.indexOf(k) >= 0) return;
      col[k] = valoreFiglio(k); prese.push(['f', k]);
    });
    Object.keys(cambiati.fa).forEach(function (k) { toppa[k] = st.fa[k]; prese.push(['fa', k]); });
    if (prese.length) parti.push({ b: 'figlio', prese: prese, colonne: col, toppa: toppa });

    col = {}; toppa = {}; prese = [];
    Object.keys(cambiati.i).forEach(function (k) {
      var v = st.i[k];
      if (k === 'compagni_tenda') v = (v || []).slice(0, 2);
      else if (k === 'album' || k === 'fattura' || k === 'socio_aps_confermato') v = !!v;
      else v = v || null;
      col[k] = v; prese.push(['i', k]);
    });
    Object.keys(cambiati.d).forEach(function (k) { toppa[k] = st.d[k]; prese.push(['d', k]); });
    if (prese.length) parti.push({ b: 'iscrizione', prese: prese, colonne: col, toppa: toppa });

    toppa = {}; prese = [];
    Object.keys(cambiati.s).forEach(function (k) { toppa[k] = st.s[k]; prese.push(['s', k]); });
    if (prese.length) parti.push({ b: 'sanitario', prese: prese, colonne: null, toppa: toppa });
    return parti;
  }

  function programma() {
    if (!modificabile) return;
    clearTimeout(timer);
    statoSalvataggio('Modifiche da salvare…');
    timer = setTimeout(salva, ATTESA_SALVATAGGIO);
  }

  function daSalvare() {
    return ['f', 'fa', 'd', 'i', 's'].some(function (p) { return Object.keys(cambiati[p]).length > 0; });
  }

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

  // rete: si riprova; jwt: si rinnova la sessione e si riprova; fisso: inutile riprovare da soli.
  // Review E34 5.4 M3.
  function tipoErrore(r) {
    var e = r.error || {};
    if (!r.status || r.status >= 500 || e.name === 'AbortError') return 'rete';
    if (r.status === 401 || e.code === 'PGRST301' || e.code === 'PGRST303') return 'jwt';
    if (e.code === '42501') return 'permesso';
    return 'fisso';
  }

  async function invia() {
    var parti = preparaParti();
    // Tolte prima di partire: le modifiche che arrivano durante il volo le rimettono.
    parti.forEach(function (x) { x.prese.forEach(function (pk) { delete cambiati[pk[0]][pk[1]]; }); });
    var esiti = { rete: false, jwt: false, fisso: false };
    if (parti.length) statoSalvataggio('Salvataggio…');
    // Una chiamata per parte: un errore su una non blocca le altre.
    for (var i = 0; i < parti.length && modificabile; i++) {
      var x = parti[i], r;
      try {
        var q = db.rpc('salva_bozza', { p_iscrizione: iscr.id, p_bersaglio: x.b, p_colonne: x.colonne, p_toppa: x.toppa });
        // Tempo massimo: con una rete appesa il cambio di passo non resta bloccato (M6).
        if (window.AbortSignal && typeof AbortSignal.timeout === 'function') q = q.abortSignal(AbortSignal.timeout(TIMEOUT_RETE));
        r = await q;
      } catch (e) {
        r = { error: e, status: 0 };
      }
      if (!r.error && r.data === 0) {
        solaLettura('Non è più possibile modificare questa iscrizione: le iscrizioni potrebbero essere state sospese o la segreteria ha già preso in carico la pratica. Ricarica la pagina per vedere lo stato aggiornato.');
        return;
      }
      if (r.error) {
        x.prese.forEach(function (pk) { cambiati[pk[0]][pk[1]] = true; });
        var t = tipoErrore(r);
        if (t === 'permesso') { solaLettura('Non hai più i permessi per modificare questa iscrizione. Ricarica la pagina.'); return; }
        esiti[t] = true;
        if (t === 'rete' || t === 'jwt') {
          // Rete giu': inutile aspettare il tempo massimo anche per le altre parti (E34 giro 2 B-a).
          parti.slice(i + 1).forEach(function (y) { y.prese.forEach(function (pk) { cambiati[pk[0]][pk[1]] = true; }); });
          break;
        }
      }
    }
    ultimoGiroRete = esiti.rete || esiti.jwt;
    if (!modificabile) return;
    if (esiti.jwt) {
      var rs = await db.auth.refreshSession();
      var ritentabile = rs.error && (rs.error.name === 'AuthRetryableFetchError' || !rs.error.status);
      if (rs.error && !ritentabile) {
        solaLettura('La sessione è scaduta: accedi di nuovo dall\'area genitori. Le modifiche degli ultimi secondi potrebbero non essere salvate.');
        return;
      }
      esiti.rete = true;
    }
    if (esiti.fisso) {
      statoSalvataggio('Alcuni dati non si salvano. Ricarica la pagina; se succede ancora scrivi a iscrizioni@campoalpinialmenno.it.');
      return;
    }
    if (esiti.rete) {
      tentativi++;
      if (tentativi <= TENTATIVI_MAX) {
        statoSalvataggio('Non salvato: riprovo tra poco. Controlla la connessione.');
        timerRiprova = setTimeout(salva, Math.min(30000, 2000 * Math.pow(2, tentativi)));
      } else {
        statoSalvataggio('Non salvato: controlla la connessione. Riprovo alla prossima modifica.');
      }
      return;
    }
    tentativi = 0;
    var nonValidi = figlioNonValidi();
    if (nonValidi.length) {
      statoSalvataggio('Salvato tutto tranne: ' + nonValidi.map(function (k) {
        var n = document.querySelector('[data-campo="f:' + k + '"]');
        return n ? etichetta(n) : k;
      }).join(', ') + ' (da completare o correggere).');
      return;
    }
    var ora = new Date();
    statoSalvataggio(daSalvare() ? 'Modifiche da salvare…'
      : 'Salvato alle ' + String(ora.getHours()).padStart(2, '0') + ':' + String(ora.getMinutes()).padStart(2, '0'));
  }

  // Aspetta che tutto sia salvato (cambio passo). Massimo 3 giri, e ogni chiamata ha un tempo massimo.
  // Se un giro fallisce per la rete non si insiste: il passo cambia e il salvataggio riprova da solo.
  // Limite noto (E34 giro 2 B-d): su pagehide con un salvataggio gia' in volo, le modifiche dell'ultimo
  // secondo partono solo dopo la sua risposta e possono perdersi se la pagina e' gia' chiusa.
  async function svuotaCoda() {
    for (var i = 0; i < 3 && modificabile && (daSalvare() || inVolo); i++) {
      await salva();
      if (ultimoGiroRete) break;
    }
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
    if (n.type === 'checkbox') {
      var t = pulisci(n.closest('label').textContent);
      return t.length > 70 ? t.slice(0, 67).replace(/\s+\S*$/, '') + '…' : t;   // le spunte APS hanno frasi lunghe
    }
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
    lista.forEach(function (e) {
      gruppoDi(e.n).forEach(function (x) { x.setAttribute('aria-invalid', 'true'); descrittoDa(x, true); });
    });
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
      var b = el('button', { type: 'button' }, s.dataset.titolo);
      if (n === passo) { li.setAttribute('aria-current', 'step'); b.setAttribute('aria-current', 'step'); }
      else if (visitati[n] && n <= 6 && erroriPasso(n).length === 0) { li.className = 'fatto'; b.appendChild(el('span', { class: 'sr-only' }, ', completato')); }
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
  // Stesso criterio di puo_caricare_doc nel DB (il Worker ricontrolla comunque): stagione aperta e
  // pratica in bozza, oppure in "doc da rifare" solo per i documenti mancanti o da rifare.
  // Un documento gia' verificato non si sostituisce. La ricevuta e' del 5.8.
  function puoCaricare(d) {
    if (!modificabile && iscr.stato !== 'doc_da_rifare') return false;
    if (stagione.stato !== 'aperta') return false;
    var fatto = d && d.caricato;
    if (fatto && d.stato_verifica === 'ok') return false;
    if (iscr.stato === 'bozza') return true;
    return iscr.stato === 'doc_da_rifare' && (!fatto || d.stato_verifica === 'da_rifare');
  }

  // Stato di ogni riga per tipo, tenuto fuori dal DOM: la lista si ridisegna (dopo un caricamento, al
  // ritorno sul passo 7) e messaggi, avanzamento e file aperti non devono perdersi. Review E34 5.5 B3.
  var righe = {};
  function statoRiga(tipo) {
    if (!righe[tipo]) righe[tipo] = { gen: 0, occupato: false, vedendo: false, testo: '', errore: false, fase: '', progresso: null, apri: null, ui: null };
    return righe[tipo];
  }
  function chiudiVista(r) {
    if (r.apri) URL.revokeObjectURL(r.apri.url);
    r.apri = null;
  }
  function inCorso() {
    return Object.keys(righe).some(function (t) { return righe[t].occupato; });
  }
  function rigaDi(tipo) {
    var r = statoRiga(tipo);
    var ui = function () { return r.ui; };
    return {
      stato: function (t, e) { r.testo = t || ''; r.errore = !!e; r.fase = ''; if (ui()) ui().mostra(); },
      fase: function (t) { r.fase = t || ''; if (ui()) ui().mostra(); },
      progresso: function (v) { r.progresso = v; if (ui()) ui().mostra(); },
      occupato: function (si) { r.occupato = si; if (!si) { r.progresso = null; r.fase = ''; } if (ui()) ui().mostra(); }
    };
  }

  // Token valido dell'utente della pagina. Lancia {status}: 401 senza sessione, 0 se il rinnovo
  // fallisce per la rete (non e' una sessione scaduta: review E34 5.5 B2).
  async function tokenAttuale() {
    var r = await db.auth.getSession();
    if (r.error) throw { status: r.error.status === 400 || r.error.status === 401 ? 401 : 0 };
    var s = r.data.session;
    if (!s || s.user.id !== utenteId) throw { status: 401 };
    return s.access_token;
  }

  async function caricaDocumento(tipo, files) {
    var U = window.ISC_UPLOAD;
    var riga = rigaDi(tipo);
    var p = U.pianifica(files, tipo);
    if (p.errore) return riga.stato(p.errore, true);
    // Un caricamento alla volta in tutta la pagina: 12 foto da 12 MP in due righe insieme
    // raddoppiano la memoria sul telefono (review E34 5.5 B6).
    if (inCorso()) return riga.stato('Attendi la fine del caricamento in corso, poi riprova.', true);
    var idIscr = iscr.id;   // se intanto la pagina cambia iscrizione o utente, non si tocca piu' niente
    riga.occupato(true);
    riga.stato(files.length > 1 ? 'Preparo il PDF con ' + files.length + ' foto…' : 'Preparo il file…');
    try {
      var pronto = await U.prepara(files, tipo, function (t) { riga.fase(t); });
      var token = await tokenAttuale();
      riga.stato('Invio in corso…');
      var r = await U.invia({
        workerUrl: cfg.workerUrl, token: token, iscrizione: idIscr, tipo: tipo, blob: pronto.blob,
        onProgresso: function (x) { riga.progresso(x); }
      });
      if (iscr.id !== idIscr) return;
      if (r.status !== 201) return riga.stato(U.messaggioErrore(r.status), true);
      // Il file e' salvato: l'elenco si aggiorna dalla risposta del Worker, senza una seconda
      // richiesta che potrebbe fallire e far credere a un errore (review E34 5.5 M3).
      var c = r.corpo || {};
      documenti = documenti.filter(function (x) { return x.tipo !== tipo; });
      documenti.push({ id: c.id, tipo: tipo, caricato: true, stato_verifica: c.stato_verifica || 'da_verificare', nota: null });
      statoRiga(tipo).gen++;   // un "Vedi" ancora in volo mostrerebbe il file vecchio (review E34 5.5 N1)
      chiudiVista(statoRiga(tipo));
      riga.occupato(false);
      riga.stato('Caricato' + (pronto.pagine > 1 ? ' (' + pronto.pagine + ' pagine)' : '') + '.');
      if (passo === 7) disegnaDocumenti();
    } catch (e) {
      riga.stato(U.testoErrore(e), true);
    } finally {
      if (statoRiga(tipo).occupato) riga.occupato(false);
    }
  }

  // "Vedi" senza popup: Safari blocca window.open dopo un'attesa e Chrome Android non apre i PDF
  // in blob:. Le immagini si vedono nella riga, i PDF diventano un link da toccare (review E34 5.5 M1-M2).
  async function vediDocumento(d) {
    var U = window.ISC_UPLOAD;
    var r = statoRiga(d.tipo), riga = rigaDi(d.tipo);
    if (r.vedendo) return;
    if (r.occupato) return riga.stato('Attendi la fine del caricamento, poi riprova.', true);
    r.vedendo = true;
    var gen = r.gen;
    riga.stato('Apro il file…');
    try {
      var token = await tokenAttuale();
      var blob = await U.scarica({ workerUrl: cfg.workerUrl, token: token, documento: d.id });
      if (gen !== r.gen) return riga.stato('');   // nel frattempo il file e' stato sostituito
      chiudiVista(r);
      r.apri = { url: URL.createObjectURL(blob), pdf: blob.type === 'application/pdf' };
      riga.stato(r.apri.pdf ? 'File pronto: tocca "Apri il PDF".' : '');
    } catch (e) {
      riga.stato(U.testoErrore(e), true);
    } finally {
      r.vedendo = false;
      if (r.ui) r.ui.mostra();
    }
  }

  function rigaDocumento(x, d) {
    var tipo = x[0];
    var r = statoRiga(tipo);
    var li = el('li', { 'data-tipo': tipo });
    var stato = 'mancante';
    if (d && d.caricato) {
      if (d.stato_verifica === 'da_rifare') { li.className = 'rifare'; stato = 'da rifare'; }
      else if (d.stato_verifica === 'ok') { li.className = 'verificato'; stato = 'verificato'; }
      else { li.className = 'caricato'; stato = 'caricato'; }
    }
    var idTesto = 'doc-' + tipo;
    li.appendChild(el('span', { id: idTesto }, x[1]));
    li.appendChild(el('span', { class: 'isc-aiuto' }, '(' + stato + ')'));
    if (d && d.stato_verifica === 'da_rifare' && d.nota) li.appendChild(el('span', { class: 'isc-nota' }, 'Nota della segreteria: ' + d.nota));

    var azioni = el('div', { class: 'isc-doc__azioni' });
    var msg = el('span', { class: 'isc-doc__stato', role: 'status', 'aria-live': 'polite' });
    // Le fasi ("Preparo la pagina 3 di 12…") si vedono ma non si annunciano: con 12 foto sarebbero decine (B5).
    var fase = el('span', { class: 'isc-doc__fase', 'aria-hidden': 'true' });
    var barra = el('div', { class: 'isc-progress__barra isc-doc__barra', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-labelledby': idTesto });
    var riemp = el('span');
    barra.appendChild(riemp);
    var vista = el('div', { class: 'isc-doc__vista' });
    var lab = null;
    if (puoCaricare(d)) {
      var idInput = 'file-' + tipo;
      var input = el('input', { type: 'file', id: idInput, class: 'sr-only', accept: 'image/*,application/pdf', 'aria-describedby': idTesto });
      if (tipo !== 'foto') input.multiple = true;
      lab = el('label', { for: idInput, class: 'isc-btn isc-btn-secondary isc-doc__carica' }, d && d.caricato ? 'Sostituisci' : 'Carica');
      // L'input non si disabilita mai durante l'invio (il fuoco finirebbe sul body, B4): lo blocca lo stato.
      input.addEventListener('change', function () {
        var files = Array.prototype.slice.call(input.files || []);
        input.value = '';   // si puo' riscegliere lo stesso file dopo un errore
        if (!files.length) return;
        caricaDocumento(tipo, files);
      });
      azioni.appendChild(input);
      azioni.appendChild(lab);
    }
    if (d && d.caricato && d.id) {
      var vedi = el('button', { type: 'button', class: 'isc-link-btn isc-doc__vedi', 'aria-describedby': idTesto }, 'Vedi');
      vedi.addEventListener('click', function () { vediDocumento(d); });
      azioni.appendChild(vedi);
    }
    if (azioni.childNodes.length) li.appendChild(azioni);
    li.appendChild(barra);
    li.appendChild(fase);
    li.appendChild(msg);
    li.appendChild(vista);

    r.ui = {
      mostra: function () {
        li.dataset.occupato = r.occupato ? 'true' : 'false';
        if (lab) lab.classList.toggle('isc-doc__carica--occupato', r.occupato);
        barra.hidden = r.progresso == null;
        if (r.progresso != null) {
          var n = Math.round(r.progresso * 100);
          barra.setAttribute('aria-valuenow', String(n));
          riemp.style.setProperty('--valore', n + '%');
        }
        fase.textContent = r.fase;
        if (msg.textContent !== r.testo) msg.textContent = r.testo;
        msg.classList.toggle('isc-doc__stato--errore', r.errore);
        if (!r.apri) { vista.replaceChildren(); delete vista.dataset.url; return; }
        if (vista.dataset.url === r.apri.url) return;
        vista.dataset.url = r.apri.url;
        var nodo = r.apri.pdf
          ? el('a', { href: r.apri.url, download: tipo + '.pdf', class: 'isc-btn isc-btn-secondary' }, 'Apri il PDF')
          : el('img', { src: r.apri.url, alt: 'Anteprima: ' + x[1], class: 'isc-doc__anteprima' });
        // Un documento di un minore non resta a schermo senza un modo per toglierlo (N2).
        var nascondi = el('button', { type: 'button', class: 'isc-link-btn', 'aria-describedby': idTesto }, 'Nascondi');
        nascondi.addEventListener('click', function () {
          chiudiVista(r);
          r.testo = '';
          r.ui.mostra();
          var v = li.querySelector('.isc-doc__vedi');
          if (v) v.focus({ preventScroll: true });
        });
        vista.replaceChildren(nodo, nascondi);
      }
    };
    // Il testo della regione live si scrive dopo l'inserimento nel DOM, altrimenti spesso non si legge (B4).
    var testo = r.testo;
    r.testo = '';
    r.ui.mostra();
    r.testo = testo;
    requestAnimationFrame(function () { if (r.ui) r.ui.mostra(); });
    return li;
  }

  function disegnaDocumenti() {
    var per = {};
    documenti.forEach(function (d) { per[d.tipo] = d; });
    var fatti = 0;
    documenti.forEach(function (d) {
      if (d.caricato && d.tipo !== 'foto' && d.tipo !== 'ricevuta' && d.stato_verifica !== 'da_rifare') fatti++;
    });
    // Il fuoco resta sullo stesso controllo della stessa riga dopo il ridisegno (review E34 5.5 B4).
    var lista = $('documenti-lista');
    var att = document.activeElement, fuoco = null;
    if (att && lista.contains(att)) {
      var li0 = att.closest('li[data-tipo]');
      fuoco = { tipo: li0 && li0.dataset.tipo, sel: att.tagName === 'INPUT' ? 'input[type=file]' : att.classList.contains('isc-doc__vedi') ? '.isc-doc__vedi' : 'a[download]' };
    }
    var nuove = DOCUMENTI.map(function (x) { return rigaDocumento(x, per[x[0]]); });
    lista.replaceChildren.apply(lista, nuove);
    if (fuoco && fuoco.tipo) {
      var n = lista.querySelector('li[data-tipo="' + fuoco.tipo + '"] ' + fuoco.sel) || lista.querySelector('li[data-tipo="' + fuoco.tipo + '"] input, li[data-tipo="' + fuoco.tipo + '"] button');
      if (n) n.focus({ preventScroll: true });
    }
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
    if (r.error) ul.appendChild(el('li', null, 'Non è stato possibile controllare i documenti: riprova più tardi.'));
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
        td.appendChild(el('input', { type: 'text', id: 'farmaco-' + i + '-' + x[0], maxlength: '200', autocomplete: 'off',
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
    if (!famigliaCompleta(genitore)) return 'famiglia';   // niente bozza (e niente promemoria) senza i dati della famiglia (B1)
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
    if (iscr === 'famiglia') {
      return errore('Prima di iscrivere un figlio completa i dati della famiglia nell\'area genitori (sezione "Dati della famiglia").');
    }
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
    var d = await db.from('documento').select('id, tipo, caricato, stato_verifica, nota').eq('iscrizione_id', iscr.id);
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
    document.addEventListener('visibilitychange', function () {
      paginaNascosta = document.visibilityState === 'hidden';
      if (paginaNascosta) salva();
    });
    window.addEventListener('pagehide', function () { paginaNascosta = true; salva(); });
    window.addEventListener('online', function () { tentativi = 0; if (daSalvare()) salva(); });   // E34 giro 2 B-e
    // Ritorno con "Indietro" dalla cache del browser (anche dopo un'uscita): si ricarica da zero, cosi'
    // il controllo della sessione rifa' tutto e i dati non restano a schermo. Review E34 5.4 M4.
    window.addEventListener('pageshow', function (e) {
      if (!e.persisted) return;
      paginaNascosta = false;
      $('vista-wizard').hidden = true;
      window.location.reload();
    });
    window.addEventListener('beforeunload', function (e) {
      if (modificabile && (daSalvare() || inVolo)) { salva(); e.preventDefault(); e.returnValue = ''; }
      else if (inCorso()) { e.preventDefault(); e.returnValue = ''; }   // upload in corso (review E34 5.5 B7)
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
      auth: { flowType: 'implicit', detectSessionInUrl: false, persistSession: true, autoRefreshToken: true },
      // Mentre la pagina va via (scheda nascosta, chiusura) le richieste partono con keepalive, cosi'
      // il browser non le interrompe. Review E34 5.4 M5.
      global: { fetch: function (u, o) { return window.fetch(u, paginaNascosta ? Object.assign({}, o, { keepalive: true }) : o); } }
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
