/* ============================================================
   Оплата участия — нативные платежи Telegram, провайдер ЮKassa
   ------------------------------------------------------------
   Схема по документации ЮKassa для ботов:
     sendInvoice → pre_checkout_query → successful_payment.
   Токен провайдера берётся из секрета PAYMENT_PROVIDER_TOKEN
   (BotFather → /mybots → Payments → «Connect ЮKassa: платежи»).

   Чеки 54-ФЗ («Чеки от ЮKassa»): контакт покупателя Telegram
   собирает сам (need_email + send_email_to_provider), состав чека
   передаётся в provider_data.receipt. vat_code: 1 — без НДС,
   переопределяется PAY_VAT_CODE (см. таблицу кодов в документации).
   ============================================================ */

import { disciplineLabel } from './domain.js';

/** Цена участия в рублях (PAY_AMOUNT_RUB), по умолчанию — 2500 */
export function priceRub(env) {
  const value = Number((env && env.PAY_AMOUNT_RUB) || 0);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 2500;
}

/** «2500 ₽» — для текстов и кнопок */
export function priceLabel(env) {
  return `${priceRub(env)} ₽`;
}

/** Сумма в копейках для счёта Telegram */
export function priceMinor(env) {
  return priceRub(env) * 100;
}

/** Провайдер подключён? Пока токена нет — кнопка оплаты показывает пояснение */
export function paymentsEnabled(env) {
  return Boolean(env && env.PAYMENT_PROVIDER_TOKEN);
}

/** Заголовок счёта (лимит Telegram — 32 символа) */
export function invoiceTitle(discipline) {
  return `Участие в турнире ${disciplineLabel(discipline)}`.slice(0, 32);
}

/** Описание счёта (лимит — 255 символов) */
export function invoiceDescription(lead) {
  const team = (lead.payload && lead.payload.name) ? ` «${lead.payload.name}»` : '';
  return `Взнос за участие${team} в турнире Compass Arena Season 2`.slice(0, 255);
}

/** Описание позиции в чеке (лимит ЮKassa — 128 символов) */
function receiptDescription(lead) {
  const team = (lead.payload && lead.payload.name) ? ` «${lead.payload.name}»` : '';
  return `Участие в турнире Compass Arena${team}`.slice(0, 128);
}

/**
 * provider_data для Telegram: состав чека по 54-ФЗ.
 * Контакт покупателя приходим из поля email счёта (need_email).
 */
export function providerData(env, lead) {
  const vat = Number((env && env.PAY_VAT_CODE) || 1) || 1;
  return JSON.stringify({
    receipt: {
      items: [{
        description: receiptDescription(lead),
        quantity: '1.00',
        amount: { value: `${priceRub(env)}.00`, currency: 'RUB' },
        vat_code: vat,
        payment_subject: 'service',
        payment_mode: 'full_payment'
      }]
    }
  });
}

/** Счёт для sendInvoice. payload = «lead:<id>» — по нему находим заявку в pre_checkout */
export function buildInvoice(env, lead) {
  return {
    title: invoiceTitle(lead.discipline),
    description: invoiceDescription(lead),
    payload: `lead:${lead.id}`,
    currency: 'RUB',
    prices: [{ label: 'Взнос за участие', amount: priceMinor(env) }],
    need_email: true,
    send_email_to_provider: true,
    provider_data: providerData(env, lead)
  };
}

/** 'lead:12' → 12, иначе null */
export function leadIdFromPayload(value) {
  const match = /^lead:(\d+)$/.exec(String(value || ''));
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
