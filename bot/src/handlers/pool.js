/* ============================================================
   Пул игроков и сборка команд (только для организаторов)
   ------------------------------------------------------------
   Команды и кнопки:
     /pool                  — пул одобренных свободных агентов
     /teams                 — собранные команды
     /elo <№ заявки> <Elo>  — поправить Elo игрока (или «сброс»)
     /need [N]              — рассылка пулу «не хватает N игроков»

     pool:m:<d>                    — экран пула
     pool:pick:<d>                 — ручной выбор: список с галочками
     pool:t:<d>:<leadId>           — поставить / снять галочку
     pool:clr:<d>                  — снять все галочки
     pool:mk:<d>                   — выбрано нужное число → название
     pool:name:<d>                 — название по умолчанию
     pool:auto:<d>:<variant>       — авто-подбор: предпросмотр
     pool:ok:<d>:<variant>:<n>     — создать предложенные команды
     pool:bc:<d>[:n]               — рассылка пулу: предпросмотр
     pool:bs:<d>:<n>               — отправить рассылку
     pool:bt:<d>:<n>               — текст для канала
     sq:l:<d>                      — список команд
     sq:v:<d>:<id>                 — карточка команды
     sq:an:<d>:<id> / sq:ana:<d>   — объявить игрокам (одну / все черновики)
     sq:rn:<d>:<id>                — переименовать
     sq:dx:<d>:<id> / sq:dy:<d>:<id> — расформировать (спрос / да)
     sq:tx:<d>                     — текст со составами для канала

   Состояния диалога (таблица states): pool_pick, pool_name, sq_rename.
   ============================================================ */

import {
  sendMessage, answerCallbackQuery
} from '../lib/telegram.js';
import { getState, setState, resetState, getUser } from '../lib/db.js';
import { esc, clean, isTeamName, truncate, plural } from '../lib/esc.js';
import {
  DISCIPLINE_KEYS, DISCIPLINES, disciplineLabel, teamSizeOf, hasRoles, isDisciplineOpen
} from '../lib/domain.js';
import {
  hasPool, loadAll, saveDoc, statsOf, spreadOf, planTeams, addSquad, findSquad,
  removeSquad, membersOf, parseElo
} from '../lib/squads.js';
import { squadAnnounceText, squadDissolvedText, poolCallText, poolCallChannelText } from '../lib/texts.js';
import { kb, menuRow, backRow, screen } from '../lib/ui.js';

export const commands = ['pool', 'teams', 'elo', 'need'];
export const callbackPrefixes = ['pool', 'sq'];

const STEP_PICK = 'pool_pick';
const STEP_NAME = 'pool_name';
const STEP_RENAME = 'sq_rename';
const OWN_STEPS = new Set([STEP_PICK, STEP_NAME, STEP_RENAME]);

const LIST_LIMIT = 40;   // строк в тексте пула
const PICK_LIMIT = 60;   // кнопок в ручном выборе
const CALL_BATCH = 40;   // получателей за одно нажатие (лимит подзапросов Workers)

const fmt = (elo) => (elo == null ? '—' : String(elo));
const nickOf = (lead) => (lead.payload && lead.payload.nick) || '—';

/** Дисциплина, с которой работаем: из callback_data, иначе первая открытая «командная» */
function pickDiscipline(env, raw) {
  if (raw && DISCIPLINES[raw] && hasPool(raw)) return raw;
  const open = DISCIPLINE_KEYS.find((key) => hasPool(key) && isDisciplineOpen(env, key));
  return open || 'csgo';
}

/** @username игрока из таблицы users (если есть) */
async function usernameOf(env, lead) {
  try {
    const user = await getUser(env, lead.telegram_id);
    return user && user.username ? '@' + user.username : '';
  } catch {
    return '';
  }
}

const teamsWord = (n) => `${n} ${plural(n, 'команда', 'команды', 'команд')}`;

async function adminOnly(env, ctx, query) {
  if (ctx.isAdmin) return false;
  if (query) await answerCallbackQuery(env, query.id, { text: 'Недостаточно прав', showAlert: true });
  else await sendMessage(env, ctx.chatId, '⛔ Команда доступна только организаторам турнира.');
  return true;
}

/* ============================================================
   Команды
   ============================================================ */
export async function handleCommand(env, message, ctx) {
  if (!commands.includes(ctx.cmd)) return false;
  if (await adminOnly(env, ctx, null)) return true;

  const d = pickDiscipline(env, ctx.args && ctx.args[0]);
  if (ctx.cmd === 'pool') return showPool(env, ctx, d);
  if (ctx.cmd === 'teams') return showSquads(env, ctx, d);
  if (ctx.cmd === 'need') return showCall(env, ctx, d, Number((ctx.args || [])[0]) || 0);
  return setElo(env, ctx, d);
}

/** /elo 12 1850 — ручная правка; /elo 12 сброс — вернуть значение из анкеты */
async function setElo(env, ctx, d) {
  const [rawId, ...rest] = ctx.args || [];
  const id = Number(rawId);
  const value = rest.join(' ').trim();
  if (!Number.isInteger(id) || id < 1 || !value) {
    await sendMessage(env, ctx.chatId,
      'Как поправить Elo игрока:\n<code>/elo 12 1850</code> — поставить значение\n' +
      '<code>/elo 12 сброс</code> — вернуть то, что игрок написал сам\n\n' +
      'Номер заявки (<code>#12</code>) виден в списке /pool.',
      { keyboard: kb([[{ text: '👥 Пул игроков', data: `pool:m:${d}` }], [menuRow]]) });
    return true;
  }

  const all = await loadAllAny(env, id);
  if (!all) {
    await sendMessage(env, ctx.chatId, `Свободный агент с заявкой #${id} не найден среди одобренных.`);
    return true;
  }
  const { discipline, doc, lead } = all;
  if (/^(сброс|reset|-)$/i.test(value)) {
    delete doc.elo[id];
  } else {
    const elo = parseElo(value);
    if (!elo) {
      await sendMessage(env, ctx.chatId, '⚠️ Elo — число от 100 до 30000. Например: <code>/elo ' + id + ' 1850</code>');
      return true;
    }
    doc.elo[id] = elo;
  }
  await saveDoc(env, discipline, doc);
  await sendMessage(env, ctx.chatId,
    `✅ ${esc(nickOf(lead))} (#${id}): Elo теперь <b>${fmt(currentElo(doc, lead))}</b>.`,
    { keyboard: kb([[{ text: '👥 Пул игроков', data: `pool:m:${discipline}` }], [menuRow]]) });
  return true;
}

function currentElo(doc, lead) {
  const manual = Number(doc.elo[lead.id]);
  if (Number.isFinite(manual) && manual > 0) return manual;
  const p = lead.payload || {};
  return Number(p.elo) > 0 ? Number(p.elo) : parseElo(p.rank) || parseElo(p.note) || null;
}

/** Ищет одобренного свободного агента по номеру заявки среди командных дисциплин */
async function loadAllAny(env, id) {
  for (const key of DISCIPLINE_KEYS) {
    if (!hasPool(key)) continue;
    const all = await loadAll(env, key);
    const lead = all.agents.get(id);
    if (lead) return { discipline: key, doc: all.doc, lead };
  }
  return null;
}

/* ============================================================
   Кнопки
   ============================================================ */
export async function handleCallback(env, query, ctx) {
  if (await adminOnly(env, ctx, query)) return true;
  const [prefix, action, rawD, p1, p2] = String(ctx.data || '').split(':');
  const d = pickDiscipline(env, rawD);

  try {
    if (prefix === 'pool') {
      switch (action) {
        case 'm': await answerCallbackQuery(env, query.id); await resetIfOwn(env, ctx); return showPool(env, ctx, d);
        case 'pick': await answerCallbackQuery(env, query.id); return startPick(env, ctx, d);
        case 't': return togglePick(env, query, ctx, d, Number(p1));
        case 'clr': await answerCallbackQuery(env, query.id); return startPick(env, ctx, d);
        case 'mk': return askName(env, query, ctx, d);
        case 'name': return createFromPick(env, query, ctx, d, '');
        case 'bc': await answerCallbackQuery(env, query.id); return showCall(env, ctx, d, Number(p1) || 0);
        case 'bs': return sendCall(env, query, ctx, d, Number(p1));
        case 'bt': return callChannelText(env, query, ctx, d, Number(p1));
        case 'auto': await answerCallbackQuery(env, query.id); return showAuto(env, ctx, d, Number(p1) || 0);
        case 'ok': return acceptAuto(env, query, ctx, d, Number(p1) || 0, Number(p2));
        default: break;
      }
    }
    if (prefix === 'sq') {
      switch (action) {
        case 'l': await answerCallbackQuery(env, query.id); await resetIfOwn(env, ctx); return showSquads(env, ctx, d);
        case 'v': await answerCallbackQuery(env, query.id); return showSquad(env, ctx, d, Number(p1));
        case 'an': return announce(env, query, ctx, d, Number(p1));
        case 'ana': return announceAll(env, query, ctx, d);
        case 'rn': return askRename(env, query, ctx, d, Number(p1));
        case 'dx': return askDissolve(env, query, ctx, d, Number(p1));
        case 'dy': return dissolve(env, query, ctx, d, Number(p1));
        case 'tx': return channelText(env, query, ctx, d);
        default: break;
      }
    }
  } catch (err) {
    console.error('[pool] ошибка кнопки', ctx.data, err && err.stack ? err.stack : err);
    await answerCallbackQuery(env, query.id, { text: 'Что-то пошло не так, попробуй ещё раз' });
    return true;
  }
  await answerCallbackQuery(env, query.id, { text: 'Неизвестное действие' });
  return true;
}

/** Выход из ввода названия/выбора при переходе на другой экран */
async function resetIfOwn(env, ctx) {
  const state = await getState(env, ctx.userId);
  if (state.step && OWN_STEPS.has(state.step)) await resetState(env, ctx.userId);
}

/* ============================================================
   Пул
   ============================================================ */
async function showPool(env, ctx, d, note) {
  const size = teamSizeOf(d);
  const { doc, pool } = await loadAll(env, d);
  const st = statsOf(pool);
  const canBuild = Math.floor(pool.length / size);
  const draft = doc.squads.filter((s) => s.status !== 'announced').length;
  const announced = doc.squads.length - draft;

  const lines = [
    note ? `${note}\n` : '',
    `👥 <b>Пул игроков · ${esc(disciplineLabel(d))}</b>`,
    '',
    pool.length
      ? `В пуле: <b>${pool.length}</b>` + (st.avg != null ? ` · средний Elo <b>${st.avg}</b>` : '') +
        (st.unknown ? ` · без Elo: ${st.unknown}` : '')
      : 'Пул пуст: одобренных свободных агентов без команды нет.',
    pool.length ? `Можно собрать: <b>${teamsWord(canBuild)}</b> по ${size}` +
      (pool.length % size ? ` (в запасе останется ${pool.length % size})` : '') : '',
    doc.squads.length ? `Уже собрано: ${doc.squads.length} (черновиков ${draft}, объявлено ${announced})` : ''
  ].filter((x) => x !== '');

  if (pool.length) {
    lines.push('');
    pool.slice(0, LIST_LIMIT).forEach((entry, index) => {
      const role = hasRoles(d) && entry.lead.payload.roleLabel ? ` · ${esc(entry.lead.payload.roleLabel)}` : '';
      lines.push(`${index + 1}. <b>${esc(nickOf(entry.lead))}</b> — ${fmt(entry.elo)}${role} · <code>#${entry.lead.id}</code>`);
    });
    if (pool.length > LIST_LIMIT) lines.push(`… и ещё ${pool.length - LIST_LIMIT}`);
    lines.push('', '<i>Поправить Elo: /elo № значение (например, /elo 12 1850)</i>');
  }

  const rows = [];
  if (pool.length >= size) {
    rows.push([
      { text: '🧩 Собрать вручную', data: `pool:pick:${d}` },
      { text: '⚡ Авто-подбор', data: `pool:auto:${d}:0` }
    ]);
  }
  if (pool.length) rows.push([{ text: '📣 Позвать игроков (рассылка)', data: `pool:bc:${d}` }]);
  rows.push([{ text: `📋 Команды (${doc.squads.length})`, data: `sq:l:${d}` }]);
  rows.push([menuRow]);
  await screen(env, ctx, lines.join('\n'), kb(rows));
  return true;
}

/* ============================================================
   Рассылка пулу: «не хватает N игроков»
   ============================================================ */

/** Сколько игроков не хватает до полной команды (0 — пул кратен размеру команды) */
function missingFor(poolLength, size) {
  const rest = poolLength % size;
  return rest ? size - rest : 0;
}

async function showCall(env, ctx, d, wanted) {
  const size = teamSizeOf(d);
  const { doc, pool } = await loadAll(env, d);
  const auto = missingFor(pool.length, size);
  const n = Math.min(Math.max(wanted || auto || size, 1), size);
  const bc = doc.bc;
  const resume = bc && bc.n === n && !bc.done;

  const lines = [
    `📣 <b>Рассылка пулу · ${esc(disciplineLabel(d))}</b>`,
    '',
    `В пуле: <b>${pool.length}</b> · команда: ${size}`,
    auto
      ? `До полной команды не хватает: <b>${auto}</b> (бот посчитал сам).`
      : 'Пул кратен размеру команды — на ещё одну команду нужно добрать игроков, выбери сколько.',
    '',
    `Сообщение «не хватает <b>${n}</b>» получат все ${pool.length} из пула. Вот что они увидят:`,
    '',
    `<blockquote>${poolCallText(env, { label: esc(disciplineLabel(d)), missing: n })}</blockquote>`
  ];
  if (bc && bc.at) {
    lines.push('', `<i>Прошлая рассылка: ${new Date(bc.at).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })} (МСК), «не хватает ${bc.n}», получили ${bc.sent.length}${bc.done ? '' : ' — не закончена'}.</i>`);
  }

  const numbers = [];
  for (let i = 1; i <= size; i++) {
    numbers.push({ text: i === n ? `✅ ${i}` : String(i), data: `pool:bc:${d}:${i}` });
  }
  const rows = [numbers];
  rows.push([{ text: resume ? '📣 Продолжить рассылку' : `📣 Отправить (${pool.length})`, data: `pool:bs:${d}:${n}` }]);
  rows.push([{ text: '📝 Текст для канала', data: `pool:bt:${d}:${n}` }]);
  rows.push([{ text: '⬅️ К пулу', data: `pool:m:${d}` }]);
  await screen(env, ctx, lines.join('\n'), kb(rows));
  return true;
}

async function sendCall(env, query, ctx, d, n) {
  const size = teamSizeOf(d);
  if (!Number.isInteger(n) || n < 1 || n > size) {
    await answerCallbackQuery(env, query.id, { text: 'Неверное число', showAlert: true });
    return true;
  }
  const { doc, pool } = await loadAll(env, d);
  if (!pool.length) {
    await answerCallbackQuery(env, query.id, { text: 'В пуле никого нет', showAlert: true });
    return true;
  }
  await answerCallbackQuery(env, query.id, { text: 'Отправляю…' });

  const prev = doc.bc && doc.bc.n === n && !doc.bc.done ? doc.bc : null;
  const sent = new Set(prev ? prev.sent : []);
  const todo = pool.filter((e) => !sent.has(e.lead.id));
  const batch = todo.slice(0, CALL_BATCH);
  const text = poolCallText(env, { label: esc(disciplineLabel(d)), missing: n });

  let delivered = 0;
  const failed = [];
  for (const entry of batch) {
    try {
      await sendMessage(env, entry.lead.telegram_id, text, { keyboard: kb([[menuRow]]) });
      delivered++;
    } catch (err) {
      console.warn('[pool] рассылка: не доставлено', entry.lead.telegram_id, err && err.message);
      failed.push(nickOf(entry.lead));
    }
    sent.add(entry.lead.id);
  }
  const left = todo.length - batch.length;
  doc.bc = { n, sent: [...sent], done: left === 0, at: new Date().toISOString() };
  await saveDoc(env, d, doc);

  const note = [
    left === 0 ? `✅ Рассылка завершена: доставлено ${delivered}.` : `📣 Доставлено ${delivered}. Осталось ${left} — нажми «Продолжить рассылку».`,
    failed.length ? `⚠️ Не доставлено (бот заблокирован): ${failed.map(esc).join(', ')}.` : ''
  ].filter(Boolean).join('\n');
  return showCall(env, ctx, d, n).then(() => sendMessage(env, ctx.chatId, note));
}

async function callChannelText(env, query, ctx, d, n) {
  const size = teamSizeOf(d);
  const missing = Math.min(Math.max(n || 1, 1), size);
  await answerCallbackQuery(env, query.id);
  await sendMessage(env, ctx.chatId, poolCallChannelText(env, { label: esc(disciplineLabel(d)), missing }));
  await sendMessage(env, ctx.chatId, '☝️ Текст для поста в канал или чаты — скопируй и опубликуй.',
    { keyboard: kb([[{ text: '📣 К рассылке', data: `pool:bc:${d}:${missing}` }]]) });
  return true;
}

/* ============================================================
   Ручная сборка
   ============================================================ */
async function startPick(env, ctx, d) {
  await setState(env, ctx.userId, STEP_PICK, { d, sel: [] });
  return showPick(env, ctx, d, []);
}

async function showPick(env, ctx, d, sel, note) {
  const size = teamSizeOf(d);
  const { pool } = await loadAll(env, d);
  const chosen = pool.filter((e) => sel.includes(e.lead.id));
  const st = statsOf(chosen);

  const text = [
    note ? `${note}\n` : '',
    `🧩 <b>Новая команда · ${esc(disciplineLabel(d))}</b>`,
    `Выбери ${size} ${plural(size, 'игрока', 'игроков', 'игроков')} — нажимай на имена.`,
    '',
    `Выбрано: <b>${chosen.length}/${size}</b>` + (st.avg != null ? ` · средний Elo <b>${st.avg}</b> · сумма ${st.sum}` : ''),
    chosen.length ? chosen.map((e) => `• ${esc(nickOf(e.lead))} — ${fmt(e.elo)}`).join('\n') : ''
  ].filter((x) => x !== '').join('\n');

  const rows = pool.slice(0, PICK_LIMIT).map((entry) => [{
    text: `${sel.includes(entry.lead.id) ? '✅' : '▫️'} ${truncate(nickOf(entry.lead), 22)} · ${fmt(entry.elo)}`,
    data: `pool:t:${d}:${entry.lead.id}`
  }]);
  const controls = [];
  if (chosen.length === size) controls.push({ text: '➡️ Дальше: название', data: `pool:mk:${d}` });
  if (chosen.length) controls.push({ text: '↩ Сбросить', data: `pool:clr:${d}` });
  if (controls.length) rows.push(controls);
  rows.push([{ text: '⬅️ К пулу', data: `pool:m:${d}` }]);
  await screen(env, ctx, text, kb(rows));
  return true;
}

async function togglePick(env, query, ctx, d, leadId) {
  const state = await getState(env, ctx.userId);
  if (state.step !== STEP_PICK) {
    await answerCallbackQuery(env, query.id, { text: 'Выбор устарел — начни заново', showAlert: true });
    return showPool(env, ctx, d);
  }
  const size = teamSizeOf(d);
  const sel = Array.isArray(state.temp && state.temp.sel) ? state.temp.sel.slice() : [];
  const index = sel.indexOf(leadId);
  if (index >= 0) {
    sel.splice(index, 1);
  } else {
    if (sel.length >= size) {
      await answerCallbackQuery(env, query.id, { text: `Уже выбрано ${size}. Сними кого-нибудь или иди дальше.`, showAlert: true });
      return true;
    }
    sel.push(leadId);
  }
  await answerCallbackQuery(env, query.id);
  await setState(env, ctx.userId, STEP_PICK, { d, sel });
  return showPick(env, ctx, d, sel);
}

async function askName(env, query, ctx, d) {
  const state = await getState(env, ctx.userId);
  const sel = state.step === STEP_PICK && state.temp && Array.isArray(state.temp.sel) ? state.temp.sel : [];
  if (sel.length !== teamSizeOf(d)) {
    await answerCallbackQuery(env, query.id, { text: `Нужно выбрать ровно ${teamSizeOf(d)}`, showAlert: true });
    return true;
  }
  await answerCallbackQuery(env, query.id);
  await setState(env, ctx.userId, STEP_NAME, { d, sel });
  await screen(env, ctx,
    '✏️ <b>Название команды</b>\n\nНапиши название (2–30 символов: буквы, цифры, пробел, дефис, точка, подчёркивание) ' +
    'или нажми кнопку — тогда будет «Команда N».',
    kb([[{ text: 'Название по умолчанию', data: `pool:name:${d}` }], [{ text: '⬅️ К выбору', data: `pool:pick:${d}` }]]));
  return true;
}

/** Создать команду из выбранных (название пустое → «Команда N») */
async function createFromPick(env, query, ctx, d, name) {
  const state = await getState(env, ctx.userId);
  const sel = state.temp && Array.isArray(state.temp.sel) ? state.temp.sel : [];
  if (query) await answerCallbackQuery(env, query.id);
  if (!OWN_STEPS.has(state.step) || sel.length !== teamSizeOf(d)) {
    await sendMessage(env, ctx.chatId, 'Выбор устарел. Начни заново: /pool', { keyboard: kb([[menuRow]]) });
    return true;
  }
  const { doc, pool } = await loadAll(env, d);
  const entries = sel.map((id) => pool.find((e) => e.lead.id === id));
  if (entries.some((e) => !e)) {
    await resetState(env, ctx.userId);
    await sendMessage(env, ctx.chatId,
      '⚠️ Кто-то из выбранных уже в другой команде или больше не в пуле. Выбери заново.',
      { keyboard: kb([[{ text: '👥 К пулу', data: `pool:m:${d}` }]]) });
    return true;
  }
  const squad = addSquad(doc, { name, entries });
  await saveDoc(env, d, doc);
  await resetState(env, ctx.userId);
  return showSquad(env, ctx, d, squad.id, `✅ Команда «${esc(squad.name)}» собрана (черновик). Игроки пока ничего не знают.`);
}

/* ============================================================
   Авто-подбор
   ============================================================ */
async function showAuto(env, ctx, d, variant) {
  const size = teamSizeOf(d);
  const { pool } = await loadAll(env, d);
  const plan = planTeams(pool, size, variant);
  if (!plan) {
    await screen(env, ctx, `Для авто-подбора нужно минимум ${size} игроков в пуле. Сейчас: ${pool.length}.`,
      kb([[{ text: '⬅️ К пулу', data: `pool:m:${d}` }]]));
    return true;
  }
  const lines = [
    `⚡ <b>Авто-подбор · ${esc(disciplineLabel(d))}</b> · вариант ${variant % 2 + 1}/2`,
    `Получится ${teamsWord(plan.teams.length)} по ${size}.`,
    `Разница между сильнейшей и слабейшей командой: <b>${spreadOf(plan.teams)} Elo</b> (чем меньше, тем лучше).`,
    ''
  ];
  plan.teams.forEach((team, index) => {
    const st = statsOf(team);
    lines.push(`<b>Команда ${index + 1}</b> · средний Elo ${st.avg == null ? '—' : st.avg}`);
    lines.push(team.map((e) => `${esc(nickOf(e.lead))} ${fmt(e.elo)}`).join(' · '));
  });
  if (plan.reserve.length) {
    lines.push('', `В запасе (останутся в пуле): ${plan.reserve.map((e) => `${esc(nickOf(e.lead))} ${fmt(e.elo)}`).join(', ')}`);
  }
  lines.push('', '<i>Команды пока черновики: игрокам ничего не уйдёт, пока ты не нажмёшь «Объявить».</i>');

  await screen(env, ctx, lines.join('\n'), kb([
    [{ text: `✅ Создать ${teamsWord(plan.teams.length)}`, data: `pool:ok:${d}:${variant}:${pool.length}` }],
    [{ text: '🔀 Другой вариант', data: `pool:auto:${d}:${variant + 1}` }],
    [{ text: '⬅️ К пулу', data: `pool:m:${d}` }]
  ]));
  return true;
}

async function acceptAuto(env, query, ctx, d, variant, poolCount) {
  const size = teamSizeOf(d);
  const { doc, pool } = await loadAll(env, d);
  if (pool.length !== poolCount) {
    await answerCallbackQuery(env, query.id, { text: 'Пул изменился — вот новый расклад', showAlert: true });
    return showAuto(env, ctx, d, variant);
  }
  const plan = planTeams(pool, size, variant);
  if (!plan) {
    await answerCallbackQuery(env, query.id, { text: 'Игроков не хватает', showAlert: true });
    return true;
  }
  await answerCallbackQuery(env, query.id, { text: 'Команды созданы' });
  const base = doc.squads.length;
  plan.teams.forEach((team, index) => addSquad(doc, { name: `Команда ${base + index + 1}`, entries: team }));
  await saveDoc(env, d, doc);
  return showSquads(env, ctx, d,
    `✅ Создано ${teamsWord(plan.teams.length)} (черновики). Проверь состав, переименуй и нажми «Объявить».`);
}

/* ============================================================
   Команды
   ============================================================ */
const statusIcon = (squad) => (squad.status === 'announced' ? '📣' : '📝');

async function showSquads(env, ctx, d, note) {
  const { doc, agents } = await loadAll(env, d);
  const lines = [note ? `${note}\n` : '', `📋 <b>Команды · ${esc(disciplineLabel(d))}</b>`, ''].filter((x, i) => i > 0 || x);
  if (!doc.squads.length) {
    lines.push('Команд пока нет. Собери их из пула: /pool');
  } else {
    doc.squads.forEach((squad, index) => {
      const st = statsOf(membersOf(squad, doc, agents));
      lines.push(`${index + 1}. ${statusIcon(squad)} <b>${esc(squad.name)}</b> — средний Elo ${st.avg == null ? '—' : st.avg}` +
        (squad.status === 'announced' ? '' : ' · черновик'));
    });
    lines.push('', '📝 черновик · 📣 игроки уведомлены');
  }

  const drafts = doc.squads.filter((s) => s.status !== 'announced').length;
  const rows = doc.squads.map((squad, index) => [{
    text: `${index + 1}. ${statusIcon(squad)} ${truncate(squad.name, 28)}`,
    data: `sq:v:${d}:${squad.id}`
  }]);
  if (drafts) rows.push([{ text: `📣 Объявить все черновики (${drafts})`, data: `sq:ana:${d}` }]);
  if (doc.squads.length) rows.push([{ text: '📝 Текст со составами для канала', data: `sq:tx:${d}` }]);
  rows.push([{ text: '👥 Пул игроков', data: `pool:m:${d}` }], [menuRow]);
  await screen(env, ctx, lines.join('\n'), kb(rows));
  return true;
}

async function showSquad(env, ctx, d, id, note) {
  const { doc, agents } = await loadAll(env, d);
  const squad = findSquad(doc, id);
  if (!squad) {
    await screen(env, ctx, 'Такой команды уже нет.', kb([[{ text: '📋 К командам', data: `sq:l:${d}` }]]));
    return true;
  }
  const members = membersOf(squad, doc, agents);
  const st = statsOf(members);
  const lines = [
    note ? `${note}\n` : '',
    `🏆 <b>${esc(squad.name)}</b> · ${esc(disciplineLabel(d))}`,
    squad.status === 'announced' ? '📣 Игроки уведомлены' : '📝 Черновик — игроки ещё не знают',
    `Средний Elo <b>${st.avg == null ? '—' : st.avg}</b> · сумма ${st.sum}`,
    ''
  ].filter((x, i) => i > 0 || x);
  for (let i = 0; i < members.length; i++) {
    const { lead, elo } = members[i];
    const username = await usernameOf(env, lead);
    const role = hasRoles(d) && lead.payload.roleLabel ? ` · ${esc(lead.payload.roleLabel)}` : '';
    lines.push(`${i + 1}. <b>${esc(nickOf(lead))}</b> — ${fmt(elo)}${role}${username ? ' · ' + esc(username) : ''}` +
      `${squad.captain === lead.id ? ' · ⭐ капитан' : ''}`);
  }
  if (members.length < squad.members.length) {
    lines.push('', `⚠️ Заявок игроков, которых уже нет: ${squad.members.length - members.length}`);
  }

  await screen(env, ctx, lines.join('\n'), kb([
    [{ text: squad.status === 'announced' ? '📣 Отправить состав ещё раз' : '📣 Объявить игрокам', data: `sq:an:${d}:${squad.id}` }],
    [{ text: '✏️ Название', data: `sq:rn:${d}:${squad.id}` }, { text: '🗑 Расформировать', data: `sq:dx:${d}:${squad.id}` }],
    [{ text: '⬅️ К командам', data: `sq:l:${d}` }]
  ]));
  return true;
}

/** Разослать состав игрокам. Возвращает {sent, failed: [ник…]} */
async function notifySquad(env, d, squad, doc, agents) {
  const members = membersOf(squad, doc, agents);
  const people = [];
  for (const m of members) people.push({ ...m, username: await usernameOf(env, m.lead) });
  let sent = 0;
  const failed = [];
  for (const person of people) {
    try {
      await sendMessage(env, person.lead.telegram_id,
        squadAnnounceText(env, { label: disciplineLabel(d), squad, people, me: person.lead.id }),
        { keyboard: kb([[{ text: '📋 Мои заявки', data: 'my:list' }], [menuRow]]) });
      sent++;
    } catch (err) {
      console.warn('[pool] не удалось уведомить игрока', person.lead.telegram_id, err && err.message);
      failed.push(nickOf(person.lead));
    }
  }
  return { sent, failed };
}

async function announce(env, query, ctx, d, id) {
  const { doc, agents } = await loadAll(env, d);
  const squad = findSquad(doc, id);
  if (!squad) {
    await answerCallbackQuery(env, query.id, { text: 'Команда не найдена', showAlert: true });
    return true;
  }
  await answerCallbackQuery(env, query.id, { text: 'Отправляю…' });
  const result = await notifySquad(env, d, squad, doc, agents);
  squad.status = 'announced';
  squad.announcedAt = new Date().toISOString();
  await saveDoc(env, d, doc);
  return showSquad(env, ctx, d, squad.id, deliveryNote(result));
}

async function announceAll(env, query, ctx, d) {
  const { doc, agents } = await loadAll(env, d);
  const drafts = doc.squads.filter((s) => s.status !== 'announced');
  if (!drafts.length) {
    await answerCallbackQuery(env, query.id, { text: 'Черновиков нет', showAlert: true });
    return true;
  }
  await answerCallbackQuery(env, query.id, { text: 'Отправляю…' });
  let sent = 0;
  const failed = [];
  for (const squad of drafts) {
    const result = await notifySquad(env, d, squad, doc, agents);
    sent += result.sent;
    failed.push(...result.failed);
    squad.status = 'announced';
    squad.announcedAt = new Date().toISOString();
  }
  await saveDoc(env, d, doc);
  return showSquads(env, ctx, d, `📣 Объявлено команд: ${drafts.length}. ${deliveryNote({ sent, failed })}`);
}

const deliveryNote = ({ sent, failed }) =>
  `Доставлено игрокам: ${sent}.` +
  (failed.length ? `\n⚠️ Не доставлено (бот заблокирован или чат не начат): ${failed.map(esc).join(', ')} — напиши им лично.` : '');

/* ---------- Переименование ---------- */
async function askRename(env, query, ctx, d, id) {
  const { doc } = await loadAll(env, d);
  const squad = findSquad(doc, id);
  if (!squad) {
    await answerCallbackQuery(env, query.id, { text: 'Команда не найдена', showAlert: true });
    return true;
  }
  await answerCallbackQuery(env, query.id);
  await setState(env, ctx.userId, STEP_RENAME, { d, id });
  await screen(env, ctx,
    `✏️ Новое название для «${esc(squad.name)}»?\n\nНапиши текстом (2–30 символов).`,
    kb([[{ text: 'Отмена', data: `sq:v:${d}:${id}` }]]));
  return true;
}

/* ---------- Расформирование ---------- */
async function askDissolve(env, query, ctx, d, id) {
  const { doc } = await loadAll(env, d);
  const squad = findSquad(doc, id);
  if (!squad) {
    await answerCallbackQuery(env, query.id, { text: 'Команда не найдена', showAlert: true });
    return true;
  }
  await answerCallbackQuery(env, query.id);
  await screen(env, ctx,
    `Расформировать «${esc(squad.name)}»?\nИгроки вернутся в пул.` +
    (squad.status === 'announced' ? '\n⚠️ Команда уже объявлена — игроки получат сообщение, что состав отменён.' : ''),
    kb([
      [{ text: 'Да, расформировать', data: `sq:dy:${d}:${id}` }],
      [{ text: 'Отмена', data: `sq:v:${d}:${id}` }]
    ]));
  return true;
}

async function dissolve(env, query, ctx, d, id) {
  const { doc, agents } = await loadAll(env, d);
  const squad = findSquad(doc, id);
  if (!squad) {
    await answerCallbackQuery(env, query.id, { text: 'Уже расформирована', showAlert: true });
    return showSquads(env, ctx, d);
  }
  await answerCallbackQuery(env, query.id, { text: 'Расформирована' });
  let note = `🗑 Команда «${esc(squad.name)}» расформирована, игроки вернулись в пул.`;
  if (squad.status === 'announced') {
    let failed = 0;
    for (const member of membersOf(squad, doc, agents)) {
      try {
        await sendMessage(env, member.lead.telegram_id, squadDissolvedText(env, { squad }), { keyboard: kb([[menuRow]]) });
      } catch { failed++; }
    }
    if (failed) note += `\n⚠️ Не удалось уведомить: ${failed}.`;
  }
  removeSquad(doc, id);
  await saveDoc(env, d, doc);
  return showSquads(env, ctx, d, note);
}

/* ---------- Текст для канала ---------- */
async function channelText(env, query, ctx, d) {
  const { doc, agents } = await loadAll(env, d);
  const ready = doc.squads.filter((s) => s.status === 'announced');
  if (!ready.length) {
    await answerCallbackQuery(env, query.id, { text: 'Сначала объяви хотя бы одну команду', showAlert: true });
    return true;
  }
  await answerCallbackQuery(env, query.id);
  const numbers = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
  const lines = [`🏆 <b>Compass Arena · ${esc(disciplineLabel(d))}</b>`, 'Составы команд из пула свободных игроков:', ''];
  ready.forEach((squad, index) => {
    lines.push(`${numbers[index] || `${index + 1}.`} <b>${esc(squad.name)}</b>`);
    lines.push(membersOf(squad, doc, agents).map((m) => esc(nickOf(m.lead))).join(' · '));
    lines.push('');
  });
  lines.push('Сетка и расписание — на сайте: https://compassarena.ru');
  await sendMessage(env, ctx.chatId, lines.join('\n'));
  await sendMessage(env, ctx.chatId, '☝️ Это текст для поста в канал — скопируй и опубликуй. Elo и @username в него не попадают.',
    { keyboard: kb([[{ text: '📋 К командам', data: `sq:l:${d}` }]]) });
  return true;
}

/* ============================================================
   Текстовый ввод (название команды)
   ============================================================ */
export async function handleText(env, message, ctx) {
  const state = await getState(env, ctx.userId);
  if (!OWN_STEPS.has(state.step)) return false;
  if (!ctx.isAdmin) {
    await resetState(env, ctx.userId);
    return true;
  }
  const temp = state.temp || {};
  const d = pickDiscipline(env, temp.d);

  if (state.step === STEP_PICK) {
    await sendMessage(env, ctx.chatId, 'Сейчас нужно нажимать на имена игроков кнопками. Выйти — /cancel.');
    return true;
  }

  const name = clean(ctx.text);
  if (!isTeamName(name)) {
    await sendMessage(env, ctx.chatId,
      '⚠️ Название не подошло: 2–30 символов — буквы, цифры, пробел, точка, дефис или подчёркивание. Попробуй ещё раз.');
    return true;
  }

  if (state.step === STEP_NAME) return createFromPick(env, null, ctx, d, name);

  // STEP_RENAME
  const { doc } = await loadAll(env, d);
  const squad = findSquad(doc, Number(temp.id));
  await resetState(env, ctx.userId);
  if (!squad) {
    await sendMessage(env, ctx.chatId, 'Команда не найдена.', { keyboard: kb([[{ text: '📋 К командам', data: `sq:l:${d}` }]]) });
    return true;
  }
  squad.name = name;
  await saveDoc(env, d, doc);
  const note = squad.status === 'announced'
    ? '✅ Название изменено. Игроки получат новое, если отправить состав ещё раз.'
    : '✅ Название изменено.';
  return showSquad(env, { ...ctx, messageId: null }, d, squad.id, note);
}

export async function handlePhoto() {
  return false;
}
