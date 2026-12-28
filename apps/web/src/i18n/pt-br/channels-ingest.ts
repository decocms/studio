import type { channelsIngest as channelsIngestEn } from "../en/channels-ingest.ts";

export const channelsIngest = {
  "channelsIngest.title": "O que esta conexão ingere",
  "channelsIngest.description":
    "As conversas de que esta conta participa. As marcadas entram nesta organização.",
  "channelsIngest.refresh": "Atualizar",
  "channelsIngest.refreshing": "Atualizando…",
  "channelsIngest.refreshHint": "Pedir a lista atual ao {channel}",
  "channelsIngest.search": "Buscar conversas",
  "channelsIngest.show.all": "Todas",
  "channelsIngest.show.ticked": "Marcadas",
  "channelsIngest.show.external": "Com membros externos",
  "channelsIngest.tickShown": "Marcar todas as conversas exibidas",
  "channelsIngest.tickedCount": "{ticked} de {total} marcadas",
  "channelsIngest.noMatch": "Nenhuma conversa corresponde.",
  "channelsIngest.showMore": "Mostrar mais {count}",
  "channelsIngest.empty":
    "Nada para escolher ainda. A conta lista só as conversas de que é membro.",
  "channelsIngest.emptySlack":
    "Nada para escolher ainda. O bot lista só as conversas em que foi adicionado (/invite no bot).",
  "channelsIngest.unreadable": "A resposta do canal não foi entendida.",
  "channelsIngest.kind.space": "Espaço",
  "channelsIngest.kind.channel": "Canal",
  "channelsIngest.kind.private": "Canal privado",
  "channelsIngest.kind.group": "Conversa em grupo",
  "channelsIngest.kind.meeting": "Chat de reunião",
  "channelsIngest.kind.dm": "DM",
  "channelsIngest.kind.voice": "Canal de voz",
  "channelsIngest.kind.announcement": "Anúncios",
  "channelsIngest.kind.forum": "Fórum",
  "channelsIngest.kinds.space": "Espaços",
  "channelsIngest.kinds.channel": "Canais públicos",
  "channelsIngest.kinds.private": "Canais privados",
  "channelsIngest.kinds.group": "Conversas em grupo",
  "channelsIngest.kinds.meeting": "Chats de reunião",
  "channelsIngest.kinds.dm": "DMs",
  "channelsIngest.kinds.voice": "Canais de voz",
  "channelsIngest.kinds.announcement": "Canais de anúncios",
  "channelsIngest.kinds.forum": "Fóruns",
  "channelsIngest.members": "{count} membros",
  "channelsIngest.lastActive": "ativa {time}",
  "channelsIngest.indexedElsewhere": "Já indexada por outra conexão",
  "channelsIngest.external": "{count} externos",
  "channelsIngest.noHistory": "Sem acesso ao histórico",
  "channelsIngest.pending": "{added} a marcar, {removed} a desmarcar",
  "channelsIngest.stopWarning":
    "Conversas desmarcadas deixam de ser ingeridas. O que já foi guardado continua.",
  "channelsIngest.discard": "Descartar",
  "channelsIngest.save": "Salvar",
  "channelsIngest.saving": "Salvando…",
  "channelsIngest.saved": "Salvo: {count} marcadas",
  "channelsIngest.backfillStartedOne": "Lendo os últimos 90 dias do novo board",
  "channelsIngest.backfillStarted":
    "Lendo os últimos 90 dias de {count} novos boards",
  "channelsIngest.jira.title": "Boards",
  "channelsIngest.jira.description":
    "Os boards que a conta deste site enxerga. Os marcados são trazidos para esta organização.",
  "channelsIngest.jira.search": "Buscar boards",
  "channelsIngest.jira.empty": "Esta conta não enxerga nenhum board.",
  "channelsIngest.privateNote":
    "DMs e conversas em grupo marcadas ficam guardadas nesta organização, onde todos que podem ler canais conseguem lê-las.",
  "channelsIngest.owner.locked":
    "Só {name}, que conectou esta conta, pode mudar o que ela ingere. Você pode ver o que ela ingere agora.",
  "channelsIngest.owner.unknown":
    "Só quem conectou esta conta pode mudar o que ela ingere. O Studio ainda não sabe quem foi: confira de novo em um minuto.",
  "channelsIngest.owner.you":
    "Você conectou esta conta, então só você escolhe o que ela ingere.",
  "channelsIngest.autoTick.title": "Marcar conversas novas automaticamente",
  "channelsIngest.autoTick.description":
    "Os tipos que esta conta marca sozinha na primeira vez que os vê. O Studio não consegue ler a configuração atual: aplicar a substitui exatamente pelo que estiver marcado aqui.",
  "channelsIngest.autoTick.apply": "Aplicar",
  "channelsIngest.autoTick.done": "Marcação automática atualizada",
  "channelsIngest.autoTick.now": "Marcadas automaticamente agora: {kinds}",
  "channelsIngest.autoTick.nowNone":
    "Nada é marcado automaticamente agora: conversas novas esperam ser marcadas aqui.",
} satisfies Record<keyof typeof channelsIngestEn, string>;
