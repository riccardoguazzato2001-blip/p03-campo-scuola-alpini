/* Durata: LEGATO-A:area-iscrizioni-2027
   Ambiente scelto dall'host della pagina. Le chiavi qui sono le publishable di Supabase:
   pubbliche per definizione, l'accesso ai dati lo decidono le RLS nel database.
   Host non previsto = nessun ambiente: la pagina mostra un errore invece di indovinare. */
(function () {
  'use strict';
  var AMBIENTI = {
    staging: {
      nome: 'staging',
      // Indirizzo esatto dei link nelle mail: deve stare nella lista Redirect URLs di Supabase.
      redirectUrl: 'http://127.0.0.1:8080/area-genitori.html',
      supabaseUrl: 'https://iqfnjybpjuowuzhgcgch.supabase.co',
      supabaseKey: 'sb_publishable_A2VvG144MqvY__KVeDyPIA_lXRu42kf',
      // Worker Cloudflare dei documenti (upload/download, S3).
      workerUrl: 'https://alpini-iscrizioni-staging.campoalpinialmenno.workers.dev'
    },
    produzione: {
      nome: 'produzione',
      redirectUrl: 'https://campoalpinialmenno.it/area-genitori.html',
      supabaseUrl: 'https://vemkkdwlijkdnwxiqktj.supabase.co',
      supabaseKey: 'sb_publishable_PFhm3cbUykT_PHxmuWP7Pg_a4RORw7Z',
      // Worker Cloudflare dei documenti (upload/download, S3).
      workerUrl: 'https://alpini-iscrizioni.campoalpinialmenno.workers.dev'
    }
  };
  var HOST = {
    '127.0.0.1': 'staging',
    'campoalpinialmenno.it': 'produzione',
    'www.campoalpinialmenno.it': 'produzione'
  };
  var chiave = HOST[window.location.hostname];
  window.ISC_CONFIG = chiave ? AMBIENTI[chiave] : null;
})();
