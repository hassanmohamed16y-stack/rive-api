-- RIV-REV-077: a complete, deterministic fingerprint of a database, used to compare a source with its restored copy.
-- Read-only. One line per item: "<section>|<name>|<value>". Two databases are considered identical only if EVERY line matches
-- (exact row count of every table, columns, constraints, indexes, sequences with their position, triggers, extensions,
-- enum types, and the Prisma migration history with checksums). Run with: psql -At -v ON_ERROR_STOP=1 -f db-fingerprint.sql
SELECT 'table|' || t.table_schema || '.' || t.table_name || '|' ||
       (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', t.table_schema, t.table_name), false, true, '')))[1]::text
  FROM information_schema.tables t
 WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE'
UNION ALL
SELECT 'columns|' || table_name || '|' || md5(string_agg(column_name || ':' || data_type || ':' || udt_name || ':' || is_nullable || ':' || coalesce(column_default, ''), ',' ORDER BY ordinal_position))
  FROM information_schema.columns WHERE table_schema = 'public' GROUP BY table_name
UNION ALL
SELECT 'constraints|' || conrelid::regclass::text || '|' || md5(string_agg(conname || ':' || pg_get_constraintdef(oid), ',' ORDER BY conname))
  FROM pg_constraint WHERE connamespace = 'public'::regnamespace GROUP BY conrelid
UNION ALL
SELECT 'indexes|' || tablename || '|' || md5(string_agg(indexname || ':' || indexdef, ',' ORDER BY indexname))
  FROM pg_indexes WHERE schemaname = 'public' GROUP BY tablename
UNION ALL
SELECT 'sequences|' || schemaname || '.' || sequencename || '|' || coalesce(last_value::text, 'unused')
  FROM pg_sequences WHERE schemaname = 'public'
UNION ALL
SELECT 'triggers|' || c.relname || '.' || tg.tgname || '|' || md5(pg_get_triggerdef(tg.oid))
  FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE NOT tg.tgisinternal AND n.nspname = 'public'
UNION ALL
SELECT 'extensions|' || extname || '|' || extversion FROM pg_extension
UNION ALL
SELECT 'enums|' || t.typname || '|' || md5(string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder))
  FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace
 WHERE n.nspname = 'public' GROUP BY t.typname
UNION ALL
SELECT 'migrations|' || migration_name || '|' || coalesce(checksum, '') || ':' || (finished_at IS NOT NULL)::text || ':' || coalesce(rolled_back_at::text, '')
  FROM _prisma_migrations
ORDER BY 1;
