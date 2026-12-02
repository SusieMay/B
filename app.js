/* BTC Portfolio Manager 95 – frontend (vanilla JS, bez frameworków).
 * Dane: data/portfolio.json (fetch) lub data/portfolio.js (fallback dla file://).
 * Tryb szyfrowany: koperty btc95-vault (AES-256-GCM + PBKDF2) zgodne ze scripts/vault.py. */
(function () {
  'use strict';

  var STORAGE = {
    currency: 'btc95.currency',
    lcd: 'btc95.lcd',
    range: 'btc95.range',
    user: 'btc95.user'
  };
  var LEGACY_KEYS = ['btc95.github', 'btc95.github.token', 'btc95.password'];
  var SUPABASE_TABLES = {
    deposits: 'btc95_deposits',
    transactions: 'btc95_transactions',
    history: 'btc95_history'
  };
  var COLORS = { value: '#000080', invested: '#800080', grid: '#c0c0c0', axis: '#000000' };
  var TABS = ['chart', 'history', 'deposits'];

  var state = {
    data: null,
    source: null,
    encrypted: false,
    envelope: null,
    password: null,
    pendingRecalc: false,
    selectedDeposit: null,
    supabaseUser: null,
    currency: readPref(STORAGE.currency, 'EUR') === 'PLN' ? 'PLN' : 'EUR',
    lcd: readPref(STORAGE.lcd, '0') === '1',
    range: readPref(STORAGE.range, 'all'),
    chart: null,
    tab: 'chart'
  };

  var supabaseClient = null;

  function initSupabase() {
    var cfg = window.BTC95_SUPABASE;
    if (!cfg || !window.supabase) throw new Error('Konfiguracja Supabase nie jest dostępna.');
    var rememberKey = 'btc95.supabase.remember';
    var memoryStore = new Map();
    var isRemembered = function () { try { return localStorage.getItem(rememberKey) === '1'; } catch (e) { return false; } };
    var authStorage = {
      getItem: function (key) { try { return sessionStorage.getItem(key) || (isRemembered() ? localStorage.getItem(key) : null); } catch (e) { return memoryStore.get(key) || null; } },
      setItem: function (key, value) { try { var keep = isRemembered() ? localStorage : sessionStorage; var drop = isRemembered() ? sessionStorage : localStorage; keep.setItem(key, value); drop.removeItem(key); } catch (e) { memoryStore.set(key, value); } },
      removeItem: function (key) { try { sessionStorage.removeItem(key); localStorage.removeItem(key); } catch (e) { /* tryb prywatny */ } memoryStore.delete(key); }
    };
    supabaseClient = window.supabase.createClient(cfg.url, cfg.publishableKey, {
      auth: { storage: authStorage, storageKey: 'btc95.supabase.auth', persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
    });
  }

  function setSupabaseRemembered(on) {
    try { if (on) localStorage.setItem('btc95.supabase.remember', '1'); else localStorage.removeItem('btc95.supabase.remember'); } catch (e) { /* tryb prywatny */ }
  }

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  function readPref(key, fallback) {
    try { return localStorage.getItem(key) || fallback; } catch (e) { return fallback; }
  }

  function writePref(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* tryb prywatny / file:// */ }
  }

  /* ------------------------------------------------------------------ *
   * Formatowanie
   * ------------------------------------------------------------------ */

  var nf2 = new Intl.NumberFormat('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  var nf0 = new Intl.NumberFormat('pl-PL', { maximumFractionDigits: 0 });

  function isNum(v) { return typeof v === 'number' && isFinite(v); }

  function money(v, cur, signed) {
    if (!isNum(v)) return '—';
    var sign = signed && v > 0 ? '+' : (v < 0 ? '−' : '');
    return sign + nf2.format(Math.abs(v)) + ' ' + (cur === 'EUR' ? '€' : 'zł');
  }

  function percent(v) {
    if (!isNum(v)) return '—';
    return (v > 0 ? '+' : v < 0 ? '−' : '') + nf2.format(Math.abs(v)) + ' %';
  }

  function btc(sats, signed) {
    if (!isNum(sats)) return '—';
    var sign = signed && sats > 0 ? '+' : (sats < 0 ? '−' : '');
    var abs = Math.abs(sats);
    var whole = Math.floor(abs / 1e8);
    var frac = String(abs % 1e8);
    while (frac.length < 8) frac = '0' + frac;
    return sign + whole + '.' + frac;
  }

  function satsText(sats, signed) {
    if (!isNum(sats)) return '—';
    var sign = signed && sats > 0 ? '+' : (sats < 0 ? '−' : '');
    return sign + nf0.format(Math.abs(sats));
  }

  function dateText(iso) {
    if (!iso) return '—';
    var p = String(iso).slice(0, 10).split('-');
    return p.length === 3 ? p[2] + '.' + p[1] + '.' + p[0] : iso;
  }

  function dateTimeText(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleString('pl-PL', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function dayNumber(iso) { return Math.round(Date.parse(String(iso).slice(0, 10) + 'T00:00:00Z') / 86400000); }

  function trendClass(v) { return !isNum(v) || v === 0 ? '' : (v > 0 ? 'profit' : 'loss'); }

  function cur() { return state.currency.toLowerCase(); }

  function pick(obj, base) { return obj ? obj[base + '_' + cur()] : undefined; }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'text') node.textContent = attrs[k];
        else if (k === 'className') node.className = attrs[k];
        else node.setAttribute(k, attrs[k]);
      });
    }
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }

  function td(text, className) { return el('td', { text: text, className: className || '' }); }

  function setText(id, text, className) {
    var node = document.getElementById(id);
    if (!node) return;
    node.textContent = text;
    if (className !== undefined) node.className = className;
  }

  function round2(v) { return Math.round(Number(v) * 100) / 100; }

  function todayIso() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  /* ------------------------------------------------------------------ *
   * Szyfrowanie (format btc95-vault, zgodny ze scripts/vault.py)
   * ------------------------------------------------------------------ */

  var VAULT_FORMAT = 'btc95-vault';
  var VAULT_ITERATIONS = 600000;
  var WRONG_PASSWORD = 'Nieprawidłowe hasło lub uszkodzony plik zaszyfrowany.';
  var utf8 = new TextEncoder();
  var utf8dec = new TextDecoder();

  function b64encode(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  function b64decode(str) {
    var bin = atob(String(str).replace(/\s+/g, ''));
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function isEnvelope(obj) { return !!obj && typeof obj === 'object' && obj.format === VAULT_FORMAT; }

  function vaultAad(kind) { return utf8.encode(VAULT_FORMAT + ':v1:' + kind); }

  function requireCrypto() {
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error('Przeglądarka nie udostępnia WebCrypto – otwórz stronę przez HTTPS (np. GitHub Pages).');
    }
  }

  function deriveKey(password, salt, iterations) {
    requireCrypto();
    return crypto.subtle.importKey('raw', utf8.encode(password), 'PBKDF2', false, ['deriveKey']).then(function (base) {
      return crypto.subtle.deriveKey(
        { name: 'PBKDF2', hash: 'SHA-256', salt: salt, iterations: iterations },
        base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    });
  }

  function vaultDecrypt(envelope, password, kind) {
    return Promise.resolve().then(function () {
      if (!isEnvelope(envelope)) throw new Error('To nie jest zaszyfrowany plik btc95-vault.');
      if (kind && envelope.kind !== kind) throw new Error('Oczekiwano pliku typu „' + kind + '”.');
      return deriveKey(password, b64decode(envelope.kdf.salt), envelope.kdf.iterations);
    }).then(function (key) {
      return crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: b64decode(envelope.cipher.iv), additionalData: vaultAad(envelope.kind) },
        key, b64decode(envelope.ciphertext)
      ).catch(function () { throw new Error(WRONG_PASSWORD); });
    }).then(function (buf) { return JSON.parse(utf8dec.decode(buf)); });
  }

  function vaultEncrypt(data, password, kind, meta) {
    var salt = crypto.getRandomValues(new Uint8Array(16));
    var iv = crypto.getRandomValues(new Uint8Array(12));
    return deriveKey(password, salt, VAULT_ITERATIONS).then(function (key) {
      return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv, additionalData: vaultAad(kind) }, key,
        utf8.encode(JSON.stringify(data)));
    }).then(function (buf) {
      var envelope = {
        format: VAULT_FORMAT,
        version: 1,
        kind: kind,
        kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: VAULT_ITERATIONS, salt: b64encode(salt) },
        cipher: { name: 'AES-GCM', iv: b64encode(iv) },
        ciphertext: b64encode(new Uint8Array(buf))
      };
      if (meta) envelope.meta = meta;
      return envelope;
    });
  }

  /* ------------------------------------------------------------------ *
   * Hasło (pamięć sesji / urządzenia)
   * ------------------------------------------------------------------ */

  function forgetPassword() {
    try { sessionStorage.removeItem('btc95.password'); localStorage.removeItem('btc95.password'); } catch (e) { /* j.w. */ }
  }

  /* ------------------------------------------------------------------ *
   * Zmiany rejestru wpłat – zaszyfrowane zgłoszenie (GitHub Issue)
   * ------------------------------------------------------------------ */

  function repoSlug() {
    var host = location.hostname;
    if (/\.github\.io$/i.test(host)) {
      var repo = location.pathname.split('/').filter(Boolean)[0];
      return host.split('.')[0] + '/' + (repo || host);
    }
    var meta = document.querySelector('meta[name="btc95-repo"]');
    return meta ? meta.content : '';
  }

  function coreDeposit(d) {
    return { date: d.date, amount_eur: round2(d.amount_eur), amount_pln: round2(d.amount_pln), note: d.note || '' };
  }

  function sameDeposit(a, b) {
    return a.date === b.date && round2(a.amount_eur) === round2(b.amount_eur) &&
      round2(a.amount_pln) === round2(b.amount_pln) && (a.note || '') === (b.note || '');
  }

  function applyDepositChange(list, change) {
    var out = list.slice();
    if (change.type !== 'add') {
      var idx = -1;
      out.some(function (d, i) { if (sameDeposit(d, change.original)) { idx = i; return true; } return false; });
      if (idx < 0) throw new Error('Nie znaleziono tego wpisu w rejestrze – odśwież dane (F5) i spróbuj ponownie.');
      if (change.type === 'delete') out.splice(idx, 1);
      else out[idx] = change.entry;
    } else {
      out.push(change.entry);
    }
    return out.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
  }

  /* ------------------------------------------------------------------ *
   * Wczytywanie danych
   * ------------------------------------------------------------------ */

  function loadViaScript() {
    return new Promise(function (resolve, reject) {
      try { delete window.PORTFOLIO_DATA; } catch (e) { window.PORTFOLIO_DATA = undefined; }
      var script = document.createElement('script');
      script.src = 'data/portfolio.js?t=' + Date.now();
      script.onload = function () {
        script.remove();
        window.PORTFOLIO_DATA ? resolve(window.PORTFOLIO_DATA) : reject(new Error('data/portfolio.js nie zawiera danych'));
      };
      script.onerror = function () { script.remove(); reject(new Error('nie można wczytać data/portfolio.js')); };
      document.head.appendChild(script);
    });
  }

  function loadData() {
    setConnection('loading', 'Łączenie…');
    try { if (!supabaseClient) initSupabase(); } catch (err) { setConnection('err', 'Brak konfiguracji'); showDialog('Błąd Supabase', '<p><code>' + escapeHtml(err.message) + '</code></p>', 'ico-warning'); return Promise.reject(err); }

    return supabaseClient.auth.getSession().then(function (sessionResult) {
      var session = sessionResult.data && sessionResult.data.session;
      if (!session) {
        state.supabaseUser = null;
        state.encrypted = false;
        state.password = null;
        state.data = lockedData(null);
        render();
        return showLogin('Zaloguj się kontem aplikacji Inwestowanie.');
      }
      state.supabaseUser = session.user;
      state.encrypted = true;
      state.password = 'supabase-session';

      return Promise.all([
        supabaseClient.from(SUPABASE_TABLES.deposits).select('*').order('deposit_date', { ascending: true }),
        supabaseClient.from(SUPABASE_TABLES.transactions).select('*').order('tx_date', { ascending: true }),
        supabaseClient.from(SUPABASE_TABLES.history).select('*').order('history_date', { ascending: true })
      ]).then(function (results) {
        results.forEach(function (result) { if (result.error) throw result.error; });
        var deposits = results[0].data.map(function (row) { return { date: row.deposit_date, amount_eur: Number(row.amount_eur), amount_pln: Number(row.amount_pln), note: row.note || '', status: row.status || 'pending', matched_tx_date: row.matched_tx_date || null, id: row.id }; });
        var transactions = results[1].data.map(function (row) { return { id: row.id, txid: row.txid || null, date: row.tx_date, type: row.tx_type, amount_sat: Number(row.amount_sat), amount_btc: Number(row.amount_btc), confirmed: row.confirmed, price_eur: Number(row.price_eur), price_pln: Number(row.price_pln), value_eur: Number(row.value_eur), value_pln: Number(row.value_pln), cost_eur: Number(row.cost_eur), cost_pln: Number(row.cost_pln), cost_source: row.cost_source, deposits_matched: Number(row.deposits_matched) }; });
        var history = results[2].data.map(function (row) { return { date: row.history_date, balance_sat: Number(row.balance_sat), price_eur: Number(row.price_eur), price_pln: Number(row.price_pln), value_eur: Number(row.value_eur), value_pln: Number(row.value_pln), invested_eur: Number(row.invested_eur), invested_pln: Number(row.invested_pln), pnl_eur: Number(row.pnl_eur), pnl_pln: Number(row.pnl_pln), source: row.source }; });

        var balanceSat = transactions.reduce(function (sum, tx) { return sum + (tx.type === 'in' ? tx.amount_sat : -tx.amount_sat); }, 0);
        var latest = history[history.length - 1] || null;
        var investedEur = deposits.reduce(function (sum, dep) { return sum + dep.amount_eur; }, 0);
        var investedPln = deposits.reduce(function (sum, dep) { return sum + dep.amount_pln; }, 0);
        var latestValueEur = latest ? latest.value_eur : (balanceSat / 1e8 * (latest && latest.price_eur || 0));
        var latestValuePln = latest ? latest.value_pln : 0;
        var totalInvestedEur = investedEur;
        var totalInvestedPln = investedPln;
        var btcWithCost = transactions.reduce(function (sum, tx) { return sum + (tx.type === 'in' && tx.confirmed ? Math.abs(tx.amount_btc) : 0); }, 0);
        var avgBuyEur = btcWithCost ? totalInvestedEur / btcWithCost : null;
        var avgBuyPln = btcWithCost ? totalInvestedPln / btcWithCost : null;
        var pnlEur = latestValueEur - totalInvestedEur;
        var pnlPln = latestValuePln - totalInvestedPln;
        state.source = 'supabase';
        state.data = {
          status: 'ok', app: 'BTC Portfolio Manager 95', generated_at: new Date().toISOString(),
          balance: { total_sat: balanceSat, confirmed_sat: balanceSat, unconfirmed_sat: 0 },
          price: latest ? { eur: latest.price_eur, pln: latest.price_pln, source: 'Supabase', date: latest.date } : { eur: 0, pln: 0, source: 'Brak danych', date: null },
          summary: {
            current_value_eur: latestValueEur, current_value_pln: latestValuePln,
            total_invested_eur: totalInvestedEur, total_invested_pln: totalInvestedPln,
            recorded_invested_eur: investedEur, recorded_invested_pln: investedPln,
            estimated_invested_eur: 0, estimated_invested_pln: 0,
            pnl_eur: pnlEur, pnl_pln: pnlPln,
            pnl_percent: totalInvestedEur ? round2(pnlEur / totalInvestedEur * 100) : null,
            pnl_percent_eur: totalInvestedEur ? round2(pnlEur / totalInvestedEur * 100) : null,
            pnl_percent_pln: totalInvestedPln ? round2(pnlPln / totalInvestedPln * 100) : null,
            avg_buy_price_eur: avgBuyEur, avg_buy_price_pln: avgBuyPln,
            price_vs_avg_percent_eur: avgBuyEur && latest ? round2((latest.price_eur - avgBuyEur) / avgBuyEur * 100) : null,
            price_vs_avg_percent_pln: avgBuyPln && latest ? round2((latest.price_pln - avgBuyPln) / avgBuyPln * 100) : null,
            deposits_count: deposits.length
          },
          deposits: deposits, transactions: transactions, history: history, warnings: []
        };
        setConnection('ok', 'Połączono z Supabase');
        render();
      });
    }).catch(function (err) {
      setConnection('err', 'Błąd Supabase');
      showDialog('Błąd danych', '<p>Nie udało się wczytać portfela z Supabase.</p><p><code>' + escapeHtml(err.message || String(err)) + '</code></p>', 'ico-warning');
    });
  }

  function lockedData(envelope) {
    var meta = (envelope && envelope.meta) || {};
    return { status: 'locked', generated_at: meta.generated_at, summary: {}, balance: {}, price: {}, scan: {},
      deposits: [], transactions: [], history: [], warnings: [] };
  }

  function decryptPortfolio(password) {
    setConnection('loading', 'Odszyfrowywanie…');
    return vaultDecrypt(state.envelope, password, 'portfolio').then(function (data) {
      if (state.pendingRecalc && data.generated_at !== state.pendingRecalc) state.pendingRecalc = false;
      state.password = password;
      state.data = data;
      render();
    });
  }

  function unlock() {
    return loadData();
  }

  function lock() {
    if (!supabaseClient) return;
    if (window.parent !== window) window.parent.postMessage({ type: 'a-logout-request' }, '*');
    supabaseClient.auth.signOut().then(function () {
      state.supabaseUser = null;
      state.password = null;
      state.encrypted = false;
      state.selectedDeposit = null;
      state.data = lockedData(null);
      setConnection('locked', 'Zablokowane');
      render();
      showLogin('Wylogowano z Supabase.');
    });
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ------------------------------------------------------------------ *
   * Renderowanie
   * ------------------------------------------------------------------ */

  function render() {
    var d = state.data;
    if (!d) return;
    document.body.classList.toggle('lcd', state.lcd);
    renderMenus();
    renderNotice(d);
    renderTiles(d);
    renderChart(d);
    renderTransactions(d);
    renderSnapshots(d);
    renderDeposits(d);
    renderStatus(d);
  }

  function renderMenus() {
    setText('menu-currency', state.currency);
    $$('[data-action="currency"]').forEach(function (li) {
      li.setAttribute('aria-checked', String(li.dataset.currency === state.currency));
    });
    $$('[data-action="tab"]').forEach(function (li) {
      li.setAttribute('aria-checked', String(li.dataset.tab === state.tab));
    });
    $('[data-action="lcd"]').setAttribute('aria-checked', String(state.lcd));
    $('[data-action="maximize"]').setAttribute('aria-checked', String($('#app-window').classList.contains('maximized')));

    var unlocked = !!state.supabaseUser;
    $('[data-action="unlock"]').setAttribute('aria-disabled', String(unlocked));
    $('[data-action="lock"]').setAttribute('aria-disabled', String(!unlocked));

    var editable = !state.encrypted || unlocked;
    $('#dep-add').disabled = !editable;
    $('#dep-edit').disabled = !editable || !state.selectedDeposit;
    $('#dep-delete').disabled = !editable || !state.selectedDeposit;
  }

  function renderNotice(d) {
    var items = (d.warnings || []).slice();
    if (d.status === 'locked') {
      items.unshift('Zaloguj się kontem Supabase używanym przez aplikację Inwestowanie.');
    }
    if (d.status === 'awaiting_first_run') {
      items.unshift('Oczekiwanie na pierwszy przebieg GitHub Actions – dodaj sekret BTC_ZPUB i uruchom workflow „Update BTC portfolio”.');
    }
    if (d.demo) items.unshift('Tryb DEMO – wyświetlane są dane syntetyczne, nie Twój portfel.');
    var list = $('#notice-list');
    list.textContent = '';
    items.forEach(function (text) { list.appendChild(el('li', { text: text })); });
    $('#notice').hidden = items.length === 0;
  }

  function renderTiles(d) {
    var s = d.summary || {};
    var b = d.balance || {};
    var p = d.price || {};
    var C = state.currency;
    var other = C === 'EUR' ? 'PLN' : 'EUR';
    var otherKey = other.toLowerCase();

    setText('tile-value', money(pick(s, 'current_value'), C));
    setText('tile-btc', btc(b.total_sat) + ' BTC');
    var satsLine = satsText(b.total_sat) + ' sat';
    if (isNum(b.unconfirmed_sat) && b.unconfirmed_sat !== 0) satsLine += ' (niepotw. ' + satsText(b.unconfirmed_sat, true) + ')';
    setText('tile-sats', satsLine);

    setText('tile-invested', money(pick(s, 'total_invested'), C));
    setText('tile-invested-sub', 'Wpłaty: ' + money(pick(s, 'recorded_invested'), C) + ' (' + (s.deposits_count || 0) + ')');
    var est = pick(s, 'estimated_invested');
    setText('tile-invested-note', isNum(est) && est > 0 ? 'w tym szacunek: ' + money(est, C) : 'Cost basis z rejestru wpłat');

    var pnl = pick(s, 'pnl');
    var pnlPct = pick(s, 'pnl_percent');
    setText('tile-pnl', money(pnl, C, true), 'display-main ' + trendClass(pnl));
    setText('tile-pnl-pct', (isNum(pnlPct) ? (pnlPct >= 0 ? '▲ ' : '▼ ') : '') + percent(pnlPct), 'display-sub ' + trendClass(pnlPct));
    setText('tile-pnl-other', other + ': ' + money(s['pnl_' + otherKey], other, true) + ' (' + percent(s['pnl_percent_' + otherKey]) + ')');

    setText('tile-avg', money(pick(s, 'avg_buy_price'), C));
    setText('tile-price', money(p[cur()], C));
    var diff = pick(s, 'price_vs_avg_percent');
    setText('tile-price-diff', percent(diff), trendClass(diff));
  }

  function filteredHistory(d) {
    var hist = (d.history || []).filter(function (h) { return isNum(h['value_' + cur()]); });
    if (state.range === 'all' || !hist.length) return hist;
    var days = parseInt(state.range, 10);
    var last = new Date(hist[hist.length - 1].date + 'T00:00:00Z');
    var from = new Date(last.getTime() - days * 86400000).toISOString().slice(0, 10);
    return hist.filter(function (h) { return h.date >= from; });
  }

  function renderChart(d) {
    $$('.range-buttons button').forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.range === state.range));
    });
    var empty = $('#chart-empty');
    var canvas = $('#chart');

    if (!window.Chart) {
      empty.textContent = 'Biblioteka wykresów (Chart.js z CDN) nie została wczytana – sprawdź połączenie z internetem.';
      empty.hidden = false;
      canvas.hidden = true;
      return;
    }
    var hist = filteredHistory(d);
    if (hist.length < 1) {
      empty.textContent = d.status === 'locked'
        ? '🔒 Zaloguj się kontem Supabase, aby zobaczyć wykres.'
        : 'Brak odczytów do narysowania wykresu. Pojawią się po pierwszym przebiegu GitHub Actions.';
      empty.hidden = false;
      canvas.hidden = true;
      return;
    }
    empty.hidden = true;
    canvas.hidden = false;

    var point = function (key) {
      return function (h) { return { x: dayNumber(h.date), y: h[key + '_' + cur()] }; };
    };
    var values = hist.map(point('value'));
    var invested = hist.map(point('invested'));
    var radius = hist.length > 90 ? 0 : 2;

    if (state.chart) {
      var cfg = state.chart;
      cfg.data.datasets[0].data = values;
      cfg.data.datasets[1].data = invested;
      cfg.data.datasets.forEach(function (ds) { ds.pointRadius = radius; });
      cfg.$hist = hist;
      cfg.update('none');
      return;
    }

    var Chart = window.Chart;
    Chart.defaults.font.family = '"Pixelated MS Sans Serif", "MS Sans Serif", "Microsoft Sans Serif", Tahoma, Arial, sans-serif';
    Chart.defaults.font.size = 11;
    Chart.defaults.color = '#000000';

    state.chart = new Chart(canvas, {
      type: 'line',
      data: {
        datasets: [
          {
            label: 'Wartość portfela',
            data: values,
            borderColor: COLORS.value,
            backgroundColor: COLORS.value,
            borderWidth: 2,
            pointStyle: 'rect',
            pointRadius: radius,
            pointHoverRadius: 4,
            tension: 0,
            fill: false
          },
          {
            label: 'Zainwestowany kapitał',
            data: invested,
            borderColor: COLORS.invested,
            backgroundColor: COLORS.invested,
            borderWidth: 2,
            borderDash: [6, 3],
            stepped: true,
            pointStyle: 'rect',
            pointRadius: 0,
            pointHoverRadius: 4,
            fill: false
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#ffffe1',
            titleColor: '#000000',
            bodyColor: '#000000',
            borderColor: '#000000',
            borderWidth: 1,
            cornerRadius: 0,
            caretSize: 0,
            displayColors: true,
            boxWidth: 8,
            boxHeight: 8,
            titleFont: { weight: 'bold' },
            callbacks: {
              title: function (items) {
                var h = state.chart.$hist[items[0].dataIndex];
                return h ? dateText(h.date) : '';
              },
              label: function (ctx) {
                return ' ' + ctx.dataset.label + ': ' + money(ctx.parsed.y, state.currency);
              },
              afterBody: function (items) {
                var h = state.chart.$hist[items[0].dataIndex];
                if (!h) return '';
                var pnl = h['pnl_' + cur()];
                return [
                  ' PnL: ' + money(pnl, state.currency, true),
                  ' Saldo: ' + btc(h.balance_sat) + ' BTC',
                  ' Źródło: ' + (h.source === 'backfill' ? 'rekonstrukcja' : 'odczyt dzienny')
                ];
              }
            }
          }
        },
        scales: {
          x: {
            type: 'linear',
            grid: { color: COLORS.grid, drawTicks: true },
            border: { color: COLORS.axis },
            ticks: {
              maxRotation: 0,
              maxTicksLimit: 9,
              precision: 0,
              callback: function (v) { return dateText(new Date(v * 86400000).toISOString()); }
            }
          },
          y: {
            grid: { color: COLORS.grid },
            border: { color: COLORS.axis },
            beginAtZero: true,
            ticks: {
              callback: function (v) { return nf0.format(v) + (state.currency === 'PLN' ? ' zł' : ' €'); }
            }
          }
        }
      }
    });
    state.chart.$hist = hist;
  }

  var TX_TYPES = { 'in': ['▼ Wpływ', 'profit'], out: ['▲ Wypływ', 'loss'], self: ['↔ Wewnętrzna', ''] };
  var COST_SOURCE = { deposits: 'wpłata', estimate: 'szacunek', missing: 'brak ceny' };

  function renderTransactions(d) {
    var body = $('#tx-body');
    body.textContent = '';
    var C = state.currency;
    var txs = d.transactions || [];
    if (!txs.length) {
      body.appendChild(el('tr', null, [el('td', { colspan: '8', className: 'muted', text: 'Brak transakcji on-chain.' })]));
      return;
    }
    txs.forEach(function (t) {
      var type = TX_TYPES[t.type] || [t.type, ''];
      var cost = pick(t, 'cost');
      var costText = isNum(cost) ? money(cost, C) + ' (' + (COST_SOURCE[t.cost_source] || t.cost_source) + ')'
        : (t.cost_source === 'missing' ? 'brak ceny' : '—');
      var row = el('tr', null, [
        td(dateText(t.date)),
        td(type[0], type[1]),
        td(btc(t.amount_sat, true), 'num ' + trendClass(t.amount_sat)),
        td(satsText(t.amount_sat, true), 'num'),
        td(money(pick(t, 'price'), C), 'num'),
        td(money(pick(t, 'value'), C), 'num'),
        td(costText, 'num'),
        td(t.confirmed ? 'Potwierdzona' : '⌛ W mempoolu')
      ]);
      row.addEventListener('dblclick', function () {
        if (!/^[a-f0-9]{64}$/i.test(t.txid || '')) {
          showDialog('Brak identyfikatora transakcji', '<p>Uruchom synchronizację portfela, aby pobrać txid i otworzyć transakcję w mempool.space.</p>', 'ico-info');
          return;
        }
        window.open('https://mempool.space/tx/' + encodeURIComponent(t.txid), '_blank', 'noopener,noreferrer');
      });
      if (t.txid) { row.style.cursor = 'pointer'; row.title = 'Dwuklik: otwórz transakcję w mempool.space'; }
      body.appendChild(row);
    });
  }

  function renderSnapshots(d) {
    var body = $('#snap-body');
    body.textContent = '';
    var C = state.currency;
    var hist = (d.history || []).slice().reverse();
    if (!hist.length) {
      body.appendChild(el('tr', null, [el('td', { colspan: '7', className: 'muted', text: 'Brak odczytów.' })]));
      return;
    }
    hist.forEach(function (h) {
      var pnl = pick(h, 'pnl');
      body.appendChild(el('tr', null, [
        td(dateText(h.date)),
        td(btc(h.balance_sat), 'num'),
        td(money(pick(h, 'price'), C), 'num'),
        td(money(pick(h, 'value'), C), 'num'),
        td(money(pick(h, 'invested'), C), 'num'),
        td(money(pnl, C, true), 'num ' + trendClass(pnl)),
        td(h.source === 'backfill' ? 'Rekonstrukcja' : 'Odczyt dzienny', h.source === 'backfill' ? 'muted' : '')
      ]));
    });
  }

  function renderDeposits(d) {
    var body = $('#dep-body');
    body.textContent = '';
    var deps = (d.deposits || []).slice().reverse();
    var totalEur = 0, totalPln = 0;
    if (state.selectedDeposit && deps.indexOf(state.selectedDeposit) < 0) state.selectedDeposit = null;
    if (!deps.length) {
      var emptyText = d.status === 'locked' ? '🔒 Zaloguj się, aby zobaczyć wpisy.' : 'Brak wpisów w rejestrze wpłat.';
      body.appendChild(el('tr', null, [el('td', { colspan: '5', className: 'muted', text: emptyText })]));
    }
    deps.forEach(function (dep) {
      totalEur += dep.amount_eur || 0;
      totalPln += dep.amount_pln || 0;
      var status = dep.status === 'matched'
        ? td('✓ tx z ' + dateText(dep.matched_tx_date), 'profit')
        : dep.status === 'sent' ? td('📨 wysłano, czeka na GitHub Actions', 'muted') : td('⌛ brak tx on-chain', 'muted');
      var row = el('tr', { tabindex: '-1', 'aria-selected': String(dep === state.selectedDeposit) }, [
        td(dateText(dep.date)),
        td(money(dep.amount_eur, 'EUR'), 'num' + (state.currency === 'EUR' ? '' : ' muted')),
        td(money(dep.amount_pln, 'PLN'), 'num' + (state.currency === 'PLN' ? '' : ' muted')),
        td(dep.note || ''),
        status
      ]);
      row.addEventListener('click', function () { selectDeposit(dep, row); });
      row.addEventListener('dblclick', function () { selectDeposit(dep, row); runAction('deposit-edit'); });
      row.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') runAction('deposit-edit');
        else if (e.key === 'Delete') runAction('deposit-delete');
        else if (e.key === 'ArrowDown' && row.nextElementSibling) { e.preventDefault(); row.nextElementSibling.click(); row.nextElementSibling.focus(); }
        else if (e.key === 'ArrowUp' && row.previousElementSibling) { e.preventDefault(); row.previousElementSibling.click(); row.previousElementSibling.focus(); }
      });
      body.appendChild(row);
    });
    setText('dep-total-eur', money(totalEur, 'EUR'));
    setText('dep-total-pln', money(totalPln, 'PLN'));
    setText('dep-total-count', deps.length + ' wpis(ów)');

    var un = d.unassigned_deposits || [];
    $('#unassigned-box').hidden = un.length === 0;
    var ub = $('#unassigned-body');
    ub.textContent = '';
    un.forEach(function (u) {
      ub.appendChild(el('tr', null, [
        td(dateText(u.date)),
        td(btc(u.amount_sat), 'num'),
        td(money(pick(u, 'price'), state.currency), 'num'),
        td(money(u.estimated_eur, 'EUR'), 'num'),
        td(money(u.estimated_pln, 'PLN'), 'num'),
        td(isNum(u.estimated_eur) ? '⚠ do uzupełnienia' : '⚠ brak ceny – uzupełnij', 'loss')
      ]));
    });
  }

  function setConnection(kind, text) {
    var led = { ok: 'ok', warn: 'warn', err: 'err' }[kind] || '';
    $('#status-led').className = 'led ' + led;
    $('#tray-led').className = 'led ' + led;
    setText('status-conn-text', text);
  }

  function selectDeposit(dep, row) {
    state.selectedDeposit = dep;
    $$('#dep-body tr').forEach(function (tr) { tr.setAttribute('aria-selected', String(tr === row)); });
    renderMenus();
  }

  function renderStatus(d) {
    if (d.status === 'locked') setConnection('warn', '🔒 Zablokowane');
    else if (d.status === 'awaiting_first_run') setConnection('warn', 'Brak danych');
    else if (state.source === 'supabase') setConnection('ok', 'Połączono z Supabase');
    else setConnection('warn', 'Brak połączenia');

    setText('status-updated', 'Ostatnia aktualizacja (GitHub Actions): ' + dateTimeText(d.generated_at));
    var scan = d.scan || {};
    setText('status-addresses', 'Adresy: ' + (isNum(scan.addresses_scanned) ? scan.addresses_scanned : '—') +
      (isNum(scan.addresses_used) ? ' (używ. ' + scan.addresses_used + ')' : ''));
    setText('status-source', 'Kurs: ' + ((d.price && d.price.source) || '—'));
    $('#status-updated').title = d.generated_at || '';
  }

  /* ------------------------------------------------------------------ *
   * Zakładki
   * ------------------------------------------------------------------ */

  function selectTab(name, focus) {
    if (TABS.indexOf(name) < 0) return;
    state.tab = name;
    TABS.forEach(function (t) {
      var tab = $('#tab-' + t);
      var selected = t === name;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      $('#panel-' + t).hidden = !selected;
      if (selected && focus) tab.focus();
    });
    renderMenus();
  }

  function initTabs() {
    TABS.forEach(function (t, i) {
      var tab = $('#tab-' + t);
      tab.addEventListener('click', function () { selectTab(t); });
      tab.addEventListener('keydown', function (e) {
        if (e.key === 'ArrowRight') selectTab(TABS[(i + 1) % TABS.length], true);
        if (e.key === 'ArrowLeft') selectTab(TABS[(i + TABS.length - 1) % TABS.length], true);
      });
    });
  }

  /* ------------------------------------------------------------------ *
   * Menu
   * ------------------------------------------------------------------ */

  function topItems() { return $$('#menubar > li'); }

  function closeMenus() {
    topItems().forEach(function (li) { li.setAttribute('aria-expanded', 'false'); });
  }

  function openMenu(li, focusFirst) {
    closeMenus();
    li.setAttribute('aria-expanded', 'true');
    if (focusFirst) {
      var first = li.querySelector('[role=menu] > li:not([role=separator])');
      if (first) first.focus();
    }
  }

  function anyMenuOpen() { return topItems().some(function (li) { return li.getAttribute('aria-expanded') === 'true'; }); }

  function initMenus() {
    topItems().forEach(function (li, index) {
      li.addEventListener('mousedown', function (e) {
        if (e.target.closest('[role=menu]')) return;
        e.preventDefault();
        li.getAttribute('aria-expanded') === 'true' ? closeMenus() : openMenu(li);
        li.focus();
      });
      li.addEventListener('mouseenter', function () { if (anyMenuOpen() && li.getAttribute('aria-expanded') !== 'true') openMenu(li); });
      li.addEventListener('keydown', function (e) {
        var items = topItems();
        var entries = $$('[role=menu] > li:not([role=separator])', li);
        var pos = entries.indexOf(document.activeElement);
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
          if (pos >= 0 && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); entries[pos].click(); return; }
          e.preventDefault();
          if (li.getAttribute('aria-expanded') !== 'true') openMenu(li, true);
          else if (entries.length) entries[(pos + 1) % entries.length].focus();
        } else if (e.key === 'ArrowUp' && entries.length) {
          e.preventDefault();
          entries[(pos - 1 + entries.length) % entries.length].focus();
        } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          var next = items[(index + (e.key === 'ArrowRight' ? 1 : items.length - 1)) % items.length];
          next.focus();
          if (anyMenuOpen()) openMenu(next, true);
        } else if (e.key === 'Escape') {
          closeMenus();
          li.focus();
        }
      });
    });

    $$('[data-action]').forEach(function (item) {
      item.addEventListener('click', function (e) {
        e.stopPropagation();
        if (item.getAttribute('aria-disabled') === 'true') return;
        closeMenus();
        closeStartMenu();
        runAction(item.dataset.action, item);
      });
    });

    document.addEventListener('mousedown', function (e) {
      if (!e.target.closest('#menubar')) closeMenus();
      if (!e.target.closest('#start-menu') && !e.target.closest('#start-button')) closeStartMenu();
    });
  }

  function runAction(action, item) {
    switch (action) {
      case 'refresh': loadData(); break;
      case 'download': downloadJson(); break;
      case 'close': closeWindow(); break;
      case 'open': openWindow(); break;
      case 'tab': openWindow(); selectTab(item.dataset.tab); break;
      case 'lcd': setLcd(!state.lcd); break;
      case 'maximize': toggleMaximize(); break;
      case 'currency': setCurrency(item.dataset.currency); break;
      case 'about': showAbout(); break;
      case 'privacy': showPrivacy(); break;
      case 'help-deposits': showDepositsHelp(); break;
      case 'unlock': unlock(); break;
      case 'lock': lock(); break;
      case 'deposit-add': editDeposit(null); break;
      case 'deposit-edit': if (state.selectedDeposit) editDeposit(state.selectedDeposit); break;
      case 'deposit-delete': if (state.selectedDeposit) deleteDeposit(state.selectedDeposit); break;
    }
  }

  function setCurrency(c) {
    state.currency = c === 'PLN' ? 'PLN' : 'EUR';
    writePref(STORAGE.currency, state.currency);
    render();
  }

  function setLcd(on) {
    state.lcd = on;
    writePref(STORAGE.lcd, on ? '1' : '0');
    document.body.classList.toggle('lcd', on);
    renderMenus();
  }

  function downloadJson() {
    if (!state.data || state.data.status === 'locked') return;
    var blob = new Blob([JSON.stringify(state.data, null, 2)], { type: 'application/json' });
    var a = el('a', { href: URL.createObjectURL(blob), download: 'portfolio.json' });
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 0);
  }

  /* ------------------------------------------------------------------ *
   * Okno, pasek zadań, menu Start
   * ------------------------------------------------------------------ */

  function win() { return $('#app-window'); }

  function openWindow() {
    var w = win();
    w.hidden = false;
    w.classList.add('active');
    $('#task-button').hidden = false;
    $('#task-button').classList.add('active');
  }

  function minimizeWindow() {
    win().hidden = true;
    $('#task-button').classList.remove('active');
  }

  function closeWindow() {
    win().hidden = true;
    $('#task-button').hidden = true;
  }

  function toggleMaximize() {
    var w = win();
    var max = w.classList.toggle('maximized');
    $('[data-maximize]', w).setAttribute('aria-label', max ? 'Przywróć' : 'Maksymalizuj');
    $('[data-maximize]', w).title = max ? 'Przywróć' : 'Maksymalizuj';
    renderMenus();
  }

  function closeStartMenu() {
    $('#start-menu').hidden = true;
    $('#start-button').classList.remove('active');
    $('#start-button').setAttribute('aria-expanded', 'false');
  }

  function initWindow() {
    var w = win();
    $('[data-minimize]', w).addEventListener('click', minimizeWindow);
    $('[data-maximize]', w).addEventListener('click', toggleMaximize);
    $('[data-close]', w).addEventListener('click', closeWindow);
    $('.title-bar', w).addEventListener('dblclick', function (e) { if (!e.target.closest('button')) toggleMaximize(); });

    $('#task-button').addEventListener('click', function () {
      if (w.hidden) openWindow();
      else if (this.classList.contains('active')) minimizeWindow();
      else openWindow();
    });

    $('#desktop-icon').addEventListener('dblclick', openWindow);
    $('#desktop-icon').addEventListener('keydown', function (e) { if (e.key === 'Enter') openWindow(); });
    w.addEventListener('mousedown', function () { w.classList.add('active'); });
    $('#desktop').addEventListener('mousedown', function (e) { if (e.target.id === 'desktop') w.classList.remove('active'); });

    $('#start-button').addEventListener('click', function () {
      var menu = $('#start-menu');
      var open = menu.hidden;
      menu.hidden = !open;
      this.classList.toggle('active', open);
      this.setAttribute('aria-expanded', String(open));
    });

    $$('.range-buttons button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.range = b.dataset.range;
        writePref(STORAGE.range, state.range);
        if (state.data) renderChart(state.data);
      });
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'F5' && !e.ctrlKey) { e.preventDefault(); if (!dialog) loadData(); }
      if (e.key === 'Escape') { closeMenus(); closeStartMenu(); if (dialog) cancelDialog(); }
      if (e.altKey && !e.ctrlKey && /^[pwam]$/i.test(e.key)) {
        var idx = { p: 0, w: 1, a: 2, m: 3 }[e.key.toLowerCase()];
        var li = topItems()[idx];
        if (li) { e.preventDefault(); li.focus(); openMenu(li, true); }
      }
    });

    function tick() {
      var now = new Date();
      setText('tray-clock', String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0'));
    }
    tick();
    setInterval(tick, 15000);
  }

  /* ------------------------------------------------------------------ *
   * Okna dialogowe
   * ------------------------------------------------------------------ */

  var dialog = null;

  /* showDialog(title, html, icon) lub showDialog({ title, html, icon, wide, buttons, onOpen }).
   * Przycisk: { id, label, primary, busyText, action(form) } – action może zwrócić Promise;
   * odrzucenie pokazuje błąd w oknie i zostawia je otwarte. Wynik: { button, value } lub null (Anuluj/Esc). */
  function showDialog(opts) {
    if (typeof opts === 'string') opts = { title: arguments[0], html: arguments[1], icon: arguments[2] };
    if (dialog) finishDialog(null);
    var buttons = opts.buttons || [{ id: 'ok', label: 'OK', primary: true }];
    return new Promise(function (resolve) {
      dialog = { buttons: buttons, resolve: resolve, lastFocus: document.activeElement, busy: false, locked: null };
      setText('dialog-title', opts.title || 'Informacja');
      $('#dialog-icon').setAttribute('href', '#' + (opts.icon || 'ico-info'));
      $('#dialog-body').innerHTML = opts.html || '';
      $('#dialog .dialog').classList.toggle('wide', !!opts.wide);
      setDialogError('');
      $('#dialog-busy').hidden = true;
      var actions = $('#dialog-actions');
      actions.textContent = '';
      buttons.forEach(function (b) {
        var btn = el('button', { type: b.primary ? 'submit' : 'button', text: b.label, className: b.primary ? 'primary' : '' });
        if (!b.primary) btn.addEventListener('click', function () { runDialogButton(b); });
        actions.appendChild(btn);
      });
      $('#dialog').hidden = false;
      if (opts.onOpen) opts.onOpen($('#dialog-form'));
      focusDialog();
    });
  }

  function focusDialog(fieldName) {
    var form = $('#dialog-form');
    var target = (fieldName && form.elements[fieldName]) ||
      $('#dialog-body input:not([type=checkbox]):not([disabled])') || $('#dialog-actions .primary') || $('#dialog-actions button');
    if (!target) return;
    target.focus();
    if (target.select && target.type !== 'date') target.select();
  }

  function setDialogError(text) {
    var box = $('#dialog-error');
    box.textContent = text || '';
    box.hidden = !text;
  }

  function setDialogBusy(on, text) {
    if (!dialog) return;
    dialog.busy = on;
    $('#dialog .dialog').classList.toggle('busy', on);
    $('#dialog-busy').hidden = !on;
    setText('dialog-busy-text', text || 'Proszę czekać…');
    if (on) {
      dialog.locked = $$('#dialog-form button, #dialog-form input').filter(function (x) { return !x.disabled; });
      dialog.locked.forEach(function (x) { x.disabled = true; });
    } else if (dialog.locked) {
      dialog.locked.forEach(function (x) { x.disabled = false; });
      dialog.locked = null;
    }
  }

  function runDialogButton(b) {
    if (!dialog || dialog.busy) return;
    if (!b.action) { finishDialog({ button: b.id }); return; }
    var current = dialog;
    setDialogError('');
    var form = $('#dialog-form');
    var pending;
    try { pending = Promise.resolve(b.action(form)); } catch (err) { pending = Promise.reject(err); }
    setDialogBusy(true, b.busyText);
    pending.then(function (value) {
      if (dialog !== current) return;
      setDialogBusy(false);
      finishDialog({ button: b.id, value: value });
    }, function (err) {
      if (dialog !== current) return;
      setDialogBusy(false);
      setDialogError((err && err.message) || String(err));
      focusDialog(err && err.field);
    });
  }

  function finishDialog(result) {
    var d = dialog;
    if (!d) return;
    dialog = null;
    $('#dialog').hidden = true;
    if (d.lastFocus && d.lastFocus.focus && document.contains(d.lastFocus)) d.lastFocus.focus();
    d.resolve(result);
  }

  function cancelDialog() {
    if (dialog && !dialog.busy) finishDialog(null);
  }

  function fieldError(message, field) {
    var err = new Error(message);
    err.field = field;
    return err;
  }

  /* --- logowanie (ekran jak w A) ------------------------------------ */

  var login = { screen: null, form: null, user: null, pass: null, remember: null, error: null, notice: null, ok: null };
  var loginPromise = null;
  var loginResolve = null;
  var loginBusy = false;

  function readUser() { try { return localStorage.getItem(STORAGE.user) || ''; } catch (e) { return ''; } }
  function writeUser(v) { try { if (v) localStorage.setItem(STORAGE.user, v); else localStorage.removeItem(STORAGE.user); } catch (e) { /* storage niedostępny */ } }

  function setLoginError(msg) {
    login.error.textContent = msg || '';
    login.error.hidden = !msg;
  }

  function setLoginBusy(on) {
    loginBusy = on;
    login.ok.disabled = on;
    login.form.classList.toggle('busy', on);
  }

  function hideLogin(result) {
    login.screen.hidden = true;
    login.pass.value = '';
    setLoginError('');
    var resolve = loginResolve;
    loginPromise = null;
    loginResolve = null;
    if (resolve) resolve(result);
  }

  /* Blokada przed szybkimi próbami logowania: 10 błędnych prób → 30 s, każda kolejna dwa razy dłuższa (maks. 15 min).
   * Stan w localStorage, więc odświeżenie strony go nie zeruje. */
  var LOCK_KEY = 'b.lock';
  var MAX_FAILS = 10;
  var LOCK_BASE_S = 30;

  function lockState() {
    try { return JSON.parse(localStorage.getItem(LOCK_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function lockWait() { return Math.max(0, Math.ceil(((lockState().until || 0) - Date.now()) / 1000)); }
  function recordFail() {
    var s = lockState();
    s.fails = (s.fails || 0) + 1;
    if (s.fails >= MAX_FAILS) {
      s.level = (s.level || 0) + 1;
      s.until = Date.now() + Math.min(LOCK_BASE_S * Math.pow(2, s.level - 1), 900) * 1000;
      s.fails = 0;
    }
    try { localStorage.setItem(LOCK_KEY, JSON.stringify(s)); } catch (e) { /* storage niedostępny */ }
  }
  function clearLock() { try { localStorage.removeItem(LOCK_KEY); } catch (e) { /* j.w. */ } }

  function showLogin(notice) {
    state.data = lockedData(state.envelope);
    render();
    if (loginPromise) return loginPromise;
    login.user.value = readUser();
    login.pass.value = '';
    login.remember.checked = false;
    login.notice.textContent = notice || '';
    login.notice.hidden = !notice;
    setLoginError('');
    setLoginBusy(false);
    login.screen.hidden = false;
    (login.user.value ? login.pass : login.user).focus();
    loginPromise = new Promise(function (resolve) { loginResolve = resolve; });
    return loginPromise;
  }

  function submitLogin() {
    if (loginBusy) return;
    var email = login.user.value.trim();
    var password = login.pass.value;
    if (email && !/^\S+@\S+\.\S+$/.test(email)) { setLoginError('Podaj poprawny adres e-mail albo zostaw pole puste.'); login.user.focus(); return; }
    if (!password) { setLoginError('Wpisz hasło.'); login.pass.focus(); return; }
    var wait = lockWait();
    if (wait > 0) { setLoginError('Zbyt wiele prób. Odczekaj ' + wait + ' s.'); login.pass.focus(); return; }
    setLoginError('');
    setLoginBusy(true);
    try { if (!supabaseClient) initSupabase(); } catch (err) { setLoginBusy(false); setLoginError(err.message); return; }
    setSupabaseRemembered(login.remember.checked);
    supabaseClient.auth.signInWithPassword({ email: email, password: password }).then(function (result) {
      if (result.error) throw result.error;
      clearLock();
      writeUser(email);
      setLoginBusy(false);
      hideLogin(true);
      return loadData();
    }).catch(function (err) {
      recordFail();
      setLoginBusy(false);
      var left = lockWait();
      setLoginError((err && err.message) || 'Nieprawidłowe hasło.' + (left > 0 ? ' Zbyt wiele prób – odczekaj ' + left + ' s.' : ''));
      renderStatus(state.data);
      login.pass.focus();
      login.pass.select();
    });
  }

  function initLogin() {
    login.screen = $('#login-screen');
    login.form = $('#login-form');
    login.user = $('#login-user');
    login.pass = $('#login-pass');
    login.remember = $('#login-remember');
    login.error = $('#login-error');
    login.notice = $('#login-notice');
    login.ok = $('#login-ok');
    login.form.addEventListener('submit', function (e) { e.preventDefault(); submitLogin(); });
  }

  /* --- rejestr wpłat ------------------------------------------------ */

  function ensureWritable() {
    if (!supabaseClient) initSupabase();
    return supabaseClient.auth.getSession().then(function (result) {
      if (!result.data || !result.data.session) {
        showLogin('Zaloguj się, aby edytować wpłaty.');
        return false;
      }
      state.supabaseUser = result.data.session.user;
      state.encrypted = true;
      state.password = 'supabase-session';
      return true;
    });
  }

  function parseAmount(text) {
    var s = String(text || '').replace(/[\s\u00a0€]|zł|eur|pln/gi, '').replace(',', '.');
    return /^\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
  }

  function amountValue(v) { return isNum(v) ? round2(v).toFixed(2).replace('.', ',') : ''; }

  function readDepositForm(form) {
    var date = form.elements.date.value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw fieldError('Podaj datę wpłaty.', 'date');
    if (date > todayIso()) throw fieldError('Data wpłaty nie może być z przyszłości.', 'date');
    var eur = parseAmount(form.elements.eur.value);
    if (!(eur > 0)) throw fieldError('Podaj kwotę w EUR (liczba większa od zera, np. 50,00).', 'eur');
    var pln = parseAmount(form.elements.pln.value);
    if (!(pln > 0)) throw fieldError('Podaj kwotę w PLN (liczba większa od zera) lub użyj przelicznika NBP.', 'pln');
    var entry = { date: date, amount_eur: round2(eur), amount_pln: round2(pln) };
    var note = form.elements.note.value.trim().slice(0, 120);
    if (note) entry.note = note;
    return entry;
  }

  function nbpRate(date) {
    var from = new Date(Date.parse(date + 'T00:00:00Z') - 10 * 86400000).toISOString().slice(0, 10);
    return fetch('https://api.nbp.pl/api/exchangerates/rates/a/eur/' + from + '/' + date + '/?format=json', { cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('NBP nie zwrócił kursu EUR dla tej daty (HTTP ' + r.status + ').');
        return r.json();
      })
      .then(function (j) {
        var last = j.rates[j.rates.length - 1];
        return { mid: last.mid, date: last.effectiveDate };
      });
  }

  function bindNbpButton(form) {
    var button = $('#f-nbp', form);
    button.addEventListener('click', function () {
      var eur = parseAmount(form.elements.eur.value);
      if (!(eur > 0)) { setDialogError('Najpierw wpisz kwotę w EUR.'); focusDialog('eur'); return; }
      if (!form.elements.date.value) { setDialogError('Najpierw wybierz datę wpłaty.'); focusDialog('date'); return; }
      setDialogError('');
      button.disabled = true;
      nbpRate(form.elements.date.value).then(function (r) {
        form.elements.pln.value = amountValue(eur * r.mid);
        setText('f-nbp-info', 'Kurs średni NBP z ' + dateText(r.date) + ': ' + r.mid.toFixed(4).replace('.', ',') +
          ' PLN/EUR. Popraw kwotę, jeśli bank przeliczył inaczej.');
      }).catch(function (err) {
        setDialogError(err.message === 'Failed to fetch' ? 'Brak połączenia z api.nbp.pl.' : err.message);
      }).then(function () { button.disabled = false; });
    });
  }

  function editDeposit(dep) {
    ensureWritable().then(function (ok) {
      if (!ok) return null;
      var isNew = !dep;
      var v = dep || { date: todayIso(), note: '' };
      return showDialog({
        title: isNew ? 'Nowa wpłata' : 'Edycja wpłaty',
        icon: 'ico-coin',
        wide: true,
        html: '<div class="form-grid">' +
          '<label for="f-date">Data wpłaty:</label>' +
          '<input type="date" id="f-date" name="date" max="' + todayIso() + '" value="' + escapeHtml(v.date || '') + '">' +
          '<label for="f-eur">Kwota EUR:</label>' +
          '<input type="text" inputmode="decimal" id="f-eur" name="eur" placeholder="np. 50,00" value="' + amountValue(v.amount_eur) + '">' +
          '<label for="f-pln">Kwota PLN:</label>' +
          '<div class="field-row"><input type="text" inputmode="decimal" id="f-pln" name="pln" placeholder="np. 223,37" value="' +
          amountValue(v.amount_pln) + '"><button type="button" id="f-nbp">Przelicz z EUR (NBP)</button></div>' +
          '<label for="f-note">Notatka:</label>' +
          '<input type="text" id="f-note" name="note" maxlength="120" value="' + escapeHtml(v.note || '') + '">' +
          '</div>' +
          '<p class="hint" id="f-nbp-info">W PLN wpisz kwotę faktycznie zapłaconą (z wyciągu). Przycisk NBP wylicza ją z EUR po średnim kursie z dnia wpłaty.</p>' +
          '<p class="hint">Zmiana zostanie zapisane bezpośrednio w Supabase i będzie widoczna po synchronizacji portfela.</p>',
        onOpen: bindNbpButton,
        buttons: [
          {
            id: 'save', label: 'Zapisz', primary: true, busyText: 'Zapisywanie…',
            action: function (form) {
              var entry = readDepositForm(form);
              if (!isNew && sameDeposit(entry, dep)) return null;
              var payload = { deposit_date: entry.date, amount_eur: entry.amount_eur, amount_pln: entry.amount_pln, note: entry.note || '', status: 'pending', matched_tx_date: null };
              if (isNew) return supabaseClient.from(SUPABASE_TABLES.deposits).insert(payload).select('*').single().then(function (result) {
                if (result.error) throw result.error;
                return { saved: true, deposit: { date: result.data.deposit_date, amount_eur: Number(result.data.amount_eur), amount_pln: Number(result.data.amount_pln), note: result.data.note || '', status: result.data.status, matched_tx_date: result.data.matched_tx_date, id: result.data.id } };
              });
              return supabaseClient.from(SUPABASE_TABLES.deposits).update(payload).eq('id', dep.id).select('*').single().then(function (result) {
                if (result.error) throw result.error;
                return { saved: true, deposit: { date: result.data.deposit_date, amount_eur: Number(result.data.amount_eur), amount_pln: Number(result.data.amount_pln), note: result.data.note || '', status: result.data.status, matched_tx_date: result.data.matched_tx_date, id: result.data.id } };
              });
            }
          },
          { id: 'cancel', label: 'Anuluj' }
        ]
      });
    }).then(function (res) {
      if (!res || !res.value) return;
      loadData();
    });
  }

  function deleteDeposit(dep) {
    ensureWritable().then(function (ok) {
      if (!ok) return null;
      return showDialog({
        title: 'Usuwanie wpłaty',
        icon: 'ico-warning',
        html: '<p>Czy na pewno usunąć wpłatę z dnia <b>' + escapeHtml(dateText(dep.date)) + '</b> (' +
          escapeHtml(money(dep.amount_eur, 'EUR')) + ' / ' + escapeHtml(money(dep.amount_pln, 'PLN')) + ')?</p>',
        buttons: [
          {
            id: 'yes', label: 'Tak', primary: true, busyText: 'Usuwanie…',
            action: function () {
              return supabaseClient.from(SUPABASE_TABLES.deposits).delete().eq('id', dep.id).then(function (result) {
                if (result.error) throw result.error;
                return { deleted: true };
              });
            }
          },
          { id: 'no', label: 'Nie' }
        ]
      });
    }).then(function (res) {
      if (!res || !res.value) return;
      loadData();
    });
  }

  /* --- informacje --------------------------------------------------- */

  function showAbout() {
    var d = state.data || {};
    showDialog('O programie',
      '<p><b>BTC Portfolio Manager 95</b><br>Wersja 1.0 – portfel watch-only (BIP-84, zpub).</p>' +
      '<p>Dane aktualizowane codziennie przez GitHub Actions z mempool.space; kursy: CoinGecko, Kraken, Bitstamp, NBP.</p>' +
      '<p>Wygenerowano: ' + escapeHtml(dateTimeText(d.generated_at)) + '<br>Schemat danych: v' + escapeHtml(d.schema_version || '?') + '</p>' +
      '<p class="muted">Motyw na podstawie classic-stylesheets (MIT) © Niels Sonnich Poulsen.</p>', 'ico-coin');
  }

  function showPrivacy() {
    var base = '<p>Klucz <code>zpub</code>, adresy <code>bc1q…</code> ani identyfikatory transakcji <b>nie są zapisywane</b> w repozytorium ani w logach.</p>';
    showDialog('Prywatność danych', base +
      '<p>Dane portfela, wpłaty i historia są przechowywane w Supabase. Dostęp chronią konto Supabase i Row Level Security – tylko zalogowany właściciel widzi własne wiersze.</p>' +
      '<p>Klucz <code>anon/publishable</code> jest publiczny, ale nie zastępuje RLS ani uprawnień konta.</p>', 'ico-lock');
  }

  function showDepositsHelp() {
    showDialog('Jak dodać wpłatę',
      '<p>Zakładka <b>Rejestr wpłat</b> → <b>Dodaj wpłatę…</b>. Zaloguj się kontem Supabase używanym przez aplikację Inwestowanie, wpisz wpłatę i wybierz <b>Zapisz</b>.</p>' +
      '<p>Wpisz datę przelewu, kwotę w EUR i kwotę w PLN <b>faktycznie zapłaconą</b>. Dzienne odczyty i dopasowanie transakcji aktualizuje GitHub Actions w Supabase.</p>', 'ico-info');
  }

  function initDialog() {
    $('#dialog [data-close]').addEventListener('click', cancelDialog);
    function submitPrimary() {
      if (!dialog) return;
      var primary = dialog.buttons.filter(function (b) { return b.primary; })[0];
      if (primary) runDialogButton(primary);
    }
    $('#dialog-form').addEventListener('submit', function (e) { e.preventDefault(); submitPrimary(); });
    $('#dialog-form').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); submitPrimary(); }
    });
    $('#dialog').addEventListener('mousedown', function (e) { if (e.target.id === 'dialog') e.preventDefault(); });
  }

  /* ------------------------------------------------------------------ */

  function requestParentSso() {
    if (window.parent === window) return Promise.resolve(null);
    return new Promise(function (resolve) {
      var timer = setTimeout(function () { finish(null); }, 2000);
      function onMessage(event) {
        var trustedOrigin = event.origin === 'https://susiemay.github.io' || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(event.origin);
        if (event.source !== window.parent || !trustedOrigin || !event.data || event.data.type !== 'a-sso') return;
        finish(event.data);
      }
      function finish(value) {
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        resolve(value);
      }
      window.addEventListener('message', onMessage);
      window.parent.postMessage({ type: 'a-sso-request' }, '*');
    });
  }

  var lastParentActivity = 0;
  function reportParentActivity() {
    if (window.parent === window || Date.now() - lastParentActivity < 5000) return;
    lastParentActivity = Date.now();
    window.parent.postMessage({ type: 'a-activity' }, '*');
  }

  function initParentBridge() {
    if (window.parent === window) return;
    window.addEventListener('message', function (event) {
      var trustedOrigin = event.origin === 'https://susiemay.github.io' || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(event.origin);
      if (event.source !== window.parent || !trustedOrigin) return;
      if (event.data && event.data.type === 'a-refresh') loadData();
    });
    ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach(function (type) {
      window.addEventListener(type, reportParentActivity, { passive: true });
    });
  }

  function init() {
    try { LEGACY_KEYS.forEach(function (k) { localStorage.removeItem(k); }); } catch (e) { /* brak dostępu do storage */ }
    document.body.classList.toggle('lcd', state.lcd);
    initTabs();
    initMenus();
    initWindow();
    initDialog();
    initLogin();
    initParentBridge();
    requestParentSso().then(function (credentials) {
      if (!credentials || credentials.none) return loadData();
      return login(credentials.email, credentials.password, !!credentials.remember).catch(function (error) {
        console.warn('Nie udało się zalogować przez pulpit A:', error.message);
        return loadData();
      });
    }).catch(loadData);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
