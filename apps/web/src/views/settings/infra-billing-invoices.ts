/** Rules for reading a client's deco invoices, apart from how they render. */

export interface BillableInvoice {
  status: string;
  dueDate: string | null;
  value: number;
  nfUrl: string | null;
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
 * Until the fiscal note is issued the amount is a draft that can still change,
 * so it stays hidden — the rule the deco.cx admin always applied.
 */
export function hasFinalAmount(invoice: BillableInvoice): boolean {
  const state = invoiceState(invoice.status);
  return state === "paid" || state === "overdue" || !!invoice.nfUrl;
}

export interface OpenBalance {
  total: number;
  count: number;
  overdueCount: number;
  /** Unpaid invoices left out of `total`: drafts and unrecognized statuses. */
  unsettledCount: number;
  /** Earliest due date not yet missed, "YYYY-MM-DD…", or null when unknown. */
  nextDueDate: string | null;
}

/** What the client still has to pay: overdue plus issued-and-pending. */
export function openBalance(invoices: BillableInvoice[]): OpenBalance {
  const open = invoices.filter((invoice) => {
    const state = invoiceState(invoice.status);
    return (
      state === "overdue" || (state === "pending" && hasFinalAmount(invoice))
    );
  });
  const paidCount = invoices.filter(
    (invoice) => invoiceState(invoice.status) === "paid",
  ).length;
  const dueDates = open
    .filter((invoice) => invoiceState(invoice.status) === "pending")
    .map((invoice) => invoice.dueDate)
    .filter((date): date is string => !!date)
    .sort();
  return {
    total: open.reduce((sum, invoice) => sum + invoice.value, 0),
    count: open.length,
    overdueCount: open.filter((i) => invoiceState(i.status) === "overdue")
      .length,
    unsettledCount: invoices.length - paidCount - open.length,
    nextDueDate: dueDates[0] ?? null,
  };
}

/** The newest `limit` invoices, plus any older one that is overdue. */
export function collapsedInvoices<T extends BillableInvoice>(
  invoices: T[],
  limit: number,
): T[] {
  return invoices.filter(
    (invoice, index) =>
      index < limit || invoiceState(invoice.status) === "overdue",
  );
}
