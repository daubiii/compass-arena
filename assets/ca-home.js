/* ==========================================================
   Compass Arena — главная страница
   ----------------------------------------------------------
   Один контроллер на три состояния турнира:
     pre  — до старта: отсчёт, набор команд, формат
     live — эфир: следующий матч, плеер, live-акценты
     post — после финала: чемпион, итоги, архив, следующий сезон
   ========================================================== */
(function (global) {
  'use strict';

  var CA = global.CA = global.CA || {};
  var D = CA.data;
  var U = CA.ui;
  var V = CA.views;
  var ic = U.icon;
  var esc = D.esc;

  var TICK = null;
  var G = CA.games;
  var BOT_URL = 'https://t.me/CompassArenaReg_bot';
  /* Текущая дисциплина: из адреса (?game=…), иначе всегда Dota 2 */
  var GAME = G ? G.fromUrl() : 'dota2';
  /* Настройка «текущий турнир» из админки: если задана — сайт показывает только эту дисциплину */
  var SET = null;
  var LOCKED = false;
  function seasonText() { return SET && SET.configured && SET.season ? SET.season : ''; }
  /** «CS2 · Season 2» — в каком турнире находится зритель */
  function tournamentLabel() { return gm().name + (seasonText() ? ' · ' + seasonText() : ''); }
  function botButton(cls) {
    return '<a class="btn btn-primary ' + (cls || '') + '" href="' + BOT_URL + '" target="_blank" rel="noopener">' + ic('telegram') + 'Подать заявку в боте</a>';
  }
  /** Сведения о сетке строчками — пересчитываются при каждой отрисовке */
  function factList(d) {
    var f = D.bracketFacts(d);
    if (!f.teams) return [];
    var list = [f.teams + ' ' + unitPlural(f.teams) + ' в сетке', f.elimination];
    if (f.series) list.push('Серии ' + f.series);
    list.push('Сыграно ' + f.played + ' из ' + f.total);
    if (f.byes) list.push('Проходов без игры: ' + f.byes);
    return list;
  }
  /** «команда/команды/команд» или «игрок/игрока/игроков» (Clash Royale) */
  function unitPlural(n) {
    return gm().solo ? D.plural(n, 'игрок', 'игрока', 'игроков') : D.plural(n, 'команда', 'команды', 'команд');
  }

  function gm() { return G ? G.get(GAME) : { id: 'dota2', name: 'Dota 2', owner: 'Valve Corporation', teamSize: 5, matchFormat: 'Bo3', tagline: '' }; }

  /* ---------- Заголовок: в каком турнире зритель и что с ним сейчас ---------- */
  function chip(html, cls) { return '<span class="chip' + (cls ? ' ' + cls : '') + '">' + html + '</span>'; }

  function renderHero(d) {
    var kicker = document.getElementById('heroKicker');
    var title = document.getElementById('heroTitle');
    var lede = document.getElementById('heroLede');
    var cta = document.getElementById('heroCta');
    var f = D.bracketFacts(d);
    var bracketBtn = '<a class="btn btn-ghost btn-lg" href="#bracket">' + ic('bracket') + 'Турнирная сетка</a>';
    var chips = seasonText() ? chip(esc(seasonText())) : '';

    if (d.phase === 'post') {
      var champ = d.champion;
      kicker.innerHTML = chips + chip('Турнир по ' + esc(gm().name) + ' завершён');
      title.innerHTML = champ
        ? esc(champ.name) + ' <em>— чемпион</em>'
        : 'Турнир по ' + esc(gm().name);
      lede.textContent = 'Финал сыгран. Ниже итоги, сетка и все матчи.';
      cta.innerHTML =
        '<a class="btn btn-primary btn-lg" href="#bracket">' + ic('bracket') + 'Сетка и итоги</a>' +
        '<a class="btn btn-ghost btn-lg" href="#next-season">' + ic('flag') + 'Следующий сезон</a>';
    } else if (d.phase === 'live') {
      kicker.innerHTML = chips + chip('<span class="dot-live"></span>Идёт', 'chip-live');
      title.innerHTML = 'Турнир по ' + esc(gm().name);
      lede.textContent = (f.series ? 'Серии ' + f.series + '. ' : '') + 'Трансляция на Twitch, сетка обновляется после каждой серии.';
      cta.innerHTML =
        '<a class="btn btn-primary btn-lg" href="#stream">' + ic('live') + 'Смотреть эфир</a>' + bracketBtn;
    } else {
      kicker.innerHTML = chips + chip('До старта', 'chip-accent') +
        chip(d.startFromServer ? 'Старт ' + esc(D.whenDate(d.tournamentStart, { day: 'numeric', month: 'long' })) : 'Дата не объявлена');
      title.innerHTML = 'Турнир по ' + esc(gm().name);
      var count = d.realTeams.length;
      lede.textContent = f.teams
        ? 'В сетке ' + f.teams + ' ' + unitPlural(f.teams) + '. Матчи идут в эфире на Twitch.'
        : (count
          ? 'Участвуют ' + count + ' ' + unitPlural(count) + '. Сетка ещё не составлена.'
          : 'Участники ещё не объявлены. Заявки принимает бот в Telegram.');
      cta.innerHTML = botButton('btn-lg') + bracketBtn +
        (prizeVisible() ? '<a class="btn btn-ghost btn-lg" href="#prize">' + ic('trophy') + 'Призовой фонд</a>' : '<a class="btn btn-ghost btn-lg" href="#teams">' + ic('users') + 'Участники</a>');
    }
  }

  /* ---------- Статус под первым экраном ---------- */
  function renderHeroStatus(d) {
    var box = document.getElementById('heroStatus');
    if (!box) return;
    if (d.phase === 'post') {
      var grand = d.grandFinal;
      var sc = grand && grand.score1 != null ? grand.score1 + ':' + grand.score2 : '';
      box.innerHTML = '<div class="nm is-post">' +
        '<div class="nm-label">' + ic('trophy') + 'Турнир завершён</div>' +
        '<div class="nm-teams">Чемпион — <span class="win">' + esc(d.champion ? d.champion.name : '—') + '</span></div>' +
        '<div class="nm-meta">' + esc(D.stageLabel(grand)) +
          (d.runnerUp ? ' · финал против ' + esc(d.runnerUp.name) : '') +
          (grand && grand.scheduled ? ' · ' + esc(D.fmtDateTime(grand.scheduled)) : '') + '</div>' +
        (sc ? '<div class="nm-count"><b>' + esc(sc) + '</b><small>счёт финала</small></div>' : '') +
        '</div>';
      U.setProgress(1);
      return;
    }

    if (d.phase === 'live') {
      var m = d.nextMatch;
      var label = (m && m.state === 'live') ? '<span class="dot-live"></span>Идёт сейчас' : (ic('clock') + 'Следующий матч');
      var teams = m ? (esc(D.slotLabel(m, 1).text) + ' <span class="vs">против</span> ' + esc(D.slotLabel(m, 2).text)) : 'Расписание уточняется';
      var meta = m ? (esc(D.stageLabel(m)) + (m.scheduled ? ' · ' + esc(D.fmtDateTime(m.scheduled)) : '')) : '';
      box.innerHTML = '<div class="nm">' +
        '<div class="nm-label">' + label + '</div>' +
        '<div class="nm-teams">' + teams + '</div>' +
        '<div class="nm-meta">' + meta + '</div>' +
        '<div class="nm-count" id="nmCount"></div>' +
        '</div>';
      var played = d.stats.played, tot = d.stats.matchesTotal || 1;
      U.setProgress(played / tot);
      tickNextMatch();
      return;
    }

    /* pre: отсчёт до старта — только к дате, которую назначил организатор */
    U.setProgress(0);
    var passed = d.startFromServer && Date.now() >= d.tournamentStart;
    if (!d.startFromServer || passed) {
      box.innerHTML = '<div class="nm is-soon">' +
        '<div class="nm-label">' + ic('calendar') + 'Дата старта</div>' +
        '<div class="nm-teams">' + (passed ? esc(D.fmtDateTime(d.tournamentStart)) : 'Ещё не объявлена') + '</div>' +
        '<div class="nm-meta">' + (passed
          ? 'Матчи появятся здесь, как только организаторы заполнят сетку и расписание.'
          : 'Появится здесь и в Telegram-канале.') + '</div>' +
        '</div>';
      return;
    }
    box.innerHTML = '<div class="cd">' +
      '<div class="cd-inner">' +
        '<div class="cd-label">До старта<b id="cdDate">' + esc(D.fmtDateTime(d.tournamentStart)) + '</b></div>' +
        '<div class="cd-nums">' +
          '<div class="cd-num"><b id="cdDays">--</b><small>дней</small></div>' +
          '<div class="cd-num"><b id="cdHours">--</b><small>часов</small></div>' +
          '<div class="cd-num"><b id="cdMinutes">--</b><small>минут</small></div>' +
          '<div class="cd-num"><b id="cdSeconds">--</b><small>секунд</small></div>' +
        '</div>' +
        '<div class="cd-announce" id="cdAnnounce"></div>' +
        '<div class="cd-next">' + firstMatchLine(d) + '</div>' +
      '</div></div>';
    tickCountdown();
  }

  function firstMatchLine(d) {
    /* Первый матч называем, когда известны соперники или время */
    var m = d.matches.filter(function (x) { return !x.bye && !x.idle && (x.bothKnown || x.scheduled); })
      .sort(function (a, b) { return (a.scheduled || 9e15) - (b.scheduled || 9e15) || a.id - b.id; })[0];
    if (!m) return '';
    var a = D.slotLabel(m, 1).text, b = D.slotLabel(m, 2).text;
    return '<span class="k">Первый матч</span><b>' + esc(a) + '</b> против <b>' + esc(b) + '</b>' +
      (!m.scheduled ? '<span class="t">время уточняется</span>'
        : (m.scheduled === d.tournamentStart ? '' : '<span class="t">' + esc(D.fmtDateTime(m.scheduled)) + '</span>'));
  }

  function pad(n) { return String(n).padStart(2, '0'); }
  var startReloaded = false;

  function tickCountdown() {
    var d = D.get();
    var el = document.getElementById('cdDays');
    if (!el) return;
    var diff = d.tournamentStart - Date.now();
    if (diff <= 0) {
      el.textContent = '00';
      document.getElementById('cdHours').textContent = '00';
      document.getElementById('cdMinutes').textContent = '00';
      document.getElementById('cdSeconds').textContent = '00';
      if (d.startFromServer && !startReloaded) { startReloaded = true; D.load(); }
      return;
    }
    var days = Math.floor(diff / 86400000);
    var hours = Math.floor((diff % 86400000) / 3600000);
    var mins = Math.floor((diff % 3600000) / 60000);
    var secs = Math.floor((diff % 60000) / 1000);
    el.textContent = pad(days);
    document.getElementById('cdHours').textContent = pad(hours);
    document.getElementById('cdMinutes').textContent = pad(mins);
    document.getElementById('cdSeconds').textContent = pad(secs);

    var ann = document.getElementById('cdAnnounce');
    if (ann) {
      if (diff <= 12 * 3600000) { ann.textContent = 'Стартуем сегодня'; ann.classList.add('visible'); }
      else if (diff <= 24 * 3600000) { ann.textContent = 'Стартуем завтра'; ann.classList.add('visible'); }
      else ann.classList.remove('visible');
    }
  }

  function tickNextMatch() {
    var box = document.getElementById('nmCount');
    if (!box) return;
    var d = D.get();
    var m = d.nextMatch;
    if (!m) { box.innerHTML = ''; return; }
    if (m.state === 'live') {
      var has = m.score1 != null && m.score2 != null;
      box.innerHTML = '<b>' + (has ? esc(m.score1 + ':' + m.score2) : 'LIVE') + '</b><small>' + (has ? 'счёт в серии' : 'матч идёт') + '</small>';
      return;
    }
    if (!m.scheduled) { box.innerHTML = '<b>—</b><small>время уточняется</small>'; return; }
    var diff = m.scheduled - Date.now();
    if (diff <= 0) { box.innerHTML = '<b>Скоро</b><small>матч вот-вот начнётся</small>'; return; }
    var h = Math.floor(diff / 3600000), mn = Math.floor((diff % 3600000) / 60000), s = Math.floor((diff % 60000) / 1000);
    box.innerHTML = '<b>' + (h > 0 ? pad(h) + ':' : '') + pad(mn) + ':' + pad(s) + '</b><small>до начала</small>';
  }

  /* ---------- Трансляция ---------- */
  function renderStream(d) {
    var section = document.getElementById('streamSection');
    var waiting = document.getElementById('streamWaiting');
    var live = document.getElementById('streamLive');
    if (!section) return;

    if (d.phase === 'pre') {
      section.hidden = false;
      if (waiting) waiting.hidden = false;
      if (live) live.hidden = true;
      updateStreamMini();
      return;
    }

    section.hidden = false;
    if (waiting) waiting.hidden = true;
    if (live) live.hidden = false;

    var bar = document.getElementById('streamBar');
    var barText = document.getElementById('streamBarText');
    var poster = document.getElementById('streamPoster');
    var title = document.getElementById('streamPosterTitle');
    var text = document.getElementById('streamPosterText');
    var play = document.getElementById('streamPlay');
    var next = document.getElementById('streamNext');

    if (d.phase === 'post') {
      if (bar) bar.classList.add('off');
      if (barText) barText.textContent = 'Турнир завершён';
      if (title) title.textContent = 'Эфир завершён';
      if (text) text.textContent = 'Все матчи сыграны. Записи трансляций и хроника турнира — в архиве.';
      if (play) {
        play.href = 'https://www.twitch.tv/compassarena/videos';
        play.removeAttribute('data-play-stream');
        play.innerHTML = '<span class="ring">' + ic('play') + '</span><span><b>Записи на Twitch</b><small>полный архив трансляций</small></span>';
      }
      if (next) next.innerHTML = '<a class="text-link" href="/history.html">' + ic('trophy') + ' Хроника турнира</a>';
      return;
    }

    /* live */
    var m = d.videoMatch || d.nextMatch;
    if (bar) bar.classList.toggle('off', !m || m.state !== 'live');
    if (barText) barText.textContent = (m && m.state === 'live') ? 'Прямой эфир' : 'Эфир появится к матчу';
    if (title) title.textContent = (m && m.state === 'live') ? 'Матч идёт — включайтесь' : 'Эфир сейчас не идёт';
    if (text) {
      if (m && m.state === 'live') {
        text.textContent = D.slotLabel(m, 1).text + ' против ' + D.slotLabel(m, 2).text + ' — ' + D.stageLabel(m) + '.';
      } else if (m && m.scheduled) {
        text.textContent = 'Следующий матч — ' + D.fmtDateTime(m.scheduled) + '. Плеер включится здесь, как только начнётся эфир.';
      } else {
        text.textContent = 'Трансляция появится здесь, как только стартует следующий матч.';
      }
    }
    if (play) {
      play.href = 'https://www.twitch.tv/compassarena';
      play.innerHTML = '<span class="ring">' + ic('play') + '</span><span><b>' +
        (m && m.state === 'live' ? 'Смотреть на Twitch' : 'Открыть канал') + '</b><small>compassarena</small></span>';
      play.setAttribute('data-play-stream', '');
    }
    if (next) {
      /* Пока идёт эфир, «следом» — матч после него, а не он сам */
      var after = m && m.state === 'live' ? D.matchAfter(d, m) : d.nextMatch;
      next.innerHTML = after
        ? 'Следом: <b>' + esc(D.slotLabel(after, 1).text) + '</b> против <b>' + esc(D.slotLabel(after, 2).text) + '</b>' +
          (after.scheduled ? ' · ' + esc(D.fmtDateTime(after.scheduled)) : '')
        : '';
    }
  }

  function fmtDur(ms) {
    var t = Math.max(0, Math.floor(ms / 1000));
    var days = Math.floor(t / 86400);
    var h = Math.floor((t % 86400) / 3600);
    var m = Math.floor((t % 3600) / 60);
    var s = t % 60;
    if (days > 0) return days + ' ' + D.plural(days, 'день', 'дня', 'дней') + ' ' + pad(h) + ':' + pad(m) + ':' + pad(s);
    return pad(h) + ':' + pad(m) + ':' + pad(s);
  }

  function updateStreamMini() {
    var mini = document.getElementById('streamMiniTimer');
    if (!mini) return;
    var d = D.get();
    if (!d.startFromServer) { mini.textContent = 'Дата эфира не объявлена'; return; }
    var diff = d.tournamentStart - Date.now();
    mini.innerHTML = diff > 0 ? 'До эфира — <b>' + fmtDur(diff) + '</b>' : 'Эфир — к началу матча';
  }

  /* Ленивая загрузка плеера Twitch: только по желанию зрителя */
  function initStreamPlayer() {
    var frame = document.getElementById('streamFrame');
    var poster = document.getElementById('streamPoster');
    if (!frame) return;

    function mount() {
      if (frame.querySelector('iframe')) return;
      var iframe = document.createElement('iframe');
      iframe.src = 'https://player.twitch.tv/?channel=compassarena&parent=' + location.hostname + '&autoplay=true&muted=true';
      iframe.allowFullscreen = true;
      iframe.setAttribute('allow', 'autoplay; fullscreen; encrypted-media; picture-in-picture');
      iframe.setAttribute('title', 'Прямая трансляция Compass Arena');
      iframe.loading = 'lazy';
      frame.appendChild(iframe);
      if (poster) poster.classList.add('gone');
    }
    document.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-play-stream]');
      if (!btn) return;
      e.preventDefault();
      mount();
    });
  }

  /* ---------- Сетка, выбывшие, участники ---------- */
  function renderBracket(d) {
    var root = document.getElementById('bracketWrap');
    if (!root) return;
    bracketHead(d);
    var box = document.getElementById('bracketWrapBox');
    if (!D.bracketFacts(d).teams) {
      showBracketSoon(root);
      return;
    }
    if (box) box.classList.remove('is-empty');
    /* onFit: при смене ширины окна масштаб превью меняется — пересчитываем и обрезку */
    /* мельче 0.65 названия команд не прочитать: на узком экране сетка прокручивается вбок */
    CA.bracket.render(root, { data: d, minScale: 0.65, onFit: function () { syncBracketHeight(D.get()); } });
    syncBracketHeight(d);
    var legend = document.getElementById('bLegend');
    if (legend) {
      legend.innerHTML =
        '<span><i class="live"></i>В эфире</span>' +
        '<span><i class="up"></i>Впереди</span>' +
        '<span><i class="done"></i>Сыгран</span>' +
        '<span class="tz">Время — московское (МСК)</span>';
    }
  }

  /* Без участников каркас сетки не рисуем: он не говорит ничего достоверного */
  function showBracketSoon(root) {
    if (root._caRO) { root._caRO.disconnect(); root._caRO = null; }
    root.innerHTML = soonCard('Сетка ещё не составлена', 'Она появится здесь, когда организаторы расставят участников.');
    var box = document.getElementById('bracketWrapBox');
    if (box) {
      box.classList.remove('is-compact');
      box.classList.add('is-empty');
      box.setAttribute('data-bracket-overflow', '0');
    }
    var legend = document.getElementById('bLegend');
    if (legend) legend.innerHTML = '';
    if (bracketViewerOpen) closeBracketViewer();
  }

  /* Компактная сетка: сверху видно верхнюю сетку целиком (у одиночной — всю),
     ниже затемнение и кнопка «Развернуть». Превью вписано по ширине страницы,
     поэтому высоту считаем с учётом масштаба — в пикселях, а не в vh: так
     обрезка всегда падает под нижним краем верхней сетки, а не посреди карточки. */
  function bracketCapHeight(d) {
    var MAX = 700;                  /* предел: выше расписание уезжает с экрана */
    var PAD = 30;                   /* нижний отступ самого .bracket-scroll */
    var matches = (d && d.matches) || [];
    var engine = global.CA && CA.bracket;
    if (!matches.length || !engine || !engine.layout) return MAX;

    var lay = engine.layout(matches);
    if (!lay.height) return MAX;
    var root = document.getElementById('bracketWrap');
    var scale = (root && root._caScale) || 1;
    var visible = lay.de ? lay.upperBottom + 70 : lay.height;
    return Math.min(MAX, Math.max(240, Math.round(visible * scale + PAD)));
  }

  /** Показываем кнопку «Развернуть», если сетка не влезла в ограничитель */
  function syncBracketHeight(d) {
    var box = document.getElementById('bracketWrapBox');
    var wrap = document.getElementById('bracketWrap');
    if (!box || !wrap) return;

    var cap = bracketCapHeight(d);
    box.style.setProperty('--b-cap', cap + 'px');
    box.setAttribute('data-cap', String(cap));
    box.classList.add('is-compact');

    /* В jsdom геометрии нет (все высоты нулевые) — считаем, что сетка не влезла,
       и оставляем кнопку доступной: так её видно в проверках и в «тонком» браузере. */
    var natural = wrap.getBoundingClientRect().height;
    var tooTall = !natural || natural + 30 > cap + 1;
    box.setAttribute('data-bracket-overflow', tooTall ? '1' : '0');
    if (!tooTall) box.classList.remove('is-compact');

    /* Перерисовка данных не должна закрывать открытое окно просмотра */
    if (bracketViewerOpen) renderBracketViewer(d);
  }

  /* ---------- Полноэкранный просмотр сетки ---------- */

  var bracketViewerOpen = false;
  var bracketViewerReturn = null;
  var bracketViewerCtl = null;

  /** Контроллер перетаскивания и масштаба (ca-bracket-viewer.js), создаётся один раз */
  function viewerCtl() {
    if (bracketViewerCtl || !CA.bracketViewer) return bracketViewerCtl;
    var canvas = document.getElementById('bracketViewerCanvas');
    if (!canvas) return null;
    bracketViewerCtl = CA.bracketViewer.create(canvas, {
      onChange: function (scale) {
        var pct = Math.round(scale * 100) + '%';
        Array.prototype.forEach.call(document.querySelectorAll('[data-bv-zoom]'), function (el) { el.textContent = pct; });
      }
    });
    return bracketViewerCtl;
  }

  function openBracketViewer() {
    var viewer = document.getElementById('bracketViewer');
    var canvas = document.getElementById('bracketViewerCanvas');
    if (!viewer) return;

    bracketViewerReturn = document.activeElement;
    bracketViewerOpen = true;
    viewer.hidden = false;
    document.body.classList.add('bview-open');
    var ctl = viewerCtl();
    if (ctl) ctl.reset();
    renderBracketViewer(D.get());

    global.requestAnimationFrame(function () {
      if (canvas && canvas.focus) canvas.focus({ preventScroll: true });
    });
  }

  function closeBracketViewer() {
    var viewer = document.getElementById('bracketViewer');
    if (!viewer || viewer.hidden) return;
    bracketViewerOpen = false;
    viewer.hidden = true;
    document.body.classList.remove('bview-open');
    if (bracketViewerReturn && bracketViewerReturn.focus) bracketViewerReturn.focus();
    bracketViewerReturn = null;
  }

  /** Рисуем сетку внутри окна просмотра (и обновляем подписи) */
  function renderBracketViewer(d) {
    var viewer = document.getElementById('bracketViewer');
    var host = document.getElementById('bracketViewerBracket');
    if (!viewer || viewer.hidden || !host) return;

    /* fit: false — в окне полотно не вписывается само, им управляет просмотрщик */
    CA.bracket.render(host, { data: d, fit: false });

    var sub = document.getElementById('bracketViewerSub');
    if (sub) sub.textContent = [tournamentLabel()].concat(factList(d)).join(' · ');

    var legend = document.getElementById('bracketViewerLegend');
    var source = document.getElementById('bLegend');
    if (legend) {
      var legendHtml = source ? source.innerHTML : '';
      legend.innerHTML = '<div class="b-legend">' + legendHtml + '</div>' +
        '<span class="bview-hint">Тяните мышью · колесо — прокрутка · Ctrl + колесо — масштаб</span>';
    }

    var ctl = viewerCtl();
    if (ctl) ctl.sync();
    var focusBtn = document.querySelector('[data-bv="focus"]');
    if (focusBtn) focusBtn.hidden = !host.querySelector('.match.is-live, .match.is-next');
  }

  /** Открытие/закрытие окна: кнопка, клик по превью, Esc; кнопки масштаба */
  function initBracketExpand() {
    var box = document.getElementById('bracketWrapBox');
    var button = document.getElementById('bracketExpand');
    var viewer = document.getElementById('bracketViewer');
    var close = document.getElementById('bracketViewerClose');
    if (!box || box.getAttribute('data-expand-ready') === '1') return;
    box.setAttribute('data-expand-ready', '1');

    if (button) {
      button.addEventListener('click', function (e) {
        e.stopPropagation();
        openBracketViewer();
      });
    }
    /* Клик по самой сетке — тоже разворот, чтобы «тыкнуть» было проще.
       Клик по команде при этом открывает её состав, а не окно. */
    box.addEventListener('click', function (e) {
      if (e.target.closest && e.target.closest('[data-team], a')) return;
      if (box.classList.contains('is-compact')) openBracketViewer();
    });

    if (close) close.addEventListener('click', closeBracketViewer);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && bracketViewerOpen) {
        /* Диалог команды (если открыт поверх окна) закрывается своим Esc */
        var dlg = document.getElementById('teamDialog');
        if (e.defaultPrevented || (dlg && dlg.classList.contains('active'))) return;
        closeBracketViewer();
      }
    });

    /* Кнопки масштаба */
    if (viewer) {
      viewer.addEventListener('click', function (e) {
        var btn = e.target.closest ? e.target.closest('[data-bv]') : null;
        if (!btn) return;
        var ctl = viewerCtl();
        if (!ctl) return;
        var act = btn.getAttribute('data-bv');
        if (act === 'in') ctl.zoomIn();
        else if (act === 'out') ctl.zoomOut();
        else if (act === 'reset') ctl.actual();
        else if (act === 'width') ctl.fit('width', true);
        else if (act === 'all') ctl.fit('all', true);
        else if (act === 'focus') {
          var host = document.getElementById('bracketViewerBracket');
          var target = host && host.querySelector('.match.is-live, .match.is-next');
          if (target) ctl.focus(target);
        }
      });
    }

    global.addEventListener('resize', function () {
      if (bracketViewerOpen && bracketViewerCtl) bracketViewerCtl.resize();
    });
  }

  /**
   * Подписи над сеткой: какой это турнир, как выбывают и что сейчас в сетке.
   * Всё берётся из самой сетки, поэтому меняется вместе с ней.
   */
  function bracketHead(d) {
    var kicker = document.getElementById('bracketKicker');
    var copy = document.getElementById('bracketCopy');
    var facts = document.getElementById('bracketFacts');
    var f = D.bracketFacts(d);
    if (kicker) kicker.textContent = tournamentLabel();
    if (copy) {
      copy.textContent = !f.teams
        ? 'Участники по сетке ещё не расставлены.'
        : (f.elimination === 'Double Elimination'
          ? 'Проигравший в верхней сетке получает второй шанс в нижней. Победитель матча идёт дальше.'
          : 'Проигравший серию выбывает, победитель идёт дальше.');
    }
    if (facts) {
      facts.innerHTML = factList(d).map(function (text) { return '<span class="chip">' + esc(text) + '</span>'; }).join('');
    }
  }

  function renderEliminated(d) {
    var list = document.getElementById('eliminatedList');
    var count = document.getElementById('eliminatedCount');
    var section = document.getElementById('eliminatedSection');
    if (!list) return;
    var res = V.outList(d);
    list.innerHTML = res.html;
    if (count) count.textContent = res.count ? res.count + ' из ' + d.realTeams.length : '';
    if (section) section.hidden = !res.count;
  }

  function renderTeams(d) {
    var grid = document.getElementById('teamsGrid');
    if (!grid) return;
    var teams = (d.realTeams && d.realTeams.length) ? d.realTeams : (d.teams || []).filter(D.isRealTeam);

    /* Команд ещё нет (в данных слоты) — показываем состояние регистрации,
       а не шесть карточек «Слот 1…6». */
    if (!teams.length) {
      grid.innerHTML = '<div class="teams-empty reveal">' +
        '<span class="te-ic">' + ic('users', 'ic-32') + '</span>' +
        '<div class="te-body"><h3 class="h3">Участники ещё не объявлены</h3>' +
        '<p class="lead-sm">Заявки принимает Telegram-бот. Составы появятся здесь, когда организаторы добавят их на сайт.</p></div>' +
        botButton() +
        '</div>';
      U.observeReveals(grid);
      return;
    }

    grid.innerHTML = teams.map(function (t) {
      var rec = d.stats.records[t.id] || { wins: 0, losses: 0, played: 0 };
      var logo = t.logo
        ? '<span class="tc-logo"><img src="' + esc(t.logo) + '" alt="Логотип ' + esc(t.name) + '" width="52" height="52" loading="lazy"></span>'
        : '';
      var solo = !!(G && G.get(GAME).solo);
      var players = solo ? '' : (t.players.length
        ? t.players.map(function (p) { return esc(p.nick || '—'); }).join(' · ')
        : 'Состав уточняется');
      var mark = '';
      if (d.champion && d.champion.id === t.id) mark = '<span class="st st-win">' + ic('trophy') + 'Чемпион</span>';
      else if (d.runnerUp && d.runnerUp.id === t.id) mark = '<span class="st st-done">Серебро</span>';
      else if (d.matches.some(function (n) { return n.bracket === 'third' && n.winner === t.id; })) mark = '<span class="st st-done">3-е место</span>';
      else if (rec.out) mark = '<span class="st st-flag">' + (solo ? 'Выбыл' : 'Выбыла') + ' в M' + rec.out + '</span>';
      /* Двойная сетка: команда ещё в турнире, но свой следующий матч играет внизу */
      else if (d.matches.some(function (n) {
        return n.bracket === 'lower' && !n.winner && !n.idle && (n.team1 === t.id || n.team2 === t.id);
      })) mark = '<span class="st st-done">В нижней сетке</span>';
      return '<button class="team-card reveal" data-team="' + t.id + '" type="button">' +
        (logo || mark ? '<span class="tc-top">' + logo + mark + '</span>' : '') +
        '<span class="tc-name">' + esc(t.name) + '</span>' +
        (players ? '<span class="tc-players">' + players + '</span>' : '') +
        (rec.played ? '<span class="tc-rec">' + rec.wins + '–' + rec.losses + ' · карты ' + rec.mapsWon + ':' + rec.mapsLost + '</span>' : '') +
        '</button>';
    }).join('');
    U.observeReveals(grid);
  }

  /* ---------- Расписание (превью) ---------- */
  function renderSchedulePreview(d) {
    var box = document.getElementById('schedulePreviewList');
    if (!box) return;
    var played = d.matches.filter(function (m) { return m.winner; });
    var upcoming = d.matches.filter(function (m) { return !m.winner && m.bothKnown && m.scheduled; })
      .sort(function (a, b) { return a.scheduled - b.scheduled; })
      .slice(0, 3);
    var done = played.slice(-3).reverse();
    var list = d.phase === 'post' ? done : upcoming.concat(done);
    box.innerHTML = V.scheduleRows(d, list, {});
  }

  /* ---------- Архив и следующий сезон ---------- */
  function renderArchive(d) {
    var section = document.getElementById('archiveSection');
    var list = document.getElementById('archiveList');
    if (!section || !list) return;
    var history = (d.history || []).slice().sort(function (a, b) {
      return (new Date(a.createdAt || 0).getTime()) - (new Date(b.createdAt || 0).getTime());
    });
    if (!history.length) { section.hidden = true; return; }
    section.hidden = false;
    list.innerHTML = history.slice().reverse().slice(0, 4).map(function (h, i) {
      return V.seasonCard(d, h, history.length - 1 - i);
    }).join('');
    U.observeReveals(list);
  }

  function renderNextSeason(d) {
    var section = document.getElementById('next-season');
    var body = document.getElementById('nextSeasonBody');
    if (!section || !body) return;
    if (d.phase !== 'post') { section.hidden = true; return; }
    section.hidden = false;

    var ns = d.nextSeason || {};
    var title = ns.name || 'Следующий сезон';
    var when = ns.date ? D.fmtDateTime(new Date(ns.date).getTime()) : '';
    var note = ns.note || 'Дата и формат ещё не объявлены. Заявки принимает бот в Telegram.';
    body.innerHTML =
      '<div class="ns-main">' +
        (ns.name ? '<p class="kicker">Следующий сезон</p>' : '') +
        '<h2 class="h2">' + esc(title) + '</h2>' +
        '<p class="lead">' + esc(note) + '</p>' +
        (when ? '<div class="ns-when">' + ic('calendar') + '<span>Ориентир — <b>' + esc(when) + '</b></span></div>' : '') +
        '<div class="row" style="margin-top:20px">' +
          '<a class="btn btn-primary" href="' + esc(ns.url || BOT_URL) + '" target="_blank" rel="noopener">' + ic('telegram') + 'Подать заявку в боте</a>' +
          '<a class="btn btn-ghost" href="/rules.html">' + ic('shield') + 'Регламент</a>' +
        '</div>' +
      '</div>';
  }

  /* ---------- Чемпионский баннер и чип ---------- */
  function renderChampion(d) {
    var section = document.getElementById('championSection');
    var box = document.getElementById('championBanner');
    var chip = document.getElementById('champChip');
    var isPost = d.phase === 'post' && d.champion;

    if (section) section.hidden = !isPost;
    if (box && isPost) box.innerHTML = V.championBanner(d, {});

    if (chip) {
      var dismissed = U.isDismissed('champ-chip');
      var show = !!isPost && !dismissed;
      chip.classList.toggle('visible', show);
      var nameEl = document.getElementById('champChipName');
      if (nameEl && d.champion) nameEl.textContent = d.champion.name;
    }
  }

  function initChip() {
    var chip = document.getElementById('champChip');
    if (!chip) return;
    chip.addEventListener('click', function (e) {
      if (e.target.closest('[data-dismiss-chip]')) {
        e.preventDefault();
        e.stopPropagation();
        U.dismiss('champ-chip', chip);
        return;
      }
      var target = document.getElementById('championSection');
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      else location.href = '/history.html';
    });
  }

  /* ---------- Диалог команды ---------- */
  var teamDialog = null;
  function openTeam(id) {
    var d = D.get();
    var html = V.teamDialogHtml(d, id);
    if (!html || !teamDialog) return;
    document.getElementById('teamDialogLogo').innerHTML = html.logo;
    document.getElementById('teamDialogName').textContent = html.name;
    document.getElementById('teamDialogSub').textContent = html.sub;
    document.getElementById('teamDialogBody').innerHTML = html.body;
    document.getElementById('teamDialogStats').innerHTML = html.stats;
    teamDialog.open(document.activeElement);
  }

  function initTeamDialog() {
    var el = document.getElementById('teamDialog');
    if (!el) return;
    teamDialog = U.dialog(el);
    document.addEventListener('click', function (e) {
      var trigger = e.target.closest('[data-team]');
      if (!trigger) return;
      var id = parseInt(trigger.getAttribute('data-team'), 10);
      if (id) openTeam(id);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var t = e.target.closest && e.target.closest('[data-team][role="button"], .out-item[role="button"]');
      if (!t) return;
      e.preventDefault();
      var id = parseInt(t.getAttribute('data-team'), 10);
      if (id) openTeam(id);
    });
  }

  /* ---------- JSON-LD ---------- */
  function injectSchema(d) {
    var el = document.getElementById('ca-schema');
    if (!el) {
      el = document.createElement('script');
      el.type = 'application/ld+json';
      el.id = 'ca-schema';
      document.head.appendChild(el);
    }
    try { el.textContent = JSON.stringify(D.schemaOrg()); } catch (e) {}
  }

  /* ---------- Банк призовых ---------- */
  function prizeVisible() { return !!(SET && SET.configured && SET.prize.enabled); }
  var PRIZE_SHOWN = -1;

  function countUp(el, to) {
    var reduce = global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var from = PRIZE_SHOWN < 0 ? 0 : PRIZE_SHOWN;
    PRIZE_SHOWN = to;
    if (reduce || from === to || !global.requestAnimationFrame) { el.textContent = D.fmtMoney(to); return; }
    var t0 = null, dur = 1100;
    (function step(ts) {
      if (t0 == null) t0 = ts;
      var k = Math.min(1, (ts - t0) / dur), e = 1 - Math.pow(1 - k, 3);
      el.textContent = D.fmtMoney(from + (to - from) * e);
      if (k < 1) global.requestAnimationFrame(step);
    })(global.performance && performance.now ? performance.now() : 0);
  }

  function renderPrize(d) {
    var sec = document.getElementById('prize');
    var navs = [document.getElementById('navPrize'), document.getElementById('menuPrize')];
    var on = prizeVisible();
    if (sec) sec.hidden = !on;
    navs.forEach(function (a) { if (a) a.hidden = !on; });
    if (!on || !sec) return;

    var p = D.prize(d, SET);
    /* Размер сетки называем, только когда в ней уже кто-то стоит */
    var cap = D.bracketFacts(d).teams && d.bracket && Number(d.bracket.teamCount) > 0 ? Number(d.bracket.teamCount) : 0;
    var solo = !!gm().solo;
    var set = function (id, html) { var el = document.getElementById(id); if (el) el.innerHTML = html; };

    set('prizeKicker', esc(seasonText()));
    /* Сколько даёт одна команда, знают только организаторы: зрителям — просто «фонд растёт с каждой командой» */
    var open = d.phase === 'pre';
    set('prizeRule', open && p.perTeam > 0 ? 'Фонд растёт с каждой ' + (solo ? 'заявкой' : 'командой') + ' в турнире.' : '');
    /* Приглашать в турнир, который уже идёт или сыгран, нельзя */
    var join = document.getElementById('prizeJoin');
    if (join) join.hidden = !open;
    set('prizeNow', d.phase === 'post' ? 'Фонд турнира' : 'Сейчас в фонде');
    var amount = document.getElementById('prizeAmount');
    if (amount) countUp(amount, p.total);
    set('prizeCount', '<b>' + p.teams + '</b>' + (cap ? ' из ' + cap : '') + ' ' + esc(unitPlural(p.teams)) + ' в турнире');
    var fill = document.getElementById('prizeFill');
    if (fill) {
      fill.style.width = (cap ? Math.min(100, p.teams / cap * 100) : 0).toFixed(1) + '%';
      fill.parentNode.hidden = !cap;
    }
    set('prizeNote', p.note ? esc(p.note) : '');
  }

  /* ---------- Дисциплины: переключатель, тема, тексты ---------- */
  function renderGameChrome() {
    var g = gm();
    var w = G ? G.words(GAME) : { participants: 'Участники' };
    if (G) G.applyTheme(GAME);
    var set = function (id, text) { var el = document.getElementById(id); if (el) el.textContent = text; };
    set('teamsTitle', w.participants);
    set('teamsCopy', g.teamSize === 1
      ? 'Нажмите на игрока, чтобы увидеть его путь по сетке.'
      : 'Нажмите на команду, чтобы увидеть состав и её путь по сетке.');
    set('footLegal', '© ' + new Date().getFullYear() + ' Compass Arena · ' + g.name + ' — товарные знаки принадлежат ' + g.owner);
    var label = document.querySelector('[data-tournament]');
    if (label && SET && SET.configured) label.textContent = tournamentLabel();
    set('footAbout', SET && SET.configured ? 'Турниры Compass Arena по ' + g.name + '.' : 'Киберспортивные турниры Compass Arena.');
    document.title = 'Compass Arena — ' + tournamentLabel();
    var teamsLink = document.querySelector('#heroCta a[href="#teams"]');
    if (teamsLink && g.teamSize === 1) teamsLink.lastChild.textContent = 'Игроки';
  }

  /** Состояние «турнир ещё не заполнен» (и «данные не загрузились») */
  function renderEmpty(d) {
    var failed = !!d.loadFailed;
    /* Без данных карточка статуса только повторяла бы строку под заголовком */
    var box = document.getElementById('heroStatus');
    if (box) {
      box.innerHTML = !failed ? '' : '<div class="nm is-soon">' +
        '<div class="nm-label">' + ic('alert') + 'Нет связи</div>' +
        '<div class="nm-teams">Не удалось загрузить данные турнира</div>' +
        '<div class="nm-meta">Обновите страницу чуть позже.</div>' +
        '</div>';
    }
    U.setProgress(0);
    var set = function (id, html) { var el = document.getElementById(id); if (el) el.innerHTML = html; };
    var hide = function (id) { var el = document.getElementById(id); if (el) el.hidden = true; };
    var title = failed ? 'Данные не загрузились' : 'Участники ещё не объявлены';
    var text = failed ? 'Обновите страницу чуть позже.' : 'Составы появятся здесь, когда организаторы добавят их на сайт.';

    set('bracketKicker', esc(tournamentLabel()));
    set('bracketCopy', failed ? '' : 'Участники по сетке ещё не расставлены.');
    set('bracketFacts', '');
    var wrap = document.getElementById('bracketWrap');
    if (wrap) showBracketSoon(wrap);
    if (failed) set('bracketWrap', soonCard(title, text));
    set('teamsGrid', soonCard(title, text));
    set('teamsCopy', '');
    set('schedulePreviewList', '<div class="s-empty">' + (failed ? 'Данные не загрузились' : 'Матчи ещё не назначены') + '</div>');
    hide('eliminatedSection');
    hide('championSection');
    if (failed) { hide('prize'); hide('streamSection'); hide('archiveSection'); hide('next-season'); return; }
    renderStream(d);
    renderArchive(d);
    renderNextSeason(d);
  }

  function soonCard(title, text) {
    return '<div class="teams-empty">' +
      '<span class="te-ic">' + ic('users', 'ic-32') + '</span>' +
      '<div class="te-body"><h3 class="h3">' + esc(title) + '</h3><p class="lead-sm">' + esc(text) + '</p></div></div>';
  }

  /** Панель выбора игры (прилипает под шапкой) */
  function renderGameBar() {
    var bar = document.getElementById('gameBar');
    if (!bar || !G) return;
    bar.innerHTML = G.list.map(function (g) {
      var on = g.id === GAME;
      return '<button type="button" class="game-tab' + (on ? ' is-on' : '') + '" role="tab" aria-selected="' + on + '" data-game="' + g.id + '">' +
        G.glyph(g.id) + '<span class="gt-name">' + esc(g.short) + '</span><span class="gt-size">' + G.sizeLabel(g.id) + '</span></button>';
    }).join('');
  }

  function setUrlGame(id, clean) {
    try {
      if (clean) { history.replaceState(null, '', location.pathname + location.hash); return; }
      var url = location.pathname + (id === 'dota2' ? '' : '?game=' + id) + location.hash;
      history.replaceState(null, '', url);
    } catch (e) { /* адрес не обновился — не критично */ }
  }

  function switchGame(id) {
    if (!G || !G.isGame(id) || id === GAME) return;
    GAME = id;
    setUrlGame(id);
    closeBracketViewer && closeBracketViewer();
    var ctl = viewerCtl && viewerCtl();
    if (ctl) ctl.reset();
    if (G) G.applyTheme(GAME);
    D.setGame(GAME);
    renderGameBar();
    document.body.classList.add('is-switching');
    D.load(GAME).then(function (d) {
      render(d);
      U.observeReveals();
      document.body.classList.remove('is-switching');
    });
  }

  function initGameBar() {
    var bar = document.getElementById('gameBar');
    if (!bar || !G) return;
    if (LOCKED) { document.body.classList.add('is-locked'); return; }   /* показываем только текущий турнир */
    renderGameBar();
    bar.addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('[data-game]') : null;
      if (btn) switchGame(btn.getAttribute('data-game'));
    });
    bar.addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      var ids = G.ids, i = ids.indexOf(GAME);
      var next = ids[(i + (e.key === 'ArrowRight' ? 1 : ids.length - 1)) % ids.length];
      switchGame(next);
      var el = bar.querySelector('[data-game="' + next + '"]'); if (el) el.focus();
    });
  }

  /* ---------- Полный рендер ---------- */
  function render(d) {
    document.body.setAttribute('data-phase', d.phase);
    document.body.setAttribute('data-empty', d.empty ? '1' : '0');
    renderGameChrome();
    renderHero(d);
    renderPrize(d);
    if (d.empty || d.loadFailed) { renderEmpty(d); return; }
    renderHeroStatus(d);
    renderChampion(d);
    renderStream(d);
    renderBracket(d);
    renderEliminated(d);
    renderTeams(d);
    renderSchedulePreview(d);
    renderArchive(d);
    renderNextSeason(d);
    injectSchema(d);

    var phaseNote = document.getElementById('phaseNote');
    if (phaseNote) {
      /* Про московское время уже сказано в легенде сетки: сноска нужна, только пока даты неизвестны */
      phaseNote.hidden = !!d.startFromServer;
      phaseNote.textContent = d.startFromServer ? '' : 'Точные даты турнира уточняются, следите за анонсами в Telegram.';
    }
  }

  /* ---------- Старт ---------- */
  function init() {
    U.injectSprite();
    U.initChrome();
    initChip();
    initTeamDialog();
    initBracketExpand();
    initStreamPlayer();
    var toggle = document.getElementById('streamToggle');
    if (toggle) {
      toggle.addEventListener('click', function () {
        var card = document.getElementById('streamWaiting');
        if (!card) return;
        var open = card.classList.toggle('open');
        toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
    }

    /* Сначала узнаём, какой турнир текущий, и только его грузим */
    D.loadSettings().then(function (st) {
      SET = st;
      if (st.configured) { LOCKED = true; GAME = st.current; setUrlGame(GAME, true); }
      initGameBar();
      D.setGame(GAME);
      if (G) G.applyTheme(GAME);
      return D.load(GAME);
    }).then(function (d) {
      render(d);
      U.observeReveals();
    });

    var rerender = false;
    D.onChange(function () {
      if (rerender) return;
      rerender = true;
      global.requestAnimationFrame(function () { rerender = false; render(D.get()); });
    });

    if (TICK) clearInterval(TICK);
    TICK = setInterval(function () {
      var d = D.get();
      if (d.phase === 'pre') { tickCountdown(); updateStreamMini(); }
      else if (d.phase === 'live') tickNextMatch();
    }, 1000);
  }

  CA.home = {
    init: init,
    render: render,
    renderBracket: renderBracket,
    bracketCapHeight: bracketCapHeight,
    openBracketViewer: openBracketViewer,
    closeBracketViewer: closeBracketViewer
  };
  U.contentReady(init);
})(typeof window !== 'undefined' ? window : globalThis);
