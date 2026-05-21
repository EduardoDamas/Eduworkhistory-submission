import { Prisma, ProductExternalSource } from "@prisma/client";
import { prisma } from "../../lib/prisma.js";
import { comandaRepository } from "./comanda.repository.js";

export type CategorySyncInput = {
  externalId: string;
  name: string;
  active?: boolean;
  displayOrder?: number | null;
  syncMetadata?: Record<string, unknown> | null;
};

export type ProductSyncInput = {
  externalId: string;
  name: string;
  price: string | number;
  active?: boolean;
  displayCode?: string;
  description?: string | null;
  categoryExternalId?: string | null;
  syncMetadata?: Record<string, unknown> | null;
};

export type CategorySyncResult = {
  externalId: string;
  id: string;
  created: boolean;
};

export type ProductSyncResult = {
  externalId: string;
  id: string;
  created: boolean;
  categoryId: string | null;
};

export const comandaSyncService = {
  async syncCategories(tenantId: string, items: unknown): Promise<CategorySyncResult[]> {
    const parsed = parseCategories(items);
    const results: CategorySyncResult[] = [];
    const now = new Date();

    for (const input of parsed) {
      const existing = await prisma.category.findUnique({
        where: { tenantId_externalId: { tenantId, externalId: input.externalId } },
      });
      const row = await prisma.category.upsert({
        where: { tenantId_externalId: { tenantId, externalId: input.externalId } },
        create: {
          tenantId,
          externalId: input.externalId,
          name: input.name,
          active: input.active ?? true,
          displayOrder: input.displayOrder ?? null,
          syncMetadata: jsonOrNull(input.syncMetadata),
          lastSyncedAt: now,
        },
        update: {
          name: input.name,
          active: input.active ?? true,
          displayOrder: input.displayOrder ?? null,
          syncMetadata: jsonOrNull(input.syncMetadata),
          lastSyncedAt: now,
        },
      });
      results.push({ externalId: input.externalId, id: row.id, created: !existing });
    }

    await comandaRepository.createIntegrationLog({
      tenantId,
      action: "categories_synced",
      entityType: "category",
      payload: { received: parsed.length },
      result: { upserted: results.length },
      status: "SUCCESS",
    });

    return results;
  },

  async syncProducts(tenantId: string, items: unknown): Promise<ProductSyncResult[]> {
    const parsed = parseProducts(items);
    const results: ProductSyncResult[] = [];
    const now = new Date();

    const categoryExternalIds = Array.from(
      new Set(parsed.map((p) => p.categoryExternalId).filter((v): v is string => Boolean(v))),
    );
    const categories = categoryExternalIds.length
      ? await prisma.category.findMany({
          where: { tenantId, externalId: { in: categoryExternalIds } },
        })
      : [];
    const categoryByExternalId = new Map(categories.map((c) => [c.externalId ?? "", c.id]));

    for (const input of parsed) {
      const categoryId = input.categoryExternalId
        ? categoryByExternalId.get(input.categoryExternalId) ?? null
        : null;
      const existing = await prisma.product.findUnique({
        where: { tenantId_externalId: { tenantId, externalId: input.externalId } },
      });

      const displayCode = await resolveDisplayCode(tenantId, input, existing?.displayCode ?? null);
      const price = new Prisma.Decimal(input.price);

      const row = await prisma.product.upsert({
        where: { tenantId_externalId: { tenantId, externalId: input.externalId } },
        create: {
          tenantId,
          categoryId,
          displayCode,
          name: input.name,
          description: input.description ?? null,
          price,
          active: input.active ?? true,
          externalId: input.externalId,
          externalSource: ProductExternalSource.COMANDA,
          syncMetadata: jsonOrNull(input.syncMetadata),
          lastSyncedAt: now,
        },
        update: {
          categoryId,
          displayCode,
          name: input.name,
          description: input.description ?? null,
          price,
          active: input.active ?? true,
          externalSource: ProductExternalSource.COMANDA,
          syncMetadata: jsonOrNull(input.syncMetadata),
          lastSyncedAt: now,
        },
      });
      results.push({
        externalId: input.externalId,
        id: row.id,
        created: !existing,
        categoryId,
      });
    }

    await comandaRepository.createIntegrationLog({
      tenantId,
      action: "products_synced",
      entityType: "product",
      payload: { received: parsed.length },
      result: { upserted: results.length },
      status: "SUCCESS",
    });

    return results;
  },
};

function parseCategories(value: unknown): CategorySyncInput[] {
  const list = extractList(value, "categories");
  return list.map((raw, idx) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`SYNC_INVALID_ITEM: categories[${idx}] must be an object`);
    }
    const item = raw as Record<string, unknown>;
    const externalId = requireString(item.externalId, `categories[${idx}].externalId`);
    const name = requireString(item.name, `categories[${idx}].name`);
    return {
      externalId,
      name,
      active: optionalBoolean(item.active, `categories[${idx}].active`),
      displayOrder: optionalInt(item.displayOrder, `categories[${idx}].displayOrder`),
      syncMetadata: optionalObject(item.syncMetadata, `categories[${idx}].syncMetadata`),
    };
  });
}

function parseProducts(value: unknown): ProductSyncInput[] {
  const list = extractList(value, "products");
  return list.map((raw, idx) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`SYNC_INVALID_ITEM: products[${idx}] must be an object`);
    }
    const item = raw as Record<string, unknown>;
    const externalId = requireString(item.externalId, `products[${idx}].externalId`);
    const name = requireString(item.name, `products[${idx}].name`);
    const price = requireNumberLike(item.price, `products[${idx}].price`);
    return {
      externalId,
      name,
      price,
      active: optionalBoolean(item.active, `products[${idx}].active`),
      displayCode: optionalString(item.displayCode, `products[${idx}].displayCode`),
      description: optionalString(item.description, `products[${idx}].description`) ?? null,
      categoryExternalId:
        optionalString(item.categoryExternalId, `products[${idx}].categoryExternalId`) ?? null,
      syncMetadata: optionalObject(item.syncMetadata, `products[${idx}].syncMetadata`),
    };
  });
}

function extractList(value: unknown, field: string): unknown[] {
  if (value && typeof value === "object" && !Array.isArray(value) && field in (value as object)) {
    const inner = (value as Record<string, unknown>)[field];
    if (Array.isArray(inner)) return inner;
  }
  if (Array.isArray(value)) return value;
  throw new Error(`SYNC_INVALID_PAYLOAD: expected '${field}' array`);
}

function requireString(value: unknown, fieldPath: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`SYNC_REQUIRED_FIELD: ${fieldPath}`);
  }
  return value.trim();
}

function requireNumberLike(value: unknown, fieldPath: string): string | number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && !Number.isNaN(Number(value))) {
    return value.trim();
  }
  throw new Error(`SYNC_REQUIRED_FIELD: ${fieldPath}`);
}

function optionalString(value: unknown, fieldPath: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`SYNC_INVALID_FIELD: ${fieldPath}`);
  const trimmed = value.trim();
  return trimmed || undefined;
}

function optionalBoolean(value: unknown, fieldPath: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw new Error(`SYNC_INVALID_FIELD: ${fieldPath}`);
  return value;
}

function optionalInt(value: unknown, fieldPath: string): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`SYNC_INVALID_FIELD: ${fieldPath}`);
  }
  return value;
}

function optionalObject(
  value: unknown,
  fieldPath: string,
): Record<string, unknown> | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`SYNC_INVALID_FIELD: ${fieldPath}`);
  }
  return value as Record<string, unknown>;
}

function jsonOrNull(
  value: Record<string, unknown> | null | undefined,
): Prisma.InputJsonValue | typeof Prisma.JsonNull {
  if (value === undefined || value === null) return Prisma.JsonNull;
  return value as Prisma.InputJsonValue;
}

function deriveDisplayCode(externalId: string): string {
  return externalId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || externalId;
}

async function resolveDisplayCode(
  tenantId: string,
  input: ProductSyncInput,
  currentDisplayCode: string | null,
): Promise<string> {
  if (input.displayCode) {
    const conflict = await prisma.product.findUnique({
      where: { tenantId_displayCode: { tenantId, displayCode: input.displayCode } },
    });
    if (conflict && conflict.externalId !== input.externalId) {
      throw new Error(
        `SYNC_DISPLAY_CODE_CONFLICT: displayCode '${input.displayCode}' already used by another product (externalId=${conflict.externalId ?? "n/a"})`,
      );
    }
    return input.displayCode;
  }

  if (currentDisplayCode) return currentDisplayCode;

  const desired = deriveDisplayCode(input.externalId);
  const collision = await prisma.product.findUnique({
    where: { tenantId_displayCode: { tenantId, displayCode: desired } },
  });
  if (!collision) return desired;

  for (let i = 2; i < 9999; i++) {
    const candidate = `${desired}-${i}`;
    const taken = await prisma.product.findUnique({
      where: { tenantId_displayCode: { tenantId, displayCode: candidate } },
    });
    if (!taken) return candidate;
  }
  throw new Error("SYNC_DISPLAY_CODE_EXHAUSTED");
}
