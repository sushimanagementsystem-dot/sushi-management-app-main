import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service.js";
import { TableCacheService } from "../../reference-data/table-cache.service.js";
import { OwnerActionStateService, RESOLVED_STATUSES } from "./owner-action-state.service.js";
import { UploadService } from "../../upload/upload.service.js";
import { EnumOptionService } from "../../reference-data/enum-option.service.js";
import { computeItemTrigger, loadConfirmedCounts } from "../../common/purchasing-trigger.util.js";
import { catalogItems, stocktakeItems } from "../../common/stocktake-items.util.js";
import type { Kiosk, OwnerAction, Prisma, StockItem, User } from "@prisma/client";

const PRIORITY_RANK: Record<string, number> = { URGENT: 0, NORMAL: 1, LOW: 2 };

export type BootstrapActionInboxFilters = {
    status?: string;
    category?: string;
    priority?: string;
    kioskId?: string;
    includeClosed?: boolean;
    createdFrom?: string;
    createdTo?: string;
    page?: number;
    pageSize?: number;
    /** "orders" = only purchasing order emails; "general" = everything else. Omitted = every category (the old behaviour). */
    view?: InboxView;
    /** Case-insensitive match on title or owner note — and, for order emails, the supplier name. */
    search?: string;
    /** Order emails only: SENT (emailed), FAILED (an email error, never sent) or NOT_SENT (neither). */
    emailStatus?: OrderEmailStatus;
};

export type InboxView = "general" | "orders";
export type OrderEmailStatus = "SENT" | "FAILED" | "NOT_SENT";

/** The one category the Order Emails section is built from — every purchasing recommendation is emailed to the owner (PurchasingScanService). */
export const ORDER_EMAIL_CATEGORY = "PURCHASING_RECOMMENDATION";

/** The category condition that defines a view; undefined = no condition. */
function viewCategoryWhere(view: InboxView | undefined): Prisma.OwnerActionWhereInput {
    if (view === "orders") return { category: ORDER_EMAIL_CATEGORY };
    if (view === "general") return { category: { not: ORDER_EMAIL_CATEGORY } };
    return {};
}

const EMAIL_STATUS_WHERE: Record<OrderEmailStatus, Prisma.OwnerActionWhereInput> = {
    SENT: { purchasing_batches: { some: { emailed_at: { not: null } } } },
    FAILED: { purchasing_batches: { some: { emailed_at: null, email_error: { not: null } } } },
    NOT_SENT: { purchasing_batches: { every: { emailed_at: null, email_error: null } } },
};

/**
 * Owner-facing queue/triage logic for `owner_action` — port of
 * backend/dashboard/ActionInbox.js's generic (non-category-specific)
 * paths. Category approval flows live in their own services (see
 * StocktakeReviewService, StockTransferReviewService,
 * InvoiceReviewService, AuditReviewService) — this one handles the list,
 * the detail modal's per-category joins, and generic triage edits.
 */
@Injectable()
export class ActionInboxService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly tableCache: TableCacheService,
        private readonly ownerActionState: OwnerActionStateService,
        private readonly upload: UploadService,
        private readonly enumOptions: EnumOptionService,
    ) {}

    /**
     * Everything the inbox LIST needs in one call. Deliberately does NOT
     * embed category-specific linked data or activity_log history — those
     * are real joins across other tables and would make this call slower
     * forever as history piles up; getActionDetail fetches that, scoped
     * to one action, only when a card is actually opened.
     *
     * Filtering happens in the `where` clause (DB-side, not fetch-then-
     * filter) and the response is paginated — only the current page's rows
     * cross the wire. `counts` is intentionally computed from the whole
     * table via a separate groupBy, independent of the active filters —
     * it's the portfolio-wide overview badges, not a "matches your filter"
     * count, so it can't be derived from the (now filtered) `rows` list.
     */
    async bootstrap(filters: BootstrapActionInboxFilters = {}) {
        const page = Math.max(1, Math.floor(filters.page ?? 1));
        const pageSize = Math.min(200, Math.max(1, Math.floor(filters.pageSize ?? 25)));

        const view = filters.view;
        const viewWhere = viewCategoryWhere(view);
        const where: Prisma.OwnerActionWhereInput = { ...viewWhere };
        const and: Prisma.OwnerActionWhereInput[] = [];
        if (filters.status) where.status = filters.status;
        else if (!filters.includeClosed) where.status = { notIn: RESOLVED_STATUSES };
        // The Order Emails view is one category by definition, so a category filter only narrows the general view.
        if (filters.category && view !== "orders") and.push({ category: filters.category });
        if (filters.priority) where.priority = filters.priority;
        if (filters.kioskId) where.kiosk_id = filters.kioskId;
        if (filters.createdFrom || filters.createdTo) {
            where.created_at = {
                ...(filters.createdFrom ? { gte: new Date(filters.createdFrom) } : {}),
                ...(filters.createdTo ? { lt: new Date(filters.createdTo) } : {}),
            };
        }
        const search = filters.search?.trim();
        if (search) {
            const contains = { contains: search, mode: "insensitive" as const };
            and.push({
                OR: [
                    { title: contains },
                    { owner_note: contains },
                    ...(view === "orders" ? [{ purchasing_batches: { some: { supplier: { name: contains } } } }] : []),
                ],
            });
        }
        if (view === "orders" && filters.emailStatus && EMAIL_STATUS_WHERE[filters.emailStatus]) and.push(EMAIL_STATUS_WHERE[filters.emailStatus]);
        if (and.length) where.AND = and;

        // Urgent count is scoped to OPEN items only (never includes
        // resolved/closed ones, regardless of includeClosed) — it's meant
        // to answer "how many things need my attention right now," not a
        // historical tally. byStatus/urgentOpen ignore every filter except
        // the view itself (they're the overview badges for the section the
        // owner is in); byCategory stays whole-table.
        const openWhere = { status: { notIn: RESOLVED_STATUSES } };
        const [filteredRows, statusGroups, categoryGroups, urgentOpenCount, generalOpen, ordersOpen, allKiosks, allUsers, allStockItems, stockCategories] = await Promise.all([
            this.prisma.ownerAction.findMany({ where }),
            this.prisma.ownerAction.groupBy({ by: ["status"], where: viewWhere, _count: { _all: true } }),
            this.prisma.ownerAction.groupBy({ by: ["category"], _count: { _all: true } }),
            this.prisma.ownerAction.count({ where: { ...viewWhere, priority: "URGENT", ...openWhere } }),
            this.prisma.ownerAction.count({ where: { ...viewCategoryWhere("general"), ...openWhere } }),
            this.prisma.ownerAction.count({ where: { ...viewCategoryWhere("orders"), ...openWhere } }),
            this.tableCache.getAll<Kiosk>("kiosk"),
            this.tableCache.getAll<User>("user"),
            this.tableCache.getAll<StockItem>("stock_item"),
            this.enumOptions.getOptions("stock_category"),
        ]);

        const counts = {
            byStatus: {} as Record<string, number>,
            byCategory: {} as Record<string, number>,
            urgentOpen: urgentOpenCount,
            /** Open items per section — the numbers on the General / Order Emails switch. */
            openByView: { general: generalOpen, orders: ordersOpen },
        };
        for (const g of statusGroups) counts.byStatus[g.status] = g._count._all;
        for (const g of categoryGroups) counts.byCategory[g.category] = g._count._all;

        // Priority tier first (URGENT above NORMAL above LOW — the whole
        // point of a triage inbox), newest-created first within a tier —
        // this was ascending (oldest first) before, which buried today's
        // new items under whatever had been sitting open the longest.
        const sorted = [...filteredRows].sort(
            (a: OwnerAction, b: OwnerAction) =>
                (PRIORITY_RANK[a.priority] ?? 1) - (PRIORITY_RANK[b.priority] ?? 1) || b.created_at.getTime() - a.created_at.getTime(),
        );
        const totalRows = sorted.length;
        const pageRows = sorted.slice((page - 1) * pageSize, page * pageSize);
        const kioskNameById = new Map(allKiosks.map((k) => [k.kiosk_id, k.name]));
        const orderEmailById = await this.orderEmailSummaries(pageRows.filter((r) => r.category === ORDER_EMAIL_CATEGORY).map((r) => r.owner_action_id));

        return {
            rows: pageRows.map((r) => ({
                ...r,
                kioskName: (r.kiosk_id && kioskNameById.get(r.kiosk_id)) || r.kiosk_id,
                ...(r.category === ORDER_EMAIL_CATEGORY ? { orderEmail: orderEmailById.get(r.owner_action_id) ?? null } : {}),
            })),
            totalRows,
            page,
            pageSize,
            counts,
            kiosks: allKiosks.filter((k) => k.active).map((k) => ({ id: k.kiosk_id, name: k.name })),
            users: allUsers.map((u) => ({ id: u.user_id, name: u.name })),
            // The catalog, not the stocktake list: a Food Waste "(per 100g)" tracking-only item (Tuna, Sushi
            // Rice...) was showing up here and could be picked for an invoice line, which invoice-ai.service.ts's
            // own matching deliberately never does — and neither should a "Kiosk (ambient product only)"
            // stocktake-only duplicate, which is this list's picker's entire reason for excluding it (see
            // catalogItems). Sorted by name so the picker's first-40-results cap (SearchPick) shows a meaningful,
            // predictable slice before the owner even types anything, not whatever order the DB happened to return.
            stockItems: catalogItems(allStockItems, stockCategories)
                .map((s) => ({ id: s.stock_item_id, name: s.name, unit: s.count_unit }))
                .sort((a, b) => a.name.localeCompare(b.name)),
            // Stocktake Review's own "add a missed line" picker needs the stocktake list instead — it must still
            // offer an ambient duplicate, since that's exactly the kind of line a stocktake review is for catching.
            stocktakeStockItems: stocktakeItems(allStockItems, stockCategories)
                .map((s) => ({ id: s.stock_item_id, name: s.name, unit: s.count_unit }))
                .sort((a, b) => a.name.localeCompare(b.name)),
        };
    }

    /**
     * The email side of each purchasing card on the current page — who the order is for, whether the email went
     * out (and to whom, or why not) and how many lines it holds — so the Order Emails list can show it without
     * opening every card. One query for the page, not one per row.
     */
    private async orderEmailSummaries(ownerActionIds: string[]) {
        const out = new Map<string, { supplierName: string; generatedAt: Date; emailedAt: Date | null; emailedTo: string | null; emailError: string | null; emailStatus: OrderEmailStatus; lineCount: number }>();
        if (!ownerActionIds.length) return out;
        const batches = await this.prisma.purchasingBatch.findMany({
            where: { owner_action_id: { in: ownerActionIds } },
            orderBy: { generated_at: "desc" },
            select: {
                owner_action_id: true,
                generated_at: true,
                emailed_at: true,
                emailed_to: true,
                email_error: true,
                supplier: { select: { name: true } },
                _count: { select: { purchasing_batch_lines: true } },
            },
        });
        for (const b of batches) {
            if (!b.owner_action_id || out.has(b.owner_action_id)) continue; // newest batch per action wins
            out.set(b.owner_action_id, {
                supplierName: b.supplier?.name ?? "",
                generatedAt: b.generated_at,
                emailedAt: b.emailed_at,
                emailedTo: b.emailed_to,
                emailError: b.email_error,
                emailStatus: b.emailed_at ? "SENT" : b.email_error ? "FAILED" : "NOT_SENT",
                lineCount: b._count.purchasing_batch_lines,
            });
        }
        return out;
    }

    /**
     * Everything one card's detail modal needs — the action's own fields,
     * activity_log history, and category-specific linked data, fetched
     * fresh on every open. Self-sufficient (never relies on the caller
     * already having the row from a `bootstrap` list call) since with
     * server-side pagination a deep-linked or just-changed action may not
     * be on whatever page the list last loaded.
     */
    /**
     * Every page of an invoice INCLUDING replaced ones (kept for recovery), each with: whether it is the current version, its
     * version number on that page, when it was uploaded / replaced, and whether the stored image is actually still there.
     * A legacy Google Drive link can't be checked from here, so `missing` is null for those.
     */
    private async describeInvoiceFiles<T extends { delivery_file_id: string; page_sequence: number | null; file_url: string | null; drive_file_id: string | null; replaces_file_id: string | null; is_active: boolean }>(files: T[]) {
        const byId = new Map(files.map((f) => [f.delivery_file_id, f]));
        const depth = (f: T): number => {
            let n = 1;
            let cur: T | undefined = f;
            const seen = new Set<string>();
            while (cur?.replaces_file_id && !seen.has(cur.delivery_file_id)) {
                seen.add(cur.delivery_file_id);
                cur = byId.get(cur.replaces_file_id);
                if (cur) n += 1;
            }
            return n;
        };
        const described = await Promise.all(
            files.map(async (f) => {
                const url = f.file_url || f.drive_file_id || "";
                const check = url.startsWith("/uploads/") ? await this.upload.exists(url) : null;
                return { ...f, versionNumber: depth(f), uploadedAt: check?.createdAt ?? null, missing: check ? !check.exists : url ? null : true };
            }),
        );
        return described.sort((a, b) => (a.page_sequence ?? 0) - (b.page_sequence ?? 0) || a.versionNumber - b.versionNumber);
    }

    async getActionDetail(ownerActionId: string) {
        const [action, activity, allKiosks] = await Promise.all([
            this.prisma.ownerAction.findUnique({ where: { owner_action_id: ownerActionId } }),
            this.prisma.activityLog.findMany({ where: { owner_action_id: ownerActionId }, orderBy: { changed_at: "asc" } }),
            this.tableCache.getAll<Kiosk>("kiosk"),
        ]);
        if (!action) throw new NotFoundException("Action not found.");

        const kioskNameById = new Map(allKiosks.map((k) => [k.kiosk_id, k.name]));
        const out: Record<string, unknown> = {
            ...action,
            kioskName: (action.kiosk_id && kioskNameById.get(action.kiosk_id)) || action.kiosk_id,
            activity,
        };
        const submissionId = action.source_submission_id;

        switch (action.category) {
            case "HELP_ISSUE":
                out.request = submissionId ? await this.prisma.request.findFirst({ where: { submission_id: submissionId } }) : null;
                break;

            case "STOCKTAKE_REVIEW": {
                const header = submissionId ? await this.prisma.stocktakeHeader.findFirst({ where: { submission_id: submissionId } }) : null;
                out.stocktakeHeader = header ?? null;
                if (header) {
                    const lines = await this.prisma.stocktakeLine.findMany({ where: { stocktake_header_id: header.stocktake_header_id } });
                    const items = await this.tableCache.getAll<StockItem>("stock_item");
                    const itemById = new Map(items.map((i) => [i.stock_item_id, i]));
                    out.stocktakeLines = lines.map((l) => ({ ...l, stockItemName: itemById.get(l.stock_item_id)?.name ?? l.stock_item_id }));
                } else {
                    out.stocktakeLines = [];
                }
                break;
            }

            case "TRANSFER_APPROVAL":
            case "TRANSFER_APPLY": {
                const transfers = submissionId ? await this.prisma.stockTransfer.findMany({ where: { submission_id: submissionId } }) : [];
                const items = await this.tableCache.getAll<StockItem>("stock_item");
                const itemById = new Map(items.map((i) => [i.stock_item_id, i]));
                // Surfaced so the owner can sanity-check a qty/unit typo at a glance (e.g. "20 boxes" of
                // something that should read "20 units" jumps out once it prices at 10x what's normal) —
                // same current_unit_cost StockTransferReviewService.apply() already uses to cost the
                // posted stock_movement, just shown earlier, at review time, not only after the fact.
                out.transfers = transfers.map((t) => {
                    const item = itemById.get(t.stock_item_id);
                    const unitCost = item?.current_unit_cost ?? null;
                    const estimatedValue = unitCost === null ? null : Math.round(Number(t.qty) * Number(unitCost) * 100) / 100;
                    return { ...t, stockItemName: item?.name ?? t.stock_item_id, unitCost: unitCost === null ? null : Number(unitCost), estimatedValue };
                });
                break;
            }

            case "INVOICE_REVIEW": {
                const header = submissionId ? await this.prisma.deliveryHeader.findFirst({ where: { submission_id: submissionId } }) : null;
                out.deliveryHeader = header ?? null;
                if (header) {
                    const [supplier, files, lines] = await Promise.all([
                        this.prisma.supplier.findUnique({ where: { supplier_id: header.supplier_id } }),
                        this.prisma.deliveryFile.findMany({ where: { delivery_header_id: header.delivery_header_id } }),
                        this.prisma.invoiceLine.findMany({ where: { delivery_header_id: header.delivery_header_id } }),
                    ]);
                    const items = await this.tableCache.getAll<StockItem>("stock_item");
                    const itemById = new Map(items.map((i) => [i.stock_item_id, i]));
                    out.supplierName = supplier?.name ?? "";
                    out.deliveryFiles = await this.describeInvoiceFiles(files);
                    // stockItemUnit/suggestedUnitCost: AI extraction sometimes can't find a sensible unit cost
                    // (e.g. an invoice priced per kg for an item we track per box, with no fixed kg-per-box
                    // ratio to convert by — salmon is the recurring case) and leaves unit_cost null, which
                    // posts as a silent €0 line unless the owner notices and fills it in. The stock item's own
                    // last-known cost is offered as a starting point to correct from, not asserted as right.
                    out.invoiceLines = lines.map((l) => {
                        const item = l.stock_item_id ? itemById.get(l.stock_item_id) : undefined;
                        return {
                            ...l,
                            stockItemName: item?.name ?? "",
                            stockItemUnit: item?.count_unit ?? "",
                            suggestedUnitCost: item?.current_unit_cost === undefined || item?.current_unit_cost === null ? null : Number(item.current_unit_cost),
                        };
                    });
                } else {
                    out.supplierName = "";
                    out.deliveryFiles = [];
                    out.invoiceLines = [];
                }
                break;
            }

            case "AUDIT_REVIEW": {
                const response = submissionId ? await this.prisma.auditResponse.findFirst({ where: { submission_id: submissionId } }) : null;
                out.auditResponse = response ?? null;
                if (response) {
                    const answers = await this.prisma.auditAnswer.findMany({ where: { audit_response_id: response.audit_response_id } });
                    // One findMany for every question + one for every
                    // section, not one findUnique of each per answer — a
                    // real audit has enough questions (59 in this dataset)
                    // that the old per-answer round trips were a real N+1,
                    // the same class of thing that made stocktake/fridge-
                    // count slow before those were fixed the same way.
                    const [questions, correctiveActions] = await Promise.all([
                        this.prisma.auditQuestion.findMany({ where: { audit_question_id: { in: answers.map((a) => a.audit_question_id) } } }),
                        this.prisma.correctiveAction.findMany({ where: { audit_response_id: response.audit_response_id } }),
                    ]);
                    const sectionIds = [...new Set(questions.map((q) => q.audit_section_id).filter((id): id is string => !!id))];
                    const sections = sectionIds.length
                        ? await this.prisma.auditSection.findMany({ where: { audit_section_id: { in: sectionIds } } })
                        : [];
                    const questionById = new Map(questions.map((q) => [q.audit_question_id, q]));
                    const sectionById = new Map(sections.map((s) => [s.audit_section_id, s]));

                    out.auditAnswers = answers.map((a) => {
                        const q = questionById.get(a.audit_question_id);
                        const section = q?.audit_section_id ? sectionById.get(q.audit_section_id) : null;
                        return {
                            ...a,
                            questionText: q?.question_text ?? "",
                            sectionName: section?.name ?? "",
                            passAnswer: q?.pass_answer ?? "",
                            critical: q?.critical === true,
                            evidenceRequired: q?.evidence_required === true,
                            weight: q?.weight ?? null,
                        };
                    });

                    // The "applicable corrections" the final result needs —
                    // one corrective_action per owner-confirmed failure,
                    // already created by AuditReviewService.reviewAnswer as
                    // each answer gets decided. Attaching them here means
                    // the final-result view never needs a second call.
                    out.correctiveActions = correctiveActions.map((ca) => ({
                        ...ca,
                        questionText: questionById.get(ca.audit_question_id)?.question_text ?? "",
                    }));
                } else {
                    out.auditAnswers = [];
                    out.correctiveActions = [];
                }
                break;
            }

            case "AUDIT_CORRECTION_REVIEW": {
                // Every correction a kiosk submits while this card is open lands here together (see
                // AuditCorrectionProcessor) — not just the one tied to this card's own source_submission_id.
                const corrections = await this.prisma.auditCorrection.findMany({
                    where: { owner_action_id: action.owner_action_id },
                    orderBy: { audit_correction_id: "asc" },
                });
                const correctiveActions = await this.prisma.correctiveAction.findMany({
                    where: { corrective_action_id: { in: [...new Set(corrections.map((c) => c.corrective_action_id))] } },
                });
                const caById = new Map(correctiveActions.map((ca) => [ca.corrective_action_id, ca]));
                const questions = await this.prisma.auditQuestion.findMany({
                    where: { audit_question_id: { in: [...new Set(correctiveActions.map((ca) => ca.audit_question_id))] } },
                });
                const questionById = new Map(questions.map((q) => [q.audit_question_id, q]));
                out.auditCorrections = corrections.map((c) => {
                    const ca = caById.get(c.corrective_action_id) ?? null;
                    return { ...c, correctiveAction: ca, questionText: ca ? (questionById.get(ca.audit_question_id)?.question_text ?? "") : "" };
                });
                break;
            }

            case "DAMAGE_REVIEW": {
                const m = submissionId ? await this.prisma.productMovement.findFirst({ where: { submission_id: submissionId, movement_type: "DAMAGE" } }) : null;
                if (m) {
                    const product = await this.prisma.product.findUnique({ where: { product_id: m.product_id } });
                    out.damageMovement = { ...m, productName: product?.name ?? m.product_id };
                } else {
                    out.damageMovement = null;
                }
                break;
            }

            case "PURCHASING_RECOMMENDATION": {
                const batch = await this.prisma.purchasingBatch.findFirst({ where: { owner_action_id: action.owner_action_id } });
                out.purchasingBatch = batch ?? null;
                out.purchasingSupplierName = "";
                out.purchasingLines = [];
                if (!batch) break;

                const supplier = batch.supplier_id ? await this.prisma.supplier.findUnique({ where: { supplier_id: batch.supplier_id } }) : null;
                out.purchasingSupplierName = supplier?.name ?? "";

                // Per-kiosk breakdown isn't stored (see PurchasingScanService) —
                // it's re-derived live from current stock_item_par +
                // stock_movement data every time this action is opened, using
                // the exact same computeItemTrigger the weekly scan itself uses.
                //
                // kiosks fetched first (cached, cheap) so the movement query
                // below can filter to active kiosks — an unfiltered
                // stockMovement.findMany() here used to pull every movement
                // row ever recorded, across every kiosk including inactive
                // ones, on every single open of this action.
                const kiosks = await this.tableCache.getAll<Kiosk>("kiosk");
                const activeKiosks = kiosks.filter((k) => k.active);
                const activeKioskIds = activeKiosks.map((k) => k.kiosk_id);
                // Orders are now drafted per kiosk (action.kiosk_id set) rather than combined across every
                // kiosk — a batch from before that change still has no kiosk_id, so it keeps the old
                // all-kiosks breakdown for backward compatibility with that historical data.
                const breakdownKiosks = action.kiosk_id ? activeKiosks.filter((k) => k.kiosk_id === action.kiosk_id) : activeKiosks;

                const [batchLines, allParRows, allMovements, items, confirmedCounts] = await Promise.all([
                    this.prisma.purchasingBatchLine.findMany({ where: { purchasing_batch_id: batch.purchasing_batch_id } }),
                    this.prisma.stockItemPar.findMany(),
                    this.prisma.stockMovement.findMany({ where: { kiosk_id: { in: activeKioskIds } } }),
                    this.tableCache.getAll<StockItem>("stock_item"),
                    loadConfirmedCounts(this.prisma as never, activeKioskIds),
                ]);
                const itemById = new Map(items.map((i) => [i.stock_item_id, i]));
                const ambientDuplicatesByRealId = new Map<string, string[]>();
                for (const i of items) {
                    if (!i.ambient_duplicate_of) continue;
                    ambientDuplicatesByRealId.set(i.ambient_duplicate_of, [...(ambientDuplicatesByRealId.get(i.ambient_duplicate_of) ?? []), i.stock_item_id]);
                }
                const movementsByKiosk = new Map<string, typeof allMovements>();
                for (const m of allMovements) {
                    if (!movementsByKiosk.has(m.kiosk_id)) movementsByKiosk.set(m.kiosk_id, []);
                    movementsByKiosk.get(m.kiosk_id)!.push(m);
                }
                const parByItemKiosk = new Map<string, (typeof allParRows)[number]>();
                for (const p of allParRows) parByItemKiosk.set(`${p.stock_item_id}|${p.kiosk_id}`, p);

                out.purchasingLines = batchLines.map((line) => {
                    const item = itemById.get(line.stock_item_id);
                    const balanceIds = [line.stock_item_id, ...(ambientDuplicatesByRealId.get(line.stock_item_id) ?? [])];
                    const kioskBreakdown = breakdownKiosks.map((k) => {
                        const parRow = parByItemKiosk.get(`${line.stock_item_id}|${k.kiosk_id}`) ?? null;
                        const hasConfirmed = balanceIds.some((id) => confirmedCounts.get(k.kiosk_id)?.has(id));
                        const trigger = computeItemTrigger(balanceIds, parRow, movementsByKiosk.get(k.kiosk_id) ?? [], hasConfirmed);
                        return {
                            kioskId: k.kiosk_id,
                            kioskName: k.name,
                            currentStock: trigger.currentStock,
                            shortfall: trigger.shortfall,
                            triggered: trigger.triggered,
                            flag: trigger.flag,
                        };
                    });
                    return {
                        ...line,
                        stockItemName: item?.name ?? line.stock_item_id,
                        unit: item?.count_unit ?? "",
                        flagList: line.flags ? line.flags.split(",").filter((f) => f) : [],
                        kioskBreakdown,
                    };
                });
                break;
            }

            default:
                break;
        }

        return out;
    }

    /**
     * Generic triage edit — status/priority/assigned_to/owner_note/due_date.
     * Writes one real activity_log row per changed field, sets/clears
     * resolved_at when status enters/leaves a resolved-type status.
     */
    async updateOwnerAction(ownerActionId: string, changes: Record<string, unknown>, changedBy: string) {
        const existing = await this.prisma.ownerAction.findUnique({ where: { owner_action_id: ownerActionId } });
        if (!existing) throw new NotFoundException("Action not found.");

        const editable = ["status", "priority", "assigned_to", "owner_note", "due_date"] as const;
        const patch: Record<string, unknown> = {};
        const logEntries: { field: string; old: unknown; new: unknown }[] = [];

        for (const f of editable) {
            if (!(f in changes)) continue;
            const oldVal = existing[f as keyof typeof existing];
            // A cleared field arrives as "" — store it as empty (null), never as "": Prisma rejects "" for the
            // due_date DateTime, which is what made clearing a due date (or saving with an empty note) error out.
            const newVal = typeof changes[f] === "string" && (changes[f] as string).trim() === "" ? null : changes[f];
            if (String(oldVal ?? "") === String(newVal ?? "")) continue;
            patch[f] = newVal;
            logEntries.push({ field: f, old: oldVal, new: newVal });
        }
        if (!logEntries.length) return { row: existing };

        if ("status" in patch) {
            patch.resolved_at = RESOLVED_STATUSES.includes(patch.status as string) ? new Date() : null;
        }

        return this.prisma.$transaction(async (tx) => {
            const updated = await tx.ownerAction.update({ where: { owner_action_id: ownerActionId }, data: patch });
            for (const l of logEntries) {
                await this.ownerActionState.logActivity(tx, ownerActionId, changedBy, l.field, l.old, l.new, (changes.logNote as string) || undefined);
            }
            return { row: updated };
        });
    }

    /**
     * Editable fields on a `request` row (owner-side triage — staff-entered
     * fields are immutable historical record). Logs against the
     * owner_action that surfaced this request (activity_log is scoped to
     * owner_action, not request, by design).
     */
    async updateRequest(requestId: string, changes: Record<string, unknown>, ownerActionId: string | undefined, changedBy: string) {
        const existing = await this.prisma.request.findUnique({ where: { request_id: requestId } });
        if (!existing) throw new BadRequestException("Request not found.");

        const editable = ["owner_status", "owner_priority", "assigned_to", "due_date", "owner_note", "resolution_note"] as const;
        const patch: Record<string, unknown> = {};
        const logEntries: { field: string; old: unknown; new: unknown }[] = [];

        for (const f of editable) {
            if (!(f in changes)) continue;
            const oldVal = existing[f as keyof typeof existing];
            // Cleared field arrives as "" — store null (see updateOwnerAction).
            const newVal = typeof changes[f] === "string" && (changes[f] as string).trim() === "" ? null : changes[f];
            if (String(oldVal ?? "") === String(newVal ?? "")) continue;
            patch[f] = newVal;
            logEntries.push({ field: f, old: oldVal, new: newVal });
        }
        if (!logEntries.length) return { row: existing };

        return this.prisma.$transaction(async (tx) => {
            const updated = await tx.request.update({ where: { request_id: requestId }, data: patch });
            if (ownerActionId) {
                for (const l of logEntries) {
                    await this.ownerActionState.logActivity(tx, ownerActionId, changedBy, `request.${l.field}`, l.old, l.new);
                }
            }
            return { row: updated };
        });
    }
}
