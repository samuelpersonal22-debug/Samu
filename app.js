(function () {
  'use strict';

  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };
  var body = document.body;

  /* ================== Configuración (localStorage, solo datos pequeños) ================== */
  var CFG_KEY = 'bloqueo.cfg.v1';
  var DEFAULTS = { pin: '1948', mode: 'mic', thr: 0.12, ratio: 6, cool: 450, delay: 3.5, interval: 1.2, homebar: true };
  var cfg = (function () {
    try { return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(CFG_KEY) || '{}')); }
    catch (e) { return Object.assign({}, DEFAULTS); }
  })();
  if (!/^(\d{4}|\d{6})$/.test(cfg.pin)) cfg.pin = DEFAULTS.pin;
  function saveCfg() { try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) { } }

  var GRACE_MS = 600;   // margen tras pulsar «Emergencia»
  var LONG_MS = 2000;   // pulsaciones largas secretas
  var FLASH_MS = 180;   // iluminación de tecla

  /* ================== IndexedDB para las imágenes ================== */
  var idb = {
    _db: null,
    open: function () {
      var self = this;
      if (self._db) return Promise.resolve(self._db);
      return new Promise(function (res, rej) {
        var r = indexedDB.open('bloqueo-imagenes', 1);
        r.onupgradeneeded = function () { r.result.createObjectStore('img'); };
        r.onsuccess = function () { self._db = r.result; res(self._db); };
        r.onerror = function () { rej(r.error); };
      });
    },
    tx: function (mode, fn) {
      return this.open().then(function (db) {
        return new Promise(function (res, rej) {
          var t = db.transaction('img', mode), st = t.objectStore('img'), out = fn(st);
          t.oncomplete = function () { res(out && 'result' in out ? out.result : undefined); };
          t.onerror = function () { rej(t.error); };
        });
      });
    },
    get: function (k) { return this.tx('readonly', function (s) { return s.get(k); }); },
    set: function (k, v) { return this.tx('readwrite', function (s) { s.put(v, k); }); },
    del: function (k) { return this.tx('readwrite', function (s) { s.delete(k); }); }
  };
  var urls = { wall: null, home: null };

  function recFromFile(file) {
    // Reescala fotos enormes (≤ 1600 px de ancho) para no saturar la memoria de Safari
    return new Promise(function (res, rej) {
      var u = URL.createObjectURL(file), im = new Image();
      im.onload = function () {
        var maxW = 1600;
        if (im.naturalWidth <= maxW) {
          URL.revokeObjectURL(u);
          file.arrayBuffer().then(function (buf) { res({ type: file.type || 'image/jpeg', buf: buf }); }, rej);
          return;
        }
        var s = maxW / im.naturalWidth, c = document.createElement('canvas');
        c.width = maxW; c.height = Math.round(im.naturalHeight * s);
        c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
        URL.revokeObjectURL(u);
        c.toBlob(function (b) {
          if (!b) { rej(new Error('No se pudo procesar')); return; }
          b.arrayBuffer().then(function (buf) { res({ type: 'image/jpeg', buf: buf }); }, rej);
        }, 'image/jpeg', 0.92);
      };
      im.onerror = function () { URL.revokeObjectURL(u); rej(new Error('Imagen no válida')); };
      im.src = u;
    });
  }
  function applyImage(key, rec) {
    if (urls[key]) { URL.revokeObjectURL(urls[key]); urls[key] = null; }
    if (rec && rec.buf) urls[key] = URL.createObjectURL(new Blob([rec.buf], { type: rec.type }));
    if (key === 'wall') {
      $('#wallpaper-layer').style.backgroundImage = urls.wall ? 'url("' + urls.wall + '")' : '';
      $('#th-wall').style.backgroundImage = urls.wall ? 'url("' + urls.wall + '")' : '';
    } else {
      var img = $('#home-img');
      if (urls.home) { img.src = urls.home; img.hidden = false; $('#home').classList.remove('fallback'); }
      else { img.removeAttribute('src'); img.hidden = true; $('#home').classList.add('fallback'); }
      $('#th-home').style.backgroundImage = urls.home ? 'url("' + urls.home + '")' : '';
    }
  }
  function loadImages() {
    ['wall', 'home'].forEach(function (k) {
      idb.get(k).then(function (rec) { applyImage(k, rec); }, function () { applyImage(k, null); });
    });
  }

  /* ================== Reloj en directo ================== */
  var fmtDate = new Intl.DateTimeFormat('es-ES', { weekday: 'long', day: 'numeric', month: 'long' });
  function tick() {
    var d = new Date();
    $('#lk-date').textContent = fmtDate.format(d);
    $('#lk-time').textContent = d.getHours() + ':' + (d.getMinutes() < 10 ? '0' : '') + d.getMinutes();
  }
  tick();
  setInterval(tick, 1000);

  /* ================== Estados de pantalla ================== */
  var state = 'lock';
  function setState(s) {
    state = s;
    body.classList.remove('s-lock', 's-pass', 's-home');
    body.classList.add('s-' + s);
  }

  /* ================== Bloqueo: deslizar / tocar / pulsación larga en la hora ================== */
  (function () {
    var lock = $('#lock'), blur = $('#blur'), time = $('#lk-time');
    var g = null, lpTimer = null, lpFired = false;
    function begin(x, y, target) {
      if (state !== 'lock' || !$('#panel').hidden) return false;
      if (target.closest('.qbtn')) return false;
      g = { x0: x, y0: y, dy: 0, moved: false, t0: Date.now() };
      lpFired = false;
      if (target.closest('#lk-time')) {
        lpTimer = setTimeout(function () { lpTimer = null; lpFired = true; g = null; openPanel(); }, LONG_MS);
      }
      return true;
    }
    function moveTo(x, y) {
      if (!g) return;
      var dx = x - g.x0, dy = y - g.y0;
      if (Math.abs(dx) > 10 || Math.abs(dy) > 10) { g.moved = true; cancelLP(); }
      if (g.moved) {
        g.dy = Math.min(0, dy);
        lock.style.transition = 'none'; blur.style.transition = 'none';
        lock.style.transform = 'translateY(' + (g.dy * 0.6) + 'px)';
        lock.style.opacity = String(1 + g.dy / 400);
        blur.style.opacity = String(Math.min(1, -g.dy / 220));
      }
    }
    function end() {
      cancelLP();
      if (!g) return;
      var gg = g; g = null;
      lock.style.transition = ''; blur.style.transition = '';
      lock.style.transform = ''; lock.style.opacity = ''; blur.style.opacity = '';
      if (lpFired) return;
      var fast = gg.dy < -30 && (Date.now() - gg.t0) < 250;
      if (!gg.moved || gg.dy < -70 || fast) goPass();
    }
    function cancelLP() { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } }

    lock.addEventListener('touchstart', function (e) {
      var t = e.touches[0];
      if (begin(t.clientX, t.clientY, e.target) && e.target.closest('#lk-time')) e.preventDefault(); // sin lupa ni menú
    }, { passive: false });
    lock.addEventListener('touchmove', function (e) { if (g) { e.preventDefault(); var t = e.touches[0]; moveTo(t.clientX, t.clientY); } }, { passive: false });
    lock.addEventListener('touchend', function (e) { if (g || lpFired) e.preventDefault(); end(); }, { passive: false });
    lock.addEventListener('touchcancel', end);
    // Ratón (ensayos en ordenador)
    var lastTouch = 0;
    lock.addEventListener('touchstart', function () { lastTouch = Date.now(); }, { passive: true });
    lock.addEventListener('mousedown', function (e) { if (Date.now() - lastTouch < 800) return; begin(e.clientX, e.clientY, e.target); });
    window.addEventListener('mousemove', function (e) { if (Date.now() - lastTouch < 800) return; moveTo(e.clientX, e.clientY); });
    window.addEventListener('mouseup', function () { if (Date.now() - lastTouch < 800) return; end(); });
    time.addEventListener('contextmenu', function (e) { e.preventDefault(); });

    $('#btn-torch').addEventListener('click', function () { this.classList.toggle('on'); });
  })();

  /* ================== Pantalla de código ================== */
  var entered = '';
  var dotsEl = $('#dots'), cancelBtn = $('#btn-cancel');

  function renderDots() {
    var n = cfg.pin.length, h = '';
    for (var i = 0; i < n; i++) h += '<span class="dot' + (i < entered.length ? ' on' : '') + '"></span>';
    dotsEl.innerHTML = h;
    dotsEl.classList.toggle('six', n === 6);
    cancelBtn.textContent = entered.length ? 'Eliminar' : 'Cancelar';
  }
  function goPass() {
    entered = ''; renderDots();
    $('#btn-torch').classList.remove('on');
    setState('pass');
  }
  function goLock() {
    stopTrick();
    entered = ''; renderDots();
    setState('lock');
  }
  function flashKey(d) {
    var k = document.querySelector('.key[data-d="' + d + '"]'); if (!k) return;
    k.classList.add('down');
    setTimeout(function () { k.classList.remove('down'); }, FLASH_MS);
  }
  function addDigit(d) {
    if (state !== 'pass' || entered.length >= cfg.pin.length) return;
    entered += d; renderDots();
    if (entered.length === cfg.pin.length) {
      if (entered === cfg.pin) { stopTrick(); setTimeout(unlock, 200); }
      else { wrongCode(); }
    }
  }
  function wrongCode() {
    stopTrick();
    setTimeout(function () {
      dotsEl.classList.remove('shake'); void dotsEl.offsetWidth; dotsEl.classList.add('shake');
      setTimeout(function () { entered = ''; renderDots(); dotsEl.classList.remove('shake'); }, 500);
    }, 120);
  }
  function unlock() {
    setState('home');
  }

  // Pulsación manual de teclas (con iluminación igual que el disparo automático)
  (function () {
    var lastTouch = 0;
    $('#pad').addEventListener('touchstart', function (e) {
      var k = e.target.closest('.key'); if (!k) return;
      e.preventDefault(); lastTouch = Date.now();
      k.classList.add('down');
      addDigit(k.dataset.d);
    }, { passive: false });
    $('#pad').addEventListener('touchend', function () {
      setTimeout(function () { $$('.key.down').forEach(function (k) { k.classList.remove('down'); }); }, 90);
    });
    $('#pad').addEventListener('mousedown', function (e) {
      if (Date.now() - lastTouch < 800) return;
      var k = e.target.closest('.key'); if (!k) return;
      flashKey(k.dataset.d); addDigit(k.dataset.d);
    });
  })();

  // Cancelar / Eliminar + triple toque secreto
  (function () {
    var taps = [], pending = null;
    cancelBtn.addEventListener('click', function () {
      var now = Date.now();
      taps = taps.filter(function (t) { return now - t < 700; });
      taps.push(now);
      if (taps.length >= 3) {
        taps = []; if (pending) { clearTimeout(pending); pending = null; }
        stopTrick(); openPanel(); return;
      }
      if (entered.length) { entered = entered.slice(0, -1); renderDots(); return; }
      if (pending) clearTimeout(pending);
      pending = setTimeout(function () { pending = null; taps = []; goLock(); }, 330);
    });
  })();

  /* ================== Disparo de dígitos del truco ================== */
  var trick = { running: false, timers: [] };
  var mdot = $('#mdot');
  function setDot(m) { mdot.className = m || ''; }

  function fireDigit() {
    if (state !== 'pass' || entered.length >= cfg.pin.length) return;
    var d = cfg.pin.charAt(entered.length);
    flashKey(d);
    addDigit(d);
  }

  $('#btn-emerg').addEventListener('click', function () {
    if (state !== 'pass') return;
    if (trick.running) { stopTrick(); return; } // segundo toque = abortar
    trick.running = true;
    if (cfg.mode === 'mic') startMicTrick(); else startRhythm();
  });

  function startRhythm() {
    setDot('grace');
    trick.timers.push(setTimeout(function () {
      if (!trick.running) return;
      setDot('live');
      fireDigit();
      var iv = setInterval(function () {
        if (!trick.running || entered.length >= cfg.pin.length) { clearInterval(iv); return; }
        fireDigit();
      }, cfg.interval * 1000);
      trick.timers.push(iv);
    }, cfg.delay * 1000));
  }

  function startMicTrick() {
    setDot('grace');
    Mic.start({
      grace: GRACE_MS,
      onReady: function () { if (trick.running) setDot('live'); },
      onHit: function () { if (trick.running) fireDigit(); },
      onError: function () { if (trick.running) startRhythm(); } // si el micro falla, Plan B automático
    });
  }

  function stopTrick() {
    trick.running = false;
    trick.timers.forEach(function (t) { clearTimeout(t); clearInterval(t); });
    trick.timers = [];
    if (!testing) Mic.stop();
    setDot('');
  }

  /* ================== Motor de micrófono (Web Audio) ================== */
  var Mic = {
    ctx: null, stream: null, an: null, buf: null, raf: 0, floor: 0.004, last: 0, graceEnd: 0, opts: null, alive: false,
    start: function (opts) {
      var self = this;
      self.stop();
      self.opts = opts; self.alive = true;
      // El AudioContext se crea dentro del gesto del usuario (requisito de iOS)
      var AC = window.AudioContext || window.webkitAudioContext;
      try { self.ctx = new AC(); if (self.ctx.resume) self.ctx.resume(); }
      catch (e) { self.fail(e); return; }
      self.graceEnd = performance.now() + (opts.grace || 0);
      self.floor = 0.004; self.last = 0;
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { self.fail(new Error('Sin micrófono')); return; }
      navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
        video: false
      }).then(function (stream) {
        if (!self.alive) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
        self.stream = stream;
        var src = self.ctx.createMediaStreamSource(stream);
        var hp = self.ctx.createBiquadFilter();
        hp.type = 'highpass'; hp.frequency.value = 1250; hp.Q.value = 0.707;
        var hp2 = self.ctx.createBiquadFilter(); // segunda etapa: corte más limpio de voces
        hp2.type = 'highpass'; hp2.frequency.value = 1250; hp2.Q.value = 0.707;
        self.an = self.ctx.createAnalyser();
        self.an.fftSize = 2048; // ~43 ms por lectura: cubre el hueco entre fotogramas
        src.connect(hp); hp.connect(hp2); hp2.connect(self.an);
        self.buf = new Float32Array(self.an.fftSize);
        if (self.ctx.state === 'suspended' && self.ctx.resume) self.ctx.resume();
        if (opts.onReady) {
          var wait = Math.max(0, self.graceEnd - performance.now());
          setTimeout(function () { if (self.alive) opts.onReady(); }, wait);
        }
        self.loop();
      }).catch(function (e) { self.fail(e); });
    },
    loop: function () {
      var self = this;
      if (!self.alive || !self.an) return;
      self.an.getFloatTimeDomainData(self.buf);
      var peak = 0, b = self.buf;
      for (var i = 0; i < b.length; i++) { var v = b[i] < 0 ? -b[i] : b[i]; if (v > peak) peak = v; }
      var now = performance.now();
      var dyn = self.floor * cfg.ratio;
      var gate = Math.max(cfg.thr, dyn);
      var hit = false;
      if (peak > gate && now >= self.graceEnd && (now - self.last) >= cfg.cool) {
        self.last = now; hit = true;
      }
      // Ruido ambiente adaptativo: solo aprende cuando no hay golpe ni cola de golpe
      if (!hit && (now - self.last) > 250) {
        var k = peak > self.floor ? 0.02 : 0.08;
        self.floor += (peak - self.floor) * k;
        if (self.floor < 0.002) self.floor = 0.002;
      }
      if (self.opts.onLevel) self.opts.onLevel(peak, cfg.thr, dyn);
      if (hit && self.opts.onHit) self.opts.onHit();
      self.raf = requestAnimationFrame(function () { self.loop(); });
    },
    fail: function (e) {
      var cb = this.opts && this.opts.onError;
      this.stop();
      if (cb) cb(e);
    },
    stop: function () {
      this.alive = false;
      if (this.raf) cancelAnimationFrame(this.raf); this.raf = 0;
      if (this.stream) { this.stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { } }); this.stream = null; }
      if (this.ctx) { try { this.ctx.close(); } catch (e) { } this.ctx = null; }
      this.an = null; this.buf = null;
    }
  };

  /* ================== Pantalla desbloqueada: esquina secreta ================== */
  (function () {
    var corner = $('#home-corner'), t = null;
    function start(e) { e.preventDefault(); if (t) clearTimeout(t); t = setTimeout(function () { t = null; goLock(); openPanel(); }, LONG_MS); }
    function cancel() { if (t) { clearTimeout(t); t = null; } }
    corner.addEventListener('touchstart', start, { passive: false });
    corner.addEventListener('touchend', cancel); corner.addEventListener('touchcancel', cancel);
    corner.addEventListener('touchmove', function (e) { e.preventDefault(); }, { passive: false });
    corner.addEventListener('mousedown', start);
    corner.addEventListener('mouseup', cancel); corner.addEventListener('mouseleave', cancel);
    // Resto de la captura: inerte
    $('#home').addEventListener('touchmove', function (e) { e.preventDefault(); }, { passive: false });
  })();

  /* ================== Panel secreto ================== */
  var panel = $('#panel'), testing = false;
  var CHIPS = ['1948', '3729', '1739', '7391', '2580', '193748', '371937'];

  function openPanel() {
    stopTrick();
    syncPanel();
    panel.hidden = false; panel.scrollTop = 0;
  }
  function syncPanel() {
    $('#pin').value = cfg.pin;
    $('#chips').innerHTML = CHIPS.map(function (c) { return '<button type="button" data-pin="' + c + '"' + (c === cfg.pin ? ' class="sel"' : '') + '>' + c + '</button>'; }).join('');
    $('#pin-note').className = 'p-note';
    $('#pin-note').textContent = 'Códigos con dígitos en esquinas opuestas del teclado: se ven bien de lejos y en los golpes.';
    $$('#mode button').forEach(function (b) { b.classList.toggle('sel', b.dataset.m === cfg.mode); });
    ['thr', 'ratio', 'cool', 'delay', 'interval'].forEach(function (k) { $('#' + k).value = cfg[k]; });
    $('#homebar-on').checked = !!cfg.homebar;
    showVals();
    drawMeterMarks(cfg.thr, 0);
  }
  function showVals() {
    $('#v-thr').textContent = Number(cfg.thr).toFixed(2);
    $('#v-ratio').textContent = '×' + Number(cfg.ratio).toFixed(1);
    $('#v-cool').textContent = Math.round(cfg.cool) + ' ms';
    $('#v-delay').textContent = Number(cfg.delay).toFixed(1).replace('.', ',') + ' s';
    $('#v-interval').textContent = Number(cfg.interval).toFixed(1).replace('.', ',') + ' s';
  }
  function pct(v) { return Math.min(100, Math.sqrt(Math.max(0, v)) * 100); } // escala raíz: más resolución abajo
  function drawMeterMarks(thr, dyn) {
    $('#m-thr').style.left = 'calc(' + pct(thr) + '% - 1px)';
    $('#m-dyn').style.left = 'calc(' + pct(dyn) + '% - 1px)';
  }

  $('#pin').addEventListener('input', function () {
    var v = this.value.replace(/\D/g, '').slice(0, 6);
    this.value = v;
    if (/^(\d{4}|\d{6})$/.test(v)) {
      cfg.pin = v; saveCfg();
      $('#pin-note').className = 'p-note'; $('#pin-note').textContent = 'Código de ' + v.length + ' dígitos guardado.';
      $$('#chips button').forEach(function (b) { b.classList.toggle('sel', b.dataset.pin === v); });
    } else {
      $('#pin-note').className = 'p-note err'; $('#pin-note').textContent = 'El código debe tener 4 o 6 dígitos.';
    }
  });
  $('#chips').addEventListener('click', function (e) {
    var b = e.target.closest('[data-pin]'); if (!b) return;
    cfg.pin = b.dataset.pin; saveCfg(); syncPanel();
  });
  $('#mode').addEventListener('click', function (e) {
    var b = e.target.closest('[data-m]'); if (!b) return;
    cfg.mode = b.dataset.m; saveCfg();
    $$('#mode button').forEach(function (x) { x.classList.toggle('sel', x === b); });
  });
  ['thr', 'ratio', 'cool', 'delay', 'interval'].forEach(function (k) {
    $('#' + k).addEventListener('input', function () {
      cfg[k] = parseFloat(this.value); saveCfg(); showVals();
      if (k === 'thr') drawMeterMarks(cfg.thr, Mic.floor * cfg.ratio);
    });
  });
  $('#homebar-on').addEventListener('change', function () { cfg.homebar = this.checked; saveCfg(); applyHomebar(); });
  function applyHomebar() { body.classList.toggle('no-homebar', !cfg.homebar); }

  // Calibrador en tiempo real
  var hitCount = 0, hitT = null;
  $('#btn-test').addEventListener('click', function () {
    if (testing) { stopTest(); return; }
    testing = true; hitCount = 0; $('#hit-count').textContent = '0';
    this.textContent = 'Detener prueba'; this.classList.add('active');
    Mic.start({
      grace: 300,
      onLevel: function (peak, thr, dyn) {
        $('#m-fill').style.width = pct(peak) + '%';
        drawMeterMarks(thr, dyn);
      },
      onHit: function () {
        hitCount++; $('#hit-count').textContent = String(hitCount);
        var d = $('#hit-dot'); d.classList.add('flash');
        clearTimeout(hitT); hitT = setTimeout(function () { d.classList.remove('flash'); }, 160);
      },
      onError: function () {
        stopTest();
        $('#hit-count').textContent = 'sin acceso al micrófono';
      }
    });
  });
  function stopTest() {
    testing = false; Mic.stop();
    var b = $('#btn-test'); b.textContent = 'Probar micrófono'; b.classList.remove('active');
    $('#m-fill').style.width = '0';
  }

  // Imágenes
  function bindFile(key) {
    $('#f-' + key).addEventListener('change', function () {
      var f = this.files && this.files[0]; this.value = '';
      if (!f) return;
      recFromFile(f).then(function (rec) {
        return idb.set(key, rec).then(function () { applyImage(key, rec); });
      }).catch(function () { alertNote('No se pudo guardar la imagen'); });
    });
  }
  bindFile('wall'); bindFile('home');
  panel.addEventListener('click', function (e) {
    var b = e.target.closest('[data-del]'); if (!b) return;
    var k = b.dataset.del;
    idb.del(k).then(function () { applyImage(k, null); }, function () { applyImage(k, null); });
  });
  function alertNote(msg) { var n = $('#pin-note'); n.className = 'p-note err'; n.textContent = msg; }

  $('#btn-save').addEventListener('click', function () {
    if (!/^(\d{4}|\d{6})$/.test(cfg.pin)) { panel.scrollTop = 0; return; }
    if (testing) stopTest();
    saveCfg();
    panel.hidden = true;
    goLock();
  });

  /* ================== Endurecimiento iOS ================== */
  document.addEventListener('gesturestart', function (e) { e.preventDefault(); });
  document.addEventListener('dblclick', function (e) { e.preventDefault(); }, { passive: false });
  document.addEventListener('contextmenu', function (e) { if (!e.target.closest('input')) e.preventDefault(); });
  document.addEventListener('selectstart', function (e) { if (!e.target.closest || !e.target.closest('input')) e.preventDefault(); });
  document.addEventListener('touchmove', function (e) { if (panel.hidden) e.preventDefault(); }, { passive: false });
  // Al salir de la app: cortar micro siempre (el punto naranja desaparece)
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { stopTrick(); if (testing) stopTest(); }
  });
  window.addEventListener('pagehide', function () { Mic.stop(); });

  /* ================== Arranque ================== */
  applyHomebar();
  renderDots();
  setState('lock');
  loadImages();

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    window.addEventListener('load', function () { navigator.serviceWorker.register('sw.js').catch(function () { }); });
  }
})();
