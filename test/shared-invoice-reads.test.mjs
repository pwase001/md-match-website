// One invoice, two collaborations: everything that reads an invoice back.
//
// Combined invoicing broke an assumption that every other action in the app was
// built on -- that a Stripe invoice belongs to exactly one collaboration. The
// invoice_runs row used to be the proof of that; now a combined invoice has one row
// per collaboration in its group, all naming the same invoice id, so "this
// collaboration's open invoice" can be two providers' money.
//
// The dangerous direction is write, not read. Pausing Lola Bello offered to void
// "her" unpaid invoice, which on a combined month is also Olabisi Moriliat's $325
// and Dr Granese's transfer -- and voiding it would leave Olabisi's invoice_runs row
// still claiming 2027-01, so the sweep would never bill the month again and the
// physician would simply go unpaid, with nothing anywhere saying so. Hide Totals and
// Send Catch-Up Payout would each have rewritten or paid a share worked out from one
// collaboration's rate against a total covering the group.
//
// So each of them refuses a shared invoice by name, and says which collaborations
// are on it. Refusing is the right answer rather than a stopgap: replacing a group's
// invoice with one for the remaining members is a deliberate act with a different
// shape, and nothing here should do it as a side effect.
//
// Stripe is stubbed and the database is real (node:sqlite in memory), so the SQL in
// db.js runs for real and nothing is voided, replaced or transferred anywhere.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  handlePauseCollaboration, handleHideTotals, handleCatchupPayout, findPaymentNudges,
} from '../src/worker.js';
import * as db from '../src/db.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const GRANESE = 'acct_1UUd1cHqTETYcs8O';
const CUSTOMER = 'cus_VVDqwVjWXV4C5M';
// January 2027 combined: Lola $400 + Olabisi $325 + $3.99 processing.
const COMBINED_TOTAL = 72899;
// December 2026, Lola alone, before Olabisi's collaboration existed.
const SOLO_TOTAL = 40244;
// 2026-12-15 and 2026-12-29 Eastern; the dates themselves do not matter, only that
// the two invoices differ.
const CREATED = 1797000000;
const DUE = 1798209600;

const LOLA = {
  id: 24, provider_name: 'Lola Bello',
  total_amount_cents: 80414, platform_fee_cents: 20414, processing_fee_cents: 414,
  promo_total_cents: 40244, promo_payout_cents: 30000, promo_processing_fee_cents: 244,
};
const OLABISI = {
  id: 64, provider_name: 'Olabisi Moriliat',
  total_amount_cents: 65384, platform_fee_cents: 20384, processing_fee_cents: 384,
  promo_total_cents: 32699, promo_payout_cents: 22500, promo_processing_fee_cents: 199,
};

// ---- A real database ----

function freshDb() {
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
      stripe_subscription_id TEXT, notes TEXT, updated_at TEXT
    );
    CREATE TABLE invoice_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      collaboration_id INTEGER NOT NULL, period TEXT NOT NULL,
      stripe_invoice_id TEXT, error TEXT,
      UNIQUE(collaboration_id, period)
    );
  `);
  // The real migrations, so the columns these handlers write exist as deployed.
  sqlite.exec(readFileSync(join(ROOT, 'scripts', 'invoice-replacements.sql'), 'utf8'));
  sqlite.exec(readFileSync(join(ROOT, 'scripts', 'catchup-payouts.sql'), 'utf8'));

  sqlite.prepare('INSERT INTO clients (id, full_name, email, stripe_customer_id, combine_invoices) VALUES (?,?,?,?,1)')
    .run(181, 'Neuron Psychiatry', 'Neuronpsychiatry@gmail.com', CUSTOMER);
  sqlite.prepare('INSERT INTO physicians (id, full_name, email, stripe_account_id, transfers_active) VALUES (?,?,?,?,1)')
    .run(63, 'Richard Granese', 'rgranesemd@yahoo.com', GRANESE);

  for (const r of [LOLA, OLABISI]) {
    sqlite.prepare(`INSERT INTO collaborations
      (id, client_id, physician_id, provider_name, status, billing_mode, physician_paid_directly,
       start_date, billing_day, next_invoice_date, payment_terms_days,
       total_amount_cents, platform_fee_cents, processing_fee_cents,
       promo_total_cents, promo_payout_cents, promo_processing_fee_cents, promo_end_date)
      VALUES (?,181,63,?,'active','app_invoice',0,'2026-11-01',1,'2027-02-01',14,?,?,?,?,?,?,'2027-02-01')`)
      .run(r.id, r.provider_name, r.total_amount_cents, r.platform_fee_cents, r.processing_fee_cents,
        r.promo_total_cents, r.promo_payout_cents, r.promo_processing_fee_cents);
  }

  // January is the combined month: one invoice, claimed by both collaborations.
  // December is Lola's alone, from before Olabisi's collaboration existed.
  const claim = sqlite.prepare('INSERT INTO invoice_runs (collaboration_id, period, stripe_invoice_id) VALUES (?,?,?)');
  claim.run(24, '2027-01', 'in_COMBINED');
  claim.run(64, '2027-01', 'in_COMBINED');
  claim.run(24, '2026-12', 'in_SOLO');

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

// in_COMBINED is the January invoice as the sweep would leave it: one destination
// charge for the group, carrying Dr Granese's two shares as a single transfer.
// in_SOLO is December's, open and unpaid, Lola's alone.
function stubStripe({ combinedPaid = false } = {}) {
  const log = [];
  const invoices = {
    in_COMBINED: {
      id: 'in_COMBINED', number: 'NEURON-0002',
      status: combinedPaid ? 'paid' : 'open',
      total: COMBINED_TOTAL, subtotal: COMBINED_TOTAL, amount_due: COMBINED_TOTAL,
      amount_paid: combinedPaid ? COMBINED_TOTAL : 0,
      amount_remaining: combinedPaid ? 0 : COMBINED_TOTAL,
      customer: CUSTOMER, customer_name: 'Neuron Psychiatry',
      customer_email: 'Neuronpsychiatry@gmail.com',
      created: CREATED, due_date: DUE,
      status_transitions: { finalized_at: CREATED, paid_at: combinedPaid ? DUE : null },
      hosted_invoice_url: 'https://invoice.stripe.com/combined',
      lines: {
        data: [
          { description: 'Lola Bello collaboration fee, 2027-01', amount: 40000, currency: 'usd' },
          { description: 'Olabisi Moriliat collaboration fee, 2027-01', amount: 32500, currency: 'usd' },
          { description: 'Processing fee', amount: 399, currency: 'usd' },
        ],
      },
      payments: { data: [{ status: combinedPaid ? 'paid' : 'open', payment: { payment_intent: 'pi_COMBINED' } }] },
    },
    in_SOLO: {
      id: 'in_SOLO', number: 'NEURON-0001', status: 'open',
      total: SOLO_TOTAL, subtotal: SOLO_TOTAL, amount_due: SOLO_TOTAL,
      amount_paid: 0, amount_remaining: SOLO_TOTAL,
      customer: CUSTOMER, customer_name: 'Neuron Psychiatry',
      customer_email: 'Neuronpsychiatry@gmail.com',
      created: CREATED - 2592000, due_date: DUE - 2592000,
      status_transitions: { finalized_at: CREATED - 2592000, paid_at: null },
      hosted_invoice_url: 'https://invoice.stripe.com/solo',
      lines: { data: [{ description: 'Lola Bello collaboration fee, 2026-12', amount: 40000, currency: 'usd' }] },
      payments: { data: [{ status: 'open', payment: { payment_intent: 'pi_SOLO' } }] },
    },
  };
  const intents = {
    pi_COMBINED: {
      id: 'pi_COMBINED', amount: COMBINED_TOTAL,
      status: combinedPaid ? 'succeeded' : 'requires_payment_method',
      // One transfer for the group -- which is also why a catch-up payout is never
      // owed on a combined invoice: the charge already paid the physician.
      transfer_data: { destination: GRANESE, amount: 52500 },
      latest_charge: combinedPaid
        ? {
          id: 'py_COMBINED', status: 'succeeded', amount: COMBINED_TOTAL,
          refunded: false, amount_refunded: 0, disputed: false,
          transfer_data: { destination: GRANESE, amount: 52500 },
        }
        : null,
    },
    pi_SOLO: {
      id: 'pi_SOLO', amount: SOLO_TOTAL, status: 'requires_payment_method',
      transfer_data: { destination: GRANESE, amount: 30000 },
      latest_charge: null,
    },
  };

  return {
    log,
    accounts: { retrieve: async () => ({ capabilities: { transfers: 'active' } }) },
    invoices: {
      retrieve: async (id) => {
        log.push(`retrieve(${id})`);
        if (!invoices[id]) throw new Error(`No such invoice: ${id}`);
        return structuredClone(invoices[id]);
      },
      list: async () => ({
        data: Object.values(invoices).filter((i) => i.status === 'open').map((i) => structuredClone(i)),
      }),
      voidInvoice: async (id) => {
        log.push(`voidInvoice(${id})`);
        invoices[id].status = 'void';
        return { id, status: 'void' };
      },
      create: async () => { throw new Error('no invoice should be created here'); },
      update: async () => { throw new Error('a finalised invoice must never be edited'); },
    },
    paymentIntents: {
      retrieve: async (id) => structuredClone(intents[id]),
    },
    transfers: {
      list: async () => ({ data: [] }),
      create: async () => { throw new Error('no transfer should be created here'); },
    },
  };
}

const env = (DB) => ({ DB, RESEND_API_KEY: 't', STRIPE_SECRET_KEY: 'sk_test' });

function post(path, body) {
  return new Request(`https://md-match.com${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

// Nothing in this suite may send mail; sendEmail posts to Resend via fetch.
async function noMail(fn) {
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (u, i) => { sent.push({ u, i }); return { ok: true, text: async () => '' }; };
  try { return { result: await fn(), sent }; } finally { globalThis.fetch = real; }
}

// ---- What the invoice belongs to ----

test('an invoice knows every collaboration billed on it', async () => {
  const { DB } = freshDb();
  assert.deepEqual(await db.listCollaborationsOnInvoice(DB, 'in_COMBINED'), [24, 64]);
  assert.deepEqual(await db.listCollaborationsOnInvoice(DB, 'in_SOLO'), [24]);
  assert.deepEqual(await db.listCollaborationsOnInvoice(DB, 'in_NOTHING'), []);
});

// ---- Pausing ----

test('pausing one collaboration never voids the invoice the other is billed on', async () => {
  const { sqlite, DB } = freshDb();
  const stripe = stubStripe();

  const res = await handlePauseCollaboration(
    post('/admin/api/collaborations/pause', { collaborationId: 24, voidOpenInvoices: true }),
    env(DB), stripe);
  const body = await res.json();

  assert.equal(body.success, true, JSON.stringify(body));

  // December was Lola's alone, so it goes. January is shared, so it stays.
  assert.deepEqual(body.voided, ['NEURON-0001']);
  assert.deepEqual(body.failedToVoid, []);
  assert.equal(body.sharedNotVoided.length, 1);
  assert.equal(body.sharedNotVoided[0].number, 'NEURON-0002');
  assert.equal(body.sharedNotVoided[0].invoiceId, 'in_COMBINED');
  assert.deepEqual(body.sharedNotVoided[0].collaborationIds, [64]);

  // The thing that would have gone wrong: the combined invoice is still payable, so
  // Olabisi's January and Dr Granese's $525 are untouched.
  assert.ok(!stripe.log.includes('voidInvoice(in_COMBINED)'), 'the shared invoice must not be voided');
  assert.ok(stripe.log.includes('voidInvoice(in_SOLO)'));

  // And her claim on the month still stands, which is what makes the refusal
  // necessary: there is no second chance at billing 2027-01 for her.
  const olabisi = sqlite.prepare('SELECT * FROM invoice_runs WHERE collaboration_id = 64').get();
  assert.equal(olabisi.period, '2027-01');
  assert.equal(olabisi.stripe_invoice_id, 'in_COMBINED');

  // Lola is paused all the same. The invoice is the only thing held back.
  const paused = sqlite.prepare('SELECT status, next_invoice_date FROM collaborations WHERE id = 24').get();
  assert.equal(paused.status, 'paused');
  assert.equal(paused.next_invoice_date, null);
  // Olabisi keeps billing: pausing one provider says nothing about the other.
  assert.equal(sqlite.prepare('SELECT status FROM collaborations WHERE id = 64').get().status, 'active');
});

test('pausing with the shared invoice left alone still reports both outcomes', async () => {
  // Pausing Olabisi, whose only invoice is the combined one: nothing is voided at
  // all, and the answer has to say so rather than read as "no unpaid invoices".
  const { DB } = freshDb();
  const stripe = stubStripe();

  const res = await handlePauseCollaboration(
    post('/admin/api/collaborations/pause', { collaborationId: 64, voidOpenInvoices: true }),
    env(DB), stripe);
  const body = await res.json();

  assert.equal(body.success, true);
  assert.deepEqual(body.voided, []);
  assert.equal(body.sharedNotVoided.length, 1);
  assert.deepEqual(body.sharedNotVoided[0].collaborationIds, [24]);
  assert.ok(!stripe.log.some((c) => c.startsWith('voidInvoice')), 'nothing voided');
});

test('pausing without voiding touches no invoice at all', async () => {
  const { DB } = freshDb();
  const stripe = stubStripe();
  const res = await handlePauseCollaboration(
    post('/admin/api/collaborations/pause', { collaborationId: 24, voidOpenInvoices: false }),
    env(DB), stripe);
  const body = await res.json();

  assert.equal(body.success, true);
  assert.deepEqual(body.voided, []);
  assert.deepEqual(body.sharedNotVoided, []);
  assert.ok(!stripe.log.some((c) => c.startsWith('voidInvoice')));
});

// ---- Hide Totals ----

test('Hide Totals refuses a combined invoice and names the group', async () => {
  const { sqlite, DB } = freshDb();
  const stripe = stubStripe();

  const res = await handleHideTotals(
    post('/admin/api/collaborations/hide-totals', { collaborationId: 24, invoiceId: 'in_COMBINED' }),
    env(DB), stripe);
  const body = await res.json();

  assert.equal(res.status, 409);
  assert.equal(body.success, false);
  assert.match(body.error, /combined invoice covering collaborations 24, 64/);

  // Nothing started: no replacement claimed, no draft, no void.
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM invoice_replacements').get().n, 0);
  assert.ok(!stripe.log.some((c) => c.startsWith('voidInvoice')));
});

// ---- Send Catch-Up Payout ----

test('a paid combined invoice never pays Dr Granese twice', async () => {
  const { sqlite, DB } = freshDb();
  const stripe = stubStripe({ combinedPaid: true });

  const res = await handleCatchupPayout(
    post('/admin/api/collaborations/catchup-payout', { collaborationId: 24, invoiceId: 'in_COMBINED' }),
    env(DB), stripe);
  const body = await res.json();

  assert.equal(res.status, 409);
  assert.equal(body.success, false);
  // The destination-charge check catches it first, which is the real guard; either
  // refusal is correct, and neither may create a transfer.
  assert.match(body.error, /already paid the physician|combined invoice/);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM catchup_payouts').get().n, 0);
});

test('the combined guard holds even if the charge forgets its destination', async () => {
  // Belt and braces: a charge read back without transfer_data -- an older record, or
  // an expansion that came back thin -- must still not produce a payout against an
  // invoice whose money belongs to a group.
  const { sqlite, DB } = freshDb();
  const stripe = stubStripe({ combinedPaid: true });
  const realRetrieve = stripe.paymentIntents.retrieve;
  stripe.paymentIntents.retrieve = async (id) => {
    const intent = await realRetrieve(id);
    if (intent.latest_charge) {
      delete intent.latest_charge.transfer_data;
      delete intent.latest_charge.destination;
    }
    return intent;
  };

  const res = await handleCatchupPayout(
    post('/admin/api/collaborations/catchup-payout', { collaborationId: 24, invoiceId: 'in_COMBINED' }),
    env(DB), stripe);
  const body = await res.json();

  assert.equal(res.status, 409);
  assert.match(body.error, /combined invoice covering collaborations 24, 64/);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM catchup_payouts').get().n, 0);
});

// ---- Due-tomorrow reminders ----

test('a combined invoice falling due produces one reminder, not one per collaboration', async () => {
  const { DB } = freshDb();
  const stripe = stubStripe();
  // The day before the combined invoice is due, in Eastern terms.
  const now = new Date((DUE - 86400) * 1000);

  const { result: nudges } = await noMail(() => findPaymentNudges(env(DB), now, stripe));

  assert.equal(nudges.length, 1, 'one invoice, one nudge, however many collaborations are on it');
  assert.equal(nudges[0].invoice.id, 'in_COMBINED');
  // Addressed from the client record on the invoice's Stripe customer, once.
  assert.equal(nudges[0].email, 'Neuronpsychiatry@gmail.com');
  assert.equal(nudges[0].amount, '$728.99');
});
