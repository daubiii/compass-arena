/* ============================================================
   Платежи ЮKassa: pre_checkout_query и successful_payment
   ------------------------------------------------------------
   Эти апдейты не идут через общий роутер обработчиков (у них
   нет команд и кнопок) — index.js вызывает функции отсюда напрямую.

   Схема по документации ЮKassa для Telegram-ботов:
     sendInvoice → pre_checkout_query (ответ ≤10 секунд) →
     successful_payment → помечаем заявку оплаченной,
     заявка попадает на модерацию, админов уведомляем.
   ============================================================ */

import {
  answerPreCheckoutQuery, inlineKeyboard, notifyAdmins, sendMessage
} from '../lib/telegram.js';
import { getLead, setLeadPayment, resetState } from '../lib/db.js';
import { esc } from '../lib/esc.js';
import { disciplineLabel } from '../lib/domain.js';
import { paymentDoneText, CONTACTS } from '../lib/texts.js';
import { leadIdFromPayload } from '../lib/payments.js';

const kb = inlineKeyboard;
const menuRow = [{ text: '🏠 В меню', data: 'act:menu' }];

/** «Заявка принадлежит отправителю и ждёт оплату» */
async function payableLead(env, telegramId, invoicePayload) {
  const leadId = leadIdFromPayload(invoicePayload);
  const lead = leadId ? await getLead(env, leadId) : null;
  if (!lead) return { error: 'Счёт устарел: заявка не найдена. Открой /my и отправь счёт заново.' };
  if (Number(lead.telegram_id) !== Number(telegramId)) {
    return { error: 'Этот счёт оформлен на другого пользователя.' };
  }
  if (lead.status !== 'pending') {
    return { error: 'Заявка уже не активна — оплата невозможна. Если платёж нужен, напиши организаторам.' };
  }
  if (lead.payload && lead.payload.payment && lead.payload.payment.paid) {
    return { error: 'Эта заявка уже оплачена.' };
  }
  return { lead };
}

/**
 * Предпроверка заказа: Telegram спрашивает «можно ли платить?».
 * Отвечать нужно быстро, поэтому только дешёвые проверки по заявке.
 * @returns {Promise<boolean>} апдейт обработан
 */
export async function onPreCheckoutQuery(env, query) {
  try {
    const { error } = await payableLead(env, query.from.id, query.invoice_payload);
    await answerPreCheckoutQuery(env, query.id, !error, error);
  } catch (err) {
    console.error('[pay] pre_checkout ошибка:', err && err.stack ? err.stack : err);
    try { await answerPreCheckoutQuery(env, query.id, false, 'Техническая ошибка. Попробуй ещё раз через минуту.'); } catch { /* уже не ответить */ }
  }
  return true;
}

/**
 * Успешный платёж: помечаем заявку оплаченной (payload.payment.paid = 1),
 * сообщаем пользователю и организаторам. Заявка с этого момента видна в /leads.
 * @returns {Promise<boolean>} апдейт обработан
 */
export async function onSuccessfulPayment(env, message) {
  const payment = message.successful_payment || {};
  const from = message.from || {};
  const amount = Math.round((payment.total_amount || 0) / 100);

  try {
    const { lead, error } = await payableLead(env, from.id, payment.invoice_payload);

    if (lead && !error) {
      const saved = await setLeadPayment(env, lead.id, from.id, {
        paid: true,
        amountRub: amount,
        currency: payment.currency || 'RUB',
        chargeId: payment.provider_payment_charge_id || '',
        telegramChargeId: payment.telegram_payment_charge_id || '',
        at: new Date().toISOString()
      });

      if (saved) {
        await resetState(env, from.id);
        const label = esc(disciplineLabel(lead.discipline));
        const teamName = esc((lead.payload && lead.payload.name) || '');
        await sendMessage(env, from.id,
          paymentDoneText(env, { leadId: lead.id, label, teamName, amount }),
          { keyboard: kb([[{ text: '📋 Мои заявки', data: 'my:list' }], menuRow]) });

        await notifyAdmins(env,
          `📥 <b>Новая заявка · оплачена ${amount} ₽</b>\n` +
          `${teamName || '—'} · ${label} · заявка <code>#${lead.id}</code>\n` +
          `Платёж ЮKassa: <code>${esc(String(payment.provider_payment_charge_id || '—'))}</code>\n` +
          'Открой /leads для модерации.');
        return true;
      }
    }

    // Платёж вне ожидаемого сценария (уже оплачен, заявка отозвана, счёт чужой).
    // Возврат денег делается вручную в ЛК ЮKassa по provider_payment_charge_id.
    await sendMessage(env, from.id,
      '⚠️ Платёж прошёл, но не удалось привязать его к активной заявке.\n' +
      `Напиши организаторам — разберутся: ${CONTACTS}`,
      { keyboard: kb([menuRow]) });
    await notifyAdmins(env,
      `⚠️ <b>Платёж без привязки к заявке</b>\n` +
      `От: ${from.id} · ${amount} ${esc(String(payment.currency || 'RUB'))}\n` +
      `payload: <code>${esc(String(payment.invoice_payload || '—'))}</code>\n` +
      `Транзакция ЮKassa: <code>${esc(String(payment.provider_payment_charge_id || '—'))}</code>`);
    return true;
  } catch (err) {
    console.error('[pay] successful_payment ошибка:', err && err.stack ? err.stack : err);
    await notifyAdmins(env,
      `⚠️ <b>Ошибка при обработке платежа</b>\n` +
      `От: ${from.id} · ${amount} ₽ · payload: <code>${esc(String(payment.invoice_payload || '—'))}</code>\n` +
      `Текст: <code>${esc(String(err && err.message || err).slice(0, 200))}</code>`);
    return true;
  }
}
