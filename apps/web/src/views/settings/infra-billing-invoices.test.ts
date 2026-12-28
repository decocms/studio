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
  bankSlipUrl: null,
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

  test("a boleto also fixes the amount", () => {
    expect(
      hasFinalAmount(
        invoice({ nfUrl: null, bankSlipUrl: "https://example.test/slip" }),
      ),
    ).toBe(true);
  });

  test("a missing amount is never shown as zero", () => {
    expect(hasFinalAmount(invoice({ value: 0 }))).toBe(false);
    expect(hasFinalAmount(invoice({ status: "paid", value: 0 }))).toBe(false);
  });

  test("paid and overdue amounts are final without one", () => {
    expect(hasFinalAmount(invoice({ status: "paid", nfUrl: null }))).toBe(true);
    expect(hasFinalAmount(invoice({ status: "Overdue", nfUrl: null }))).toBe(
      true,
    );
  });
});

const TODAY = "2026-12-15";

describe("openBalance", () => {
  test("adds overdue and issued invoices; the next due date skips missed ones", () => {
    expect(
      openBalance(
        [
          invoice({ value: 100, dueDate: "2027-01-20" }),
          invoice({ value: 10, dueDate: "2026-12-20" }),
          invoice({ status: "Overdue", value: 50, dueDate: "2026-11-10" }),
          invoice({ status: "paid", value: 999, dueDate: "2026-10-10" }),
        ],
        TODAY,
      ),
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
      openBalance([invoice({ nfUrl: null }), invoice({ status: "" })], TODAY),
    ).toEqual({
      total: 0,
      count: 0,
      overdueCount: 0,
      unsettledCount: 2,
      nextDueDate: null,
    });
  });

  test("a missing due date does not hide the amount", () => {
    expect(openBalance([invoice({ dueDate: null })], TODAY)).toMatchObject({
      total: 100,
      nextDueDate: null,
    });
  });

  test("a pending invoice past its due date is owed but is not the next date", () => {
    expect(
      openBalance([invoice({ dueDate: "2026-12-14T00:00:00" })], TODAY),
    ).toMatchObject({ total: 100, overdueCount: 0, nextDueDate: null });
    expect(
      openBalance([invoice({ dueDate: "2026-12-15T00:00:00" })], TODAY),
    ).toMatchObject({ nextDueDate: "2026-12-15T00:00:00" });
  });

  test("an overdue invoice without an amount still counts as overdue", () => {
    expect(
      openBalance([invoice({ status: "overdue", value: 0 })], TODAY),
    ).toMatchObject({ count: 0, overdueCount: 1, unsettledCount: 1 });
  });
});

describe("collapsedInvoices", () => {
  test("keeps the newest, plus older unpaid ones, in order", () => {
    const paid = invoice({ status: "paid" });
    const overdue = invoice({ status: "Overdue" });
    const pending = invoice();
    expect(
      collapsedInvoices([paid, paid, paid, overdue, paid, pending], 2),
    ).toEqual([paid, paid, overdue, pending]);
    expect(collapsedInvoices([], 2)).toEqual([]);
  });
});
