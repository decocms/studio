import type { user as userEn } from "../en/user.ts";

export const user = {
  "user.user.unknownUser": "Usuário desconhecido",
  "user.botBadge.label": "Bot",
  "user.botBadge.title": "Conta de bot",
} satisfies Record<keyof typeof userEn, string>;
