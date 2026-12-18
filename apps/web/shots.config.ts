import { devices } from "@playwright/experimental-ct-react";
import base from "./playwright-ct.config.ts";

export default {
  ...base,
  testMatch: "**/chat-panel-shots.ct.tsx",
  reporter: "line",
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: { executablePath: "/usr/bin/chromium" },
      },
    },
  ],
};
