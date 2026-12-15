// D1 data access helpers for clients, physicians, and collaborations.

export async function createClient(db, { fullName, email, phone }) {
  const res = await db
    .prepare('INSERT INTO clients (full_name, email, phone) VALUES (?, ?, ?) RETURNING *')
    .bind(fullName, email, phone || null)
    .first();
  return res;
}

export async function getClientByEmail(db, email) {
  return db.prepare('SELECT * FROM clients WHERE email = ?').bind(email).first();
}

export async function getClient(db, id) {
  return db.prepare('SELECT * FROM clients WHERE id = ?').bind(id).first();
}

export async function listClients(db) {
  const res = await db.prepare('SELECT * FROM clients ORDER BY created_at DESC').all();
  return res.results;
}

// Whether this client's collaborations share one monthly invoice. Off for everyone
// until asked for: see scripts/client-combine-invoices.sql.
export async function setClientCombineInvoices(db, id, on) {
  await db
    .prepare("UPDATE clients SET combine_invoices = ? WHERE id = ?")
    .bind(on ? 1 : 0, id)
    .run();
}

export async function setClientStripeCustomerId(db, id, stripeCustomerId) {
  await db.prepare('UPDATE clients SET stripe_customer_id = ? WHERE id = ?').bind(stripeCustomerId, id).run();
}

// The clients behind a set of Stripe customer ids, as a Map keyed by that id.
//
// Finalising an invoice freezes a copy of the address it was issued to, and Stripe
// never updates it afterwards. So an address corrected after an invoice went out is
// precisely the case where the invoice's own copy is wrong -- which is the moment a
// payment reminder matters most. Callers that are about to write to a client read
// the live address through here instead of trusting that snapshot.
//
// Returns a Map rather than rows so a caller holding a list of invoices can resolve
// each one without a query per invoice.
export async function getClientsByStripeCustomerIds(db, stripeCustomerIds) {
  const ids = [...new Set((stripeCustomerIds || []).filter(Boolean))];
  if (!ids.length) return new Map();

  const placeholders = ids.map(() => '?').join(',');
  const res = await db
    .prepare(`SELECT * FROM clients WHERE stripe_customer_id IN (${placeholders})`)
    .bind(...ids)
    .all();
  return new Map(res.results.map((row) => [row.stripe_customer_id, row]));
}

export async function createPhysician(db, { fullName, email, phone }) {
  const res = await db
    .prepare('INSERT INTO physicians (full_name, email, phone) VALUES (?, ?, ?) RETURNING *')
    .bind(fullName, email, phone || null)
    .first();
  return res;
}

export async function getPhysicianByEmail(db, email) {
  return db.prepare('SELECT * FROM physicians WHERE email = ?').bind(email).first();
}

export async function getPhysician(db, id) {
  return db.prepare('SELECT * FROM physicians WHERE id = ?').bind(id).first();
}

export async function getPhysicianByStripeAccountId(db, accountId) {
  return db.prepare('SELECT * FROM physicians WHERE stripe_account_id = ?').bind(accountId).first();
}

export async function listPhysicians(db) {
  const res = await db.prepare('SELECT * FROM physicians ORDER BY created_at DESC').all();
  return res.results;
}

// Every physician email the app sends -- onboarding links included -- reads this
// column, so correcting a Stripe account's email without correcting this one
// would send the replacement link straight back to the wrong address.
export async function updatePhysicianEmail(db, id, email) {
  await db.prepare('UPDATE physicians SET email = ? WHERE id = ?').bind(email, id).run();
}

// Moves a physician onto a freshly created Connect account, remembering the one
// they came off. Written as a single statement so a physician can never be left
// pointing at the new account with no record of the old, or vice versa.
export async function replacePhysicianStripeAccount(db, id, previousAccountId, nextAccountId) {
  await db
    .prepare(`UPDATE physicians
                 SET previous_stripe_account_id = ?,
                     stripe_account_id = ?,
                     onboarding_status = 'started',
                     transfers_active = 0
               WHERE id = ?`)
    .bind(previousAccountId, nextAccountId, id)
    .run();
}

// The collaborations belonging to one physician, with the count of invoice_runs
// rows against each. Resetting a payout account is only safe while none of them
// has billed, so the check needs the runs as well as the statuses.
export async function listCollaborationsForPhysician(db, physicianId) {
  const res = await db
    .prepare(
      `SELECT c.id, c.status, c.stripe_subscription_id, c.start_date,
              (SELECT COUNT(*) FROM invoice_runs r WHERE r.collaboration_id = c.id) AS run_count
         FROM collaborations c
        WHERE c.physician_id = ?
        ORDER BY c.id`
    )
    .bind(physicianId)
    .all();
  return res.results;
}

export async function setPhysicianStripeAccountId(db, id, stripeAccountId) {
  await db.prepare('UPDATE physicians SET stripe_account_id = ?, onboarding_status = ? WHERE id = ?')
    .bind(stripeAccountId, 'started', id)
    .run();
}

export async function setPhysicianTransfersActive(db, stripeAccountId, active) {
  await db
    .prepare('UPDATE physicians SET transfers_active = ?, onboarding_status = ? WHERE stripe_account_id = ?')
    .bind(active ? 1 : 0, active ? 'complete' : 'started', stripeAccountId)
    .run();
}

export async function createCollaboration(db, {
  clientId, physicianId, totalAmountCents, platformFeeCents, applicationFeePercent, startDate,
  paymentTermsDays, providerName, promoPayoutCents, promoTotalCents, promoEndDate, notes,
  billingMode, billingDay, processingFeeCents, promoProcessingFeeCents, physicianPaidDirectly,
}) {
  const res = await db
    .prepare(
      `INSERT INTO collaborations
        (client_id, physician_id, total_amount_cents, platform_fee_cents, application_fee_percent, start_date,
         payment_terms_days, provider_name, promo_payout_cents, promo_total_cents, promo_end_date, notes,
         billing_mode, billing_day, processing_fee_cents, promo_processing_fee_cents,
         physician_paid_directly)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`
    )
    .bind(clientId, physicianId, totalAmountCents, platformFeeCents, applicationFeePercent, startDate,
      paymentTermsDays, providerName || null, promoPayoutCents ?? null, promoTotalCents ?? null,
      promoEndDate || null, notes || null, billingMode || 'subscription', billingDay ?? null,
      processingFeeCents ?? null, promoProcessingFeeCents ?? null,
      physicianPaidDirectly ? 1 : 0)
    .first();
  return res;
}

// The physician's most recent other collaboration, used to describe a new one in
// terms of what they already have -- whether the rate is a step up, a step down,
// or unchanged. Cancelled collaborations are excluded: an arrangement that has
// ended is not a rate anyone is still comparing against.
//
// Returns null for a physician's first collaboration, which the notice reads as
// "nothing to compare to" rather than "same as before".
export async function getPreviousCollaborationForPhysician(db, physicianId, excludeId) {
  return db
    .prepare(
      `SELECT * FROM collaborations
       WHERE physician_id = ? AND id != ? AND status != 'canceled'
       ORDER BY created_at DESC, id DESC
       LIMIT 1`
    )
    .bind(physicianId, excludeId)
    .first();
}

// ---- App-driven monthly invoicing ----
// Collaborations with billing_mode 'app_invoice' are billed by the scheduled
// handler rather than by a Stripe subscription. Rows left on 'subscription' are
// untouched by all of this.

export async function setCollaborationBillingSchedule(db, id, { billingDay, nextInvoiceDate }) {
  await db
    .prepare(`UPDATE collaborations SET billing_day = ?, next_invoice_date = ?,
              updated_at = datetime('now') WHERE id = ?`)
    .bind(billingDay, nextInvoiceDate, id)
    .run();
}

export async function listCollaborationsDueForInvoice(db, onDate) {
  const res = await db
    .prepare(
      `SELECT c.*, cl.full_name AS client_name, cl.email AS client_email,
              cl.stripe_customer_id, cl.combine_invoices,
              p.full_name AS physician_name, p.stripe_account_id
       FROM collaborations c
       JOIN clients cl ON cl.id = c.client_id
       JOIN physicians p ON p.id = c.physician_id
       WHERE c.billing_mode = 'app_invoice'
         AND c.status = 'active'
         AND c.next_invoice_date IS NOT NULL
         AND c.next_invoice_date <= ?
       ORDER BY c.next_invoice_date, c.id`
    )
    .bind(onDate)
    .all();
  return res.results;
}

// Claims a month for a collaboration, returning false when it is already claimed.
// This is the whole defence against billing a client twice for one month: a
// retried cron, a redeploy mid-run, or a manual run racing the scheduled one all
// lose the race here and stop.
export async function claimInvoiceRun(db, collaborationId, period) {
  const res = await db
    .prepare(
      `INSERT INTO invoice_runs (collaboration_id, period) VALUES (?, ?)
       ON CONFLICT(collaboration_id, period) DO NOTHING`
    )
    .bind(collaborationId, period)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

// Gives a claimed month back.
//
// Claiming a group of collaborations for a combined invoice is several inserts and
// cannot be atomic, so a claim that fails part-way has to undo the ones already
// taken -- otherwise a month sits claimed with no invoice behind it and that
// collaboration silently stops billing. Only ever called before anything reaches
// Stripe, which is why deleting the row is safe: there is no invoice to orphan.
export async function releaseInvoiceRun(db, collaborationId, period) {
  await db
    .prepare('DELETE FROM invoice_runs WHERE collaboration_id = ? AND period = ? AND stripe_invoice_id IS NULL')
    .bind(collaborationId, period)
    .run();
}

export async function recordInvoiceRunResult(db, collaborationId, period, { invoiceId, error }) {
  await db
    .prepare(`UPDATE invoice_runs SET stripe_invoice_id = ?, error = ?
              WHERE collaboration_id = ? AND period = ?`)
    .bind(invoiceId || null, error || null, collaborationId, period)
    .run();
}

// Months that were claimed and then failed. These stay claimed on purpose, so they
// need surfacing somewhere a person will see them -- otherwise a collaboration
// quietly stops billing and the first anyone knows is the money not arriving.
export async function listFailedInvoiceRuns(db) {
  const res = await db
    .prepare(
      `SELECT r.*, cl.full_name AS client_name, p.full_name AS physician_name
       FROM invoice_runs r
       JOIN collaborations c ON c.id = r.collaboration_id
       JOIN clients cl ON cl.id = c.client_id
       JOIN physicians p ON p.id = c.physician_id
       WHERE r.stripe_invoice_id IS NULL AND r.error IS NOT NULL
       ORDER BY r.created_at DESC`
    )
    .all();
  return res.results;
}

// Releases a failed month so it can be attempted again. Only safe once somebody
// has checked in Stripe that the failed attempt left no invoice behind.
export async function clearInvoiceRun(db, collaborationId, period) {
  await db
    .prepare('DELETE FROM invoice_runs WHERE collaboration_id = ? AND period = ? AND stripe_invoice_id IS NULL')
    .bind(collaborationId, period)
    .run();
}

// ---- Catch-up payouts ----
// Transfers sent by hand to settle a physician's share of an invoice whose charge
// paid them nothing.

// Records a catch-up payout. The UNIQUE constraints on the invoice and the charge
// make this the last line of defence against paying twice, so a conflict here is
// reported rather than swallowed: the caller has already sent the transfer by this
// point, and a lost row would let somebody send another.
export async function recordCatchupPayout(db, {
  collaborationId, physicianId, stripeAccountId, stripeInvoiceId, stripeChargeId,
  stripeTransferId, amountCents, description,
}) {
  return db
    .prepare(
      `INSERT INTO catchup_payouts
        (collaboration_id, physician_id, stripe_account_id, stripe_invoice_id,
         stripe_charge_id, stripe_transfer_id, amount_cents, description)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`
    )
    .bind(collaborationId, physicianId, stripeAccountId, stripeInvoiceId,
      stripeChargeId, stripeTransferId, amountCents, description || null)
    .first();
}

// Any catch-up payout already recorded for this invoice or this charge. Either one
// matching means the physician has been settled for it.
export async function findCatchupPayout(db, { stripeInvoiceId, stripeChargeId }) {
  return db
    .prepare(`SELECT * FROM catchup_payouts
               WHERE stripe_invoice_id = ? OR stripe_charge_id = ?`)
    .bind(stripeInvoiceId || '', stripeChargeId || '')
    .first();
}

export async function listCatchupPayouts(db) {
  const res = await db
    .prepare('SELECT * FROM catchup_payouts ORDER BY created_at DESC')
    .all();
  return res.results;
}

// ---- Invoices reissued to hide an NP's total from their physician ----

// Claims the old invoice before anything is sent to Stripe.
//
// Replacing an invoice is three Stripe writes -- create, finalise, void -- and the
// void cannot be undone. The UNIQUE on old_invoice_id is what stops a second click
// starting a second replacement while the first is still in flight; checking the
// old invoice's status first would not, because two clicks a moment apart both read
// it as open. Same reasoning as claimInvoiceRun taking the month before billing it.
//
// Returns the existing row instead of claiming when there is one, so the caller can
// say what became of the earlier attempt rather than silently refusing.
export async function claimInvoiceReplacement(db, {
  collaborationId, period, oldInvoiceId, oldInvoiceNumber, shareCents, totalCents,
}) {
  const res = await db
    .prepare(
      `INSERT INTO invoice_replacements
        (collaboration_id, period, old_invoice_id, old_invoice_number,
         share_cents, total_cents)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(old_invoice_id) DO NOTHING`
    )
    .bind(collaborationId, period || null, oldInvoiceId, oldInvoiceNumber || null,
      shareCents, totalCents)
    .run();
  if ((res.meta?.changes ?? 0) > 0) return { claimed: true, existing: null };
  return { claimed: false, existing: await findInvoiceReplacement(db, oldInvoiceId) };
}

export async function findInvoiceReplacement(db, oldInvoiceId) {
  return db
    .prepare('SELECT * FROM invoice_replacements WHERE old_invoice_id = ?')
    .bind(oldInvoiceId)
    .first();
}

// Moves a claim along. Every stage is written before the Stripe call that would
// advance it is reported as done, so a row that stops short names the last step
// known to have succeeded.
export async function setInvoiceReplacementStage(db, oldInvoiceId, stage, fields = {}) {
  const { newInvoiceId, newInvoiceNumber, error } = fields;
  await db
    .prepare(
      `UPDATE invoice_replacements
          SET stage = ?,
              new_invoice_id = COALESCE(?, new_invoice_id),
              new_invoice_number = COALESCE(?, new_invoice_number),
              error = ?,
              completed_at = CASE WHEN ? = 'done' THEN datetime('now') ELSE completed_at END
        WHERE old_invoice_id = ?`
    )
    .bind(stage, newInvoiceId || null, newInvoiceNumber || null, error || null,
      stage, oldInvoiceId)
    .run();
}

// Drops the claim, so the button can be used again.
//
// Only ever called where Stripe has been put back to exactly its starting state --
// no draft left behind, the original still open and untouched. A replacement that
// got as far as finalising keeps its row, because something then exists in Stripe
// that a retry would duplicate.
export async function discardInvoiceReplacement(db, oldInvoiceId) {
  await db
    .prepare('DELETE FROM invoice_replacements WHERE old_invoice_id = ?')
    .bind(oldInvoiceId)
    .run();
}

export async function listInvoiceReplacements(db) {
  const res = await db
    .prepare('SELECT * FROM invoice_replacements ORDER BY created_at DESC')
    .all();
  return res.results;
}

// The sweep's claim on the month an invoice was billed for. Read so the claim can be
// repointed at a replacement: the month must stay claimed -- otherwise the sweep
// bills it again -- while no longer naming an invoice that has been voided.
export async function findInvoiceRunByInvoiceId(db, collaborationId, invoiceId) {
  return db
    .prepare(`SELECT * FROM invoice_runs
               WHERE collaboration_id = ? AND stripe_invoice_id = ?`)
    .bind(collaborationId, invoiceId)
    .first();
}

export async function repointInvoiceRun(db, collaborationId, oldInvoiceId, newInvoiceId) {
  const res = await db
    .prepare(`UPDATE invoice_runs SET stripe_invoice_id = ?
               WHERE collaboration_id = ? AND stripe_invoice_id = ?`)
    .bind(newInvoiceId, collaborationId, oldInvoiceId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

// Claims today's blocked-billing alert for one collaboration, returning false when
// it is already claimed. The sweep fires three times on a Monday and every firing
// would otherwise report the same stuck collaboration again.
export async function claimBillingBlockAlert(db, alertDate, collaborationId, reason) {
  const res = await db
    .prepare(
      `INSERT INTO billing_block_alerts (alert_date, collaboration_id, reason)
       VALUES (?, ?, ?)
       ON CONFLICT(alert_date, collaboration_id) DO NOTHING`
    )
    .bind(alertDate, collaborationId, reason || null)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

// Claims one nudge for one invoice, returning false if it is already claimed.
// The scheduled handler fires several times on a Monday and every firing would
// otherwise draft the same reminder again.
export async function claimPaymentNudge(db, stripeInvoiceId, kind) {
  const res = await db
    .prepare(
      `INSERT INTO payment_nudges (stripe_invoice_id, kind) VALUES (?, ?)
       ON CONFLICT(stripe_invoice_id, kind) DO NOTHING`
    )
    .bind(stripeInvoiceId, kind)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function getCollaboration(db, id) {
  return db.prepare('SELECT * FROM collaborations WHERE id = ?').bind(id).first();
}

export async function listCollaborations(db) {
  const res = await db
    .prepare(
      `SELECT c.*, cl.full_name AS client_name, cl.email AS client_email,
              p.full_name AS physician_name, p.email AS physician_email, p.transfers_active
       FROM collaborations c
       JOIN clients cl ON cl.id = c.client_id
       JOIN physicians p ON p.id = c.physician_id
       ORDER BY c.created_at DESC`
    )
    .all();
  return res.results;
}

export async function setCollaborationClientPaymentReady(db, id, ready) {
  await db
    .prepare("UPDATE collaborations SET client_payment_method_ready = ?, updated_at = datetime('now') WHERE id = ?")
    .bind(ready ? 1 : 0, id)
    .run();
}

export async function activateCollaboration(db, id, stripeSubscriptionId) {
  await db
    .prepare("UPDATE collaborations SET status = 'active', stripe_subscription_id = ?, updated_at = datetime('now') WHERE id = ?")
    .bind(stripeSubscriptionId, id)
    .run();
}

// Puts a collaboration back to where it sat before it was ever activated, so the
// same Activate button restarts it. The subscription id and the billing schedule
// are cleared alongside the status: the id would point at a cancelled
// subscription, and a next_invoice_date left behind would backdate the resume.
export async function pauseCollaboration(db, id) {
  await db
    .prepare(`UPDATE collaborations
                 SET status = 'paused', stripe_subscription_id = NULL,
                     next_invoice_date = NULL, updated_at = datetime('now')
               WHERE id = ?`)
    .bind(id)
    .run();
}

// Every month this collaboration has claimed, billed or failed alike. Resuming has
// to step over them: a claimed period can never bill again, so a resume pointing at
// one would leave the collaboration picked up by the sweep every day and invoiced
// by it never.
export async function listClaimedPeriods(db, collaborationId) {
  const res = await db
    .prepare('SELECT period FROM invoice_runs WHERE collaboration_id = ?')
    .bind(collaborationId)
    .all();
  return res.results.map((r) => r.period);
}

// The invoices this collaboration actually issued. Read from what the app recorded
// rather than from the client's invoice list in Stripe, which would also return
// invoices belonging to that client's other collaborations.
export async function listCollaborationInvoiceIds(db, collaborationId) {
  const res = await db
    .prepare(`SELECT DISTINCT stripe_invoice_id FROM invoice_runs
               WHERE collaboration_id = ? AND stripe_invoice_id IS NOT NULL`)
    .bind(collaborationId)
    .all();
  return res.results.map((r) => r.stripe_invoice_id);
}

// Every collaboration recorded against one Stripe invoice, ascending. Normally one;
// a combined invoice carries a line for each collaboration in its group and so has
// a claim row for each of them, all pointing at the same invoice id. Anything that
// reads an invoice back and then acts on it -- voiding it, replacing it, paying a
// share of it -- has to ask this before it treats the invoice as one
// collaboration's, because the money on it belongs to several.
export async function listCollaborationsOnInvoice(db, invoiceId) {
  const res = await db
    .prepare(`SELECT DISTINCT collaboration_id FROM invoice_runs
               WHERE stripe_invoice_id = ? ORDER BY collaboration_id`)
    .bind(invoiceId)
    .all();
  return res.results.map((r) => r.collaboration_id);
}

// The dates that say when a collaboration starts and when its promotional rate
// ends, moved together with the day of the month it bills on.
//
// next_invoice_date is cleared rather than set. Activation works it out, stepping
// over any month already claimed, and a value left here from the previous schedule
// would survive that and bill against the old date.
export async function setCollaborationStartDate(db, id, { startDate, billingDay, promoEndDate }) {
  await db
    .prepare(`UPDATE collaborations
                 SET start_date = ?, billing_day = ?, promo_end_date = ?,
                     next_invoice_date = NULL, updated_at = datetime('now')
               WHERE id = ?`)
    .bind(startDate, billingDay, promoEndDate ?? null, id)
    .run();
}

export async function setCollaborationStatus(db, id, status) {
  await db
    .prepare("UPDATE collaborations SET status = ?, updated_at = datetime('now') WHERE id = ?")
    .bind(status, id)
    .run();
}

export async function getCollaborationBySubscriptionId(db, subscriptionId) {
  return db.prepare('SELECT * FROM collaborations WHERE stripe_subscription_id = ?').bind(subscriptionId).first();
}

// ---- Reminder-only pairings ----
// Collaborations people have that MD-Match does not bill for. They exist purely
// so the monthly compliance reminder reaches both sides.

export async function listReminderPairings(db) {
  const res = await db
    .prepare('SELECT * FROM reminder_pairings WHERE active = 1 ORDER BY created_at DESC')
    .all();
  return res.results;
}

export async function createReminderPairing(db, { physicianName, physicianEmail, providerName, providerEmail }) {
  return db
    .prepare(
      `INSERT INTO reminder_pairings (physician_name, physician_email, provider_name, provider_email)
       VALUES (?, ?, ?, ?) RETURNING *`
    )
    .bind(physicianName, physicianEmail, providerName, providerEmail)
    .first();
}

// Kept as a flag rather than a delete so a pairing can be restored, and so the
// record of who was being reminded survives.
export async function deactivateReminderPairing(db, id) {
  await db.prepare('UPDATE reminder_pairings SET active = 0 WHERE id = ?').bind(id).run();
}

// ---- Reminder send log ----
// One row per pairing per month, so a redeploy, a repeated click or a manual run
// followed by the scheduled one cannot email the same people twice.

export async function listReminderSends(db, period) {
  const res = await db.prepare('SELECT * FROM reminder_sends WHERE period = ?').bind(period).all();
  return res.results;
}

export async function recordReminderSend(db, { period, pairingKey, physicianEmail, providerEmail, emailsSent, trigger }) {
  await db
    .prepare(
      `INSERT INTO reminder_sends (period, pairing_key, physician_email, provider_email, emails_sent, trigger)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(period, pairing_key) DO UPDATE SET
         emails_sent = emails_sent + excluded.emails_sent,
         trigger = excluded.trigger,
         sent_at = datetime('now')`
    )
    .bind(period, pairingKey, physicianEmail || null, providerEmail || null, emailsSent, trigger)
    .run();
}

// ---- Bounces and complaints ----
// Written by the Resend webhook. A reminder that Resend accepted can still fail
// at the recipient's server minutes later, which nothing else in the app sees.

export async function recordEmailBounce(db, { eventType, emailId, recipient, subject, reason, occurredAt }) {
  await db
    .prepare(
      `INSERT INTO email_bounces (event_type, email_id, recipient, subject, reason, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(email_id, event_type) DO NOTHING`
    )
    .bind(eventType, emailId || null, recipient, subject || null, reason || null, occurredAt)
    .run();
}

export async function listEmailBouncesSince(db, since) {
  const res = await db
    .prepare('SELECT * FROM email_bounces WHERE occurred_at >= ? ORDER BY occurred_at DESC')
    .bind(since)
    .all();
  return res.results;
}

// A collaboration can be excluded from the monthly reminder without being
// cancelled: cancelling ends the Stripe subscription, which is a billing
// decision, not a reminder one.
export async function setCollaborationRemindersMuted(db, id, muted) {
  await db
    .prepare("UPDATE collaborations SET reminders_muted = ?, updated_at = datetime('now') WHERE id = ?")
    .bind(muted ? 1 : 0, id)
    .run();
}
