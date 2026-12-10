-- ArriveWhole demo queries. Read-only: SELECT statements only.
-- Table and column names match prisma/schema.prisma (Prisma models map to quoted table names).

-- 1. Pipeline counts.
-- Proves how far the pipeline got: rated lines exist, each billable line has an outbox row,
-- how many outbox rows are still waiting to be sent to Stripe, and how many shipments are RATED.
SELECT
  (SELECT COUNT(*) FROM "RatedLine")                            AS rated_lines,
  (SELECT COUNT(*) FROM "Outbox")                               AS outbox_rows,
  (SELECT COUNT(*) FROM "Outbox" WHERE "sentAt" IS NULL)        AS unsent_outbox_rows,
  (SELECT COUNT(*) FROM "Shipment" WHERE "status" = 'RATED')    AS rated_shipments;

-- 2. Review cartons are never billed.
-- Proves no carton that needs human review was queued for a Stripe meter event.
-- Expected: no rows.
SELECT r."id", r."shipmentId", r."cartonId", r."result", o."id" AS outbox_id
FROM "RatedLine" r
JOIN "Outbox" o ON o."ratedLineId" = r."id"
WHERE r."result" = 'REVIEW';

-- 3. Billable lines per shipment.
-- Proves every FULL and REDUCED line got exactly one outbox row and REVIEW lines got none.
-- Expected: outbox_rows = full_lines + reduced_lines on every row.
SELECT
  r."shipmentId",
  COUNT(*) FILTER (WHERE r."result" = 'FULL')    AS full_lines,
  COUNT(*) FILTER (WHERE r."result" = 'REDUCED') AS reduced_lines,
  COUNT(*) FILTER (WHERE r."result" = 'REVIEW')  AS review_lines,
  COUNT(o."id")                                  AS outbox_rows
FROM "RatedLine" r
LEFT JOIN "Outbox" o ON o."ratedLineId" = r."id"
GROUP BY r."shipmentId"
ORDER BY r."shipmentId";

-- 4. Shipment status overview.
-- Proves each shipment's state alongside its customer, its agreement's approval state,
-- and how many cartons were rated.
SELECT
  s."id"           AS shipment_id,
  s."status"       AS shipment_status,
  c."name"         AS customer_name,
  a."status"       AS agreement_status,
  COUNT(r."id")    AS rated_lines
FROM "Shipment" s
JOIN "Customer" c  ON c."id" = s."customerId"
JOIN "Agreement" a ON a."id" = s."agreementId"
LEFT JOIN "RatedLine" r ON r."shipmentId" = s."id"
GROUP BY s."id", s."status", c."name", a."status", s."createdAt"
ORDER BY s."createdAt";

-- 5. Unsent outbox.
-- Proves which meter events are still pending and what each would send to Stripe
-- (the rated line id is the meter event identifier).
SELECT
  o."id"          AS outbox_id,
  o."ratedLineId",
  r."cartonId",
  o."meter",
  o."quantity",
  o."error",
  o."createdAt"
FROM "Outbox" o
JOIN "RatedLine" r ON r."id" = o."ratedLineId"
WHERE o."sentAt" IS NULL
ORDER BY o."createdAt";

-- 6. Rated lines with reasons for one shipment.
-- Proves why each carton got its result.
-- Replace <shipment-id> with a shipment id from query 4 before running.
SELECT r."cartonId", r."result", r."reason"
FROM "RatedLine" r
WHERE r."shipmentId" = '<shipment-id>'
ORDER BY r."cartonId";
