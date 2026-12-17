-- The dashboard offers XXL and "free size" (one size fits all, its default when no
-- size is picked), but the database only knew XS..XL, so saving such a product
-- failed with 400. Adding enum values is safe for existing rows.
ALTER TYPE "Size" ADD VALUE IF NOT EXISTS 'XXL';
ALTER TYPE "Size" ADD VALUE IF NOT EXISTS 'FREE_SIZE';
