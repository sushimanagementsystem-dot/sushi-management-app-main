import { startOfWeekUtc, toDateStr } from "../../common/date.util.js";

export type CogsStocktake = { date: Date; lines: { stock_item_id: string; counted_qty: unknown }[] };
export type CogsDelivery = {
    deliveryHeaderId: string;
    supplierId: string;
    /** INVOICE | CREDIT_NOTE | DELIVERY_DOCKET */
    documentType: string;
    date: Date;
    /** APPROVED invoice lines only. */
    lines: { stock_item_id: string | null; qty: unknown; line_total: unknown }[];
};

/**
 * A count that is very likely wrong, flagged so the owner can fix the stocktake instead of trusting a COGS that's
 * off by hundreds — the figure itself is never silently "corrected", because the system can't know the real count.
 *   DECIMAL_SLIP          opening and closing differ by exactly 10x or 100x (34 vs 3.4) — a misplaced decimal point.
 *   UNEXPLAINED_INCREASE  more on the shelf at closing than opening, with no approved delivery of that item in between —
 *                         either a miscount or a delivery that was never entered.
 *   NOT_COUNTED           counted at opening but missing from the closing stocktake, so it's valued as fully used.
 */
export type CogsWarning = {
    stockItemId: string;
    reason: "DECIMAL_SLIP" | "UNEXPLAINED_INCREASE" | "NOT_COUNTED";
    openingQty: number;
    closingQty: number | null;
    /** € this one line moves COGS by (always positive). */
    valueImpact: number;
};

export type CogsResult = {
    cogs: number;
    openingDate: string;
    closingDate: string;
    uncostedCount: number;
    purchases: number;
    warnings: CogsWarning[];
};

/** Two uploads of the same goods (an invoice and its delivery docket, or the same invoice sent twice) this many days apart are treated as one. */
const DUPLICATE_WINDOW_DAYS = 14;
/** Below this an "increase with no delivery" is ordinary count noise, not worth flagging. */
const MIN_INCREASE_WARNING = 20;

const round2 = (n: number) => Math.round(n * 100) / 100;
const DAY_MS = 86_400_000;

function lineSignature(d: CogsDelivery): string {
    return (
        d.supplierId +
        "|" +
        d.lines
            .map((l) => `${l.stock_item_id ?? ""}:${Number(l.qty)}:${l.line_total === null || l.line_total === undefined ? "" : Number(l.line_total)}`)
            .sort()
            .join(",")
    );
}

/**
 * Drops a delivery whose approved lines exactly match (same supplier, items, quantities and totals) one already kept
 * within DUPLICATE_WINDOW_DAYS — the earliest upload wins, since the goods were on the shelf from then. Without this,
 * staff uploading both the invoice and the delivery docket for one delivery counted those purchases twice.
 * Expects one kiosk's deliveries.
 */
export function dedupeDeliveries(deliveries: CogsDelivery[]): CogsDelivery[] {
    const sorted = deliveries
        .filter((d) => d.lines.length > 0)
        .slice()
        .sort((a, b) => a.date.getTime() - b.date.getTime() || a.deliveryHeaderId.localeCompare(b.deliveryHeaderId));
    const kept: { d: CogsDelivery; sig: string }[] = [];
    for (const d of sorted) {
        const sig = lineSignature(d);
        const isCredit = d.documentType === "CREDIT_NOTE";
        // A credit note never cancels out the invoice it credits — only another credit note can be its duplicate.
        const dup = kept.some((k) => k.sig === sig && (k.d.documentType === "CREDIT_NOTE") === isCredit && d.date.getTime() - k.d.date.getTime() <= DUPLICATE_WINDOW_DAYS * DAY_MS);
        if (!dup) kept.push({ d, sig });
    }
    return kept.map((k) => k.d);
}

/**
 * COGS per week for one kiosk: for every consecutive pair of CONFIRMED stocktakes (sorted by date), opening value +
 * purchases delivered after the opening count up to and including the closing count − closing value, filed under the
 * week the closing count falls in. Credit notes reduce purchases (their lines are stored as positive amounts). When
 * more than one stocktake closes in the same week the periods are added together — that telescopes to first opening
 * + all purchases − last closing — rather than the later one silently replacing the earlier. A week with no closing
 * stocktake is absent from the map.
 */
export function computeCogsByWeek(stocktakes: CogsStocktake[], deliveries: CogsDelivery[], unitCostById: Map<string, number | null>): Map<string, CogsResult> {
    const unique = dedupeDeliveries(deliveries);
    const costOf = (id: string) => unitCostById.get(id) ?? null;

    const byWeek = new Map<string, CogsResult & { uncosted: Set<string> }>();
    for (let i = 1; i < stocktakes.length; i++) {
        const opening = stocktakes[i - 1]!;
        const closing = stocktakes[i]!;

        const openingQty = new Map(opening.lines.map((l) => [l.stock_item_id, Number(l.counted_qty) || 0]));
        const closingQty = new Map(closing.lines.map((l) => [l.stock_item_id, Number(l.counted_qty) || 0]));
        const uncosted = new Set<string>();
        const value = (qtys: Map<string, number>) => {
            let v = 0;
            for (const [id, qty] of qtys) {
                const cost = costOf(id);
                if (cost === null) uncosted.add(id);
                else v += qty * cost;
            }
            return v;
        };
        const openingVal = value(openingQty);
        const closingVal = value(closingQty);

        let purchases = 0;
        const deliveredItems = new Set<string>();
        for (const d of unique) {
            if (d.date <= opening.date || d.date > closing.date) continue;
            const sign = d.documentType === "CREDIT_NOTE" ? -1 : 1;
            for (const l of d.lines) {
                const total = l.line_total === null || l.line_total === undefined ? 0 : Math.abs(Number(l.line_total));
                purchases += sign * total;
                if (sign > 0 && l.stock_item_id) deliveredItems.add(l.stock_item_id);
            }
        }

        const warnings: CogsWarning[] = [];
        for (const [id, oQty] of openingQty) {
            const cost = costOf(id) ?? 0;
            const cQty = closingQty.get(id);
            if (cQty === undefined) {
                if (oQty > 0 && cost > 0) warnings.push({ stockItemId: id, reason: "NOT_COUNTED", openingQty: oQty, closingQty: null, valueImpact: round2(oQty * cost) });
                continue;
            }
            const impact = round2(Math.abs(oQty - cQty) * cost);
            if (impact <= 0) continue;
            const hi = Math.max(oQty, cQty);
            const lo = Math.min(oQty, cQty);
            const ratio = lo > 0 ? hi / lo : 0;
            const restocked = cQty > oQty && deliveredItems.has(id); // 1 → 10 after a delivery is a real restock, not a typo
            if (!restocked && (Math.abs(ratio - 10) < 1e-6 || Math.abs(ratio - 100) < 1e-6)) {
                warnings.push({ stockItemId: id, reason: "DECIMAL_SLIP", openingQty: oQty, closingQty: cQty, valueImpact: impact });
            } else if (cQty > oQty && !deliveredItems.has(id) && impact >= MIN_INCREASE_WARNING) {
                warnings.push({ stockItemId: id, reason: "UNEXPLAINED_INCREASE", openingQty: oQty, closingQty: cQty, valueImpact: impact });
            }
        }

        const weekStr = toDateStr(startOfWeekUtc(closing.date));
        const cogs = openingVal + purchases - closingVal;
        const prev = byWeek.get(weekStr);
        if (prev) {
            prev.cogs += cogs;
            prev.purchases += purchases;
            prev.closingDate = toDateStr(closing.date);
            for (const id of uncosted) prev.uncosted.add(id);
            prev.warnings.push(...warnings);
        } else {
            byWeek.set(weekStr, { cogs, purchases, openingDate: toDateStr(opening.date), closingDate: toDateStr(closing.date), uncostedCount: 0, uncosted, warnings });
        }
    }

    const result = new Map<string, CogsResult>();
    for (const [week, r] of byWeek) {
        result.set(week, {
            cogs: round2(r.cogs),
            purchases: round2(r.purchases),
            openingDate: r.openingDate,
            closingDate: r.closingDate,
            uncostedCount: r.uncosted.size,
            warnings: r.warnings.sort((a, b) => b.valueImpact - a.valueImpact),
        });
    }
    return result;
}
