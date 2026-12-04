import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service.js";
import { EnumOptionService } from "../../reference-data/enum-option.service.js";
import { TableCacheService } from "../../reference-data/table-cache.service.js";
import { SettingsService } from "../../reference-data/settings.service.js";
import { delegateFor, type PrismaDelegate } from "../../common/prisma-delegate.util.js";
import type { FieldSchemaRow, RowChange, RowChangeResult } from "./data-tables.types.js";
import { explainWriteError } from "./write-error.js";
import { explainUserBlockers, type UserHistoryCounts } from "./staff-removal.js";
import { stocktakeCategoryIds } from "../../common/stocktake-items.util.js";
import { orderFields, orderRows, type LayoutLookups } from "./data-tables.layout.js";
import { AuditLogService, type AuditSnapshot } from "../audit-log/audit-log.service.js";

/**
 * Generic read/write engine for the owner dashboard's editable data
 * tables — direct port of backend/dashboard/DataTables.js. "Generic" is
 * the whole point: adding a new editable table is a field_schema entry,
 * never a code change here. Callers must already be ADMIN/DEVELOPER (see
 * DataTablesController's @Roles) — this service assumes that's checked.
 *
 * Reads go through TableCacheService (whole-table, in-memory) — Neon's
 * per-query round trip from this deployment is the real cost (~250-300ms),
 * not query complexity, so serving repeat reads from cache and batching
 * the first-load fan-out (references + enums) with Promise.all are what
 * actually move the needle. Every write below is the one place these
 * tables change, so every write ends with the matching invalidate() —
 * see invalidateFor().
 */
@Injectable()
export class DataTablesService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly enumOptions: EnumOptionService,
        private readonly tableCache: TableCacheService,
        private readonly settings: SettingsService,
        private readonly auditLog: AuditLogService,
    ) {}

    async bootstrapTablesPage(preferredTable?: string) {
        // type=child tables (embedded only via a parent's sub_table
        // field_schema row) never get their own tab — blank type is
        // treated as parent, for every table configured before this column existed.
        const allTables = await this.tableCache.getAll<{ table_name: string; type: string | null }>("table_schema");
        const tables = allTables.filter((t) => t.type !== "child");
        if (!tables.length) throw new BadRequestException("No tables configured yet.");

        const tableName = tables.some((t) => t.table_name === preferredTable) ? preferredTable! : tables[0]!.table_name;
        const data = await this.bootstrapDataTable(tableName);
        return { tables, activeTable: tableName, ...data };
    }

    async listTableRows(tableName: string, includeInactive = false) {
        const fields = await this.getFieldSchema(tableName);
        if (!fields.length) throw new BadRequestException("Unknown or unconfigured table.");
        return { rows: await this.arrangeRows(tableName, await this.tableCache.getAll(tableName), includeInactive) };
    }

    /**
     * Everything a Data Tables page needs for one table's first load:
     * schema, rows, every referenced table's rows, and every enum's
     * options, in one call. References and enums are fetched in parallel
     * (Promise.all), not sequentially — with N round trips at ~280ms each,
     * sequential awaits were the actual cause of multi-second loads.
     */
    async bootstrapDataTable(tableName: string, includeInactive = false) {
        // A reference column configured without a label field would show "—" for every value (found live: the Kiosk column
        // of an item's Par Levels), so it falls back to the referenced row's name.
        const fields = orderFields(await this.getFieldSchema(tableName)).map((f) => (f.type === "reference" && !f.ref_label_field ? { ...f, ref_label_field: "name" } : f));
        if (!fields.length) throw new BadRequestException("Unknown or unconfigured table.");

        const refTables = [...new Set(fields.filter((f) => f.type === "reference" && f.ref_table).map((f) => f.ref_table!))];
        const enumSources = [...new Set(fields.filter((f) => (f.type === "enum" || f.type === "enum_list") && f.enum_source).map((f) => f.enum_source!))];

        // Reference pickers always see every stock item, active or not — a
        // row that already links to one that's since been switched off must
        // still resolve its name here (see DataTablesController.js's
        // buildFieldInput, which filters the PICKABLE options itself but
        // still needs this full cache for that already-saved value's label).
        const [referenceEntries, enumEntries, rows, meta] = await Promise.all([
            Promise.all(refTables.map(async (t) => [t, t === "stock_item" ? await this.stockItemReferenceRows() : await this.tableCache.getAll(t)] as const)),
            Promise.all(enumSources.map(async (e) => [e, await this.enumOptions.getOptions(e)] as const)),
            this.tableCache.getAll(tableName),
            this.getTableMeta(tableName),
        ]);

        return {
            fields,
            rows: await this.arrangeRows(tableName, rows, includeInactive),
            references: Object.fromEntries(referenceEntries),
            enums: Object.fromEntries(enumEntries),
            meta: meta ?? {},
        };
    }

    async saveTableRow(tableName: string, isNew: boolean, row: Record<string, unknown>) {
        const fields = await this.getFieldSchema(tableName);
        if (!fields.length) throw new BadRequestException("Unknown or unconfigured table.");
        const keyCols = this.keyColumns(fields, tableName);

        const clean = this.validateAndCleanRow(tableName, fields, isNew, row);
        await this.writeRow(tableName, fields, keyCols, isNew, clean);
        this.invalidateFor(tableName);
        // Client can't know a server-generated id in advance — hand back the final row.
        return { row: clean };
    }

    /**
     * Hard-deletes a row — the only kind of delete this action performs.
     * Never trusts the frontend's own gating: re-derives hard_delete from
     * table_schema, and checks THIS row specifically against every table
     * that can reference it (see checkRowReferences) before deleting —
     * not "could some row somewhere reference this table," which used to
     * block every delete on product/stock_item even when the one row
     * being deleted had no history at all (found live: a completely
     * unused test product couldn't be removed either).
     *
     * force=true skips that block and instead removes every referencing row
     * first (see cascadeDeleteRow) — an owner-driven, explicitly-confirmed
     * escalation for a row they want gone regardless of its history
     * (e.g. a test/retired product with real but no-longer-wanted fridge
     * count history), never the default path.
     */
    async deleteTableRow(tableName: string, row: Record<string, unknown>, actingUserId?: string, force = false): Promise<{ auditLogId: string }> {
        const tableMeta = await this.getTableMeta(tableName);
        if (!tableMeta?.hard_delete) throw new BadRequestException("Deleting rows is not enabled for this table.");
        if (tableName === "user") await this.assertStaffRemovable(row, actingUserId);

        const fields = await this.getFieldSchema(tableName);
        const keyCols = this.keyColumns(fields, tableName);

        if (force) {
            const auditLogId = await this.cascadeDeleteRow(tableName, row, keyCols, actingUserId);
            this.invalidateFor(tableName);
            return { auditLogId };
        }

        const blocker = await this.checkRowReferences(tableName, row, keyCols);
        if (blocker) throw new BadRequestException(blocker);

        const delegate = this.getDelegate(tableName);
        let auditLogId: string;
        try {
            auditLogId = await this.deleteRowTracked(tableName, row, keyCols, actingUserId);
        } catch (err) {
            // Same safety net as the bulk delete path (see bulkSaveTableRows) — checkRowReferences should always
            // catch this first, but a raw database message must never be the fallback if it somehow doesn't.
            const friendly = await explainWriteError(err, {
                tableName,
                isNew: false,
                row,
                labels: Object.fromEntries(fields.map((f) => [f.column_name, f.label || f.column_name])),
                titleColumn: fields.find((f) => f.is_title_column)?.column_name,
                findConflict: (where) => delegate.findFirst({ where }),
            });
            throw new BadRequestException(friendly.message);
        }
        this.invalidateFor(tableName);
        return { auditLogId };
    }

    /** A plain (non-cascading) delete, snapshotted into audit_log in the same transaction — so even the
     * common case is undoable, not just Force delete. */
    private async deleteRowTracked(tableName: string, row: Record<string, unknown>, keyCols: string[], performedBy?: string): Promise<string> {
        return this.prisma.$transaction(async (tx) => {
            const targetRow = await delegateFor(tx, tableName).findFirst({ where: keyWhere(keyCols, row) });
            if (!targetRow) throw new NotFoundException("Row not found.");
            const auditLogId = await this.auditLog.record(tx, tableName, "DELETE", { target: { table: tableName, row: targetRow }, cascaded: [] }, performedBy);
            await delegateFor(tx, tableName).deleteMany({ where: keyWhere(keyCols, row) });
            return auditLogId;
        });
    }

    /**
     * Whether THIS specific row (by its primary key) is still referenced
     * by any other table — a real per-row check, not "does this table
     * have any referencing columns at all" (every table with a
     * reasonably central role, like product or stock_item, always has
     * at least one of those — that used to make hard-delete permanently
     * unusable for them, see deleteTableRow's comment). Only supports a
     * single-column primary key, true of every hard_delete-eligible
     * table today; a compound-key table gets a clear refusal instead of
     * a wrong answer.
     *
     * Reads the REAL foreign keys from Postgres (information_schema), not
     * field_schema's `ref_table` — field_schema only exists to drive the
     * Data Tables UI's own reference pickers, so a table nobody made owner-
     * editable (fridge_count, product_movement, staff_food, production_plan...)
     * never gets a row there, and used to be invisible to this check. Found
     * live: deleting "Benchwarmer" passed this check clean, then failed with
     * a raw `fridge_count_product_id_fkey` Postgres error the owner saw
     * verbatim — the exact outcome this check exists to prevent. Querying
     * the database's own constraints can never drift out of date like that.
     */
    private async checkRowReferences(tableName: string, row: Record<string, unknown>, keyCols: string[]): Promise<string | null> {
        const blockers = await this.findRowBlockers(tableName, row, keyCols);
        if (blockers === "compound_key") return "Cannot permanently delete: this table's key is not simple enough to check for references.";
        if (!blockers.length) return null;
        const parts = blockers.map((b) => `${b.count} row${b.count === 1 ? "" : "s"} in "${b.label}"`);
        return `Cannot permanently delete: ${parts.join(" and ")} still reference this. Use Force delete to remove those along with it — this cannot be undone.`;
    }

    /** Every real reference actually blocking this row's delete, with a count and owner-facing label each — the
     * breakdown both checkRowReferences' message and forceDeleteRow's cascade are built from. */
    private async findRowBlockers(tableName: string, row: Record<string, unknown>, keyCols: string[]): Promise<{ table_name: string; column_name: string; label: string; count: number }[] | "compound_key"> {
        const referencedBy = await this.getRealForeignKeyReferences(tableName);
        if (!referencedBy.length) return [];
        if (keyCols.length !== 1) return "compound_key";
        const pkValue = row[keyCols[0]!];
        const blockers: { table_name: string; column_name: string; label: string; count: number }[] = [];
        for (const f of referencedBy) {
            const count = await this.getDelegate(f.table_name).count({ where: { [f.column_name]: pkValue } });
            if (count > 0) {
                const refTableMeta = await this.getTableMeta(f.table_name);
                blockers.push({ ...f, label: (refTableMeta?.label as string | undefined) || prettyTableName(f.table_name), count });
            }
        }
        return blockers;
    }

    /** Every (table, column) pair whose foreign key points at `tableName`'s primary key, straight from Postgres's
     * own catalog — always complete, unlike field_schema's owner-editable-reference metadata (see checkRowReferences). */
    private async getRealForeignKeyReferences(tableName: string): Promise<{ table_name: string; column_name: string }[]> {
        return this.prisma.$queryRaw<{ table_name: string; column_name: string }[]>`
            SELECT tc.table_name, kcu.column_name
            FROM information_schema.table_constraints tc
            JOIN information_schema.key_column_usage kcu
                ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
            JOIN information_schema.constraint_column_usage ccu
                ON tc.constraint_name = ccu.constraint_name AND tc.table_schema = ccu.table_schema
            WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public' AND ccu.table_name = ${tableName}
        `;
    }

    /**
     * The Force delete path: removes every row in every real-FK-referencing table first, then the row itself, all
     * in one transaction (so a failure partway through leaves nothing half-deleted). Only reachable after an owner
     * saw checkRowReferences' breakdown and asked to proceed anyway — this never runs on its own.
     *
     * Every row this deletes (the target and every cascaded row) is read with findMany/findFirst BEFORE its
     * deleteMany, so AuditLogService.record can snapshot exactly what existed — undo() recreates that snapshot
     * verbatim, not a best-effort guess.
     */
    private async cascadeDeleteRow(tableName: string, row: Record<string, unknown>, keyCols: string[], performedBy?: string): Promise<string> {
        if (keyCols.length !== 1) throw new BadRequestException("Cannot permanently delete: this table's key is not simple enough to check for references.");
        const pkValue = row[keyCols[0]!];
        const referencedBy = await this.getRealForeignKeyReferences(tableName);
        return this.prisma.$transaction(async (tx) => {
            const targetRow = await delegateFor(tx, tableName).findFirst({ where: keyWhere(keyCols, row) });
            if (!targetRow) throw new NotFoundException("Row not found.");

            const cascaded: AuditSnapshot["cascaded"] = [];
            for (const f of referencedBy) {
                const rows = await delegateFor(tx, f.table_name).findMany({ where: { [f.column_name]: pkValue } });
                if (rows.length) cascaded.push({ table: f.table_name, rows });
            }

            const auditLogId = await this.auditLog.record(tx, tableName, "FORCE_DELETE", { target: { table: tableName, row: targetRow }, cascaded }, performedBy);

            for (const c of cascaded) await delegateFor(tx, c.table).deleteMany({ where: { [referencedBy.find((f) => f.table_name === c.table)!.column_name]: pkValue } });
            await delegateFor(tx, tableName).deleteMany({ where: keyWhere(keyCols, row) });

            return auditLogId;
        });
    }

    /**
     * Batches N save/delete operations for one table in a single Postgres
     * transaction — mirrors the old system's single-lock-acquisition
     * rationale (many individual writes fighting over one global lock).
     * A bad row is caught individually and reported in its own result —
     * it doesn't abort the rest of the batch.
     */
    async bulkSaveTableRows(tableName: string, changes: RowChange[], actingUserId?: string): Promise<RowChangeResult[]> {
        const fields = await this.getFieldSchema(tableName);
        if (!fields.length) throw new BadRequestException("Unknown or unconfigured table.");
        const keyCols = this.keyColumns(fields, tableName);
        const tableMeta = await this.getTableMeta(tableName);
        const delegate = this.getDelegate(tableName);

        const results: RowChangeResult[] = [];
        for (const c of changes) {
            try {
                if (c.isDelete) {
                    if (!tableMeta?.hard_delete) throw new Error("Deleting rows is not enabled for this table.");
                    if (tableName === "user") await this.assertStaffRemovable(c.row, actingUserId);
                    if (c.force) {
                        const auditLogId = await this.cascadeDeleteRow(tableName, c.row, keyCols, actingUserId);
                        results.push({ key: c.key, ok: true, auditLogId });
                        continue;
                    }
                    const blocker = await this.checkRowReferences(tableName, c.row, keyCols);
                    if (blocker) throw new Error(blocker);
                    const auditLogId = await this.deleteRowTracked(tableName, c.row, keyCols, actingUserId);
                    results.push({ key: c.key, ok: true, auditLogId });
                    continue;
                }

                const clean = this.validateAndCleanRow(tableName, fields, c.isNew, c.row);
                await this.writeRow(tableName, fields, keyCols, c.isNew, clean);
                results.push({ key: c.key, ok: true, row: clean });
            } catch (err) {
                // Same plain-language pass every save error already gets (see writeRow/explainWriteError) — a delete
                // that slips past checkRowReferences for some reason the client doesn't know about yet must never
                // surface a raw Postgres message like "Foreign key constraint violated on the constraint:
                // `fridge_count_product_id_fkey`" (found live, on a real non-technical owner's screen). Safe to run
                // on an already-friendly message too — explainWriteError only rewrites what it recognizes as a raw
                // database error and passes anything else through unchanged.
                const friendly = await explainWriteError(err, {
                    tableName,
                    isNew: !c.isDelete && c.isNew,
                    row: c.row,
                    labels: Object.fromEntries(fields.map((f) => [f.column_name, f.label || f.column_name])),
                    titleColumn: fields.find((f) => f.is_title_column)?.column_name,
                    findConflict: (where) => delegate.findFirst({ where }),
                });
                results.push({ key: c.key, ok: false, error: toUserMessage(friendly) });
            }
        }
        if (changes.length) this.invalidateFor(tableName);
        return results;
    }

    /**
     * The one insert/update used by both the single-row and batch save, so
     * a database rejection is explained the same way on either path: a
     * duplicate email/token or a bad reference becomes a message naming
     * the value and who already has it (see write-error.ts), instead of the
     * raw "Unique constraint failed on the constraint: `user_email_key`".
     */
    private async writeRow(tableName: string, fields: FieldSchemaRow[], keyCols: string[], isNew: boolean, clean: Record<string, unknown>): Promise<void> {
        const delegate = this.getDelegate(tableName);
        try {
            if (tableName === "stock_item" && clean.sort_order !== null && clean.sort_order !== undefined) {
                const excludeId = !isNew && keyCols.length === 1 ? (clean[keyCols[0]!] as string) : undefined;
                await this.shiftStockItemSortOrder(Number(clean.sort_order), excludeId);
            }
            if (isNew) {
                const dup = await delegate.findFirst({ where: keyWhere(keyCols, clean) });
                if (dup) throw new BadRequestException("A row with this key already exists.");
                await delegate.create({ data: clean });
                if (tableName === "product") await this.provisionProductionPar(clean);
            } else {
                const result = await delegate.updateMany({ where: keyWhere(keyCols, clean), data: clean });
                if (result.count === 0) throw new NotFoundException("Row not found.");
            }
        } catch (err) {
            const message = (
                await explainWriteError(err, {
                    tableName,
                    isNew,
                    row: clean,
                    labels: Object.fromEntries(fields.map((f) => [f.column_name, f.label || f.column_name])),
                    titleColumn: fields.find((f) => f.is_title_column)?.column_name,
                    findConflict: (where) => delegate.findFirst({ where }),
                })
            ).message;
            // Only database rejections are rewritten; our own validation errors keep their type.
            if (message !== (err instanceof Error ? err.message : String(err))) throw new BadRequestException(message);
            throw err;
        }
    }

    /**
     * A staff member can only be deleted when nothing in the system points at them. Every table that records who did
     * something (submissions, transfers, staff food, requests, sales entries, audit corrections, assignments, the activity
     * log) clears that link when the person is deleted, so deleting someone with history would quietly erase who did
     * that work. Those people are set Active = off instead (they sink to the bottom of the list). Also refuses to delete
     * yourself or the last active admin, which would lock everyone out.
     */
    private async assertStaffRemovable(row: Record<string, unknown>, actingUserId?: string): Promise<void> {
        const userId = String(row.user_id ?? "");
        const person = await this.prisma.user.findUnique({ where: { user_id: userId } });
        if (!person) throw new NotFoundException("Row not found.");
        const [submissions, transfers, staffFood, requests, weeklySales, auditCorrections, assignedActions, activity, otherAdmins] = await Promise.all([
            this.prisma.submission.count({ where: { user_id: userId } }),
            this.prisma.stockTransfer.count({ where: { user_id: userId } }),
            this.prisma.staffFood.count({ where: { user_id: userId } }),
            this.prisma.request.count({ where: { OR: [{ user_id: userId }, { assigned_to: userId }] } }),
            this.prisma.weeklySales.count({ where: { entered_by: userId } }),
            this.prisma.auditCorrection.count({ where: { staff_member_id: userId } }),
            this.prisma.ownerAction.count({ where: { assigned_to: userId } }),
            this.prisma.activityLog.count({ where: { changed_by: userId } }),
            this.prisma.user.count({ where: { role: "ADMIN", active: true, user_id: { not: userId } } }),
        ]);
        const history: UserHistoryCounts = { submissions, transfers, staffFood, requests, weeklySales, auditCorrections, assignedActions, activity };
        const problem = explainUserBlockers({ name: person.name, role: person.role, active: person.active, isSelf: actingUserId === userId, otherActiveAdmins: otherAdmins }, history);
        if (problem) throw new BadRequestException(problem);
    }

    /** Puts a table's rows in their fixed display order (see data-tables.layout.ts). Reads only cached tables, so it costs no extra queries. */
    private async arrangeRows(tableName: string, rows: Record<string, unknown>[], includeInactive = false): Promise<Record<string, unknown>[]> {
        // The Stock Item Data Table always shows active AND inactive items
        // together (an inactive item is still a real stock item that may
        // need its price corrected, etc. — found live: an owner marked an
        // item inactive and it vanished from this list entirely, with no
        // way to edit it short of the separate Archived modal). Only the
        // Weekly Stocktake form itself (weekly-stocktake.service.ts) filters
        // by active, since that's the list staff actually count.
        if (tableName === "stock_item") {
            rows = await this.stockTakeItemRows();
        }
        if (tableName === "stock_item_par") {
            const ids = new Set((await this.stockTakeItemRows()).map((i) => String(i.stock_item_id)));
            rows = rows.filter((r) => ids.has(String(r.stock_item_id)));
        }
        if (!["production_par", "defrost_par", "product", "stock_item", "user"].includes(tableName)) return rows;
        const [kiosks, products, stockItems, defrostItems, productCategories, stockCategories] = await Promise.all([
            tableName === "production_par" || tableName === "defrost_par" ? this.tableCache.getAll<{ kiosk_id: string }>("kiosk") : [],
            tableName === "production_par" || tableName === "product" ? this.tableCache.getAll<{ product_id: string; name: string; product_category_id: string }>("product") : [],
            tableName === "stock_item" ? this.tableCache.getAll<{ stock_item_id: string; name: string; stock_category_id: string; sort_order: number | null }>("stock_item") : [],
            tableName === "defrost_par" ? this.tableCache.getAll<{ defrost_item_id: string; name: string }>("defrost_item") : [],
            this.enumOptions.getOptions("product_category"),
            this.enumOptions.getOptions("stock_category"),
        ]);
        const position = (options: { value: string }[]) => new Map(options.map((o, i) => [o.value, i] as const));
        const productPos = position(productCategories);
        const stockPos = position(stockCategories);
        const lookups: LayoutLookups = {
            kioskOrder: new Map([...kiosks].sort((a, b) => a.kiosk_id.localeCompare(b.kiosk_id)).map((k, i) => [k.kiosk_id, i] as const)),
            products: new Map(products.map((p) => [p.product_id, { name: p.name, categoryOrder: productPos.get(p.product_category_id) ?? 9999 }] as const)),
            stockItems: new Map(stockItems.map((s) => [s.stock_item_id, { name: s.name, categoryOrder: stockPos.get(s.stock_category_id) ?? 9999, sortOrder: s.sort_order }] as const)),
            defrostItemNames: new Map(defrostItems.map((d) => [d.defrost_item_id, d.name] as const)),
        };
        return orderRows(tableName, rows, lookups);
    }

    /**
     * The Stock Item list everywhere in Data Tables is the Weekly Stocktake list — the same category rule the stocktake form, its
     * processor and Product Prices use (stocktakeCategoryIds) — so the two can never drift apart. The Food Waste (per 100g)
     * tracking items are not on the Stock Take; they stay in the database for the Food Waste form but are not listed here.
     */
    private async stockTakeItemRows(): Promise<Record<string, unknown>[]> {
        const [items, categories] = await Promise.all([this.tableCache.getAll<{ active: boolean; stock_category_id: string } & Record<string, unknown>>("stock_item"), this.enumOptions.getOptions("stock_category")]);
        const ids = stocktakeCategoryIds(categories);
        return items.filter((i) => ids.has(i.stock_category_id)); // inactive items stay listed so the owner can switch them back on
    }

    /**
     * The stock items selectable from OTHER tables' own reference pickers here (e.g. Supplier Item Map, Defrost
     * Item) — the Stock Take list, minus "Kiosk (ambient product only)" stocktake-only duplicates (ambient_duplicate_of
     * set), which only ever belong on the Weekly Stocktake itself (see catalogItems in stocktake-items.util.ts) —
     * still active or not, so a row that already links to one since switched off still resolves its name here,
     * same as stockTakeItemRows above.
     */
    private async stockItemReferenceRows(): Promise<Record<string, unknown>[]> {
        const [items, categories] = await Promise.all([
            this.tableCache.getAll<{ active: boolean; stock_category_id: string; ambient_duplicate_of: string | null } & Record<string, unknown>>("stock_item"),
            this.enumOptions.getOptions("stock_category"),
        ]);
        const ids = stocktakeCategoryIds(categories);
        return items.filter((i) => ids.has(i.stock_category_id) && !i.ambient_duplicate_of);
    }

    private async getFieldSchema(tableName: string): Promise<FieldSchemaRow[]> {
        const all = await this.tableCache.getAll<FieldSchemaRow>("field_schema");
        return all.filter((f) => f.table_name === tableName);
    }

    private async getTableMeta(tableName: string): Promise<Record<string, unknown> | undefined> {
        const all = await this.tableCache.getAll<Record<string, unknown>>("table_schema");
        return all.find((t) => t.table_name === tableName);
    }

    private keyColumns(fields: FieldSchemaRow[], tableName: string): string[] {
        // type=sub_table rows describe an embedded CHILD table relationship
        // (column_name is the child's own name, not a real column on this
        // table) — some of the real field_schema data marks these
        // primary_key: true too (a modeling quirk in the source data,
        // presumably harmless for the old Sheets-row-matching DAL but not
        // for Prisma's literal compound-key `where`), so they must be
        // excluded here regardless of that flag's value.
        const cols = fields.filter((f) => f.primary_key && f.type !== "sub_table").map((f) => f.column_name);
        if (!cols.length) throw new BadRequestException(`${tableName} has no primary key configured.`);
        return cols;
    }

    private getDelegate(tableName: string): PrismaDelegate {
        return delegateFor(this.prisma, tableName);
    }

    /**
     * Every write path ends here. Invalidates the written table itself,
     * plus field_schema/table_schema whenever THOSE are the table being
     * edited (they drive every other table's bootstrap, so a stale cache
     * of them would misdescribe every other table until it happened to be
     * touched too) — invalidate(tableName) already covers that case since
     * the cache key equals the table name, this just documents it.
     */
    private invalidateFor(tableName: string): void {
        this.tableCache.invalidate(tableName);
        if (tableName === "enum_option") this.enumOptions.invalidate();
        // `setting` isn't in TableCacheService's cached-table set (its own
        // reads go through SettingsService's separate cache — see
        // DashboardSettingsService.save), so the invalidate() above is a
        // no-op for it; this is the one that actually matters if the
        // `setting` table is ever reachable through the generic grid
        // (today it isn't — Settings has its own dedicated page — but
        // saveTableRow/bulkSaveTableRows take an arbitrary table name, so
        // nothing stops a future caller from reaching this path).
        if (tableName === "setting") this.settings.invalidate();
    }

    /**
     * Re-validates required/min/max and strips any column the schema
     * doesn't allow for this operation — the frontend's own checks are UX
     * only, this is the real gate. Key columns come from primary_key, not
     * inferred from editable flags: required on insert, carried through
     * as-is on update.
     */
    private validateAndCleanRow(tableName: string, fields: FieldSchemaRow[], isNew: boolean, row: Record<string, unknown>): Record<string, unknown> {
        const clean: Record<string, unknown> = {};
        for (const f of fields) {
            // Not a real column — an embedded child-table marker (see
            // keyColumns' comment on the same quirk). Never part of the
            // row payload, regardless of any other flag on it.
            if (f.type === "sub_table") continue;

            const label = f.label || f.column_name;

            if (f.primary_key) {
                const val = row[f.column_name];
                if (isNew && isBlank(val)) throw new Error(`${label} is required.`);
                clean[f.column_name] = val;
                continue;
            }

            const allowed = isNew ? f.editable_on_create === true : f.editable_on_update === true;
            if (!allowed) continue;

            const val = row[f.column_name];
            if (f.required && isBlank(val)) throw new Error(`${label} is required.`);

            const isNumericType = f.type === "integer" || f.type === "decimal" || f.type === "money";
            if (isNumericType && !isBlank(val)) {
                const num = Number(val);
                if (Number.isNaN(num)) throw new Error(`${label} must be a number.`);
                if (f.type === "integer" && !Number.isInteger(num)) throw new Error(`${label} must be a whole number.`);
                if (f.min !== null && f.min !== undefined && num < Number(f.min)) throw new Error(`${label} must be at least ${f.min}.`);
                if (f.max !== null && f.max !== undefined && num > Number(f.max)) throw new Error(`${label} must be at most ${f.max}.`);
            }
            // A cleared cell arrives as "" (Tabulator's empty-cell value),
            // but Prisma's Int/Decimal columns reject an empty string
            // outright ("Failed to parse empty string") — unlike a genuine
            // blank text field, "" here only ever means "no value", so it
            // must become a real null, never be written literally.
            clean[f.column_name] = isNumericType && val === "" ? null : val;
        }
        // Sign-in looks a user up by the Google account's email, which is
        // always lowercase, and the unique index is case-sensitive. An email
        // typed as "Jane@Gmail.com " (or with a stray space) would never
        // match at sign-in, so a duplicate inactive "Jane" row got
        // auto-created next to it — the root of most duplicate-email clashes.
        if (tableName === "user" && typeof clean.email === "string") {
            clean.email = clean.email.trim().toLowerCase();
            if (!clean.email) throw new Error("Email is required.");
        }
        return clean;
    }

    /**
     * Spreadsheet-style "insert a row": setting an item's Sheet Order to a
     * number another active item already holds pushes that item (and
     * everything after it) one place later, instead of leaving two items
     * sitting on the same number — found live: a new item set to 104 just
     * sat alongside the existing 104 rather than taking its place. Scoped
     * to active items only (inactive ones sort to the end regardless of
     * their stale number, so renumbering them achieves nothing); excludeId
     * leaves the row being edited out of its own shift when it already had
     * a number and is only moving to a new one.
     */
    private async shiftStockItemSortOrder(targetSortOrder: number, excludeId?: string): Promise<void> {
        if (!Number.isFinite(targetSortOrder)) return;
        await this.prisma.stockItem.updateMany({
            where: { active: true, sort_order: { gte: targetSortOrder }, ...(excludeId ? { stock_item_id: { not: excludeId } } : {}) },
            data: { sort_order: { increment: 1 } },
        });
    }

    /** Auto-creates blank production_par rows for every kiosk of a newly
     * created product's brand — closes the gap where a product with no par
     * row is invisible to Production Par/Fridge Count/the production plan.
     * Best-effort: never allowed to fail the product save itself. Writes
     * production_par as a side effect of a `product` save, so the caller's
     * own invalidateFor("product") never touches it — invalidate it here,
     * at the one place that actually knows these rows were just created,
     * rather than relying on the caller to know about this side effect. */
    private async provisionProductionPar(product: Record<string, unknown>): Promise<void> {
        try {
            const brandId = product.brand_id as string | null;
            const kiosks = await this.prisma.kiosk.findMany({
                where: { active: true, ...(brandId ? { brand_id: brandId } : {}) },
            });
            for (const kiosk of kiosks) {
                await this.prisma.productionPar.create({
                    data: {
                        kiosk_id: kiosk.kiosk_id,
                        product_id: product.product_id as string,
                        MONDAY: 0,
                        TUESDAY: 0,
                        WEDNESDAY: 0,
                        THURSDAY: 0,
                        FRIDAY: 0,
                        SATURDAY: 0,
                        SUNDAY: 0,
                    },
                });
            }
            if (kiosks.length) this.tableCache.invalidate("production_par");
            this.tableCache.invalidate("production_par");
        } catch (err) {
            // eslint-disable-next-line no-console
            console.error(`production_par auto-provisioning failed for ${product.product_id}:`, err);
        }
    }
}

/**
 * Every call site (findFirst, updateMany, deleteMany) takes Prisma's
 * general WhereInput, not WhereUniqueInput — a flat AND of field filters
 * is correct for both a single-column and a composite key here. The
 * nested compound-key shorthand ({ enum_type_value: { enum_type, value } })
 * only exists on WhereUniqueInput (findUnique/update/delete, singular),
 * which nothing in this file uses; passing it to updateMany/deleteMany/
 * findFirst throws "Unknown argument" — confirmed live against a real
 * composite-@@id table (enum_option) editing/deleting an existing row.
 */
function keyWhere(keyCols: string[], row: Record<string, unknown>): Record<string, unknown> {
    const where: Record<string, unknown> = {};
    for (const k of keyCols) where[k] = row[k];
    return where;
}

/** "fridge_count" -> "Fridge Count" — the fallback label for a table with no table_schema row of its own (every
 * internal, never-owner-editable table a hard-delete can be blocked by: fridge_count, product_movement, ...). */
function prettyTableName(tableName: string): string {
    return tableName.split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

function isBlank(val: unknown): boolean {
    return val === undefined || val === null || val === "";
}

/**
 * A bad row's real cause is usually one of the `throw new Error(...)`
 * messages above (already short and user-facing), but an unexpected
 * Prisma error's own .message is a multi-line dump with a code frame and
 * this repo's absolute file paths — never meant for an end user. This
 * shows in the per-row bulk-save result (unlike a single save_table_row
 * failure, which goes through HttpExceptionFilter and never reaches the
 * client raw), so it's sanitized here specifically: keep it as-is when
 * short, otherwise take just the last non-empty line, which for Prisma's
 * own errors is consistently the actual human-readable reason.
 */
function toUserMessage(err: unknown): string {
    const message = err instanceof Error ? err.message : String(err);
    if (message.length <= 200 && !message.includes("\n")) return message;
    const lines = message.split("\n").map((l) => l.trim()).filter(Boolean);
    return lines[lines.length - 1] || "Could not save this row.";
}
