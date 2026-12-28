import type { home as homeEn } from "../en/home.ts";

export const home = {
  "home.orgHome.connectPill": "Conecte seu agente ao Studio",
  "home.overview.mentioned": "{actor} te mencionou",
  "home.overview.commented": "{actor} comentou",
  "home.overview.someone": "Alguém",
  "home.overview.forYou": "Pra você",
  "home.overview.showAll": "Ver todos",
  "home.overview.showLess": "Ver menos",
  "home.overview.allClearTitle": "Tudo em dia",
  "home.overview.allClearDescription":
    "Quando algo precisar de você, aparece aqui.",
  "home.overview.reasonFailed": "Execução falhou",
  "home.overview.reasonRunning": "Agente trabalhando",
  "home.overview.average": "Média {value}",
  "home.overview.delivered": "Cards entregues",
  "home.overview.agentRuns": "Execuções de agentes",
  "home.overview.agentCost": "Custo de agentes",
  "home.needsYou.reasonAnswer": "Esperando resposta",
  "home.needsYou.reasonReview": "Precisa de revis\u00e3o",
  "home.needsYou.reasonAssigned": "Atribu\u00edda a voc\u00ea",
  "home.comingSoon.badge": "Em breve",
  "home.comingSoon.planHeading": "Metas para os seus agentes perseguirem",
  "home.comingSoon.planDescription":
    "Defina um resultado e como ele é medido. Os agentes transformam isso em tarefas e reportam o progresso.",
  "home.comingSoon.planGoals": "Metas com métrica e alvo",
  "home.comingSoon.planTasks": "Tarefas propostas a partir de cada meta",
  "home.comingSoon.planProgress": "Progresso que se lê de relance",
} satisfies Record<keyof typeof homeEn, string>;
