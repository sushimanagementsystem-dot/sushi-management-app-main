import { describe, it, expect } from "vitest";
import * as XLSX from "xlsx";
import { buildOrderEmail, type OrderItemInfo, type OrderLine } from "./purchasing-order-email.js";

const items = new Map<string, OrderItemInfo>([
    ["S1", { name: "CHICKEN KARAAGE", countUnit: "kg", supplierCode: "Q0230A-IE", supplierDescription: "Springsnow Chicken Karaage 10x1kg", caseUnit: "10x1kg", sellingUnit: "1Kg", price: 35 }],
    ["S2", { name: "RICE <VINEGAR>", countUnit: "L", supplierCode: "", supplierDescription: "", caseUnit: "", sellingUnit: "", price: null }],
]);
const lines: OrderLine[] = [
    { stockItemId: "S2", recommendedPacks: 1, recommendedQty: 12, packSize: 12, flags: ["STALE"] },
    { stockItemId: "S1", recommendedPacks: 2, recommendedQty: 20, packSize: 10, flags: [] },
];

/** Finds the row whose first column equals `code`/`name` in a sheet_to_json grid, for asserting against the real,
 * ~1000-row supplier template files rather than a short hand-built fixture. */
function findRow(grid: unknown[][], colIndex: number, needle: string): unknown[] {
    const row = grid.find((r) => String(r[colIndex] ?? "").trim().toLowerCase() === needle.toLowerCase());
    if (!row) throw new Error(`Row not found for "${needle}"`);
    return row;
}

describe("buildOrderEmail", () => {
    it("a generic sheet supplier gets the fallback Excel order sheet attached, kiosk name in the filename, sorted by item", async () => {
        const mail = await buildOrderEmail(
            { name: "Some Supplier", contactEmail: "sales@example.test", orderOutputMethod: "ORDER_SHEET", orderSheetTemplate: null },
            [{ kioskName: "Loughrea", supplierStoreName: "Loughrea", lines: lines }],
            items,
            "2026-09-25",
            7,
            "2026-09-28",
        );
        expect(mail.subject).toBe("Yo Sushi Some Supplier Order");
        expect(mail.html).toContain("Hello, please make below order for next delivery date");
        expect(mail.html).not.toContain("sales@example.test");
        expect(mail.attachments).toHaveLength(1);
        expect(mail.attachments[0]!.filename).toBe("Order sheet - Some Supplier - Loughrea - 2026-09-25.xlsx");
        const wb = XLSX.read(mail.attachments[0]!.content, { type: "buffer" });
        const grid = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Order"]!, { header: 1 });
        expect(grid[0]).toEqual(["Supplier code", "Item", "Pack", "Packs to order", "Total quantity", "Notes"]);
        expect(grid[1]).toEqual(["", "RICE <VINEGAR>", "12 L", 1, "12 L", "stock count is more than 7 days old"]);
        expect(grid[2]).toEqual(["Q0230A-IE", "Springsnow Chicken Karaage 10x1kg", "10x1kg", 2, "20 kg", ""]);
    });

    it("an email-message supplier gets the list in the body and no attachment; text is escaped; nothing but the one line and the list", async () => {
        const mail = await buildOrderEmail(
            { name: "VSD", contactEmail: null, orderOutputMethod: "EMAIL_ORDER", orderSheetTemplate: null },
            [{ kioskName: "Oranmore", supplierStoreName: "Oranmore", lines: lines }],
            items,
            "2026-09-25",
            7,
            "2026-09-28",
        );
        expect(mail.subject).toBe("Yo Sushi VSD Order");
        expect(mail.attachments).toEqual([]);
        expect(mail.html).toContain("RICE &lt;VINEGAR&gt;");
        expect(mail.html).not.toContain("<VINEGAR>");
        expect(mail.html).not.toContain("supplier email");
    });

    it("Tazaki's own real order sheet: quantity is filled in SELLING units (not cases) on the matched row, every other row/column/colour untouched, items not on the form are added as extra rows", async () => {
        const mail = await buildOrderEmail(
            { name: "Tazaki", contactEmail: "irelandsales@tazakifoods.com", orderOutputMethod: "ORDER_SHEET", orderSheetTemplate: "TAZAKI" },
            [{ kioskName: "Loughrea", supplierStoreName: "Loughrea", lines: lines }],
            items,
            "2026-09-25",
            7,
            "2026-09-28",
        );
        const wb = XLSX.read(mail.attachments[0]!.content, { type: "buffer" });
        // Tazaki's own sheet tab is date-stamped (e.g. "Copy of Order Sheet 24.07.2026") and changes on every
        // re-download — read positionally, exactly like the production code does.
        const grid = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[wb.SheetNames[0]!]!, { header: 1, defval: "" }).map((r) => r.slice(0, 7));
        expect(grid[0]).toEqual(["Tazaki Foods Order Sheet", "", "Tazaki Foods Order Email ", "", "irelandsales@tazakifoods.com", "", ""]);
        expect(grid[1]).toEqual(["Item Code", "Item Description", "Selling UoM", "Case UoM", "Price", "Quantity", "Subtotal"]);

        // Chicken Karaage is sold by the case (Selling UoM = Case UoM), so 2 cases go in, not the 20 bags — real
        // template price (86) and every other column stay exactly as Tazaki supplied them, untouched.
        const karaage = findRow(grid, 0, "Q0230A-IE");
        expect(karaage).toEqual(["Q0230A-IE", "Springsnow Chicken Karaage 10x1kg", "10x1kg", "10x1kg", 86, 2, 172]);

        // Not in Tazaki's catalogue: added above the total instead of being left to type in by hand.
        expect(findRow(grid, 1, "RICE <VINEGAR>")[5]).toBe(12);
        expect(grid.some((r) => r[6] === 172)).toBe(true); // the total, already calculated
        expect(mail.html).not.toContain("<ul>");

        // A row we never touched keeps its original blank quantity and real price untouched.
        const untouched = findRow(grid, 0, "Q4417-IE");
        expect(untouched[4]).toBe(35);
        expect(untouched[5]).toBe("");
    });

    it("Asia Market's own real order template: quantity is cases (their Price is explicitly per case), matched by product code", async () => {
        const asiaItems = new Map<string, OrderItemInfo>([["S1", { name: "GYOZA, CHICKEN", countUnit: "BAG", supplierCode: "CHICKD01", supplierDescription: "Ajinomoto E001W Gyoza-Japanese Style CHICKEN& Vegetable Dumplings (10x600g)", caseUnit: "CASE", sellingUnit: "CASE", price: 41.95 }]]);
        const asiaLines: OrderLine[] = [{ stockItemId: "S1", recommendedPacks: 3, recommendedQty: 30, packSize: 10, flags: [] }];
        const mail = await buildOrderEmail(
            { name: "Asia Market", contactEmail: "mandyh@asiamarket.ie", orderOutputMethod: "ORDER_SHEET", orderSheetTemplate: "ASIA_MARKET" },
            [{ kioskName: "Oranmore", supplierStoreName: "Oranmore", lines: asiaLines }],
            asiaItems,
            "2026-09-25",
            7,
            "2026-09-28",
        );
        const wb = XLSX.read(mail.attachments[0]!.content, { type: "buffer" });
        const grid = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Sheet1"]!, { header: 1 });
        expect(grid[0]).toEqual(["Product", "Product code", "Price per case", "QTY ordered", "€"]);
        const row = findRow(grid, 1, "CHICKD01");
        expect(row).toEqual(["Ajinomoto E001W Gyoza-Japanese Style CHICKEN& Vegetable Dumplings (10x600g)", "CHICKD01", 41.95, 3, 0]);
        expect(mail.html).not.toContain("Not on the order sheet");
    });

    it("Castlebay's own real order form: Name of Store / Delivery Week Beginning use the supplier-registered store name; quantity is cases; Salmon is filled in cases", async () => {
        const castlebayItems = new Map<string, OrderItemInfo>([
            ["S1", { name: "SALMON", countUnit: "BOX", supplierCode: "", supplierDescription: "Frz Salmon Fillets E Trim", caseUnit: "14-17kg", sellingUnit: "per kg", price: 320 }],
            ["S2", { name: "KRAFT BOWLS", countUnit: "Box", supplierCode: "", supplierDescription: "Kraft 750 ML bowls", caseUnit: "300", sellingUnit: "per case", price: 39.97 }],
        ]);
        const castlebayLines: OrderLine[] = [
            { stockItemId: "S1", recommendedPacks: 4, recommendedQty: 4, packSize: 1, flags: [] },
            { stockItemId: "S2", recommendedPacks: 2, recommendedQty: 2, packSize: 1, flags: [] },
        ];
        const mail = await buildOrderEmail(
            { name: "Castlebay", contactEmail: null, orderOutputMethod: "ORDER_SHEET", orderSheetTemplate: "CASTLEBAY" },
            [{ kioskName: "Loughrea", supplierStoreName: "SuperValu Loughrea", lines: castlebayLines }],
            castlebayItems,
            "2026-09-25",
            7,
            "2026-09-28",
        );
        expect(mail.subject).toBe("Yo Sushi Castlebay Order");
        const wb = XLSX.read(mail.attachments[0]!.content, { type: "buffer" });
        const grid = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Order Sheet"]!, { header: 1, defval: "" }).map((r) => r.slice(0, 5));
        expect(grid[0]).toEqual(["CastleBay Trading Order Sheet", "", "", "", ""]);

        const storeRow = grid.find((r) => String(r[0]).trim() === "Name of Store");
        expect(storeRow).toEqual(["Name of Store", "SuperValu Loughrea", "", "", ""]);
        const weekRow = grid.find((r) => String(r[0]).trim() === "Delivery Week Beginning");
        expect(weekRow![1]).toBe("2026-09-28");

        const bowls = findRow(grid, 0, "Kraft 750 ML bowls");
        expect(bowls).toEqual(["Kraft 750 ML bowls", 300, "per case", 39.965925, 2]);

        expect(findRow(grid, 0, "Frz Salmon Fillets E Trim")[4]).toBe(4);
        expect(grid[1]![0]).toBe("Week 40");
    });
});

describe("one email per supplier, all kiosks", () => {
    const order = (kioskName: string, packs: number) => ({ kioskName, supplierStoreName: kioskName, lines: [{ stockItemId: "S1", recommendedPacks: packs, recommendedQty: packs, packSize: 1, flags: [] }] });

    it("attaches one sheet per kiosk and names the kiosks with no order", async () => {
        const mail = await buildOrderEmail({ name: "Tazaki", contactEmail: null, orderOutputMethod: "ORDER_SHEET", orderSheetTemplate: "TAZAKI" }, [order("Limerick", 1), order("Loughrea", 2)], items, "2026-09-25", 7, "2026-09-28", ["Oranmore"]);
        expect(mail.subject).toBe("Yo Sushi Tazaki Order");
        expect(mail.attachments.map((a) => a.filename)).toEqual(["Order sheet - Tazaki - Limerick - 2026-09-25.xlsx", "Order sheet - Tazaki - Loughrea - 2026-09-25.xlsx"]);
        expect(mail.html).toContain("No order for: Oranmore");
    });

    it("a supplier without a sheet lists each kiosk's items under its own name", async () => {
        const mail = await buildOrderEmail({ name: "Bunzl", contactEmail: null, orderOutputMethod: "EMAIL_ORDER", orderSheetTemplate: null }, [order("Limerick", 1), order("Loughrea", 2)], items, "2026-09-25", 7, "2026-09-28");
        expect(mail.attachments).toEqual([]);
        expect(mail.html).toMatch(/<b>Limerick<\/b>.*<b>1<\/b>.*<b>Loughrea<\/b>.*<b>2<\/b>/);
        expect(mail.html).not.toContain("No order for");
    });
});

describe("order sheet name matching", () => {
    it("matches Castlebay rows despite case and plural differences", async () => {
        const items = new Map<string, OrderItemInfo>([["S1", { name: "CRISPY ONION SACHETS", countUnit: "Box", supplierCode: "", supplierDescription: "", caseUnit: "", sellingUnit: "", price: null }]]);
        const mail = await buildOrderEmail({ name: "Castlebay", contactEmail: null, orderOutputMethod: "ORDER_SHEET", orderSheetTemplate: "CASTLEBAY" }, [{ kioskName: "Loughrea", supplierStoreName: "Loughrea", lines: [{ stockItemId: "S1", recommendedPacks: 2, recommendedQty: 2, packSize: 1, flags: [] }] }], items, "2026-09-25", 7, "2026-09-28");
        const wb = XLSX.read(mail.attachments[0]!.content, { type: "buffer" });
        const grid = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Order Sheet"]!, { header: 1, defval: "" });
        expect(findRow(grid, 0, "Crispy Onion Sachets")[4]).toBe(2);
        expect(mail.html).not.toContain("Not on the order sheet");
    });

    it("Castlebay's sheet has a rice row: an item whose Castlebay description is the rice name is filled in cases", async () => {
        const items = new Map<string, OrderItemInfo>([["S1", { name: "Koshi Yutaka Standard Rice 5kg", countUnit: "BOX", supplierCode: "", supplierDescription: "Rice Argentinian Sherpa 20kg", caseUnit: "", sellingUnit: "", price: 36.54 }]]);
        const mail = await buildOrderEmail({ name: "Castlebay", contactEmail: null, orderOutputMethod: "ORDER_SHEET", orderSheetTemplate: "CASTLEBAY" }, [{ kioskName: "Loughrea", supplierStoreName: "Loughrea", lines: [{ stockItemId: "S1", recommendedPacks: 2, recommendedQty: 8, packSize: 4, flags: [] }] }], items, "2026-12-07", 7, "2026-12-07");
        const wb = XLSX.read(mail.attachments[0]!.content, { type: "buffer" });
        const grid = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Order Sheet"]!, { header: 1, defval: "" });
        expect(findRow(grid, 0, "Rice Argentinian Sherpa 20kg")[4]).toBe(2);
        expect(mail.html).not.toContain("Not on the");
    });
});
