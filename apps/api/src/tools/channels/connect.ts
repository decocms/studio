/**
 * Connecting a channel account from Studio: start at the source's worker,
 * follow it until the account is linked, then pick what it brings in. Each
 * source has an adapter that speaks its worker's tools; the tools in
 * `index.ts` own access, the setup token and the connection row.
 *
 * Adapters take the worker call as an argument and are given the account id
 * from the setup token, never from the caller.
 */
import z from "zod";

/** One worker tool call, already bound to a source and a viewer. */
export type WorkerCall = (
  tool: string,
  args: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<unknown>;

export const ConnectStatusSchema = z.object({
  /** starting: nothing to show yet · pairing: code and/or QR are usable. */
  state: z.enum(["starting", "pairing", "connected", "failed"]),
  /** Why it failed; the account must be started again. */
  reason: z.enum(["duplicate", "mismatch", "gone"]).nullable(),
  /** A PNG data URL to scan, while pairing. */
  qr_data_url: z.string().nullable(),
  /** A new code to type on the device; null keeps the one already shown. */
  code: z.string().nullable(),
  /** Why no code could be made (the QR may still work). */
  code_error: z.string().nullable(),
  /** The worker's own words on what it is waiting for. */
  message: z.string().nullable(),
});
export type ConnectStatus = z.infer<typeof ConnectStatusSchema>;

export const ConnectTargetSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  size: z.number().nullable(),
  selected: z.boolean(),
  /** Blocked at the source: it can't be picked. */
  blocked: z.boolean(),
  last_activity_at: z.string().nullable(),
});
export type ConnectTarget = z.infer<typeof ConnectTargetSchema>;

export interface ConnectAdapter {
  /** The connection's `kind`. */
  readonly kind: string;
  /** What the person typed, as the worker takes it; throws when invalid. */
  normalizeHandle(raw: string): string;
  /** The connection's name when the person gives none. */
  defaultName(handle: string): string;
  /** Begin (or resume) the caller's own pairing. */
  start(
    call: WorkerCall,
    handle: string,
  ): Promise<{ account: string; status: ConnectStatus }>;
  status(
    call: WorkerCall,
    account: string,
    handle: string,
  ): Promise<ConnectStatus>;
  /** What the linked account can bring in. */
  targets(call: WorkerCall, account: string): Promise<ConnectTarget[]>;
  /** Bring in exactly `ids`, and let the account start. */
  select(
    call: WorkerCall,
    account: string,
    ids: string[],
  ): Promise<{ saved: number }>;
}

// ---------------------------------------------------------------------------
// WhatsApp: start_pairing, get_pairing, request_pairing_code,
// list_number_groups, save_selection.
// ---------------------------------------------------------------------------

const StartPairing = z.object({ id: z.string().min(1).max(200) });

const Pairing = z.object({
  state: z.enum([
    "starting",
    "qr",
    "connected",
    "duplicate",
    "mismatch",
    "gone",
  ]),
  qr_data_url: z.string().nullable().catch(null),
  code_live: z.boolean().catch(false),
  message: z.string().nullable().catch(null),
});

const PairingCode = z.object({ code: z.string().min(1).max(32) });

const NumberGroups = z.object({
  groups: z.array(
    z.object({
      jid: z.string(),
      subject: z.string().nullable().catch(null),
      size: z.number().nullable().catch(null),
      blocked: z.unknown().optional(),
      selected: z.boolean().catch(false),
      last: z.number().nullable().catch(null),
    }),
  ),
});

const SavedSelection = z.object({ saved: z.number() });

function parse<T>(schema: z.ZodType<T>, payload: unknown, tool: string): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(`The channel worker's '${tool}' answer wasn't understood.`);
  }
  return parsed.data;
}

const PNG_DATA_URL = "data:image/png;base64,";

const NO_CODE = { code: null, code_error: null };

/** `get_pairing`'s answer as a connect status, before any code. */
export function whatsappStatusOf(
  pairing: z.infer<typeof Pairing>,
): ConnectStatus {
  const base = {
    reason: null,
    qr_data_url: null,
    message: pairing.message,
    ...NO_CODE,
  };
  switch (pairing.state) {
    case "starting":
      return { ...base, state: "starting" };
    case "qr":
      return {
        ...base,
        state: "pairing",
        qr_data_url: pairing.qr_data_url?.startsWith(PNG_DATA_URL)
          ? pairing.qr_data_url
          : null,
      };
    case "connected":
      return { ...base, state: "connected" };
    default:
      return { ...base, state: "failed", reason: pairing.state };
  }
}

/** Country code + number, digits only (E.164 without the plus). */
export function whatsappPhone(raw: string): string {
  const digits = raw.replace(/[\s().+-]/g, "");
  if (!/^[1-9]\d{7,14}$/.test(digits)) {
    throw new Error(
      "Invalid phone: use country code + area code + number, digits only.",
    );
  }
  return digits;
}

async function whatsappStatus(
  call: WorkerCall,
  account: string,
  phone: string,
  /** Ask for a code even when an earlier one still works (it was lost). */
  freshCode: boolean,
): Promise<ConnectStatus> {
  const pairing = parse(
    Pairing,
    await call("get_pairing", { account }),
    "get_pairing",
  );
  const status = whatsappStatusOf(pairing);
  if (status.state !== "pairing" || (pairing.code_live && !freshCode)) {
    return status;
  }
  try {
    const { code } = parse(
      PairingCode,
      await call("request_pairing_code", { account, phone }),
      "request_pairing_code",
    );
    return { ...status, code };
  } catch (error) {
    return {
      ...status,
      code_error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function whatsappTargets(
  call: WorkerCall,
  account: string,
): Promise<ConnectTarget[]> {
  const { groups } = parse(
    NumberGroups,
    await call("list_number_groups", { account }),
    "list_number_groups",
  );
  return groups
    .map((g) => ({
      id: g.jid,
      name: g.subject,
      size: g.size,
      selected: g.selected,
      blocked: g.blocked != null,
      last_activity_at:
        g.last != null && Number.isFinite(g.last)
          ? new Date(g.last).toISOString()
          : null,
      last: g.last ?? 0,
    }))
    .sort((a, b) => b.last - a.last)
    .map(({ last: _last, ...target }) => target);
}

/**
 * ponytail: `start` is two worker calls plus a code request because channels
 * main has no one-call pairing. When the worker ships `pair_with_phone`
 * (start + wait + code in one ~20 s call), only `start` changes: one call
 * with a longer `timeoutMs`, mapped through `whatsappStatusOf`.
 */
export const whatsappConnect: ConnectAdapter = {
  kind: "indexer",
  normalizeHandle: whatsappPhone,
  defaultName: (phone) => `+${phone}`,
  async start(call, phone) {
    const { id } = parse(
      StartPairing,
      await call("start_pairing", { kind: "indexer" }),
      "start_pairing",
    );
    return { account: id, status: await whatsappStatus(call, id, phone, true) };
  },
  status: (call, account, phone) => whatsappStatus(call, account, phone, false),
  targets: whatsappTargets,
  async select(call, account, ids) {
    const wanted = new Set(ids);
    const pickable = (await whatsappTargets(call, account)).filter(
      (t) => !t.blocked,
    );
    const known = new Set(pickable.map((t) => t.id));
    if (ids.some((id) => !known.has(id))) {
      throw new Error("A selected group isn't one this number can bring in.");
    }
    const { saved } = parse(
      SavedSelection,
      await call("save_selection", {
        account,
        groups: pickable.map((t) => ({
          jid: t.id,
          selected: wanted.has(t.id),
        })),
        finish: true,
      }),
      "save_selection",
    );
    return { saved };
  },
};

const ADAPTERS: ReadonlyMap<string, ConnectAdapter> = new Map([
  ["whatsapp", whatsappConnect],
]);

export const CONNECT_SOURCES = ["whatsapp"] as const;

export function connectAdapter(source: string): ConnectAdapter {
  const adapter = ADAPTERS.get(source);
  if (!adapter) throw new Error(`${source} can't be connected from Studio.`);
  return adapter;
}
