import { describe, it, expect } from "vitest";
import { computeCogsByWeek, dedupeDeliveries, type CogsDelivery, type CogsStocktake } from "./cogs-calc.js";

const d = (s: string) => new Date(`${s}T00:00:00Z`);
const st = (date: string, counts: Record<string, number>): CogsStocktake => ({ date: d(date), lines: Object.entries(counts).map(([stock_item_id, counted_qty]) => ({ stock_item_id, counted_qty })) });
const del = (id: string, date: string, lines: [string, number, number][], opts: { supplierId?: string; documentType?: string } = {}): CogsDelivery => ({
    deliveryHeaderId: id,
    supplierId: opts.supplierId ?? "SUP001",
    documentType: opts.documentType ?? "INVOICE",
    date: d(date),
    lines: lines.map(([stock_item_id, qty, line_total]) => ({ stock_item_id, qty, line_total })),
});

const costs = new Map<string, number | null>([
    ["TUNA", 35],
    ["SALMON", 329],
    ["JCLOTH", 42.92],
    ["AVOCADO", 1.47],
    ["LIDS", 55.45],
    ["RICE", 20],
    ["GINGER", 9],
    ["NOCOST", null],
]);

// Week of 5-11 Oct 2026 (Monday 5th): opening count Monday 5th, closing count Sunday 11th.
const WEEK = "2026-10-05";

describe("computeCogsByWeek — Oranmore, 5-11 Oct 2026 (misplaced decimal on TUNA)", () => {
    const stocktakes = [st("2026-10-05", { TUNA: 34, SALMON: 2.7, AVOCADO: 8 }), st("2026-10-11", { TUNA: 3.4, SALMON: 2 })];
    const deliveries = [del("o1", "2026-10-10", [["RICE", 2, 39.18]])];
    const r = computeCogsByWeek(stocktakes, deliveries, costs).get(WEEK)!;

    it("COGS = opening + purchases − closing, filed under the closing count's week", () => {
        // opening 34*35 + 2.7*329 + 8*1.47 = 2090.06; closing 3.4*35 + 2*329 = 777; purchases 39.18
        expect(r.cogs).toBe(1352.24);
        expect(r.purchases).toBe(39.18);
        expect([r.openingDate, r.closingDate]).toEqual(["2026-10-05", "2026-10-11"]);
    });
    it("flags the 34 → 3.4 count as a decimal slip, largest impact first", () => {
        expect(r.warnings[0]).toEqual({ stockItemId: "TUNA", reason: "DECIMAL_SLIP", openingQty: 34, closingQty: 3.4, valueImpact: 1071 });
    });
    it("flags an item counted at opening but missing from the closing stocktake", () => {
        expect(r.warnings).toContainEqual({ stockItemId: "AVOCADO", reason: "NOT_COUNTED", openingQty: 8, closingQty: null, valueImpact: 11.76 });
    });
    it("does not call a 10x jump a decimal slip when a delivery of that item explains it", () => {
        const w = computeCogsByWeek([st("2026-10-05", { RICE: 1 }), st("2026-10-11", { RICE: 10 })], [del("r", "2026-10-07", [["RICE", 9, 180]])], costs).get(WEEK)!.warnings;
        expect(w).toEqual([]);
    });
    it("does not flag ordinary usage (SALMON 2.7 → 2)", () => {
        expect(r.warnings.find((w) => w.stockItemId === "SALMON")).toBeUndefined();
    });
});

describe("computeCogsByWeek — Headford Road, 5-11 Oct 2026 (duplicate docket + J CLOTH miscount)", () => {
    const stocktakes = [st("2026-10-05", { JCLOTH: 2, SALMON: 5.75, GINGER: 0 }), st("2026-10-11", { JCLOTH: 28, SALMON: 3.6, GINGER: 1 })];
    const lidLines: [string, number, number][] = [["LIDS", 2, 110.9], ["RICE", 1, 95.78]];
    const deliveries = [
        // invoice uploaded 2 Oct (before the opening count — already on the shelf at opening) ...
        del("h1", "2026-10-02", lidLines, { supplierId: "SUP005" }),
        // ... and the delivery docket for the same goods uploaded again on 6 Oct: must not count a second time
        del("h2", "2026-10-06", lidLines, { supplierId: "SUP005", documentType: "DELIVERY_DOCKET" }),
        del("h3", "2026-10-06", [["SALMON", 1, 329]]),
    ];
    const r = computeCogsByWeek(stocktakes, deliveries, costs).get(WEEK)!;

    it("ignores the docket that duplicates an earlier invoice", () => {
        expect(r.purchases).toBe(329);
        // opening 2*42.92 + 5.75*329 = 1977.59; closing 28*42.92 + 3.6*329 + 9 = 2395.16; + 329
        expect(r.cogs).toBe(-88.57);
    });
    it("flags J CLOTH 2 → 28 with no J CLOTH delivery as an unexplained increase", () => {
        expect(r.warnings[0]).toEqual({ stockItemId: "JCLOTH", reason: "UNEXPLAINED_INCREASE", openingQty: 2, closingQty: 28, valueImpact: 1115.92 });
    });
    it("does not flag an increase small enough to be count noise", () => {
        expect(r.warnings.find((w) => w.stockItemId === "GINGER")).toBeUndefined();
    });
    it("Headford's COGS overtakes Oranmore's once both miscounts are corrected", () => {
        const headford = computeCogsByWeek([stocktakes[0]!, st("2026-10-11", { JCLOTH: 2, SALMON: 3.6, GINGER: 1 })], deliveries, costs).get(WEEK)!.cogs;
        const oranmore = computeCogsByWeek([st("2026-10-05", { TUNA: 3.4, SALMON: 2.7 }), st("2026-10-11", { TUNA: 3.4, SALMON: 2 })], [], costs).get(WEEK)!.cogs;
        expect(headford).toBe(1027.35);
        expect(oranmore).toBe(230.3);
        expect(headford).toBeGreaterThan(oranmore);
    });
});

describe("computeCogsByWeek — missing closing stocktakes (Limerick / Loughrea)", () => {
    it("a single stocktake only sets the starting point — no COGS for any week", () => {
        expect(computeCogsByWeek([st("2026-10-05", { TUNA: 10 })], [], costs).size).toBe(0);
    });
    it("no stocktakes at all → empty", () => {
        expect(computeCogsByWeek([], [del("x", "2026-10-06", [["RICE", 1, 20]])], costs).size).toBe(0);
    });
    it("a week with no closing count stays absent even when earlier weeks have one", () => {
        const r = computeCogsByWeek([st("2026-09-28", { TUNA: 10 }), st("2026-10-04", { TUNA: 8 })], [], costs);
        expect([...r.keys()]).toEqual(["2026-09-28"]);
        expect(r.get(WEEK)).toBeUndefined();
    });
});

describe("computeCogsByWeek — purchases", () => {
    const stocktakes = [st("2026-10-05", { RICE: 5 }), st("2026-10-11", { RICE: 5 })];
    it("credit notes reduce purchases (their lines are stored positive)", () => {
        const r = computeCogsByWeek(stocktakes, [del("a", "2026-10-06", [["RICE", 5, 100]]), del("b", "2026-10-07", [["RICE", 1, 20]], { documentType: "CREDIT_NOTE" })], costs).get(WEEK)!;
        expect(r.purchases).toBe(80);
        expect(r.cogs).toBe(80);
    });
    it("a delivery on the opening date is excluded (already counted); one on the closing date is included", () => {
        const r = computeCogsByWeek(stocktakes, [del("a", "2026-10-05", [["RICE", 1, 20]]), del("b", "2026-10-11", [["RICE", 2, 40]])], costs).get(WEEK)!;
        expect(r.purchases).toBe(40);
    });
    it("only uses the kiosk's own stocktake pairs — deliveries outside the period never leak in", () => {
        const r = computeCogsByWeek(stocktakes, [del("a", "2026-09-30", [["RICE", 9, 180]]), del("b", "2026-10-12", [["RICE", 9, 180]])], costs).get(WEEK)!;
        expect(r.purchases).toBe(0);
    });
    it("uncosted items count €0 but are reported", () => {
        const r = computeCogsByWeek([st("2026-10-05", { RICE: 2, NOCOST: 5 }), st("2026-10-11", { RICE: 1, NOCOST: 1 })], [], costs).get(WEEK)!;
        expect(r.cogs).toBe(20);
        expect(r.uncostedCount).toBe(1);
    });
});

describe("computeCogsByWeek — two closing counts in one week", () => {
    it("adds the periods together instead of the later one replacing the earlier", () => {
        const r = computeCogsByWeek([st("2026-10-04", { RICE: 10 }), st("2026-10-07", { RICE: 6 }), st("2026-10-11", { RICE: 4 })], [], costs).get(WEEK)!;
        expect(r.cogs).toBe(120); // (10 − 4) × 20
        expect([r.openingDate, r.closingDate]).toEqual(["2026-10-04", "2026-10-11"]);
    });
});

describe("dedupeDeliveries", () => {
    const lines: [string, number, number][] = [["RICE", 1, 20]];
    it("keeps the same invoice uploaded twice only once", () => {
        expect(dedupeDeliveries([del("a", "2026-09-01", lines), del("b", "2026-09-01", lines)]).map((x) => x.deliveryHeaderId)).toEqual(["a"]);
    });
    it("keeps identical orders from a different supplier, or more than 14 days apart (a genuine repeat order)", () => {
        expect(dedupeDeliveries([del("a", "2026-09-01", lines), del("b", "2026-09-02", lines, { supplierId: "SUP002" }), del("c", "2026-09-20", lines)])).toHaveLength(3);
    });
    it("keeps orders that differ in any line", () => {
        expect(dedupeDeliveries([del("a", "2026-09-01", lines), del("b", "2026-09-02", [["RICE", 2, 40]])])).toHaveLength(2);
    });
    it("never treats a credit note as a duplicate of the invoice it credits", () => {
        expect(dedupeDeliveries([del("a", "2026-09-01", lines), del("b", "2026-09-03", lines, { documentType: "CREDIT_NOTE" })])).toHaveLength(2);
    });
});
