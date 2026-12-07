import { setupComponentTest } from "../../../../test/setup";
setupComponentTest();
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  act,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { KEYS } from "@/lib/query-keys";
import { fetchJson, list, type Secret } from "./api";
import { SecretsSection } from "./secrets-section";

const ORG = "acme";
const SITE = "storefront";
const OTHER_SITE = "storefront-two";
const baseOf = (site: string) => `/api/${ORG}/hosting/${site}`;

/** What the hosting BFF answers, and what it was asked. Only the routes the
 *  section may call exist: anything else is a 404, so a call the real BFF does
 *  not have fails the test instead of passing quietly. */
const bff = {
  secrets: [] as Secret[],
  put: { name: "EXAMPLE_KEY" } as unknown,
  del: { name: "EXAMPLE_KEY", deleted: true } as unknown,
  listReads: 0,
  deploys: [] as unknown[],
  deletes: [] as string[],
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
});
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const method = (init?.method ?? "GET").toUpperCase();
  const site = [SITE, OTHER_SITE].find((s) => url.startsWith(`${baseOf(s)}/`));
  const path = site ? url.slice(baseOf(site).length) : "";
  if (path === "/secrets" && method === "GET") {
    bff.listReads++;
    return json({ secrets: site === SITE ? bff.secrets : [] });
  }
  if (path === "/secrets" && method === "PUT") return json(bff.put);
  if (path.startsWith("/secrets/") && method === "DELETE") {
    bff.deletes.push(path);
    return json(bff.del);
  }
  if (path === "/deploy" && method === "POST") {
    bff.deploys.push(JSON.parse(String(init?.body)));
    return json({}, 202);
  }
  return json({ error: `no such route: ${method} ${url}` }, 404);
}) as unknown as typeof fetch;

/** The parent's part: it owns the list query and hands the rows down. */
function Harness({ site }: { site: string }) {
  const query = useQuery({
    queryKey: KEYS.hostingSecrets(ORG, site),
    queryFn: () => fetchJson(`${baseOf(site)}/secrets`),
    retry: false,
    staleTime: 30_000,
  });
  return (
    <SecretsSection
      base={baseOf(site)}
      orgSlug={ORG}
      site={site}
      secrets={list<Secret>(query.data, "secrets")}
      isLoading={query.isLoading}
      error={query.error}
    />
  );
}

async function mount() {
  const client = new QueryClient();
  const ui = (site: string) => (
    <QueryClientProvider client={client}>
      <Harness site={site} />
    </QueryClientProvider>
  );
  const view = render(ui(SITE));
  await waitFor(() => expect(bff.listReads).toBeGreaterThan(0));
  return { showSite: (site: string) => view.rerender(ui(site)) };
}

const body = () => within(document.body);

let toastsBefore = 0;
/** Toasts raised since the test began, as `type: text`. */
const toasts = () =>
  toast
    .getToasts()
    .slice(toastsBefore)
    .map((item) =>
      "title" in item ? `${String(item.type)}: ${String(item.title)}` : "",
    );

/** happy-dom skips React's change handling; call the field's own `onChange`
 *  (as inline-data-block-ref.test.tsx does). */
function typeInto(element: HTMLElement, value: string) {
  const propsKey = Object.keys(element).find((k) =>
    k.startsWith("__reactProps$"),
  );
  const props = (element as unknown as Record<string, { onChange?: unknown }>)[
    propsKey ?? ""
  ];
  const onChange = props?.onChange as
    | ((event: { target: { value: string } }) => void)
    | undefined;
  if (!onChange) throw new Error("not a controlled field");
  act(() => onChange({ target: { value } }));
}

async function saveSecret(name: string) {
  const add = await waitFor(() =>
    body().getAllByRole("button", { name: "Add secret" }),
  );
  await act(async () => fireEvent.click(add[0]!));
  typeInto(body().getByLabelText("Name"), name);
  typeInto(body().getByLabelText("Value"), "synthetic-value");
  const submit = body().getByRole("button", { name: "Add" });
  await act(async () => fireEvent.submit(submit.closest("form")!));
}

beforeEach(() => {
  bff.secrets = [];
  bff.put = { name: "EXAMPLE_KEY" };
  bff.del = { name: "EXAMPLE_KEY", deleted: true };
  bff.listReads = 0;
  bff.deploys = [];
  bff.deletes = [];
  toastsBefore = toast.getToasts().length;
});

describe("saving a secret", () => {
  test("pushed: a plain success and no notice", async () => {
    bff.put = { name: "EXAMPLE_KEY", workerSync: { status: "pushed" } };
    await mount();
    await saveSecret("EXAMPLE_KEY");
    await waitFor(() => expect(toasts()).toEqual(["success: Secret saved"]));
    expect(body().queryByRole("alert")).toBeNull();
  });

  test("no workerSync (not a worker site): a plain success", async () => {
    await mount();
    await saveSecret("EXAMPLE_KEY");
    await waitFor(() => expect(toasts()).toEqual(["success: Secret saved"]));
    expect(body().queryByRole("alert")).toBeNull();
  });

  test("failed with nothing to retry it: the warning, and no promise of a deploy", async () => {
    bff.put = { name: "EXAMPLE_KEY", workerSync: { status: "failed" } };
    await mount();
    await saveSecret("EXAMPLE_KEY");
    await waitFor(() =>
      expect(toasts()).toEqual([
        "warning: Secret saved, but it didn't reach the Cloudflare worker. Save it again to retry.",
      ]),
    );
    expect(body().queryByText("Secrets waiting for a code deploy")).toBeNull();
  });

  test("pending a deploy: says a code deploy applies it and offers the redeploy", async () => {
    // A changed value: the worker already binds the name, so the list reads
    // it as synced and only the save answer knows it is waiting.
    bff.secrets = [{ name: "EXAMPLE_KEY", workerSync: "synced" }];
    bff.put = {
      name: "EXAMPLE_KEY",
      workerSync: { status: "failed", pendingDeploy: true },
    };
    await mount();
    await saveSecret("EXAMPLE_KEY");

    await waitFor(() =>
      expect(toasts()).toEqual([
        "info: Secret saved. It reaches the Cloudflare worker on the next production code deploy.",
      ]),
    );
    const notice = body().getByRole("alert");
    expect(notice).toHaveTextContent("Secrets waiting for a code deploy");
    expect(notice).toHaveTextContent("Waiting: EXAMPLE_KEY.");
    expect(notice).toHaveTextContent(
      "Publishing content does not count as a code deploy.",
    );

    // The redeploy is the deployments section's own: same confirmation, same
    // call. Once queued, the wait is over and the list is read again.
    const readsBefore = bff.listReads;
    await act(async () =>
      fireEvent.click(within(notice).getByRole("button", { name: "Redeploy" })),
    );
    expect(bff.deploys).toEqual([]);
    await act(async () =>
      fireEvent.click(body().getByRole("button", { name: "Deploy" })),
    );
    await waitFor(() => expect(bff.deploys).toEqual([{ mode: "current" }]));
    await waitFor(() => expect(bff.listReads).toBeGreaterThan(readsBefore));
    await waitFor(() => expect(body().queryByRole("alert")).toBeNull());
    expect(toasts()).toContain("success: Deployment queued");
  });

  test("the wait belongs to its site: another site in the same tab does not show it", async () => {
    bff.put = {
      name: "EXAMPLE_KEY",
      workerSync: { status: "failed", pendingDeploy: true },
    };
    const { showSite } = await mount();
    await saveSecret("EXAMPLE_KEY");
    await waitFor(() => expect(body().getByRole("alert")).toBeDefined());

    showSite(OTHER_SITE);
    await waitFor(() => expect(body().queryByRole("alert")).toBeNull());
    showSite(SITE);
    await waitFor(() =>
      expect(body().getByRole("alert")).toHaveTextContent(
        "Waiting: EXAMPLE_KEY.",
      ),
    );
  });

  test("a later save that reaches the worker clears the wait", async () => {
    bff.put = {
      name: "EXAMPLE_KEY",
      workerSync: { status: "failed", pendingDeploy: true },
    };
    await mount();
    await saveSecret("EXAMPLE_KEY");
    await waitFor(() => expect(body().getByRole("alert")).toBeDefined());

    bff.put = { name: "EXAMPLE_KEY", workerSync: { status: "pushed" } };
    bff.secrets = [{ name: "EXAMPLE_KEY", workerSync: "synced" }];
    await saveSecret("EXAMPLE_KEY");
    await waitFor(() => expect(body().queryByRole("alert")).toBeNull());
  });
});

describe("a secret the list reports as not on the worker", () => {
  test("gets the general advice and the same redeploy, with no promise", async () => {
    bff.secrets = [
      { name: "ON_WORKER", workerSync: "synced" },
      { name: "OUT_OF_WORKER", workerSync: "missing" },
    ];
    await mount();

    const notice = await waitFor(() => body().getByRole("alert"));
    expect(notice).toHaveTextContent("Secrets not on the Cloudflare worker");
    expect(notice).toHaveTextContent(
      "Redeploy production; if one is still out after the deploy finishes, save it again.",
    );
    expect(notice).not.toHaveTextContent("Waiting:");
    expect(body().getByText("Not on worker")).toBeDefined();

    await act(async () =>
      fireEvent.click(within(notice).getByRole("button", { name: "Redeploy" })),
    );
    await act(async () =>
      fireEvent.click(body().getByRole("button", { name: "Deploy" })),
    );
    await waitFor(() => expect(bff.deploys).toEqual([{ mode: "current" }]));
    // Still out until the build finishes: the notice stays.
    expect(body().getByRole("alert")).toHaveTextContent(
      "Secrets not on the Cloudflare worker",
    );
  });
});

describe("deleting a secret", () => {
  async function deleteSecret() {
    const trash = await waitFor(() =>
      body().getByRole("button", { name: "Delete secret" }),
    );
    await act(async () => fireEvent.click(trash));
    const confirm = body()
      .getAllByRole("button", { name: "Delete secret" })
      .at(-1)!;
    await act(async () => fireEvent.click(confirm));
  }

  test("removed everywhere: a plain success", async () => {
    bff.secrets = [{ name: "EXAMPLE_KEY", workerSync: "synced" }];
    await mount();
    await deleteSecret();
    await waitFor(() => expect(toasts()).toEqual(["success: Secret deleted"]));
    expect(bff.deletes).toEqual(["/secrets/EXAMPLE_KEY?scope=runtime"]);
  });

  test("the worker kept it: says so, with what to do", async () => {
    bff.secrets = [{ name: "EXAMPLE_KEY", workerSync: "synced" }];
    bff.del = {
      name: "EXAMPLE_KEY",
      deleted: true,
      workerSync: { status: "failed" },
    };
    await mount();
    await deleteSecret();
    await waitFor(() =>
      expect(toasts()).toEqual([
        "warning: Secret removed from Studio, but the Cloudflare worker still has it. Redeploy production, then delete it again.",
      ]),
    );
  });
});
