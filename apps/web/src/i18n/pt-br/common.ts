import type { common as commonEn } from "../en/common.ts";

export const common = {
  "common.copy": "Copiar",
  "common.copied": "Copiado",
  "common.show": "Mostrar",
  "common.hide": "Ocultar",
  "common.seeAll": "Ver todos os {count} {noun}",
  "common.soon": "Em breve",
  "common.goBack": "Voltar",
  "common.goHome": "Ir para home",
  "common.accountPopover.account": "Conta",
  "common.accountPopover.adminDashboard": "Painel de administração",
  "common.accountPopover.community": "Comunidade",
  "common.accountPopover.copyUserId": "Copiar ID do usuário",
  "common.accountPopover.darkTheme": "Tema escuro",
  "common.accountPopover.defaultAccountLabel": "Conta",
  "common.accountPopover.defaultUserName": "Usuário",
  "common.accountPopover.disableSounds": "Desativar sons",
  "common.accountPopover.enableSounds": "Ativar sons",
  "common.accountPopover.failedToStopImpersonation":
    "Falha ao parar de representar",
  "common.accountPopover.repository": "decocms/studio",
  "common.accountPopover.homepage": "Página inicial",
  "common.accountPopover.impersonating": "Representando",
  "common.accountPopover.lightTheme": "Tema claro",
  "common.accountPopover.preferences": "Preferências",
  "common.accountPopover.privacyPolicy": "Política de privacidade",
  "common.accountPopover.signOut": "Sair",
  "common.accountPopover.stopImpersonation": "Parar de representar",
  "common.accountPopover.systemTheme": "Tema do sistema",
  "common.accountPopover.termsOfUse": "Termos de uso",
  "common.accountPopover.userIdCopied": "ID do usuário copiado",
  "common.archivedOrgScreen.deletedGeneric":
    "Esta organização foi deletada ou não está mais disponível.",
  "common.archivedOrgScreen.deletedWithName":
    "{orgName} foi deletada ou não está mais disponível.",
  "common.archivedOrgScreen.orgUnavailable": "Organização indisponível",
  "common.blockedOrgScreen.goToBilling": "Ir para faturamento",
  "common.blockedOrgScreen.switchOrg": "Trocar de organização",
  "common.authEntry.autoLoginFailed": "Falha no auto-login",
  "common.authEntry.autoLoginFailedWithError": "Falha no auto-login: {error}",
  "common.authEntry.noLoginOptions": "Nenhuma opção de login disponível",
  "common.authEntry.tryRestartingServer": "Tente reiniciar o servidor.",
  "common.capabilityLoadError.description":
    "Algo deu errado ao verificar seu acesso. Isso geralmente é temporário.",
  "common.capabilityLoadError.title":
    "Não foi possível carregar suas permissões",
  "common.capabilityLoadError.tryAgain": "Tentar novamente",
  "common.createOrganizationDialog.cancel": "Cancelar",
  "common.createOrganizationDialog.createButton": "Criar Organização",
  "common.createOrganizationDialog.creating": "Criando...",
  "common.createOrganizationDialog.description":
    "Configure uma nova organização para colaborar com outras pessoas.",
  "common.createOrganizationDialog.failedToCreate":
    "Falha ao criar organização",
  "common.createOrganizationDialog.failedToCreateGeneric":
    "Falha ao criar organização.",
  "common.createOrganizationDialog.invalidSlug":
    "O slug da organização é inválido",
  "common.createOrganizationDialog.nameDescription":
    "O nome da sua empresa ou organização",
  "common.createOrganizationDialog.nameLabel": "Nome da Organização",
  "common.createOrganizationDialog.namePlaceholder": "Acme Inc.",
  "common.createOrganizationDialog.nameRequired":
    "O nome da organização é obrigatório",
  "common.createOrganizationDialog.title": "Criar uma nova organização",
  "common.createOrganizationDialog.urlLabel": "URL da Organização:",
  "common.deleteConnectionDialogs.cancel": "Cancelar",
  "common.deleteConnectionDialogs.delete": "Excluir",
  "common.deleteConnectionDialogs.deleteAnyway": "Excluir Mesmo Assim",
  "common.deleteConnectionDialogs.description":
    "Esta ação não pode ser desfeita. Isso excluirá permanentemente",
  "common.deleteConnectionDialogs.forceDeleteDescription": "A conexão",
  "common.deleteConnectionDialogs.forceDeleteTitle":
    "Conexão Usada por Projetos",
  "common.deleteConnectionDialogs.forceDeleteWarning":
    "Excluir esta conexão a removerá desses projetos, o que pode impactar fluxos de trabalho existentes que dependem deles.",
  "common.deleteConnectionDialogs.isUsedByAgents":
    "está sendo usada pelos seguintes projeto(s):",
  "common.deleteConnectionDialogs.title": "Excluir Conexão?",
  "common.errorBoundary.newVersionAvailable": "Nova versão disponível",
  "common.errorBoundary.newVersionDeployed":
    "Uma nova versão foi implantada. Atualize para continuar.",
  "common.errorBoundary.refresh": "Atualizar",
  "common.errorBoundary.somethingWentWrong": "Algo deu errado",
  "common.errorBoundary.tryAgain": "Tentar novamente",
  "common.errorBoundary.unexpectedError": "Um erro inesperado ocorreu",
  "common.repositoryPicker.description":
    "Escolha uma conta para buscar seus repositórios.",
  "common.repositoryPicker.searchMore":
    "Nenhum resultado nos repositórios carregados. Carregue mais para continuar a busca.",
  "common.repositoryPicker.loadMore": "Carregar mais repositórios",
  "common.repositoryPicker.linkedSection": "Repositórios vinculados",
  "common.repositoryPicker.browseSection": "Navegar por uma conta",
  "common.repositoryPicker.searchPlaceholder": "Buscar repositórios",
  "common.repositoryPicker.searchEmpty": "Nenhum repositório encontrado",
  "common.repositoryPicker.searchFailed": "Não foi possível buscar nesta conta",
  "common.repositoryPicker.linkFailed":
    "Não foi possível vincular o repositório",
  "common.repositoryPicker.createAgentFailed":
    "Não foi possível criar o agente",
  "common.repositoryPicker.agentDescription": "Importado de {path}",
  "common.repositoryPicker.back": "Voltar",
  "common.createSite.entry": "Criar novo site",
  "common.createSite.entryHint": "Comece por um template, no seu GitHub",
  "common.createSite.templateSection": "Escolha um template",
  "common.createSite.templates.storefront.title": "Loja",
  "common.createSite.templates.storefront.description":
    "Loja virtual com páginas de produto, carrinho e CMS",
  "common.createSite.templates.blog.title": "Blog",
  "common.createSite.templates.blog.description":
    "Blog com posts, categorias e CMS",
  "common.createSite.accountSection": "Onde criar",
  "common.createSite.accountHint":
    "O repositório do site é criado nesta conta do GitHub.",
  "common.createSite.noGithubAccount":
    "Conecte uma conta do GitHub para criar um site nela.",
  "common.createSite.nameLabel": "Nome do site",
  "common.createSite.namePlaceholder": "meu-site",
  "common.createSite.nameHint":
    "Letras minúsculas, números e hífens. Cria o repositório privado {path}.",
  "common.createSite.nameInvalid":
    "Use letras minúsculas, números e hífens, começando e terminando com letra ou número.",
  "common.createSite.create": "Criar site",
  "common.createSite.created": "Site {name} criado",
  "common.createSite.agentDescription":
    "Criado a partir do template {template}",
  "common.repositoryPicker.addRepo": "Adicionar repositório",
  "common.repositoryPicker.addedRepo": "Adicionado {name}",
  "common.repositoryPicker.importFromGitHub": "Importar repositório",
  "common.repositoryPicker.importedRepo": "Importado {name}",
  "common.iconPicker.apply": "Aplicar",
  "common.iconPicker.changeColor": "Alterar cor",
  "common.iconPicker.changeIcon": "Alterar ícone",
  "common.iconPicker.failedToReadImage": "Falha ao ler arquivo de imagem",
  "common.iconPicker.filterPlaceholder": "Filtrar...",
  "common.iconPicker.iconsTab": "Ícones",
  "common.iconPicker.imageTooLarge": "A imagem deve ser menor que 2MB",
  "common.iconPicker.noIconsFound": "Nenhum ícone encontrado",
  "common.iconPicker.or": "ou",
  "common.iconPicker.pasteUrlPlaceholder": "Cole a URL da imagem...",
  "common.iconPicker.randomIcon": "Ícone aleatório",
  "common.iconPicker.uploadHint": "Clique para enviar uma imagem (máx 2MB)",
  "common.iconPicker.uploadTab": "Upload",
  "common.loading": "Carregando",
  "common.index.pageNotFound": "Página não encontrada",
  "common.index.pageNotFoundDescription":
    "A página que você está procurando não existe ou foi movida.",
  "common.inviteLink.activeLinkMeta": "{count} entraram · expira {expiresAt}",
  "common.inviteLink.activeLinks": "Links ativos",
  "common.inviteLink.copied": "Link copiado",
  "common.openApp.title": "Abrir no app Dev",
  "common.openApp.description":
    "Estamos abrindo suas alterações no app. Se nada acontecer, toque no botão abaixo.",
  "common.openApp.open": "Abrir no app",
  "common.openApp.install": "Instalar o app Dev",
  "common.openApp.notOpened":
    "O app não abriu? Instale o app Dev e escaneie o QR code de novo.",
  "common.openApp.desktop":
    "Abra esta página no celular que tem o app Dev: escaneie o QR code com a câmera dele.",
  "common.openApp.invalidTitle": "Link inválido",
  "common.openApp.invalidDescription":
    "Não dá para abrir este link. Escaneie de novo o QR code no Studio.",
  "common.inviteLink.copy": "Copiar link",
  "common.inviteLink.create": "Criar link de convite (24h)",
  "common.inviteLink.createFailed": "Não foi possível criar o link de convite",
  "common.inviteLink.created": "Link de convite criado",
  "common.inviteLink.createdAndCopied": "Link de convite copiado",
  "common.inviteLink.creating": "Criando…",
  "common.inviteLink.dialogDescription":
    "Qualquer pessoa com o link pode entrar nas próximas 24 horas, sem convite por e-mail.",
  "common.inviteLink.dialogTitle": "Ou compartilhe um link de convite",
  "common.inviteLink.expiresAt": "Expira {expiresAt}",
  "common.inviteLink.revoke": "Revogar",
  "common.inviteLink.revokeFailed":
    "Não foi possível revogar o link de convite",
  "common.inviteLink.revoked": "Link de convite revogado",
  "common.inviteLinkScreen.failedToJoin":
    "Não foi possível entrar na organização",
  "common.inviteLinkScreen.goHome": "Ir para o início",
  "common.inviteLinkScreen.invalidDescription":
    "Este link de convite expirou ou foi revogado. Peça um novo para quem compartilhou.",
  "common.inviteLinkScreen.invalidTitle": "Link de convite indisponível",
  "common.inviteLinkScreen.joinButton": "Entrar em {orgName}",
  "common.inviteLinkScreen.joinDescription":
    "Você vai entrar como {email} e ir direto para a página compartilhada.",
  "common.inviteLinkScreen.joining": "Entrando…",
  "common.inviteLinkScreen.signInButton": "Entrar para aceitar",
  "common.inviteLinkScreen.signInDescription":
    "Entre ou crie uma conta para participar e abrir a página compartilhada.",
  "common.inviteLinkScreen.title": "Você foi convidado para {orgName}",
  "common.permissionRequestScreen.temporaryEyebrow":
    "Acesso temporário · expira {duration} depois de aprovar",
  "common.permissionRequestScreen.temporaryTitle":
    "Dar acesso temporário a {name}",
  "common.permissionRequestScreen.temporaryConsequence":
    "{name} poderá usar estas permissões por {duration}, até cerca de {until} se você aprovar agora. Depois o acesso acaba sozinho.",
  "common.permissionRequestScreen.roleEyebrow": "Mudança permanente de função",
  "common.permissionRequestScreen.roleTitle":
    "Mudar a função {role} para sempre",
  "common.permissionRequestScreen.roleConsequence":
    "Todo mundo com a função {role}, inclusive {name}, passa a poder usar estas permissões, sem prazo. Para desfazer, edite em Configurações → Funções.",
  "common.permissionRequestScreen.roleAdds": "Entra em {role}",
  "common.permissionRequestScreen.roleHasToday": "{role} já pode",
  "common.permissionRequestScreen.roleHasNothing": "Nada ainda",
  "common.permissionRequestScreen.approveTemporary": "Liberar por {duration}",
  "common.permissionRequestScreen.approveRole": "Adicionar à função {role}",
  "common.permissionRequestScreen.approvedTemporary":
    "Liberado por {name}. A chave vale pelo tempo pedido.",
  "common.permissionRequestScreen.approvedRole":
    "Adicionado à função {role} por {name}.",
  "common.permissionRequestScreen.reason": "Motivo",
  "common.permissionRequestScreen.permissions": "Permissões",
  "common.permissionRequestScreen.onConnection": "Na conexão {id}",
  "common.permissionRequestScreen.allTools":
    "Todas as ferramentas desta conexão, inclusive as que forem adicionadas depois",
  "common.permissionRequestScreen.deny": "Recusar",
  "common.permissionRequestScreen.deciding": "Salvando…",
  "common.permissionRequestScreen.cannotDecide":
    "Você não pode aprovar: precisa ter estas permissões e, para mudar uma função, ser owner ou admin.",
  "common.permissionRequestScreen.cannotDecideOwn":
    "Este pedido é seu. Mande este link para um owner ou admin aprovar: você só aprova o próprio pedido de acesso temporário a permissões que já tem, e se puder criar API keys.",
  "common.permissionRequestScreen.denied": "Recusado por {name}.",
  "common.permissionRequestScreen.expired":
    "Este pedido venceu. Peça um link novo.",
  "common.permissionRequestScreen.approvedToast": "Aprovado",
  "common.permissionRequestScreen.deniedToast": "Recusado",
  "common.permissionRequestScreen.signInTitle": "Alguém está pedindo acesso",
  "common.permissionRequestScreen.signInDescription":
    "Entre para ver quem está pedindo o quê.",
  "common.permissionRequestScreen.signInButton": "Entrar para continuar",
  "common.permissionRequestScreen.invalidTitle": "Pedido indisponível",
  "common.permissionRequestScreen.invalidDescription":
    "Este pedido não existe nesta organização.",
  "common.permissionRequestScreen.notMemberDescription":
    "Você não pode abrir pedidos nesta organização: não é membro, ou sua função não permite.",
  "common.permissionRequestScreen.goHome": "Ir para o início",
  "common.permissionRequestScreen.loadError":
    "Não conseguimos carregar este pedido. Tente de novo.",
  "common.permissionRequestScreen.retry": "Tentar de novo",
  "common.permissionRequestScreen.minutes": "{count} minutos",
  "common.permissionRequestScreen.hour": "1 hora",
  "common.permissionRequestScreen.day": "1 dia",
  "common.permissionRequestScreen.hours": "{count} horas",
  "common.permissionRequestScreen.days": "{count} dias",
  "common.connectScreen.for": "Para {who}",
  "common.connectLink.title": "Conectar {name}",
  "common.connectLink.connect": "Conectar {name}",
  "common.connectLink.connected": "{name} conectado",
  "common.connectLink.connectedNote":
    "Você pode fechar esta página e voltar para a conversa.",
  "common.connectLink.connectedGranted":
    "{bot} já pode usar {name}. Você pode fechar esta página e voltar para a conversa.",
  "common.connectLink.continueWithAccount": "Continuar com esta conta",
  "common.connectLink.connectAnother": "Conectar outra conta",
  "common.connectLink.opening": "Abrindo {name}…",
  "common.connectLink.finishing": "Finalizando…",
  "common.connectLink.tryAgain": "Tentar de novo",
  "common.connectLink.failed": "Não funcionou: {error}",
  "common.connectLink.noToken": "Nenhum token foi recebido.",
  "common.connectLink.notOAuthTitle": "{name} não pode ser conectado aqui",
  "common.connectLink.notOAuth":
    "Esta conexão não usa login OAuth. Configure-a no Studio.",
  "common.connectLink.openInStudio": "Abrir no Studio",
  "common.connectLink.claimNote":
    "Ao conectar, {account} no {channel} também fica vinculado à sua conta.",
  "common.connectLink.signInTitle": "Continuar como {account}",
  "common.connectLink.signInNote":
    "Você vai usar o Studio como {account}, o seu número no {channel}.",
  "common.connectLink.signInReplaces": "Isso encerra a sessão de {email}.",
  "common.connectLink.linkToMe": "Vincular à minha conta ({email})",
  "common.connectLink.signInOwn": "Entrar com a minha conta do Studio",
  "common.connectLink.signInOwnNote":
    "Com a sua conta do Studio, um código no {channel} confirma que o número é seu, e a organização passa a ser sua.",
  "common.connectLink.signedInAs": "Você está conectado como {account}.",
  "common.connectLink.unavailableTitle": "Link indisponível",
  "common.connectLink.unavailable":
    "Este link não aponta para nada que você possa conectar. Peça um novo na conversa.",
  "common.connectLink.expired":
    "Este link expirou ou já foi usado. Peça um novo na conversa.",
  "common.connectLink.expiredSignedOut":
    "Este link expirou ou já foi usado. Peça um novo na conversa, ou entre no Studio se você é membro desta organização.",
  "common.connectLink.signInInstead": "Entrar no Studio",
  "common.connectLink.notMember":
    "Você não é membro da organização deste link.",
  "common.connectLink.chooseRepository": "Escolha um repositório do {name}",
  "common.connectLink.chooseAccount": "Contas",
  "common.connectLink.anotherAccount": "Usar outra conta do {name}",
  "common.connectLink.gitUnavailable":
    "O login com {name} não está configurado neste Studio.",
  "common.connectLink.gitFailed":
    "O {name} não terminou de conectar. Tente de novo.",
  "common.connectWp.title": "Conectar seu site WordPress",
  "common.connectWp.description":
    "Digite o endereço do seu site. O WordPress vai pedir que você aprove o Dex, e então o Dex consegue editar as páginas e os posts do seu site.",
  "common.connectWp.siteLabel": "Endereço do site",
  "common.connectWp.sitePlaceholder": "https://seusite.com.br",
  "common.connectWp.connect": "Continuar no WordPress",
  "common.connectWp.opening": "Abrindo o WordPress…",
  "common.connectWp.continueAnyway": "Abrir o WordPress mesmo assim",
  "common.connectWp.connected": "Pronto, o Dex já consegue editar seu site",
  "common.connectWp.dexNeedsAccess":
    "O Dex ainda precisa de acesso a ele: um dono ou admin desta organização pode liberar quando o Dex pedir.",
  "common.connectWp.backToWhatsapp": "Voltar ao WhatsApp",
  "common.connectWp.problemTitle": "O WordPress não foi conectado",
  "common.connectWp.tryAgain": "Tentar de novo",
  "common.connectWp.unavailableTitle":
    "O WordPress não pode ser conectado aqui",
  "common.connectWp.unavailable":
    "Este Studio ainda não está configurado para conectar sites WordPress.",
  "common.connectWp.error.invalid_url":
    "Isso não parece o endereço público do seu site. Use um como https://seusite.com.br.",
  "common.connectWp.error.not_https":
    "Seu site precisa usar https (o endereço começa com https://). O WordPress só deixa apps se conectarem por uma conexão segura.",
  "common.connectWp.error.unreachable":
    "Não conseguimos acessar seu site. Confira o endereço e tente de novo.",
  "common.connectWp.error.not_wordpress":
    "Não encontramos um site WordPress (5.6 ou mais novo) neste endereço. Confira o endereço e tente de novo.",
  "common.connectWp.error.rest_blocked":
    "Seu site está bloqueando a API REST do WordPress, geralmente por um plugin de segurança ou um firewall. Sem ela, o botão de aprovar no WordPress não funciona. Libere a API REST, pelo menos para usuários logados, ou abra o WordPress mesmo assim se ela já estiver liberada para você.",
  "common.connectWp.error.no_app_passwords":
    "Seu WordPress não está oferecendo senhas de aplicativo. Isso acontece quando o WordPress não vê o site como https: atrás do Cloudflare ou de outro proxy, o proxy precisa repassar o cabeçalho X-Forwarded-Proto. Um plugin de segurança também pode desligar as senhas de aplicativo.",
  "common.connectWp.error.rejected":
    "Você recusou a conexão no WordPress. Pode tentar de novo quando quiser.",
  "common.connectWp.error.expired":
    "Esta tentativa expirou ou já foi usada. Comece de novo.",
  "common.connectWp.error.site_mismatch":
    "O WordPress respondeu por um endereço diferente do que você digitou. Tente de novo com o endereço exato do seu site.",
  "common.connectWp.error.forbidden":
    "Seu papel nesta organização não permite adicionar conexões. Peça a um dono ou admin.",
  "common.connectWp.error.unavailable":
    "Este Studio ainda não está configurado para conectar sites WordPress.",
  "common.connectWp.error.failed":
    "Algo deu errado ao salvar a conexão. Tente de novo.",
  "common.channelTakeover.title": "Vincular {account} à sua conta",
  "common.channelTakeover.actsAsYou":
    "Quando {account} escrever para o bot no {channel}, ele age como você ({email}) em todas as suas organizações.",
  "common.channelTakeover.becomeOwner":
    "Você passa a ser dono de {org}, a organização que o Studio criou para este número.",
  "common.channelTakeover.cleared":
    "As conexões e automações criadas no Studio como {account} são desligadas, e os outros membros são removidos da organização.",
  "common.channelTakeover.warning":
    "Só continue se este número for seu. Se alguém te mandou este link, feche esta página.",
  "common.channelTakeover.sendCode": "Enviar um código para {account}",
  "common.channelTakeover.codeSent":
    "Digite o código que enviamos para {account} no {channel}.",
  "common.channelTakeover.codeLabel": "Código",
  "common.channelTakeover.confirm": "Confirmar",
  "common.channelTakeover.resend": "Enviar outro código",
  "common.channelTakeover.notMine": "Este número não é meu",
  "common.channelTakeover.noDelivery":
    "O Studio não consegue enviar um código para este número, então este link não pode passar a organização para você. Peça ajuda na conversa.",
  "common.connectChannelScreen.title": "Conectar {channel} ao Studio",
  "common.connectChannelScreen.description":
    "Os bots do {channel} vão falar com o Studio como você ({email}), com as suas permissões, quando esta conta escrever para eles.",
  "common.connectChannelScreen.warning":
    "Só continue se esta conta for sua. Se alguém te mandou este link, feche esta página.",
  "common.connectChannelScreen.connectButton": "Conectar",
  "common.connectChannelScreen.connecting": "Conectando…",
  "common.connectChannelScreen.notMine": "Esta conta não é minha",
  "common.connectChannelScreen.signInTitle": "Conectar um canal ao Studio",
  "common.connectChannelScreen.signInDescription":
    "Entre para ver qual conta quer falar com o Studio como você.",
  "common.connectChannelScreen.signInButton": "Entrar para continuar",
  "common.connectChannelScreen.invalidTitle": "Link indisponível",
  "common.connectChannelScreen.invalidDescription":
    "Este link já foi usado ou expirou. Mande uma mensagem de novo para receber outro.",
  "common.connectChannelScreen.notMemberDescription":
    "Você não é membro da organização deste link.",
  "common.connectChannelScreen.goHome": "Ir para o início",
  "common.connectChannelScreen.loadError":
    "Não conseguimos carregar este link. Tente de novo.",
  "common.connectChannelScreen.retry": "Tentar de novo",
  "common.inviteMemberDialog.cancelButton": "Cancelar",
  "common.inviteMemberDialog.emailLabel": "Endereços de e-mail",
  "common.inviteMemberDialog.emailPlaceholder":
    "Digite os endereços de e-mail separados por vírgulas ou quebras de linha\ne.g. usuario1@example.com, usuario2@example.com\nou um por linha",
  "common.inviteMemberDialog.errorAlreadyInvited":
    "{email} já tem um convite pendente. Peça para aceitar o convite ou gerencie-o em Membros.",
  "common.inviteMemberDialog.errorAlreadyMember":
    "{email} já é membro desta organização",
  "common.inviteMemberDialog.errorFailedInvite":
    "Falha ao convidar {count} membro(s)",
  "common.inviteMemberDialog.errorGeneric": "Falha ao convidar membros",
  "common.inviteMemberDialog.errorInviteEmail":
    "Não foi possível convidar {email}",
  "common.inviteMemberDialog.errorNoValidEmail":
    "Digite pelo menos um endereço de e-mail válido",
  "common.inviteMemberDialog.errorSelectRole": "Selecione uma função",
  "common.inviteMemberDialog.inviteButton": "Convidar {count} membro(s)",
  "common.inviteMemberDialog.invitingButton": "Convidando...",
  "common.inviteMemberDialog.permAllConnections": "Todas as conexões",
  "common.inviteMemberDialog.permAllTools": "todas as ferramentas",
  "common.inviteMemberDialog.permConnections": "{count} conexão(ões)",
  "common.inviteMemberDialog.permFullOrgAccess": "Acesso total à organização",
  "common.inviteMemberDialog.permOrgPerms": "{count} permissão(ns) de org",
  "common.inviteMemberDialog.permTools": "{count} ferramenta(s)",
  "common.inviteMemberDialog.roleSelectPlaceholder": "Selecione uma função",
  "common.inviteMemberDialog.successMultiple":
    "{count} membros convidados com sucesso!",
  "common.inviteMemberDialog.successSingle": "Membro convidado com sucesso!",
  "common.inviteMemberDialog.title": "Convidar membros",
  "common.keyboardShortcutsDialog.title": "Atalhos de teclado",
  "common.noAccessScreen.askAdminToInvite":
    "Peça a um administrador que o convide.",
  "common.noAccessScreen.adminJoin": "Entrar como admin",
  "common.noAccessScreen.adminJoinFailed":
    "Não foi possível entrar na organização",
  "common.noAccessScreen.adminJoining": "Entrando…",
  "common.noAccessScreen.couldNotFind":
    "Não conseguimos encontrar uma organização chamada",
  "common.noAccessScreen.noAccess": "Sem acesso",
  "common.noAccessScreen.noAccessTo": "Você não tem acesso a",
  "common.noAccessScreen.organizationNotFound": "Organização não encontrada",
  "common.pendingInviteScreen.acceptButton": "Aceitar convite",
  "common.pendingInviteScreen.acceptDescription":
    "Aceite o convite para se juntar a esta organização.",
  "common.pendingInviteScreen.acceptingButton": "Aceitando…",
  "common.pendingInviteScreen.declineButton": "Recusar",
  "common.pendingInviteScreen.decliningButton": "Recusando…",
  "common.pendingInviteScreen.failedToAccept": "Falha ao aceitar o convite",
  "common.pendingInviteScreen.failedToDecline": "Falha ao recusar o convite",
  "common.pendingInviteScreen.invitationDeclined": "Convite recusado",
  "common.pendingInviteScreen.invitedTo": "Você foi convidado para {orgName}",
  "common.requestPendingScreen.description":
    "Sua solicitação para ingressar em {orgName} está aguardando aprovação de um administrador. Você terá acesso após a aprovação.",
  "common.requestPendingScreen.title": "Solicitação pendente",
  "common.requestToJoinScreen.description":
    "Um administrador deve aprovar solicitações de e-mails @{domain} antes que você possa entrar.",
  "common.requestToJoinScreen.failedToRequest": "Falha ao solicitar acesso",
  "common.requestToJoinScreen.requestButton": "Solicitar acesso",
  "common.requestToJoinScreen.requesting": "Solicitando…",
  "common.requestToJoinScreen.title": "Solicitar acesso a {orgName}?",
  "common.sharePage.button": "Compartilhar",
  "common.sharePage.description":
    "Qualquer pessoa com o link pode entrar em {orgName} nas próximas 24 horas e abre esta página.",
  "common.sharePage.title": "Convidar para esta página",
  "common.sharePage.linkTitle": "Link desta página",
  "common.sharePage.linkDescription":
    "Abre esta página como você está vendo agora, para quem tem acesso a ela.",
  "common.sharePage.linkFailed": "Não foi possível criar o link",
  "common.ssoRequiredScreen.orgRequiresSsoAuth":
    "Esta organização requer autenticação SSO para acessar.",
  "common.ssoRequiredScreen.requiresSsoAuth": "requer autenticação SSO",
  "common.ssoRequiredScreen.signInWithSso": "Entrar com SSO",
  "common.ssoRequiredScreen.title": "Autenticação SSO Necessária",
  "common.ssoRequiredScreen.via": "via {domain}",
  "common.tagMultiSelect.addTags": "Adicionar tags...",
  "common.tagMultiSelect.available": "Disponível",
  "common.tagMultiSelect.createTag": 'Criar "{tagName}"',
  "common.tagMultiSelect.noTagsFound": "Nenhuma tag encontrada.",
  "common.tagMultiSelect.searchOrCreate": "Pesquisar ou criar...",
  "common.tagMultiSelect.selected": "Selecionado",
  "common.toolSetSelector.filterAll": "Todos",
  "common.toolSetSelector.filterSelected": "Selecionados",
  "common.toolSetSelector.filterUnselected": "Não selecionados",
  "common.toolSetSelector.noConnectionsAvailable": "Nenhuma conexão disponível",
  "common.toolSetSelector.noConnectionsFound": "Nenhuma conexão encontrada",
  "common.toolSetSelector.noServersSelected": "Nenhum servidor selecionado",
  "common.toolSetSelector.noToolsAvailable":
    "Esta conexão não tem ferramentas disponíveis",
  "common.toolSetSelector.noUnselectedServers":
    "Nenhum servidor não selecionado",
  "common.toolSetSelector.searchPlaceholder": "Pesquisar servidores MCP...",
  "common.toolSetSelector.selectConnection":
    "Selecione uma conexão para visualizar suas ferramentas",
  "common.mainPanelTabs.preview": "Visualização",
  "common.mainPanelTabs.code": "Código",
  "common.mainPanelTabs.content": "Conteúdo",
  "common.mainPanelTabs.assets": "Assets",
  "common.mainPanelTabs.releases": "Releases",
  "common.mainPanelTabs.hosting": "Hospedagem",
  "common.mainPanelTabs.e2e": "E2E",
  "common.mainPanelTabs.calendar": "Calendário",
  "common.mainPanelTabs.experiments": "Experimentos",
  "common.taskBoard.listView": "Lista",
  "common.taskBoard.boardView": "Quadro",
  "common.taskBoard.feedView": "Feed",
  "common.taskStatus.requiresAction": "Requer revisão",
  "common.taskStatus.failed": "Falhou",
  "common.taskStatus.expired": "Expirou",
  "common.taskStatus.inProgress": "Em execução",
  "common.taskStatus.completed": "Concluído",
  "common.taskStatus.unknown": "Desconhecido",
} satisfies Record<keyof typeof commonEn, string>;
