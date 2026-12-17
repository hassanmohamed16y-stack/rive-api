-- RIV-REV-083: READ-ONLY. Users that have more than one PENDING data-deletion request (blocks the unique-index migration).
SELECT "userId", count(*) AS pending_requests, min("createdAt") AS first_at, max("createdAt") AS last_at
  FROM "DataDeletionRequest" WHERE "status" = 'PENDING' GROUP BY "userId" HAVING count(*) > 1 ORDER BY pending_requests DESC;
