import type { credits as creditsEn } from "../en/credits.ts";

export const credits = {
  "credits.topUp.starter": "Iniciante",
  "credits.topUp.popular": "Popular",
  "credits.topUp.bestValue": "Melhor custo",
  "credits.topUp.enterCustom": "Inserir valor personalizado",
  "credits.topUp.customPlaceholder": "50",
  "credits.topUp.add": "Adicionar",
  "credits.topUp.opening": "Abrindo...",
  "credits.topUp.failed": "Falha ao recarregar: {message}",
  "credits.invoice.title": "Colocar na minha fatura",
  "credits.invoice.hint": "Sem cartão. Entra na sua próxima fatura da deco.",
  "credits.invoice.fee": "US$ {credit} + taxa de {fee}% = US$ {total}",
  "credits.invoice.confirmBody":
    "US$ {credit} em créditos de IA agora. US$ {total} entra na sua próxima fatura da deco. Sem cartão.",
  "credits.invoice.confirm": "Colocar na fatura",
  "credits.invoice.cancel": "Cancelar",
  "credits.invoice.pending":
    "US$ {total} já está esperando a sua próxima fatura. O que você adicionar agora soma com isso.",
  "credits.invoice.full":
    "Você chegou a US$ 250 esperando a fatura. Dá para adicionar mais depois que ela for cobrada.",
  "credits.invoice.added":
    "US$ {credit} em créditos de IA adicionados. US$ {total} entra na sua próxima fatura.",
  "credits.invoice.failed": "Não deu para adicionar os créditos: {message}",
} satisfies Record<keyof typeof creditsEn, string>;
