import type { siteTokens as enSiteTokens } from "../en/site-tokens.ts";

export const siteTokens = {
  "siteTokens.title": "Tokens do site",
  "siteTokens.description":
    "O seu site passa o ID do site e um token para createCMS({ site, token }) para enviar telemetria. Mantenha o token no servidor.",
  "siteTokens.siteId": "ID do site",
  "siteTokens.siteIdDescription":
    "O ID do site não pode mudar: caminhos de CDN, tokens e URLs de assets usam ele.",
  "siteTokens.copySiteId": "Copiar ID do site",
  "siteTokens.siteIdCopied": "ID do site copiado para a área de transferência",
  "siteTokens.issue": "Emitir token",
  "siteTokens.issuedAgo": "Emitido {when}",
  "siteTokens.createdTitle": "Copie o token do site",
  "siteTokens.createdDescription":
    "Ele só é mostrado agora. Guarde-o como um segredo de servidor do seu site.",
  "siteTokens.copy": "Copiar token do site",
  "siteTokens.copied": "Token do site copiado para a área de transferência",
  "siteTokens.done": "Concluir",
  "siteTokens.connectMonitor": "Conectar ao Monitor",
  "siteTokens.connectMonitorDescription":
    "Envie os logs, métricas e traces deste site para o Monitor. Apenas sites no Cloudflare Workers.",
  "siteTokens.connectMonitorConfirmTitle": "Conectar este site ao Monitor?",
  "siteTokens.connectMonitorConfirmDescription":
    "O Studio emite um novo token do site, guarda-o como o segredo DECO_OTEL_AUTH_TOKEN do site, aponta a telemetria do site para o Studio e faz um novo deploy do commit atual. A telemetria pode ser recusada até o deploy terminar.",
  "siteTokens.connectMonitorConfirm": "Conectar e fazer deploy",
  "siteTokens.cancel": "Cancelar",
  "siteTokens.connectMonitorRedeploying":
    "Conectado ao Monitor. O site está fazendo um novo deploy.",
  "siteTokens.connectMonitorLive": "Conectado ao Monitor.",
} satisfies Record<keyof typeof enSiteTokens, string>;
