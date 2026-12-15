// One monthly invoice per client, instead of one per collaboration.
//
// The case this was built for: Neuron Psychiatry (client 181) has Lola Bello under
// Dr Granese and is adding a second provider under the same physician. Two invoices
// a month means two ACH payments and two processing fees; combining them means one
// invoice, one transfer, and one processing fee computed on the combined amount.
//
// The grouping rules are all conditions a single Stripe invoice could not otherwise
// express -- one transfer destination, one due date, one set of payment terms -- so
// most of these tests are about what must NOT be combined. Anything excluded bills
// exactly as it did before, which is the property that makes this safe to ship: a
// client who has not opted in cannot be affected by it at all.
//
// Stripe is stubbed and the database is real (node:sqlite in memory), so the SQL in
// db.js runs for real and no invoice is created anywhere.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  groupDueCollaborations, combinedInvoicePlan, runCollaborationBilling,
  whyNotCombinable, HOUSE_CLIENT_FEE_SHARE, handleOneOffInvoice,
} from '../src/worker.js';
import * as stripeHelpers from '../src/stripe-helpers.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// Collaboration 24 exactly as stored, and Olabisi's to Philip's figures: $325 line,
// $225 payout. Both under Dr Granese's one connected account.
const GRANESE = 'acct_1UUd1cHqTETYcs8O';
const LOLA = {
  id: 24, client_id: 181, physician_id: 63, provider_name: 'Lola Bello',
  total_amount_cents: 80414, platform_fee_cents: 20414, processing_fee_cents: 414,
  promo_total_cents: 40244, promo_payout_cents: 30000, promo_processing_fee_cents: 244,
  promo_end_date: '2027-02-01',
};
const OLABISI = {
  id: 64, client_id: 181, physician_id: 63, provider_name: 'Olabisi Moriliat',
  total_amount_cents: 65384, platform_fee_cents: 20384, processing_fee_cents: 384,
  promo_total_cents: 32699, promo_payout_cents: 22500, promo_processing_fee_cents: 199,
  promo_end_date: '2027-02-01',
};

// ---- A real database ----

function freshDb({ combine = 1, rows = [LOLA, OLABISI], nextInvoiceDate = '2027-01-01' } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE clients (
      id INTEGER PRIMARY KEY, full_name TEXT, email TEXT, stripe_customer_id TEXT,
      combine_invoices INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE physicians (
      id INTEGER PRIMARY KEY, full_name TEXT, email TEXT,
      stripe_account_id TEXT, transfers_active INTEGER DEFAULT 0
    );
    CREATE TABLE collaborations (
      id INTEGER PRIMARY KEY, client_id INTEGER, physician_id INTEGER,
      provider_name TEXT, status TEXT, billing_mode TEXT,
      physician_paid_directly INTEGER NOT NULL DEFAULT 0,
      start_date TEXT, billing_day INTEGER, next_invoice_date TEXT,
      payment_terms_days INTEGER NOT NULL DEFAULT 14,
      total_amount_cents INTEGER, platform_fee_cents INTEGER, processing_fee_cents INTEGER,
      promo_total_cents INTEGER, promo_payout_cents INTEGER,
      promo_processing_fee_cents INTEGER, promo_end_date TEXT,
      stripe_subscription_id TEXT, reminders_muted INTEGER DEFAULT 0,
      notes TEXT, updated_at TEXT
    );
    CREATE TABLE invoice_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      collaboration_id INTEGER NOT NULL, period TEXT NOT NULL,
      stripe_invoice_id TEXT, error TEXT,
      UNIQUE(collaboration_id, period)
    );
    CREATE TABLE billing_block_alerts (
      alert_date TEXT, collaboration_id INTEGER, reason TEXT,
      PRIMARY KEY (alert_date, collaboration_id)
    );
  `);
  sqlite.prepare('INSERT INTO clients (id, full_name, email, stripe_customer_id, combine_invoices) VALUES (?,?,?,?,?)')
    .run(181, 'Neuron Psychiatry', 'Neuronpsychiatry@gmail.com', 'cus_VVDqwVjWXV4C5M', combine);
  sqlite.prepare('INSERT INTO physicians (id, full_name, email, stripe_account_id, transfers_active) VALUES (?,?,?,?,?)')
    .run(63, 'Richard Granese', 'rgranesemd@yahoo.com', GRANESE, 1);

  for (const r of rows) {
    sqlite.prepare(`INSERT INTO collaborations
      (id, client_id, physician_id, provider_name, status, billing_mode, physician_paid_directly,
       start_date, billing_day, next_invoice_date, payment_terms_days,
       total_amount_cents, platform_fee_cents, processing_fee_cents,
       promo_total_cents, promo_payout_cents, promo_processing_fee_cents, promo_end_date)
      VALUES (?,?,?,?,'active','app_invoice',?,?,1,?,?,?,?,?,?,?,?,?)`)
      .run(r.id, r.client_id, r.physician_id, r.provider_name, r.physician_paid_directly ?? 0,
        r.start_date ?? '2026-11-01', r.next_invoice_date ?? nextInvoiceDate,
        r.payment_terms_days ?? 14,
        r.total_amount_cents, r.platform_fee_cents, r.processing_fee_cents,
        r.promo_total_cents, r.promo_payout_cents, r.promo_processing_fee_cents, r.promo_end_date);
  }
  return { sqlite, DB: d1Shim(sqlite) };
}

function d1Shim(sqlite) {
  return {
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...args) { params = args; return stmt; },
        async run() {
          const r = sqlite.prepare(sql).run(...params);
          return { meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } };
        },
        async first() { return sqlite.prepare(sql).get(...params) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...params) }; },
      };
      return stmt;
    },
  };
}

// ---- A Stripe that records rather than charges ----

function stubStripe(faults = {}) {
  const calls = { invoices: [], items: [], accounts: [] };
  let n = 1;
  return {
    calls,
    accounts: {
      retrieve: async (id) => {
        calls.accounts.push(id);
        return { capabilities: { transfers: faults.transfersInactive ? 'inactive' : 'active' } };
      },
    },
    invoices: {
      create: async (p) => {
        if (faults.createFails) throw new Error(faults.createFails);
        const id = `in_T${n++}`;
        calls.invoices.push({ id, ...p });
        return { id };
      },
      finalizeInvoice: async (id) => ({ id, number: `NEURON-000${n}`, status: 'open' }),
    },
    invoiceItems: {
      create: async (p) => { calls.items.push(p); return { id: `ii_T${n++}` }; },
    },
  };
}

const env = (DB) => ({ DB, RESEND_API_KEY: 't', STRIPE_SECRET_KEY: 'sk_test' });

// Nothing in this suite may send mail; sendEmail posts to Resend via fetch.
async function noMail(fn) {
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (u, i) => { sent.push({ u, i }); return { ok: true, text: async () => '' }; };
  try { return { result: await fn(), sent }; } finally { globalThis.fetch = real; }
}

// ---- The case this exists for ----

test('Neuron gets one January invoice for both providers, with one transfer', async () => {
  const { sqlite, DB } = freshDb();
  const stripe = stubStripe();
  const { result: results } = await noMail(() =>
    runCollaborationBilling(env(DB), '2027-01-01', stripe));

  // One invoice, not two.
  assert.equal(stripe.calls.invoices.length, 1, 'expected a single combined invoice');
  const [inv] = stripe.calls.invoices;

  assert.equal(inv.customer, 'cus_VVDqwVjWXV4C5M');
  assert.equal(inv.collection_method, 'send_invoice');
  assert.equal(inv.days_until_due, 14);
  assert.deepEqual(inv.payment_settings.payment_method_types, ['us_bank_account']);
  assert.equal(inv.pending_invoice_items_behavior, 'exclude');

  // One transfer, to Dr Granese, for the sum of both shares: $300 + $225.
  assert.deepEqual(inv.transfer_data, { destination: GRANESE, amount: 52500 });
  assert.ok(!('application_fee_amount' in inv), 'never an application fee');

  // Three lines: one per provider at its own promotional amount, then one fee.
  assert.deepEqual(stripe.calls.items.map((i) => [i.description, i.amount]), [
    ['Lola Bello collaboration fee, 2027-01', 40000],
    ['Olabisi Moriliat collaboration fee, 2027-01', 32500],
    ['Processing fee', 399],
  ]);
  assert.equal(stripe.calls.items.reduce((s, i) => s + i.amount, 0), 72899);

  // One invoice_runs row per collaboration, both naming the same invoice.
  const runs = sqlite.prepare('SELECT * FROM invoice_runs ORDER BY collaboration_id').all();
  assert.equal(runs.length, 2);
  assert.deepEqual(runs.map((r) => r.collaboration_id), [24, 64]);
  assert.ok(runs.every((r) => r.period === '2027-01'));
  assert.equal(new Set(runs.map((r) => r.stripe_invoice_id)).size, 1);
  assert.ok(runs.every((r) => r.error === null));

  // Both schedules advanced to February.
  // Mapped to plain values: node:sqlite hands back null-prototype rows, which
  // deepEqual refuses against object literals however equal the contents are.
  const after = sqlite.prepare('SELECT id, next_invoice_date FROM collaborations ORDER BY id').all();
  assert.deepEqual(after.map((r) => [r.id, r.next_invoice_date]), [
    [24, '2027-02-01'],
    [64, '2027-02-01'],
  ]);

  assert.equal(results.filter((r) => r.combined).length, 2);
  assert.equal(results[0].transferAmountCents, 52500);
  assert.equal(results[0].invoiceTotalCents, 72899);
});

test('the processing fee is computed on the combined subtotal, not summed per collaboration', async () => {
  const { DB } = freshDb();
  const plan = combinedInvoicePlan(
    await rowsDue(DB, '2027-01-01'), '2027-01-01'
  );

  // What each would have carried alone, from its own stored figures.
  const summed = 244 + 199;
  assert.equal(plan.processingFeeCents, 399);
  assert.notEqual(plan.processingFeeCents, summed);

  // It is exactly the gross-up on the summed payout and net fee.
  const expected = stripeHelpers.grossUpTotalCents(52500, 20000, HOUSE_CLIENT_FEE_SHARE, 'app_invoice')
    - 72500;
  assert.equal(plan.processingFeeCents, expected);

  // And it is below the sum, because the ACH cap and the flat fee are per charge.
  assert.ok(plan.processingFeeCents < summed,
    'combining must not cost the client more than billing separately');
  assert.equal(plan.totalCents, 72899);
  assert.equal(plan.physicianShareCents, 52500);
});

async function rowsDue(DB, date) {
  const db = await import('../src/db.js');
  return db.listCollaborationsDueForInvoice(DB, date);
}

test('each collaboration keeps its own promotional period on a shared invoice', async () => {
  // Lola still promotional in January, Olabisi's promo already over.
  const { DB } = freshDb({
    rows: [LOLA, { ...OLABISI, promo_end_date: '2026-12-01' }],
  });
  const plan = combinedInvoicePlan(await rowsDue(DB, '2027-01-01'), '2027-01-01');

  assert.deepEqual(plan.lines.map((l) => [l.amount, l.promotional]), [
    [40000, true],    // intro $400
    [65000, false],   // standard $650
  ]);
  // Shares follow the same rule: promo payout, then total minus platform fee.
  assert.equal(plan.physicianShareCents, 30000 + 45000);
});

// ---- What must never be combined ----

test('a direct-pay collaboration is never combined', async () => {
  const { DB } = freshDb({
    rows: [LOLA, { ...OLABISI, physician_paid_directly: 1 }],
  });
  const { units, notes } = groupDueCollaborations(await rowsDue(DB, '2027-01-01'));
  assert.ok(units.every((u) => !u.combined), 'nothing should combine with a direct-pay row');
  assert.match(notes.find((n) => n.collaborationId === 64).reason, /pays the physician directly/);
});

test('collaborations under different connected accounts are never combined', async () => {
  const { sqlite, DB } = freshDb();
  sqlite.prepare('INSERT INTO physicians (id, full_name, stripe_account_id, transfers_active) VALUES (?,?,?,?)')
    .run(99, 'Someone Else', 'acct_OTHER', 1);
  sqlite.prepare('UPDATE collaborations SET physician_id = 99 WHERE id = 64').run();

  const { units } = groupDueCollaborations(await rowsDue(DB, '2027-01-01'));
  assert.ok(units.every((u) => !u.combined),
    'one invoice has one transfer destination, so two accounts cannot share it');
});

test('collaborations due on different days are never combined', async () => {
  const { DB } = freshDb({ rows: [LOLA, { ...OLABISI, next_invoice_date: '2027-01-15' }] });
  const { units } = groupDueCollaborations(await rowsDue(DB, '2027-01-20'));
  assert.ok(units.every((u) => !u.combined));
});

test('collaborations on different payment terms are never combined', async () => {
  const { DB } = freshDb({ rows: [LOLA, { ...OLABISI, payment_terms_days: 30 }] });
  const { units } = groupDueCollaborations(await rowsDue(DB, '2027-01-01'));
  assert.ok(units.every((u) => !u.combined),
    'one invoice cannot carry two due dates');
});

test('a client who has not opted in bills exactly as before', async () => {
  const { sqlite, DB } = freshDb({ combine: 0 });
  const stripe = stubStripe();
  await noMail(() => runCollaborationBilling(env(DB), '2027-01-01', stripe));

  assert.equal(stripe.calls.invoices.length, 2, 'two collaborations, two invoices');
  for (const inv of stripe.calls.invoices) {
    assert.equal(inv.transfer_data.destination, GRANESE);
    assert.ok(!('application_fee_amount' in inv));
  }
  // Each carries its own stored processing fee, as it always did.
  const amounts = stripe.calls.items.map((i) => i.amount).sort((a, b) => a - b);
  assert.deepEqual(amounts, [199, 244, 32500, 40000]);

  const runs = sqlite.prepare('SELECT * FROM invoice_runs ORDER BY collaboration_id').all();
  assert.equal(new Set(runs.map((r) => r.stripe_invoice_id)).size, 2, 'two distinct invoices');
});

test('an opted-in client with one collaboration bills solo, not as a group of one', async () => {
  const { DB } = freshDb({ rows: [LOLA] });
  const stripe = stubStripe();
  await noMail(() => runCollaborationBilling(env(DB), '2027-01-01', stripe));

  assert.equal(stripe.calls.invoices.length, 1);
  // The solo path's own figures, not a recomputed combined fee.
  assert.deepEqual(stripe.calls.items.map((i) => i.amount), [40000, 244]);
  assert.deepEqual(stripe.calls.invoices[0].transfer_data, { destination: GRANESE, amount: 30000 });
});

test('a row whose stored total does not rebuild under the house share is not combined', async () => {
  // Hand-edited cents: $402.44 stored where the formula gives something else.
  const { DB } = freshDb({ rows: [LOLA, { ...OLABISI, promo_total_cents: 33000 }] });
  const plan = combinedInvoicePlan(await rowsDue(DB, '2027-01-01'), '2027-01-01');
  assert.equal(plan.unverified.length, 1);
  assert.equal(plan.unverified[0].collaborationId, 64);

  // And the sweep declines to combine, billing each on its own instead.
  const stripe = stubStripe();
  await noMail(() => runCollaborationBilling(env(DB), '2027-01-01', stripe));
  assert.equal(stripe.calls.invoices.length, 2, 'declined groups fall back to solo billing');
});

// ---- Failure behaviour ----

test('a month already claimed stands the group down instead of half-billing it', async () => {
  const { sqlite, DB } = freshDb();
  // Olabisi's January was already billed on its own.
  sqlite.prepare("INSERT INTO invoice_runs (collaboration_id, period, stripe_invoice_id) VALUES (64,'2027-01','in_EARLIER')").run();

  const stripe = stubStripe();
  await noMail(() => runCollaborationBilling(env(DB), '2027-01-01', stripe));

  // Lola bills alone; Olabisi skips, already claimed.
  assert.equal(stripe.calls.invoices.length, 1);
  assert.deepEqual(stripe.calls.items.map((i) => i.amount), [40000, 244]);

  const runs = sqlite.prepare('SELECT collaboration_id, stripe_invoice_id FROM invoice_runs ORDER BY collaboration_id').all();
  assert.equal(runs.length, 2);
  assert.equal(runs.find((r) => r.collaboration_id === 64).stripe_invoice_id, 'in_EARLIER',
    'the earlier invoice must not be overwritten');
  assert.ok(runs.find((r) => r.collaboration_id === 24).stripe_invoice_id.startsWith('in_T'));
});

test('a claim taken for a group is released when the group stands down', async () => {
  // Lola claimed first, then Olabisi's claim collides -> Lola's must be given back,
  // or her month sits claimed with no invoice and she silently stops billing.
  const { sqlite, DB } = freshDb();
  sqlite.prepare("INSERT INTO invoice_runs (collaboration_id, period, stripe_invoice_id) VALUES (64,'2027-01','in_EARLIER')").run();

  const stripe = stubStripe();
  await noMail(() => runCollaborationBilling(env(DB), '2027-01-01', stripe));

  const lola = sqlite.prepare("SELECT * FROM invoice_runs WHERE collaboration_id = 24 AND period = '2027-01'").get();
  assert.ok(lola, 'Lola still has a claim');
  assert.ok(lola.stripe_invoice_id, 'and it names a real invoice rather than sitting empty');
});

test('a Stripe failure records the error against every collaboration in the group', async () => {
  const { sqlite, DB } = freshDb();
  const stripe = stubStripe({ createFails: 'Stripe is down' });
  await noMail(() => runCollaborationBilling(env(DB), '2027-01-01', stripe));

  const runs = sqlite.prepare('SELECT * FROM invoice_runs ORDER BY collaboration_id').all();
  assert.equal(runs.length, 2);
  assert.ok(runs.every((r) => r.error === 'Stripe is down'));
  assert.ok(runs.every((r) => r.stripe_invoice_id === null));
  // Months stay claimed on purpose, so nothing double-bills before someone looks.
  const after = sqlite.prepare('SELECT next_invoice_date FROM collaborations WHERE id = 24').get();
  assert.equal(after.next_invoice_date, '2027-01-01', 'the schedule does not advance on failure');
});

test('a payout account that cannot receive blocks the group before any month is claimed', async () => {
  const { sqlite, DB } = freshDb();
  const stripe = stubStripe({ transfersInactive: true });
  await noMail(() => runCollaborationBilling(env(DB), '2027-01-01', stripe));

  assert.equal(stripe.calls.invoices.length, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM invoice_runs').get().n, 0,
    'nothing claimed, so it retries tomorrow once onboarding finishes');
  // Asked once for the shared account, not once per collaboration.
  assert.equal(stripe.calls.accounts.length, 1);
});

// ---- The rule itself ----

test('whyNotCombinable names every condition a shared invoice could not express', () => {
  const ok = {
    combine_invoices: 1, physician_paid_directly: 0,
    stripe_customer_id: 'cus_X', stripe_account_id: 'acct_X',
  };
  assert.equal(whyNotCombinable(ok), null);
  assert.match(whyNotCombinable({ ...ok, combine_invoices: 0 }), /not opted in/);
  assert.match(whyNotCombinable({ ...ok, physician_paid_directly: 1 }), /pays the physician directly/);
  assert.match(whyNotCombinable({ ...ok, stripe_customer_id: null }), /no Stripe customer/);
  assert.match(whyNotCombinable({ ...ok, stripe_account_id: null }), /no connected account/);
});

test('the migration is additive and defaults to off', () => {
  const sql = readFileSync(join(ROOT, 'scripts', 'client-combine-invoices.sql'), 'utf8');
  assert.match(sql, /ALTER TABLE clients ADD COLUMN combine_invoices INTEGER NOT NULL DEFAULT 0/);
  assert.ok(!/DROP|DELETE|UPDATE/i.test(sql), 'a migration must not change existing rows');
});

// ---- A one-off alongside the group ----

test("a one-off for Olabisi's December days leaves the January group intact", async () => {
  // Her collaboration starts mid-December, so her first regular invoice is
  // 2027-01-01 and the days before it go out as a one-off. The thing that must not
  // happen: the one-off consuming 2027-01, or moving her next_invoice_date, either
  // of which would drop her out of January's group and leave Lola billed alone.
  const { sqlite, DB } = freshDb();
  const stripe = stubStripe();

  const request = new Request('https://md-match.com/admin/api/collaborations/one-off-invoice', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ collaborationId: 64, days: 12, onDate: '2026-12-20' }),
  });
  const { result: res } = await noMail(() => handleOneOffInvoice(request, env(DB), stripe));
  const body = await res.json();
  assert.equal(body.success, true, JSON.stringify(body));

  // The period it claimed is a one-off key, not a month. 'oneoff-' can never equal
  // a YYYY-MM, so neither December nor January is claimed by it.
  assert.equal(body.period, 'oneoff-2026-12-20');
  const claimed = sqlite.prepare('SELECT period FROM invoice_runs WHERE collaboration_id = 64').all()
    .map((r) => r.period);
  assert.deepEqual(claimed, ['oneoff-2026-12-20']);
  assert.ok(!claimed.includes('2027-01'));
  assert.ok(!claimed.includes('2026-12'));

  // And the schedule has not moved.
  assert.equal(sqlite.prepare('SELECT next_invoice_date FROM collaborations WHERE id = 64').get()
    .next_invoice_date, '2027-01-01');

  // So January still forms as a group of two, on one invoice. The same stub carries
  // on from the one-off, so the two invoices get distinct ids as Stripe's would --
  // a second stub would start counting again and hand back the same id twice.
  const beforeJanuary = stripe.calls.invoices.length;
  await noMail(() => runCollaborationBilling(env(DB), '2027-01-01', stripe));
  const january = stripe.calls.invoices.slice(beforeJanuary);
  assert.equal(january.length, 1, 'the group still forms');
  assert.deepEqual(stripe.calls.items.filter((i) => i.invoice === january[0].id).map((i) => i.amount),
    [40000, 32500, 399]);
  assert.deepEqual(january[0].transfer_data, { destination: GRANESE, amount: 52500 });

  // Three claims now: the one-off, and January against both collaborations.
  const runs = sqlite.prepare('SELECT collaboration_id, period, stripe_invoice_id FROM invoice_runs ORDER BY collaboration_id, period').all();
  assert.deepEqual(runs.map((r) => [r.collaboration_id, r.period]), [
    [24, '2027-01'],
    [64, '2027-01'],
    [64, 'oneoff-2026-12-20'],
  ]);
  // The one-off is its own invoice; January's is shared.
  const januaryIds = new Set(runs.filter((r) => r.period === '2027-01').map((r) => r.stripe_invoice_id));
  assert.equal(januaryIds.size, 1);
  assert.ok(!januaryIds.has(runs.find((r) => r.period.startsWith('oneoff-')).stripe_invoice_id));
});
