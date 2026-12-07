/**
 * Migration 120 — Debenture 6, the December tranche.
 *
 * The migration's OWN sql is executed here, not a paraphrase of it: it runs
 * against a live book, moves real money between series and re-anchors eleven
 * maturities, so what it does in a test has to be what it will do on the box.
 *
 * What it must get right is mostly what it must NOT touch:
 *
 *   · amounts, rates, tenure and SCHEDULE ROWS are not altered at all — the
 *     maturity rebuild belongs to realign-maturity-to-series, which runs the
 *     interest engine, and a migration that touched a schedule row would be
 *     doing interest arithmetic in SQL;
 *   · November money stays in Debenture 5, and Debenture 1-4 are not touched;
 *   · a rejected December intent stays behind — there is no money to re-file;
 *   · it refuses outright rather than half-moving: twice over, on a settled
 *     maturity, and on a database that has no Debenture book at all.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startTestServer, type TestCtx } from './helpers/server.js';

let ctx: TestCtx;
let schemeId: number;
let deb5: number;
/** The December investment whose settled maturity made the migration refuse,
 *  cleared afterwards so it moves with the rest. Named at module scope because
 *  the audit assertion further down has to account for it. */
let settled: { app: number; line: number; customer: number };

/** Run the migration file. It is a single guarded DO block. */
async function runMigration() {
  const sql = readFileSync(
    fileURLToPath(new URL('../src/db/migrations/120_debenture_6_for_december.sql', import.meta.url)),
    'utf8');
  await ctx.db.query(sql.split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n').trim());
}

const rnd = () => Math.floor(Math.random() * 1e9);

const mkSeries = async (code: string, close: string | null, status: string, visible: boolean) =>
  Number((await ctx.db.query<{ id: string }>(
    `INSERT INTO series (code, name, status, close_date, deemed_date, is_subordinate, visible_in_app)
     VALUES ($1, $1, $2, $3, $3, TRUE, $4) RETURNING id`, [code, status, close, visible])).rows[0]!.id);

/** An investment placed directly, so the fixture can set its money date freely. */
async function place(
  seriesId: number, received: string | null, amount: number, status = 'Active', name?: string,
): Promise<{ app: number; line: number; customer: number }> {
  const customer = Number((await ctx.db.query<{ id: string }>(
    `INSERT INTO customers (full_name, customer_code, phone) VALUES ($1, $2, '9550000000') RETURNING id`,
    [name ?? `Deb6 ${received ?? 'none'} ${amount} ${rnd()}`, `D6C${rnd()}`])).rows[0]!.id);
  const app = Number((await ctx.db.query<{ id: string }>(
    `INSERT INTO applications (application_no, customer_id, series_id, status, total_amount, date_money_received, maturity_date, product_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'ncd') RETURNING id`,
    [`APP-D6-${rnd()}`, customer, seriesId, status, amount, received, received ? '2029-11-30' : null])).rows[0]!.id);
  const line = Number((await ctx.db.query<{ id: string }>(
    `INSERT INTO application_lines (application_id, scheme_id, amount, outstanding_amount, coupon_rate_pct, tenure_months, payout_frequency, status, date_money_received, maturity_date)
     VALUES ($1, $2, $3, $3, 13, 36, 'Monthly', 'Active', $4, $5) RETURNING id`,
    [app, schemeId, amount, received, received ? '2029-11-30' : null])).rows[0]!.id);
  return { app, line, customer };
}

/** One Redemption row, so a line has a tail the realign script could move. */
async function tailRow(h: { app: number; line: number }, status = 'Scheduled', batchId: number | null = null) {
  await ctx.db.query(
    `INSERT INTO disbursement_schedule (line_id, application_id, due_date, due_type, gross_amount, tds_amount, net_amount, status, batch_id)
     VALUES ($1, $2, '2029-11-30', 'Redemption', 100, 0, 100, $3, $4)`,
    [h.line, h.app, status, batchId]);
}

const seriesOf = async (appId: number) => Number((await ctx.db.query<{ series_id: string }>(
  'SELECT series_id FROM applications WHERE id = $1', [appId])).rows[0]!.series_id);
const idOfCode = async (code: string) => (await ctx.db.query<{ id: string }>(
  'SELECT id FROM series WHERE code = $1', [code])).rows[0]?.id;
const seriesRow = async (code: string) => (await ctx.db.query<Record<string, unknown>>(
  `SELECT status, is_subordinate, visible_in_app, close_date::text AS close_date,
          deemed_date::text AS deemed_date, opened_at
     FROM series WHERE code = $1`, [code])).rows[0]!;

beforeAll(async () => {
  ctx = await startTestServer();
  schemeId = Number((await ctx.db.query("SELECT id FROM schemes WHERE code = 'NCD-DEMO'")).rows[0]!.id);
});
afterAll(async () => { await ctx.close(); });

// ── 1. A database with no Debenture book ───────────────────────────────────
describe('migration 120 on a database with no Debenture book', () => {
  it('is a clean no-op rather than an exception', async () => {
    // A fresh install and every test database start here. Raising instead would
    // abort server startup, which is how an earlier draft of migration 107 broke.
    await expect(runMigration()).resolves.not.toThrow();
    expect(await idOfCode('Debenture 6')).toBeUndefined();
  });
});

// ── 2. It refuses rather than stranding a settled maturity ──────────────────
describe('migration 120 with a December maturity already settled', () => {
  beforeAll(async () => {
    // The three schemes the migration links BY CODE, plus the retired one
    // Debenture 5 still names — so the test proves both halves: the live three
    // are linked, and the dead one is not copied across.
    const mkScheme = async (code: string, months: number, rate: number, freq: string, active: boolean) =>
      Number((await ctx.db.query<{ id: string }>(
        `INSERT INTO schemes (code, name, tenure_months, payout_frequency, coupon_rate_pct, is_active)
         VALUES ($1, $1, $2, $3, $4, $5) RETURNING id`, [code, months, freq, rate, active])).rows[0]!.id);
    await mkScheme('13_M36_MONTHLY', 36, 13, 'Monthly', true);
    await mkScheme('20%', 60, 20, 'AtMaturity', true);
    await mkScheme('13_M60_MONTHLY', 60, 13, 'Monthly', true);
    const retired = await mkScheme('13_M36_13', 36, 13, 'Monthly', false);

    await mkSeries('Debenture 1', '2026-07-31', 'Closed', false);
    await mkSeries('Debenture 2', '2026-08-31', 'Closed', false);
    await mkSeries('Debenture 3', '2026-09-30', 'Closed', false);
    await mkSeries('Debenture 4', '2026-10-31', 'Closed', false);
    deb5 = await mkSeries('Debenture 5', '2026-11-30', 'Open', true);
    // Debenture 5's own link, which must NOT be copied: the scheme behind it has
    // since been retired, and copying would publish a dead scheme to the app.
    await ctx.db.query('INSERT INTO series_schemes (series_id, scheme_id) VALUES ($1, $2)', [deb5, retired]);
    settled = await place(deb5, '2026-12-02', 400000);
    await tailRow(settled, 'Paid');
  });

  it('refuses, because realign-maturity-to-series could never re-date it', async () => {
    // Moving it would file the investment under a series whose maturity can
    // never be applied to it: the script only moves a maturity FORWARD and
    // refuses a paid or batched tail outright.
    await expect(runMigration()).rejects.toThrow(/already paid or batched/i);
  });

  it('left Debenture 6 uncreated and the investment where it was', async () => {
    // The whole migration is one DO block, so a raise rolls all of it back.
    expect(await idOfCode('Debenture 6')).toBeUndefined();
    expect(await seriesOf(settled.app)).toBe(deb5);
    expect(await seriesRow('Debenture 5')).toMatchObject({ status: 'Open', visible_in_app: true });
  });

  it('refuses on a batched tail too, not only a paid one', async () => {
    await ctx.db.query("UPDATE disbursement_schedule SET status = 'Scheduled', batch_id = 77 WHERE line_id = $1", [settled.line]);
    await expect(runMigration()).rejects.toThrow(/already paid or batched/i);
    // Clear it so the fixture below can run: this investment is now an ordinary
    // December one and must move with the rest.
    await ctx.db.query("UPDATE disbursement_schedule SET status = 'Scheduled', batch_id = NULL WHERE line_id = $1", [settled.line]);
  });
});

// ── 3. The real roll-forward ───────────────────────────────────────────────
describe('migration 120 opens Debenture 6 and moves December money', () => {
  const h: Record<string, { app: number; line: number; customer: number }> = {};
  let deb6: number;

  beforeAll(async () => {
    // December money, in every shape it comes in.
    h.decActive = await place(deb5, '2026-12-01', 500000);
    h.decFirstOfMonth = await place(deb5, '2026-12-01', 1000000);
    h.decPending = await place(deb5, '2026-12-04', 300000, 'PendingApproval');
    // Must NOT move:
    h.novLastDay = await place(deb5, '2026-11-30', 700000);
    h.novMid = await place(deb5, '2026-11-12', 200000);
    h.decRejected = await place(deb5, '2026-12-03', 600000, 'Rejected');
    h.decCancelled = await place(deb5, '2026-12-03', 600000, 'Cancelled');
    h.noDate = await place(deb5, null, 100000);
    h.earlierTranche = await place(Number(await idOfCode('Debenture 4')), '2026-10-09', 900000);

    await tailRow(h.decActive);
    await tailRow(h.novLastDay);

    // Certificate numbers already minted in Debenture 5 (the owner's book had
    // eight of these on 3 December):
    //  · onlyDecember holds nothing else there, so the number must FOLLOW it;
    //  · bothMonths keeps its number for the November holding.
    h.onlyDecember = await place(deb5, '2026-12-02', 100000, 'Active', `Only December ${rnd()}`);
    h.bothMonthsNov = await place(deb5, '2026-11-18', 100000, 'Active', `Both months ${rnd()}`);
    h.bothMonthsDec = { ...(await place(deb5, '2026-12-02', 100000)), customer: h.bothMonthsNov.customer };
    await ctx.db.query('UPDATE applications SET customer_id = $1 WHERE id = $2',
      [h.bothMonthsNov.customer, h.bothMonthsDec.app]);
    await ctx.db.query(
      `INSERT INTO consolidated_bonds (customer_id, series_id, bond_serial_no) VALUES ($1, $2, $3), ($4, $2, $5)`,
      [h.onlyDecember.customer, deb5, 'DC/2026/SD/09001', h.bothMonthsNov.customer, 'DC/2026/SD/09002']);

    await runMigration();
    deb6 = Number(await idOfCode('Debenture 6'));
  });

  it('creates Debenture 6 as the December tranche, subordinate and open', async () => {
    const s = await seriesRow('Debenture 6');
    // close_date IS the deemed date of allotment (migration 108): it prints on
    // the certificate as the Effective Date and maturity is measured from it.
    expect(s).toMatchObject({
      status: 'Open', is_subordinate: true, visible_in_app: true,
      close_date: '2026-12-31', deemed_date: '2026-12-31',
    });
    // Left NULL, as it is on Debenture 1-5, so the dashboard's series window
    // falls back to the close date exactly as theirs do.
    expect(s.opened_at).toBeNull();
  });

  it('offers the schemes that are live, not the retired one Debenture 5 still names', async () => {
    const codes = (await ctx.db.query<{ code: string }>(
      `SELECT sc.code FROM series_schemes ss JOIN schemes sc ON sc.id = ss.scheme_id
        WHERE ss.series_id = $1 ORDER BY sc.code`, [deb6])).rows.map((r) => r.code);
    expect(codes).toEqual(['13_M36_MONTHLY', '13_M60_MONTHLY', '20%']);
    // Not copied from Debenture 5, which still names a scheme retired since.
    expect(codes).not.toContain('13_M36_13');
    // Debenture 5's own link is left exactly as it was.
    const deb5Codes = (await ctx.db.query<{ code: string }>(
      `SELECT sc.code FROM series_schemes ss JOIN schemes sc ON sc.id = ss.scheme_id
        WHERE ss.series_id = $1`, [deb5])).rows.map((r) => r.code);
    expect(deb5Codes).toEqual(['13_M36_13']);
  });

  it('moves every live investment whose money landed on or after 1 December', async () => {
    expect(await seriesOf(h.decActive!.app)).toBe(deb6);
    expect(await seriesOf(h.decFirstOfMonth!.app)).toBe(deb6);
    expect(await seriesOf(h.onlyDecember!.app)).toBe(deb6);
    expect(await seriesOf(h.bothMonthsDec!.app)).toBe(deb6);
    // ...including the one held back earlier by its settled maturity, now that
    // the settlement has been cleared.
    expect(await seriesOf(settled.app)).toBe(deb6);
  });

  it('moves one still waiting for approval, and leaves its status alone', async () => {
    // "Pending approval" is about its STATUS, not about stranding it outside the
    // month it belongs to — and it is the five pending ones that would otherwise
    // materialise onto a different maturity from their six approved neighbours.
    expect(await seriesOf(h.decPending!.app)).toBe(deb6);
    const st = (await ctx.db.query<{ status: string }>(
      'SELECT status FROM applications WHERE id = $1', [h.decPending!.app])).rows[0]!.status;
    expect(st).toBe('PendingApproval');
  });

  it('leaves November money, undated money and the earlier tranches alone', async () => {
    expect(await seriesOf(h.novLastDay!.app)).toBe(deb5);   // 30 Nov is NOT December
    expect(await seriesOf(h.novMid!.app)).toBe(deb5);
    expect(await seriesOf(h.bothMonthsNov!.app)).toBe(deb5);
    expect(await seriesOf(h.noDate!.app)).toBe(deb5);       // no month to place it in
    expect(await seriesOf(h.earlierTranche!.app)).toBe(Number(await idOfCode('Debenture 4')));
  });

  it('leaves a rejected or cancelled December intent behind', async () => {
    // No money to re-file, and moving a dead record would overstate the tranche.
    expect(await seriesOf(h.decRejected!.app)).toBe(deb5);
    expect(await seriesOf(h.decCancelled!.app)).toBe(deb5);
  });

  it('closes Debenture 5 to new money and hides it from the customer app', async () => {
    expect(await seriesRow('Debenture 5')).toMatchObject({ status: 'Closed', visible_in_app: false });
    // Closed means closed to NEW money: the records stay, and November
    // investments still awaiting approval can still be approved.
    expect(await seriesOf(h.novMid!.app)).toBe(deb5);
  });

  it('does not touch Debenture 1-4', async () => {
    for (const code of ['Debenture 1', 'Debenture 2', 'Debenture 3', 'Debenture 4']) {
      expect(await seriesRow(code)).toMatchObject({ status: 'Closed', is_subordinate: true, visible_in_app: false });
    }
  });

  it('changes nothing about the money or the schedule', async () => {
    // The maturity rebuild is realign-maturity-to-series' job, not this
    // migration's: interest arithmetic belongs in the engine.
    const line = (await ctx.db.query<Record<string, unknown>>(
      'SELECT amount, outstanding_amount, coupon_rate_pct, tenure_months, payout_frequency, maturity_date::text AS maturity_date FROM application_lines WHERE id = $1',
      [h.decActive!.line])).rows[0]!;
    expect(Number(line.amount)).toBe(500000);
    expect(Number(line.outstanding_amount)).toBe(500000);
    expect(Number(line.coupon_rate_pct)).toBe(13);
    expect(Number(line.tenure_months)).toBe(36);
    expect(line.maturity_date).toBe('2029-11-30'); // still the OLD anchor
    const sched = (await ctx.db.query<Record<string, unknown>>(
      'SELECT due_date::text AS due_date, due_type, gross_amount, status FROM disbursement_schedule WHERE line_id = $1',
      [h.decActive!.line])).rows;
    expect(sched.length).toBe(1);
    expect(sched[0]).toMatchObject({ due_date: '2029-11-30', due_type: 'Redemption', status: 'Scheduled' });
    expect(Number(sched[0]!.gross_amount)).toBe(100);
    // The application's own maturity is left stale on purpose — realign moves
    // the line and the application together, with the engine's dates.
    const appMaturity = (await ctx.db.query<{ d: string | null }>(
      'SELECT maturity_date::text AS d FROM applications WHERE id = $1', [h.decActive!.app])).rows[0]!.d;
    expect(appMaturity).toBe('2029-11-30');
  });

  it('carries a certificate number across when its whole holding moved', async () => {
    // The number is stored per (customer, series) and MINTED on first render.
    // Leaving the row behind would strand it against an empty holding AND mint
    // the customer a second number under Debenture 6.
    const rows = (await ctx.db.query<{ series_id: string; bond_serial_no: string }>(
      'SELECT series_id, bond_serial_no FROM consolidated_bonds WHERE customer_id = $1', [h.onlyDecember!.customer])).rows;
    expect(rows.length).toBe(1);
    expect(rows[0]!.bond_serial_no).toBe('DC/2026/SD/09001'); // unchanged
    expect(Number(rows[0]!.series_id)).toBe(deb6);
  });

  it('keeps the certificate number in Debenture 5 when November money stayed', async () => {
    // Correct: two holdings in two series. A fresh Debenture 6 number is minted
    // for the December part on first render.
    const rows = (await ctx.db.query<{ series_id: string; bond_serial_no: string }>(
      'SELECT series_id, bond_serial_no FROM consolidated_bonds WHERE customer_id = $1', [h.bothMonthsNov!.customer])).rows;
    expect(rows.length).toBe(1);
    expect(rows[0]!.bond_serial_no).toBe('DC/2026/SD/09002');
    expect(Number(rows[0]!.series_id)).toBe(deb5);
  });

  it('records every move, the new series and the close in the audit trail', async () => {
    const moved = (await ctx.db.query<{ entity_id: string }>(
      "SELECT entity_id FROM audit_log WHERE action = 'application.series_moved'"))
      .rows.map((r) => Number(r.entity_id)).sort((a, b) => a - b);
    // Exactly the six that moved, and nothing else: the two refused runs above
    // rolled back, so neither left an audit row behind.
    expect(moved).toEqual([
      h.decActive!.app, h.decFirstOfMonth!.app, h.decPending!.app,
      h.onlyDecember!.app, h.bothMonthsDec!.app, settled.app,
    ].sort((a, b) => a - b));
    const n = async (action: string) => Number((await ctx.db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM audit_log WHERE action = $1', [action])).rows[0]!.n);
    expect(await n('series.create')).toBe(1);
    expect(await n('series.status')).toBe(1);
  });

  it('refuses to run twice rather than creating a duplicate series', async () => {
    await expect(runMigration()).rejects.toThrow(/already uses the Debenture 6 code or name/i);
  });
});
