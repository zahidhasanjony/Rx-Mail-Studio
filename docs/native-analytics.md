# Native prescription analytics

The Dashboard now contains Rx dashboard, Specialty & productivity, Field force,
and Doctor targeting pages. All controls, tables and charts are native React and
CSS. No external dashboards, iframe charts, or new runtime dependencies are used.

## Shared scope

Single month/month range, dosage form, strength, specialty and ACD/CCD territory
filters carry through drill-downs and browser history. Saved filter presets and
doctor follow-up notes are scoped to the current account and device. They do not
alter source files and are not synchronized between devices.

Cloud overview reads verified monthly summaries, with separate product rows for TG
and competitor pages. The dashboard checks the signed-in user's active sources
and revision on entry, focus, reconnection and every visible minute. The last
six months of compact summaries may warm while idle. Summary caches have a
30-day disk expiry and are isolated from the detailed data budget. A revision
change invalidates cached selections. Prescribers without additional filters
request only the selected generic. Complex filters and broad analysis retain
the complete detailed loader. No comparison runs until expanded.

Apply 20261213052500_dashboard_months.sql first. A private scheduled worker
checks up to 500 chunks each minute when pg_cron is available. Otherwise run
rxm_private.prepare_dashboard(500) from a trusted scheduler. Compare prepared
coverage and product counts against active completed source chunks before
release. While preparing, overview shows the original summary and retries.
The private dashboard_clock enabled switch can route clients to the original
summary and detailed loader. Keep the migration in place for current clients. Detailed analytics
load independently and are cancellable when changing the period or leaving the
dashboard. A small cursor-paginated chunk manifest lets three batches of 12
payloads download concurrently, including single-month selections. Only complete
detailed results are shown; missing chunks or failed requests never become a
cached partial result.

Account/source-version/month caches reuse overlapping month ranges and persist
complete monthly aggregates in IndexedDB. Cache keys include the signed-in user,
source ID, hash, import timestamp and date bounds. New/replaced sources therefore
load fresh data. TG classification continues to use the current summary response.
Sign-out and Retry analysis clear memory and disk caches and invalidate in-flight
loads. The cache is disposable: unavailable storage falls back to cloud loading.
Memory and disk partition caches each retain at most 24 entries / 250,000 aggregate
rows; disk entries expire after seven days. The last complete selection is also
retained in memory, including selections too large for the partition cache.
Monthly doctor/product aggregates omit source-row arrays and retain daily counts
for equivalent-day comparisons. Large month ranges still require reading all
uncached cloud records; there is no server analytics index in this release.
The first load, browser storage restore, classification and table rendering are
not guaranteed to finish in milliseconds on a mobile device.

`node --import tsx scripts/benchmark-analytics.ts` measures the loader with 43,118
synthetic records. It reports first aggregation, repeat memory loads, simulated
IndexedDB restore and request counts. It does not measure a live database,
real browser storage, screen rendering or phone/network latency.

## Counts and denominators

- Rx means product occurrences, matching existing reports. It is not the number
  of unique prescription slips. Overall counts never add ACD and CCD together.
- Each structure KPI uses records with a non-empty RSE assignment in that
  structure. ACD and CCD can legitimately have the same share when their
  eligible populations are identical.
- Top prescribers default to generic volume. Brand selection changes ordering
  and inclusion, but the selected Beximco brand's share keeps the full generic
  market denominator, respecting the active route/form/strength filters.
- Specialty Rx/doctor includes every observed doctor in that specialty, even if
  they never prescribed the selected product. SFE ID deduplicates doctors; their
  latest recorded specialty within the period and territory determines the
  specialty denominator and attribution. Product filters do not shrink it.
- Contribution percentages are specialty count / overall count. Productivity
  index is Rx contribution percentage / doctor contribution percentage.
  Specialty filtering changes displayed rows without rebasing the benchmark.
- Zero denominators return N/A. A known denominator with no brand Rx shows zero.
- Equivalent-period comparison uses common day numbers observed in both months,
  within the selected specialty/territory before product filters. Missing days
  are excluded from both sides. Share differences are percentage points.
- Doctor targeting ranks zero brand Rx, low brand share (below 50%), then
  declining observed share. Minimum generic Rx defaults to five and is editable.
  Declining-share flags explicitly require checking period completeness.
  Recommendations respect catalog forms and known strength variants. Unknown
  strength information is flagged for field verification rather than inferred.

## Import compatibility

New imports retain strength, product variants and a composite prescription key
when its source columns are present. `analyticsVersion: 1` changes only enriched
source identity, allowing a verified replacement of an older import from the
same workbook. A second enriched import is still detected as a duplicate.
The existing resumable-upload protocol remains compatible with queued jobs.

Old imports remain readable. Missing strength displays as Not specified. Re-import
the original workbook through Admin panel → Source files to recover strength.
Existing overlap detection and complete-source replacement checks remain active;
do not manually sum cumulative phase files.

Doctor profiles intentionally omit degrees, institute/chamber and addresses.
FF codes come from source records. RSE names are shown when available in the
effective hierarchy; missing MPE/ASE names are not invented.

## Verification and rollback

Run `npm run build` then `npm test`. The suite covers existing login, admin-only
management, upload staging, resume/activation, TG classification, email rendering,
exports, database authorization, and the added analytic formulas and navigation.
The prepared dashboard requires the migration above.
Reverting the client commit restores the previous UI. New optional import fields
are ignored by the previous client, so no source rollback is needed.

## Prepared specialty, field force and targeting

Cloud Specialty, Field force and Doctor targeting use rxm_analysis and private
analysis_chunks rather than browser hydration. The browser retrieves result rows,
filter choices and the active revision. Specialty retains the full doctor benchmark
before product filters. FF uses independent structures and distinct range doctors.
Target candidates preserve forms, strength variants and the latest two observed
market months. Each brand market is computed separately. The parent stores child
cache references and ranks the complete eligible population before pagination.
Only 50 targets are requested for display. Export requests every matching page.
Doctor profiles and prescriber drilldowns request their scoped records on demand.

Apply all 2026121310 through 2026121311 migrations in filename order. The private
preparation job checks 500 chunks per minute. The result worker checks the queue
every ten seconds with an advisory lock and a bounded number of jobs. New or
uncached combinations show Preparing complete results while the worker runs.
They may take longer than a cached selection. Timeouts never fall back to large
browser downloads. Source changes invalidate results through dashboard revision.
Profile forms and variants are part of the query key. Hierarchy labels use the
current effective hierarchy. Sign-out clears browser analysis caches.

The projection keeps compact positional fields and product lookup information.
Original chunks, upload verification and saved emails are unchanged. Missing
projection rows block results until preparation is complete. Every existing
active chunk was reconciled against its original record count and Rx total.

advanced_modes in rxm_private.dashboard_clock independently enables specialty,
ff and targets. Setting a mode false restores that tab to the existing complete
loader after the revision check. Keep database functions for current clients.
Do not remove prescription sources to roll back a client release.
