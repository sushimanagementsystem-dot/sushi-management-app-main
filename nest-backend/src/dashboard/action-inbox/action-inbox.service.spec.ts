import { describe, it, expect, vi } from "vitest";
import { ActionInboxService } from "./action-inbox.service.js";

const row = (id: string, priority: string, created: string) => ({ owner_action_id: id, priority, status: "OPEN", category: "OTHER", kiosk_id: "K01", created_at: new Date(created) });

function build(rows: ReturnType<typeof row>[], existing?: Record<string, unknown>) {
    const findMany = vi.fn(async () => rows);
    const update = vi.fn(async (args: { data: Record<string, unknown> }) => ({ ...existing, ...args.data }));
    const tx = { ownerAction: { update } };
    const prisma = {
        ownerAction: {
            findMany,
            groupBy: vi.fn(async () => []),
            count: vi.fn(async () => 0),
            findUnique: vi.fn(async () => existing ?? null),
        },
        $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    };
    const cache = { getAll: vi.fn(async () => []) };
    const state = { logActivity: vi.fn(async () => undefined) };
    const enumOptions = { getOptions: vi.fn(async () => []) };
    const svc = new ActionInboxService(
        prisma as never,
        cache as never,
        state as never,
        { exists: async () => ({ exists: true, createdAt: null, sizeBytes: null }) } as never,
        enumOptions as never,
    );
    return { svc, findMany, update, prisma, state };
}

describe("ActionInboxService.bootstrap", () => {
    it("shows urgent items first, and within a priority the newest first", async () => {
        const { svc } = build([
            row("old-normal", "NORMAL", "2026-09-01T10:00:00Z"),
            row("new-normal", "NORMAL", "2026-09-23T10:00:00Z"),
            row("old-urgent", "URGENT", "2026-09-02T10:00:00Z"),
            row("new-urgent", "URGENT", "2026-09-22T10:00:00Z"),
        ]);
        const res = await svc.bootstrap({});
        expect(res.rows.map((r) => r.owner_action_id)).toEqual(["new-urgent", "old-urgent", "new-normal", "old-normal"]);
    });

    it("turns the date range into a created_at window in the database query", async () => {
        const { svc, findMany } = build([]);
        await svc.bootstrap({ createdFrom: "2026-09-23T00:00:00.000Z", createdTo: "2026-09-24T00:00:00.000Z" });

        const where = (findMany.mock.calls[0] as unknown as [{ where: { created_at?: { gte?: Date; lt?: Date } } }])[0].where;
        expect(where.created_at?.gte?.toISOString()).toBe("2026-09-23T00:00:00.000Z");
        expect(where.created_at?.lt?.toISOString()).toBe("2026-09-24T00:00:00.000Z");
    });

    it("applies no date condition for 'All time'", async () => {
        const { svc, findMany } = build([]);
        await svc.bootstrap({});
        expect((findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where).not.toHaveProperty("created_at");
    });
});

describe("ActionInboxService.bootstrap — General / Order Emails sections", () => {
    type Where = Record<string, unknown> & { AND?: Record<string, unknown>[] };
    const whereOf = (findMany: ReturnType<typeof vi.fn>) => (findMany.mock.calls[0] as unknown as [{ where: Where }])[0].where;

    it("without a view every category is listed, exactly as before", async () => {
        const { svc, findMany } = build([]);
        await svc.bootstrap({});
        const where = whereOf(findMany);
        expect(where).not.toHaveProperty("category");
        expect(where).not.toHaveProperty("AND");
    });

    it("the General section leaves purchasing order emails out", async () => {
        const { svc, findMany } = build([]);
        await svc.bootstrap({ view: "general" });
        expect(whereOf(findMany).category).toEqual({ not: "PURCHASING_RECOMMENDATION" });
    });

    it("the General section still narrows by a chosen category", async () => {
        const { svc, findMany } = build([]);
        await svc.bootstrap({ view: "general", category: "INVOICE_REVIEW" });
        expect(whereOf(findMany).AND).toContainEqual({ category: "INVOICE_REVIEW" });
    });

    it("the Order Emails section is only purchasing order emails, whatever category is in the URL", async () => {
        const { svc, findMany } = build([]);
        await svc.bootstrap({ view: "orders", category: "INVOICE_REVIEW" });
        const where = whereOf(findMany);
        expect(where.category).toBe("PURCHASING_RECOMMENDATION");
        expect(where).not.toHaveProperty("AND");
    });

    it("keeps status, kiosk and the hide-closed default in both sections", async () => {
        const { svc, findMany } = build([]);
        await svc.bootstrap({ view: "orders", kioskId: "K02" });
        const where = whereOf(findMany);
        expect(where.kiosk_id).toBe("K02");
        expect(where.status).toEqual({ notIn: expect.any(Array) });
    });

    it("searches title and note — plus the supplier name in Order Emails — case-insensitively", async () => {
        const { svc, findMany } = build([]);
        await svc.bootstrap({ view: "orders", search: "  asia " });
        const contains = { contains: "asia", mode: "insensitive" };
        expect(whereOf(findMany).AND).toEqual([
            { OR: [{ title: contains }, { owner_note: contains }, { purchasing_batches: { some: { supplier: { name: contains } } } }] },
        ]);
    });

    it("General search does not reach into purchasing suppliers", async () => {
        const { svc, findMany } = build([]);
        await svc.bootstrap({ view: "general", search: "asia" });
        const or = (whereOf(findMany).AND![0] as { OR: unknown[] }).OR;
        expect(or).toHaveLength(2);
    });

    it("a blank search adds no condition", async () => {
        const { svc, findMany } = build([]);
        await svc.bootstrap({ view: "orders", search: "   " });
        expect(whereOf(findMany)).not.toHaveProperty("AND");
    });

    it.each([
        ["SENT", { purchasing_batches: { some: { emailed_at: { not: null } } } }],
        ["FAILED", { purchasing_batches: { some: { emailed_at: null, email_error: { not: null } } } }],
        ["NOT_SENT", { purchasing_batches: { every: { emailed_at: null, email_error: null } } }],
    ] as const)("filters order emails by email status %s", async (emailStatus, expected) => {
        const { svc, findMany } = build([]);
        await svc.bootstrap({ view: "orders", emailStatus });
        expect(whereOf(findMany).AND).toEqual([expected]);
    });

    it("ignores email status outside Order Emails", async () => {
        const { svc, findMany } = build([]);
        await svc.bootstrap({ view: "general", emailStatus: "FAILED" });
        expect(whereOf(findMany)).not.toHaveProperty("AND");
    });

    it("returns open counts for both sections, and scopes the status chips to the section", async () => {
        const { svc, prisma } = build([]);
        (prisma.ownerAction.count as ReturnType<typeof vi.fn>).mockImplementation(async (args: { where: { category?: unknown } }) => (args.where.category === "PURCHASING_RECOMMENDATION" ? 7 : 40));
        (prisma.ownerAction.groupBy as ReturnType<typeof vi.fn>).mockImplementation(async (args: { by: string[] }) =>
            args.by[0] === "status" ? [{ status: "OPEN", _count: { _all: 7 } }] : [],
        );
        const res = await svc.bootstrap({ view: "orders" });
        expect(res.counts.openByView).toEqual({ general: 40, orders: 7 });
        expect(res.counts.byStatus).toEqual({ OPEN: 7 });
        const statusCall = (prisma.ownerAction.groupBy as ReturnType<typeof vi.fn>).mock.calls.find((c) => (c[0] as { by: string[] }).by[0] === "status")!;
        expect((statusCall[0] as { where: unknown }).where).toEqual({ category: "PURCHASING_RECOMMENDATION" });
    });

    it("attaches each order email's supplier, send status and line count to its row — newest batch wins", async () => {
        const rows = [{ ...row("P1", "NORMAL", "2026-10-15T08:00:00Z"), category: "PURCHASING_RECOMMENDATION" }, row("O1", "NORMAL", "2026-10-14T08:00:00Z")];
        const { svc, prisma } = build(rows);
        const batchFind = vi.fn(async () => [
            { owner_action_id: "P1", generated_at: new Date("2026-10-15T08:00:00Z"), emailed_at: null, emailed_to: null, email_error: "SMTP refused", supplier: { name: "Asia Market" }, _count: { purchasing_batch_lines: 12 } },
            { owner_action_id: "P1", generated_at: new Date("2026-10-14T08:00:00Z"), emailed_at: new Date(), emailed_to: "x@y", email_error: null, supplier: { name: "Old" }, _count: { purchasing_batch_lines: 1 } },
        ]);
        (prisma as Record<string, unknown>).purchasingBatch = { findMany: batchFind };
        const res = await svc.bootstrap({});
        const p1 = res.rows.find((r) => r.owner_action_id === "P1") as Record<string, unknown>;
        expect(p1.orderEmail).toMatchObject({ supplierName: "Asia Market", emailStatus: "FAILED", emailError: "SMTP refused", lineCount: 12 });
        expect(res.rows.find((r) => r.owner_action_id === "O1")).not.toHaveProperty("orderEmail");
        expect(batchFind).toHaveBeenCalledWith(expect.objectContaining({ where: { owner_action_id: { in: ["P1"] } } }));
    });

    it("does not query purchasing batches when the page has no order emails", async () => {
        const { svc, prisma } = build([row("O1", "NORMAL", "2026-10-14T08:00:00Z")]);
        const batchFind = vi.fn();
        (prisma as Record<string, unknown>).purchasingBatch = { findMany: batchFind };
        await svc.bootstrap({});
        expect(batchFind).not.toHaveBeenCalled();
    });
});

describe("ActionInboxService.updateOwnerAction", () => {
    const existing = { owner_action_id: "A1", status: "OPEN", priority: "NORMAL", assigned_to: null, owner_note: null, due_date: new Date("2026-10-01T00:00:00Z") };

    it("saving with an empty Owner Note (never set) is a no-op, not an error", async () => {
        const { svc, prisma } = build([], existing);
        const res = await svc.updateOwnerAction("A1", { owner_note: "", assigned_to: "" }, "U1");

        expect(res.row).toBe(existing);
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("clearing a due date stores null instead of an empty string Prisma would reject", async () => {
        const { svc, update } = build([], existing);
        await svc.updateOwnerAction("A1", { due_date: "" }, "U1");

        expect(update).toHaveBeenCalledWith({ where: { owner_action_id: "A1" }, data: { due_date: null } });
    });

    it("clearing a previously written note stores null and logs the change", async () => {
        const { svc, update, state } = build([], { ...existing, owner_note: "call the supplier" });
        await svc.updateOwnerAction("A1", { owner_note: "   " }, "U1");

        expect(update).toHaveBeenCalledWith({ where: { owner_action_id: "A1" }, data: { owner_note: null } });
        expect(state.logActivity).toHaveBeenCalledTimes(1);
    });
});
