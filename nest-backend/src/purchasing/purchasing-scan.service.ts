import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service.js";
import { SettingsService } from "../reference-data/settings.service.js";
import { MailerService } from "../mailer/mailer.service.js";
import { applyPackRounding, fixedOrderQtyOverride, computeItemTrigger, loadConfirmedCounts, stockCountDate } from "../common/purchasing-trigger.util.js";
import { buildOrderEmail, type KioskOrder, type OrderItemInfo } from "./purchasing-order-email.js";
import { loadStocktakeItems } from "../common/stocktake-items.util.js";
import { addDays, startOfTodayUtc, startOfWeekUtc, toDateStr } from "../common/date.util.js";
import type { Kiosk, StockItem, StockItemPar, StockMovement, Supplier, SupplierItemMap } from "@prisma/client";

type RecommendationLine = {
    stockItemId: string;
    supplierId: string;
    kioskId: string;
    totalShortfall: number;
    packSize: number;
    orderMultiple: number;
    recommendedPacks: number;
    recommendedQty: number;
    flags: string[];
};

type DiagnosticLine = { stockItemId: string; flags: string[] };

/** Where the order emails go (the client's order inbox); the PURCHASING_ORDER_EMAIL setting overrides it. */
export const DEFAULT_ORDER_EMAIL = "sushimanagementsystem@gmail.com";

/** Castlebay delivers packaging (including rice and onion sachets) only in 8 cases or more. */
const CASTLEBAY_MIN_CASES = 8;

export type TopUpCandidate = Omit<RecommendationLine, "recommendedPacks" | "recommendedQty" | "totalShortfall" | "flags"> & { fill: number; stale: boolean; name: string };

/** Top-up priority at Castlebay: rice, then combo boxes, then roll boxes; everything else only if none of those exist. */
function topUpRank(name: string): number {
    const n = name.toLowerCase();
    if (/\brice\b/.test(n)) return 0;
    if (/^combo box/.test(n)) return 1;
    if (/^roll box/.test(n)) return 2;
    return 3;
}

/** Onigiri packaging, sharer boxes and sachets are never doubled: topped up only if not already ordered, and by one case at most. */
function isTopUpCapped(name: string): boolean {
    return /onigiri|sharer|sachet/i.test(name);
}

/** Combo Box Plus is not an add-on product: it counts when it is genuinely triggered, but the top-up never adds it. */
function isTopUpExcluded(name: string): boolean {
    return /^combo box plus/i.test(name);
}

/** A base and its lid share a key ("Combo Box - Kraft base" / "Combo Box - rPET Lid"; "Kraft 750 ML bowls" / "rPET lid 750 ML"). */
function pairKey(name: string): string | null {
    const n = name.toLowerCase();
    if (!/\b(lid|base|bowls?)\b/.test(n)) return null;
    const size = n.match(/\d+\s*ml/);
    if (size) return size[0].replace(/\s+/g, "");
    return n.includes(" - ") ? n.split(" - ")[0]!.trim() : null;
}

/**
 * Brings each kiosk's Castlebay order up to the minimum (salmon, a fixed standing order, is not a candidate and does not count).
 * Cases are added one order multiple at a time, cycling rice -> combo box -> roll box; a base always goes with its lid.
 */
export function applyCastlebayMinimum(lines: RecommendationLine[], candidates: TopUpCandidate[]): void {
    for (const kioskId of new Set(candidates.map((c) => c.kioskId))) {
        const mine = candidates.filter((c) => c.kioskId === kioskId).sort((a, b) => a.fill - b.fill || a.stockItemId.localeCompare(b.stockItemId));
        const ids = new Set(mine.map((c) => c.stockItemId));
        const ordered = lines.filter((l) => l.kioskId === kioskId && ids.has(l.stockItemId));
        if (!ordered.length) continue; // nothing needed: no order, rather than inventing one
        let cases = ordered.reduce((sum, l) => sum + l.recommendedPacks, 0);
        if (cases >= CASTLEBAY_MIN_CASES) continue;
        const alreadyOrdered = new Set(ordered.map((l) => l.stockItemId));

        // Groups of candidates added together: a lone item, or a base + its lid.
        const used = new Set<string>();
        const groups: TopUpCandidate[][] = [];
        for (const c of mine) {
            if (used.has(c.stockItemId) || isTopUpExcluded(c.name)) continue;
            used.add(c.stockItemId);
            const key = pairKey(c.name);
            const partners = key === null ? [] : mine.filter((o) => !used.has(o.stockItemId) && pairKey(o.name) === key && /lid/i.test(o.name) !== /lid/i.test(c.name));
            const partner = partners[0];
            if (partner) used.add(partner.stockItemId);
            groups.push(partner ? [c, partner] : [c]);
        }
        const rankOf = (g: TopUpCandidate[]) => Math.min(...g.map((c) => topUpRank(c.name)));
        const preferred = groups.filter((g) => rankOf(g) < 3);
        const pool = (preferred.length ? preferred : groups).filter((g) => !g.some((c) => isTopUpCapped(c.name) && alreadyOrdered.has(c.stockItemId)));
        pool.sort((a, b) => rankOf(a) - rankOf(b));

        const done = new Set<TopUpCandidate[]>();
        for (let i = 0, guard = 0; cases < CASTLEBAY_MIN_CASES && guard < 200; i++, guard++) {
            const live = pool.filter((g) => !done.has(g));
            if (!live.length) break;
            const group = live[i % live.length]!;
            for (const { fill: _fill, stale, name: _name, ...c } of group) {
                let line = lines.find((l) => l.kioskId === kioskId && l.stockItemId === c.stockItemId);
                if (!line) {
                    line = { ...c, totalShortfall: 0, recommendedPacks: 0, recommendedQty: 0, flags: stale ? ["STALE"] : [] };
                    lines.push(line);
                }
                if (!line.flags.includes("MIN_ORDER")) line.flags.push("MIN_ORDER");
                line.recommendedPacks += c.orderMultiple;
                line.recommendedQty = line.recommendedPacks * line.packSize;
                cases += c.orderMultiple;
            }
            if (group.some((c) => isTopUpCapped(c.name))) done.add(group);
        }
    }
}

/**
 * Stock purchasing recommendations — port of
 * backend/dashboard/Purchasing.js. Reads current stock levels (from
 * stock_movement ledger balance, same as KpiService's Stock Usage View),
 * compares against each kiosk's stock_item_par, and groups triggered
 * shortfalls by supplier AND kiosk into one owner_action + purchasing_batch
 * (+lines) per supplier-kiosk pair — surfaced in the Action Inbox under the
 * PURCHASING_RECOMMENDATION category (see ActionInboxService).
 *
 * There is NO timer: orders are drafted and emailed only when the owner confirms the last stocktake of a round
 * (runAfterStocktakeConfirmed) or presses "Draft orders" in the Action Inbox. A fixed weekly schedule used to
 * send them at midnight whether or not the stocktakes were done.
 *
 * One batch per kiosk (the inbox shows which kiosk each order is for), but
 * ONE EMAIL per supplier: it carries every kiosk's sheet (kiosk name in the
 * filename) and names the kiosks with nothing to order.
 *
 * The drafted order is EMAILED TO THE OWNER'S ORDER INBOX (never to the supplier) through the
 * same SMTP the production email uses, so the owner only reviews and forwards:
 *  - ORDER_SHEET suppliers (Tazaki, Asia Market, Castlebay): an Excel order
 *    sheet attached, filled from the par levels — in that supplier's own
 *    exact required layout (Supplier.order_sheet_template) where one
 *    exists, since some suppliers (a shared franchise-wide form used
 *    across many other kiosks too) won't accept anything else;
 *  - every other non-MANUAL method (EMAIL_ORDER, and the old GMAIL_DRAFT /
 *    ONLINE_ORDER_LIST): just a message listing what to order;
 *  - MANUAL suppliers are never ordered automatically.
 * This replaces the old Gmail-draft step, which needed a Gmail API scope the
 * SMTP mailer does not have. If email is not set up, the batch is still
 * created in the Action Inbox and the failure is recorded on it.
 */
@Injectable()
export class PurchasingScanService {
    private readonly logger = new Logger(PurchasingScanService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly settings: SettingsService,
        private readonly mailer: MailerService,
    ) {}

    /** Skips suppliers with a still-open PURCHASING_RECOMMENDATION batch
     * created within PURCHASING_DUPLICATE_WINDOW_DAYS (spec 20.11). MANUAL
     * suppliers never reach here — buildRecommendations already excludes them. */
    /**
     * "When the stocktake is completed, the orders get drafted": called after the owner confirms a stocktake. Waits
     * until no other active kiosk still has a completed stocktake waiting for review, so a run of same-day
     * confirmations triggers one scan pass (covering every kiosk that's ready), not one per kiosk — the last
     * confirmation of the round is what fires it.
     */
    async runAfterStocktakeConfirmed(): Promise<{ ran: boolean; created?: number; skipped?: number; emailed?: number }> {
        // Only this round's stocktakes: an old one nobody ever reviewed must not block ordering forever.
        const staleDays = (await this.settings.getNumber("STOCKTAKE_STALE_DAYS")) ?? 7;
        const waiting = await this.prisma.stocktakeHeader.count({ where: { reconciliation_status: "PENDING", completion_status: "COMPLETE", kiosk: { active: true }, stocktake_date: { gte: addDays(startOfTodayUtc(), -staleDays) } } });
        if (waiting > 0) return { ran: false };
        const result = await this.runWeeklyScan();
        return { ran: true, ...result };
    }

    async runWeeklyScan(): Promise<{ ok: true; created: number; skipped: number; emailed: number; emailFailed: number }> {
        const rec = await this.buildRecommendations();

        const [suppliers, kiosks] = await Promise.all([this.prisma.supplier.findMany(), this.prisma.kiosk.findMany()]);
        const suppliersById = new Map(suppliers.map((s) => [s.supplier_id, s]));
        const kiosksById = new Map(kiosks.map((k) => [k.kiosk_id, k]));

        const windowDays = (await this.settings.getNumber("PURCHASING_DUPLICATE_WINDOW_DAYS")) ?? 1;
        const cutoff = addDays(startOfTodayUtc(), -windowDays);
        const openStatuses = ["OPEN", "IN_PROGRESS", "WAITING_FOR_OWNER"];
        const recentActions = await this.prisma.ownerAction.findMany({
            where: { category: "PURCHASING_RECOMMENDATION", status: { in: openStatuses }, created_at: { gte: cutoff } },
            select: { owner_action_id: true, kiosk_id: true },
        });
        const kioskIdByActionId = new Map(recentActions.map((a) => [a.owner_action_id, a.kiosk_id]));
        const recentActionIds = new Set(recentActions.map((a) => a.owner_action_id));
        const recentBatches = await this.prisma.purchasingBatch.findMany({
            where: { owner_action_id: { in: [...recentActionIds] } },
            select: { supplier_id: true, owner_action_id: true, emailed_at: true },
        });
        // Keyed by supplier + kiosk (not supplier alone) — one kiosk's recent order for a supplier must not
        // block a different kiosk's order for that same supplier.
        const keyOf = (b: (typeof recentBatches)[number]) => `${b.supplier_id || "__diagnostic__"}|${(b.owner_action_id && kioskIdByActionId.get(b.owner_action_id)) ?? ""}`;
        // A supplier order blocks a new one only once it was actually emailed: a failed or interrupted send is
        // drafted again, and its old entry is closed so the inbox doesn't show the same order twice.
        const recentKeys = new Set(recentBatches.filter((b) => !b.supplier_id || b.emailed_at).map(keyOf));
        const unsent = recentBatches.filter((b) => b.supplier_id && !b.emailed_at);

        let created = 0;
        let skipped = 0;
        let emailed = 0;
        let emailFailed = 0;
        const itemInfo = await this.orderItemInfo(rec.supplierBatches);
        const staleDays = (await this.settings.getNumber("STOCKTAKE_STALE_DAYS")) ?? 7;
        const deliveryWeekStart = toDateStr(addDays(startOfWeekUtc(startOfTodayUtc()), 7));

        for (const [supplierId, allLines] of Object.entries(rec.supplierBatches)) {
            const supplier = suppliersById.get(supplierId);
            if (!supplier) continue;
            const linesByKiosk = new Map<string, RecommendationLine[]>();
            for (const line of allLines) {
                if (!linesByKiosk.has(line.kioskId)) linesByKiosk.set(line.kioskId, []);
                linesByKiosk.get(line.kioskId)!.push(line);
            }

            // One email per supplier covering every kiosk; the inbox keeps one entry (batch) per kiosk.
            const orders: (KioskOrder & { batchId: string; lines: RecommendationLine[] })[] = [];
            const alreadySent: string[] = [];
            for (const [kioskId, lines] of linesByKiosk) {
                const kiosk = kiosksById.get(kioskId);
                const kioskName = kiosk?.name ?? kioskId;
                if (recentKeys.has(`${supplierId}|${kioskId}`)) {
                    skipped++;
                    alreadySent.push(kioskName);
                    continue;
                }
                const replaced = unsent.filter((b) => keyOf(b) === `${supplierId}|${kioskId}`).map((b) => b.owner_action_id!);
                if (replaced.length) await this.prisma.ownerAction.updateMany({ where: { owner_action_id: { in: replaced } }, data: { status: "RESOLVED" } });
                const batchId = await this.createPurchasingBatch(supplierId, supplier, kioskId, lines, false);
                created++;
                // Only the exact text sent to the supplier (e.g. Castlebay's "Name of Store" cell) uses the override.
                orders.push({ batchId, kioskName, supplierStoreName: kiosk?.supplier_store_name || kioskName, lines });
            }
            if (!orders.length) continue;
            orders.sort((a, b) => a.kioskName.localeCompare(b.kioskName));
            const noOrder = kiosks.filter((k) => k.active && !linesByKiosk.has(k.kiosk_id)).map((k) => k.name).sort();
            if (await this.emailOrder(supplier, orders, deliveryWeekStart, itemInfo.get(supplierId) ?? new Map(), staleDays, noOrder, alreadySent.sort())) emailed++;
            else emailFailed++;
        }

        if (rec.diagnosticLines.length) {
            if (recentKeys.has("__diagnostic__|")) {
                skipped++;
            } else {
                await this.createPurchasingBatch(null, null, null, rec.diagnosticLines, true);
                created++;
            }
        }

        this.logger.log(`Purchasing scan: ${created} batch(es) created, ${skipped} skipped (duplicate window), ${emailed} order(s) emailed, ${emailFailed} not emailed`);
        return { ok: true, created, skipped, emailed, emailFailed };
    }

    private async createPurchasingBatch(
        supplierId: string | null,
        supplier: Supplier | null,
        kioskId: string | null,
        lines: (RecommendationLine | DiagnosticLine)[],
        isDiagnostic: boolean,
    ): Promise<string> {
        return this.prisma.$transaction(async (tx) => {
            const kiosk = kioskId ? await tx.kiosk.findUnique({ where: { kiosk_id: kioskId } }) : null;
            const ownerAction = await tx.ownerAction.create({
                data: {
                    category: "PURCHASING_RECOMMENDATION",
                    title: isDiagnostic ? "Purchasing — setup needed" : `Purchasing recommendation — ${supplier!.name} (${kiosk?.name ?? kioskId})`,
                    status: "OPEN",
                    priority: "NORMAL",
                    kiosk_id: kioskId,
                },
            });
            const batch = await tx.purchasingBatch.create({
                data: {
                    owner_action_id: ownerAction.owner_action_id,
                    supplier_id: supplierId,
                    order_output_method: supplier?.order_output_method ?? null,
                },
            });
            const lineRows = lines.map((line) => ({
                purchasing_batch_id: batch.purchasing_batch_id,
                stock_item_id: line.stockItemId,
                total_shortfall: "totalShortfall" in line ? line.totalShortfall : null,
                pack_size: "packSize" in line ? line.packSize : null,
                order_multiple: "orderMultiple" in line ? line.orderMultiple : null,
                recommended_packs: "recommendedPacks" in line ? line.recommendedPacks : null,
                recommended_qty: "recommendedQty" in line ? line.recommendedQty : null,
                flags: line.flags.join(","),
            }));
            if (lineRows.length) await tx.purchasingBatchLine.createMany({ data: lineRows });
            return batch.purchasing_batch_id;
        });
    }

    /** Where order emails go: the one order inbox (PURCHASING_ORDER_EMAIL setting, else DEFAULT_ORDER_EMAIL).
     * MAIL_TEST_RECIPIENT / PURCHASING_ORDER_TEST_RECIPIENT in .env override it with a test address. */
    async orderRecipients(): Promise<string> {
        const testOverride = process.env.MAIL_TEST_RECIPIENT || process.env.PURCHASING_ORDER_TEST_RECIPIENT; // record who the mail really went to
        if (testOverride) return testOverride;
        return (await this.settings.get("PURCHASING_ORDER_EMAIL"))?.trim() || DEFAULT_ORDER_EMAIL;
    }

    /** Supplier code / description / case unit for every ordered item, from that supplier's item map. */
    private async orderItemInfo(supplierBatches: Record<string, RecommendationLine[]>): Promise<Map<string, Map<string, OrderItemInfo>>> {
        const supplierIds = Object.keys(supplierBatches);
        if (!supplierIds.length) return new Map();
        const [items, maps] = await Promise.all([
            this.prisma.stockItem.findMany({ where: { stock_item_id: { in: Object.values(supplierBatches).flat().map((l) => l.stockItemId) } } }),
            this.prisma.supplierItemMap.findMany({ where: { supplier_id: { in: supplierIds }, active: true } }),
        ]);
        const itemById = new Map(items.map((i) => [i.stock_item_id, i]));
        const out = new Map<string, Map<string, OrderItemInfo>>();
        for (const m of maps) {
            const item = itemById.get(m.stock_item_id);
            if (!item) continue;
            const perSupplier = out.get(m.supplier_id) ?? new Map<string, OrderItemInfo>();
            perSupplier.set(m.stock_item_id, {
                name: item.name,
                countUnit: item.count_unit ?? "",
                supplierCode: m.supplier_code ?? "",
                supplierDescription: m.supplier_description ?? "",
                caseUnit: m.case_unit ?? "",
                sellingUnit: m.selling_unit ?? "",
                price: m.current_price === null ? null : Number(m.current_price),
            });
            out.set(m.supplier_id, perSupplier);
        }
        return out;
    }

    /** Emails one supplier's order (all kiosks) to the owner and records the outcome on each batch. Never throws: a mail problem must not lose the batches. */
    private async emailOrder(
        supplier: Supplier,
        orders: (KioskOrder & { batchId: string })[],
        deliveryWeekStart: string,
        items: Map<string, OrderItemInfo>,
        staleDays: number,
        noOrderKiosks: string[],
        alreadySentKiosks: string[],
    ): Promise<boolean> {
        const where = { purchasing_batch_id: { in: orders.map((o) => o.batchId) } };
        try {
            const to = await this.orderRecipients();
            const mail = await buildOrderEmail(
                { name: supplier.name, contactEmail: supplier.contact_email, orderOutputMethod: supplier.order_output_method ?? "", orderSheetTemplate: supplier.order_sheet_template ?? null },
                orders,
                items,
                toDateStr(new Date()),
                staleDays,
                deliveryWeekStart,
                noOrderKiosks,
                alreadySentKiosks,
            );
            await this.mailer.sendMail({ to, ...mail });
            await this.prisma.purchasingBatch.updateMany({ where, data: { emailed_at: new Date(), emailed_to: to, email_error: null } });
            return true;
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.logger.error(`Purchasing: could not email the ${supplier.name} order: ${message}`);
            await this.prisma.purchasingBatch.updateMany({ where, data: { email_error: message.slice(0, 500) } }).catch(() => undefined);
            return false;
        }
    }

    /**
     * Orchestrates trigger checks across every stock_item_par row (grouped
     * by stock_item_id, checked per its kiosk_id) plus every active
     * supplier_item_map'd stock item with zero stock_item_par rows at all
     * (real missing-setup case). Returns supplier-grouped consolidated
     * lines (spec 20.7) plus a diagnostic list for items with no resolvable
     * supplier or no par at all anywhere. Pure/read-only — no writes.
     */
    private async buildRecommendations(): Promise<{ supplierBatches: Record<string, RecommendationLine[]>; diagnosticLines: DiagnosticLine[] }> {
        const [kiosks, stockItems, parRows, supplierMaps, suppliers, allMovements] = await Promise.all([
            this.prisma.kiosk.findMany({ where: { active: true } }),
            loadStocktakeItems(this.prisma),
            this.prisma.stockItemPar.findMany(),
            this.prisma.supplierItemMap.findMany({ where: { active: true } }),
            this.prisma.supplier.findMany({ where: { active: true } }),
            this.prisma.stockMovement.findMany(),
        ]);
        const activeKioskIds = new Set(kiosks.map((k: Kiosk) => k.kiosk_id));

        // "Kiosk (ambient product only)" rows: same physical stock as their
        // real counterpart, counted separately for stocktake accuracy. Never
        // carry their own par/supplier mapping — see ambient_duplicate_of.
        const ambientDuplicatesByRealId = new Map<string, string[]>();
        for (const item of stockItems) {
            const of = (item as StockItem).ambient_duplicate_of;
            if (!of) continue;
            ambientDuplicatesByRealId.set(of, [...(ambientDuplicatesByRealId.get(of) ?? []), item.stock_item_id]);
        }

        const parByItem = new Map<string, Map<string, StockItemPar>>();
        for (const p of parRows) {
            if (!activeKioskIds.has(p.kiosk_id)) continue;
            if (!parByItem.has(p.stock_item_id)) parByItem.set(p.stock_item_id, new Map());
            parByItem.get(p.stock_item_id)!.set(p.kiosk_id, p);
        }

        const supplierMapsByItem = new Map<string, SupplierItemMap[]>();
        for (const m of supplierMaps) {
            if (!supplierMapsByItem.has(m.stock_item_id)) supplierMapsByItem.set(m.stock_item_id, []);
            supplierMapsByItem.get(m.stock_item_id)!.push(m);
        }
        const suppliersById = new Map(suppliers.map((s: Supplier) => [s.supplier_id, s]));

        const movementsByKiosk = new Map<string, StockMovement[]>();
        for (const m of allMovements) {
            if (!movementsByKiosk.has(m.kiosk_id)) movementsByKiosk.set(m.kiosk_id, []);
            movementsByKiosk.get(m.kiosk_id)!.push(m);
        }

        const staleDays = (await this.settings.getNumber("STOCKTAKE_STALE_DAYS")) ?? 7;
        const today = startOfTodayUtc();
        const confirmedCounts = await loadConfirmedCounts(this.prisma as never, [...activeKioskIds]);

        const lines: RecommendationLine[] = [];
        const diagnosticLines: DiagnosticLine[] = [];
        const topUps: TopUpCandidate[] = [];

        for (const item of stockItems) {
            const itemPars = parByItem.get(item.stock_item_id) ?? new Map<string, StockItemPar>();
            const kioskIdsWithPar = [...itemPars.keys()];
            const supplierResult = this.resolveSupplierForItem(item.stock_item_id, supplierMapsByItem, suppliersById);

            if (kioskIdsWithPar.length === 0) {
                if (supplierResult.ambiguous) {
                    diagnosticLines.push({ stockItemId: item.stock_item_id, flags: ["AMBIGUOUS_SUPPLIER"] });
                } else if (supplierResult.supplier && supplierResult.supplier.order_output_method !== "MANUAL") {
                    diagnosticLines.push({ stockItemId: item.stock_item_id, flags: ["SET_PAR"] });
                }
                continue;
            }

            const balanceIds = [item.stock_item_id, ...(ambientDuplicatesByRealId.get(item.stock_item_id) ?? [])];
            const override = fixedOrderQtyOverride(supplierResult.mapping);
            let anyAwaitStocktake = false;
            // One entry per kiosk that's actually triggered — orders are now drafted per kiosk, so each
            // kiosk's own shortfall becomes its own line instead of being summed into everyone else's.
            const triggeredKiosks: { kioskId: string; shortfall: number; stale: boolean }[] = [];

            for (const kioskId of kioskIdsWithPar) {
                const movements = movementsByKiosk.get(kioskId) ?? [];
                const confirmedOn = balanceIds.map((id) => confirmedCounts.get(kioskId)?.get(id) ?? null).find((d) => d !== null) ?? null;
                const trigger = computeItemTrigger(balanceIds, itemPars.get(kioskId) ?? null, movements, confirmedOn !== null);
                if (trigger.flag === "AWAIT_STOCKTAKE") anyAwaitStocktake = true;
                const { supplier, mapping } = supplierResult;
                const target = Number(itemPars.get(kioskId)?.target_par ?? 0);
                const isPackaging = supplier?.order_sheet_template === "CASTLEBAY" && supplier.order_output_method !== "MANUAL" && fixedOrderQtyOverride(mapping) === null;
                if (isPackaging && trigger.currentStock !== null && target > 0) {
                    const countedOn = stockCountDate(balanceIds, movements, confirmedOn);
                    topUps.push({
                        stockItemId: item.stock_item_id,
                        supplierId: supplier!.supplier_id,
                        kioskId,
                        packSize: Number(mapping!.case_multiple) || 1,
                        orderMultiple: Number(mapping!.order_multiple) || 1,
                        name: mapping!.supplier_description || item.name,
                        fill: Math.max(0, trigger.currentStock) / target,
                        stale: !countedOn || (today.getTime() - countedOn.getTime()) / 86400000 > staleDays,
                    });
                }
                if (!trigger.triggered) continue;
                const countDate = stockCountDate(balanceIds, movements, confirmedOn);
                const daysSince = countDate ? Math.floor((today.getTime() - countDate.getTime()) / 86400000) : Infinity;
                triggeredKiosks.push({ kioskId, shortfall: trigger.shortfall, stale: daysSince > staleDays });
            }

            if (!triggeredKiosks.length) {
                if (anyAwaitStocktake && supplierResult.supplier && supplierResult.supplier.order_output_method !== "MANUAL") {
                    diagnosticLines.push({ stockItemId: item.stock_item_id, flags: ["AWAIT_STOCKTAKE"] });
                }
                continue;
            }

            if (!supplierResult.supplier) {
                diagnosticLines.push({ stockItemId: item.stock_item_id, flags: [supplierResult.ambiguous ? "AMBIGUOUS_SUPPLIER" : "NO_SUPPLIER"] });
                continue;
            }
            if (supplierResult.supplier.order_output_method === "MANUAL") continue;

            const packSize = Number(supplierResult.mapping!.case_multiple) || 1;
            const orderMultiple = Number(supplierResult.mapping!.order_multiple) || 1;

            for (const tk of triggeredKiosks) {
                const flags: string[] = [];
                if (tk.stale) flags.push("STALE");

                let totalShortfall: number;
                let recommendedPacks: number;
                if (override !== null) {
                    totalShortfall = 0;
                    recommendedPacks = override;
                    flags.push("FIXED_ORDER_QTY");
                } else {
                    totalShortfall = tk.shortfall;
                    recommendedPacks = applyPackRounding(totalShortfall, packSize, orderMultiple);
                }

                // Stock exactly at a trigger point with nothing to top up rounds to 0 packs: not an order line.
                if (recommendedPacks <= 0) continue;

                lines.push({
                    stockItemId: item.stock_item_id,
                    supplierId: supplierResult.supplier.supplier_id,
                    kioskId: tk.kioskId,
                    totalShortfall,
                    packSize,
                    orderMultiple,
                    recommendedPacks,
                    recommendedQty: recommendedPacks * packSize,
                    flags,
                });
            }
        }

        applyCastlebayMinimum(lines, topUps);

        const supplierBatches: Record<string, RecommendationLine[]> = {};
        for (const line of lines) (supplierBatches[line.supplierId] ??= []).push(line);

        return { supplierBatches, diagnosticLines };
    }

    /** Zero active mappings -> no recommendation possible. More than one -> AMBIGUOUS_SUPPLIER, not guessed. */
    private resolveSupplierForItem(
        stockItemId: string,
        supplierMapsByItem: Map<string, SupplierItemMap[]>,
        suppliersById: Map<string, Supplier>,
    ): { supplier: Supplier | null; mapping: SupplierItemMap | null; ambiguous: boolean } {
        const maps = supplierMapsByItem.get(stockItemId) ?? [];
        if (maps.length === 0) return { supplier: null, mapping: null, ambiguous: false };
        if (maps.length > 1) return { supplier: null, mapping: null, ambiguous: true };
        const mapping = maps[0]!;
        return { supplier: suppliersById.get(mapping.supplier_id) ?? null, mapping, ambiguous: false };
    }
}
