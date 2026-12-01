/* Durata: LEGATO-A:area-iscrizioni-2027 (task S5 5.1)
   Area genitori: registrazione, conferma email, accesso, password dimenticata,
   nuova password, uscita.
   - Flusso "implicit" di Supabase Auth: il link della mail funziona anche se aperto su un
     altro dispositivo (registrazione dal PC, conferma dal telefono).
   - I token del link li leggiamo noi dal fragment e lo togliamo SUBITO con replaceState,
     prima di creare il client: cosi' non restano nella cronologia del browser
     (la libreria userebbe location.hash = '', che aggiunge una voce). Review E34 M3.
   - La sessione resta nel localStorage del browser (da citare nell'informativa, S7).
   - I valori che arrivano dal DB o dall'utente vanno nel DOM solo con textContent. */
(function () {
  'use strict';

  var PASSWORD_MIN = 10;
  var CHIAVE_RECUPERO = 'isc-recupero';
  var cfg = window.ISC_CONFIG;
  var $ = function (id) { return document.getElementById(id); };
  var VISTE = ['vista-caricamento', 'vista-errore', 'vista-accesso', 'vista-registrazione', 'vista-controlla-email',
    'vista-recupero', 'vista-nuova-password', 'vista-conferma-identita', 'vista-staff', 'vista-area'];
  var MESSAGGI = ['msg-accesso', 'msg-registrazione', 'msg-recupero', 'msg-nuova-password', 'msg-area'];
  var db = null;
  var vistaAttiva = 'vista-caricamento';
  var utenteMostrato = null;

  // ---------------------------------------------------------------------------
  // Interfaccia
  // ---------------------------------------------------------------------------
  function mostra(id) {
    if (id === vistaAttiva) return;
    vistaAttiva = id;
    VISTE.forEach(function (v) { var el = $(v); if (el) el.hidden = v !== id; });
    var titolo = $(id) && $(id).querySelector('h2');
    if (titolo) { titolo.setAttribute('tabindex', '-1'); titolo.focus({ preventScroll: true }); }
    window.scrollTo(0, 0);
  }

  // Il nodo del messaggio resta sempre nel DOM (VoiceOver legge i role=alert solo se il
  // nodo c'era gia'): cambia solo il testo, vuoto = invisibile via CSS (:empty).
  function messaggio(id, testo, tipo) {
    var el = $(id);
    if (!el) return;
    el.className = 'isc-msg' + (tipo && testo ? ' isc-msg--' + tipo : '');
    el.textContent = testo || '';
  }

  function pulisciMessaggi() { MESSAGGI.forEach(function (m) { messaggio(m, ''); }); }

  function occupato(form, si) {
    Array.prototype.forEach.call(form.querySelectorAll('button, input'), function (el) {
      // readOnly e aria-disabled invece di disabled: il focus resta dov'era.
      if (el.tagName === 'INPUT') el.readOnly = si;
      else el.setAttribute('aria-disabled', si ? 'true' : 'false');
    });
    form.dataset.occupato = si ? '1' : '';
  }

  // Esegue un'azione su un form: niente doppio invio, form sempre sbloccato alla fine.
  function suForm(fn) {
    return async function (ev) {
      ev.preventDefault();
      var f = ev.currentTarget;
      if (f.dataset.occupato) return;
      occupato(f, true);
      try { await fn(f); }
      catch (e) { messaggio(f.dataset.msg, testoErrore(e), 'errore'); }
      finally { occupato(f, false); }
    };
  }

  // ---------------------------------------------------------------------------
  // Errori
  // ---------------------------------------------------------------------------
  var ERRORI = {
    invalid_credentials: 'Email o password non corretti.',
    email_not_confirmed: 'Prima di accedere conferma l\'indirizzo email con il link che ti abbiamo mandato.',
    weak_password: 'Password non accettata: usa almeno ' + PASSWORD_MIN + ' caratteri e evita password comuni.',
    same_password: 'La nuova password deve essere diversa da quella attuale.',
    over_email_send_rate_limit: 'Troppe richieste ravvicinate. Riprova tra qualche minuto.',
    over_request_rate_limit: 'Troppi tentativi ravvicinati. Riprova tra qualche minuto.',
    email_address_invalid: 'L\'indirizzo email non è valido.',
    signup_disabled: 'Le registrazioni sono chiuse in questo momento.',
    otp_expired: 'Il link è scaduto o è già stato usato. Chiedine uno nuovo.',
    session_expired: 'La sessione è scaduta. Accedi di nuovo.',
    reauthentication_needed: 'Per sicurezza chiedi un nuovo link da "Password dimenticata".',
    validation_failed: 'Controlla i dati inseriti.'
  };

  function testoErrore(err) {
    var code = String((err && (err.code || err.error_code)) || '');
    if (Object.prototype.hasOwnProperty.call(ERRORI, code)) return ERRORI[code];
    if (err && err.status === 0) return 'Connessione assente. Controlla la rete e riprova.';
    return 'Qualcosa non ha funzionato. Riprova tra poco; se succede ancora scrivi a iscrizioni@campoalpinialmenno.it.';
  }

  // ---------------------------------------------------------------------------
  // Link della mail: legge il fragment e lo toglie dall'URL prima di tutto il resto
  // ---------------------------------------------------------------------------
  function leggiLink() {
    var h = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    var q = new URLSearchParams(window.location.search);
    var esito = null;
    if (h.get('access_token') && h.get('refresh_token')) {
      esito = { access: h.get('access_token'), refresh: h.get('refresh_token'), tipo: h.get('type') || '' };
    } else if (h.get('error') || h.get('error_code') || q.get('error') || q.get('error_code')) {
      esito = { errore: h.get('error_code') || q.get('error_code') || 'otp_expired' };
    }
    if (esito || window.location.hash) history.replaceState(null, '', window.location.pathname);
    return esito;
  }

  // Recupero password: il flag sopravvive a un ricaricamento o a iOS che scarta la scheda,
  // finche' il genitore non ha scelto la nuova password o non esce. Review E34 B2.
  // recuperoUid in memoria: vale anche se sessionStorage e' bloccato o pieno. Review E34 B-a.
  var recuperoUid = null;
  // Entrato da un link della mail: prima di mostrare l'area chiediamo "sei tu?". Review E34 M-A.
  var daConfermareUid = null;
  function recuperoAttivo(userId) {
    if (!userId) return false;
    if (recuperoUid === userId) return true;
    try { return sessionStorage.getItem(CHIAVE_RECUPERO) === userId; } catch (e) { return false; }
  }
  function segnaRecupero(userId) {
    recuperoUid = userId || null;
    try { if (userId) sessionStorage.setItem(CHIAVE_RECUPERO, userId); else sessionStorage.removeItem(CHIAVE_RECUPERO); } catch (e) { /* storage pieno o bloccato */ }
  }

  // ---------------------------------------------------------------------------
  // Stato
  // ---------------------------------------------------------------------------
  function eStaff(session) {
    var meta = session && session.user && session.user.app_metadata;
    return !!(meta && meta.role === 'staff');
  }

  // Ridisegna solo se cambia qualcosa: la libreria rimanda SIGNED_IN a ogni ritorno sulla
  // scheda, e un form compilato a meta' non deve sparire. Review E34 M1.
  function aggiorna(session) {
    var uid = session ? session.user.id : null;
    if (uid !== utenteMostrato) {
      // Cambio o uscita dell'utente: i moduli dell'area si svuotano subito (niente dati del precedente).
      if (utenteMostrato) document.dispatchEvent(new CustomEvent('isc:uscita'));
      utenteMostrato = uid;
      $('area-email').textContent = uid ? (session.user.email || '') : '';
      $('conferma-email').textContent = uid ? (session.user.email || '') : '';
      vistaAttiva = null; // forza il cambio vista per il nuovo utente
    }
    if (!session) {
      if (['vista-registrazione', 'vista-controlla-email', 'vista-recupero', 'vista-accesso'].indexOf(vistaAttiva) < 0) mostra('vista-accesso');
      return;
    }
    if (daConfermareUid === uid) { mostra('vista-conferma-identita'); return; }
    if (recuperoAttivo(uid)) { mostra('vista-nuova-password'); return; }
    if (eStaff(session)) { mostra('vista-staff'); return; }
    if (vistaAttiva !== 'vista-area') {
      mostra('vista-area');
      // I moduli dell'area (profilo, figli) si caricano a ogni ingresso nell'area.
      document.dispatchEvent(new CustomEvent('isc:area', { detail: { db: db, utente: session.user } }));
    }
  }

  // ---------------------------------------------------------------------------
  // Azioni
  // ---------------------------------------------------------------------------
  async function accedi(f) {
    pulisciMessaggi();
    $('reinvia-conferma').hidden = true;
    var email = f.email.value.trim();
    var r = await db.auth.signInWithPassword({ email: email, password: f.password.value });
    if (r.error) {
      messaggio('msg-accesso', testoErrore(r.error), 'errore');
      if (r.error.code === 'email_not_confirmed') {
        $('reinvia-conferma').hidden = false;
        $('reinvia-conferma').dataset.email = email;
      }
      return;
    }
    f.reset();
  }

  async function registrati(f) {
    pulisciMessaggi();
    if (f.password.value.length < PASSWORD_MIN) {
      messaggio('msg-registrazione', 'La password deve avere almeno ' + PASSWORD_MIN + ' caratteri.', 'errore');
      f.password.focus();
      return;
    }
    if (f.password.value !== f.password2.value) {
      messaggio('msg-registrazione', 'Le due password non coincidono.', 'errore');
      f.password2.focus();
      return;
    }
    var email = f.email.value.trim();
    var r = await db.auth.signUp({ email: email, password: f.password.value, options: { emailRedirectTo: cfg.redirectUrl } });
    // Il limite di invii per indirizzo direbbe che l'indirizzo e' gia' in uso: stesso esito neutro. Review E34 B1.
    if (r.error && r.error.code !== 'over_email_send_rate_limit') { messaggio('msg-registrazione', testoErrore(r.error), 'errore'); return; }
    f.reset();
    $('controlla-email-indirizzo').textContent = email;
    mostra('vista-controlla-email');
  }

  async function reinviaConferma() {
    var btn = $('reinvia-conferma');
    var email = btn.dataset.email;
    if (!email || btn.dataset.inCorso) return;
    btn.dataset.inCorso = '1';
    btn.setAttribute('aria-disabled', 'true');
    try {
      var r = await db.auth.resend({ type: 'signup', email: email, options: { emailRedirectTo: cfg.redirectUrl } });
      var neutro = !r.error || r.error.code === 'over_email_send_rate_limit';
      messaggio('msg-accesso', neutro ? 'Se l\'account esiste e non è ancora confermato, ti abbiamo rimandato la mail di conferma.' : testoErrore(r.error), neutro ? 'ok' : 'errore');
    } catch (e) {
      messaggio('msg-accesso', testoErrore(e), 'errore');
    } finally {
      btn.dataset.inCorso = '';
      btn.setAttribute('aria-disabled', 'false');
    }
  }

  async function recupera(f) {
    pulisciMessaggi();
    var r = await db.auth.resetPasswordForEmail(f.email.value.trim(), { redirectTo: cfg.redirectUrl });
    var neutro = !r.error || r.error.code === 'over_email_send_rate_limit' || r.error.code === 'user_not_found';
    if (!neutro) { messaggio('msg-recupero', testoErrore(r.error), 'errore'); return; }
    f.reset();
    messaggio('msg-recupero', 'Se esiste un account con questo indirizzo, riceverai una mail con il link per scegliere una nuova password. Il link vale una sola volta.', 'ok');
  }

  async function nuovaPassword(f) {
    pulisciMessaggi();
    if (f.password.value.length < PASSWORD_MIN) {
      messaggio('msg-nuova-password', 'La password deve avere almeno ' + PASSWORD_MIN + ' caratteri.', 'errore');
      return;
    }
    if (f.password.value !== f.password2.value) {
      messaggio('msg-nuova-password', 'Le due password non coincidono.', 'errore');
      return;
    }
    var r = await db.auth.updateUser({ password: f.password.value });
    if (r.error) { messaggio('msg-nuova-password', testoErrore(r.error), 'errore'); return; }
    f.reset();
    segnaRecupero(null);
    var s = await db.auth.getSession();
    aggiorna(s.data.session);
    messaggio('msg-area', 'Password aggiornata.', 'ok');
  }

  async function esci() {
    segnaRecupero(null);
    daConfermareUid = null;
    try { await db.auth.signOut({ scope: 'local' }); } catch (e) { /* lo storage locale e' gia' svuotato */ }
    pulisciMessaggi();
    aggiorna(null);
    mostra('vista-accesso');
  }

  // ---------------------------------------------------------------------------
  // Avvio
  // ---------------------------------------------------------------------------
  function collega() {
    [['form-accesso', accedi, 'msg-accesso'], ['form-registrazione', registrati, 'msg-registrazione'],
     ['form-recupero', recupera, 'msg-recupero'], ['form-nuova-password', nuovaPassword, 'msg-nuova-password']]
      .forEach(function (x) { var f = $(x[0]); f.dataset.msg = x[2]; f.addEventListener('submit', suForm(x[1])); });
    $('reinvia-conferma').addEventListener('click', reinviaConferma);
    $('conferma-identita-si').addEventListener('click', async function () {
      daConfermareUid = null;
      var s = await db.auth.getSession();
      aggiorna(s.data.session);
    });
    document.querySelectorAll('[data-esci]').forEach(function (b) { b.addEventListener('click', esci); });
    document.querySelectorAll('[data-vai]').forEach(function (b) {
      b.addEventListener('click', function (ev) {
        ev.preventDefault();
        // Durante una richiesta non si cambia vista: la risposta la scavalcherebbe. Review E34 B-f.
        if (document.querySelector('form[data-occupato="1"]')) return;
        pulisciMessaggi();
        $('reinvia-conferma').hidden = true;
        mostra(b.getAttribute('data-vai'));
      });
    });
  }

  // Utente (sub) dentro l'access token, senza verificarlo: serve solo a confrontarlo con la
  // sessione gia' aperta. La verifica vera la fa Supabase in setSession.
  function utenteDelToken(jwt) {
    try {
      var p = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      return JSON.parse(atob(p + '==='.slice((p.length + 3) % 4))).sub || null;
    } catch (e) { return null; }
  }

  async function entraDaLink(link) {
    var prima = (await db.auth.getSession()).data.session;
    var sub = utenteDelToken(link.access);
    // Mai sostituire in silenzio la sessione di un altro account (login CSRF). Review E34 M-A.
    if (prima && sub && prima.user.id !== sub) {
      messaggio('msg-area', 'Hai aperto un link di un altro account. Per usarlo esci da questo e riapri il link.', 'errore');
      return;
    }
    var r = await db.auth.setSession({ access_token: link.access, refresh_token: link.refresh });
    if (r.error || !r.data.session) {
      messaggio(prima ? 'msg-area' : 'msg-accesso', testoErrore({ code: 'otp_expired' }), 'errore');
      if (!prima) mostra('vista-accesso');
      return;
    }
    // Il refresh token del link puo' restare nella cronologia globale del browser: lo ruotiamo
    // subito, cosi' quello vecchio non vale piu'. Review E34 M-B.
    try { await db.auth.refreshSession(); } catch (e) { /* resta valido fino alla scadenza naturale */ }
    var uid = r.data.session.user.id;
    if (!prima) daConfermareUid = uid;
    if (link.tipo === 'recovery') segnaRecupero(uid);
    else if (link.tipo === 'signup') messaggio('msg-area', 'Email confermata. Benvenuto nell\'area iscrizioni.', 'ok');
  }

  async function avvia() {
    var link = leggiLink(); // per primo: toglie i token dall'URL in ogni caso
    if (!cfg || !window.supabase) {
      $('errore-testo').textContent = 'L\'area iscrizioni non è disponibile da questo indirizzo.';
      mostra('vista-errore');
      return;
    }
    collega();
    if (cfg.nome !== 'produzione') {
      var b = $('banner-ambiente');
      b.textContent = 'Ambiente di prova (' + cfg.nome + '): i dati inseriti qui non sono iscrizioni vere.';
      b.hidden = false;
    }

    db = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, {
      auth: { flowType: 'implicit', detectSessionInUrl: false, persistSession: true, autoRefreshToken: true }
    });

    if (link && link.access) await entraDaLink(link);

    db.auth.onAuthStateChange(function (evento, session) {
      // Niente chiamate a Supabase dentro il callback: si rimanda al giro successivo.
      setTimeout(function () { aggiorna(session); }, 0);
    });

    if (link && link.errore) {
      var s = await db.auth.getSession();
      var target = s.data.session ? 'msg-area' : 'msg-accesso';
      messaggio(target, testoErrore({ code: link.errore }), 'errore');
    }
  }

  // Se l'avvio si rompe a meta' la pagina non resta su "Caricamento". Review E34 B-b.
  function avviaSicuro() {
    avvia().catch(function () {
      $('errore-testo').textContent = 'L\'area iscrizioni non si è caricata. Ricarica la pagina; se succede ancora scrivi a iscrizioni@campoalpinialmenno.it.';
      mostra('vista-errore');
    });
  }

  // Ritorno con "Indietro" dalla cache del browser (es. dopo l'uscita): si ricarica, cosi' nomi e dati
  // del genitore precedente non restano a schermo. Review E34 5.4 M4.
  window.addEventListener('pageshow', function (e) {
    if (!e.persisted) return;
    $('vista-area').hidden = true;
    window.location.reload();
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', avviaSicuro);
  else avviaSicuro();
})();
