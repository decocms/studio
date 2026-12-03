import { deflateSync } from "node:zlib";
import { expect, test } from "@playwright/experimental-ct-react";
import { ChannelsConnectHarness } from "../harness/channels-connect-harness";

/** Set to a directory to keep a PNG of each step (PR evidence, never committed). */
const SHOTS = process.env.CT_SHOTS_DIR;

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  let crc = 0xffffffff;
  for (const byte of body) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4);
  return out;
}

/** A square of black and white cells: stands in for a QR, encodes nothing. */
function placeholderQr(cells = 25, scale = 8): string {
  const size = cells * scale;
  const rows = Buffer.alloc((size + 1) * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cx = Math.floor(x / scale);
      const cy = Math.floor(y / scale);
      const dark = (cx * 7 + cy * 13 + ((cx * cy) % 5)) % 3 === 0;
      rows[y * (size + 1) + 1 + x] = dark ? 0 : 255;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.writeUInt8(8, 8); // bit depth; the rest (grayscale, no interlace) is 0
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

const pairing = {
  state: "pairing",
  reason: null,
  qr_data_url: placeholderQr(),
  code: "ABCD1234",
  code_error: null,
  message: null,
  targets: null,
};

const targets = [
  { name: "Example group", size: 12 },
  { name: "Example support", size: 48 },
  { name: "Example launch", size: 7 },
  { name: "Example partners", size: 23 },
  { name: "Example blocked group", size: 5, blocked: true },
].map((g, i) => ({
  id: `${i + 1}@g.us`,
  name: g.name,
  size: g.size,
  selected: false,
  blocked: g.blocked ?? false,
  last_activity_at: null,
}));

test("pairs a WhatsApp number: phone, code and QR, groups, connected", async ({
  mount,
  page,
}) => {
  let linked = false;
  const sent: { tool: string; input: Record<string, unknown> }[] = [];
  await page.route("**/api/org_example/tools/*", async (route) => {
    const tool = route.request().url().split("/").pop() ?? "";
    const input = route.request().postDataJSON() as Record<string, unknown>;
    sent.push({ tool, input });
    const answers: Record<string, unknown> = {
      CHANNELS_CONNECT_START: {
        setup_token: "setup-token-example",
        expires_at: "2030-01-01T00:00:00.000Z",
        status: pairing,
      },
      CHANNELS_CONNECT_STATUS: {
        status: linked
          ? {
              ...pairing,
              state: "connected",
              qr_data_url: null,
              code: null,
              targets,
            }
          : { ...pairing, code: null },
      },
      CHANNELS_CONNECT_SELECT: {
        connection: {
          id: "chan_example",
          source: "whatsapp",
          external_id: "n_example",
          name: "Example line",
          kind: "indexer",
          created_by: "user_example",
          created_at: "2030-01-01T00:00:00.000Z",
          updated_at: "2030-01-01T00:00:00.000Z",
          last_event_at: null,
        },
        saved: 2,
      },
    };
    if (!(tool in answers)) return route.fulfill({ status: 404, json: {} });
    await route.fulfill({ json: answers[tool] });
  });

  const component = await mount(<ChannelsConnectHarness />);
  const dialog = page.getByRole("dialog");
  const shot = async (name: string) => {
    if (!SHOTS) return;
    // Let the dialog, checkbox and toast transitions finish.
    await page.waitForTimeout(700);
    await page.screenshot({ path: `${SHOTS}/${name}.png` });
  };

  // 1. The phone number; the account id stays one click away.
  const phone = dialog.getByLabel("Phone number");
  await expect(phone).toBeVisible();
  await expect(dialog.getByText("Enter an account id instead")).toBeVisible();
  await expect(dialog.getByLabel("Account id")).toHaveCount(0);
  await phone.fill("+55 11 99999-9999");
  await shot("1-phone");
  await dialog.getByRole("button", { name: "Get pairing code" }).click();

  // 2. The code and the QR; the other sources are out of the way.
  await expect(dialog.getByText("ABCD-1234")).toBeVisible();
  await expect(
    dialog.getByRole("img", { name: "WhatsApp pairing QR code" }),
  ).toBeVisible();
  await expect(dialog.getByText("Discord")).toHaveCount(0);
  expect(sent[0]).toEqual({
    tool: "CHANNELS_CONNECT_START",
    input: { source: "whatsapp", handle: "+55 11 99999-9999" },
  });
  await shot("2-code-and-qr");

  // 3. The phone confirms: the next poll brings the number's groups.
  linked = true;
  await expect(dialog.getByText("Groups to bring in")).toBeVisible({
    timeout: 10_000,
  });
  const connect = dialog.getByRole("button", { name: "Connect" });
  await expect(connect).toBeDisabled();
  await expect(
    dialog.getByRole("checkbox", { name: /Example blocked group/ }),
  ).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /Example group/ }).check();
  await dialog.getByRole("checkbox", { name: /Example support/ }).check();
  await expect(dialog.getByText("2 selected")).toBeVisible();
  await dialog.getByLabel("Name (optional)").fill("Example line");
  await shot("3-groups");
  await connect.click();

  // 4. Connected: the dialog closes and says so.
  await expect(page.getByText("Example line is connected")).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(component.getByTestId("dialog-open")).toHaveText("closed");
  expect(sent.at(-1)).toEqual({
    tool: "CHANNELS_CONNECT_SELECT",
    input: {
      setup_token: "setup-token-example",
      target_ids: ["1@g.us", "2@g.us"],
      name: "Example line",
    },
  });
  await shot("4-connected");
});

test("typing an account id is still there for WhatsApp", async ({
  mount,
  page,
}) => {
  await mount(<ChannelsConnectHarness />);
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Enter an account id instead").click();
  await expect(dialog.getByLabel("Account id")).toBeVisible();
  await expect(dialog.getByLabel("Phone number")).toHaveCount(0);
  await dialog.getByText("Pair a WhatsApp number instead").click();
  await expect(dialog.getByLabel("Phone number")).toBeVisible();
});
