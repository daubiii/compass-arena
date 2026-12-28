/* Логотип из точек на первом экране: золотой меч со звездой и синие пятна вокруг,
   которые медленно перетекают. Контур берётся из img/mark.webp и рисуется на canvas.
   При включённом «уменьшении движения» остаётся один неподвижный кадр. */
(function () {
  'use strict';
  var cv = document.getElementById('emblem');
  if (!cv || !cv.getContext) return;

  var ctx = cv.getContext('2d');
  var still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var BLUE = ['#1d4470', '#2c66ad', '#3f86de'];
  var GOLD = ['#c99c39', '#dcae45', '#ebc66d', '#f7de9c', '#fff3d2'];
  /* упорядоченный растр 4×4: чем ярче место, тем больше в нём точек */
  var BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
  var STEP = 18;                       // шаг решётки, на которой считаются пятна

  var logo = new Image();
  var W = 0, H = 0, grid = null, field = null, fw = 0, pointer = null;
  var visible = true, last = 0, running = false;

  /* ---------- шум: мягкие пятна, меняющие форму во времени ---------- */
  function hash(x, y, z) {
    var h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1440662683);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  }
  function ease(t) { return t * t * (3 - 2 * t); }
  function mix(a, b, t) { return a + (b - a) * t; }
  function smooth(a, b, x) { return ease(Math.max(0, Math.min(1, (x - a) / (b - a)))); }
  function noise(x, y, z) {
    var xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
    var u = ease(x - xi), v = ease(y - yi), w = ease(z - zi);
    function at(dz) {
      return mix(mix(hash(xi, yi, zi + dz), hash(xi + 1, yi, zi + dz), u),
                 mix(hash(xi, yi + 1, zi + dz), hash(xi + 1, yi + 1, zi + dz), u), v);
    }
    return mix(at(0), at(1), w);
  }

  function buildField(t) {
    fw = Math.ceil(W / STEP) + 2;
    var fh = Math.ceil(H / STEP) + 2;
    if (!field || field.length !== fw * fh) field = new Float32Array(fw * fh);
    for (var j = 0; j < fh; j++) for (var i = 0; i < fw; i++) {
      var x = i * STEP, y = j * STEP;
      var n = noise(x / 130 + t * .12, y / 130 - t * .06, t * .17) * .72 +
              noise(x / 55 - t * .14, y / 55, t * .24) * .28;
      var s = smooth(.33, .63, n);
      if (pointer) {
        var dx = x - pointer.x, dy = y - pointer.y;
        s = Math.min(1, s + Math.exp(-(dx * dx + dy * dy) / 5000));
      }
      field[j * fw + i] = s;
    }
  }
  function spot(x, y) {
    var gx = x / STEP, gy = y / STEP, i = gx | 0, j = gy | 0, u = gx - i, v = gy - j, k = j * fw + i;
    return mix(mix(field[k], field[k + 1], u), mix(field[k + fw], field[k + fw + 1], u), v);
  }

  /* ---------- контур логотипа на сетке точек ---------- */
  function layout() {
    var w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h || !logo.naturalWidth) return false;
    W = w; H = h;
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = W * dpr; cv.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    var cell = H < 320 ? 3 : 4;
    var cols = Math.ceil(W / cell), rows = Math.ceil(H / cell);
    var lh = H - 8, lw = lh * 154 / 213;   // 154×213 — сам знак внутри квадрата 256×256
    var off = document.createElement('canvas');
    off.width = cols; off.height = rows;
    var o = off.getContext('2d', { willReadFrequently: true });
    o.imageSmoothingQuality = 'high';
    o.fillStyle = '#000'; o.fillRect(0, 0, cols, rows);
    o.drawImage(logo, 51, 21, 154, 213, (W - lw) / 2 / cell, 4 / cell, lw / cell, lh / cell);
    var d = o.getImageData(0, 0, cols, rows).data;

    var mask = new Float32Array(cols * rows), near = new Uint8Array(cols * rows);
    var x, y, dx, dy;
    for (var i = 0; i < mask.length; i++) {
      var cov = Math.min(1, (d[i * 4] + d[i * 4 + 1]) / 380);
      mask[i] = cov > .2 ? Math.pow(cov, .65) : 0;
    }
    /* пустая кайма вокруг знака, чтобы пятна не сливались с контуром */
    for (y = 0; y < rows; y++) for (x = 0; x < cols; x++) {
      if (!mask[y * cols + x]) continue;
      for (dy = -3; dy <= 3; dy++) for (dx = -3; dx <= 3; dx++) {
        if (x + dx >= 0 && y + dy >= 0 && x + dx < cols && y + dy < rows) near[(y + dy) * cols + x + dx] = 1;
      }
    }
    /* к краям блока точки редеют, поэтому у него нет видимой рамки */
    var edge = new Float32Array(cols * rows);
    for (y = 0; y < rows; y++) for (x = 0; x < cols; x++) {
      var ex = (x * cell - W / 2) / (W / 2), ey = (y * cell - H / 2) / (H / 2);
      edge[y * cols + x] = 1 - smooth(.66, 1.14, Math.sqrt(ex * ex + ey * ey));
    }
    grid = { cell: cell, cols: cols, rows: rows, mask: mask, near: near, edge: edge };
    return true;
  }

  function draw(t) {
    if (!grid) return;
    buildField(t);
    ctx.clearRect(0, 0, W, H);
    var g = grid, c = g.cell, lists = [[], [], [], [], [], [], [], []];
    for (var r = 0; r < g.rows; r++) {
      for (var q = 0; q < g.cols; q++) {
        var id = r * g.cols + q, cov = g.mask[id];
        if (!cov && (g.near[id] || !g.edge[id])) continue;
        var s = spot(q * c + c / 2, r * c + c / 2);
        var th = (BAYER[(r & 3) * 4 + (q & 3)] + .5) / 16;
        if (cov) {
          if (cov * (.72 + .28 * s) > th * .62) lists[3 + Math.min(4, (s * 5) | 0)].push(q * c, r * c);
        } else {
          var v = s * g.edge[id] * .92;
          if (v > th) lists[v < .2 ? 0 : v < .6 ? 1 : 2].push(q * c, r * c);
        }
      }
    }
    for (var k = 0; k < 8; k++) {
      var p = lists[k];
      if (!p.length) continue;
      var size = k < 3 ? c * .5 : c * .75;
      ctx.fillStyle = k < 3 ? BLUE[k] : GOLD[k - 3];
      ctx.beginPath();
      for (var z = 0; z < p.length; z += 2) ctx.rect(p[z], p[z + 1], size, size);
      ctx.fill();
    }
  }

  function frame(now) {
    if (!visible || document.hidden) { running = false; return; }
    requestAnimationFrame(frame);
    if (now - last < 40) return;          // 25 кадров в секунду достаточно
    last = now;
    draw(now / 1000 + 6);
  }
  function play() {
    if (still || running || !grid || !visible || document.hidden) return;
    running = true;
    requestAnimationFrame(frame);
  }
  function refresh() {
    if (!layout()) return;
    draw(still ? 6 : performance.now() / 1000 + 6);
    play();
  }

  if (window.ResizeObserver) new ResizeObserver(refresh).observe(cv);
  else window.addEventListener('resize', refresh);
  if (window.IntersectionObserver) {
    new IntersectionObserver(function (entries) {
      visible = entries[entries.length - 1].isIntersecting;
      play();
    }).observe(cv);
  }
  document.addEventListener('visibilitychange', play);
  cv.addEventListener('pointermove', function (e) {
    var r = cv.getBoundingClientRect();
    pointer = { x: e.clientX - r.left, y: e.clientY - r.top };
  });
  cv.addEventListener('pointerleave', function () { pointer = null; });

  logo.onload = refresh;
  logo.src = '/img/mark.webp';
})();
