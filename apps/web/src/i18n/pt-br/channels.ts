import type { channels as channelsEn } from "../en/channels.ts";

export const channels = {
  "channels.nav": "Canais",
  "channels.connect": "Conectar um canal",
  "channels.addKey": "Adicionar com uma chave",
  "channels.addKey.title": "Adicionar um canal com uma chave",
  "channels.addKey.description":
    "Cole a chave de canal que você recebeu. As conversas dela aparecem aqui.",
  "channels.addKey.key": "Chave do canal",
  "channels.addKey.keyHint":
    "Fica guardada criptografada e não é mostrada de novo. Exclua o canal para removê-la.",
  "channels.addKey.submit": "Adicionar canal",
  "channels.addKey.submitting": "Adicionando…",
  "channels.addKey.addedOne": "Canal adicionado",
  "channels.addKey.added": "{count} canais adicionados",
  "channels.emptyTitle": "Nenhum canal conectado",
  "channels.emptyDescription":
    "Conecte um site do Jira ou um bot do deco.chat, ou adicione um canal com uma chave que você recebeu. As conversas dele aparecem aqui.",
  "channels.emptyDescriptionNoManage":
    'Nada conectado ainda. Conectar um canal exige a permissão "Manage channels": peça a um owner ou admin.',
  "channels.errorTitle": "Não foi possível carregar os canais",
  "channels.notFoundTitle": "Este canal não está aqui",
  "channels.notFoundDescription":
    "Ele pode ter sido apagado, ou o link é de outra organização.",
  "channels.allConnections": "Todos os canais",
  "channels.retry": "Tentar de novo",
  "channels.back": "Voltar",
  "channels.lastEvent": "Último evento {time}",
  "channels.neverEvent": "Nenhum evento ainda",
  "channels.rowMenu": "Ações",
  "channels.rotateToken": "Trocar token",
  "channels.delete": "Apagar",
  "channels.cancel": "Cancelar",
  "channels.form.title": "Conectar um canal",
  "channels.form.description":
    "O worker dele envia as conversas para o Studio com o token que você recebe em seguida.",
  "channels.form.source": "Origem",
  "channels.form.ownWorker": "Tenho meu próprio worker",
  "channels.form.externalId": "Id da conta",
  "channels.form.externalIdHint":
    "A conta na origem: um número de telefone, o id de um bot ou de um workspace.",
  "channels.form.name": "Nome (opcional)",
  "channels.form.submit": "Conectar",
  "channels.form.submitting": "Conectando…",
  "channels.jira.formDescription":
    "O Studio lê o site do Jira com o API token de uma conta Atlassian. Em seguida você recebe o webhook que um admin do Jira registra lá.",
  "channels.jira.siteUrl": "Site do Jira",
  "channels.jira.email": "E-mail da conta Atlassian",
  "channels.jira.apiToken": "API token",
  "channels.jira.apiTokenHint":
    "O Studio lê os boards e as issues que essa conta enxerga.",
  "channels.jira.createToken": "Criar um API token",
  "channels.jira.boardsTitle": "{name} está conectado",
  "channels.jira.boardsDescription":
    "Escolha os boards a trazer. Cada board vira uma conversa, e cada issue uma thread com seus comentários, anexos e mudanças.",
  "channels.jira.backfillTitle": "Backfill",
  "channels.jira.backfillDescription":
    "Leia de novo as issues de um board, até onde você escolher. Um board recém-escolhido já recebe seus últimos 90 dias.",
  "channels.jira.noBoards": "Nenhum board escolhido ainda.",
  "channels.jira.backfillDays": "Até quando",
  "channels.jira.lastDays": "Últimos {days} dias",
  "channels.jira.backfill": "Backfill",
  "channels.jira.backfillStarted":
    "Backfill de {name} iniciado: os últimos {days} dias",
  "channels.jira.webhook.registerTitle": "Registre o webhook de {name}",
  "channels.jira.webhook.registerDescription":
    "Depois que o Jira o chamar, você escolhe os boards a trazer.",
  "channels.jira.webhook.later": "Terminar depois",
  "channels.jira.webhook.title": "Webhook",
  "channels.jira.webhook.description":
    "É por ele que o Jira avisa quando uma issue muda. Sem ele, este canal não é atualizado.",
  "channels.jira.webhook.waiting":
    "Esperando o primeiro evento do Jira. Comentar em qualquer issue envia um.",
  "channels.jira.webhook.check": "Verificar de novo",
  "channels.jira.webhook.url": "URL do webhook",
  "channels.jira.webhook.secret": "Secret",
  "channels.jira.webhook.secretAdmins":
    "Só um owner ou admin desta organização vê o secret.",
  "channels.jira.webhook.step1":
    "No Jira, abra Settings (ícone de engrenagem) → System → WebHooks. Se você não é admin do Jira, envie a URL e o secret a um e volte depois: este passo fica na página da conexão.",
  "channels.jira.webhook.step2":
    "Clique em “Create a WebHook” e cole a URL acima.",
  "channels.jira.webhook.step3": "Cole o secret acima no campo “Secret”.",
  "channels.jira.webhook.step4": "Em Events, marque:",
  "channels.jira.webhook.eventsIssue": "Issue: created, updated, deleted",
  "channels.jira.webhook.eventsComment": "Comment: created, updated, deleted",
  "channels.jira.webhook.eventsAttachment": "Attachment: created, deleted",
  "channels.jira.webhook.step5":
    "Salve. O Studio só aceita entregas assinadas com esse secret.",
  "channels.chat.formDescription":
    "O Studio recebe o que é enviado a um bot do deco.chat e lê as salas dele. Em seguida você recebe a URL de webhook para instalar o bot.",
  "channels.chat.setupTitle": "Bot do deco.chat",
  "channels.chat.setupDescription":
    "Este canal é um bot. Cada sala em que ele está instalado vira uma conversa aqui.",
  "channels.chat.botLabel": "Bot",
  "channels.chat.botSaved": "Salvo · {id}",
  "channels.chat.botNotSaved": "Ainda não salvo",
  "channels.chat.readerLabel": "Leitor",
  "channels.chat.readerOn": "Conectado",
  "channels.chat.readerOff": "Não conectado",
  "channels.chat.webhookUrl": "URL de webhook",
  "channels.chat.step1":
    "No deco.chat, adicione um bot a uma sala e cole a URL de webhook acima.",
  "channels.chat.step2":
    "O deco.chat mostra o id, o token e o segredo de assinatura do bot uma única vez. Cole-os abaixo.",
  "channels.chat.step3":
    "Mencione o bot na sala: a sala aparece aqui com essa mensagem.",
  "channels.chat.replaceTitle": "Trocar as credenciais do bot",
  "channels.chat.replaceDescription":
    "Quando o deco.chat der ao bot um novo token ou segredo de assinatura, salve-os aqui.",
  "channels.chat.botId": "Id do bot",
  "channels.chat.botToken": "Token do bot",
  "channels.chat.signingSecret": "Segredo de assinatura",
  "channels.chat.secretHint":
    "Guardado criptografado e nunca mais mostrado. O segredo tem pelo menos 32 caracteres.",
  "channels.chat.saveBot": "Salvar bot",
  "channels.chat.replaceBot": "Trocar",
  "channels.chat.saving": "Salvando…",
  "channels.chat.botSavedToast": "Bot salvo",
  "channels.chat.readerTitle": "Leitor",
  "channels.chat.readerDescription":
    "O Studio lê cada sala ao vivo, como o leitor a vê no deco.chat. Sem leitor, uma sala mostra só as mensagens enviadas ao bot.",
  "channels.chat.readerConnectedBy": "Conectado por {name} {time}",
  "channels.chat.readerConnectedByName": "Conectado por {name}",
  "channels.chat.readerConnectedAt": "Conectado {time}",
  "channels.chat.readerNone": "Nenhum leitor conectado",
  "channels.chat.readerLinkHint":
    "Entre no deco.chat como a pessoa cujas salas o Studio lê. O link vale por 10 minutos.",
  "channels.chat.readerOpenLink": "Abrir o link de login",
  "channels.chat.connectReader": "Conectar leitor",
  "channels.chat.reconnectReader": "Conectar outro leitor",
  "channels.chat.disconnectReader": "Desconectar leitor",
  "channels.chat.disconnectTitle": "Desconectar o leitor?",
  "channels.chat.disconnectDescription":
    "O Studio esquece o login do leitor no deco.chat. As salas mostram só as mensagens enviadas ao bot até alguém conectar de novo.",
  "channels.chat.readerDisconnected": "Leitor desconectado",
  "channels.chat.repliesTitle": "Respostas",
  "channels.chat.repliesDescription":
    "O agente de uma automação que escuta este canal responde as mensagens enviadas ao bot. As duas opções ficam desligadas até você ligar.",
  "channels.chat.welcomeTitle": "Mensagem de boas-vindas",
  "channels.chat.welcomeDescription":
    "Enviada uma vez na sala quando o bot entra nela, ou na primeira mensagem que ele responde ali.",
  "channels.chat.welcomePlaceholder":
    "Oi! Me mencione ou responda uma mensagem minha que eu respondo na thread.",
  "channels.chat.allowlistTitle": "Responder só a estes domínios de email",
  "channels.chat.allowlistDescription":
    "O bot responde só pessoas cujo email é de um destes domínios.",
  "channels.chat.allowlistModeLabel": "Quem precisa ser destes domínios",
  "channels.chat.allowlistModeRoom": "Todos na sala",
  "channels.chat.allowlistModeRoomDescription":
    "O bot só responde em salas onde todas as pessoas são de um destes domínios. Bots não contam, e o agente de uma pessoa conta como ela.",
  "channels.chat.allowlistModeAuthor": "Quem escreveu a mensagem",
  "channels.chat.allowlistModeAuthorDescription":
    "O bot responde uma mensagem quando quem escreveu é de um destes domínios, não importa quem mais está na sala.",
  "channels.chat.allowlistRoomNoReader":
    "Com mais de 10 domínios, o Studio confere a sala com o login do leitor. Conecte um leitor antes: sem leitor, o bot não responde ninguém.",
  "channels.chat.allowlistRoomHint":
    "O Studio pergunta ao deco.chat com o token do bot (até 10 domínios), ou com o login do leitor quando o deco.chat não responde. Quando nenhum dos dois consegue dizer, o bot não responde e explica na sala, no máximo uma vez por minuto.",
  "channels.chat.allowlistHint":
    "O Studio confere cada autor com o login do leitor no deco.chat, então o leitor precisa estar na sala. Quando não consegue conferir, o bot não responde.",
  "channels.chat.allowlistNoReader":
    "Conecte um leitor antes: o Studio confere cada autor com o login dele. Sem leitor, o bot não responde ninguém.",
  "channels.chat.saveSettings": "Salvar",
  "channels.chat.settingsSaved": "Configurações salvas",
  "channels.token.title": "{name} está conectado",
  "channels.token.rotatedTitle": "Novo token para {name}",
  "channels.token.description":
    "Passe este token e o endereço do Studio ao worker do canal: ele precisa dos dois para enviar o que indexa.",
  "channels.token.once":
    "Esta é a única vez que o token aparece. Fechar esta janela o descarta.",
  "channels.token.token": "Token",
  "channels.token.studioAddress": "Endereço do Studio",
  "channels.token.done": "Pronto",
  "channels.rotate.title": "Trocar o token de {name}?",
  "channels.rotate.description":
    "O token atual para de funcionar na hora. O worker precisa do novo para continuar enviando.",
  "channels.delete.title": "Apagar {name}?",
  "channels.delete.description":
    "Tudo o que foi indexado dele (conversas, pessoas e mensagens) é apagado, e o token para de funcionar.",
  "channels.deleted": "Canal apagado",
  "channels.conversations": "Conversas",
  "channels.searchConversations": "Buscar conversas",
  "channels.noConversations": "Nenhuma conversa ainda",
  "channels.noConversationsMatch": 'Nenhuma conversa com "{query}"',
  "channels.loadMore": "Carregar mais",
  "channels.loadOlder": "Carregar mensagens anteriores",
  "channels.noMessages": "Nenhuma mensagem ainda",
  "channels.notReceiving": "A conta conectada não está recebendo esta conversa",
  "channels.notReceivingSince":
    "A conta conectada parou de receber esta conversa {time}. Ela saiu daqui ou está desconectada, e as mensagens novas não chegam até ela voltar.",
  "channels.status.receiving": "Recebendo · último evento {time}",
  "channels.status.waiting": "Esperando o primeiro evento",
  "channels.status.noBoard": "Nenhum board escolhido ainda",
  "channels.status.failing": "A sincronização está falhando",
  "channels.count.conversations": "Conversas",
  "channels.count.messages": "Mensagens",
  "channels.count.people": "Pessoas",
  "channels.fact.lastEvent": "Último evento",
  "channels.fact.sync": "Sincronizado do hub",
  "channels.fact.created": "Conectado em",
  "channels.fact.kind": "Tipo",
  "channels.sync.upTo": "Até {time}",
  "channels.sync.none": "Não sincronizado",
  "channels.sync.errorTitle": "A última sincronização falhou",
  "channels.ingest.title": "Ingestão",
  "channels.ingest.description":
    "O worker do canal precisa deste endereço e do token dele para enviar os eventos. Perdeu o token? Troque-o pelo menu acima.",
  "channelSkins.today": "Hoje",
  "channelSkins.yesterday": "Ontem",
  "channelSkins.at": "às",
  "channelSkins.deleted": "Mensagem apagada",
  "channelSkins.withheld": "Conteúdo retido",
  "channelSkins.forwarded": "Encaminhada",
  "channelSkins.edited": "Editada",
  "channelSkins.editedParen": "(editado)",
  "channelSkins.thread": "Thread",
  "channelSkins.messagesOne": "1 mensagem",
  "channelSkins.messages": "{count} mensagens",
  "channelSkins.open": "Abrir",
  "channelSkins.repliesOne": "1 resposta",
  "channelSkins.replies": "{count} respostas",
  "channelSkins.viewThread": "Ver thread",
  "channelSkins.lastReply": "Última resposta {time}",
  "channelSkins.threadStarted": "Thread iniciada em {date}",
  "channelSkins.threadStartedEarlier": "Thread iniciada antes",
  "channels.thread.title": "Thread",
  "channels.thread.close": "Fechar thread",
  "channels.thread.rootMissing":
    "A primeira mensagem desta thread não está guardada no Studio.",
  "channelSkins.someone": "alguém",
  "channelSkins.channel": "canal",
  "channelSkins.group": "grupo",
  "channelSkins.unidentified": "Sem identificação",
  "channelSkins.groupEvent": "Evento do grupo",
  "channelSkins.groupEventBy": "{name} · evento do grupo",
  "channelSkins.unsupported": "Mensagem não suportada",
  "channelSkins.media.image": "Imagem",
  "channelSkins.media.video": "Vídeo",
  "channelSkins.media.audio": "Áudio",
  "channelSkins.media.sticker": "Figurinha",
  "channelSkins.media.file": "Arquivo",
} satisfies Record<keyof typeof channelsEn, string>;
