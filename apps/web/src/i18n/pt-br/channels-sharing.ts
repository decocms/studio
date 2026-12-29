import type { channelsSharing as channelsSharingEn } from "../en/channels-sharing.ts";

export const channelsSharing = {
  "channelsSharing.title": "Rótulos e compartilhamento",
  "channelsSharing.visibility": "Visibilidade",
  "channelsSharing.internal": "Interna",
  "channelsSharing.external": "Externa",
  "channelsSharing.internalHint": "Só esta organização lê.",
  "channelsSharing.internalByDefault":
    "Ninguém escolheu isso, então uma regra de rótulo pode compartilhar a conversa. Aperte Interna para mantê-la interna.",
  "channelsSharing.externalHint":
    "Chaves de compartilhamento de um dos rótulos dela também leem.",
  "channelsSharing.externalByRuleHint":
    "Uma regra de rótulo compartilha: chaves de compartilhamento do rótulo da regra também leem.",
  "channelsSharing.shareAllLabels": "Compartilhar pelos outros rótulos também",
  "channelsSharing.externalNoLabels":
    "Externa, mas sem rótulo nenhuma chave de compartilhamento lê.",
  "channelsSharing.internalWithLabels":
    "Os rótulos não têm efeito enquanto ela for interna.",
  "channelsSharing.labels": "Rótulos",
  "channelsSharing.noLabels": "Sem rótulos",
  "channelsSharing.addLabel": "Adicionar rótulo",
  "channelsSharing.removeLabel": "Remover {label}",
  "channelsSharing.searchLabels": "Buscar rótulos",
  "channelsSharing.noLabelsMatch": "Nenhum rótulo encontrado",
  "channelsSharing.noLabelsYet": "Esta organização ainda não tem rótulos.",
  "channelsSharing.manageLabels": "Gerenciar rótulos",
  "channelsSharing.keptBySource":
    "Mantido pela origem do canal ou por uma regra de rótulo. Mude lá: removido aqui, ele volta.",
  "channelsSharing.needShare":
    'Você precisa da permissão "Share channels" para alterar isto.',
  "channelsSharing.readBy": "Chaves que leem",
  "channelsSharing.readByNone":
    "Nenhuma chave de compartilhamento lê esta conversa.",
  "channelsSharing.panel": "Compartilhamento",
  "channelsSharing.closePanel": "Fechar",
  "channelsSharing.saved": "Salvo",
  "channelsSharing.filter": "Filtrar",
  "channelsSharing.filterAll": "Todas",
  "channelsSharing.clearFilters": "Limpar filtros",
  "channelsSharing.noConversationsFiltered":
    "Nenhuma conversa corresponde a estes filtros",
  "channelsSharing.select": "Selecionar conversas",
  "channelsSharing.selectAll": "Selecionar todas as carregadas",
  "channelsSharing.selectRow": "Selecionar {name}",
  "channelsSharing.selected": "{count} selecionadas",
  "channelsSharing.selectedOne": "1 selecionada",
  "channelsSharing.cancelSelection": "Cancelar",
  "channelsSharing.makeExternal": "Tornar externas",
  "channelsSharing.makeInternal": "Tornar internas",
  "channelsSharing.bulkLabels": "Rótulos",
  "channelsSharing.bulkApply": "Aplicar a {count}",
  "channelsSharing.bulkDone": "{count} conversas atualizadas",
  "channelsSharing.bulkDoneOne": "1 conversa atualizada",
  "channelsSharing.bulkFailed":
    "{failed} de {count} não puderam ser atualizadas: {error}",
  "channelsSharing.bulkKept":
    "{count} rótulos mantidos pela origem ou por uma regra ficaram onde estavam.",
  "channelsSharing.moreLabels": "+{count}",
  "channelsSharing.labelsTitle": "Rótulos",
  "channelsSharing.labelsDescription":
    "Um rótulo é uma chave com um valor, como account: acme. Uma chave de compartilhamento lê as conversas externas que têm um dos valores de rótulo dela.",
  "channelsSharing.labelsEmpty":
    "Nenhum rótulo ainda. Crie uma chave e depois os valores dela.",
  "channelsSharing.labelsReadOnly":
    'Você precisa da permissão "Manage channels" para criar ou excluir rótulos.',
  "channelsSharing.newKey": "Nova chave",
  "channelsSharing.keyPlaceholder": "Chave, como account",
  "channelsSharing.valuePlaceholder": "Primeiro valor (opcional)",
  "channelsSharing.addValuePlaceholder": "Novo valor",
  "channelsSharing.add": "Adicionar",
  "channelsSharing.valuesCount": "{count} valores",
  "channelsSharing.valuesCountOne": "1 valor",
  "channelsSharing.deleteKey": "Excluir chave",
  "channelsSharing.deleteValue": "Excluir {label}",
  "channelsSharing.deleteKeyTitle":
    "Excluir a chave {key} e seus {count} valores?",
  "channelsSharing.deleteValueTitle": "Excluir o rótulo {label}?",
  "channelsSharing.deleteConsequence":
    "Todas as conversas perdem o rótulo, e as chaves de compartilhamento deixam de ler por ele. Não dá para desfazer: um rótulo criado de novo com o mesmo nome é um rótulo novo, e as chaves feitas para o antigo não leem por ele. As regras que dão esse rótulo são excluídas. Se a origem do canal ainda enviar o rótulo, ele volta desse jeito.",
  "channelsSharing.deleteAffectsKeys": "Chaves que leem por ele: {names}.",
  "channelsSharing.delete": "Excluir",
  "channelsSharing.cancel": "Cancelar",
  "channelsSharing.labelDeleted": "Rótulo excluído",
  "channelsSharing.rules.title": "Regras de rótulo",
  "channelsSharing.rules.description":
    "Rotule e compartilhe conversas por quem participa delas. Quem tem uma chave de compartilhamento do rótulo lê a conversa inteira. Funciona nos canais que informam os participantes.",
  "channelsSharing.rules.empty": "Nenhuma regra ainda.",
  "channelsSharing.rules.new": "Nova regra",
  "channelsSharing.rules.edit": "Editar a regra de {value}",
  "channelsSharing.rules.delete": "Excluir a regra de {value}",
  "channelsSharing.rules.editTitle": "Editar regra",
  "channelsSharing.rules.formDescription":
    "Vale para as conversas novas e para as que já estão aqui, agora ou quando o canal informar quem participa. Conversas marcadas como internas à mão continuam internas, mas uma marcada antes de existirem regras de rótulo pode não ser reconhecida.",
  "channelsSharing.rules.participant": "Quando alguém que participa tem",
  "channelsSharing.rules.domain": "Um e-mail do domínio",
  "channelsSharing.rules.email": "O e-mail",
  "channelsSharing.rules.domainHint":
    "Exatamente este domínio: um subdomínio precisa da própria regra.",
  "channelsSharing.rules.label": "Dar o rótulo e compartilhar",
  "channelsSharing.rules.pickLabel": "Escolha um rótulo",
  "channelsSharing.rules.save": "Salvar regra",
  "channelsSharing.rules.confirmOne":
    "Isso compartilha 1 conversa que já está aqui com quem tem uma chave de compartilhamento do rótulo:",
  "channelsSharing.rules.confirm":
    "Isso compartilha {count} conversas que já estão aqui com quem tem uma chave de compartilhamento do rótulo:",
  "channelsSharing.rules.more": "e mais {count}",
  "channelsSharing.rules.trust":
    "Confiar nos participantes que este canal informa",
  "channelsSharing.rules.trustHint":
    "As regras só funcionam com isto ligado. O Studio não confere quem participa: vale quem o canal informar, e em alguns canais qualquer um pode adicionar uma pessoa. Ligue só se a origem verifica os participantes. Uma conversa que o canal informar depois é compartilhada sem perguntar.",
  "channelsSharing.rules.untrusted":
    "Estas regras não compartilham nada enquanto isto estiver desligado.",
  "channelsSharing.rules.trustTitle": "Compartilhar estas conversas?",
  "channelsSharing.rules.trustAndShare": "Compartilhar e ligar",
  "channelsSharing.rules.shares": "Últimas conversas compartilhadas por regras",
  "channelsSharing.rules.share": "{label}, pela regra de {rule}, {when}",
  "channelsSharing.rules.emailHint":
    "Exatamente este endereço: ana+trabalho@example.com é outro.",
  "channelsSharing.rules.saveAndShare": "Compartilhar e salvar",
  "channelsSharing.rules.saving": "Salvando…",
  "channelsSharing.rules.saved": "Regra salva",
  "channelsSharing.rules.deleted": "Regra excluída",
  "channelsSharing.rules.deleteTitle": "Excluir a regra de {value}?",
  "channelsSharing.rules.deleteConsequence":
    "As conversas que têm {label} só por causa desta regra perdem o rótulo, e as chaves de compartilhamento deixam de ler essas conversas. Rótulos e visibilidade definidos à mão ficam.",
  "channelsSharing.keysTitle": "Chaves de compartilhamento",
  "channelsSharing.keysDescription":
    "Uma chave de compartilhamento permite que outra organização leia as conversas externas que têm um dos rótulos dela, e nada mais. Com envio ligado, ela também publica nessas conversas.",
  "channelsSharing.keysOwnOnly":
    "Aqui aparecem todas as chaves de compartilhamento da organização, não importa quem criou. Quem tem permissão para compartilhar canais pode revogá-las.",
  "channelsSharing.keysEmpty":
    "Esta organização ainda não tem chaves de compartilhamento.",
  "channelsSharing.keysNeedShare":
    'Você precisa da permissão "Share channels" para ver e criar chaves de compartilhamento.',
  "channelsSharing.newShareKey": "Nova chave de compartilhamento",
  "channelsSharing.readOnly": "Somente leitura",
  "channelsSharing.readAndSend": "Leitura e envio",
  "channelsSharing.events": "Dispara automações",
  "channelsSharing.readsNothing":
    "Não lê nada: os rótulos dela foram excluídos",
  "channelsSharing.deletedLabel": "Rótulo excluído",
  "channelsSharing.neverExpires": "Não expira",
  "channelsSharing.expires": "Expira {time}",
  "channelsSharing.expired": "Expirou {time}",
  "channelsSharing.createdBy": "Criada por {name}",
  "channelsSharing.unknownMember": "um membro desconhecido",
  "channelsSharing.revoke": "Revogar",
  "channelsSharing.revokeTitle": "Revogar a chave {name}?",
  "channelsSharing.revokeDescription":
    "Ela para de ler e de enviar na hora. Quem a usa perde o acesso, e não dá para restaurar.",
  "channelsSharing.revoked": "Chave revogada",
  "channelsSharing.form.title": "Nova chave de compartilhamento",
  "channelsSharing.form.description":
    "Outra organização a usa para ler as conversas externas que têm um dos rótulos que você escolher.",
  "channelsSharing.form.name": "Nome",
  "channelsSharing.form.namePlaceholder": "Para quem é",
  "channelsSharing.form.labels": "Lê conversas com o rótulo",
  "channelsSharing.form.labelsHint":
    "Basta um dos rótulos escolhidos. Conversas internas nunca são lidas.",
  "channelsSharing.form.noLabels":
    "Crie um rótulo antes: a chave lê por rótulos.",
  "channelsSharing.form.access": "Acesso",
  "channelsSharing.form.readOnlyHint": "Lê conversas e mensagens.",
  "channelsSharing.form.readAndSendHint":
    "Também publica mensagens nessas conversas. Elas saem como o bot do canal, registradas no seu nome.",
  "channelsSharing.form.events": "Disparar as automações dela",
  "channelsSharing.form.eventsHint":
    "Mensagens novas nessas conversas também disparam as automações de mensagens de canal da organização que adicionar a chave.",
  "channelsSharing.form.expiry": "Expira",
  "channelsSharing.form.days": "Em {count} dias",
  "channelsSharing.form.year": "Em 1 ano",
  "channelsSharing.form.never": "Nunca",
  "channelsSharing.form.submit": "Criar chave",
  "channelsSharing.form.submitting": "Criando…",
  "channelsSharing.once.title": "Chave {name} criada",
  "channelsSharing.once.description":
    "Envie a chave e o endereço do Studio para a organização que vai usá-la.",
  "channelsSharing.once.warning":
    "Esta é a única vez que a chave aparece. Fechar esta janela a descarta.",
  "channelsSharing.once.key": "Chave",
  "channelsSharing.once.address": "Endereço do Studio",
  "channelsSharing.once.done": "Concluir",
} satisfies Record<keyof typeof channelsSharingEn, string>;
