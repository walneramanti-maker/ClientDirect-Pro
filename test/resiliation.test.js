import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFetch as setFetchImpl } from '../src/net.js';
import { config } from '../src/config.js';
import { requestCancellation, addMonths, createPortal, useDb } from '../src/billing.js';
import { openDb } from '../src/db.js';

test('résiliation conforme aux CGV : sans engagement, effet à la fin du mois en cours ; portail sans résiliation en un clic', async () => {
  config.stripeKey = 'sk_test_x'; useDb(openDb(':memory:'));
  const calls = [];
  const start = Date.UTC(2026, 0, 31) / 1000; const periodEnd = Date.UTC(2027, 5, 30) / 1000;
  setFetchImpl(async (url, o = {}) => { calls.push({ url: String(url), body: o.body || '' });
    if (String(url).includes('/subscriptions/') && o.method === 'GET') return new Response(JSON.stringify({ id: 'sub_1', start_date: start, current_period_end: periodEnd }));
    if (String(url).includes('billing_portal/configurations')) return new Response(JSON.stringify({ id: 'bpc_cdp' }));
    if (String(url).includes('billing_portal/sessions')) return new Response(JSON.stringify({ url: 'https://billing.stripe.com/x' }));
    return new Response(JSON.stringify({ id: 'sub_1' })); });
  // Sans engagement (décision du 30/11/2026) : la résiliation prend toujours effet à la fin de la période mensuelle en cours
  const r1 = await requestCancellation({ stripe_sub: 'sub_1' }, Date.UTC(2026, 5, 15));
  assert.equal(r1.during, false); assert.equal(r1.effect, periodEnd * 1000); assert.match(calls.at(-1).body, /cancel_at_period_end=true/);
  assert.doesNotMatch(decodeURIComponent(calls.at(-1).body), /cancel_at=/, 'jamais de date imposée au-delà du mois en cours');
  assert.equal(new Date(addMonths(Date.UTC(2026, 0, 31), 1)).toISOString().slice(0, 10), '2026-02-28');
  // Portail : configuration dédiée, résiliation désactivée
  await createPortal({ stripe_customer: 'cus_1' });
  const conf = calls.find((c) => c.url.includes('billing_portal/configurations')); assert.ok(conf, 'configuration créée');
  assert.match(decodeURIComponent(conf.body), /features\[subscription_cancel\]\[enabled\]=false/);
  assert.match(decodeURIComponent(calls.at(-1).body), /configuration=bpc_cdp/);
});
