import { setupComponentTest } from "../../../../test/setup";
setupComponentTest();
import { describe, expect, it } from "bun:test";
import { render as renderBare } from "@testing-library/react";
import "@testing-library/jest-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ReactNode } from "react";
import type { CompanionCardModel } from "../companions-core.ts";
import { ShopifyConfigForm } from "./shopify-config-form.tsx";

// useT() reads the language preference through TanStack Query.
function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: 0 } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const card = (
  configurationState: CompanionCardModel["configurationState"],
  hasConnectionToken = false,
): CompanionCardModel => ({
  fieldKey: "SHOPIFY",
  bindingType: "shopify",
  registryItem: { id: "deco/shopify" },
  title: "Shopify",
  icon: null,
  headline: null,
  area: null,
  bullets: [],
  satisfied: true,
  configured: true,
  required: false,
  candidateConnectionId: null,
  linkedConnectionId: "conn_shopify",
  configurationState,
  hasConnectionToken,
  boundVia: "oauth",
  boundResource: null,
  connectedDetail: null,
});

// Never called: nothing here submits the form.
const inertClient = {} as Client;

const renderForm = (model: CompanionCardModel) =>
  renderBare(
    <ShopifyConfigForm
      card={model}
      connectionId="conn_shopify"
      companionClient={inertClient}
      selfClient={inertClient}
      org={{ id: "org_1", slug: "org-1" }}
      onDone={() => {}}
    />,
    { wrapper },
  );

describe("ShopifyConfigForm", () => {
  it("asks for the store, a token, and the app's client credentials", () => {
    const { getByLabelText } = renderForm(card(null));

    expect(getByLabelText("Store domain")).toHaveValue("");
    expect(getByLabelText("Admin API access token")).toHaveValue("");
    expect(getByLabelText("Client ID")).toHaveValue("");
    expect(getByLabelText("Client secret")).toHaveValue("");
    expect(getByLabelText("Client secret")).toHaveAttribute("type", "password");
  });

  it("opens an edit with the Client ID and never with a stored secret", () => {
    const { container, getByLabelText } = renderForm(
      card(
        {
          storeDomain: "store.example.com",
          clientId: "client-id",
          // As a server that didn't mask it would send it.
          clientSecret: "stored-client-secret",
        },
        true,
      ),
    );

    expect(getByLabelText("Store domain")).toHaveValue("store.example.com");
    expect(getByLabelText("Client ID")).toHaveValue("client-id");
    expect(getByLabelText("Admin API access token")).toHaveValue("");
    const secret = getByLabelText("Client secret");
    expect(secret).toHaveValue("");
    expect(secret).toHaveAttribute(
      "placeholder",
      "Leave blank to keep the saved secret",
    );
    expect(container.innerHTML).not.toContain("stored-client-secret");
  });
});
