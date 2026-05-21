-- Drop legacy connector tables and their enums
DROP TABLE IF EXISTS "legacy_export_attempts" CASCADE;
DROP TABLE IF EXISTS "legacy_connection_configs" CASCADE;
DROP TYPE IF EXISTS "LegacyExportAttemptStatus";
DROP TYPE IF EXISTS "LegacyExportSource";
DROP TYPE IF EXISTS "LegacyConnectionSource";

-- Replace ProductExternalSource enum values (FIREBIRD/MSSQL -> COMANDA)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ProductExternalSource') THEN
    UPDATE "products" SET "external_source" = 'MANUAL'
    WHERE "external_source"::text IN ('FIREBIRD', 'MSSQL');
  END IF;
END$$;

ALTER TYPE "ProductExternalSource" RENAME TO "ProductExternalSource_old";
CREATE TYPE "ProductExternalSource" AS ENUM ('COMANDA', 'MANUAL', 'UNKNOWN');
ALTER TABLE "products"
  ALTER COLUMN "external_source" DROP DEFAULT,
  ALTER COLUMN "external_source" TYPE "ProductExternalSource"
    USING ("external_source"::text::"ProductExternalSource"),
  ALTER COLUMN "external_source" SET DEFAULT 'UNKNOWN';
DROP TYPE "ProductExternalSource_old";

-- Categories table
CREATE TABLE "categories" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "external_id" TEXT,
  "name" TEXT NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "display_order" INTEGER,
  "sync_metadata" JSONB,
  "last_synced_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "categories_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "categories_tenant_id_external_id_key" ON "categories"("tenant_id", "external_id");
CREATE INDEX "categories_tenant_id_idx" ON "categories"("tenant_id");

ALTER TABLE "categories"
  ADD CONSTRAINT "categories_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- Products: add category_id, description, unique (tenant_id, external_id)
ALTER TABLE "products" ADD COLUMN "category_id" TEXT;
ALTER TABLE "products" ADD COLUMN "description" TEXT;
CREATE UNIQUE INDEX "products_tenant_id_external_id_key" ON "products"("tenant_id", "external_id");
CREATE INDEX "products_category_id_idx" ON "products"("category_id");

ALTER TABLE "products"
  ADD CONSTRAINT "products_category_id_fkey"
  FOREIGN KEY ("category_id") REFERENCES "categories"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
