/* ============================================================
   /start, /help, /cancel — меню и общие команды
   ------------------------------------------------------------
   Первый экран собирается в texts.js (welcomeText), чтобы текст
   правился в одном месте и не обрезался при правках здесь.
   ============================================================ */

import { sendMessage, answerCallbackQuery, inlineKeyboard } from '../lib/telegram.js';
import { resetState, isRegistrationOpen, getState } from '../lib/db.js';
import { DISCIPLINES, DISCIPLINE_KEYS, isDisciplineOpen, strike, paymentsActive } from '../lib/domain.js';
import { contactsBlock, registrationClosedText, welcomeText } from '../lib/texts.js';
export const commands = ['start', 'help', 'cancel'];
export const callbackPrefixes = ['act']; // обрабатываем только act:menu, остальное — registration.js

/**
 * Первый экран: приветствие и кнопки дисциплин.
 * @param {object} env
 * @param {number|string} chatId
 * @param {number} userId
 * @param {string} [intro] — строка перед приветствием («Регистрация сброшена.» и т.п.)
 */
export async function showMainMenu(env, chatId, userId, intro = '') {
  const open = await isRegistrationOpen(env);

  if (!open) {
    const text = [intro, registrationClosedText()].filter(Boolean).join('\n\n');
    await sendMessage(env, chatId, text, {
      keyboard: inlineKeyboard([
        [{ text: '📋 Мои заявки', data: 'my:list' }, { text: '❓ FAQ', data: 'faq:menu' }],
        [{ text: 'ℹ️ Справка', data: 'act:help' }]
      ])
    });
    return;
  }

  /* Закрытые дисциплины видны, но серые и зачёркнутые: нажатие даёт только пояснение */
  const openKeys = DISCIPLINE_KEYS.filter((key) => isDisciplineOpen(env, key));
  const rows = DISCIPLINE_KEYS.map((key) => ([isDisciplineOpen(env, key)
    ? { text: `${DISCIPLINES[key].emoji} ${DISCIPLINES[key].label}`, data: `reg:disc:${key}` }
    : { text: `🔒 ${strike(DISCIPLINES[key].label)}`, data: `reg:locked:${key}` }]));
  rows.push([{ text: '📋 Мои заявки', data: 'my:list' }, { text: '❓ FAQ', data: 'faq:menu' }]);

  // Полный текст приветствия живёт в texts.js — здесь только подстановка
  const text = [intro, welcomeText(env, openKeys.map((key) => DISCIPLINES[key].label))].filter(Boolean).join('\n\n');
  await sendMessage(env, chatId, text, { keyboard: inlineKeyboard(rows) });
}

/* ============================================================
   Команды
   ============================================================ */

export async function handleCommand(env, message, ctx) {
  if (ctx.cmd === 'start') {
    // /start всегда начинает с чистого листа: сбрасываем незавершённый диалог
    await resetState(env, ctx.userId);
    await showMainMenu(env, ctx.chatId, ctx.userId);
    return true;
  }

  if (ctx.cmd === 'help') {
    await sendHelp(env, ctx.chatId, ctx.isAdmin);
    return true;
  }

  if (ctx.cmd === 'cancel') {
    const state = await getState(env, ctx.userId);
    // Шаги модерации/экспорта — не регистрация, и текст отмены другой
    const foreign = /^(mod_|export_)/.test(String(state.step || ''));
    await resetState(env, ctx.userId);
    await showMainMenu(env, ctx.chatId, ctx.userId, foreign ? 'Ввод причины сброшен.' : 'Регистрация сброшена.');
    return true;
  }

  return false;
}

export async function handleCallback(env, query, ctx) {
  if (ctx.data === 'act:menu') {
    await answerCallbackQuery(env, query.id);
    await resetState(env, ctx.userId);
    await showMainMenu(env, ctx.chatId, ctx.userId);
    return true;
  }
  if (ctx.data === 'act:help') {
    await answerCallbackQuery(env, query.id);
    await sendHelp(env, ctx.chatId, ctx.isAdmin);
    return true;
  }
  return false;
}

/** Если человек написал «меню»/«начать» текстом — показываем меню,
 *  но НЕ сбрасываем активный диалог регистрации. */
export async function handleText(env, message, ctx) {
  if (!/^(меню|начать|start|menu|привет|здравствуйте|hi|hello)$/i.test(ctx.text)) return false;

  const state = await getState(env, ctx.userId);
  if (state.step) {
    await sendMessage(env, ctx.chatId,
      'Ты в середине регистрации — прогресс сохранён.\n' +
      'Продолжи текущий шаг или нажми /cancel.'
    );
    return true;
  }

  await showMainMenu(env, ctx.chatId, ctx.userId);
  return true;
}

export async function handlePhoto() {
  return false;
}

/* ============================================================
   Справка
   ============================================================ */

async function sendHelp(env, chatId, admin) {
  const paid = paymentsActive(env);
  const lines = [
    'ℹ️ <b>Как проходит регистрация</b>',
    '',
    '1. Выбери дисциплину: Dota 2, CS2, Clash Royale или Brawl Stars.',
    '2. Выбери тип заявки:',
    '   • Команда — название, логотип и состав (Dota 2 и CS2 — 5 игроков, Brawl Stars — 3). Роли выбираются только в Dota 2',
    '   • Свободный агент — ник, Elo, описание. Команду собирают организаторы из всех свободных игроков, состав придёт в бот',
    '   • Заявка игрока — ник и команда (в Dota 2 ещё роль)',
    '   • Clash Royale — без команд: только игровой ник, логотип не нужен',
    '3. Проверь данные и подтверди.',
    ...(paid
      ? ['4. Оплати взнос прямо в боте — счёт Telegram, оплата картой или СБП через ЮKassa.',
         '5. После оплаты заявка уходит на ручную модерацию.']
      : ['4. Заявка уходит на ручную модерацию.']),
    `${paid ? 6 : 5}. После решения придёт уведомление, а статус всегда виден в /my.`,
    `${paid ? 7 : 6}. Пока заявка на модерации, её можно отозвать и подать заново.`,
    '',
    '<b>Команды</b>',
    '/start — меню и выбор дисциплины',
    '/my — мои заявки и их статус',
    '/faq — частые вопросы',
    '/help — эта справка',
    '/cancel — сбросить текущий шаг'
  ];

  if (admin) {
    lines.push(
      '',
      '<b>Для организаторов:</b>',
      '/leads — модерация заявок',
      '/pool — пул свободных игроков и сборка команд',
      '/teams — собранные команды, объявление составов',
      '/need — рассылка пулу «не хватает N игроков»',
      '/elo — поправить Elo игрока (/elo 12 1850)',
      '/export — выгрузка JSON для сайта'
    );
  }

  lines.push('', contactsBlock());

  await sendMessage(env, chatId, lines.join('\n'), {
    keyboard: inlineKeyboard([
      [{ text: '📋 Мои заявки', data: 'my:list' }, { text: '❓ FAQ', data: 'faq:menu' }],
      [{ text: '🏠 В меню', data: 'act:menu' }]
    ])
  });
}
