/** Rules for reading a client's deco invoices, apart from how they render. */

export interface BillableInvoice {
  status: string;
  dueDate: string | null;
  value: number;
  nfUrl: string | null;
  bankSlipUrl: string | null;
}

export type InvoiceState = "paid" | "overdue" | "pending" | "unknown";

/** The status column arrives in mixed casing. */
export function invoiceState(status: string): InvoiceState {
  switch (status.trim().toLowerCase()) {
    case "paid":
      return "paid";
    case "overdue":
      return "overdue";
    case "registered":
      return "pending";
    default:
      return "unknown";
  }
}

/**
 * Until a fiscal note or boleto is issued the amount is a draft that can still
 * change, so it stays hidden. Zero means the mirror has no amount yet.
 */
export function hasFinalAmount(invoice: BillableInvoice): boolean {
  if (invoice.value === 0) return false;
  const state = invoiceState(invoice.status);
  return (
    state === "paid" ||
    state === "overdue" ||
    !!invoice.nfUrl ||
    !!invoice.bankSlipUrl
  );
}

export interface OpenBalance {
  total: number;
  count: number;
  overdueCount: number;
  /** Unpaid invoices left out of `total`: no final amount or unrecognized status. */
  unsettledCount: number;
  /** Earliest due date not yet missed, "YYYY-MM-DD…", or null when unknown. */
  nextDueDate: string | null;
}

/**
 * What the client still has to pay: overdue plus issued-and-pending. `today` is
 * "YYYY-MM-DD"; a pending invoice can be past due until the mirror catches up.
 */
export function openBalance(
  invoices: BillableInvoice[],
  today: string,
): OpenBalance {
  const open = invoices.filter((invoice) => {
    const state = invoiceState(invoice.status);
    return (
      (state === "overdue" || state === "pending") && hasFinalAmount(invoice)
    );
  });
  const paidCount = invoices.filter(
    (invoice) => invoiceState(invoice.status) === "paid",
  ).length;
  const dueDates = open
    .filter((invoice) => invoiceState(invoice.status) === "pending")
    .map((invoice) => invoice.dueDate)
    .filter((date): date is string => !!date && date.slice(0, 10) >= today)
    .sort();
  return {
    total: open.reduce((sum, invoice) => sum + invoice.value, 0),
    count: open.length,
    overdueCount: invoices.filter((i) => invoiceState(i.status) === "overdue")
      .length,
    unsettledCount: invoices.length - paidCount - open.length,
    nextDueDate: dueDates[0] ?? null,
  };
}

/** The newest `limit` invoices, plus any older one still to be paid. */
export function collapsedInvoices<T extends BillableInvoice>(
  invoices: T[],
  limit: number,
): T[] {
  return invoices.filter((invoice, index) => {
    const state = invoiceState(invoice.status);
    return index < limit || state === "overdue" || state === "pending";
  });
}
