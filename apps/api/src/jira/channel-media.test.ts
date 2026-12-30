import { describe, expect, it } from "bun:test";
import type { ChannelAttachment } from "@/storage/channels";
import { copyJiraMedia } from "./channel-media";

const TARGET = { organizationId: "org_1", connectionId: "chc_1" };
const BOARD = "board:42";
const FILE = "attachment:20001";

/** Copies one file, whose downloads get these statuses in turn. */
async function copy(statuses: number[]) {
  const media = { conversation_id: BOARD, message_id: FILE };
  let attachments: ChannelAttachment[] = [
    {
      name: "screen.png",
      type: "image/png",
      media: { ...media, status: "pending" },
    },
  ];
  let downloads = 0;
  const written: string[] = [];
  const result = await copyJiraMedia(
    {
      channels: {
        listMessageAttachments: async () => [{ id: FILE, attachments }],
        setMessageAttachments: async (_org, _connection, _board, _id, next) => {
          attachments = next;
          return true;
        },
      },
      client: {
        downloadAttachment: async () =>
          new Response("png", { status: statuses[downloads++] }),
      },
      write: async (path) => {
        written.push(path);
      },
    },
    TARGET,
    BOARD,
    [FILE],
  );
  return { result, downloads, written, attachment: attachments[0] };
}

describe("copyJiraMedia", () => {
  it("downloads a file again in place when a download fails", async () => {
    const { downloads, written, attachment } = await copy([503, 429, 200]);
    expect(downloads).toBe(3);
    expect(written).toHaveLength(1);
    expect(attachment).toMatchObject({
      path: written[0],
      media: { status: "copied" },
    });
  });

  it("leaves a file whose downloads all fail, or that Jira refuses, for the next time its message is written", async () => {
    for (const [statuses, tried] of [
      [[503, 503, 503, 200], 3],
      [[404, 200], 1],
    ] as const) {
      const { downloads, attachment } = await copy([...statuses]);
      expect(downloads).toBe(tried);
      expect(attachment?.media).toMatchObject({ status: "pending", tries: 1 });
    }
  });
});
