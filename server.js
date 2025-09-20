import 'dotenv/config';
import express from 'express';
import crypto from 'crypto';

const app = express();

// важное: чтобы можно было верифицировать подпись по «сырому телу»
app.use(express.json({
  verify: (req, res, buf) => { req.rawBody = buf; }
}));

const CFG = {
  PORT: Number(process.env.PORT) || 8100,
  HOST: process.env.BIND_HOST || '0.0.0.0',
  DELAY_MS: Number(process.env.MOCK_B_DELAY_MS) || 3000,  // 3s для демонстрации
  FAIL_RATE: Number(process.env.MOCK_B_FAIL_RATE) || 0,
  WEBHOOK_SECRET: process.env.CREDITOR_B_WEBHOOK_SECRET || 'b_secret',
};

function hmac(bodyString) {
  return crypto.createHmac('sha256', CFG.WEBHOOK_SECRET).update(bodyString).digest('hex');
}

app.get('/', (_, res) => {
  res.json({
    ok: true,
    service: 'mock-creditor-b',
    endpoints: ['/apply (POST)', '/b/status/:ref (GET)', '/healthz', '/debug/env'],
  });
});
app.get('/healthz', (_, res) => res.send('ok'));
app.get('/debug/env', (_, res) => {
  res.json({
    PORT: CFG.PORT,
    HOST: CFG.HOST,
    DELAY_MS: CFG.DELAY_MS,
    FAIL_RATE: CFG.FAIL_RATE,
    WEBHOOK_SECRET_SET: Boolean(process.env.CREDITOR_B_WEBHOOK_SECRET),
  });
});

// простое «хранилище» статусов по ref
const pending = new Map();

/**
 * Валидация входящих полей (требуем расширенный набор).
 * Ожидаем структуру loan/applicant/employment/flags/consents/meta (см. описание выше).
 */
function validatePayload(p) {
  const issues = [];

  if (!p?.loan) issues.push('loan is required');
  if (!p?.applicant) issues.push('applicant is required');
  if (!p?.employment) issues.push('employment is required');
  if (!p?.flags) issues.push('flags is required');
  if (!p?.consents) issues.push('consents is required');
  if (!p?.meta) issues.push('meta is required');

  const { loan = {}, applicant = {}, employment = {}, flags = {}, consents = {}, meta = {} } = p || {};

  if (loan.amount_eur == null) issues.push('loan.amount_eur is required');
  if (loan.term_months == null) issues.push('loan.term_months is required');
  if (!meta.deal_id) issues.push('meta.deal_id is required');
  if (!meta.callback_url) issues.push('meta.callback_url is required');

  // базовые контактные
  if (!applicant.email) issues.push('applicant.email is required');
  if (!applicant.phone) issues.push('applicant.phone is required');
  if (!applicant.first_name) issues.push('applicant.first_name is required');
  if (!applicant.last_name) issues.push('applicant.last_name is required');
  if (!applicant.id_code) issues.push('applicant.id_code is required');

  // юридические согласия
  if (typeof consents.legal !== 'boolean') issues.push('consents.legal (boolean) is required');

  // финансы
  if (employment.income_total_eur == null) issues.push('employment.income_total_eur is required');
  if (employment.expenses_eur == null) issues.push('employment.expenses_eur is required');

  return issues;
}

/**
 * Примитивный скоринг:
 * - если нет legal consent → reject
 * - если PEP → manual_review
 * - если (доходы - расходы) < 150 → decline
 * - если гражданство не LV → manual_review
 * - если сумма > 20000 → manual_review
 * - иначе preapproved
 */
function decide(p) {
  const a = p.applicant || {};
  const e = p.employment || {};
  const f = p.flags || {};
  const l = p.loan || {};
  const c = p.consents || {};

  if (!c.legal) return { decision: 'rejected', reason: 'no_legal_consent' };

  const net = Number(e.income_total_eur || 0) - Number(e.expenses_eur || 0);
  if (net < 150) return { decision: 'declined', reason: 'insufficient_net_income' };

  if (f.pep) return { decision: 'manual_review', reason: 'pep' };
  if ((a.citizenship || '').toUpperCase() !== 'LV') return { decision: 'manual_review', reason: 'non_lv_citizenship' };
  if (Number(l.amount_eur || 0) > 20000) return { decision: 'manual_review', reason: 'amount_too_high' };

  return { decision: 'preapproved' };
}

/**
 * Основной вход для заявок Mock B
 * Принимаем расширенный JSON (см. структуру выше), отвечаем 202 + ref, потом шлём webhook.
 */
app.post('/apply', async (req, res) => {
  if (CFG.FAIL_RATE > 0 && Math.random() < CFG.FAIL_RATE) {
    return res.status(500).json({ ok: false, error: 'simulated_failure' });
  }

  const data = req.body || {};
  const issues = validatePayload(data);
  if (issues.length) {
    return res.status(400).json({ ok: false, decision: 'rejected', issues });
  }

  const ref = 'B-' + Date.now();
  const { decision, reason } = decide(data);

  // базовый оффер (если не rejected/declined)
  const offer = (decision === 'preapproved' || decision === 'manual_review') ? {
    amount: Number(data.loan.amount_eur),
    term_months: Number(data.loan.term_months),
    apr: 0.21,
    monthly: 129.99
  } : null;

  const readyAt = Date.now() + CFG.DELAY_MS;
  pending.set(ref, { readyAt, decision, reason, offer, dealId: data.meta.deal_id, callback_url: data.meta.callback_url });

  res.status(202).json({
    ok: true,
    creditor_ref: ref,
    estimated_ready_at: new Date(readyAt).toISOString()
  });

  // отправка webhook по готовности
  setTimeout(async () => {
    const payloadObj = {
      ref,                               // у А было creditor_ref, у B просто ref
      outcome: decision,                 // у A: decision, у B: outcome
      reason: reason || null,
      offer,
      dealId: data.meta.deal_id
    };
    const body = JSON.stringify(payloadObj);
    try {
      const r = await fetch(data.meta.callback_url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-b-signature': hmac(body)    // у B другой заголовок подписи
        },
        body
      });
      console.log('[mock-cred B] webhook →', data.meta.callback_url, r.status);
    } catch (e) {
      console.error('[mock-cred B] webhook error:', e?.message || e);
    }
  }, CFG.DELAY_MS);
});

// простая проверка статуса по ссылке (polling)
app.get('/b/status/:ref', (req, res) => {
  const item = pending.get(req.params.ref);
  if (!item) return res.status(404).json({ ok: false, error: 'unknown_ref' });
  if (Date.now() < item.readyAt) {
    return res.json({ ok: true, status: 'pending' });
  }
  return res.json({
    ok: true,
    status: 'ready',
    outcome: item.decision,
    reason: item.reason || null,
    offer: item.offer
  });
});


// ДОБАВЬ в server.js Mock B

// локальный приёмник вебхуков, чтобы тестить без outbound
let _lastWebhook = null;
app.post('/_sink', (req, res) => {
  _lastWebhook = { at: new Date().toISOString(), headers: req.headers, body: req.body };
  console.log('[mock-b] _sink got webhook:', _lastWebhook);
  res.json({ ok: true });
});
app.get('/_sink/last', (req, res) => res.json(_lastWebhook || { ok: false, note: 'no webhook yet' }));




app.listen(CFG.PORT, CFG.HOST, () => {
  console.log(`[mock-cred B] listening on http://${CFG.HOST}:${CFG.PORT}`);
});
