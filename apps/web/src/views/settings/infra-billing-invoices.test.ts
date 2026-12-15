import { describe, expect, test } from "bun:test";
import {
  type BillableInvoice,
  collapsedInvoices,
  hasFinalAmount,
  invoiceState,
  openBalance,
} from "./infra-billing-invoices";

const invoice = (over: Partial<BillableInvoice> = {}): BillableInvoice => ({
  status: "registered",
  dueDate: "2026-12-20",
  value: 100,
  nfUrl: "https://example.test/nf",
  ...over,
});

describe("invoiceState", () => {
  test("ignores casing and padding", () => {
    expect(invoiceState("Paid")).toBe("paid");
    expect(invoiceState(" OVERDUE ")).toBe("overdue");
    expect(invoiceState("Registered")).toBe("pending");
  });

  test("anything else is unknown, never paid", () => {
    expect(invoiceState("")).toBe("unknown");
    expect(invoiceState("draft")).toBe("unknown");
  });
});

describe("hasFinalAmount", () => {
  test("a pending invoice needs its fiscal note", () => {
    expect(hasFinalAmount(invoice())).toBe(true);
    expect(hasFinalAmount(invoice({ nfUrl: null }))).toBe(false);
  });

  test("paid and overdue amounts are final without one", () => {
    expect(hasFinalAmount(invoice({ status: "paid", nfUrl: null }))).toBe(true);
    expect(hasFinalAmount(invoice({ status: "Overdue", nfUrl: null }))).toBe(
      true,
    );
  });
});

describe("openBalance", () => {
  test("adds overdue and issued invoices; the next due date skips missed ones", () => {
    expect(
      openBalance([
        invoice({ value: 100, dueDate: "2027-01-20" }),
        invoice({ value: 10, dueDate: "2026-12-20" }),
        invoice({ status: "Overdue", value: 50, dueDate: "2026-11-10" }),
        invoice({ status: "paid", value: 999, dueDate: "2026-10-10" }),
      ]),
    ).toEqual({
      total: 160,
      count: 3,
      overdueCount: 1,
      unsettledCount: 0,
      nextDueDate: "2026-12-20",
    });
  });

  test("reports drafts and unknown statuses apart from the total", () => {
    expect(
      openBalance([invoice({ nfUrl: null }), invoice({ status: "" })]),
    ).toEqual({
      total: 0,
      count: 0,
      overdueCount: 0,
      unsettledCount: 2,
      nextDueDate: null,
    });
  });

  test("a missing due date does not hide the amount", () => {
    expect(openBalance([invoice({ dueDate: null })])).toMatchObject({
      total: 100,
      nextDueDate: null,
    });
  });
});

describe("collapsedInvoices", () => {
  test("keeps the newest, plus an older overdue one, in order", () => {
    const paid = invoice({ status: "paid" });
    const overdue = invoice({ status: "Overdue" });
    expect(collapsedInvoices([paid, paid, paid, overdue, paid], 2)).toEqual([
      paid,
      paid,
      overdue,
    ]);
    expect(collapsedInvoices([], 2)).toEqual([]);
  });
});
