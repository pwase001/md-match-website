// What a direct-pay invoice calls its single line.
//
// A collaboration the platform does not pay the physician for bills one line, and
// that line has to explain why no physician appears on it. The wording it has
// always carried answers that for an NP collaboration under Ohio's ORC
// 4723.481(C)(2)(n) -- the collaborating physician is paid directly by the client's
// own practice.
//
// A medical director placement billed to a third party is direct-pay by the same
// mechanism and nothing like it in substance: the party invoiced is not a practice,
// need not be in Ohio, and does not employ the physician. invoice_line_label is how
// such a row says what it is instead.
//
// The property worth protecting is the one that made a column necessary rather than
// reusing provider_name: collaborations 47, 48 and 49 all carry a provider_name, so
// labelling from that field would have re-worded three live Ohio invoices -- the
// first of them four days later -- and dropped the sentence they exist to say. A
// row with no label of its own must read exactly as it did before.
//
// Stripe is stubbed and the database is real (node:sqlite in memory), so the SQL in
// db.js runs for real and no invoice is created anywhere.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { runCollaborationBilling, handleOneOffInvoice } from '../src/worker.js';

const OHIO_LINE =
  'MD-Match platform fee — Ohio collaboration (collaborating physician paid directly by your practice)';
const MEDGRID_LABEL = 'HealthSource medical director (Dr. Stanley Mathew, 5 clinics) - MD-Match fee';

// Collaboration 70's shape: $200 platform fee plus the client's half of Stripe's
// cut, no promo, no payout. The figures are not what these tests are about; the
// line description is.
const DIRECT_PAY = {
  total_amount_cents: 20123, platform_fee_cents: 20123, processing_fee_cents: 123,
};

function freshDb({ label = null, providerName = null, amounts = DIRECT_PAY } = {}) {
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
      invoice_line_label TEXT, notes TEXT, updated_at TEXT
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
  sqlite.prepare('INSERT INTO clients (id, full_name, email, stripe_customer_id) VALUES (?,?,?,?)')
    .run(1, 'MedGrid (Brian Skydell)', 'brian@medgrid.com', 'cus_TEST');
  // No connected account: a direct-pay collaboration forwards nothing, so it needs
  // none, and leaving it null proves the billing gate never asks for one.
  sqlite.prepare('INSERT INTO physicians (id, full_name, email, stripe_account_id) VALUES (?,?,?,?)')
    .run(74, 'Stanley Mathew', 'stanley.mathew@unitypoint.org', null);
  sqlite.prepare(`INSERT INTO collaborations
    (id, client_id, physician_id, provider_name, status, billing_mode, physician_paid_directly,
     start_date, billing_day, next_invoice_date, payment_terms_days,
     total_amount_cents, platform_fee_cents, processing_fee_cents, invoice_line_label)
    VALUES (1, 1, 74, ?, 'active', 'app_invoice', 1, '2027-01-04', 4, '2027-01-04', 14, ?, ?, ?, ?)`)
    .run(providerName, amounts.total_amount_cents, amounts.platform_fee_cents,
      amounts.processing_fee_cents, label);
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

function stubStripe() {
  const calls = { invoices: [], items: [] };
  let n = 1;
  return {
    calls,
    accounts: { retrieve: async () => ({ capabilities: { transfers: 'active' } }) },
    invoices: {
      create: async (p) => { const id = `in_T${n++}`; calls.invoices.push({ id, ...p }); return { id }; },
      finalizeInvoice: async (id) => ({ id, number: `MEDGRID-000${n}`, status: 'open' }),
    },
    invoiceItems: { create: async (p) => { calls.items.push(p); return { id: `ii_T${n++}` }; } },
  };
}

const env = (DB) => ({ DB, RESEND_API_KEY: 't', STRIPE_SECRET_KEY: 'sk_test' });

// Nothing in this suite may send mail; sendEmail posts to Resend via fetch.
async function noMail(fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, text: async () => '' });
  try { return await fn(); } finally { globalThis.fetch = real; }
}

const lineDescriptions = (stripe) =>
  stripe.calls.items.filter((i) => i.description !== 'Processing fee').map((i) => i.description);

// ---- The monthly sweep ----

test('a direct-pay row with no label keeps the Ohio wording', async () => {
  // Collaborations 47, 48, 49 and 70 are all in this state, and three of them carry
  // a provider_name -- so this is the case that would have broken had the label been
  // read from that field.
  const { DB } = freshDb({ providerName: 'Stephanie Tiell' });
  const stripe = stubStripe();
  await noMail(() => runCollaborationBilling(env(DB), '2027-01-04', stripe));

  assert.equal(stripe.calls.invoices.length, 1);
  assert.deepEqual(lineDescriptions(stripe), [OHIO_LINE]);
});

test('a direct-pay row with a label bills under it', async () => {
  const { DB } = freshDb({ label: MEDGRID_LABEL, providerName: 'HealthSource medical director' });
  const stripe = stubStripe();
  await noMail(() => runCollaborationBilling(env(DB), '2027-01-04', stripe));

  assert.deepEqual(lineDescriptions(stripe), [MEDGRID_LABEL]);
  assert.ok(!lineDescriptions(stripe).includes(OHIO_LINE), 'no Ohio wording on a placement invoice');
});

test('the labelled invoice still carries no transfer and no application fee', async () => {
  // The label changes what the line says and nothing else: direct-pay means the
  // whole amount settles to the platform.
  const { DB } = freshDb({ label: MEDGRID_LABEL });
  const stripe = stubStripe();
  await noMail(() => runCollaborationBilling(env(DB), '2027-01-04', stripe));

  const [inv] = stripe.calls.invoices;
  assert.ok(!('transfer_data' in inv), 'a direct-pay invoice forwards nothing');
  assert.ok(!('application_fee_amount' in inv), 'never an application fee');
  assert.equal(inv.customer, 'cus_TEST');
  // Fee line plus processing line, summing to the stored total.
  assert.deepEqual(stripe.calls.items.map((i) => [i.description, i.amount]), [
    [MEDGRID_LABEL, 20000],
    ['Processing fee', 123],
  ]);
  assert.equal(stripe.calls.items.reduce((s, i) => s + i.amount, 0), 20123);
});

// ---- Bill One-Off ----

test('a one-off on a labelled row uses the label too', async () => {
  const { DB } = freshDb({ label: MEDGRID_LABEL });
  const stripe = stubStripe();
  const request = new Request('https://md-match.com/admin/api/collaborations/oneoff-invoice', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ collaborationId: 1, amountCents: 20123, onDate: '2027-02-10' }),
  });
  const res = await noMail(() => handleOneOffInvoice(request, env(DB), stripe));
  assert.equal((await res.json()).success, true);

  assert.deepEqual(lineDescriptions(stripe), [MEDGRID_LABEL]);
});

test('a one-off on an unlabelled row still reads as an Ohio collaboration', async () => {
  const { DB } = freshDb({ providerName: 'Daniel Riffe' });
  const stripe = stubStripe();
  const request = new Request('https://md-match.com/admin/api/collaborations/oneoff-invoice', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ collaborationId: 1, amountCents: 20123, onDate: '2027-02-10' }),
  });
  const res = await noMail(() => handleOneOffInvoice(request, env(DB), stripe));
  assert.equal((await res.json()).success, true);

  assert.deepEqual(lineDescriptions(stripe), [OHIO_LINE]);
});

// ---- The migration ----

test('the migration is additive and leaves existing rows alone', async () => {
  const { readFileSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const sql = readFileSync(join(root, 'scripts', 'collaboration-invoice-line-label.sql'), 'utf8');

  assert.match(sql, /ALTER TABLE collaborations ADD COLUMN invoice_line_label TEXT/);
  assert.ok(!/NOT NULL|DEFAULT/i.test(sql.split('\n').filter((l) => !l.startsWith('--')).join('\n')),
    'the column must be nullable with no default, so existing rows keep their wording');
  assert.ok(!/DROP|DELETE|UPDATE/i.test(sql), 'a migration must not change existing rows');
});
