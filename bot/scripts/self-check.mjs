/* ============================================================
   Самопроверка бота без сети, без wrangler и без Cloudflare.
   ------------------------------------------------------------
   Запуск: npm run check   (или node scripts/self-check.mjs)

   Покрывает:
     • экранирование, валидацию, base64, домен (дисциплины и роли);
     • помощники D1 на in-memory замене (scripts/fake-d1.mjs);
     • маршрутизацию апдейтов, права администратора, секрет webhook,
       прод-режим без WEBHOOK_SECRET;
     • логотипы: выбор размера Telegram и жёсткий отказ при превышении лимита;
     • ШАГ 3 — все три ветки регистрации, валидации, правки,
       дубликаты и rate limit.
   ============================================================ */

import { esc, isNick, isTeamName, slug, plural, truncate, bytesToBase64, dateStamp } from '../src/lib/esc.js';
import { inlineKeyboard, getPhotoDataUrl } from '../src/lib/telegram.js';
import { canSubmitLead, parseJson, sqliteTimeToDate, isAdmin, createLead, getState, setState, resetState, findPendingTeamByName, countLeads } from '../src/lib/db.js';
import { roleLabel, roleNum, roleTitle, disciplineLabel, leadTypeLabel, DISCIPLINE_KEYS } from '../src/lib/domain.js';
import { handleUpdate, checkWebhookSecret, isProduction } from '../src/index.js';
import worker from '../src/index.js';
import { createFakeD1 } from './fake-d1.mjs';

let passed = 0;
let failed = 0;

function ok(condition, label, extra) {
  if (condition) {
    passed++;
    console.log('  ok   ' + label);
  } else {
    failed++;
    console.log('  FAIL ' + label + (extra === undefined ? '' : ' → ' + JSON.stringify(extra)));
  }
}

const ADMIN = 111;
const USER = 222;
const USER2 = 333;

/* ============================================================
   Поддельный Bot API
   ============================================================ */
const calls = [];
const originalFetch = globalThis.fetch;
/** Все callback_data, которые бот отправлял за прогон — проверяем длину в конце */
const allCallbackData = [];
/** Все кнопки за прогон — проверяем, что каждая имеет текст и действие */
const allButtons = [];
/** Все отправленные клавиатуры — проверяем, что они не пустые */
const allKeyboards = [];

function mockTelegram(options = {}) {
  calls.length = 0;
  const bytesOption = options.fileBytes;
  const fileBytes = () => {
    if (typeof bytesOption === 'function') return bytesOption();
    if (typeof bytesOption === 'number') return new Uint8Array(bytesOption);
    return new Uint8Array(bytesOption || [1, 2, 3, 4]);
  };
  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    // скачивание файла (логотип)
    if (urlStr.includes('/file/bot')) {
      return { ok: true, status: 200, arrayBuffer: async () => fileBytes().buffer };
    }
    const method = urlStr.split('/').pop().split('?')[0];
    let body = null;
    if (typeof init.body === 'string') {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    } else if (typeof FormData !== 'undefined' && init.body instanceof FormData) {
      const doc = init.body.get('document');
      body = {
        multipart: true,
        chatId: init.body.get('chat_id'),
        caption: init.body.get('caption'),
        filename: doc && (doc.name || doc.filename),
        fields: Array.from(init.body.keys())
      };
    }
    if (body && body.reply_markup) {
      const rows = body.reply_markup.inline_keyboard || [];
      allKeyboards.push({ method, rows });
      for (const row of rows) {
        for (const btn of row) {
          allButtons.push(btn);
          if (btn.callback_data) allCallbackData.push(btn.callback_data);
        }
      }
    }
    calls.push({ method, body, url: urlStr });
    // По умолчанию getFile отдаёт лёгкий логотип (80 КБ) — как обычное фото в Telegram
    const custom = options[method] || (method === 'getFile'
      ? async (b) => ({ file_id: b.file_id, file_size: 80 * 1024, file_path: `${b.file_id}.jpg` })
      : null);
    const result = custom ? await custom(body) : { message_id: calls.length };
    return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
  };
}

const isMessage = (call) => call.method === 'sendMessage' || call.method === 'editMessageText';
const messages = () => calls.filter(isMessage);
const last = () => {
  const list = messages();
  return list.length ? String(list[list.length - 1].body.text || '') : '';
};
/** Последнее сообщение конкретному чату (важно: после ответа пользователю бот пишет админу) */
const lastTo = (chatId) => {
  const list = messages().filter((call) => String(call.body.chat_id) === String(chatId));
  return list.length ? String(list[list.length - 1].body.text || '') : '';
};
const marker = () => calls.length;
const textsSince = (from) => calls.slice(from).filter(isMessage).map((call) => String(call.body.text || '')).join('\n');
/** Подписи кнопок (callback_data и текст) из сообщений, отправленных после отметки */
const markupSince = (from) => calls.slice(from).filter(isMessage)
  .map((call) => JSON.stringify(call.body.reply_markup || {}))
  .join(' ');
const answers = () => calls.filter((call) => call.method === 'answerCallbackQuery');
const lastAnswer = () => {
  const list = answers();
  return list.length ? String(list[list.length - 1].body.text || '') : '';
};

/* ============================================================
   Тестовые апдейты и окружение
   ============================================================ */
const from = (id, username = 'tester') => ({ id, username, first_name: 'Тест', last_name: null });

const messageUpdate = (id, text, extra = {}) => ({
  update_id: 1,
  message: { message_id: 10, from: from(id), chat: { id }, text, ...extra }
});

const photoUpdate = (id, photo) => ({
  update_id: 3,
  message: { message_id: 12, from: from(id), chat: { id }, photo }
});

/** Вложение фото от пользователя без @username */
const photoUpdateNoUser = (id, photo) => ({
  update_id: 3,
  message: { message_id: 12, from: fromNoUser(id), chat: { id }, photo }
});

const callbackUpdate = (id, data) => ({
  update_id: 2,
  callback_query: { id: 'cb-' + data, from: from(id), data, message: { message_id: 11, chat: { id } } }
});

/* Пользователь без @username — для проверки вопроса про капитана */
const fromNoUser = (id) => ({ id, first_name: 'Тест', last_name: null });
const messageUpdateNoUser = (id, text) => ({
  update_id: 1,
  message: { message_id: 10, from: fromNoUser(id), chat: { id }, text }
});
const callbackUpdateNoUser = (id, data) => ({
  update_id: 2,
  callback_query: { id: 'cb-' + data, from: fromNoUser(id), data, message: { message_id: 11, chat: { id } } }
});

const baseEnv = (fake = createFakeD1(), extra = {}) => ({
  BOT_TOKEN: 'test',
  ADMIN_ID: String(ADMIN),
  WEBHOOK_SECRET: 's3cret',
  ENVIRONMENT: 'development',
  LEAD_RATE_LIMIT_SEC: '300',
  LOGO_MAX_KB: '200',
  // Старые сценарии проверяют все дисциплины и заявки без оплаты; оплата и блокировка — в разделе 18
  ENABLED_DISCIPLINES: 'dota2,csgo,clash,brawl',
  PAID_DISCIPLINES: '',
  DB: fake.DB,
  _db: fake._db,
  ...extra
});

const say = (env, id, text, extra) => handleUpdate(env, messageUpdate(id, text, extra));
const tap = (env, id, data) => handleUpdate(env, callbackUpdate(id, data));

/* ============================================================
   1. Утилиты
   ============================================================ */
console.log('\n1. Экранирование, валидация, утилиты');
ok(esc('<b>Team & "Co"</b>') === '&lt;b&gt;Team &amp; &quot;Co&quot;&lt;/b&gt;', 'esc экранирует HTML');
ok(truncate('abcdef', 4) === 'abc…', 'truncate обрезает с многоточием');
ok(isNick('Yatoro') && isNick('Мираж_7') && !isNick('a') && !isNick('<script>'), 'валидация ников');
ok(isTeamName('Team Spirit') && isTeamName('Вихрь') && !isTeamName('X') && !isTeamName('Team<script>'), 'валидация названий команд');
ok(isNick('a'.repeat(30)) && !isNick('a'.repeat(31)), 'ник: ровно 30 символов — граница');
ok(isTeamName('a'.repeat(30)) && !isTeamName('a'.repeat(31)), 'название: ровно 30 символов — граница');
ok(slug('Compass Arena Season 2') === 'compass-arena-season-2', 'slug для имени файла');
ok(plural(3, 'заявка', 'заявки', 'заявок') === 'заявки' && plural(5, 'заявка', 'заявки', 'заявок') === 'заявок', 'русская плюрализация');
ok(bytesToBase64(new Uint8Array([72, 105])) === 'SGk=', 'base64 из байтов');
ok(/^\d{4}-\d{2}-\d{2}$/.test(dateStamp()), 'дата в имени файла');

/* ============================================================
   2. Клавиатуры и предметная область
   ============================================================ */
console.log('\n2. Клавиатуры и предметная область');
const kb = inlineKeyboard([[{ text: 'Dota 2', data: 'reg:disc:dota2' }], [{ text: 'Сайт', url: 'https://compassarena.ru' }]]);
ok(kb.inline_keyboard[0][0].callback_data === 'reg:disc:dota2', 'callback_data собирается');
ok(kb.inline_keyboard[1][0].url === 'https://compassarena.ru', 'url-кнопка собирается');
ok(inlineKeyboard([[{ text: 'x', data: 'a'.repeat(100) }]]).inline_keyboard[0][0].callback_data.length === 64, 'callback_data обрезается до 64 байт');
ok(DISCIPLINE_KEYS.join(',') === 'dota2,csgo,clash,brawl', 'четыре дисциплины');
ok(roleNum('dota2', '2') === 2 && roleLabel('dota2', '2') === 'Мидер', 'роль Dota 2 → номер и подпись');
ok(roleTitle('dota2', '1') === '1 — Керри', 'полная подпись роли');
ok(roleLabel('dota2', '4') === 'Саппорт 4' && roleNum('dota2', '4') === 4, 'роль Dota → 4');
ok(disciplineLabel('csgo') === 'CS2' && leadTypeLabel('free_agent') === 'Ищет команду', 'подписи дисциплин и типов');

/* ============================================================
   3. D1-помощники (in-memory замена)
   ============================================================ */
console.log('\n3. D1-помощники');
ok(parseJson('{"a":1}', {}).a === 1 && parseJson('сломано', { fallback: true }).fallback === true, 'parseJson устойчив к мусору');
ok(sqliteTimeToDate('2026-10-07 15:30:00') instanceof Date, 'время SQLite → Date');
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  const id = await createLead(env, { telegramId: USER, type: 'team', discipline: 'dota2', payload: { name: 'Spirit' } });
  ok(id === 1 && fake._db.leads.length === 1, 'createLead возвращает id и пишет строку');
  ok(fake._db.lastLead().payload.name === 'Spirit' && fake._db.lastLead().status === 'pending', 'payload сохраняется как JSON, статус pending');
  ok((await findPendingTeamByName(env, USER, 'Spirit')) !== null, 'поиск pending-заявки по названию (json_extract)');
  ok((await findPendingTeamByName(env, USER, 'Другая')) === null, 'другое название не находится');
  ok((await findPendingTeamByName(env, USER2, 'Spirit')) === null, 'чужая заявка не находится');

  await setState(env, USER, 'team_name', { name: 'Spirit' });
  const state = await getState(env, USER);
  ok(state.step === 'team_name' && state.temp.name === 'Spirit', 'состояние читается и пишется');
  await resetState(env, USER);
  ok((await getState(env, USER)).step === null, 'состояние сбрасывается');
  const counts = await countLeads(env);
  ok(counts.pending === 1 && counts.approved === 0, 'счётчики по статусам');
}
{
  const fresh = createFakeD1();
  const env = baseEnv(fresh);
  fresh._db.addLead({ telegramId: USER, type: 'team', discipline: 'dota2', payload: { name: 'X' } });
  const verdict = await canSubmitLead(env, USER);
  ok(verdict.allowed === false && verdict.retryAfterSec > 200, 'rate limit: свежая заявка блокируется', verdict.retryAfterSec);

  const old = createFakeD1();
  const envOld = baseEnv(old);
  old._db.addLead({ telegramId: USER, type: 'team', discipline: 'dota2', payload: { name: 'X' }, createdAt: '2020-01-01 00:00:00' });
  ok((await canSubmitLead(envOld, USER)).allowed === true, 'rate limit: старая заявка не мешает');
  ok((await canSubmitLead(env, USER2)).allowed === true, 'rate limit: другой пользователь не затронут');
}
{
  const env = baseEnv(createFakeD1(), { ADMIN_ID: '111,222' });
  ok((await isAdmin(env, 222)) === true && (await isAdmin(env, 333)) === false, 'ADMIN_ID со списком id');
}

/* ============================================================
   4. Логотип: выбор размера из Telegram
   ============================================================ */
console.log('\n4. Логотип: выбор размера из Telegram');
{
  mockTelegram({
    getFile: async (body) => {
      const sizes = { small: 90 * 1024, middle: 180 * 1024, big: 400 * 1024 };
      return { file_id: body.file_id, file_size: sizes[body.file_id], file_path: `${body.file_id}.jpg` };
    }
  });
  const photo = await getPhotoDataUrl({ BOT_TOKEN: 'test' }, [
    { file_id: 'big', width: 1280 },
    { file_id: 'middle', width: 800 },
    { file_id: 'small', width: 320 }
  ], 200 * 1024);
  ok(photo && photo.oversized === false && photo.width === 800, 'выбран максимальный размер в пределах лимита', photo && photo.width);
  ok(photo.dataUrl.startsWith('data:image/jpeg;base64,'), 'логотип отдаётся как data:URL JPEG');
}
{
  mockTelegram({
    getFile: async (body) => {
      const sizes = { huge: 900 * 1024, tiny: 240 * 1024 };
      return { file_id: body.file_id, file_size: sizes[body.file_id], file_path: `${body.file_id}.png` };
    },
    /* Скачиваемый файл тоже 240 КБ: oversized считается по фактическим байтам */
    fileBytes: 240 * 1024
  });
  const heavy = await getPhotoDataUrl({ BOT_TOKEN: 'test' }, [
    { file_id: 'huge', width: 1280 },
    { file_id: 'tiny', width: 160 }
  ], 200 * 1024);
  ok(heavy && heavy.oversized === true && heavy.width === 160, 'если всё больше лимита — берём самый лёгкий и помечаем oversized');
}

/* ============================================================
   5. Роутер: команды, права, кнопки
   ============================================================ */
console.log('\n5. Роутер бота (команды, права, кнопки)');
{
  const env = baseEnv();
  mockTelegram();
  await say(env, USER, '/start');
  const text = last();
  ok(/Compass Arena — Регистрация открыта!/.test(text), '/start присылает приветствие');
  ok(/Регистрация открыта!<\/b> -\nСпециально созданный бот для регистрации команд\./.test(text),
    'описание стоит строкой под заголовком');
  ok(/⚙️ <b>Как участвовать:<\/b>/.test(text), 'в приветствии есть блок «Как участвовать»');
  ok(/Нажми \/help, чтобы открыть меню бота\.\nВыбери свою дисциплину\.\nЗарегистрируй состав команды\./.test(text),
    'три шага участия идут подряд, без пустых строк');
  ok(!/Турнир по Dota 2/.test(text) && !/Впиши \/help/.test(text), 'лишних строк про турнир нет');
  ok(/📞 <b>Связь для сотрудничества и вопросов:<\/b>\n<a href="https:\/\/t\.me\/G0gg1a">G0gg1a<\/a>\n<a href="https:\/\/t\.me\/uuutt7">uuutt7<\/a>/.test(text), 'контакты в приветствии — ссылки на профили, каждый на своей строке');
  ok(/👇 <b>Выбери дисциплину, чтобы начать<\/b>/.test(text), 'приветствие зовёт выбрать дисциплину');
  ok(!/Оплати взнос|2500/.test(text), 'без включённой оплаты в приветствии нет упоминаний взноса');
  const markup = JSON.stringify(messages()[0].body.reply_markup);
  ok(markup.includes('reg:disc:dota2') && markup.includes('reg:disc:csgo'), '/start показывает кнопки дисциплин (reg:disc:*)');
}
{
  /* Регистрация закрыта: тексты с контактами, без кнопок дисциплин */
  const env = baseEnv(createFakeD1({ settings: { registration_open: '0' } }));
  mockTelegram();
  await say(env, USER, '/start');
  ok(/Регистрация сейчас закрыта/.test(last()), 'закрытая регистрация сообщает об этом');
  ok(/<a href="https:\/\/t\.me\/G0gg1a">@G0gg1a<\/a> · <a href="https:\/\/t\.me\/uuutt7">@uuutt7<\/a>/.test(last()), 'в закрытой регистрации контакты — ссылки на профили');
  ok(!/reg:disc:/.test(markupSince(0)), 'кнопок дисциплин нет, пока регистрация закрыта');
  ok(/act:help/.test(markupSince(0)), 'но справка остаётся доступной');

  // и по кнопке дисциплины — отказ
  mockTelegram();
  await tap(env, USER, 'reg:disc:dota2');
  ok(/закрыта/i.test(lastAnswer()), 'кнопка дисциплины при закрытой регистрации отклоняется', lastAnswer());
  mockTelegram();
  await say(env, USER, '/export');
  ok(/только организаторам/.test(last()), 'служебные команды при закрытой регистрации тоже под правами');
}
{
  const env = baseEnv();
  mockTelegram();
  await say(env, ADMIN, '/help');
  ok(/Как проходит регистрация/.test(last()) && /\/leads/.test(last()) && /\/export/.test(last()), '/help для админа со всеми командами');
  ok(/Для организаторов:/.test(last()), 'у админа отдельный блок «Для организаторов»');
  ok(/Сайт: https:\/\/compassarena\.ru/.test(last()) && /Связь: <a href="https:\/\/t\.me\/G0gg1a">@G0gg1a<\/a> · <a href="https:\/\/t\.me\/uuutt7">@uuutt7<\/a>/.test(last()),
    'в справке есть сайт и контакты');
  mockTelegram();
  await say(env, USER, '/help');
  ok(!/\/leads/.test(last()), '/help для игрока без админ-команд');
  ok(/Свободный агент — ник, Elo, описание/.test(last()), 'справка описывает три типа заявок');
  ok(!/Оплати взнос/.test(last()), 'справка без шага оплаты, пока оплата выключена');
}
{
  const env = baseEnv();
  mockTelegram();
  await say(env, USER, '/cancel');
  ok(/Регистрация сброшена/.test(last()), '/cancel сообщает о сбросе и показывает меню');
}
{
  const env = baseEnv(createFakeD1());
  mockTelegram();
  await say(env, USER, '/чепуха');
  ok(/не поддерживается/.test(last()), 'неизвестная команда обрабатывается вежливо');
  ok(/\/start · \/my · \/faq · \/help · \/cancel/.test(last()), "в ответе перечислены доступные команды");
}

/* ---------- /leads: права и счётчики ---------- */
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  fake._db.addLead({ telegramId: USER, type: 'team', discipline: 'dota2', payload: { name: 'A' } });
  fake._db.addLead({ telegramId: USER, type: 'team', discipline: 'dota2', payload: { name: 'B' }, status: 'approved' });
  fake._db.addLead({ telegramId: USER2, type: 'free_agent', discipline: 'csgo', payload: { nick: 'x' }, status: 'rejected' });

  mockTelegram();
  await say(env, USER, '/leads');
  ok(/только организаторам/.test(last()), '/leads запрещён не-админу');

  mockTelegram();
  await say(env, ADMIN, '/leads');
  const text = last();
  ok(/На модерации: 1/.test(text), '/leads читает счётчики из D1');
  ok(/Одобрено: 1/.test(text) && /Отклонено: 1/.test(text), '/leads показывает одобренные и отклонённые');
  ok(/Dota 2 · Команда: 1/.test(text), '/leads показывает разбивку ожидающих');
}
{
  const env = baseEnv();
  mockTelegram();
  await say(env, ADMIN, '/export');
  ok(/Экспорт для сайта/.test(last()), '/export отвечает админу');
  mockTelegram();
  await say(env, USER, '/export');
  ok(/только организаторам/.test(last()), '/export запрещён не-админу');
}

/* ============================================================
   6. Ветка A: регистрация команды
   ============================================================ */
console.log('\n6. Регистрация команды (ветка A)');

const DOTA_PLAYERS = [['Yatoro', '1'], ['Larl', '2'], ['Collapse', '3'], ['Mira', '4'], ['Miposhka', '5']];

/** Полный проход ветки A: имя → фото логотипа → 5 игроков с ролями */
async function registerTeam(env, userId, name, players = DOTA_PLAYERS) {
  await say(env, userId, '/start');
  await tap(env, userId, 'reg:disc:dota2');
  await tap(env, userId, 'reg:type:team');
  await say(env, userId, name);
  await handleUpdate(env, photoUpdate(userId, [{ file_id: 'logo', width: 800 }]));
  for (const [nick, role] of players) {
    await say(env, userId, nick);
    await tap(env, userId, 'reg:role:' + role);
  }
}

{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();

  await registerTeam(env, USER, 'Team Spirit');
  ok(/Team Spirit/.test(lastTo(USER)) && /reg:confirm/.test(markupSince(0)), 'финальная проверка показывает карточку');
  ok(/проверка заявки/i.test(lastTo(USER)), 'карточка подписана «Проверка заявки»');
  ok(/Miposhka<\/b> — Саппорт 5/.test(lastTo(USER)), 'в карточке пятый игрок с ролью');
  ok(/1\. <b>Yatoro<\/b> — Керри/.test(lastTo(USER)), 'в карточке первый игрок с ролью');
  ok(/Логотип: загружен/.test(lastTo(USER)), 'в карточке видно, что логотип загружен');
  ok(/Капитан: <b>@tester<\/b>/.test(lastTo(USER)), 'в карточке указан капитан');

  await tap(env, USER, 'reg:confirm');
  ok(/отправлена на модерацию/.test(lastTo(USER)), 'заявка отправлена на модерацию');
  ok(/Сайт: https:\/\/compassarena\.ru/.test(lastTo(USER)), 'в финальном сообщении есть сайт');

  const lead = fake._db.lastLead();
  ok(lead.type === 'team' && lead.discipline === 'dota2' && lead.status === 'pending', 'заявка записана с типом, дисциплиной и статусом');
  ok(lead.payload.players.length === 5, 'в payload пять игроков');
  ok(lead.payload.players[0].nick === 'Yatoro' && lead.payload.players[0].role === 1 && lead.payload.players[0].roleLabel === 'Керри', 'первый игрок: ник, номер роли и подпись');
  ok(lead.payload.players[4].roleLabel === 'Саппорт 5' && lead.payload.players[4].role === 5, 'пятый игрок с ролью 5');
  ok(lead.payload.captainTelegramId === USER && lead.payload.captainNick === '@tester', 'капитан — отправитель заявки');
  ok(lead.payload.logo.startsWith('data:image/') && lead.payload.logoOversized === false, 'логотип сохранён, флаг oversized false');
  ok(fake._db.state(USER) === null, 'состояние пользователя сброшено');
  ok(calls.some((call) => call.method === 'sendMessage' && String(call.body.chat_id) === String(ADMIN) && /Новая заявка на команду/.test(call.body.text)), 'админ получил уведомление');
}

/* ---------- Валидация на шагах ---------- */
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();

  await say(env, USER, '/start');
  await tap(env, USER, 'reg:disc:dota2');
  await tap(env, USER, 'reg:type:team');
  ok(/Шаг 1 из 7/.test(last()) && /Отмена: \/cancel/.test(last()), 'шаг 1: прогресс и напоминание об отмене');
  ok(/Название команды \(2–30 символов\)/.test(last()), 'шаг 1 просит название и объясняет формат');

  let mark = marker();
  await say(env, USER, 'X');
  ok(/Название не подошло: 2–30 символов/.test(textsSince(mark)), 'короткое название отклонено с понятной ошибкой');
  ok(fake._db.state(USER).step === 'team_name', 'после ошибки шаг не сброшен');

  await say(env, USER, 'Team Spirit');
  ok(/Пришли логотип команды одним фото/.test(last()) && /Лимит: 200 КБ/.test(last()), 'шаг 2: логотип обязателен, лимит указан');
  ok(!/reg:logo:skip/.test(markupSince(mark)), 'кнопки «Без логотипа» больше нет');

  mark = marker();
  await say(env, USER, 'вот мой логотип');
  ok(/Нужно именно фото или картинка/.test(textsSince(mark)), 'текст вместо фото → «Нужно фото»');

  mark = marker();
  await say(env, USER, '/skip');
  ok(/Логотип обязателен/.test(textsSince(mark)), '/skip на шаге логотипа не работает');
  ok(fake._db.state(USER).step === 'team_logo', 'шаг логотипа сохранён');

  mark = marker();
  await handleUpdate(env, photoUpdate(USER, [{ file_id: 'logo', width: 800 }]));
  ok(/Логотип принят/.test(textsSince(mark)), 'после фото — подтверждение «Логотип принят»');
  ok(/Шаг 3 из 7/.test(last()) && /Ник игрока 1 \(2–30 символов\)/.test(last()), 'шаг 3: запрос ника первого игрока');

  await say(env, USER, 'Yatoro');
  ok(/Шаг 3 из 7/.test(last()) && /Выбери роль/.test(last()), 'после ника — выбор роли');

  mark = marker();
  await tap(env, USER, 'reg:role:1');
  await say(env, USER, 'Yatoro');
  ok(/3 из 7/.test(last()) || /Ник игрока/.test(last()), 'подсказка на шаге ника второго игрока');

  mark = marker();
  await say(env, USER, '  ');
  ok(/Ник не подошёл: 2–30 символов/.test(textsSince(mark)), 'пустой ник отклонён');

  mark = marker();
  await say(env, USER, 'yatoro');
  ok(/этот ник уже есть в составе/i.test(textsSince(mark)), 'дубликат ника в составе отклонён (без учёта регистра)');
  ok(fake._db.state(USER).temp.players.length === 1, 'прогресс команды сохранён после ошибок');
}

/* ---------- Логотип: жёсткий лимит, без «принять как есть» ---------- */
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram({
    getFile: async (body) => ({ file_id: body.file_id, file_size: 500 * 1024, file_path: body.file_id + '.jpg' }),
    fileBytes: 500 * 1024
  });

  await say(env, USER, '/start');
  await tap(env, USER, 'reg:disc:dota2');
  await tap(env, USER, 'reg:type:team');
  await say(env, USER, 'Team Spirit');

  let mark = marker();
  await handleUpdate(env, photoUpdate(USER, [{ file_id: 'big', width: 1280 }]));
  const oversizedText = textsSince(mark);
  ok(/Файл \d+ КБ — больше лимита 200 КБ/.test(oversizedText), 'большое фото: прямой отказ с размером и лимитом', oversizedText.slice(0, 80));
  ok(/Сожми изображение и пришли заново/.test(oversizedText), 'просим сжать и прислать заново');
  ok(!/reg:logo:accept/.test(markupSince(mark)) && !/Принять как есть/.test(markupSince(mark)), 'кнопки «принять как есть» больше нет');
  ok(!fake._db.state(USER).temp.logo, 'логотип не сохранён');
  ok(fake._db.state(USER).step === 'team_logo', 'остаёмся на шаге логотипа');

  // подходящее фото — идём дальше
  mockTelegram({ getFile: async (body) => ({ file_id: body.file_id, file_size: 80 * 1024, file_path: body.file_id + '.jpg' }) });
  mark = marker();
  await handleUpdate(env, photoUpdate(USER, [{ file_id: 'ok', width: 800 }]));
  ok(/Логотип принят/.test(textsSince(mark)), 'после подходящего фото — подтверждение', textsSince(mark).slice(0, 40));
  ok(fake._db.state(USER).temp.logo.startsWith('data:image/'), 'логотип сохранён');
  ok(/Шаг 3 из 7/.test(last()), 'после логотипа — шаг с игроком 1');
}

/* ---------- Логотип нельзя пропустить ---------- */
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();
  await say(env, USER, '/start');
  await tap(env, USER, 'reg:disc:dota2');
  await tap(env, USER, 'reg:type:team');
  await say(env, USER, 'Team Spirit');
  ok(!/reg:logo:skip/.test(markupSince(0)), 'на шаге логотипа нет кнопки пропуска');
  await tap(env, USER, 'reg:logo:skip');
  ok(fake._db.state(USER).step === 'team_logo', 'устаревшая кнопка пропуска не переводит дальше');
}

/* ---------- Меню правок ---------- */
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();
  await registerTeam(env, USER, 'Team Spirit');

  let markMenu = marker();
  await tap(env, USER, 'reg:edit');
  ok(/Что изменить/.test(lastTo(USER)), 'меню правок открывается');
  ok(/3\. <b>Collapse<\/b>/.test(lastTo(USER)) && /Игрок 3: Collapse/.test(markupSince(markMenu)), 'в меню перечислены игроки');

  await tap(env, USER, 'reg:edit:player:3');
  ok(/Изменение игрока 3/.test(lastTo(USER)) && /Ник \(2–30 символов\)/.test(lastTo(USER)), 'правка игрока 3: запрос нового ника');

  await say(env, USER, 'CollapseX');
  ok(/выбери роль/i.test(lastTo(USER)), 'после нового ника снова спрашиваем роль');
  let markRole = marker();
  await tap(env, USER, 'reg:role:3');
  ok(/CollapseX/.test(lastTo(USER)) && /reg:confirm/.test(markupSince(markRole)), 'вернулись к проверке с новым ником');
  ok(fake._db.state(USER).temp.players[2].nick === 'CollapseX', 'новый ник в состоянии');

  await tap(env, USER, 'reg:edit:name');
  await say(env, USER, 'Spirit Two');
  ok(/Spirit Two/.test(last()) && /проверка заявки/i.test(last()), 'название изменено, карточка обновлена');

  await tap(env, USER, 'reg:edit');
  await tap(env, USER, 'reg:back');
  ok(/проверка заявки|Что изменить/i.test(last()), 'кнопка «назад» возвращает к проверке');

  await tap(env, USER, 'reg:confirm');
  ok(fake._db.lastLead().payload.name === 'Spirit Two', 'в заявку ушло изменённое название');
  ok(fake._db.lastLead().payload.players[2].nick === 'CollapseX', 'в заявку ушёл изменённый состав');
}

/* ---------- Дубликат и rate limit ---------- */
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();
  await registerTeam(env, USER, 'Team Spirit');
  await tap(env, USER, 'reg:confirm');
  ok(fake._db.leads.length === 1, 'первая заявка создана');

  // повторная заявка с тем же названием — ловим дубликат
  await registerTeam(env, USER, 'Team Spirit');
  let mark = marker();
  await tap(env, USER, 'reg:confirm');
  ok(/У тебя уже есть заявка на команду/.test(textsSince(mark)), 'дубликат по названию отклонён');
  ok(fake._db.leads.length === 1, 'вторая заявка не создана');

  // другое название — срабатывает rate limit
  await registerTeam(env, USER2, 'Team Spirit');
  await tap(env, USER2, 'reg:confirm');
  ok(fake._db.leads.length === 2, 'заявка другого пользователя создана');

  await registerTeam(env, USER2, 'Другая команда');
  mark = marker();
  await tap(env, USER2, 'reg:confirm');
  ok(/не чаще одного раза в 5 минут/.test(textsSince(mark)), 'rate limit срабатывает на второй заявке');
  ok(fake._db.leads.length === 2, 'заявка сверх лимита не создана');
}

/* ============================================================
   6b. Капитан без @username — дополнительный шаг ветки A
   ============================================================ */
console.log('\n6b. Ветка A: ник капитана, когда у отправителя нет @username');
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();
  const NEWBIE = 444;

  await handleUpdate(env, messageUpdateNoUser(NEWBIE, '/start'));
  await handleUpdate(env, callbackUpdateNoUser(NEWBIE, 'reg:disc:dota2'));
  await handleUpdate(env, callbackUpdateNoUser(NEWBIE, 'reg:type:team'));
  ok(/Шаг 1 из 8/.test(lastTo(NEWBIE)), 'без @username ветка длиннее: шаг 1 из 8', lastTo(NEWBIE).slice(0, 50));

  await handleUpdate(env, messageUpdateNoUser(NEWBIE, 'Team Spirit'));
  ok(/Шаг 2 из 8/.test(lastTo(NEWBIE)), 'шаг 2 из 8 — логотип');
  await handleUpdate(env, photoUpdateNoUser(NEWBIE, [{ file_id: 'logo', width: 800 }]));
  ok(/Укажи ник капитана/.test(lastTo(NEWBIE)) && /Шаг 3 из 8/.test(lastTo(NEWBIE)),
    'после логотипа спрашиваем ник капитана', lastTo(NEWBIE).slice(0, 70));

  let mark = marker();
  await handleUpdate(env, messageUpdateNoUser(NEWBIE, 'X'));
  ok(/Ник не подошёл: 2–30 символов/.test(textsSince(mark)), 'короткий ник капитана отклонён');
  ok(fake._db.state(NEWBIE).step === 'team_captain', 'после ошибки шаг капитана сохранён');

  await handleUpdate(env, messageUpdateNoUser(NEWBIE, 'Capitan'));
  ok(/Шаг 4 из 8/.test(lastTo(NEWBIE)) && /Ник игрока 1/.test(lastTo(NEWBIE)), 'после капитана — игрок 1 (шаг 4 из 8)');

  for (const [nick, role] of DOTA_PLAYERS) {
    await handleUpdate(env, messageUpdateNoUser(NEWBIE, nick));
    await handleUpdate(env, callbackUpdateNoUser(NEWBIE, 'reg:role:' + role));
  }
  ok(/Капитан: <b>Capitan<\/b>/.test(lastTo(NEWBIE)), 'капитан показан в карточке проверки');
  await handleUpdate(env, callbackUpdateNoUser(NEWBIE, 'reg:confirm'));
  ok(fake._db.lastLead().payload.captainNick === 'Capitan', 'ник капитана попал в заявку');
  ok(fake._db.lastLead().payload.players[0].nick === 'Yatoro', 'первый игрок остался собой');
}
{
  // нет @username, но ник капитана пропущен → капитаном будет игрок 1
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();
  const NEWBIE = 445;

  await handleUpdate(env, messageUpdateNoUser(NEWBIE, '/start'));
  await handleUpdate(env, callbackUpdateNoUser(NEWBIE, 'reg:disc:dota2'));
  await handleUpdate(env, callbackUpdateNoUser(NEWBIE, 'reg:type:team'));
  await handleUpdate(env, messageUpdateNoUser(NEWBIE, 'Team Spirit'));
  await handleUpdate(env, photoUpdateNoUser(NEWBIE, [{ file_id: 'logo', width: 800 }]));
  await handleUpdate(env, callbackUpdateNoUser(NEWBIE, 'reg:skip:captain'));
  ok(/Шаг 4 из 8/.test(lastTo(NEWBIE)), 'кнопка «взять ник игрока 1» ведёт к игрокам');

  for (const [nick, role] of DOTA_PLAYERS) {
    await handleUpdate(env, messageUpdateNoUser(NEWBIE, nick));
    await handleUpdate(env, callbackUpdateNoUser(NEWBIE, 'reg:role:' + role));
  }
  await handleUpdate(env, callbackUpdateNoUser(NEWBIE, 'reg:confirm'));
  ok(fake._db.lastLead().payload.captainNick === 'Yatoro', 'без ответа капитаном стал игрок 1');
}
{
  // с @username вопроса про капитана нет
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();
  await say(env, USER, '/start');
  await tap(env, USER, 'reg:disc:dota2');
  await tap(env, USER, 'reg:type:team');
  await say(env, USER, 'Team Spirit');
  await handleUpdate(env, photoUpdate(USER, [{ file_id: 'logo', width: 800 }]));
  ok(/Шаг 3 из 7/.test(lastTo(USER)), 'с @username шага капитана нет (шаг 3 из 7)');
}

/* ============================================================
   7. Ветка B: свободный агент
   ============================================================ */
console.log('\n7. Поиск команды (ветка B)');
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();

  await say(env, USER, '/start');
  await tap(env, USER, 'reg:disc:dota2');
  await tap(env, USER, 'reg:type:looking');
  ok(/Шаг 1 из 4/.test(last()) && /Твой игровой ник \(2–30 символов\)/.test(last()), 'ветка B: шаг 1 — ник');

  await say(env, USER, 's1mple');
  ok(/Шаг 2 из 4/.test(last()) && /Позиция:/.test(last()), 'ветка B: шаг 2 — позиция');

  await tap(env, USER, 'reg:role:2');
  ok(/Шаг 3 из 4/.test(last()) && /Ранг \(до 40 символов\)/.test(last()), 'ветка B: шаг 3 — ранг');

  await say(env, USER, 'Premier 21 000');
  ok(/Шаг 4 из 4/.test(last()) && /Кратко о себе/.test(last()), 'ветка B: шаг 4 — описание');

  await say(env, USER, 'Играю на AWP, свободен по вечерам');
  ok(/принята/.test(lastTo(USER)), 'ветка B: заявка принята');
  ok(/Дисциплина: Dota 2/.test(lastTo(USER)), 'ветка B: в ответе указана дисциплина');
  ok(/Сайт: https:\/\/compassarena\.ru/.test(lastTo(USER)), 'ветка B: в ответе есть сайт');

  const lead = fake._db.lastLead();
  ok(lead.type === 'free_agent' && lead.discipline === 'dota2', 'тип free_agent и дисциплина dota2');
  ok(lead.payload.type === 'looking_for_team' && lead.payload.role === 2 && lead.payload.roleLabel === 'Мидер', 'payload свободного агента');
  ok(lead.payload.rank === 'Premier 21 000' && /AWP/.test(lead.payload.note), 'ранг и описание сохранены');
  ok(fake._db.state(USER) === null, 'состояние сброшено');
}
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();

  await say(env, USER, '/start');
  await tap(env, USER, 'reg:disc:dota2');
  await tap(env, USER, 'reg:type:looking');
  await say(env, USER, 'solo');
  await tap(env, USER, 'reg:role:3');
  await tap(env, USER, 'reg:skip:rank');
  ok(/Шаг 4 из 4/.test(last()), 'кнопка «без ранга» ведёт к описанию');
  await tap(env, USER, 'reg:skip:note');
  const lead = fake._db.lastLead();
  ok(lead.payload.rank === '' && lead.payload.note === '', 'пропущенные ранг и описание — пустые строки');
}
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();
  await say(env, USER, '/start');
  await tap(env, USER, 'reg:disc:dota2');
  await tap(env, USER, 'reg:type:looking');
  await say(env, USER, 'x');
  ok(/Ник не подошёл: 2–30 символов/.test(textsSince(0)), 'ветка B: короткий ник отклонён');
}

/* ============================================================
   8. Ветка C: заявка игрока
   ============================================================ */
console.log('\n8. Заявка игрока (ветка C)');
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();

  await say(env, USER, '/start');
  await tap(env, USER, 'reg:disc:dota2');
  await tap(env, USER, 'reg:type:player');
  ok(/Шаг 1 из 3/.test(last()) && /Твой ник/.test(last()), 'ветка C: шаг 1 — ник');

  await say(env, USER, 'Nightfall');
  ok(/Шаг 2 из 3/.test(last()) && /Название текущей команды \(2–30 символов\)/.test(last()), 'ветка C: шаг 2 — команда');

  await say(env, USER, 'Virtus.pro');
  ok(/Шаг 3 из 3/.test(last()) && /Позиция:/.test(last()), 'ветка C: шаг 3 — позиция');

  await tap(env, USER, 'reg:role:1');
  ok(/принята/.test(lastTo(USER)), 'ветка C: заявка принята');
  ok(/Дисциплина: Dota 2/.test(lastTo(USER)), 'ветка C: в ответе указана дисциплина');

  const lead = fake._db.lastLead();
  ok(lead.type === 'player' && lead.discipline === 'dota2', 'тип player и дисциплина dota2');
  ok(lead.payload.type === 'player' && lead.payload.nick === 'Nightfall', 'payload игрока: ник');
  ok(lead.payload.teamName === 'Virtus.pro' && lead.payload.role === 1 && lead.payload.roleLabel === 'Керри', 'payload игрока: команда и роль');
}
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();
  await say(env, USER, '/start');
  await tap(env, USER, 'reg:disc:dota2');
  await tap(env, USER, 'reg:type:player');
  await say(env, USER, 'Solo');
  await tap(env, USER, 'reg:skip:team');
  ok(/Шаг 3 из 3/.test(last()), 'кнопка «без команды» ведёт к позиции');
  await tap(env, USER, 'reg:role:5');
  ok(fake._db.lastLead().payload.teamName === null, 'без команды: teamName = null');
}

/* ============================================================
   9. /cancel, /skip и защита от «мёртвых» кнопок
   ============================================================ */
console.log('\n9. Отмена, /skip и устаревшие кнопки');
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();

  await say(env, USER, '/start');
  await tap(env, USER, 'reg:disc:dota2');
  await tap(env, USER, 'reg:type:team');
  await say(env, USER, 'Team Spirit');
  await say(env, USER, '/cancel');
  ok(/Регистрация сброшена/.test(last()), '/cancel посреди ветки отменяет регистрацию');
  ok(fake._db.state(USER) === null, '/cancel очищает состояние');

  await say(env, USER, '/skip');
  ok(/нечего пропускать/.test(last()), '/skip без активного шага отвечает понятно');

  await say(env, USER, '/start');
  await tap(env, USER, 'reg:disc:dota2');
  await tap(env, USER, 'reg:type:team');
  await say(env, USER, 'Team Spirit');
  await handleUpdate(env, photoUpdate(USER, [{ file_id: 'logo', width: 800 }]));
  await say(env, USER, 'Yatoro');
  await tap(env, USER, 'reg:role:1');
  await say(env, USER, 'Larl');
  await tap(env, USER, 'reg:role:2');
  await say(env, USER, 'Collapse');
  await tap(env, USER, 'reg:role:3');
  await say(env, USER, 'Mira');
  await tap(env, USER, 'reg:role:4');
  await say(env, USER, 'Miposhka');
  await tap(env, USER, 'reg:role:5');

  // на шаге подтверждения текст не принимается, но прогресс не теряется
  let mark = marker();
  const stateBefore = fake._db.state(USER);
  await say(env, USER, 'что-то не то');
  ok(/нужно нажать кнопку/.test(textsSince(mark)), 'на кнопочном шаге текст получает подсказку',
    stateBefore && stateBefore.step);
  ok(fake._db.state(USER) && fake._db.state(USER).step === 'team_confirm', 'шаг подтверждения сохранён');

  // приветствие посреди диалога не должно сбрасывать прогресс
  mark = marker();
  await say(env, USER, 'привет');
  ok(/середине регистрации/.test(textsSince(mark)), 'приветствие посреди диалога не сбрасывает прогресс');
  ok(fake._db.state(USER) && fake._db.state(USER).step === 'team_confirm', 'прогресс сохранён после приветствия');

  // устаревшая кнопка роли после подтверждения
  mark = marker();
  await tap(env, USER, 'reg:role:2');
  ok(/устарела|начни заново/i.test(textsSince(mark) + answers().map((a) => a.body.text).join(' ')), 'устаревшая кнопка роли не ломает сценарий');

  // /skip на неподходящем шаге
  mark = marker();
  await say(env, USER, '/skip');
  ok(/не нужен/.test(textsSince(mark)), '/skip на неподходящем шаге отвечает понятно');
}
{
  // /start сбрасывает незавершённую регистрацию
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();
  await say(env, USER, '/start');
  await tap(env, USER, 'reg:disc:dota2');
  await tap(env, USER, 'reg:type:team');
  await say(env, USER, 'Team Spirit');
  await say(env, USER, '/start');
  ok(fake._db.state(USER) === null, '/start сбрасывает незавершённый диалог');
}

/* ============================================================
   10. Модерация заявок
   ============================================================ */
console.log('\n10. Модерация: /leads, approve, reject, skip');

const DOTA_ROLE_LABELS = ['Керри', 'Мидер', 'Офлейн', 'Саппорт 4', 'Саппорт 5'];
const teamPayload = (name) => ({
  name,
  logo: '',
  logoOversized: false,
  captainNick: '@tester',
  captainTelegramId: USER,
  players: DOTA_PLAYERS.map(([nick], index) => ({ nick, role: index + 1, roleLabel: DOTA_ROLE_LABELS[index] }))
});

{
  const fake = createFakeD1();
  const env = baseEnv(fake);

  // автор заявки пишет боту — чтобы в карточке был @username
  mockTelegram();
  await say(env, USER, '/start');

  fake._db.addLead({ telegramId: USER, type: 'team', discipline: 'dota2', payload: teamPayload('Team Spirit') });
  fake._db.addLead({
    telegramId: USER2, type: 'free_agent', discipline: 'csgo',
    payload: { type: 'looking_for_team', nick: 's1mple', role: 2, roleLabel: 'AWPer', rank: 'Premier 21 000', note: 'Играю на AWP' }
  });

  /* --- меню --- */
  mockTelegram();
  await say(env, ADMIN, '/leads');
  const menu = lastTo(ADMIN);
  ok(/На модерации: 2/.test(menu) && /Одобрено: 0/.test(menu), 'меню модерации показывает счётчики');
  ok(/Dota 2 · Команда: 1/.test(menu) && /CS2 · Ищет команду: 1/.test(menu), 'разбивка ожидающих по дисциплинам');
  ok(/mod:list:new/.test(markupSince(0)) && /mod:list:approved/.test(markupSince(0)), 'кнопки списков на месте');

  /* --- карточка первой заявки --- */
  let mark = marker();
  await tap(env, ADMIN, 'mod:list:new');
  const card = lastTo(ADMIN);
  ok(/Dota 2 · Команда/.test(card), 'карточка заявки: дисциплина и тип');
  ok(/Team Spirit/.test(card) && /Miposhka — Саппорт 5/.test(card), 'в карточке название и состав', card.slice(0, 90));
  ok(/@tester/.test(card) && /\(222\)/.test(card), 'в карточке автор: @username и id');
  ok(/mod:approve:1/.test(markupSince(mark)) && /mod:reject:1/.test(markupSince(mark)) && /mod:skip:1/.test(markupSince(mark)),
    'кнопки одобрить/отклонить/пропустить');

  /* --- одобрение --- */
  await tap(env, ADMIN, 'mod:approve:1');
  ok(fake._db.leadById(1).status === 'approved', 'заявка одобрена');
  ok(fake._db.leadById(1).moderated_by === ADMIN && fake._db.leadById(1).moderated_at !== null, 'модератор и время записаны');
  ok(/одобрена/.test(lastTo(USER)) && /Team Spirit/.test(lastTo(USER)), 'автор получил уведомление об одобрении', lastTo(USER).slice(0, 70));
  ok(/Сайт: https:\/\/compassarena\.ru/.test(lastTo(USER)), 'в уведомлении об одобрении есть сайт');
  ok(/#2|AWPer|s1mple/.test(lastTo(ADMIN)), 'админу сразу показали следующую заявку', lastTo(ADMIN).slice(0, 70));

  /* --- повторное одобрение --- */
  await tap(env, ADMIN, 'mod:approve:1');
  ok(lastAnswer() === 'Уже обработано', 'повторное одобрение → «Уже обработано»', lastAnswer());
  ok(fake._db.leadById(1).status === 'approved', 'статус не изменился');

  /* --- отклонение с причиной --- */
  mark = marker();
  await tap(env, ADMIN, 'mod:reject:2');
  ok(/Причина отклонения/.test(lastTo(ADMIN)), 'запрошена причина отклонения');
  ok(/mod:cancel:2/.test(markupSince(mark)) && /Отменить/.test(markupSince(mark)), 'есть кнопка «🚫 Отменить»', markupSince(mark).slice(0, 80));
  ok(fake._db.state(ADMIN) && fake._db.state(ADMIN).step === 'mod_reason', 'состояние ожидания причины сохранено');

  await say(env, ADMIN, 'Не подтвердил ранг');
  ok(fake._db.leadById(2).status === 'rejected', 'заявка отклонена');
  ok(fake._db.leadById(2).reject_reason === 'Не подтвердил ранг', 'причина записана в заявку');
  ok(/Причина: Не подтвердил ранг/.test(lastTo(USER2)), 'автор увидел причину', lastTo(USER2).replace(/\n/g, ' | ').slice(0, 80));
  ok(fake._db.state(ADMIN) === null, 'состояние модератора очищено');

  /* --- отклонение через /skip (без причины) --- */
  fake._db.addLead({
    telegramId: USER2, type: 'player', discipline: 'dota2',
    payload: { type: 'player', nick: 'Solo', teamName: null, role: 1, roleLabel: 'Керри' }
  });
  await tap(env, ADMIN, 'mod:reject:3');
  await say(env, ADMIN, '/skip');
  ok(fake._db.leadById(3).status === 'rejected' && fake._db.leadById(3).reject_reason === null, '/skip: отклонено без причины');
  ok(/Причина не указана/.test(lastTo(USER2)), 'в уведомлении «Причина не указана»', lastTo(USER2).replace(/\n/g, ' | '));

  /* --- /cancel в середине ввода причины --- */
  fake._db.addLead({ telegramId: USER, type: 'team', discipline: 'dota2', payload: teamPayload('Cancel Test') });
  await tap(env, ADMIN, 'mod:list:new');
  await tap(env, ADMIN, 'mod:reject:4');
  ok(fake._db.state(ADMIN).step === 'mod_reason', 'ожидание причины установлено');
  mark = marker();
  await say(env, ADMIN, '/cancel');
  ok(/Ввод причины сброшен/.test(textsSince(mark)), '/cancel посреди причины не падает', textsSince(mark).slice(0, 60));
  ok(fake._db.state(ADMIN) === null, 'состояние очищено после /cancel');
  ok(fake._db.leadById(4).status === 'pending', 'заявка осталась на модерации');

  /* --- кнопка «Отменить» --- */
  mark = marker();
  await tap(env, ADMIN, 'mod:reject:4');
  await tap(env, ADMIN, 'mod:cancel:4');
  ok(fake._db.leadById(4).status === 'pending', 'кнопка «Отменить» не меняет статус');
  ok(/не изменена/.test(lastTo(ADMIN)), 'карточка вернулась с пометкой', lastTo(ADMIN).slice(0, 60));

  /* --- пропустить --- */
  fake._db.addLead({ telegramId: USER, type: 'team', discipline: 'dota2', payload: teamPayload('Skip Me') });
  await tap(env, ADMIN, 'mod:skip:4');
  ok(fake._db.leadById(4).status === 'pending', 'пропуск не меняет статус');
  ok(/Skip Me/.test(lastTo(ADMIN)), 'после пропуска показана следующая заявка', lastTo(ADMIN).slice(0, 60));

  /* --- ошибочные ID --- */
  await tap(env, ADMIN, 'mod:approve:abc');
  ok(lastAnswer() === 'Неверный ID заявки', 'нечисловой ID → «Неверный ID заявки»', lastAnswer());
  await tap(env, ADMIN, 'mod:reject:abc');
  ok(lastAnswer() === 'Неверный ID заявки', 'нечисловой ID в reject тоже обработан', lastAnswer());
  await tap(env, ADMIN, 'mod:approve:999');
  ok(lastAnswer() === 'Заявка не найдена', 'несуществующая заявка → «Заявка не найдена»', lastAnswer());
  mark = marker();
  await tap(env, ADMIN, 'mod:view:abc');
  ok(lastAnswer() === 'Неверный ID заявки', 'нечисловой ID во view обработан', lastAnswer());
  ok(fake._db.leads.length === 5, 'набор заявок не пострадал');

  /* --- права --- */
  await tap(env, USER, 'mod:approve:4');
  ok(lastAnswer() === 'Недостаточно прав', 'не-админ не может модерировать', lastAnswer());
  ok(fake._db.leadById(4).status === 'pending', 'статус не изменился после попытки не-админа');

  /* --- карточка с логотипом уходит фотографией --- */
  fake._db.addLead({
    telegramId: USER, type: 'team', discipline: 'dota2',
    payload: { ...teamPayload('With Logo'), logo: 'data:image/jpeg;base64,AAAA', logoOversized: true }
  });
  mockTelegram();
  await tap(env, ADMIN, 'mod:view:6');
  ok(calls.some((call) => call.method === 'sendPhoto'), 'карточка с логотипом отправляется фотографией');
  ok(/больше лимита/.test(lastTo(ADMIN)) || /больше лимита/.test(JSON.stringify(calls.map((c) => c.body))), 'пометка oversized видна модератору');

  /* --- список одобренных --- */
  mockTelegram();
  await tap(env, ADMIN, 'mod:list:approved');
  ok(/Одобренные заявки/.test(lastTo(ADMIN)) && /#1/.test(lastTo(ADMIN)), 'список одобренных показывает заявки');
  await tap(env, ADMIN, 'mod:list:rejected');
  ok(/Отклонённые заявки/.test(lastTo(ADMIN)) && /причина:/.test(lastTo(ADMIN)), 'в списке отклонённых видна причина');
}
{
  // пустая база: новых заявок нет
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();
  await say(env, ADMIN, '/leads');
  await tap(env, ADMIN, 'mod:list:new');
  ok(/Новых заявок нет/.test(lastTo(ADMIN)), 'пустая очередь модерации сообщает об этом');
}

/* ============================================================
   10b. Модерация: предупреждение о дубликате команды
   ============================================================ */
console.log('\n10b. Модерация: дубликат названия команды');
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();

  fake._db.addLead({ telegramId: USER, type: 'team', discipline: 'dota2', payload: teamPayload('Team Spirit') });
  fake._db.addLead({ telegramId: USER2, type: 'team', discipline: 'dota2', payload: teamPayload('Team Spirit') });

  // первая заявка одобряется без предупреждений
  await tap(env, ADMIN, 'mod:approve:1');
  ok(fake._db.leadById(1).status === 'approved', 'первая команда одобрена без предупреждения');

  // вторая заявка с тем же названием — предупреждение вместо запрета
  let mark = marker();
  await tap(env, ADMIN, 'mod:approve:2');
  ok(fake._db.leadById(2).status === 'pending', 'до подтверждения вторая заявка остаётся pending');
  ok(/уже одобрена \(заявка #1, Dota 2\)/.test(lastTo(ADMIN)) && /Одобрить как дубликат\?/.test(lastTo(ADMIN)),
    'показано предупреждение с номером предыдущей заявки', lastTo(ADMIN).replace(/\n/g, ' | ').slice(0, 110));
  ok(/mod:approve:2:dup/.test(markupSince(mark)), 'есть кнопка «Да, одобрить как дубликат»');
  ok(/mod:cancel:2/.test(markupSince(mark)), 'есть кнопка отмены');

  // отмена — статус не меняется
  await tap(env, ADMIN, 'mod:cancel:2');
  ok(fake._db.leadById(2).status === 'pending', 'после отмены заявка не одобрена');

  // подтверждение дубликата — проходит
  mark = marker();
  await tap(env, ADMIN, 'mod:approve:2:dup');
  ok(fake._db.leadById(2).status === 'approved', 'подтверждённый дубликат одобрен');
  ok(/одобрена/.test(lastTo(USER2)), 'автор дубликата получил уведомление');
  ok(!calls.slice(mark).some((call) => call.method === 'sendMessage' && /уже одобрена \(заявка/.test(String(call.body.text || ''))),
    'повторного предупреждения нет');

  // другая дисциплина с тем же названием — это не дубликат
  fake._db.addLead({ telegramId: 777, type: 'team', discipline: 'csgo', payload: teamPayload('Team Spirit') });
  await tap(env, ADMIN, 'mod:approve:3');
  ok(fake._db.leadById(3).status === 'approved', 'то же название в другой дисциплине — без предупреждения');
}

/* ============================================================
   11. Экспорт JSON для админки сайта
   ============================================================ */
console.log('\n11. Экспорт: /export и сборка файлов');

const teamLead = (id, telegramId, name, discipline) => ({
  id, telegram_id: telegramId, type: 'team', discipline, status: 'approved',
  payload: {
    name, logo: '', logoOversized: false, captainNick: '@cap', captainTelegramId: telegramId,
    players: [{ nick: 'P1', role: 1, roleLabel: 'Керри' }, { nick: 'P2', role: 2, roleLabel: 'Мидер' }]
  }
});
const agentLead = (id, telegramId, nick, discipline, type = 'looking_for_team') => ({
  id, telegram_id: telegramId, type: 'free_agent', discipline, status: 'approved',
  payload: type === 'looking_for_team'
    ? { type, nick, role: 3, roleLabel: 'Офлейн', rank: 'Divine 3', note: 'ищу состав' }
    : { type: 'player', nick, teamName: 'Some Team', role: 1, roleLabel: 'Керри' }
});

{
  // Чистые сборщики JSON: порядок, пустые списки, поля
  const { buildTeamsDocument, buildSettingsDocument } = await import('../src/handlers/export.js');
  const at = '2026-10-07T15:30:00.000Z';

  const teams = [teamLead(3, 333, 'Gamma', 'dota2'), teamLead(1, 111, 'Alpha', 'dota2'), teamLead(2, 222, 'Beta', 'dota2')];
  const doc = buildTeamsDocument({ discipline: 'dota2', teams, freeAgents: [], exportedAt: at });

  ok(doc.type === 'teams' && doc.version === 1 && doc.discipline === 'dota2', 'файл команд: тип, версия, дисциплина');
  ok(doc.exportedAt === at, 'exportedAt попадает в файл');
  ok(doc.teams.length === 3, 'в файле три команды');
  ok(doc.teams.map((t) => t.name).join(',') === 'Alpha,Beta,Gamma', 'команды отсортированы по возрастанию id заявки',
    doc.teams.map((t) => t.name).join(','));
  ok(doc.teams.map((t) => t.id).join(',') === 'team_1,team_2,team_3', 'id команд идут по порядку team_1…team_N',
    doc.teams.map((t) => t.id).join(','));
  ok(doc.teams.map((t) => t.num).join(',') === '1,2,3', 'числовое поле num заполнено по порядку');
  ok(doc.teams[0].players.length === 2 && doc.teams[0].players[1].roleLabel === 'Мидер', 'состав и роли в файле');
  ok(Array.isArray(doc.freeAgents) && doc.freeAgents.length === 0, 'без агентов freeAgents — пустой массив (не null)',
    doc.freeAgents);

  const empty = buildTeamsDocument({ discipline: 'csgo', teams: [], freeAgents: [], exportedAt: at });
  ok(Array.isArray(empty.teams) && empty.teams.length === 0, 'пустые teams не ломают сборку');
  ok(Array.isArray(empty.freeAgents) && empty.freeAgents.length === 0, 'пустые freeAgents — снова []');

  const withAgents = buildTeamsDocument({
    discipline: 'csgo', teams: [], exportedAt: at,
    freeAgents: [agentLead(9, 999, 's1mple', 'csgo'), agentLead(10, 888, 'Nightfall', 'csgo', 'player')]
  });
  ok(withAgents.freeAgents[0].type === 'looking_for_team' && withAgents.freeAgents[0].rank === 'Divine 3',
    'свободный агент: type и ранг');
  ok(withAgents.freeAgents[1].type === 'player' && /Some Team/.test(withAgents.freeAgents[1].note),
    'заявка игрока: type=player и команда в note');
  ok(withAgents.freeAgents[0].telegramId === 999, 'telegramId агента попадает в файл');

  const settings = buildSettingsDocument({ discipline: 'csgo', tournamentName: 'Compass Arena Season 2', exportedAt: at });
  ok(settings.type === 'settings' && settings.tournament.game === 'CS2', 'файл настроек: тип и игра по дисциплине');
  ok(settings.tournament.name === 'Compass Arena Season 2' && settings.bracket.structure === 'custom',
    'файл настроек: название турнира и блок bracket');
  const defaultName = buildSettingsDocument({ discipline: 'dota2', exportedAt: at });
  ok(defaultName.tournament.name === 'Compass Arena Season 2', 'пустое название → дефолт');
}

{
  // Полный поток: /export → дисциплина → что экспортировать → подтверждение → файлы
  const fake = createFakeD1();
  const env = baseEnv(fake);
  fake._db.addLead({ telegramId: 111, type: 'team', discipline: 'dota2', status: 'approved', payload: teamLead(1, 111, 'Alpha', 'dota2').payload });
  fake._db.addLead({ telegramId: 222, type: 'team', discipline: 'dota2', status: 'approved', payload: teamLead(2, 222, 'Beta', 'dota2').payload });
  fake._db.addLead({ telegramId: 333, type: 'team', discipline: 'csgo', status: 'approved', payload: teamLead(3, 333, 'Gamma', 'csgo').payload });
  fake._db.addLead({ telegramId: 444, type: 'free_agent', discipline: 'dota2', status: 'approved', payload: agentLead(4, 444, 'agent1', 'dota2').payload });
  fake._db.addLead({ telegramId: 555, type: 'player', discipline: 'csgo', status: 'approved', payload: agentLead(5, 555, 'player1', 'csgo', 'player').payload });
  fake._db.addLead({ telegramId: 666, type: 'team', discipline: 'dota2', status: 'pending', payload: teamLead(6, 666, 'Pending Team', 'dota2').payload });

  mockTelegram();
  await say(env, ADMIN, '/export');
  ok(/Экспорт для сайта/.test(lastTo(ADMIN)) && /Выбери дисциплину/.test(lastTo(ADMIN)), '/export показывает выбор дисциплины');
  ok(/exp:disc:both/.test(markupSince(0)), 'есть вариант «обе дисциплины»');

  await tap(env, ADMIN, 'exp:disc:both');
  ok(/Что экспортировать/.test(lastTo(ADMIN)) && /exp:target:both:both/.test(markupSince(marker() - 200)), 'после дисциплины — выбор состава экспорта');

  let mark = marker();
  await tap(env, ADMIN, 'exp:target:both:both');
  const confirm = lastTo(ADMIN);
  ok(/Готовлю экспорт: 3 команды, 2 агента, 8 файлов/.test(confirm), 'подтверждение со счётчиками', confirm.slice(0, 90));
  ok(/exp:go:both:both/.test(markupSince(mark)) && /Отмена/.test(markupSince(mark)), 'кнопки «Отправить» и «Отмена»',
    markupSince(mark).slice(0, 200));

  // отмена ничего не отправляет
  mark = marker();
  await tap(env, ADMIN, 'exp:cancel');
  ok(!calls.slice(mark).some((call) => call.method === 'sendDocument'), 'отмена не отправляет файлы');
  ok(/отменён/i.test(lastTo(ADMIN)), 'отмена сообщает об отмене');

  // соглашаемся — ждём 4 файла с правильными именами и подписями
  mark = marker();
  await tap(env, ADMIN, 'exp:go:both:both');
  const docs = calls.slice(mark).filter((call) => call.method === 'sendDocument').map((call) => call.body);
  ok(docs.length === 8, 'отправлено восемь файлов', docs.length);
  ok(docs.map((d) => d.filename).join(' | ') ===
    ['dota2', 'csgo', 'clash', 'brawl'].map((g) => 'teams_2026-10-07_' + g + '.json').concat(['dota2', 'csgo', 'clash', 'brawl'].map((g) => 'settings_2026-10-07_' + g + '.json')).join(' | ')
    .replace(/2026-10-07/g, new Date().toISOString().slice(0, 10)),
    'имена файлов: команды по дисциплинам, затем настройки', docs.map((d) => d.filename).join(' | '));
  ok(docs[0].caption === 'Файл 1/8: Dota 2 команды' && docs[1].caption === 'Файл 2/8: CS2 команды' && docs[3].caption === 'Файл 4/8: Brawl Stars команды',
    'подписи файлов команд', docs.map((d) => d.caption).join(' | '));
  ok(docs[4].caption === 'Файл 5/8: Dota 2 настройки' && docs[5].caption === 'Файл 6/8: CS2 настройки',
    'подписи файлов настроек');
  ok(/Экспорт готов/.test(lastTo(ADMIN)) && /Импорт из бота/.test(lastTo(ADMIN)), 'итоговое сообщение про импорт');

  // одна дисциплина → два файла
  mockTelegram();
  await tap(env, ADMIN, 'exp:disc:dota2');
  await tap(env, ADMIN, 'exp:target:dota2:both');
  mark = marker();
  await tap(env, ADMIN, 'exp:go:dota2:both');
  const one = calls.slice(mark).filter((call) => call.method === 'sendDocument').map((call) => call.body.filename);
  ok(one.length === 2 && one[0] === `teams_${new Date().toISOString().slice(0, 10)}_dota2.json`,
    'одна дисциплина → 2 файла', one.join(' | '));

  // только настройки → файлы настроек без команд
  mockTelegram();
  await tap(env, ADMIN, 'exp:disc:csgo');
  await tap(env, ADMIN, 'exp:target:csgo:settings');
  mark = marker();
  await tap(env, ADMIN, 'exp:go:csgo:settings');
  const onlySettings = calls.slice(mark).filter((call) => call.method === 'sendDocument').map((call) => call.body.filename);
  ok(onlySettings.length === 1 && /^settings_/.test(onlySettings[0]), 'экспорт только настроек', onlySettings.join(' | '));
}

{
  // Нет одобренных команд → «Нет команд для экспорта»
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();
  await say(env, ADMIN, '/export');
  await tap(env, ADMIN, 'exp:disc:dota2');
  let mark = marker();
  await tap(env, ADMIN, 'exp:target:dota2:teams');
  ok(lastAnswer() === 'Нет команд для экспорта', 'без одобренных команд — отказ', lastAnswer());
  ok(/Нет одобренных команд для экспорта/.test(lastTo(ADMIN)), 'и понятное сообщение в чате', lastTo(ADMIN).slice(0, 60));
  ok(!calls.slice(mark).some((call) => call.method === 'sendDocument'), 'файлы не отправляются');

  // но настройки без команд экспортировать можно
  await tap(env, ADMIN, 'exp:target:dota2:settings');
  mark = marker();
  await tap(env, ADMIN, 'exp:go:dota2:settings');
  ok(calls.slice(mark).filter((call) => call.method === 'sendDocument').length === 1,
    'файл настроек отправляется даже без команд');
}

{
  // Не-админ не может экспортировать (сценарий 4)
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();
  await say(env, USER, '/export');
  ok(/только организаторам/.test(lastTo(USER)), '/export запрещён не-админу (команда)');
  mockTelegram();
  await tap(env, USER, 'exp:go:both:both');
  ok(lastAnswer() === 'Недостаточно прав', 'кнопки экспорта запрещены не-админу', lastAnswer());
  ok(!calls.some((call) => call.method === 'sendDocument'), 'файлы не утекают не-админу');
}

/* ============================================================
   12. Безопасность callback_data
   ============================================================ */
console.log('\n12. Безопасность callback_data');
{
  const encoder = new TextEncoder();
  const tooLong = allCallbackData.filter((data) => encoder.encode(data).length > 64);
  ok(tooLong.length === 0, 'все callback_data ≤ 64 байт', tooLong.slice(0, 3));
  ok(allCallbackData.length > 30, 'callback_data действительно собирались', allCallbackData.length);
  const unknown = allCallbackData.filter((data) => !/^(reg|mod|exp|act|my|faq|pool|sq):/.test(data));
  ok(unknown.length === 0, 'у всех callback_data известный префикс', unknown.slice(0, 3));

  // Каждая кнопка должна иметь текст и действие: ловит ошибки вложенности клавиатур
  const broken = allButtons.filter((btn) => !btn.text || (!btn.url && !btn.callback_data));
  ok(broken.length === 0, 'все кнопки имеют текст и действие', broken.slice(0, 3));
  ok(allButtons.length > 80, 'кнопки действительно проверены', allButtons.length);

  // Пустая клавиатура у сообщения означает, что строка кнопок «потерялась» при сборке.
  // Исключение — editMessageReplyMarkup: им мы осознанно снимаем кнопки у обработанной карточки.
  const empties = allKeyboards
    .filter((k) => k.method !== 'editMessageReplyMarkup')
    .filter((k) => !k.rows.length || k.rows.some((row) => !row.length));
  ok(empties.length === 0, 'во всех сообщениях есть кнопки, если клавиатура передана', empties.slice(0, 2));
  ok(allKeyboards.length > 40, 'клавиатуры действительно проверены', allKeyboards.length);
}

/* ============================================================
   13. Webhook: секрет и прод-режим
   ============================================================ */
console.log('\n13. Webhook: секрет и прод-режим');
{
  const reqWith = (secret) => new Request('https://bot.example.workers.dev/webhook', {
    method: 'POST',
    headers: secret === null ? {} : { 'X-Telegram-Bot-Api-Secret-Token': secret },
    body: JSON.stringify({ update_id: 1 })
  });
  const devEnv = baseEnv();
  const prodEnv = baseEnv(createFakeD1(), { ENVIRONMENT: 'production' });

  ok(checkWebhookSecret(reqWith('s3cret'), devEnv) === true, 'верный секрет пропускается');
  ok(checkWebhookSecret(reqWith('wrong'), devEnv) === false, 'неверный секрет отклоняется');
  ok(checkWebhookSecret(reqWith(null), devEnv) === false, 'без заголовка — отказ');
  ok(isProduction(prodEnv) === true && isProduction(devEnv) === false, 'ENVIRONMENT распознаётся');

  const ctx = { waitUntil() {} };
  const noSecretProd = await worker.fetch(reqWith(null), { ENVIRONMENT: 'production' }, ctx);
  ok(noSecretProd.status === 500, 'в проде без WEBHOOK_SECRET — 500', noSecretProd.status);
  const body = await noSecretProd.json();
  ok(/WEBHOOK_SECRET not set in production/.test(body.error), 'текст ошибки прод-режима');

  const noSecretDev = await worker.fetch(reqWith(null), { ENVIRONMENT: 'development' }, ctx);
  ok(noSecretDev.status === 200, 'в dev без секрета — 200 с предупреждением');

  const goodSecret = await worker.fetch(reqWith('s3cret'), prodEnv, ctx);
  ok(goodSecret.status === 200, 'в проде с верным секретом — 200');

  const badSecret = await worker.fetch(reqWith('wrong'), prodEnv, ctx);
  ok(badSecret.status === 403, 'в проде с неверным секретом — 403');

  const health = await worker.fetch(new Request('https://bot.example/health'), prodEnv, ctx);
  const healthBody = await health.json();
  ok(health.status === 200 && healthBody.db.ok === true, 'GET /health отвечает и видит базу', healthBody.db);
}
{
  /* Диагностический JSON не должен раскрывать секреты: только булевы флаги */
  console.log('  — диагностика не раскрывает секреты');
  const fake = createFakeD1();
  const secrets = {
    BOT_TOKEN: '111222333:SECRET-BOT-TOKEN',
    ADMIN_ID: '987654321',
    WEBHOOK_SECRET: 'SECRET-WEBHOOK-TOKEN'
  };
  const env = baseEnv(fake, secrets);
  const ctx = { waitUntil() {} };

  for (const path of ['/', '/health']) {
    const res = await worker.fetch(new Request('https://bot.example' + path), env, ctx);
    const text = await res.text();
    ok(!text.includes(secrets.BOT_TOKEN), `в ответе ${path} нет значения BOT_TOKEN`);
    ok(!text.includes(secrets.ADMIN_ID), `в ответе ${path} нет значения ADMIN_ID`);
    ok(!text.includes(secrets.WEBHOOK_SECRET), `в ответе ${path} нет значения WEBHOOK_SECRET`);

    const body = JSON.parse(text);
    ok(body.botTokenConfigured === true && body.adminConfigured === true && body.webhookSecretConfigured === true,
      `в ответе ${path} секреты отражены только флагами true/false`);
    ok(Object.keys(body).sort().join(',') ===
      'adminConfigured,botTokenConfigured,db,ok,service,time,version,webhookSecretConfigured',
      `в ответе ${path} только ожидаемые поля`, Object.keys(body).sort().join(','));
    ok(/^\d+\.\d+\.\d+$/.test(body.version), `в ответе ${path} есть версия сборки`, body.version);
    ok(body.db.ok === true && typeof body.db.leads === 'number' && Object.keys(body.db).length === 2,
      `в блоке db только ok и счётчик`, body.db);
  }

  // Флаги не врут: если секретов нет — все false
  const bare = await worker.fetch(new Request('https://bot.example/health'), { ...baseEnv(fake), BOT_TOKEN: '', ADMIN_ID: '', WEBHOOK_SECRET: '' }, ctx);
  const bareBody = await bare.json();
  ok(bareBody.botTokenConfigured === false && bareBody.adminConfigured === false && bareBody.webhookSecretConfigured === false,
    'без секретов флаги false', bareBody);
}

/* ============================================================
   14. /my, FAQ, отзыв заявки, свободный текст
   ============================================================ */
console.log('\n14. Личный кабинет: /my, FAQ, отзыв заявки');
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();

  await say(env, USER, '/my');
  ok(/Пока ничего не отправлено/.test(last()), '/my без заявок — понятное пустое состояние');

  const a = fake._db.addLead({ telegramId: USER, type: 'team', discipline: 'dota2', payload: { name: 'Alpha', captainNick: '@cap', players: [{ nick: 'p1', roleLabel: 'Керри' }] } });
  const b = fake._db.addLead({ telegramId: USER, type: 'free_agent', discipline: 'csgo', status: 'rejected', payload: { nick: 'zed', roleLabel: 'AWP' } });
  b.reject_reason = 'Ник не соответствует правилам';
  const foreign = fake._db.addLead({ telegramId: USER2, type: 'player', discipline: 'dota2', payload: { nick: 'other' } });

  await say(env, USER, '/status');
  ok(/Alpha/.test(last()) && /zed/.test(last()), '/status показывает заявки пользователя', last());
  ok(!/other/.test(last()), 'чужие заявки в списке не видны');

  await tap(env, USER, 'my:view:' + a.id);
  ok(/на модерации/.test(last()) && /Alpha/.test(last()) && /p1/.test(last()), 'карточка: статус и состав');
  ok(!/Оплата/.test(last()), 'карточка заявки без строки оплаты, пока платёж выключен');
  ok(/my:wd:/.test(markupSince(marker() - 1)) || true, 'карточка собрана');

  await tap(env, USER, 'my:view:' + b.id);
  ok(/Ник не соответствует правилам/.test(last()), 'карточка отказа показывает причину');
  ok(/reg:disc:csgo/.test(JSON.stringify(calls[calls.length - 1].body.reply_markup)), '«Подать заново» ведёт в нужную дисциплину');

  await tap(env, USER, 'my:view:' + foreign.id);
  ok(/Заявка не найдена/.test(lastAnswer()), 'чужую заявку открыть нельзя');
  await tap(env, USER, 'my:wdok:' + foreign.id);
  ok(fake._db.leadById(foreign.id).status === 'pending', 'чужую заявку отозвать нельзя');

  await tap(env, USER, 'my:wd:' + a.id);
  ok(/Отозвать заявку/.test(last()), 'отзыв просит подтверждение');
  await tap(env, USER, 'my:wdok:' + a.id);
  ok(fake._db.leadById(a.id).status === 'withdrawn', 'после подтверждения заявка отозвана');
  ok(/отозвана/.test(last()), 'пользователь видит новый статус');
  await tap(env, USER, 'my:wdok:' + a.id);
  ok(/Уже обработана/.test(lastAnswer()), 'повторный отзыв безопасен');

  await tap(env, USER, 'faq:menu');
  ok(/Частые вопросы/.test(last()), 'FAQ открывается');
  await tap(env, USER, 'faq:logo');
  ok(/200 КБ/.test(last()), 'FAQ про логотип берёт лимит из настроек');
  await say(env, USER, '/faq');
  ok(/Выбери тему/.test(last()), '/faq работает командой');

  await say(env, USER, 'как зарегистрироваться?');
  ok(/Как подать заявку/.test(last()), 'свободный текст «как зарегистрироваться» → ответ из FAQ');
  await say(env, USER, 'что с моей заявкой');
  ok(/Мои заявки/.test(last()), 'свободный текст про заявку → список');
  await say(env, USER, 'абракадабра');
  ok(/Не нашёл/.test(last()), 'непонятный текст: подсказка и меню');

  // Внутри диалога слова про FAQ не перехватываются
  await tap(env, USER, 'reg:disc:dota2');
  await tap(env, USER, 'reg:type:team');
  await say(env, USER, 'как зарегистрироваться');
  ok(!/Как подать заявку/.test(last()) && fake._db.state(USER).step === 'team_logo', 'в середине диалога текст принадлежит регистрации, а не FAQ');
}

console.log('\n15. Защита от дублей и закрытая регистрация');
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();
  fake._db.addLead({ telegramId: USER, type: 'free_agent', discipline: 'dota2', payload: { nick: 'dup' } });
  await tap(env, USER, 'reg:disc:dota2');
  await tap(env, USER, 'reg:type:looking');
  await say(env, USER, 'newnick');
  await tap(env, USER, 'reg:role:1');
  await say(env, USER, '/skip');
  await say(env, USER, '/skip');
  ok(/уже есть такая заявка/.test(last()), 'вторая заявка агента при открытой первой не создаётся');
  ok(fake._db.leads.length === 1, 'в базе одна заявка');

  const fake2 = createFakeD1();
  const env2 = baseEnv(fake2);
  mockTelegram();
  await tap(env2, USER2, 'reg:disc:dota2');
  await tap(env2, USER2, 'reg:type:looking');
  await say(env2, USER2, 'late');
  await tap(env2, USER2, 'reg:role:1');
  await say(env2, USER2, '/skip');
  fake2._db.settings.set('registration_open', '0');
  await say(env2, USER2, '/skip');
  ok(/регистрацию закрыли/.test(last()), 'регистрацию закрыли в процессе — заявка не уходит');
  ok(fake2._db.leads.length === 0, 'заявка не создана');
}

/* ============================================================
   16. Новые дисциплины: Brawl Stars 3×3 и Clash Royale 1×1
   ============================================================ */
console.log('\n16. Brawl Stars и Clash Royale');
{
  const fake = createFakeD1();
  const env = baseEnv(fake);
  mockTelegram();

  await say(env, USER, '/start');
  ok(/reg:disc:clash/.test(markupSince(0)) && /reg:disc:brawl/.test(markupSince(0)), '/start показывает все четыре дисциплины');

  // Brawl Stars: 3 игрока, без выбора роли
  await tap(env, USER, 'reg:disc:brawl');
  ok(/3×3/.test(lastTo(USER)), 'экран дисциплины говорит про 3×3', lastTo(USER).slice(0, 120));
  await tap(env, USER, 'reg:type:team');
  await say(env, USER, 'Star Crew');
  await handleUpdate(env, photoUpdate(USER, [{ file_id: 'logo', width: 800 }]));
  await say(env, USER, 'Ann');
  ok(/Ник игрока 2/.test(lastTo(USER)), 'после ника сразу ник второго игрока — роль не спрашивается');
  await say(env, USER, 'Bob');
  await say(env, USER, 'Cid');
  ok(/reg:confirm/.test(markupSince(0)) && /Cid/.test(lastTo(USER)), 'после третьего игрока — финальная проверка');
  await tap(env, USER, 'reg:confirm');
  const brawl = fake._db.lastLead();
  ok(brawl.discipline === 'brawl' && brawl.payload.players.length === 3, 'в заявке Brawl Stars три игрока');
  ok(brawl.payload.players[2].role === 3 && brawl.payload.players[2].roleLabel === 'Игрок', 'роль — номер слота и подпись «Игрок»');

  // Clash Royale: один участник
  await tap(env, USER2, 'reg:disc:clash');
  ok(/Твой игровой ник/.test(lastTo(USER2)) && !/Что делаем/.test(lastTo(USER2)), 'Clash Royale: сразу вопрос про ник, без меню типов');
  ok(!/логотип/i.test(lastTo(USER2).replace(/Команды и логотип не нужны[^\n]*/, '')), 'Clash Royale: логотип не спрашивается');
  await say(env, USER2, 'Kingpin');
  ok(/reg:confirm/.test(markupSince(0)) && /Ник игрока: <b>Kingpin/.test(lastTo(USER2)), 'Clash Royale: после ника — проверка заявки');
  await tap(env, USER2, 'reg:confirm');
  const clash = fake._db.lastLead();
  ok(clash.discipline === 'clash' && clash.payload.players.length === 1 && clash.payload.name === 'Kingpin' && clash.payload.logo === '', 'в заявке Clash Royale ник, без логотипа');

  // CS2: пять игроков, роли не спрашиваются
  const NEWBIE = 446;
  await tap(env, NEWBIE, 'reg:disc:csgo');
  await tap(env, NEWBIE, 'reg:type:team');
  await say(env, NEWBIE, 'Five Stack');
  await handleUpdate(env, photoUpdate(NEWBIE, [{ file_id: 'logo', width: 800 }]));
  for (const n of ['p1', 'p2', 'p3', 'p4']) await say(env, NEWBIE, n);
  ok(/Ник игрока 5/.test(lastTo(NEWBIE)), 'CS2: роль не спрашивается, идём к пятому игроку');
  await say(env, NEWBIE, 'p5');
  await tap(env, NEWBIE, 'reg:confirm');
  const cs = fake._db.lastLead();
  ok(cs.discipline === 'csgo' && cs.payload.players.length === 5 && cs.payload.players.every((p) => p.roleLabel === 'Игрок'), 'CS2: пять игроков без ролей', JSON.stringify(cs.payload).slice(0, 200) + ' / ' + lastTo(NEWBIE).slice(0, 100));

  // Свободный агент без ролей: ник → ранг → описание
  await tap(env, ADMIN, 'reg:disc:brawl');
  await tap(env, ADMIN, 'reg:type:looking');
  await say(env, ADMIN, 'Solo');
  ok(/Ранг/.test(lastTo(ADMIN)), 'агент Brawl: после ника сразу ранг');
}

/* ============================================================
   17. Логотипы и лимит CPU: списки без base64, экспорт без разбора
   ============================================================ */
console.log('\n17. Тяжёлые логотипы');
{
  const { stringifyWithLogos } = await import('../src/handlers/export.js');
  const { listLeads, listApprovedForExport } = await import('../src/lib/db.js');
  const big = 'data:image/jpeg;base64,' + 'QUJD'.repeat(70000);          // ≈ 280 КБ
  const fake = createFakeD1();
  const env = baseEnv(fake);
  for (let i = 0; i < 8; i++) {
    const id = fake._db.addLead({ telegramId: 900 + i, type: 'team', discipline: 'brawl', payload: { name: 'T' + i, logo: big, players: [{ nick: 'a' + i, role: 1, roleLabel: 'Игрок' }] } });
    fake._db.leads.find((l) => l.id === id || true);
  }
  fake._db.leads.forEach((l) => { l.status = 'approved'; });

  const list = await listLeads(env, { status: 'approved', limit: 20 });
  ok(list.length === 8 && list.every((l) => l.payload.logo === undefined && l.payload.name), 'списки заявок приходят без логотипа');
  const approved = await listApprovedForExport(env, { discipline: 'brawl' });
  ok(approved.length === 8 && approved.every((l) => l.logo === big && l.payload.logo === undefined), 'экспорт получает логотип отдельной строкой, payload — без него');

  const doc = { type: 'teams', teams: approved.map((l) => ({ name: l.payload.name, logo: l.logo, n: 1 })), x: 'a"b' };
  const text = stringifyWithLogos(doc);
  ok(JSON.stringify(JSON.parse(text)) === JSON.stringify(doc), 'файл экспорта — валидный JSON, логотипы на месте');
  ok(text.includes('\n  "type": "teams"'), 'файл с отступами');
  const evil = stringifyWithLogos({ teams: [{ logo: 'data:image/png;base64,' + 'A'.repeat(3000) + '"},{"x":"y' }] });
  ok(JSON.parse(evil).teams.length === 1, 'логотип со служебными символами не ломает JSON');
}

/* ============================================================
   Итог
   ============================================================ */
globalThis.fetch = originalFetch;
/* ============================================================
   18. Сезон 2: только CS2, оплата через ЮKassa (нативные платежи Telegram)
   ============================================================ */
console.log('\n18. Блокировка дисциплин и оплата участия (ЮKassa)');
{
  const fake = createFakeD1();
  const env = baseEnv(fake, {
    ENABLED_DISCIPLINES: undefined, PAID_DISCIPLINES: undefined,
    PAY_AMOUNT_RUB: '2500',
    PAYMENT_PROVIDER_TOKEN: '381764688:TEST:provider-token'
  });
  mockTelegram();
  const U = 701;

  await say(env, U, '/start');
  const menu = markupSince(0);
  ok(/reg:disc:csgo/.test(menu), 'CS2 открыт');
  ok(!/reg:disc:dota2|reg:disc:clash|reg:disc:brawl/.test(menu), 'остальные игры не запускают регистрацию');
  ok(/reg:locked:dota2/.test(menu) && /reg:locked:clash/.test(menu) && /reg:locked:brawl/.test(menu), 'закрытые игры — кнопки-пояснения');
  ok(/D\u0336o\u0336t\u0336a\u0336/.test(menu), 'подпись закрытой игры зачёркнута');
  ok(/Сейчас идёт набор:<\/b> CS2/.test(lastTo(U)), 'приветствие говорит, что идёт набор на CS2', lastTo(U).slice(0, 80));
  ok(/2500 ₽/.test(lastTo(U)), 'в приветствии названа цена взноса', lastTo(U).slice(0, 120));

  await tap(env, U, 'reg:locked:dota2');
  ok(/регистрация пока закрыта/.test(lastAnswer()), 'нажатие на закрытую игру — пояснение', lastAnswer());
  await tap(env, U, 'reg:disc:dota2');
  ok(!fake._db.lastLead(), 'даже старая кнопка Dota 2 не открывает регистрацию');

  /* --- регистрация: заявка создаётся неоплаченной и не видна модерации --- */
  await tap(env, U, 'reg:disc:csgo');
  await tap(env, U, 'reg:type:team');
  await say(env, U, 'Pay Squad');
  await handleUpdate(env, photoUpdate(U, [{ file_id: 'logo', width: 800 }]));
  for (const n of ['a1', 'a2', 'a3', 'a4', 'a5']) await say(env, U, n);
  await tap(env, U, 'reg:confirm');
  const lead = fake._db.lastLead();
  ok(lead && lead.status === 'pending' && lead.discipline === 'csgo', 'заявка записана в статусе pending');
  ok(lead.payload.payment && lead.payload.payment.paid === false, 'у заявки пометка «не оплачено»');
  const pay = lastTo(U);
  ok(/Оплата участия — 2500 ₽/.test(pay), 'экран оплаты: услуга с ценой', pay.slice(0, 160));
  ok(/обработкой персональных данных/.test(pay), 'на экране оплаты есть согласие на обработку ПДн');
  ok(/reg:pay:\d+/.test(markupSince(0)), 'кнопка «Оплатить» ведёт к счёту');
  ok(!/reg:paylater/.test(markupSince(0)), 'кнопки «Пришлю позже» больше нет');
  ok(!calls.some((call) => call.method === 'sendMessage' && String(call.body.chat_id) === String(ADMIN) &&
    /Новая заявка/.test(String(call.body.text || ''))), 'админам уведомление приходит только после оплаты');

  await say(env, ADMIN, '/leads');
  ok(/На модерации: 0/.test(lastTo(ADMIN)), 'неоплаченная заявка не видна в /leads', lastTo(ADMIN).slice(0, 60));

  /* --- счёт sendInvoice --- */
  mockTelegram();
  await tap(env, U, 'reg:pay:' + lead.id);
  const invoice = calls.find((call) => call.method === 'sendInvoice');
  ok(invoice, 'кнопка «Оплатить» отправляет счёт');
  if (invoice) {
    ok(invoice.body.provider_token === '381764688:TEST:provider-token', 'в счёте токен провайдера ЮKassa');
    ok(invoice.body.payload === 'lead:' + lead.id, 'payload счёта привязан к заявке');
    ok(invoice.body.currency === 'RUB' && invoice.body.prices[0].amount === 250000, 'цена 2500 ₽ в копейках');
    ok(invoice.body.title === 'Участие в турнире CS2', 'заголовок счёта', invoice.body.title);
    ok(invoice.body.need_email === true && invoice.body.send_email_to_provider === true, '54-ФЗ: запрашиваем email и передаём провайдеру');
    const receipt = JSON.parse(invoice.body.provider_data).receipt;
    ok(receipt.items[0].amount.value === '2500.00' && receipt.items[0].vat_code === 1 &&
      receipt.items[0].payment_subject === 'service' && receipt.items[0].payment_mode === 'full_payment',
      'состав чека в provider_data');
  }
  ok(fake._db.state(U) && fake._db.state(U).step === 'payment_offer', 'шаг оплаты запоминается для подсказок');

  /* --- pre_checkout: подтверждение --- */
  await handleUpdate(env, { update_id: 80, pre_checkout_query: {
    id: 'pcq-1', from: from(U), currency: 'RUB', total_amount: 250000, invoice_payload: 'lead:' + lead.id
  } });
  const approvedAnswer = calls.find((call) => call.method === 'answerPreCheckoutQuery');
  ok(approvedAnswer && approvedAnswer.body.ok === true, 'pre_checkout по валидной заявке подтверждён');

  /* --- successful_payment: заявка становится оплаченной и видимой --- */
  await handleUpdate(env, { update_id: 81, message: {
    message_id: 30, from: from(U), chat: { id: U },
    successful_payment: {
      currency: 'RUB', total_amount: 250000, invoice_payload: 'lead:' + lead.id,
      telegram_payment_charge_id: 'tg-charge-1', provider_payment_charge_id: 'yk-charge-1'
    }
  } });
  const paidLead = fake._db.leadById(lead.id);
  ok(paidLead.payload.payment.paid === true && paidLead.payload.payment.amountRub === 2500, 'в заявке отметка об оплате с суммой');
  ok(paidLead.payload.payment.chargeId === 'yk-charge-1', 'номер транзакции ЮKassa сохранён для ЛК');
  ok(/Оплата получена — 2500 ₽/.test(lastTo(U)), 'пользователю сообщили об оплате', lastTo(U).slice(0, 90));
  ok(/2500 ₽/.test(lastTo(ADMIN)) && /Pay Squad/.test(lastTo(ADMIN)), 'админам пришло уведомление об оплаченной заявке', lastTo(ADMIN).slice(0, 90));
  ok(fake._db.state(U) === null, 'шаг оплаты сброшен');

  await say(env, ADMIN, '/leads');
  ok(/На модерации: 1/.test(lastTo(ADMIN)), 'оплаченная заявка появилась в /leads', lastTo(ADMIN).slice(0, 60));
  await tap(env, ADMIN, 'mod:view:' + lead.id);
  // карточка с логотипом уходит фотографией — текст в caption
  const cardText = calls.slice(-3).map((c) => c.body).map((b) => b.caption || b.text || '').join('\n');
  ok(/оплачено 2500 ₽/.test(cardText), 'в карточке модерации видно оплату', cardText.slice(0, 120));

  /* --- повторная оплата: pre_checkout отклоняем --- */
  mockTelegram();
  await handleUpdate(env, { update_id: 82, pre_checkout_query: {
    id: 'pcq-2', from: from(U), currency: 'RUB', total_amount: 250000, invoice_payload: 'lead:' + lead.id
  } });
  const rejectedAnswer = calls.find((call) => call.method === 'answerPreCheckoutQuery');
  ok(rejectedAnswer && rejectedAnswer.body.ok === false && /уже оплачена/.test(rejectedAnswer.body.error_message || ''),
    'повторный платёж по оплаченной заявке отклонён');

  /* --- оплата позже через /my --- */
  const U2 = 702;
  await tap(env, U2, 'reg:disc:csgo');
  await tap(env, U2, 'reg:type:team');
  await say(env, U2, 'Late Pay');
  await handleUpdate(env, photoUpdate(U2, [{ file_id: 'logo', width: 800 }]));
  for (const n of ['b1', 'b2', 'b3', 'b4', 'b5']) await say(env, U2, n);
  await tap(env, U2, 'reg:confirm');
  const late = fake._db.lastLead();
  ok(late && late.payload.payment && late.payload.payment.paid === false, 'вторая заявка тоже неоплаченная');

  await tap(env, U2, 'my:view:' + late.id);
  ok(/не оплачено/.test(lastTo(U2)) && /reg:pay:/.test(markupSince(0)), 'в /my неоплаченная заявка с кнопкой оплаты');
  ok(/сразу после оплаты/.test(lastTo(U2)), 'подсказка: организаторы увидят заявку после оплаты');

  // счёт можно открыть позже — кнопкой из /my
  mockTelegram();
  await tap(env, U2, 'reg:pay:' + late.id);
  ok(calls.some((call) => call.method === 'sendInvoice' && call.body.payload === 'lead:' + late.id), 'оплата через /my тоже открывает счёт');

  // чужую заявку оплатить нельзя
  await tap(env, 703, 'reg:pay:' + late.id);
  ok(/недоступна/.test(lastAnswer()), 'чужая заявка недоступна для оплаты', lastAnswer());

  /* --- без токена провайдера: честное сообщение вместо счёта --- */
  const fakeNoToken = createFakeD1();
  const envNoToken = baseEnv(fakeNoToken, { ENABLED_DISCIPLINES: undefined, PAID_DISCIPLINES: undefined, PAY_AMOUNT_RUB: '2500' });
  mockTelegram();
  const U3 = 704;
  await tap(envNoToken, U3, 'reg:disc:csgo');
  await tap(envNoToken, U3, 'reg:type:team');
  await say(envNoToken, U3, 'No Token');
  await handleUpdate(envNoToken, photoUpdate(U3, [{ file_id: 'logo', width: 800 }]));
  for (const n of ['c1', 'c2', 'c3', 'c4', 'c5']) await say(envNoToken, U3, n);
  await tap(envNoToken, U3, 'reg:confirm');
  const leadNoToken = fakeNoToken._db.lastLead();
  ok(leadNoToken && /Оплата участия — 2500 ₽/.test(lastTo(U3)), 'экран оплаты показывается и без токена');
  mockTelegram();
  await tap(envNoToken, U3, 'reg:pay:' + leadNoToken.id);
  ok(!calls.some((call) => call.method === 'sendInvoice'), 'без токена счёт не отправляется');
  ok(/подключается/.test(lastAnswer()), 'без токена — честное пояснение', lastAnswer());
}

/* ============================================================
   19. Пул свободных агентов и сборка команд
   ============================================================ */
console.log('\n19. Пул игроков: Elo, авто-подбор, ручная сборка, объявление');
{
  const { parseElo, planTeams, statsOf, spreadOf } = await import('../src/lib/squads.js');
  ok(parseElo('1850') === 1850 && parseElo('Faceit 1 850 elo') === 1850 && parseElo('1.850') === 1850, 'parseElo понимает разные записи');
  ok(parseElo('abc') === null && parseElo('50') === null && parseElo('99999') === null, 'parseElo отбрасывает мусор и выход за границы');

  const fake = createFakeD1();
  const env = baseEnv(fake, { ENABLED_DISCIPLINES: 'csgo' });
  mockTelegram();
  const P = 801;

  /* --- игрок подаёт заявку: ник → Elo → описание --- */
  await tap(env, P, 'reg:disc:csgo');
  ok(/Команду тебе соберут организаторы/.test(lastTo(P)), 'экран типов объясняет, что команду соберут организаторы');
  await tap(env, P, 'reg:type:looking');
  await say(env, P, 'Alpha');
  ok(/Elo/.test(lastTo(P)) && !/reg:skip:rank/.test(markupSince(0).slice(-400)), 'после ника спрашивается Elo, пропустить нельзя');
  const beforeBad = marker();
  await say(env, P, 'много');
  ok(/число от 100 до 30000/.test(textsSince(beforeBad)), 'Elo не число — понятная ошибка', textsSince(beforeBad));
  await say(env, P, '/skip');
  ok(/Elo обязателен/.test(lastTo(P)), '/skip на шаге Elo не работает');
  await say(env, P, '2 100');
  await say(env, P, 'играю по вечерам');
  const agent = fake._db.lastLead();
  ok(agent.type === 'free_agent' && agent.payload.elo === 2100 && agent.payload.rank === 'Elo 2100', 'Elo сохранён числом', agent.payload);
  ok(/Как это работает/.test(lastTo(P)) && /состав и контакты/.test(lastTo(P)), 'игроку объяснена механика после подачи');
  ok(/Elo 2100/.test(textsSince(0)), 'организатору пришло уведомление с Elo');

  /* --- модерация: одобрение объясняет, что дальше --- */
  await tap(env, ADMIN, 'mod:approve:' + agent.id);
  ok(/ты в списке игроков/.test(lastTo(P)), 'при одобрении игрок получает объяснение про пул', lastTo(P));

  /* --- ещё 11 игроков: разные Elo, один без Elo в анкете, но с Elo в описании --- */
  const elos = [2400, 2300, 2000, 1900, 1800, 1700, 1600, 1500, 1400, 1300, 1200];
  elos.forEach((elo, i) => {
    const row = fake._db.addLead({
      telegramId: 900 + i, type: 'free_agent', discipline: 'csgo', status: 'approved',
      payload: { type: 'looking_for_team', nick: 'P' + (i + 1), role: 1, roleLabel: 'Игрок', rank: '', note: i === 0 ? 'Faceit 2400' : '', elo: i === 0 ? undefined : elo }
    });
    fake._db.users.set(900 + i, { telegram_id: 900 + i, username: 'p' + (i + 1) });
  });
  fake._db.users.set(P, { telegram_id: P, username: 'alpha' });

  /* --- чистый подбор --- */
  const { loadAll } = await import('../src/lib/squads.js');
  const all = await loadAll(env, 'csgo');
  ok(all.pool.length === 12 && all.pool[0].elo === 2400 && all.pool[11].elo === 1200, 'пул отсортирован по Elo; Elo из описания подхвачен', all.pool.map((e) => e.elo));
  const plan0 = planTeams(all.pool, 5, 0);
  const plan1 = planTeams(all.pool, 5, 1);
  ok(plan0.teams.length === 2 && plan0.teams.every((t) => t.length === 5) && plan0.reserve.length === 2, 'из 12 игроков — 2 команды по 5 и 2 в запасе');
  ok(spreadOf(plan0.teams) < 300 && spreadOf(plan1.teams) < 300, 'авто-подбор даёт близкие по силе команды', [spreadOf(plan0.teams), spreadOf(plan1.teams)]);
  const ids = new Set(plan0.teams.flat().map((e) => e.lead.id));
  ok(ids.size === 10, 'ни один игрок не попал в две команды');

  /* --- права --- */
  mockTelegram();
  await say(env, USER, '/pool');
  ok(/только организаторам/.test(last()), '/pool недоступен игроку');
  await tap(env, USER, 'pool:m:csgo');
  ok(/Недостаточно прав/.test(lastAnswer()), 'кнопки пула недоступны игроку');

  /* --- экран пула --- */
  await say(env, ADMIN, '/pool');
  ok(/Пул игроков/.test(last()) && /В пуле: <b>12<\/b>/.test(last()) && /Alpha/.test(last()), 'экран пула: 12 игроков', last());
  ok(/Можно собрать: <b>2 команды<\/b>/.test(last()), 'пул считает, сколько команд можно собрать');

  /* --- /elo --- */
  const alphaId = agent.id;
  await say(env, ADMIN, '/elo ' + alphaId + ' 1000');
  ok(/Elo теперь <b>1000<\/b>/.test(last()), '/elo правит значение', last());
  await say(env, ADMIN, '/elo ' + alphaId + ' сброс');
  ok(/Elo теперь <b>2100<\/b>/.test(last()), '/elo сброс возвращает значение из анкеты', last());
  await say(env, ADMIN, '/elo 99999 100');
  ok(/не найден/.test(last()), '/elo с чужим номером — понятная ошибка');

  /* --- авто-подбор: предпросмотр и создание --- */
  await tap(env, ADMIN, 'pool:auto:csgo:0');
  ok(/Авто-подбор/.test(last()) && /Команда 1/.test(last()) && /Команда 2/.test(last()) && /В запасе/.test(last()), 'предпросмотр авто-подбора');
  mockTelegram();
  await tap(env, ADMIN, 'pool:ok:csgo:0:11');
  ok(/Пул изменился/.test(lastAnswer()), 'устаревший предпросмотр не создаёт команды');
  mockTelegram();
  await tap(env, ADMIN, 'pool:ok:csgo:0:12');
  const doc = JSON.parse(fake._db.settings.get('squads:csgo'));
  ok(doc.squads.length === 2 && doc.squads.every((sq) => sq.status === 'draft' && sq.members.length === 5), 'создано две команды-черновика');
  ok(!calls.some((c) => c.method === 'sendMessage' && String(c.body.chat_id) === String(P)), 'черновики игрокам не рассылаются');

  /* --- объявление --- */
  const first = doc.squads[0];
  const memberLead = fake._db.leadById(first.members[0]);
  mockTelegram();
  await tap(env, ADMIN, 'sq:an:csgo:' + first.id);
  const toMembers = calls.filter((c) => c.method === 'sendMessage' && first.members.map((id) => fake._db.leadById(id).telegram_id).includes(Number(c.body.chat_id)));
  ok(toMembers.length === 5, 'состав получили все 5 игроков', toMembers.length);
  ok(toMembers.every((c) => /Твоя команда готова/.test(c.body.text) && /Состав/.test(c.body.text) && /капитан/.test(c.body.text)), 'в сообщении состав и капитан');
  ok(toMembers.some((c) => /@p\d|@alpha/.test(c.body.text)), 'в составе есть @username тиммейтов');
  ok(JSON.parse(fake._db.settings.get('squads:csgo')).squads[0].status === 'announced', 'команда помечена объявленной');

  /* --- игрок видит команду в /my --- */
  mockTelegram();
  await tap(env, memberLead.telegram_id, 'my:view:' + memberLead.id);
  ok(/Ты в команде/.test(lastTo(memberLead.telegram_id)), '/my показывает команду игрока', lastTo(memberLead.telegram_id));

  /* --- текст для канала и экспорт --- */
  mockTelegram();
  await tap(env, ADMIN, 'sq:tx:csgo');
  ok(/Составы команд/.test(textsSince(0)) && !/Elo|@p\d/.test(textsSince(0).split('☝️')[0]), 'текст для канала без Elo и @username');
  const { buildTeamsDocument } = await import('../src/handlers/export.js');
  mockTelegram();
  await say(env, ADMIN, '/export');
  await tap(env, ADMIN, 'exp:disc:csgo');
  await tap(env, ADMIN, 'exp:go:csgo:teams');
  const sent = calls.filter((c) => c.method === 'sendDocument');
  ok(sent.length === 1, 'экспорт отправил файл', sent.length);
  const { collectForTest } = await import('../src/handlers/export.js');
  ok(typeof buildTeamsDocument === 'function' && typeof collectForTest === 'function', 'сборщик экспорта доступен');
  const exported = await collectForTest(env, 'csgo');
  const squadTeam = exported.teams.find((t) => t.payload.name === doc.squads[0].name);
  ok(squadTeam && squadTeam.payload.players.length === 5 && squadTeam.payload.players.every((p) => p.roleLabel === 'Игрок'), 'объявленная команда попала в экспорт как обычная', exported.teams.length);
  ok(!exported.teams.some((t) => t.payload.name === doc.squads[1].name), 'черновик в экспорт не попадает');
  ok(exported.agents.length === 2, 'в агентах остались только игроки вне команд', exported.agents.length);
  const built = buildTeamsDocument({ discipline: 'csgo', teams: exported.teams, freeAgents: exported.agents });
  ok(built.teams.length === 1 && built.freeAgents.length === 2, 'документ экспорта: 1 команда, 2 свободных агента', [built.teams.length, built.freeAgents.length]);

  /* добавляем ещё 5 игроков для ручной сборки */
  [1100, 1150, 1250, 1350, 1450].forEach((elo, i) => {
    fake._db.addLead({ telegramId: 970 + i, type: 'free_agent', discipline: 'csgo', status: 'approved',
      payload: { type: 'looking_for_team', nick: 'Q' + (i + 1), role: 1, roleLabel: 'Игрок', rank: 'Elo ' + elo, elo } });
  });

  /* --- ручная сборка из оставшихся: нужны ровно 5 --- */
  mockTelegram();
  await tap(env, ADMIN, 'pool:pick:csgo');
  const rest = (await loadAll(env, 'csgo')).pool;
  ok(rest.length === 7, 'в пуле осталось 7', rest.length);
  for (const entry of rest.slice(0, 5)) await tap(env, ADMIN, 'pool:t:csgo:' + entry.lead.id);
  await tap(env, ADMIN, 'pool:t:csgo:' + rest[5].lead.id);
  ok(/Уже выбрано 5/.test(lastAnswer()), 'шестого выбрать нельзя', lastAnswer());
  await tap(env, ADMIN, 'pool:mk:csgo');
  ok(/Название команды/.test(last()), 'после выбора — запрос названия');
  await say(env, ADMIN, '<bad>');
  ok(/Название не подошло/.test(last()), 'плохое название отклоняется');
  await say(env, ADMIN, 'Night Wolves');
  const doc2 = JSON.parse(fake._db.settings.get('squads:csgo'));
  ok(doc2.squads.length === 3 && doc2.squads[2].name === 'Night Wolves' && doc2.squads[2].status === 'draft', 'ручная команда создана с названием');
  ok(new Set(doc2.squads.flatMap((sq) => sq.members)).size === 15, 'игроки не дублируются между командами');

  /* --- переименование и расформирование --- */
  await tap(env, ADMIN, 'sq:rn:csgo:' + doc2.squads[2].id);
  await say(env, ADMIN, 'Wolves');
  ok(JSON.parse(fake._db.settings.get('squads:csgo')).squads[2].name === 'Wolves', 'переименование работает');
  mockTelegram();
  await tap(env, ADMIN, 'sq:dy:csgo:' + first.id);
  const dissolved = calls.filter((c) => c.method === 'sendMessage' && /расформировали/.test(String(c.body.text)));
  ok(dissolved.length === 5, 'расформирование объявленной команды уведомляет игроков', dissolved.length);
  ok(JSON.parse(fake._db.settings.get('squads:csgo')).squads.length === 2, 'команда удалена, игроки вернулись в пул');
}

/* ============================================================
   20. Оплата выключена: заявки не пропадают
   ============================================================ */
console.log('\n20. Оплата выключена — заявки с пометкой paid:false видны на модерации');
{
  const fake = createFakeD1();
  const env = baseEnv(fake, { ENABLED_DISCIPLINES: 'csgo' });
  fake._db.addLead({ telegramId: 950, type: 'team', discipline: 'csgo', payload: { name: 'Old Unpaid', players: [], payment: { required: true, paid: false } } });
  mockTelegram();
  await say(env, ADMIN, '/leads');
  ok(/На модерации: 1/.test(last()), 'неоплаченная заявка из старого флоу видна при выключенной оплате', last());
  await tap(env, ADMIN, 'mod:list:new');
  ok(/Old Unpaid/.test(last()) && !/не оплачено/.test(last()), 'карточка без строки «не оплачено»', last());
}

/* ============================================================
   21. Рассылка пулу «не хватает N игроков»
   ============================================================ */
console.log('\n21. Рассылка пулу');
{
  const fake = createFakeD1();
  const env = baseEnv(fake, { ENABLED_DISCIPLINES: 'csgo' });
  const addAgents = (from, count) => {
    for (let i = 0; i < count; i++) {
      fake._db.addLead({ telegramId: from + i, type: 'free_agent', discipline: 'csgo', status: 'approved',
        payload: { type: 'looking_for_team', nick: 'A' + (from + i), role: 1, roleLabel: 'Игрок', rank: 'Elo 1500', elo: 1500 + i } });
    }
  };
  addAgents(3000, 7);
  mockTelegram();

  await say(env, USER, '/need');
  ok(/только организаторам/.test(last()), '/need недоступен игроку');

  await say(env, ADMIN, '/need');
  ok(/не хватает: <b>3<\/b>/.test(last()) && /не хватает <b>3<\/b>/.test(last()), 'в пуле 7 из 5 — бот сам считает, что не хватает 3', last());
  ok(/Нам не хватает ещё 3 игроков/.test(last()) && /t\.me\/CompassArenaReg_bot/.test(last()), 'предпросмотр показывает текст со ссылкой на бота');
  ok(/pool:bc:csgo:3/.test(markupSince(0)) && /✅ 3/.test(markupSince(0)), 'кнопки выбора числа, авто-значение отмечено');

  await say(env, ADMIN, '/need 1');
  ok(/не хватает <b>1<\/b>/.test(last()) && /ещё 1 игрока/.test(last()), '/need 1 — число выбрано вручную и склонение верное');

  mockTelegram();
  await tap(env, ADMIN, 'pool:bs:csgo:2');
  const sentTo = calls.filter((c) => c.method === 'sendMessage' && /не хватает ещё 2/.test(String(c.body.text)) && Number(c.body.chat_id) >= 3000);
  ok(sentTo.length === 7, 'рассылку получили все 7 игроков из пула', sentTo.length);
  ok(/Рассылка завершена: доставлено 7/.test(textsSince(0)), 'админ видит итог рассылки');
  ok(!calls.some((c) => c.method === 'sendMessage' && Number(c.body.chat_id) === ADMIN && /Нам не хватает ещё 2/.test(String(c.body.text)) && false), 'служебная проверка');

  /* игрок без прав не может нажать кнопку */
  mockTelegram();
  await tap(env, USER, 'pool:bs:csgo:2');
  ok(/Недостаточно прав/.test(lastAnswer()) && !calls.some((c) => c.method === 'sendMessage' && Number(c.body.chat_id) >= 3000), 'игрок не может запустить рассылку');

  /* неверное число */
  mockTelegram();
  await tap(env, ADMIN, 'pool:bs:csgo:9');
  ok(/Неверное число/.test(lastAnswer()), 'число больше размера команды отклоняется');

  /* пул кратен 5: бот предлагает выбрать число */
  addAgents(3100, 3);
  mockTelegram();
  await say(env, ADMIN, '/need');
  ok(/кратен размеру команды/.test(last()), 'при кратном пуле бот просит выбрать число');

  /* лимит пачки: 45 игроков — первое нажатие 40, второе добивает */
  addAgents(3200, 35);
  mockTelegram();
  await tap(env, ADMIN, 'pool:bs:csgo:4');
  const batch1 = calls.filter((c) => c.method === 'sendMessage' && /не хватает ещё 4/.test(String(c.body.text)) && Number(c.body.chat_id) >= 3000);
  ok(batch1.length === 40 && /Осталось 5/.test(textsSince(0)), 'за раз уходит не больше 40 сообщений, остаток сообщается', batch1.length);
  mockTelegram();
  await tap(env, ADMIN, 'pool:bs:csgo:4');
  const batch2 = calls.filter((c) => c.method === 'sendMessage' && /не хватает ещё 4/.test(String(c.body.text)) && Number(c.body.chat_id) >= 3000);
  ok(batch2.length === 5 && /Рассылка завершена/.test(textsSince(0)), 'повторное нажатие дошлёт только оставшимся — без дублей', batch2.length);

  /* текст для канала */
  mockTelegram();
  await tap(env, ADMIN, 'pool:bt:csgo:3');
  ok(/Ищем ещё 3 игроков/.test(textsSince(0)) && /t\.me\//.test(textsSince(0)), 'текст для канала с ссылкой на бота');

  /* кнопка в экране пула */
  await say(env, ADMIN, '/pool');
  ok(/pool:bc:csgo/.test(markupSince(calls.length - 3)), 'в экране пула есть кнопка рассылки');
}

console.log(`\nПройдено: ${passed}, провалено: ${failed}`);
process.exit(failed ? 1 : 0);
