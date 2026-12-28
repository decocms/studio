import type { ingestionConsent as ingestionConsentEn } from "../en/ingestion-consent.ts";

export const ingestionConsent = {
  "ingestionConsent.promptTitle":
    "Permitir que o Studio importe os dados da sua loja?",
  "ingestionConsent.promptBody":
    "Para acompanhar suas vendas e avisar quando caírem, o Studio copia os pedidos da sua loja e os relatórios do Google Analytics usando as conexões que você vinculou. Suas conexões funcionam de qualquer forma. Qualquer pessoa da organização pode mudar isso em Configurações › Geral, e mostramos quem decidiu.",
  "ingestionConsent.allow": "Permitir",
  "ingestionConsent.decline": "Não permitir",
  "ingestionConsent.noticeBody":
    "O Studio importa os pedidos da sua loja e os relatórios do Google Analytics para alimentar o Monitor. Você pode interromper quando quiser.",
  "ingestionConsent.noticeManage": "Gerenciar",
  "ingestionConsent.noticeDismiss": "Dispensar",
  "ingestionConsent.settingsTitle": "Importação de dados",
  "ingestionConsent.switchTitle": "Importar dados da loja para o Monitor",
  "ingestionConsent.undecided": "Ninguém decidiu ainda. Nada é importado.",
  "ingestionConsent.since": "Ligado desde antes do consentimento ser pedido.",
  "ingestionConsent.allowedBy": "Permitido por {name} em {date}",
  "ingestionConsent.stoppedBy": "Desligado por {name} em {date}",
  "ingestionConsent.formerMember": "um ex-membro",
  "ingestionConsent.saveError":
    "Não foi possível salvar a escolha. Tente de novo.",
  "ingestionConsent.stopTitle": "Parar de importar os dados da sua loja?",
  "ingestionConsent.stopBody":
    "O Studio para de copiar novos dados e o Monitor para de alertar. Nada é apagado e suas conexões continuam funcionando. Se você religar, os dados do período desligado não são recuperados.",
  "ingestionConsent.stopCancel": "Continuar importando",
  "ingestionConsent.stopConfirm": "Parar importação",
} satisfies Record<keyof typeof ingestionConsentEn, string>;
