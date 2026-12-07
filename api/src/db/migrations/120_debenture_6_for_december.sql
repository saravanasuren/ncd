-- Owner 2026-12-07: "investments which came on and after december 1 should come
-- under a new series named debenture 6 - which will be same as how debenture 5
-- works."
--
-- Debenture 1-5 are one tranche per MONTH of money received (migration 107),
-- each anchored on its own close date (migration 108: close_date IS the deemed
-- date of allotment, and maturity = close_date + tenure). December needs the
-- next rung, and the owner confirmed the monthly pattern continues: Debenture 6
-- is December, Debenture 7 will be January.
--
-- WHY A MIGRATION AND NOT THE MASTERS SCREEN. Masters can create a series and
-- link schemes, but SERIES_EDITABLE covers only code/name/face_value/
-- deemed_date — it cannot set `is_subordinate` or `close_date`. A series created
-- there would print the ordinary Debenture Certificate instead of the
-- subordinate one, telling the holder something untrue about where they rank if
-- the company fails, and its Effective Date would be blank. Those two columns
-- are the whole reason this is SQL.
--
-- WHAT MOVES. Every live investment in Debenture 5 whose money landed on or
-- after 1 December. Bucketed on `date_money_received` — the day the money
-- actually arrived — the same key migrations 107 and 108 used, so anything
-- enrolled between writing this and running it is placed by the data rather
-- than by a list taken beforehand.
--
-- INTEREST IS NOT MOVED, and no schedule is rebuilt here. Each line still
-- accrues from its own date_money_received. What DOES change is the maturity
-- anchor: these eleven investments sit in the NOVEMBER series today, so their
-- 36-month term ends 30 Nov 2029 — a month SHORT of the term they were sold.
-- Under Debenture 6 it ends 31 Dec 2029. The owner approved that explicitly
-- (2026-12-07), knowing it adds roughly Rs 29,250 of interest across the six
-- already-live ones, payable in December 2029.
--
-- Rebuilding the six live schedules needs the interest engine, not SQL:
--
--     node dist/scripts/realign-maturity-to-series.js --series-like 'Debenture 6'
--     node dist/scripts/realign-maturity-to-series.js --series-like 'Debenture 6' --commit
--
-- MUST BE RUN AFTER THIS MIGRATION. Without it the six keep 30 Nov 2029 while
-- the five still awaiting approval materialise onto 31 Dec 2029, and one series
-- would hold two maturity dates for the same December money.
--
-- NCD 1-28 ARE NOT TOUCHED. Owner, standing instruction: "Do not disturb NCD
-- Series 1-28 under any circumstances." Everything here is scoped to the exact
-- codes 'Debenture 5' and 'Debenture 6' — no prefix, no LIKE over NCD.

DO $$
DECLARE
  deb5        bigint;
  deb6        bigint;
  n_schemes   int;
  n_moved     int;
  n_bonds     int;
  bad         int;
BEGIN
  -- A fresh install and every test database have no Debenture book at all
  -- (migration 107 only created the tranches where the subordinate book already
  -- existed). Clean no-op rather than an exception, which would abort startup.
  SELECT id INTO deb5 FROM series WHERE code = 'Debenture 5';
  IF deb5 IS NULL THEN
    RAISE NOTICE 'migration 120: no Debenture 5 in this database - nothing to roll forward';
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM series WHERE code = 'Debenture 6' OR name = 'Debenture 6') THEN
    RAISE EXCEPTION 'a series already uses the Debenture 6 code or name - resolve by hand';
  END IF;

  -- An investment inside an allotment batch cannot change series without
  -- orphaning it from that batch. No Debenture series has ever been allotted
  -- through a batch, so this is a guard, not a known case.
  IF EXISTS (SELECT 1 FROM applications
              WHERE series_id = deb5 AND batch_allotment_id IS NOT NULL
                AND date_money_received >= DATE '2026-12-01') THEN
    RAISE EXCEPTION 'a December investment belongs to an allotment batch - moving it would orphan the batch; resolve by hand';
  END IF;

  -- The realign script can only move a maturity FORWARD, and refuses a line
  -- whose Redemption or BrokenInterest row is already paid or batched. If one
  -- were, this migration would move the investment into a series whose maturity
  -- can never be applied to it. Stop here instead, while nothing has changed.
  SELECT count(*) INTO bad
    FROM applications a
    JOIN disbursement_schedule d ON d.application_id = a.id
   WHERE a.series_id = deb5 AND a.archived_at IS NULL
     AND a.date_money_received >= DATE '2026-12-01'
     AND d.due_type IN ('Redemption','BrokenInterest')
     AND (d.status <> 'Scheduled' OR d.batch_id IS NOT NULL);
  IF bad > 0 THEN
    RAISE EXCEPTION 'post-check: % December schedule tail row(s) are already paid or batched - their maturity cannot be re-dated', bad;
  END IF;

  -- ── Debenture 6 ───────────────────────────────────────────────────────────
  -- close_date = deemed_date = 31 Dec 2026. The owner's words for the series
  -- close date (2026-11-03): "i decide to have the series close date to be the
  -- months last date and accordingly it is to be the date of application. or we
  -- can also rename it as effective date." It is printed on the subordinate
  -- certificate as the Effective Date and is what maturity is measured from.
  --
  -- Open + visible_in_app: December is the current month, so it is the series
  -- that takes new money and the one the customer app offers. face_value is
  -- carried from Debenture 5 (NULL today) rather than invented — the
  -- certificate reads face value from the SCHEME, so the column is not
  -- load-bearing.
  --
  -- opened_at is left NULL, as it is on Debenture 1-5: the dashboard's series
  -- window reads COALESCE(opened_at, deemed_date, created_at), so a NULL here
  -- falls back to the close date exactly as the five earlier tranches do.
  -- Stamping today's date instead would make this one series measure its window
  -- from 7 December while its neighbours measure theirs from month end.
  INSERT INTO series (code, name, status, face_value, close_date, deemed_date, is_subordinate, visible_in_app)
  VALUES ('Debenture 6', 'Debenture 6', 'Open',
          (SELECT face_value FROM series WHERE id = deb5),
          DATE '2026-12-31', DATE '2026-12-31', TRUE, TRUE)
  RETURNING id INTO deb6;

  -- ── The schemes it offers ─────────────────────────────────────────────────
  -- NOT copied from Debenture 5: that series is still linked to scheme
  -- 13_M36_13, which has since been retired (is_active = false), so copying
  -- would publish a dead scheme to the customer app. These three are the ones
  -- live today, and the owner picked all three (2026-12-07). Resolved BY CODE —
  -- an id hardcoded into a migration silently matches nothing, or the wrong
  -- thing, in another database.
  --
  -- series_schemes drives the customer app and the integration (writes.ts
  -- refuses a scheme that is not linked to the series). The internal enrolment
  -- form lists every active scheme and does not read this table.
  INSERT INTO series_schemes (series_id, scheme_id)
  SELECT deb6, sc.id FROM schemes sc
   WHERE sc.code IN ('13_M36_MONTHLY', '20%', '13_M60_MONTHLY')
  ON CONFLICT DO NOTHING;

  SELECT count(*) INTO n_schemes FROM series_schemes WHERE series_id = deb6;
  IF n_schemes = 0 THEN
    RAISE EXCEPTION 'post-check: Debenture 6 offers no scheme - the customer app and the integration would both refuse it';
  END IF;

  -- ── December money moves ──────────────────────────────────────────────────
  -- Rejected/Cancelled stay behind: there is no money to re-file, and moving a
  -- dead record into the live series would overstate the tranche.
  CREATE TEMPORARY TABLE _deb6_move ON COMMIT DROP AS
  SELECT a.id AS application_id, a.customer_id
    FROM applications a
   WHERE a.series_id = deb5
     AND a.archived_at IS NULL
     AND a.status NOT IN ('Rejected','Cancelled')
     AND a.date_money_received >= DATE '2026-12-01';

  SELECT count(*) INTO n_moved FROM _deb6_move;

  INSERT INTO audit_log (actor_id, action, entity_type, entity_id, before_data, after_data, created_at)
  SELECT NULL, 'application.series_moved', 'applications', m.application_id::text,
         jsonb_build_object('series_id', deb5, 'series_code', 'Debenture 5'),
         jsonb_build_object('series_id', deb6, 'series_code', 'Debenture 6',
           'note', 'Owner 2026-12-07: money received on or after 1 December belongs to Debenture 6. Amounts, rates and tenure untouched; maturity re-anchors on the 31 Dec 2026 series close date (owner approved), and realign-maturity-to-series rebuilds the schedule tails.'),
         now()
    FROM _deb6_move m;

  UPDATE applications a SET series_id = deb6, updated_at = now()
    FROM _deb6_move m WHERE a.id = m.application_id;

  -- ── Certificate numbers follow the holding ────────────────────────────────
  -- A certificate number is stored per (customer, series) and MINTED on first
  -- render. Three December customers were given a Debenture 5 number on 3 Dec
  -- and hold nothing else in that series, so leaving the row behind would strand
  -- a number against an empty holding AND mint them a second one under
  -- Debenture 6. Moving the row instead keeps the number the customer already
  -- has, which is the whole point of storing it.
  --
  -- A customer who holds November money too keeps their Debenture 5 row — it
  -- still covers that holding — and a fresh Debenture 6 number is minted for the
  -- December part on first render. Correct: they are two separate holdings in
  -- two separate series.
  WITH orphaned AS (
    SELECT cb.id FROM consolidated_bonds cb
     WHERE cb.series_id = deb5
       AND cb.customer_id IN (SELECT customer_id FROM _deb6_move)
       AND NOT EXISTS (
         SELECT 1 FROM applications a
          WHERE a.customer_id = cb.customer_id AND a.series_id = deb5
            AND a.archived_at IS NULL AND a.status NOT IN ('Rejected','Cancelled'))
  )
  UPDATE consolidated_bonds cb SET series_id = deb6
    FROM orphaned o WHERE cb.id = o.id;
  GET DIAGNOSTICS n_bonds = ROW_COUNT;

  -- ── Debenture 5 closes to new money ───────────────────────────────────────
  -- Closed means closed to NEW money; the records stay, and the five November
  -- investments still awaiting approval can still be approved — the only gate on
  -- a series is assertSeriesTakesMoney, which bites on 'PendingApproval' alone
  -- and is called on CREATE, never on activation.
  --
  -- Hidden from the customer app for the same reason Debenture 1-4 are: only the
  -- current month is on offer (owner 2026-11-02, "hide everything and just keep
  -- subdebt - 5 visible to others"). Belt and braces — a Closed series is
  -- filtered out by status anyway.
  --
  -- Done in SQL, as migration 107 did: the status machine has no Open -> Closed
  -- rung (Open's only moves are Allotted and Withdrawn), so this is deliberately
  -- not something the Masters screen can do by hand.
  UPDATE series SET status = 'Closed', visible_in_app = FALSE WHERE id = deb5;

  INSERT INTO audit_log (actor_id, action, entity_type, entity_id, before_data, after_data, created_at)
  VALUES (NULL, 'series.create', 'series', deb6::text,
          NULL,
          jsonb_build_object('code', 'Debenture 6', 'name', 'Debenture 6', 'status', 'Open',
            'close_date', '2026-12-31', 'deemed_date', '2026-12-31',
            'is_subordinate', true, 'visible_in_app', true,
            'investments_moved_from_debenture_5', n_moved,
            'certificate_numbers_carried_over', n_bonds,
            'note', 'Owner 2026-12-07: the December tranche. Debenture 5 closed to new money the same moment.'),
          now()),
         (NULL, 'series.status', 'series', deb5::text,
          jsonb_build_object('status', 'Open', 'visible_in_app', true),
          jsonb_build_object('status', 'Closed', 'visible_in_app', false,
            'note', 'Owner 2026-12-07: November is over - Debenture 6 takes December money.'),
          now());

  -- ── Post-checks: the book must still add up ───────────────────────────────
  -- Nothing dated December may remain in Debenture 5.
  SELECT count(*) INTO bad FROM applications
   WHERE series_id = deb5 AND archived_at IS NULL
     AND status NOT IN ('Rejected','Cancelled')
     AND date_money_received >= DATE '2026-12-01';
  IF bad > 0 THEN
    RAISE EXCEPTION 'post-check: % December investment(s) still sit in Debenture 5', bad;
  END IF;

  -- ...and nothing dated BEFORE December may have been swept into Debenture 6.
  SELECT count(*) INTO bad FROM applications
   WHERE series_id = deb6 AND archived_at IS NULL
     AND (date_money_received IS NULL OR date_money_received < DATE '2026-12-01');
  IF bad > 0 THEN
    RAISE EXCEPTION 'post-check: % investment(s) in Debenture 6 are not December money', bad;
  END IF;

  -- Debenture 6 must be flagged subordinate and carry both dates, or its
  -- certificates print the wrong form and its maturities fall back to each
  -- customer's own money date.
  IF EXISTS (SELECT 1 FROM series WHERE id = deb6
              AND (is_subordinate IS NOT TRUE OR close_date IS NULL OR deemed_date IS NULL
                   OR deemed_date IS DISTINCT FROM close_date)) THEN
    RAISE EXCEPTION 'post-check: Debenture 6 is missing its subordinate flag or its close/deemed date';
  END IF;

  -- No customer may end up holding the same certificate number in two series,
  -- and none of the five earlier tranches may have been touched.
  -- Scoped to the customers this migration touched. A Debenture 5 number left
  -- against an empty holding by something ELSE (an investment rejected after its
  -- certificate was rendered, say) is not this migration's doing and must not
  -- abort it.
  SELECT count(*) INTO bad FROM consolidated_bonds cb
   WHERE cb.series_id = deb5
     AND cb.customer_id IN (SELECT customer_id FROM _deb6_move)
     AND NOT EXISTS (SELECT 1 FROM applications a
                      WHERE a.customer_id = cb.customer_id AND a.series_id = deb5
                        AND a.archived_at IS NULL AND a.status NOT IN ('Rejected','Cancelled'));
  IF bad > 0 THEN
    RAISE EXCEPTION 'post-check: % Debenture 5 certificate number(s) are left against an empty holding', bad;
  END IF;

  SELECT count(*) INTO bad FROM series
   WHERE code IN ('Debenture 1','Debenture 2','Debenture 3','Debenture 4')
     AND (status <> 'Closed' OR is_subordinate IS NOT TRUE OR close_date IS NULL);
  IF bad > 0 THEN
    RAISE EXCEPTION 'post-check: % earlier Debenture tranche(s) changed - they must not have', bad;
  END IF;

  RAISE NOTICE 'migration 120: Debenture 6 opened (% scheme(s)), % investment(s) moved from Debenture 5, % certificate number(s) carried over',
    n_schemes, n_moved, n_bonds;
END $$;
