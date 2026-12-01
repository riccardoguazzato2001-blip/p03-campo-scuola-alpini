/* Durata: LEGATO-A:area-iscrizioni-2027 (task S5 5.3)
   Dashboard figli: una card per figlio (avatar, stato dell'iscrizione della stagione
   corrente, documenti n/7), aggiungi, modifica, elimina. L'eliminazione passa sempre dalla
   RPC elimina_figlio, che la blocca se c'e' un'iscrizione non in bozza (Q17).
   Tutto il DOM costruito con createElement/textContent: i nomi li scrivono i genitori.
   Cambio utente sulla stessa pagina: ogni risposta di rete porta la "generazione" con cui
   e' partita e viene scartata se nel frattempo e' entrato un altro (review E34 5.3, M1). */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var DOCUMENTI_OBBLIGATORI = 7;
  var STATI = {
    bozza: ['Bozza', 'bozza'], inviata: ['Inviata', 'inviata'], doc_da_rifare: ['Documento da rifare', 'rifare'],
    accettata: ['Accettata', 'accettata'], attesa: ['Lista d\'attesa', 'attesa'], rifiutata: ['Rifiutata', 'rifiutata'],
    ritirata: ['Ritirata', 'ritirata']
  };
  // Anagrafica modificabile solo se nessuna iscrizione e' in questi stati (come figlio_modificabile nel DB).
  var BLOCCA_MODIFICA = ['inviata', 'accettata', 'attesa'];
  var OBBLIGATORI = ['scansione_modulo', 'certificato_sportivo', 'vaccinazioni', 'tessera_sanitaria_allievo',
    'carta_identita_allievo', 'tessera_sanitaria_genitore', 'carta_identita_genitore'];

  var db = null;
  var gen = 0;               // generazione: cambia a ogni ingresso e uscita
  var utenteCaricato = null;
  var famigliaCompleta = false;
  var stagione = null;
  var figli = [];
  var inModifica = null;     // id del figlio aperto nel form, null = nuovo
  var daEliminare = null;

  function el(tag, attr, testo) {
    var n = document.createElement(tag);
    if (attr) Object.keys(attr).forEach(function (k) {
      if (k === 'class') n.className = attr[k]; else n.setAttribute(k, attr[k]);
    });
    if (testo != null) n.textContent = testo;
    return n;
  }

  function messaggio(id, testo, tipo) {
    var m = $(id);
    m.className = 'isc-msg' + (testo && tipo ? ' isc-msg--' + tipo : '');
    m.textContent = testo || '';
  }

  function dataIt(iso) {
    if (!iso) return '';
    var p = iso.split('-');
    return p[2] + '/' + p[1] + '/' + p[0];
  }

  // Dopo salvataggio o eliminazione le card vengono ricreate: il focus va sul messaggio.
  function focusMessaggio() {
    var m = $('msg-figli');
    m.setAttribute('tabindex', '-1');
    // Senza role=status mentre prende il focus: i lettori di schermo non lo leggono due volte.
    m.removeAttribute('role');
    m.focus({ preventScroll: false });
    setTimeout(function () { m.setAttribute('role', 'status'); }, 1000);
  }

  // ---------------------------------------------------------------------------
  // Caricamento
  // ---------------------------------------------------------------------------
  async function carica() {
    var g = gen;
    var cont = $('figli-lista');
    cont.setAttribute('aria-busy', 'true');
    try {
      var s = await db.from('stagione').select('anno, stato, apertura, chiusura').neq('stato', 'archiviata').maybeSingle();
      if (g !== gen) return;
      if (s.error) throw s.error;
      var stag = s.data;

      var f = await db.from('figlio').select('id, nome, cognome, data_nascita, sesso, luogo_nascita, codice_fiscale, creato_il').order('creato_il');
      if (g !== gen) return;
      if (f.error) throw f.error;
      var elenco = f.data || [];

      var iscr = {}, turni = {}, docs = {};
      if (stag && elenco.length) {
        var i = await db.from('iscrizione').select('id, figlio_id, stato, turno_id, posto_riservato').eq('stagione_anno', stag.anno);
        if (g !== gen) return;
        if (i.error) throw i.error;
        (i.data || []).forEach(function (r) { iscr[r.figlio_id] = r; });
        var ids = (i.data || []).map(function (r) { return r.id; });
        if (ids.length) {
          var d = await db.from('documento').select('iscrizione_id, tipo, caricato, stato_verifica').in('iscrizione_id', ids);
          if (g !== gen) return;
          if (d.error) throw d.error;
          (d.data || []).forEach(function (r) {
            if (r.caricato && r.stato_verifica !== 'da_rifare' && OBBLIGATORI.indexOf(r.tipo) >= 0) docs[r.iscrizione_id] = (docs[r.iscrizione_id] || 0) + 1;
          });
        }
        var t = await db.from('turno').select('id, numero, data_inizio, data_fine').eq('stagione_anno', stag.anno);
        if (g !== gen) return;
        if (t.error) throw t.error;
        (t.data || []).forEach(function (r) { turni[r.id] = r; });
      }
      stagione = stag;
      figli = elenco;
      disegna(iscr, turni, docs);
    } catch (e) {
      if (g === gen) cont.replaceChildren(el('p', { class: 'isc-vuoto' }, 'Non riesco a caricare i figli. Ricarica la pagina.'));
    } finally {
      if (g === gen) cont.removeAttribute('aria-busy');
    }
  }

  // ---------------------------------------------------------------------------
  // Disegno
  // ---------------------------------------------------------------------------
  function testoStagione() {
    if (!stagione) return 'Le iscrizioni non sono ancora aperte. Intanto puoi inserire i dati dei figli.';
    if (stagione.stato === 'aperta') return '';
    if (stagione.stato === 'bozza') return 'Le iscrizioni ' + stagione.anno + ' apriranno a breve. Intanto puoi inserire i dati dei figli.';
    if (stagione.stato === 'in_revisione') return 'Le iscrizioni ' + stagione.anno + ' sono sospese per un aggiornamento. Riprova tra qualche giorno.';
    return 'Le iscrizioni ' + stagione.anno + ' sono chiuse. Puoi comunque vedere i dati dei figli.';
  }

  function disegna(iscr, turni, docs) {
    var cont = $('figli-lista');
    var banner = $('stagione-banner');
    banner.textContent = testoStagione();
    banner.hidden = !banner.textContent;

    var nodi = figli.map(function (f, indice) {
      var r = iscr[f.id];
      var card = el('article', { class: 'isc-card-figlio' });
      var testa = el('div', { class: 'isc-card-figlio__testa' });
      var av = el('span');
      av.innerHTML = window.avatarAlpino(indice, 56, f.nome); // avatar.js fa l'escape del nome
      testa.appendChild(av.firstChild);
      var nomi = el('div');
      nomi.appendChild(el('h3', { class: 'isc-card-figlio__nome' }, f.nome + ' ' + f.cognome));
      var sotto = 'Nato/a il ' + dataIt(f.data_nascita);
      if (r && r.turno_id && turni[r.turno_id]) {
        var t = turni[r.turno_id];
        sotto = t.numero + '° turno · ' + dataIt(t.data_inizio) + ' - ' + dataIt(t.data_fine);
      }
      nomi.appendChild(el('p', { class: 'isc-card-figlio__turno' }, sotto));
      testa.appendChild(nomi);
      card.appendChild(testa);

      if (r) {
        var n = docs[r.id] || 0;
        var prog = el('div', { class: 'isc-progress' });
        prog.appendChild(el('span', null, n + '/' + DOCUMENTI_OBBLIGATORI + ' documenti'));
        var barra = el('div', { class: 'isc-progress__barra', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(DOCUMENTI_OBBLIGATORI), 'aria-valuenow': String(n), 'aria-label': 'Documenti caricati' });
        var riemp = el('span');
        riemp.style.setProperty('--valore', Math.round(n / DOCUMENTI_OBBLIGATORI * 100) + '%');
        barra.appendChild(riemp);
        prog.appendChild(barra);
        card.appendChild(prog);
      } else {
        card.appendChild(el('p', { class: 'isc-card-figlio__turno' }, stagione ? 'Non ancora iscritto/a al campo ' + stagione.anno + '.' : 'Nessuna iscrizione.'));
      }

      var piede = el('div', { class: 'isc-card-figlio__piede' });
      if (r && STATI[r.stato]) piede.appendChild(el('span', { class: 'isc-badge isc-badge--' + STATI[r.stato][1] }, STATI[r.stato][0]));
      else piede.appendChild(el('span'));
      var azioni = el('div', { class: 'isc-card-figlio__azioni' });
      // Ingresso nel wizard (5.4): iscrivi/continua a stagione aperta, altrimenti solo lettura.
      if (stagione && (r || stagione.stato === 'aperta')) {
        var testoIsc = !r ? 'Iscrivi al campo ' + stagione.anno
          : (r.stato === 'bozza' && stagione.stato === 'aperta') ? 'Continua l\'iscrizione' : 'Vedi l\'iscrizione';
        var vai = el('a', { class: 'isc-btn isc-btn-primary', href: 'area-iscrizione.html?figlio=' + encodeURIComponent(f.id) }, testoIsc);
        vai.setAttribute('aria-label', testoIsc + ' di ' + f.nome);
        azioni.appendChild(vai);
      }
      // Pulsanti solo se l'azione e' possibile (la RLS e la RPC restano la difesa vera).
      // posto_riservato blocca come nel DB (figlio_modificabile). Review E34 5.3 giro 2 B5.
      if (!r || (BLOCCA_MODIFICA.indexOf(r.stato) < 0 && !r.posto_riservato)) {
        var mod = el('button', { type: 'button', class: 'isc-btn isc-btn-secondary' }, 'Modifica');
        mod.setAttribute('aria-label', 'Modifica i dati di ' + f.nome);
        mod.addEventListener('click', function () { apriForm(f); });
        azioni.appendChild(mod);
      }
      if (!r || r.stato === 'bozza') {
        var eli = el('button', { type: 'button', class: 'isc-link-btn isc-link-btn--pericolo' }, 'Elimina');
        eli.setAttribute('aria-label', 'Elimina ' + f.nome);
        eli.addEventListener('click', function () { chiediEliminazione(f); });
        azioni.appendChild(eli);
      }
      if (!azioni.childNodes.length) azioni.appendChild(el('span', { class: 'isc-aiuto' }, 'Per correzioni scrivi alla segreteria.'));
      piede.appendChild(azioni);
      card.appendChild(piede);
      return card;
    });

    var add = el('button', { type: 'button', class: 'isc-card-add' });
    add.appendChild(el('span', { class: 'isc-card-add__piu', 'aria-hidden': 'true' }, '+'));
    add.appendChild(document.createTextNode(figli.length ? 'Aggiungi un altro figlio' : 'Aggiungi figlio'));
    add.addEventListener('click', function () {
      if (!famigliaCompleta) {
        messaggio('msg-figli', 'Prima completa i dati della famiglia (sezione qui sotto).', 'errore');
        $('famiglia').open = true;
        $('famiglia').querySelector('summary').focus();
        return;
      }
      apriForm(null);
    });
    nodi.push(add);
    cont.replaceChildren.apply(cont, nodi);
  }

  // ---------------------------------------------------------------------------
  // Aggiungi / modifica
  // ---------------------------------------------------------------------------
  function apriForm(f) {
    inModifica = f ? f.id : null;
    var form = $('form-figlio');
    form.reset();
    messaggio('msg-figlio', '');
    $('figlio-titolo').textContent = f ? 'Modifica i dati di ' + f.nome : 'Aggiungi un figlio';
    if (f) {
      ['nome', 'cognome', 'data_nascita', 'luogo_nascita', 'codice_fiscale'].forEach(function (k) { form[k].value = f[k] || ''; });
      form.sesso.value = f.sesso || '';
    }
    $('figlio-dialog').showModal();
    form.nome.focus();
  }

  function leggiFiglio(form) {
    var v = function (k) { return String(form[k].value || '').trim().replace(/\s+/g, ' '); };
    var r = { nome: v('nome'), cognome: v('cognome'), data_nascita: form.data_nascita.value, sesso: form.sesso.value || null,
      luogo_nascita: v('luogo_nascita'), codice_fiscale: v('codice_fiscale').toUpperCase().replace(/\s/g, '') };
    if (!r.nome || !r.cognome) return { errore: 'Scrivi nome e cognome.', campo: r.nome ? form.cognome : form.nome };
    if (!r.data_nascita) return { errore: 'Scrivi la data di nascita.', campo: form.data_nascita };
    var anni = (Date.now() - new Date(r.data_nascita + 'T00:00:00').getTime()) / 31557600000;
    if (!(anni >= 5 && anni <= 19)) return { errore: 'Controlla la data di nascita: il campo è per ragazzi in età scolare.', campo: form.data_nascita };
    if (!r.sesso) return { errore: 'Indica il sesso.', campo: form.sesso };
    if (!r.luogo_nascita) return { errore: 'Scrivi il luogo di nascita.', campo: form.luogo_nascita };
    if (!window.ISC_CF_VALIDO(r.codice_fiscale)) return { errore: 'Il codice fiscale non è valido: controlla le 16 lettere e cifre.', campo: form.codice_fiscale };
    return { riga: r };
  }

  function bloccaForm(form, si) {
    Array.prototype.forEach.call(form.querySelectorAll('input'), function (i) { i.readOnly = si; });
    form.dataset.occupato = si ? '1' : '';
    Array.prototype.forEach.call(form.querySelectorAll('button'), function (b) { b.setAttribute('aria-disabled', si ? 'true' : 'false'); });
  }

  async function salvaFiglio(ev) {
    ev.preventDefault();
    var form = ev.currentTarget;
    if (form.dataset.occupato) return;
    messaggio('msg-figlio', '');
    var esito = leggiFiglio(form);
    if (esito.errore) { messaggio('msg-figlio', esito.errore, 'errore'); esito.campo.focus(); return; }
    var g = gen, id = inModifica;   // copie locali: non cambiano se l'utente apre un altro figlio
    bloccaForm(form, true);
    try {
      var r = id
        ? await db.from('figlio').update(esito.riga).eq('id', id).select('id')
        : await db.from('figlio').insert(esito.riga).select('id');
      if (g !== gen) return;
      if (r.error) throw r.error;
      if (!r.data || !r.data.length) {
        // Aggiornamento rifiutato dalla RLS: l'iscrizione e' gia' inviata.
        messaggio('msg-figlio', 'I dati non si possono più cambiare perché l\'iscrizione è già stata inviata. Per correzioni scrivi alla segreteria.', 'errore');
        return;
      }
      $('figlio-dialog').close();
      messaggio('msg-figli', id ? 'Dati aggiornati.' : 'Figlio aggiunto.', 'ok');
      await carica();
      if (g === gen) focusMessaggio();
    } catch (e) {
      // Se il dialog e' stato chiuso nel frattempo, l'errore va nel messaggio della pagina.
      if (g === gen) messaggio($('figlio-dialog').open ? 'msg-figlio' : 'msg-figli', 'Salvataggio non riuscito. Riprova tra poco; se succede ancora scrivi a iscrizioni@campoalpinialmenno.it.', 'errore');
    } finally {
      if (g === gen) bloccaForm(form, false);
    }
  }

  // ---------------------------------------------------------------------------
  // Elimina (Q17)
  // ---------------------------------------------------------------------------
  function chiediEliminazione(f) {
    daEliminare = f;
    $('elimina-nome').textContent = f.nome + ' ' + f.cognome;
    messaggio('msg-elimina', '');
    $('elimina-dialog').showModal();
    $('elimina-annulla').focus();
  }

  async function elimina() {
    var btn = $('elimina-conferma');
    var f = daEliminare, g = gen;
    if (!f || btn.dataset.inCorso) return;
    btn.dataset.inCorso = '1';
    btn.setAttribute('aria-disabled', 'true');
    try {
      var r = await db.rpc('elimina_figlio', { p_figlio: f.id });
      if (g !== gen) return;
      if (r.error) {
        var testo = r.error.code === '22023'
          ? 'Non si può eliminare: c\'è un\'iscrizione di questa stagione già inviata (anche se ritirata). Si potrà fare dopo il cambio di stagione.'
          : r.error.code === 'P0002' ? 'Questo figlio non risulta più nel tuo account. Ricarica la pagina.'
          : 'Eliminazione non riuscita. Riprova tra poco.';
        messaggio('msg-elimina', testo, 'errore');
        return;
      }
      $('elimina-dialog').close();
      daEliminare = null;
      messaggio('msg-figli', f.nome + ' è stato eliminato.', 'ok');
      await carica();
      if (g === gen) focusMessaggio();
    } catch (e) {
      if (g === gen) messaggio('msg-elimina', 'Eliminazione non riuscita. Riprova tra poco.', 'errore');
    } finally {
      if (g === gen) {
        btn.dataset.inCorso = '';
        btn.setAttribute('aria-disabled', 'false');
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Ingresso, uscita, collegamenti
  // ---------------------------------------------------------------------------
  function svuota() {
    gen++;
    utenteCaricato = null;
    famigliaCompleta = false;
    stagione = null;
    figli = [];
    inModifica = null;
    daEliminare = null;
    ['figlio-dialog', 'elimina-dialog'].forEach(function (d) { if ($(d).open) $(d).close(); });
    $('form-figlio').reset();
    // Le richieste del genitore precedente non sbloccano piu' nulla (finally con gen): sblocca qui.
    bloccaForm($('form-figlio'), false);
    $('elimina-conferma').dataset.inCorso = '';
    $('elimina-conferma').setAttribute('aria-disabled', 'false');
    $('figli-lista').removeAttribute('aria-busy');
    messaggio('msg-figli', '');
    messaggio('msg-figlio', '');
    messaggio('msg-elimina', '');
    $('stagione-banner').hidden = true;
    $('figli-lista').replaceChildren(el('p', { class: 'isc-vuoto' }, 'Caricamento…'));
  }

  document.addEventListener('isc:area', function (ev) {
    // Stesso utente gia' caricato (es. ritorno dalla nuova password): niente ricarica.
    if (utenteCaricato === ev.detail.utente.id) return;
    svuota();
    db = ev.detail.db;
    utenteCaricato = ev.detail.utente.id;
    carica();
  });
  document.addEventListener('isc:uscita', svuota);
  document.addEventListener('isc:famiglia', function (ev) { famigliaCompleta = !!ev.detail.completo; });

  document.addEventListener('DOMContentLoaded', function () {
    if (!$('form-figlio')) return;
    $('form-figlio').addEventListener('submit', salvaFiglio);
    $('figlio-annulla').addEventListener('click', function () { if (!$('form-figlio').dataset.occupato) $('figlio-dialog').close(); });
    $('elimina-annulla').addEventListener('click', function () { if (!$('elimina-conferma').dataset.inCorso) $('elimina-dialog').close(); });
    $('elimina-conferma').addEventListener('click', elimina);
    // Niente Escape mentre una richiesta e' in corso. Review E34 5.3 B6.
    $('figlio-dialog').addEventListener('cancel', function (e) { if ($('form-figlio').dataset.occupato) e.preventDefault(); });
    $('elimina-dialog').addEventListener('cancel', function (e) { if ($('elimina-conferma').dataset.inCorso) e.preventDefault(); });
  });
})();
