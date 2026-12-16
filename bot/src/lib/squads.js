/* ============================================================
   Пул свободных агентов и составные команды («сквады»)
   ------------------------------------------------------------
   Как это работает:
     1. Игрок подаёт заявку «Найти команду» и указывает свой Elo.
     2. Организатор одобряет заявку — игрок попадает в ПУЛ.
     3. Организатор собирает из пула команды по teamSize человек
        (вручную или авто-подбором по Elo) — это «сквады».
     4. Сквад «объявляется»: игроки получают состав и контакты.

   Хранение: в таблице settings, ключ «squads:<discipline>», JSON.
   Отдельной таблицы и миграции не нужно. Сквад хранит только id
   заявок игроков (leads.id) — сами заявки не меняются.

   Структура документа:
     { v: 1, nextId: 4,
       squads: [{ id, name, members: [leadId…], captain: leadId,
                  status: 'draft' | 'announced', createdAt, announcedAt }],
       elo: { "<leadId>": 1850 }           // ручные правки Elo организатором
       , bc: { n, sent: [leadId…], done, at }  // последняя рассылка пулу «не хватает N»
     }
   ============================================================ */

import { getSetting, setSetting, listLeads } from './db.js';
import { teamSizeOf, isSolo } from './domain.js';

const KEY = (discipline) => `squads:${discipline}`;
const MAX_POOL = 100;

/* ============================================================
   Elo
   ============================================================ */

/** «1850», «1 850», «Faceit 1850 elo», «1.850» → 1850; иначе null */
export function parseElo(raw) {
  const match = String(raw == null ? '' : raw).match(/\d[\d\s.,]*\d|\d/);
  if (!match) return null;
  const value = Number(match[0].replace(/\D/g, ''));
  return Number.isSafeInteger(value) && value >= 100 && value <= 30000 ? value : null;
}

/**
 * Elo игрока: ручная правка организатора → поле payload.elo →
 * число из «ранга» или «о себе» (старые заявки, где Elo писали в описании).
 */
export function eloOf(lead, doc) {
  const manual = doc && doc.elo ? Number(doc.elo[lead.id]) : NaN;
  if (Number.isFinite(manual) && manual > 0) return manual;
  const p = lead.payload || {};
  if (Number.isFinite(Number(p.elo)) && Number(p.elo) > 0) return Number(p.elo);
  return parseElo(p.rank) || parseElo(p.note) || null;
}

/** Дисциплины, где у свободного агента спрашиваем Elo (для баланса команд) */
export const usesElo = (discipline) => discipline === 'csgo';

/** Есть ли у дисциплины «пул» (команда больше одного человека) */
export const hasPool = (discipline) => !isSolo(discipline) && teamSizeOf(discipline) > 1;

/* ============================================================
   Хранилище
   ============================================================ */

function emptyDoc() {
  return { v: 1, nextId: 1, squads: [], elo: {} };
}

export async function loadDoc(env, discipline) {
  const raw = await getSetting(env, KEY(discipline), '');
  if (!raw) return emptyDoc();
  try {
    const doc = JSON.parse(raw);
    return {
      v: 1,
      nextId: Number(doc.nextId) || 1,
      squads: Array.isArray(doc.squads) ? doc.squads : [],
      elo: doc.elo && typeof doc.elo === 'object' ? doc.elo : {},
      bc: doc.bc && typeof doc.bc === 'object' && Array.isArray(doc.bc.sent) ? doc.bc : null
    };
  } catch {
    return emptyDoc();
  }
}

export async function saveDoc(env, discipline, doc) {
  await setSetting(env, KEY(discipline), JSON.stringify(doc));
}

/**
 * Всё, что нужно экранам: документ, одобренные свободные агенты и пул.
 * @returns {{doc, agents: Map<number, object>, pool: Array<{lead, elo}>, assigned: Set<number>}}
 */
export async function loadAll(env, discipline) {
  const doc = await loadDoc(env, discipline);
  const leads = await listLeads(env, { status: 'approved', discipline, type: 'free_agent', limit: MAX_POOL });
  const agents = new Map(leads.map((lead) => [lead.id, lead]));
  const assigned = new Set();
  for (const squad of doc.squads) for (const id of squad.members) assigned.add(id);

  const pool = leads
    .filter((lead) => !assigned.has(lead.id))
    .map((lead) => ({ lead, elo: eloOf(lead, doc) }))
    .sort(byEloDesc);
  return { doc, agents, pool, assigned };
}

/** Elo по убыванию, без Elo — в конец, дальше по порядку подачи заявки */
function byEloDesc(a, b) {
  if (a.elo == null && b.elo != null) return 1;
  if (a.elo != null && b.elo == null) return -1;
  if (a.elo !== b.elo) return (b.elo || 0) - (a.elo || 0);
  return a.lead.id - b.lead.id;
}

/* ============================================================
   Статистика и подбор
   ============================================================ */

/** Сумма, среднее и число игроков без Elo */
export function statsOf(entries) {
  const known = entries.filter((e) => e.elo != null);
  const sum = known.reduce((acc, e) => acc + e.elo, 0);
  return {
    count: entries.length,
    known: known.length,
    unknown: entries.length - known.length,
    sum,
    avg: known.length ? Math.round(sum / known.length) : null
  };
}

/** Разница между самой сильной и самой слабой командой по среднему Elo */
export function spreadOf(teams) {
  const avgs = teams.map((team) => statsOf(team).avg).filter((v) => v != null);
  return avgs.length > 1 ? Math.max(...avgs) - Math.min(...avgs) : 0;
}

/**
 * Авто-подбор команд.
 * В игру попадают первые по очереди подачи teamCount*size игроков,
 * остальные — в запас (чтобы никого не «выкидывать» за слабый Elo).
 * variant 0 — «змейка» (1-2-3-3-2-1…), variant 1 — каждый следующий
 * по силе игрок уходит в команду с минимальной суммой.
 * Игрок без Elo считается со средним по пулу.
 * @returns {{teams: Array<Array<{lead, elo}>>, reserve: Array<{lead, elo}>} | null}
 */
export function planTeams(pool, size, variant = 0) {
  const count = Math.floor(pool.length / size);
  if (count < 1) return null;

  const chosen = pool.slice().sort((a, b) => a.lead.id - b.lead.id).slice(0, count * size);
  const reserve = pool.filter((e) => !chosen.includes(e)).sort(byEloDesc);
  const known = chosen.filter((e) => e.elo != null);
  const fill = known.length ? known.reduce((s, e) => s + e.elo, 0) / known.length : 0;
  const power = (e) => (e.elo != null ? e.elo : fill);
  const ordered = chosen.slice().sort((a, b) => power(b) - power(a) || a.lead.id - b.lead.id);

  const teams = Array.from({ length: count }, () => []);
  if (variant % 2 === 0) {
    ordered.forEach((entry, index) => {
      const row = Math.floor(index / count);
      const col = index % count;
      teams[row % 2 === 0 ? col : count - 1 - col].push(entry);
    });
  } else {
    const sums = new Array(count).fill(0);
    for (const entry of ordered) {
      let best = -1;
      for (let i = 0; i < count; i++) {
        if (teams[i].length >= size) continue;
        if (best < 0 || sums[i] < sums[best]) best = i;
      }
      teams[best].push(entry);
      sums[best] += power(entry);
    }
  }
  // Сильнейшая команда первой
  teams.sort((a, b) => (statsOf(b).avg || 0) - (statsOf(a).avg || 0));
  return { teams, reserve };
}

/* ============================================================
   Операции над сквадами (чистые функции над документом)
   ============================================================ */

/** Создать сквад; капитан — игрок с наибольшим Elo */
export function addSquad(doc, { name, entries }) {
  const sorted = entries.slice().sort(byEloDesc);
  const squad = {
    id: doc.nextId++,
    name: String(name || '').trim() || `Команда ${doc.squads.length + 1}`,
    members: entries.map((e) => e.lead.id),
    captain: sorted[0] ? sorted[0].lead.id : null,
    status: 'draft',
    createdAt: new Date().toISOString(),
    announcedAt: null
  };
  doc.squads.push(squad);
  return squad;
}

export const findSquad = (doc, id) => doc.squads.find((s) => s.id === Number(id)) || null;

/** Расформировать: игроки возвращаются в пул */
export function removeSquad(doc, id) {
  const index = doc.squads.findIndex((s) => s.id === Number(id));
  if (index < 0) return null;
  return doc.squads.splice(index, 1)[0];
}

/** Участники сквада как записи {lead, elo} (пропускаем заявки, которых уже нет) */
export function membersOf(squad, doc, agents) {
  return squad.members
    .map((id) => agents.get(id))
    .filter(Boolean)
    .map((lead) => ({ lead, elo: eloOf(lead, doc) }));
}

/** В какой команде игрок (по id заявки) */
export function squadOfLead(doc, leadId) {
  return doc.squads.find((s) => s.members.includes(Number(leadId))) || null;
}
