import * as XLSX from "xlsx";
import ExcelJS from "exceljs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = join(__dirname, "order-sheet-templates");

export type OrderLine = { stockItemId: string; recommendedPacks: number; recommendedQty: number; packSize: number; flags: string[] };
export type OrderItemInfo = { name: string; countUnit: string; supplierCode: string; supplierDescription: string; caseUnit: string; sellingUnit: string; price: number | null };
export type OrderSupplier = { name: string; contactEmail: string | null; orderOutputMethod: string; orderSheetTemplate: string | null };
export type OrderEmail = { subject: string; html: string; attachments: { filename: string; content: Buffer; contentType: string }[] };

/** Suppliers whose order goes out as a filled Excel order sheet; every other non-MANUAL method is a plain "what to order" message. */
export const ORDER_SHEET_METHOD = "ORDER_SHEET";
export const isOrderSheet = (method: string | null | undefined) => method === ORDER_SHEET_METHOD;

const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const num = (n: number) => String(Math.round(n * 1000) / 1000);

function note(flags: string[], staleDays: number): string {
    return flags
        .map((f) => (f === "STALE" ? `stock count is more than ${staleDays} days old` : f === "FIXED_ORDER_QTY" ? "standing order: fixed boxes per kiosk" : f === "MIN_ORDER" ? "added to reach the supplier minimum" : f))
        .join("; ");
}

type Row = { name: string; caseUom: string; sellUom: string; code: string; item: string; packs: number; sellingQty: number; pack: string; qty: string; sellingUnit: string; price: number | null; note: string };

function rowsOf(lines: OrderLine[], items: Map<string, OrderItemInfo>, staleDays: number): Row[] {
    return lines
        .map((l) => {
            const info = items.get(l.stockItemId);
            const unit = info?.countUnit ?? "";
            return {
                name: info?.name ?? "",
                caseUom: info?.caseUnit ?? "",
                sellUom: info?.sellingUnit ?? "",
                code: info?.supplierCode ?? "",
                item: info?.supplierDescription || info?.name || l.stockItemId,
                packs: l.recommendedPacks,
                sellingQty: l.recommendedQty,
                pack: info?.caseUnit || (l.packSize > 1 ? `${num(l.packSize)} ${unit}` : unit),
                qty: `${num(l.recommendedQty)} ${unit}`.trim(),
                sellingUnit: info?.sellingUnit || unit,
                price: info?.price ?? null,
                note: note(l.flags, staleDays),
            };
        })
        .sort((a, b) => a.item.localeCompare(b.item));
}

function sheetFromRows(sheetName: string, headerRows: unknown[][], data: unknown[][], colWidths: number[]): Buffer {
    const ws = XLSX.utils.aoa_to_sheet([...headerRows, ...data]);
    ws["!cols"] = colWidths.map((wch) => ({ wch }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

/** Generic fallback layout, used for any ORDER_SHEET supplier without one of the exact templates below. */
function buildGenericSheet(rows: Row[]): { buffer: Buffer; unmatched: string[] } {
    const data = [["Supplier code", "Item", "Pack", "Packs to order", "Total quantity", "Notes"], ...rows.map((r) => [r.code, r.item, r.pack, r.packs, r.qty, r.note])];
    return { buffer: sheetFromRows("Order", [], data, [14, 46, 14, 14, 16, 40]), unmatched: [] };
}

async function loadTemplate(filename: string): Promise<ExcelJS.Workbook> {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(join(TEMPLATES_DIR, filename));
    return wb;
}

/** Name matching key: ignores case, punctuation, extra spaces and a plural "s" ("CRISPY ONION SACHETS" = "Crispy onions sachets"). */
const nameKey = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((w) => w.replace(/(?<=[a-z]{2}[^s])s$/, "")).join(" ");

function isoWeek(date: string): number {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7)); // Thursday of that week
    return Math.ceil(((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7);
}

const cellText = (row: ExcelJS.Row, col: number) => String(row.getCell(col).value ?? "").trim();

/**
 * Our stock items that carry no Tazaki code of their own, mapped to the code they are (each confirmed by price: e.g.
 * the saved case price 27.00 = 12 x 2.25 per ramen kit). byCase: not on the template, but sold by the case.
 */
const TAZAKI_ALIASES = new Map(
    (
        [
            ["CHILLI POWDER", "YK70260-IE"],
            ["CHOPSTICKS", "YK23681-IE"],
            ["CURRY", "R0091-IE", true],
            ["Hata Bin Ramune -Soda Pop 200ml", "U2008-IE"],
            ["Hata Bin Ramune - Soda Pop Strawberry Flavour 200ml", "U2002-IE"],
            ["Hata Bin Ramune - Soda Pop Blueberry Flavour 200ml", "U2005-IE"],
            ["KFC SAUCE", "C1100-IE"],
            ["Koshi Yutaka Standard Rice 5kg", "YK70038-IE"],
            ["Mishima Yukari - Seasoned Dry Perilla 20g", "J1343-IE"],
            ["Mizkan Sushi Vinegar JS-47 18L", "E3298A-IE"],
            ["Nori Seaweed", "K3502-IE"],
            ["PRAWNS", "Q4403-IE"],
            ["PUMPKIN", "R2101-IE"],
            ["SESAME SEEDS, BLACK", "YK01575-IE"],
            ["SESAME SEEDS, WHITE", "YK01573-IE"],
            ["Soy Sauce", "C0278A-IE"],
            ["Sriracha Chilli Sauce", "YK70413-IE"],
            ["SUSHI EBI", "Q3518-IE"],
            ["Sushi Ginger", "P3027A-IE"],
            ["Takaokaya Powdered Seaweed Aonori Premium 100g", "K1450B-IE"],
            ["WAKAME SEAWEED", "R3150-IE"],
            ["Wasabi", "F2904-IE"],
            ["YAKISOBA NOODLES", "YK70074-IE"],
            ["UDON NOODLES", "YK70073-IE"],
            ["Yutaka Miso Ramen Meal Kit 184g", "YK70012-IE"],
            ["Yutaka Tan Tan Ramen Meal Kit 215g", "YK70014-IE"],
            ["Yutaka Yaki Udon Meal Kit 376g", "YK70015-IE"],
        ] as [string, string, boolean?][]
    ).map(([name, code, byCase]) => [nameKey(name), { code, byCase: Boolean(byCase) }]),
);

/** Codes Tazaki replaced on their December 2026 form: our saved (old) code -> the code on the form. */
const TAZAKI_NEW_CODES: Record<string, string> = {
    "Q0231A-IE": "Q0234-IE", // Snowfox Chicken Katsu 5x2kg
    "Q3518-IE": "Q0421-IE", // Sushi Prawn 3L 30pc
    "YTK692-IE": "YK70692-IE", // Inari 40pc
    "C1100-IE": "C1102-IE", // KFC Sauce, now 12x1L (was 6x1L)
    "Q4400-IE": "Q4417-IE", // Tuna saku, now yellowfin
};
/** Bottles in one orderable unit, where the pack size changed: the quantity is worked out from the bottles needed. */
const TAZAKI_UNITS_PER_PACK: Record<string, number> = { "C1102-IE": 12 };

const sameText = (a: string, b: string) => a !== "" && a.toLowerCase() === b.toLowerCase();

/**
 * Tazaki's own order form (tazaki.xlsx). We load their real file and fill the Quantity cell on each row we're
 * ordering, matched by Item Code, then Item Description, then TAZAKI_ALIASES. An item their form does not list is
 * added as an extra row above the total, so every ordered product is on the sheet. Quantity is SELLING units (a whole
 * case where the case is what they sell). Subtotals and the total are written with their values already calculated,
 * so they show even where Excel does not recalculate (email preview, Protected View, phones).
 */
async function buildTazakiSheet(rows: Row[]): Promise<{ buffer: Buffer; unmatched: string[] }> {
    const wb = await loadTemplate("tazaki.xlsx");
    const ws = wb.worksheets[0]!;
    const byCode = new Map<string, number>();
    const byDescription = new Map<string, number>();
    let totalRow = 0;
    ws.eachRow((row, rowNumber) => {
        const code = cellText(row, 1);
        const desc = nameKey(cellText(row, 2));
        if (code) byCode.set(code, rowNumber);
        if (desc) byDescription.set(desc, rowNumber);
        if (String(row.getCell(7).formula ?? "").startsWith("SUM(")) totalRow = rowNumber;
    });

    const quantities = new Map<number, number>();
    const extras: { code: string; r: Row; qty: number }[] = [];
    for (const r of rows) {
        const alias = r.code ? undefined : TAZAKI_ALIASES.get(nameKey(r.name || r.item));
        const saved = r.code.trim() || alias?.code || "";
        const code = TAZAKI_NEW_CODES[saved] ?? saved;
        const rowNumber = (code && byCode.get(code)) || byDescription.get(nameKey(r.item));
        if (!rowNumber) {
            const byCase = alias?.byCase || sameText(r.sellUom, r.caseUom);
            // An item with no selling unit saved carries its CASE price: bring it down to the unit being counted.
            const price = !byCase && !r.sellUom && r.price !== null && r.packs ? Math.round((r.price / (r.sellingQty / r.packs)) * 10000) / 10000 : r.price;
            extras.push({ code, r: { ...r, price }, qty: byCase ? r.packs : r.sellingQty });
            continue;
        }
        const row = ws.getRow(rowNumber);
        // Where their "Selling UoM" is the whole case (e.g. 10x1kg / 10x1kg), one selling unit IS one case.
        const perPack = TAZAKI_UNITS_PER_PACK[code];
        const qty = perPack ? Math.ceil(r.sellingQty / perPack) : sameText(cellText(row, 3), cellText(row, 4)) ? r.packs : r.sellingQty;
        quantities.set(rowNumber, (quantities.get(rowNumber) ?? 0) + qty);
    }

    const styleRow = ws.getRow(totalRow - 1);
    const totalStyle = { ...ws.getRow(totalRow).getCell(7).style };
    let total = 0;
    const subtotal = (n: number, price: number, qty: number) => {
        const result = Math.round(price * qty * 100) / 100;
        total += result;
        ws.getRow(n).getCell(7).value = { formula: `E${n}*F${n}`, result };
    };
    for (let n = 3; n < totalRow; n++) {
        const row = ws.getRow(n);
        const qty = quantities.get(n);
        if (qty !== undefined) row.getCell(6).value = qty;
        subtotal(n, Number(row.getCell(5).value) || 0, qty ?? 0);
    }
    const totalLabel = ws.getRow(totalRow).getCell(6).value;
    const labelStyle = { ...ws.getRow(totalRow).getCell(6).style };
    const barStyle = { ...ws.getRow(totalRow).getCell(1).style };
    if (extras.length) {
        ws.unMergeCells(`A${totalRow}:E${totalRow}`); // their blank total row is merged across A:E
        ws.getRow(totalRow).getCell(6).value = null;
    }
    extras.forEach(({ code, r, qty }, i) => {
        const n = totalRow + i;
        const row = ws.getRow(n);
        [code, r.item, r.sellUom, r.caseUom, r.price, qty].forEach((value, col) => {
            row.getCell(col + 1).value = value;
        });
        for (let col = 1; col <= 7; col++) row.getCell(col).style = { ...styleRow.getCell(col).style };
        subtotal(n, r.price ?? 0, qty);
    });
    const end = totalRow + extras.length;
    const totalCell = ws.getRow(end).getCell(7);
    totalCell.value = { formula: `SUM(G3:G${end - 1})`, result: Math.round(total * 100) / 100 };
    totalCell.style = totalStyle;
    if (extras.length) {
        ws.getRow(end).getCell(6).value = totalLabel;
        ws.getRow(end).getCell(6).style = labelStyle;
        for (let col = 1; col <= 5; col++) ws.getRow(end).getCell(col).style = { ...barStyle };
        ws.mergeCells(`A${end}:E${end}`); // the total bar moves down with the total
    }
    return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), unmatched: [] };
}

/** Asia Market's own order template (asia-market.xlsx) — same reasoning as Tazaki, matched by Product code. Their
 * "Price per case" header means Quantity here is cases, unlike Tazaki. */
async function buildAsiaMarketSheet(rows: Row[]): Promise<{ buffer: Buffer; unmatched: string[] }> {
    const wb = await loadTemplate("asia-market.xlsx");
    const ws = wb.worksheets[0]!;
    const byCode = new Map<string, number>();
    ws.eachRow((row, rowNumber) => {
        const code = cellText(row, 2);
        if (code) byCode.set(code, rowNumber);
    });

    const unmatched: string[] = [];
    for (const r of rows) {
        const rowNumber = r.code && byCode.get(r.code.trim());
        if (!rowNumber) {
            unmatched.push(`${r.item}: ${r.packs}`);
            continue;
        }
        ws.getRow(rowNumber).getCell(4).value = r.packs; // QTY ordered column, in cases
    }
    return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), unmatched };
}

/**
 * Castlebay's own order form (castlebay.xlsx) — "Name of Store" and "Delivery Week Beginning" are filled per
 * kiosk/run by scanning for those exact labels (whichever row they land on) rather than a hardcoded cell address.
 * Items are matched by product name against column A; Quantity Required is cases (Salmon too: their own note sets
 * its minimum in cases, and it is only billed per kg).
 */
async function buildCastlebaySheet(kioskName: string, deliveryWeekStart: string, rows: Row[]): Promise<{ buffer: Buffer; unmatched: string[] }> {
    const wb = await loadTemplate("castlebay.xlsx");
    const ws = wb.worksheets[0]!;
    const byName = new Map<string, number>();
    ws.eachRow((row, rowNumber) => {
        const label = cellText(row, 1);
        if (!label) return;
        const lower = label.toLowerCase();
        if (/^week \d+$/.test(lower)) row.getCell(1).value = `Week ${isoWeek(deliveryWeekStart)}`;
        if (lower === "name of store") row.getCell(2).value = kioskName;
        else if (lower === "delivery week beginning") row.getCell(2).value = deliveryWeekStart;
        else if (lower !== "supplier product  name") byName.set(nameKey(label), rowNumber);
    });

    const unmatched: string[] = [];
    for (const r of rows) {
        const rowNumber = byName.get(nameKey(nameKey(r.item) === "salmon" ? "Frz Salmon Fillets E Trim" : r.item));
        if (!rowNumber) {
            unmatched.push(`${r.item}: ${r.packs}`);
            continue;
        }
        ws.getRow(rowNumber).getCell(5).value = r.packs; // Quantity Required column, in cases
    }
    return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), unmatched };
}

/**
 * The order as an .xlsx: one row per item, quantities filled in from the par levels, ready to be reviewed and sent
 * on. Dispatches to the exact template a supplier requires, falling back to a generic layout otherwise.
 * supplierStoreName: the kiosk's name as registered with THIS supplier (Kiosk.supplier_store_name, falling back
 * to our own kiosk name) — only used where the sheet itself names the store (Castlebay); never the internal name
 * used for the email subject/filename, which can differ from what the supplier has on file.
 */
export async function buildOrderSheet(supplier: OrderSupplier, lines: OrderLine[], items: Map<string, OrderItemInfo>, staleDays: number, supplierStoreName: string, deliveryWeekStart: string): Promise<{ buffer: Buffer; unmatched: string[] }> {
    const rows = rowsOf(lines, items, staleDays);
    switch (supplier.orderSheetTemplate) {
        case "TAZAKI":
            return buildTazakiSheet(rows);
        case "ASIA_MARKET":
            return buildAsiaMarketSheet(rows);
        case "CASTLEBAY":
            return buildCastlebaySheet(supplierStoreName, deliveryWeekStart, rows);
        default:
            return buildGenericSheet(rows);
    }
}

/** One kiosk's part of a supplier's order. */
export type KioskOrder = { kioskName: string; supplierStoreName: string; lines: OrderLine[] };

/**
 * The email that goes to the OWNER (never to the supplier) to review and forward: ONE per supplier covering every
 * kiosk, with one line of text (the client's own wording). Sheet suppliers get a filled order sheet per kiosk
 * attached; everyone else gets each kiosk's items listed under that line. Kiosks with nothing to order get no sheet
 * and are named. An item a supplier's form has no row for is named too, so it is never silently dropped.
 */
export async function buildOrderEmail(
    supplier: OrderSupplier,
    orders: KioskOrder[],
    items: Map<string, OrderItemInfo>,
    date: string,
    staleDays: number,
    deliveryWeekStart: string,
    noOrderKiosks: string[] = [],
    alreadySentKiosks: string[] = [],
): Promise<OrderEmail> {
    const attachments: OrderEmail["attachments"] = [];
    let body = "";
    for (const order of orders) {
        if (!isOrderSheet(supplier.orderOutputMethod)) {
            const list = rowsOf(order.lines, items, staleDays)
                .map((r) => `<li>${esc(r.item)}: <b>${r.packs}</b></li>`)
                .join("");
            body += `<p><b>${esc(order.kioskName)}</b></p><ul>${list}</ul>`;
            continue;
        }
        const sheet = await buildOrderSheet(supplier, order.lines, items, staleDays, order.supplierStoreName, deliveryWeekStart);
        attachments.push({ filename: `Order sheet - ${supplier.name} - ${order.kioskName} - ${date}.xlsx`, content: sheet.buffer, contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
        if (sheet.unmatched.length) body += `<p>Not on the ${esc(order.kioskName)} order sheet: ${sheet.unmatched.map(esc).join(", ")}</p>`;
    }
    if (noOrderKiosks.length) body += `<p>No order for: ${noOrderKiosks.map(esc).join(", ")}</p>`;
    if (alreadySentKiosks.length) body += `<p>Already sent earlier, not repeated here: ${alreadySentKiosks.map(esc).join(", ")}</p>`;
    const html = `<div style="font-family:Arial,sans-serif;color:#222"><p>Hello, please make below order for next delivery date</p>${body}</div>`;
    return { subject: `Yo Sushi ${supplier.name} Order`, html, attachments };
}
