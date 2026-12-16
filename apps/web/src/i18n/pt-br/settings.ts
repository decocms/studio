import type { settings as settingsEn } from "../en/settings.ts";

export const settings = {
  "settings.subscriptionUsage.refresh": "Atualizar",
  "settings.subscriptionUsage.codeReview": "Revisão de código",
  "settings.subscriptionUsage.primary": "Limite principal",
  "settings.subscriptionUsage.secondary": "Limite secundário",
  "settings.subscriptionUsage.resets": "Renova em {date}",
  "settings.subscriptionUsage.limitReached": "Limite atingido",
  "settings.subscriptionUsage.viewUsage": "Ver uso",
  "settings.subscriptionUsage.openProvider": "Ver no provedor",

  "settings.voice.title": "Modo voz",
  "settings.voice.description":
    "Permite falar com os agentes por voz. Requer a ElevenLabs configurada nesta instalação.",
  "settings.title": "Perfil e preferências",
  "settings.nav.organization": "Organização",
  "settings.nav.build": "Construir",
  "settings.nav.manage": "Gerenciar",
  "settings.nav.general": "Geral",
  "settings.nav.connect": "Conectar",
  "settings.nav.aiProviders": "Provedores de IA",
  "settings.nav.secrets": "Segredos",
  "settings.nav.billing": "Cobrança e IA",
  "settings.nav.buckets": "Buckets",
  "settings.nav.syncedRepos": "Repos sincronizados",
  "settings.nav.repositories": "Repositórios",
  "settings.nav.storage": "Armazenamento",
  "settings.nav.advanced": "Avançado",
  "settings.subnav.ariaLabel": "Seções de configurações",
  "settings.subnav.infrastructure": "Infraestrutura",
  "settings.nav.tasks": "Quadro",
  "settings.jira.sectionTitle": "Jira",
  "settings.jira.connectTitle": "Conectar Jira",
  "settings.jira.connectDescription":
    "Use um site do Jira Cloud e um API token, de preferência de uma conta de serviço com acesso ao projeto.",
  "settings.jira.siteLabel": "Site do Jira",
  "settings.jira.sitePlaceholder": "suaempresa.atlassian.net",
  "settings.jira.emailLabel": "E-mail da conta Atlassian",
  "settings.jira.emailPlaceholder": "voce@empresa.com",
  "settings.jira.tokenLabel": "API token",
  "settings.jira.tokenPlaceholder": "Cole seu token",
  "settings.jira.connect": "Conectar",
  "settings.jira.connecting": "Conectando…",
  "settings.jira.connected": "Jira conectado",
  "settings.jira.connectFailed": "Não foi possível conectar ao Jira",
  "settings.jira.disconnect": "Desconectar",
  "settings.jira.disconnected": "Jira desconectado",
  "settings.jira.disconnectTitle": "Desconectar o Jira?",
  "settings.jira.disconnectDescription":
    "A sincronização para e as credenciais são apagadas. Os cards que já estão no quadro ficam, mas deixam de atualizar.",
  "settings.jira.cancel": "Cancelar",
  "settings.jira.boardLabel": "Board do Jira",
  "settings.jira.boardDescription":
    "O Studio age quando um card entra numa coluna deste board.",
  "settings.jira.boardPlaceholder": "Selecione um board",
  "settings.jira.boardSearchPlaceholder": "Buscar boards…",
  "settings.jira.noBoardsMatch": "Nenhum board corresponde à busca",
  "settings.jira.loadingBoards": "Carregando boards…",
  "settings.jira.boardsTruncated":
    "Este site tem mais de 1.000 boards. Só os primeiros 1.000 aparecem na lista.",
  "settings.jira.enabledLabel": "Integração ativa",
  "settings.jira.enabledDescription":
    "Enquanto desativada, os cards que se movem no board são ignorados.",
  "settings.jira.enableRequirements":
    "Escolha um board antes de ativar a integração",
  "settings.jira.saveFailed":
    "Não foi possível salvar as configurações do Jira",
  "settings.jira.createTokenLink": "Criar um API token",
  "settings.jira.webhookTitle": "Atualizações instantâneas (webhook)",
  "settings.jira.webhookDescription":
    "Opcional. Sem ele, uma issue que entra num status automatizado é detectada na próxima verificação de 5 minutos; com ele, a run começa quando o card fica 20 segundos parado.",
  "settings.jira.webhookCopy": "Copiar",
  "settings.jira.webhookCopied": "URL do webhook copiada",
  "settings.jira.webhookStep1":
    "No Jira, abra Settings (ícone de engrenagem) → System → Webhooks. Requer um admin do Jira.",
  "settings.jira.webhookStep2":
    "Clique em “Create a webhook” e cole a URL acima.",
  "settings.jira.webhookStep3":
    "Em Events, marque Issue: created e Issue: updated.",
  "settings.jira.webhookStep4":
    "Opcionalmente restrinja com um filtro JQL, ex.: project = <chave do projeto>.",
  "settings.jira.webhookStep5":
    "Salve. Uma issue que entra num status automatizado passa a iniciar sua run depois de ficar 20 segundos nele.",
  "settings.jira.automationsLabel":
    "Rodar o agente quando uma issue entrar em…",
  "settings.jira.automationsDescription":
    "As automações que rodam quando uma issue entra num destes status e fica nele por 20 segundos. Abra uma para mudar o prompt, ou dê a qualquer automação um gatilho “Quando uma issue do Jira entra num status”. Um card arrastado por um status, ou para o errado e de volta, não inicia nada. Uma issue que tem um pull request aberto linkado continua nele. O agente lê a issue e a atualiza no Jira; nada é copiado para o quadro.",
  "settings.jira.toggleAutomation": "Ligar ou desligar {name}",
  "settings.jira.addAutomation": "Adicionar automação",
  "settings.jira.fromAny": "Vindo de qualquer coluna",
  "settings.jira.fromEarlier": "Vindo de uma coluna anterior",
  "settings.jira.fromLater": "Vindo de uma coluna posterior (devolvido)",
  "settings.jira.fromStatuses": "Vindo de {statuses}",
  "settings.jira.originLabel": "Quando o card vem de",
  "settings.jira.originStatusesPlaceholder": "Escolha os status",
  "settings.jira.originHelp":
    "Um movimento inicia uma regra só: a que nomeia de onde o card veio, senão a da direção dele no board, senão a de qualquer coluna. De onde ele veio é o último status em que ficou parado, não um pelo qual foi arrastado.",
  "settings.jira.createRule": "Criar automação",
  "settings.jira.cancelRule": "Cancelar",
  "settings.jira.noColumnsYet": "Este board ainda não tem colunas",
  "settings.jira.columnsFailed":
    "Não foi possível carregar as colunas do board",
  "settings.jira.testRunLabel": "Rodar na mão",
  "settings.jira.testRunDescription":
    "Rode uma automação numa issue ou num lote agora, sem ativar a integração, para ver o que o prompt faz.",
  "settings.jira.issueKeysPlaceholder":
    "ABC-123 ou um link, um por linha ou separados por vírgula",
  "settings.jira.issueKeysCount": "{count} issue(s)",
  "settings.jira.issueKeysUnreadable": "não consegui ler: {items}",
  "settings.jira.testRunIssueAriaLabel": "Chave ou link da issue do Jira",
  "settings.jira.testRun": "Rodar agente {count}",
  "settings.jira.testRunRunning": "Iniciando\u2026",
  "settings.jira.testRunStarted": "Iniciado em",
  "settings.jira.testRunFailed": "Não foi possível iniciar o run",
  "settings.jira.testRunHelp":
    "Este é um run de verdade: o agente lê a issue real, comenta nela e pode movê-la. Rodar de novo interrompe o run que ainda estiver trabalhando nessa issue, e uma issue com um pull request aberto linkado continua nele.",
  "settings.jira.testRunAutomation": "Automação a rodar",
  "settings.jira.testRunNoAutomations":
    "Adicione uma automação acima primeiro: rodar à mão dispara uma delas.",
  "settings.jira.together":
    "Um run só para todas, e o agente trabalha nas issues como um lote",
  "settings.jira.togetherStarted": "Iniciado um run em",
  "settings.jira.testRunWatch": "Ver os runs no Monitor",
  "settings.syncedRepos.addRepo": "Adicionar repo",
  "settings.syncedRepos.cancel": "Cancelar",
  "settings.syncedRepos.create": "Criar",
  "settings.syncedRepos.creating": "Criando…",
  "settings.syncedRepos.created":
    'Sincronização criada — sincronizando em "{volume}" em segundo plano',
  "settings.syncedRepos.emptyTitle": "Nenhum repo sincronizado ainda",
  "settings.syncedRepos.emptyDescription":
    "Escolha um repositório e ele aparecerá na biblioteca como uma pasta somente leitura, sincronizada automaticamente.",
  "settings.syncedRepos.failed": "Algo deu errado",
  "settings.syncedRepos.nameDialogDescription":
    "{repo} será mantido em sincronia nesta pasta somente leitura da biblioteca.",
  "settings.syncedRepos.nameDialogTitle": "Nomeie a pasta sincronizada",
  "settings.syncedRepos.namePlaceholder": "nome-da-pasta",
  "settings.syncedRepos.pickerTitle": "Sincronizar um repo na biblioteca",
  "settings.syncedRepos.remove": "Parar de sincronizar",
  "settings.syncedRepos.removeDescription":
    "Os arquivos já sincronizados continuam na biblioteca; só a sincronização para. Você pode apagar a pasta depois, se não precisar dela.",
  "settings.syncedRepos.removeTitle": 'Parar de sincronizar "{volume}"?',
  "settings.syncedRepos.removed": "Sincronização removida",
  "settings.syncedRepos.rowSubtitle": "Pasta da biblioteca: {volume}",
  "settings.repositories.accountsTitle": "Contas conectadas",
  "settings.repositories.accountsEmptyTitle": "Nenhuma conta conectada",
  "settings.repositories.accountsEmptyDescription":
    "Conecte uma conta do GitHub, GitLab ou Bitbucket para navegar pelos seus repositórios e vincular os privados.",
  "settings.repositories.noProvidersTitle": "Nenhum provedor git configurado",
  "settings.repositories.noProvidersDescription":
    "Entrar com GitHub, GitLab ou Bitbucket depende de credenciais do provedor que um administrador configura nesta instalação. Você ainda pode conectar uma conta do GitLab ou do Bitbucket com um token de acesso.",
  "settings.repositories.githubUnavailable":
    "Peça a um administrador para habilitar o GitHub.",
  "settings.repositories.connectGithubCli": "Conectar com GitHub CLI",
  "settings.repositories.githubCliHint":
    "Use seu login local do gh para buscar e importar repositórios.",
  "settings.repositories.authKindGithubCli": "GitHub CLI",
  "settings.repositories.addGithubAccount":
    "Adicionar conta ou organização do GitHub",
  "settings.repositories.githubSelectTitle": "Selecionar repositórios",
  "settings.repositories.githubSelectedShareHint":
    "Membros com permissão de repositórios em {organization} poderão usar os repositórios que você autorizar aqui.",
  "settings.repositories.githubPreselectedHint":
    "Os repositórios já autorizados ou vinculados estão selecionados quando você tem permissão para autorizá-los. Revise a seleção antes de salvar.",
  "settings.repositories.githubReplaceHint":
    "Salvar substitui o acesso atual desta conta no workspace pela sua seleção. Repositórios removidos deixam de receber novas credenciais. Credenciais já emitidas podem funcionar até expirarem.",
  "settings.repositories.githubFilterRepos": "Buscar repositórios",
  "settings.repositories.githubNoRepos":
    "Nenhum repositório disponível para autorizar.",
  "settings.repositories.githubNoAdminRepos":
    "Você vê repositórios em {account}, mas não é admin de nenhum deles, e o GitHub só deixa admins do repositório compartilharem acesso. Peça a um owner de {account} ou a um admin do repositório para conectá-lo, ou para tornar você admin do repositório.",
  "settings.repositories.githubSearchNoMatches":
    "Nenhum repositório corresponde à sua busca.",
  "settings.repositories.githubAccessChanged":
    "Alguém alterou o acesso desta conta. Volte e revise os repositórios antes de salvar.",
  "settings.repositories.githubMoreRepos": "Carregar mais repositórios",
  "settings.repositories.githubBack": "Voltar às contas",
  "settings.repositories.githubSaveOneRepo": "Autorizar 1 repositório",
  "settings.repositories.githubSaveRepos": "Autorizar {count} repositórios",
  "settings.repositories.githubEditWorkspaceAccess":
    "Alterar acesso do workspace",
  "settings.repositories.githubShareHint":
    "Escolha sua conta pessoal do GitHub, ou uma organização onde você administra repositórios, para compartilhar com {organization}. Membros com permissão para repositórios no Studio podem usar esta conexão.",
  "settings.repositories.githubInstallHint":
    "Ainda não há nada seu para compartilhar. Instale o app do GitHub na sua conta pessoal ou nos repositórios que você administra, ou peça ao dono da conta para conectá-la ao Studio. Um repositório em que você só colabora não é seu para compartilhar.",
  "settings.repositories.githubMissingAccountHint":
    "Falta uma organização? O app do GitHub ainda não está instalado nela. Um owner da organização precisa instalá-lo e depois você usa Verificar acesso:",
  "settings.repositories.githubBlockedNotAdmin":
    "O app do GitHub está instalado em {account}, mas você não é admin de nenhum repositório que ele alcança lá, e o GitHub só deixa admins do repositório compartilharem acesso. Peça a um admin do repositório para conectá-lo, ou a um owner de {account} para tornar você admin dele.",
  "settings.repositories.githubInstallRequested":
    "Pedido de instalação enviado. Um owner da organização no GitHub precisa aprová-lo antes que ela apareça aqui (o GitHub avisa os owners); depois use Verificar acesso. O owner também pode instalar direto:",
  "settings.repositories.githubRepoNotSelectedHint":
    "Falta um repositório? Se o app do GitHub só alcança repositórios selecionados em {account}, um owner de {account} precisa adicioná-lo ao acesso de repositórios do app.",
  "settings.repositories.installGithubAccount": "Instalar em outra conta",
  "settings.repositories.checkGithubAccess": "Verificar acesso",
  "settings.repositories.switchGithubUser": "Usar outro login do GitHub",
  "settings.repositories.githubReturnHint":
    "O GitHub abre em uma nova aba. Depois de salvar o acesso, volte aqui para escolher a conta. Se ela não aparecer, use Verificar acesso.",
  "settings.repositories.githubRefreshFailed":
    "Não foi possível verificar o acesso no GitHub. Tente novamente sem sair desta janela.",
  "settings.repositories.githubConnected": "Conta do GitHub conectada",
  "settings.repositories.manageRepositoryAccess":
    "Gerenciar acesso aos repositórios",
  "settings.repositories.connectedBy": "Conectado por {name}",
  "settings.repositories.connectedByUnknown":
    "Conectado por um usuário indisponível",
  "settings.repositories.dismiss": "Dispensar",
  "settings.repositories.tryAgain": "Tentar novamente",
  "settings.repositories.oauthNoInstallations":
    "A autorização no GitHub foi concluída, mas nenhuma instalação do app está disponível para este usuário. Adicione uma conta ou organização do GitHub para concluir a configuração.",
  "settings.repositories.oauthDenied":
    "A autorização foi cancelada. Conecte novamente quando quiser.",
  "settings.repositories.oauthExpired":
    "Esta tentativa de conexão expirou ou pertence a outra sessão. Comece novamente por esta página.",
  "settings.repositories.oauthNotConfigured":
    "Este provedor git não está configurado. Peça a um administrador para habilitá-lo.",
  "settings.repositories.oauthFailed":
    "Não foi possível conectar sua conta git. Tente novamente. Se o erro persistir, entre em contato com um administrador.",
  "settings.repositories.authKindGithubApp": "GitHub App",
  "settings.repositories.authKindOauth": "OAuth",
  "settings.repositories.authKindToken": "Token pessoal",
  "settings.repositories.accessUnavailable": "Acesso indisponível",
  "settings.repositories.accessUnavailableHint":
    "O Studio não consegue acessar esta conta. Autorize-a novamente para continuar usando seus repositórios.",
  "settings.repositories.githubReconnect": "Reconectar GitHub",
  "settings.repositories.authorizeWorkspaceAccess":
    "Autorizar acesso do workspace",
  "settings.repositories.selectRepositories": "Selecionar repositórios",
  "settings.repositories.authorizationRequired":
    "Falta autorizar este workspace",
  "settings.repositories.authorizationRequiredHint":
    "O Studio tem uma instalação do GitHub App registrada para {login}, mas este workspace ainda não tem autorização para usá-la. Entre no GitHub e escolha os repositórios que quer compartilhar com este workspace.",
  "settings.repositories.accessRevoked": "Acesso revogado",
  "settings.repositories.accessRevokedHint":
    "O acesso a esta conta foi revogado. Autorize-a novamente para restaurar o acesso aos repositórios.",
  "settings.repositories.noAuthorizedRepositories":
    "Nenhum repositório autorizado",
  "settings.repositories.noAuthorizedRepositoriesHint":
    "Este workspace não tem repositórios autorizados por {login}. Selecione quais repositórios ele pode usar.",
  "settings.repositories.providerUnavailable": "Provedor indisponível",
  "settings.repositories.providerUnavailableHint":
    "Esta instalação não está configurada para acessar esta conta. Peça a um administrador para habilitar o provedor.",
  "settings.repositories.installationMissing":
    "Conexão com o GitHub incompleta",
  "settings.repositories.installationMissingHint":
    "O Studio não tem uma instalação do GitHub App vinculada a esta conta. Conecte o GitHub e selecione a instalação de {login}.",
  "settings.repositories.githubReconnectUnavailable":
    "A reconexão com o GitHub não está disponível nesta instalação. Peça a um administrador para configurar o GitHub App e depois autorize o acesso do workspace.",
  "settings.repositories.disconnect": "Desconectar",
  "settings.repositories.disconnectTitle": 'Desconectar "{login}"?',
  "settings.repositories.disconnectDescription":
    "Os repositórios vinculados por esta conta continuam na lista, mas viram clones públicos anônimos — os privados deixarão de funcionar.",
  "settings.repositories.disconnected": "Conta desconectada",
  "settings.repositories.tokenDialogTitle": "Conectar o GitLab com um token",
  "settings.repositories.tokenDialogDescription":
    "Use um token de acesso pessoal, de projeto ou de grupo com o escopo api — os agentes usam ele para dar push e abrir merge requests. É guardado criptografado e não é exibido novamente.",
  "settings.repositories.tokenDialogTitleBitbucket":
    "Conectar o Bitbucket com um token",
  "settings.repositories.tokenDialogDescriptionBitbucket":
    "Use um token de acesso de workspace, de projeto ou de repositório com permissão de escrita em repositórios e pull requests — os agentes usam ele para dar push e abrir pull requests. Somente Bitbucket Cloud. É guardado criptografado e não é exibido novamente.",
  "settings.repositories.addAccount": "Adicionar conta",
  "settings.repositories.addAccountTitle": "Conectar uma conta git",
  "settings.repositories.addAccountDescription":
    "Escolha onde seus repositórios ficam.",
  "settings.repositories.chooseMethodDescription":
    "Escolha como o Studio deve se conectar a este provedor.",
  "settings.repositories.back": "Voltar",
  "settings.repositories.providerGithub": "GitHub",
  "settings.repositories.providerGitlab": "GitLab",
  "settings.repositories.providerBitbucket": "Bitbucket",
  "settings.repositories.providerGithubHint":
    "Instale o app do Studio e escolha os repositórios a compartilhar.",
  "settings.repositories.providerTokenOrOauthHint":
    "Conecte com um token de acesso, ou autorize via OAuth.",
  "settings.repositories.providerTokenOnlyHint":
    "Conecte com um token de acesso.",
  "settings.repositories.methodToken": "Usar um token de acesso",
  "settings.repositories.methodTokenHint":
    "O provedor limita o token aos repositórios para os quais você o criou.",
  "settings.repositories.methodOauth": "Autorizar via OAuth",
  "settings.repositories.methodOauthHint":
    "Entre e autorize o Studio no seu navegador.",
  "settings.repositories.methodOauthScopeNote":
    "Alcança todos os repositórios que esta conta enxerga; não dá para restringir a um subconjunto.",
  "settings.repositories.methodApp": "Instalar o app do GitHub",
  "settings.repositories.methodAppHint":
    "Escolha exatamente quais repositórios o Studio pode usar.",
  "settings.repositories.tokenStepsTitle": "Como criar o token",
  "settings.repositories.openProvider": "Abrir provedor",
  "settings.repositories.tokenWorkspaceLabel": "Workspace",
  "settings.repositories.tokenWorkspacePlaceholder": "sua-workspace",
  "settings.repositories.tokenWorkspaceHint":
    "O slug na URL do Bitbucket. Um token de acesso não consegue dizer a que workspace pertence, então o Studio o verifica contra esta.",
  "settings.repositories.tokenProjectLabel": "Caminho do projeto (opcional)",
  "settings.repositories.tokenProjectPlaceholder": "grupo/projeto",
  "settings.repositories.tokenProjectHint":
    "Preencha para ir direto à página de tokens desse projeto.",
  "settings.repositories.bitbucketStep1":
    "Abra o repositório que o Studio deve alcançar, ou o projeto que os agrupa.",
  "settings.repositories.bitbucketStep2":
    "Settings → Security → Access tokens → Create token.",
  "settings.repositories.bitbucketStep3":
    "Conceda Repositories read e write, e Pull requests read e write.",
  "settings.repositories.bitbucketStep4":
    "Cole o token abaixo. O Bitbucket o mantém restrito ao escopo que você deu.",
  "settings.repositories.gitlabStep1":
    "Abra o projeto ou grupo que o Studio deve alcançar.",
  "settings.repositories.gitlabStep2":
    "Settings → Access tokens → Add new token.",
  "settings.repositories.gitlabStep3":
    "Papel: Developer ou acima. Escopo: api.",
  "settings.repositories.gitlabStep4":
    "Cole o token abaixo. Um token de projeto só alcança aquele projeto.",
  "settings.repositories.tokenHostLabel": "Host",
  "settings.repositories.tokenHostPlaceholder": "gitlab.com",
  "settings.repositories.tokenLabel": "Token de acesso",
  "settings.repositories.tokenPlaceholder": "glpat-…",
  "settings.repositories.tokenPlaceholderBitbucket": "ATCTT…",
  "settings.repositories.connect": "Conectar",
  "settings.repositories.connecting": "Conectando…",
  "settings.repositories.connected": 'Conectado como "{login}"',
  "settings.repositories.reposTitle": "Repositórios",
  "settings.repositories.reposEmptyTitle": "Nenhum repositório ainda",
  "settings.repositories.reposEmptyDescription":
    "Escolha um repositório de uma conta conectada do GitHub, GitLab ou Bitbucket.",
  "settings.repositories.addRepository": "Adicionar repositório",
  "settings.repositories.moreActions": "Mais ações",
  "settings.repositories.repoAccountNeedsAttention":
    "Conectado por {login}, que precisa de atenção em Contas conectadas.",
  "settings.repositories.unlink": "Desvincular",
  "settings.repositories.unlinkTitle": 'Desvincular "{path}"?',
  "settings.repositories.unlinkDescription":
    "O repositório é removido desta organização. Nada é apagado no provedor.",
  "settings.repositories.unlinked": "Repositório desvinculado",
  "settings.repositories.openInProvider": "Abrir repositório",
  "settings.repositories.visibilityPublic": "Público",
  "settings.repositories.visibilityPrivate": "Privado",
  "settings.repositories.visibilityInternal": "Interno",
  "settings.repositories.anonymousClone": "Clone anônimo",
  "settings.repositories.sandboxImageLabel": "Imagem do sandbox",
  "settings.repositories.sandboxImageDefault": "Imagem padrão",
  "settings.repositories.sandboxImageAndroid": "Emulador Android",
  "settings.repositories.sandboxImageError":
    "Não foi possível alterar a imagem do sandbox",
  "settings.repositories.monitorDeploys": "Mostrar deploys no Monitor",
  "settings.repositories.monitorDeploysError":
    "Não foi possível alterar se o Monitor mostra este repositório",
  "settings.repositories.addDialogTitle": "Adicionar repositório",
  "settings.repositories.cancel": "Cancelar",
  "settings.repositories.failed": "Algo deu errado",
  "settings.nav.connections": "Conexões",
  "settings.nav.automations": "Automações",
  "settings.nav.skills": "Skills",
  "settings.nav.memory": "Memória",
  "settings.nav.monitor": "Monitoramento",
  "settings.nav.members": "Membros",
  "settings.nav.security": "Segurança",
  "settings.nav.profile": "Perfil e preferências",
  "settings.nav.backToHome": "Voltar para o início",
  "settings.nav.signOut": "Sair",
  "settings.profile.avatar": "Avatar",
  "settings.profile.displayName": "Nome de exibição",
  "settings.profile.displayNamePlaceholder": "Seu nome",
  "settings.profile.email": "E-mail",
  "settings.profile.avatarUpload": "Trocar sua foto",
  "settings.profile.avatarDialogTitle": "Foto de perfil",
  "settings.profile.avatarDialogDescription":
    "Arraste para reposicionar e role para dar zoom. Só a foto em uso fica visível para outras pessoas.",
  "settings.profile.avatarDeleted": "Foto excluída",
  "settings.profile.avatarRemove": "Remover",
  "settings.profile.avatarRemoved": "Foto removida",
  "settings.profile.avatarUpdated": "Foto atualizada",
  "settings.profile.avatarUploadError": "Falha ao atualizar a foto",
  "settings.profile.updateSuccess": "Perfil atualizado com sucesso",
  "settings.profile.updateError": "Falha ao atualizar o perfil",
  "settings.passkeys.title": "Passkeys",
  "settings.passkeys.description":
    "Entre com sua digital, rosto ou bloqueio de tela do dispositivo em vez de um código por e-mail.",
  "settings.passkeys.add": "Adicionar passkey",
  "settings.passkeys.added": "Passkey adicionada",
  "settings.passkeys.addError": "Falha ao adicionar passkey",
  "settings.passkeys.alreadyRegistered":
    "Este dispositivo já tem uma passkey para sua conta",
  "settings.passkeys.empty": "Nenhuma passkey ainda.",
  "settings.passkeys.unsupported": "Este navegador não suporta passkeys.",
  "settings.passkeys.unnamed": "Passkey",
  "settings.passkeys.createdAt": "Adicionada em {date}",
  "settings.passkeys.delete": "Remover passkey",
  "settings.passkeys.deleted": "Passkey removida",
  "settings.passkeys.deleteError": "Falha ao remover passkey",
  "settings.passkeys.deleteTitle": "Remover {name}?",
  "settings.passkeys.deleteDescription":
    "Você não vai mais conseguir entrar com esta passkey. A credencial continua no seu dispositivo até você apagá-la lá.",
  "settings.passkeys.cancel": "Cancelar",
  "settings.channelAccounts.title": "Contas de canais conectadas",
  "settings.channelAccounts.description":
    "Quando uma destas contas escreve para um bot, o bot fala com o Studio como você.",
  "settings.channelAccounts.disconnect": "Desconectar",
  "settings.channelAccounts.disconnected": "Conta desconectada",
  "settings.channelAccounts.disconnectTitle": "Desconectar {name} ({channel})?",
  "settings.channelAccounts.disconnectDescription":
    "Os bots param de falar com o Studio como você a partir desta conta. Escrever para um bot de novo manda um novo link para conectar.",
  "settings.channelAccounts.cancel": "Cancelar",
  "settings.preferences.title": "Preferências",
  "settings.plan.sectionTitle": "Planejar",
  "settings.plan.goalsTitle": "Objetivos do Planejar",
  "settings.plan.goalsDescription":
    "Cada membro adiciona objetivos e escolhe aquele em que está trabalhando, em vez de um objetivo da loja para todos.",
  "settings.blog.sectionTitle": "Blog",
  "settings.blogView.title": "View Blog",
  "settings.blogView.description":
    "O Blog como uma view própria do projeto, com cada post ao lado de como o site o mostra. Desligado, o blog é editado na aba Conteúdo do Site Editor.",
  "settings.blog.aiTitle": "Blog com IA",
  "settings.blog.aiDescription":
    "Contexto da marca, campanhas e geração de posts. Desligado, os posts são escritos à mão.",
  "settings.blogBlocks.title": "Esconder os blocos de blog padrão",
  "settings.blogBlocks.description":
    "Só os blocos de post do próprio site aparecem ao escrever ou importar um post. Posts existentes não mudam.",
  "settings.blocksEditor.title": "Novo editor de blocos",
  "settings.blocksEditor.description":
    "Vale para todos desta organização. O restante do Studio sempre usa o novo layout.",
  "settings.siteAppsInstall.title": "Instalar apps do catálogo",
  "settings.siteAppsInstall.description":
    "Permite que a aba Apps instale um app no site: escreve o módulo do app e o registro dele na branch, adiciona a dependência e reinicia o dev server da sandbox para o formulário de configuração aparecer. Com isso desligado o catálogo continua navegável e nada é instalável.",
  "settings.multiAppPreview.title": "Ver vários apps de um monorepo",
  "settings.multiAppPreview.description":
    "Adicione outros apps do repositório de um projeto e veja lado a lado no preview. Cada um roda o próprio servidor de desenvolvimento na sandbox.",
  "settings.editorV8.title": "Editor v8",
  "settings.editorV8.description":
    "Neste projeto: mostre no chat os apps das conexões, como o editor de sites, quando um agente os chama, e abra os apps do projeto com a organização e o site dele.",
  "settings.cmsAutoCommit.title": "Commitar cada salvamento na branch",
  "settings.cmsAutoCommit.description":
    "No Fast Preview, cada salvamento vira um commit na branch em edição. Desligado, os salvamentos ficam no Studio: o editor e o preview mostram as mudanças, mas elas só chegam na branch quando alguém publica ou envia para revisão, em um único commit. Até lá elas não estão no repositório, então um pull request, um deploy preview ou quem trabalha na branch fora do Studio não as vê.",
  "settings.preferences.theme": "Tema",
  "settings.preferences.themeLight": "Tema claro",
  "settings.preferences.themeDark": "Tema escuro",
  "settings.preferences.themeSystem": "Tema do sistema",
  "settings.preferences.language": "Idioma",
  "settings.preferences.notifications": "Notificações",
  "settings.preferences.notificationsDescription":
    "Notificações do navegador para eventos importantes.",
  "settings.preferences.notificationsDenied":
    "Notificações negadas. Habilite-as nas configurações do seu navegador.",
  "settings.preferences.sounds": "Sons",
  "settings.preferences.soundsDescription":
    "Sons para ações dos agentes e notificações.",
  "settings.preferences.soundsPreview": "Ouvir som de notificação",
  "settings.preferences.toolApproval": "Aprovação de ferramentas",
  "settings.preferences.toolApprovalDescription":
    "Quais ferramentas precisam da sua aprovação antes de rodar.",
  "settings.preferences.toolApprovalAsk": "Perguntar antes de editar",
  "settings.preferences.toolApprovalAskShort": "Perguntar",
  "settings.preferences.toolApprovalAskDescription":
    "Aprova automaticamente ferramentas somente leitura",
  "settings.preferences.toolApprovalAuto": "Aprovar automaticamente",
  "settings.preferences.toolApprovalAutoShort": "Auto",
  "settings.preferences.toolApprovalAutoDescription":
    "Executa tudo sem aprovação",
  "settings.automations.browseAgentsButton": "Procurar projetos",
  "settings.automations.emptyDescription":
    "As automa\u00e7\u00f5es s\u00e3o criadas por agente. Abra um agente e adicione uma na aba de Automa\u00e7\u00f5es.",
  "settings.automations.emptyTitle": "Nenhuma automa\u00e7\u00e3o ainda",
  "settings.automations.noResultsDescription":
    'Nenhuma automa\u00e7\u00e3o corresponde a "{search}"',
  "settings.automations.noResultsTitle":
    "Nenhuma automa\u00e7\u00e3o encontrada",
  "settings.automations.pageTitle": "Automa\u00e7\u00f5es",
  "settings.automations.searchPlaceholder": "Pesquisar automa\u00e7\u00f5es...",
  "settings.skills.importButton": "Importar skill",
  "settings.skills.importing": "Importando\u2026",
  "settings.skills.importSuccess": '"{name}" importada',
  "settings.skills.importError": "Falha ao importar a skill",
  "settings.skills.importMissingSkillMd":
    "Essa pasta n\u00e3o tem um SKILL.md na raiz. Selecione a pasta da pr\u00f3pria skill.",
  "settings.skills.importNeedsFolder":
    "Selecione uma pasta, não arquivos individuais — este navegador pode não suportar upload de pastas.",
  "settings.skills.searchPlaceholder": "Pesquisar skills...",
  "settings.skills.noDescription": "Sem descri\u00e7\u00e3o",
  "settings.skills.filterAll": "Todas",
  "settings.skills.emptyTitle": "Nenhuma skill ainda",
  "settings.skills.emptyDescription":
    "Importe uma pasta com um SKILL.md para dar aos seus agentes instru\u00e7\u00f5es reutiliz\u00e1veis que eles podem carregar sob demanda.",
  "settings.skills.noResultsTitle": "Nenhuma skill encontrada",
  "settings.skills.noResultsDescription":
    'Nenhuma skill corresponde a "{search}"',
  "settings.skills.cancel": "Cancelar",
  "settings.skills.deleteButton": "Excluir",
  "settings.skills.deleteDialogTitle": "Excluir esta skill?",
  "settings.skills.deleteDialogDescription":
    'Isso remove "{name}" e seus arquivos. Essa a\u00e7\u00e3o n\u00e3o pode ser desfeita.',
  "settings.skills.deleteSuccess": "Skill exclu\u00edda",
  "settings.skills.deleteError": "Falha ao excluir a skill",
  "settings.skills.importTooManyFiles":
    "Essa pasta tem {count} arquivos (limite {max}). Importe uma pasta com apenas os arquivos da skill.",
  "settings.skills.importSlugTaken":
    'Já existe uma skill chamada "{slug}". Exclua-a antes de reimportar.',
  "settings.skills.errorTitle": "Não foi possível carregar as skills",
  "settings.skills.errorDescription":
    "O catálogo de skills não pôde ser carregado. Você pode não ter acesso aos arquivos desta organização.",
  "settings.skills.retry": "Tentar novamente",
  "settings.memory.tabOrg": "Organização",
  "settings.memory.tabUser": "Só você",
  "settings.memory.orgHeading": "Compartilhada com todo mundo em {org}",
  "settings.memory.userHeading": "Sua memória pessoal",
  "settings.memory.orgPlaceholder":
    "Fatos que todos os chats devem saber. Por exemplo: a gente sobe na quinta, preços em BRL, o tom da marca é informal.",
  "settings.memory.userPlaceholder":
    "Coisas que o Deco deve lembrar sobre você. Por exemplo: responda em português, cuido do checkout, resumos curtos.",
  "settings.memory.saving": "Salvando…",
  "settings.memory.saved": "Salvo",
  "settings.memory.notSaved": "Não salvo",
  "settings.memory.saveError":
    "Não deu para salvar. Continue digitando para tentar de novo.",
  "settings.memory.readOnly": "Você pode ler esta memória, mas não alterá-la.",
  "settings.memory.updated": "Atualizada {time}",
  "settings.memory.notStarted": "Nada lembrado ainda",
  "settings.memory.conflict": "Esta memória mudou enquanto você editava.",
  "settings.memory.loadLatest": "Carregar a mais recente",
  "settings.memory.keepMine": "Manter a minha",
  "settings.memory.budget": "{percent}% do que os chats leem",
  "settings.memory.budgetOver": "Os chats só leem o começo",
  "settings.memory.budgetHint":
    "Os chats carregam os primeiros 16.000 caracteres. Mantenha isto como um índice curto e leve os detalhes para notas separadas.",
  "settings.memory.errorTitle": "Não deu para carregar a memória",
  "settings.memory.errorDescription":
    "Não deu para carregar os arquivos da organização. Talvez você não tenha acesso a eles.",
  "settings.memory.retry": "Tentar novamente",
  "settings.buckets.accessKeyIdLabel": "ID de chave de acesso",
  "settings.buckets.addBucket": "Adicionar bucket",
  "settings.buckets.addBucketButton": "Adicionar bucket",
  "settings.buckets.addS3Bucket": "Adicionar bucket S3",
  "settings.buckets.addingButton": "Adicionando\u2026",
  "settings.buckets.apiKeyHelperText":
    "Enviado como header x-api-key em cada chamada de atualiza\u00e7\u00e3o.",
  "settings.buckets.apiKeyLabel": "Chave API",
  "settings.buckets.bucketAdded": 'Bucket "{name}" adicionado',
  "settings.buckets.bucketLabel": "Bucket",
  "settings.buckets.bucketPlaceholder": "meu-bucket",
  "settings.buckets.bucketRemoved": 'Bucket "{name}" removido',
  "settings.buckets.bucketsConfigured": "{count} bucket(s) configurado(s)",
  "settings.buckets.cancelButton": "Cancelar",
  "settings.buckets.credentialsEncryptedDescription":
    "As credenciais s\u00e3o criptografadas em repouso e nunca retornadas pela API. Para Cloudflare R2, Google Cloud Storage ou MinIO, defina um endpoint personalizado.",
  "settings.buckets.credentialsLabel": "Credenciais",
  "settings.buckets.deleteButton": "Deletar {name}",
  "settings.buckets.descriptionLabel": "Descri\u00e7\u00e3o (opcional)",
  "settings.buckets.descriptionPlaceholder":
    "Para que este bucket \u00e9 usado?",
  "settings.buckets.emptyStateDescription":
    "Adicione um bucket compat\u00edvel com S3 (AWS S3, Cloudflare R2, Google Cloud Storage, MinIO). As chaves de acesso s\u00e3o criptografadas em repouso e nunca retornadas pela API.",
  "settings.buckets.endpointHelperText":
    "Obrigat\u00f3rio para provedores que n\u00e3o s\u00e3o AWS (R2, GCS, MinIO).",
  "settings.buckets.endpointLabel": "Endpoint (opcional)",
  "settings.buckets.endpointPlaceholder":
    "https://<account>.r2.cloudflarestorage.com",
  "settings.buckets.failedToAddBucket": "Falha ao adicionar bucket",
  "settings.buckets.failedToLoadConfigs":
    "Falha ao carregar configura\u00e7\u00f5es de arquivo: {error}",
  "settings.buckets.failedToLoadConfigsFallback":
    "Falha ao carregar configura\u00e7\u00f5es de arquivo",
  "settings.buckets.failedToRemoveBucket": "Falha ao remover bucket",
  "settings.buckets.forcePathStyleHelperText":
    "Obrigat\u00f3rio para Google Cloud Storage e a maioria das configura\u00e7\u00f5es do MinIO.",
  "settings.buckets.forcePathStyleLabel": "For\u00e7ar URLs path-style",
  "settings.buckets.managed": "Gerenciado",
  "settings.buckets.nameHelperText":
    "Letras, d\u00edgitos, underscore, ponto, h\u00edfen. \u00danico dentro da organiza\u00e7\u00e3o.",
  "settings.buckets.nameLabel": "Nome",
  "settings.buckets.namePlaceholder": "production-uploads",
  "settings.buckets.noBucketsConfigured": "Nenhum bucket ainda",
  "settings.buckets.pathStyle": "path-style",
  "settings.buckets.prefix": "prefixo: {prefix}",
  "settings.buckets.prefixHelperText":
    "Todas as chaves de objeto s\u00e3o escritas sob este prefixo. \u00datil para buckets multi-tenant ou credenciais escopo de um sub-path. Uma barra \u00e0 direita \u00e9 adicionada automaticamente.",
  "settings.buckets.prefixLabel": "Prefixo de chave (opcional)",
  "settings.buckets.prefixPlaceholder": "tenants/acme/",
  "settings.buckets.public": "p\u00fablico: {url}",
  "settings.buckets.publicUrlBaseHelperText":
    "Host usado para construir URLs p\u00fablicas retornadas pelo seletor (dom\u00ednio dev do R2, CDN, host personalizado). Deixe em branco para usar o host S3 do bucket (padr\u00e3o da AWS).",
  "settings.buckets.publicUrlBaseLabel": "Base de URL p\u00fablica (opcional)",
  "settings.buckets.publicUrlBasePlaceholder":
    "https://pub-xxxx.r2.dev ou https://cdn.example.com",
  "settings.buckets.refreshUrlHelperText":
    "Endpoint para o qual \u00e9 feito POST (com a chave API abaixo) para fornecer credenciais tempor\u00e1rias. Deve retornar accessKeyId, secretAccessKey, sessionToken e expiration.",
  "settings.buckets.refreshUrlLabel": "URL de atualiza\u00e7\u00e3o",
  "settings.buckets.refreshUrlPlaceholder":
    "https://admin.example.com/api/acme/s3-credentials",
  "settings.buckets.regionLabel": "Regi\u00e3o",
  "settings.buckets.regionPlaceholder": "us-east-1",
  "settings.buckets.removeBucketDescription":
    "Isto exclui as credenciais criptografadas para {name}. O bucket em si n\u00e3o \u00e9 afetado. Isto n\u00e3o pode ser desfeito.",
  "settings.buckets.removeBucketTitle":
    "Remover configura\u00e7\u00e3o do bucket?",
  "settings.buckets.removeButton": "Remover",
  "settings.buckets.removingButton": "Removendo\u2026",
  "settings.buckets.secretAccessKeyLabel": "Chave de acesso secreta",
  "settings.buckets.staticKeyHelperText":
    "Um ID de chave de acesso de longa dura\u00e7\u00e3o e segredo, usados conforme fornecidos.",
  "settings.buckets.staticKeyOption":
    "Par de chave est\u00e1tica (longa dura\u00e7\u00e3o)",
  "settings.buckets.stsSessionHelperText":
    "Armazena apenas um endpoint de atualiza\u00e7\u00e3o + chave API; credenciais de curta dura\u00e7\u00e3o s\u00e3o buscadas sob demanda e atualizadas automaticamente.",
  "settings.buckets.temporarySessionOption":
    "Sess\u00e3o tempor\u00e1ria (STS, auto-atualizada)",
  "settings.connectClients.copy": "Copiar",
  "settings.connectClients.otherClient": "Outro",
  "settings.connectClients.pageTitle": "Conectar",
  "settings.connectClients.skillDescription":
    "Instale a skill do Studio e faça login uma vez. Depois, seu agente usa os chats, agentes, tarefas e arquivos da Library desta org pela CLI decocms.",
  "settings.connectClients.skillInstallStep": "1. Instale a skill",
  "settings.connectClients.skillLoginHint":
    "Um navegador abre para aprovar o login. A sessão se renova sozinha.",
  "settings.connectClients.skillLoginStep": "2. Faça login",
  "settings.connectClients.skillNeedsBun": "Precisa do Bun.",
  "settings.connectClients.skillOtherAgentsHint":
    "O instalador pergunta em quais agentes adicionar a skill.",
  "settings.connectClients.skillTitle": "Conectar seu agente",
  "settings.connectForms.apiKeyField": "Chave API",
  "settings.connectForms.apiKeyRequired": "A chave API é obrigatória",
  "settings.connectForms.baseUrlField": "URL Base",
  "settings.connectForms.baseUrlPlaceholder": "http://localhost:4000/v1",
  "settings.connectForms.baseUrlRequired": "A URL base é obrigatória",
  "settings.connectForms.cancel": "Cancelar",
  "settings.connectForms.connectionSavedSuccess":
    "Conex\u00e3o salva com sucesso",
  "settings.connectForms.defaultKeyLabel": "Chave pessoal",
  "settings.connectForms.failedSaveConnection":
    "Falha ao salvar conex\u00e3o: {error}",
  "settings.connectForms.failedSaveKey": "Falha ao salvar chave: {error}",
  "settings.connectForms.hideApiKey": "Ocultar chave API",
  "settings.connectForms.keySavedSuccess": "Chave salva com sucesso",
  "settings.connectForms.labelField": "R\u00f3tulo",
  "settings.connectForms.labelPlaceholder": "Ex: Chave pessoal",
  "settings.connectForms.labelPlaceholderOpenAiCompatible":
    "Ex: Meu servidor compat\u00edvel com OpenAI",
  "settings.connectForms.labelPlaceholderPreset": "Ex: {name} prod, {name} dev",
  "settings.connectForms.optional": "opcional",
  "settings.connectForms.recommended": "recomendado",
  "settings.connectForms.saveConnection": "Salvar Conex\u00e3o",
  "settings.connectForms.saveKey": "Salvar Chave",
  "settings.connectForms.saving": "Salvando...",
  "settings.connectForms.showApiKey": "Mostrar chave API",
  "settings.connectProviderDialog.backButton": "Voltar",
  "settings.connectProviderDialog.backButtonLabel": "Voltar",
  "settings.connectProviderDialog.connectionTimedOutMessage":
    "Conex\u00e3o expirou",
  "settings.connectProviderDialog.defaultProviderName": "Provedor",
  "settings.connectProviderDialog.defaultTitle": "Adicionar chave de API",
  "settings.connectProviderDialog.oauthFailedMessage":
    "Falha na conex\u00e3o OAuth: {error}",
  "settings.connectProviderDialog.oauthPendingMessage":
    "Autorize a conex\u00e3o na janela de pop-up. Este chat ser\u00e1 fechado quando a autoriza\u00e7\u00e3o for conclu\u00edda.",
  "settings.connectProviderDialog.oauthSuccessMessage":
    "{provider} conectado com sucesso",
  "settings.connectProviderDialog.provisionPendingMessage": "Conectando\u2026",
  "settings.connectProviderDialog.provisionSuccessMessage":
    "{provider} conectado com sucesso",
  "settings.connectProviderDialog.retryButton": "Tentar novamente",
  "settings.connectProviderDialog.securityCheckFailedMessage":
    "Falha na verifica\u00e7\u00e3o de seguran\u00e7a: Token de estado n\u00e3o corresponde",
  "settings.connectProviderDialog.startOAuthFailedMessage":
    "Falha ao iniciar OAuth: {error}",
  "settings.agentTools.chatHarnessCodexTitle":
    "Usar Codex em novos chats no sandbox",
  "settings.agentTools.chatHarnessCodexDescription":
    "Novos chats rodam com Codex para membros que vinculam a assinatura do ChatGPT em Provedores de IA, ou para todos quando um provedor da API Responses está conectado. Com isto desligado, quem vincula o ChatGPT e nenhum plano Claude ou Copilot também usa Codex. Os outros chats usam o Claude Code. Os chats existentes mantêm seu runtime.",
  "settings.codexSubscription.connect": "Vincular",
  "settings.codexSubscription.connected": "Assinatura do ChatGPT vinculada",
  "settings.codexSubscription.disconnect": "Desconectar",
  "settings.codexSubscription.disconnected":
    "Assinatura do ChatGPT desconectada",
  "settings.codexSubscription.howTo":
    "Execute este comando na sua máquina, entre com o ChatGPT e cole o conteúdo de ~/.codex/auth.json:",
  "settings.codexSubscription.title": "ChatGPT para Codex",
  "settings.codexSubscription.tokenPlaceholder": "Cole o conteúdo de auth.json",
  "settings.claudeSubscription.connect": "Vincular",
  "settings.claudeSubscription.connected": "Assinatura Claude conectada",
  "settings.claudeSubscription.disconnect": "Desconectar",
  "settings.claudeSubscription.disconnected": "Assinatura Claude desconectada",
  "settings.claudeSubscription.howTo":
    "Gere um token na sua pr\u00f3pria m\u00e1quina com",
  "settings.claudeSubscription.title": "Claude Pro ou Max",
  "settings.claudeSubscription.tokenPlaceholder": "Cole seu token",
  "settings.githubCopilot.connect": "Vincular",
  "settings.githubCopilot.connected": "GitHub Copilot conectado",
  "settings.githubCopilot.disconnect": "Desconectar",
  "settings.githubCopilot.disconnected": "GitHub Copilot desconectado",
  "settings.githubCopilot.howTo":
    "Crie um token fine-grained do GitHub com a permiss\u00e3o Copilot Requests",
  "settings.githubCopilot.sharedBy":
    "Voc\u00ea est\u00e1 usando o plano GitHub Copilot da organiza\u00e7\u00e3o, compartilhado por {name}.",
  "settings.githubCopilot.ownPlanUsed":
    "Suas execu\u00e7\u00f5es usam o seu pr\u00f3prio plano. O plano compartilhado por {name} s\u00f3 vale para quem n\u00e3o vinculou um.",
  "settings.githubCopilot.shareTitle": "Compartilhar com a org",
  "settings.githubCopilot.shareDescription":
    "O compartilhamento s\u00f3 vale para os membros desta organiza\u00e7\u00e3o que n\u00e3o vincularam o pr\u00f3prio plano GitHub Copilot.",
  "settings.githubCopilot.shareTaken":
    "{name} j\u00e1 compartilha um plano. Para compartilhar o seu, pe\u00e7a que {name} pare de compartilhar primeiro.",
  "settings.githubCopilot.title": "GitHub Copilot",
  "settings.githubCopilot.tokenPlaceholder": "Cole seu token github_pat_\u2026",
  "settings.ownAccounts.more": "Mais ações",
  "settings.providerKeyRow.edit": "Editar",
  "settings.ownAccounts.title": "Suas contas",
  "settings.ownAccounts.cancel": "Cancelar",
  "settings.ownAccounts.addApiKey": "Adicionar chave de API",
  "settings.ownAccounts.linked": "Vinculado",
  "settings.ownAccounts.expired": "Expirado",
  "settings.decoCreditsHero.add": "Adicionar",
  "settings.decoCreditsHero.addCredits": "Adicionar cr\u00e9ditos",
  "settings.decoCreditsHero.amountPlaceholder": "50",
  "settings.decoCreditsHero.availableBalance":
    "Saldo de cr\u00e9dito dispon\u00edvel",
  "settings.decoCreditsHero.cancel": "Cancelar",
  "settings.decoCreditsHero.cancelButton": "Cancelar",
  "settings.decoCreditsHero.custom": "Personalizado",
  "settings.decoCreditsHero.decoAiGatewayAlt": "Deco AI Gateway",
  "settings.decoCreditsHero.disconnect": "Desconectar",
  "settings.decoCreditsHero.disconnectButton": "Desconectar",
  "settings.decoCreditsHero.disconnectDescription":
    "Isso remover\u00e1 o Deco AI Gateway deste espa\u00e7o de trabalho. Seu saldo de cr\u00e9dito \u00e9 preservado e estar\u00e1 dispon\u00edvel se você se reconectar.",
  "settings.decoCreditsHero.disconnectError": "Falha ao desconectar: {message}",
  "settings.decoCreditsHero.disconnectSuccess": "Deco AI Gateway desconectado",
  "settings.decoCreditsHero.disconnectTitle": "Desconectar Deco AI Gateway",
  "settings.decoCreditsHero.refreshBalance": "Atualizar saldo",
  "settings.decoCreditsHero.title": "Deco AI Gateway",
  "settings.planUsage.title": "Plano",
  "settings.planUsage.loadFailed":
    "Não foi possível ler o plano desta organização.",
  "settings.planUsage.retry": "Tentar novamente",
  "settings.planUsage.aiUsage": "Uso de IA",
  "settings.planUsage.usageUnavailable": "Indisponível",
  "settings.planUsage.used": "usado",
  "settings.plans.perMonth": "/ mês",
  "settings.planUsage.periodHint":
    "Reinicia no começo de cada ciclo de cobrança.",
  "settings.planUsage.noAiIncluded": "Sem uso de IA incluído.",
  "settings.planUsage.included": "Incluído no plano",
  "settings.planUsage.credits": "Créditos adicionados",
  "settings.planUsage.creditsInUse": "Em uso",
  "settings.planUsage.manageBilling": "Gerenciar cobrança",
  "settings.planUsage.portalFailed":
    "Não foi possível abrir a cobrança: {message}",
  "settings.planUsage.subscribe": "Assinar",
  "settings.planUsage.changePlan": "Mudar de plano",
  "settings.planUsage.changeFailed":
    "Não foi possível trocar o plano: {message}",
  "settings.planUsage.feature.cms": "CMS",
  "settings.planUsage.feature.chat": "Chat superagent",
  "settings.planUsage.feature.monitoring": "Analytics do site",
  "settings.planUsage.feature.kanban": "Kanban agêntico",
  "settings.planUsage.feature.model_choice": "Escolher o modelo",
  "settings.planUsage.feature.credits": "Créditos extras",
  "settings.planUsage.feature.diagnostic": "Deco Score",
  "settings.planUsage.feature.diagnostic_enriched": "Deco Score enriquecido",
  "settings.plans.title": "Planos",
  "settings.plans.loadFailed": "Não foi possível carregar os planos.",
  "settings.plans.currentPlan": "Plano atual",
  "settings.plans.firstMonthFree": "1º mês grátis",
  "settings.plans.startTrial": "Começar teste grátis",
  "settings.plans.custom.name": "Custom",
  "settings.plans.custom.description":
    "Para grandes times com contrato próprio",
  "settings.plans.custom.cta": "Fale com a gente",
  "settings.plans.managed": "Seu plano: {plan}. Fale com a gente para mudá-lo.",
  "settings.plans.invoice.cta": "Adicionar à minha fatura",
  "settings.plans.invoice.hint": "Começa hoje · cobrado na sua fatura da deco",
  "settings.plans.invoice.payByCard": "Pagar com cartão",
  "settings.plans.invoice.trialByCard": "Ou testar grátis no cartão",
  "settings.plans.invoice.title": "Adicionar o {plan} à sua fatura?",
  "settings.plans.invoice.confirm":
    "O {plan} começa agora e entra na sua próxima fatura da deco. Não precisa de cartão.",
  "settings.plans.invoice.confirmPrice":
    "O {plan} começa agora, e {price} por mês entram na sua próxima fatura da deco. Não precisa de cartão.",
  "settings.plans.invoice.cancel": "Cancelar",
  "settings.plans.invoice.switch": "Adicionar o {plan}",
  "settings.plans.invoice.added":
    "{plan} ativado. Ele entra na sua próxima fatura.",
  "settings.plans.invoice.current": "Cobrado na sua fatura da deco",
  "settings.plans.invoice.changeByContact":
    "Seu plano está na sua fatura, então a deco faz essa troca.",
  "settings.paywall.bullets.kanban.1":
    "Agentes que fazem o trabalho e movem os cards",
  "settings.paywall.bullets.kanban.2":
    "Um board que o time inteiro compartilha",
  "settings.paywall.bullets.kanban.3": "Colunas, tags e prioridades",
  "settings.paywall.bullets.allowance.1": "Uma franquia mensal que reinicia",
  "settings.paywall.bullets.allowance.2":
    "Compre créditos extras quando quiser",
  "settings.paywall.bullets.allowance.3": "Sua mensagem fica no composer",
  "settings.paywall.bullets.cms.1": "Edite conteúdo e layout",
  "settings.paywall.bullets.cms.2": "Preview ao vivo enquanto edita",
  "settings.paywall.bullets.cms.3": "Publique quando estiver do jeito certo",
  "settings.paywall.bullets.monitoring.1": "Pageviews, visitantes e origens",
  "settings.paywall.bullets.monitoring.2": "Taxa de cache, latência e erros",
  "settings.paywall.bullets.monitoring.3": "Tráfego por país e dispositivo",
  "settings.paywall.upgradeTitle": "{feature} vem com o {plan}",
  "settings.paywall.upgradeDescription":
    "Libera para todo mundo na organização.",
  "settings.paywall.description":
    "O plano desta organização não inclui {feature}. Troque de plano para liberar para todo mundo na org.",
  "settings.paywall.seePlans": "Ver planos",
  "settings.paywall.dismiss": "Agora não",
  "settings.paywall.serverRefusedFeature":
    "Seu plano não inclui este recurso. Peça a um owner para fazer upgrade, ou veja os planos.",
  "settings.paywall.serverRefusedBudget":
    "Esta organização usou todo o limite mensal de IA. O chat e as tarefas ficam pausados até fazer upgrade ou adicionar créditos.",

  "settings.decoCreditsHero.topUpFailed": "Recarga falhou: {message}",
  "settings.deleteOrganizationSection.cancel": "Cancelar",
  "settings.deleteOrganizationSection.dangerZone": "Zona de risco",
  "settings.deleteOrganizationSection.deleteButton": "Deletar",
  "settings.deleteOrganizationSection.deleteOrganizationAction":
    "Deletar organiza\u00e7\u00e3o",
  "settings.deleteOrganizationSection.deleteOrganizationDescription":
    "Apaga esta organização e todos os seus dados, para sempre.",
  "settings.deleteOrganizationSection.deleteOrganizationQuestion":
    "Deletar organização?",
  "settings.deleteOrganizationSection.deleteOrganizationTitle":
    "Deletar organiza\u00e7\u00e3o",
  "settings.deleteOrganizationSection.deleteWarning":
    "Isto ir\u00e1 deletar permanentemente todos os dados associados com {organizationName}. Esta a\u00e7\u00e3o n\u00e3o pode ser desfeita.",
  "settings.deleteOrganizationSection.deleting": "Deletando\u2026",
  "settings.deleteOrganizationSection.failedToDeleteOrganization":
    "Falha ao deletar organiza\u00e7\u00e3o",
  "settings.deleteOrganizationSection.organizationDeleted":
    "Organiza\u00e7\u00e3o deletada",
  "settings.deleteOrganizationSection.typeToConfirm":
    "Digite {organizationName} para confirmar:",
  "settings.domainSettings.addDnsRecordInstruction":
    "Adicione o registro DNS abaixo e verifique.",
  "settings.domainSettings.addDomain": "Adicionar dom\u00ednio",
  "settings.domainSettings.adding": "Adicionando\u2026",
  "settings.domainSettings.copied": "Copiado",
  "settings.domainSettings.dnsInstructions":
    "Adicione este registro TXT no seu provedor de DNS e clique em Verificar:",
  "settings.domainSettings.domainAdded": "Dom\u00ednio adicionado",
  "settings.domainSettings.domainPlaceholder": "acme.com",
  "settings.domainSettings.domainRemoved": "Dom\u00ednio removido",
  "settings.domainSettings.domainVerified": "Dom\u00ednio verificado",
  "settings.domainSettings.emailDomains": "Dom\u00ednios de e-mail",
  "settings.domainSettings.emailDomainsDescription":
    "Permita que pessoas com um dom\u00ednio de e-mail correspondente descubram e se juntem a esta organiza\u00e7\u00e3o.",
  "settings.domainSettings.failedAddDomain": "Falha ao adicionar dom\u00ednio",
  "settings.domainSettings.failedRemove": "Falha ao remover",
  "settings.domainSettings.failedUpdate": "Falha ao atualizar",
  "settings.domainSettings.failedVerify": "Falha ao verificar",
  "settings.domainSettings.joinMode": "Modo de entrada",
  "settings.domainSettings.joinModeHelpOff":
    "N\u00e3o detect\u00e1vel \u2014 ningu\u00e9m pode encontrar ou se juntar atrav\u00e9s deste dom\u00ednio.",
  "settings.domainSettings.joinModeHelpRequest":
    "Pessoas com um e-mail @{domain} verificado podem solicitar entrada; um administrador aprova.",
  "settings.domainSettings.joinModeOff": "Desativado",
  "settings.domainSettings.joinModeRequest": "Requer aprova\u00e7\u00e3o",
  "settings.domainSettings.joinModeUpdated": "Modo de entrada atualizado",
  "settings.domainSettings.pending": "Pendente",
  "settings.domainSettings.remove": "Remover",
  "settings.domainSettings.txt": "TXT",
  "settings.domainSettings.txtRecordNotFound":
    "Registro TXT n\u00e3o encontrado ainda \u2014 o DNS pode levar alguns minutos.",
  "settings.domainSettings.value": "valor",
  "settings.domainSettings.verified": "Verificado",
  "settings.domainSettings.verify": "Verificar",
  "settings.editProviderDialog.apiKey": "Chave de API",
  "settings.editProviderDialog.apiKeyRequiredForBaseUrlChange":
    "Informe a chave de API novamente para confirmar a mudança da URL base",
  "settings.editProviderDialog.baseUrl": "URL base",
  "settings.editProviderDialog.baseUrlPlaceholder": "http://localhost:4000/v1",
  "settings.editProviderDialog.cancel": "Cancelar",
  "settings.editProviderDialog.editTitle": "Editar {name}",
  "settings.editProviderDialog.failedToUpdate": "Falha ao atualizar: {error}",
  "settings.editProviderDialog.hideApiKey": "Ocultar chave de API",
  "settings.editProviderDialog.label": "R\u00f3tulo",
  "settings.editProviderDialog.labelPlaceholder": "p.ex. Chave pessoal",
  "settings.editProviderDialog.labelRequired":
    "R\u00f3tulo \u00e9 obrigat\u00f3rio",
  "settings.editProviderDialog.leaveBlankHint":
    "deixe em branco para manter atual",
  "settings.editProviderDialog.providerUpdated": "Provedor atualizado",
  "settings.editProviderDialog.save": "Salvar",
  "settings.editProviderDialog.saving": "Salvando...",
  "settings.editProviderDialog.showApiKey": "Mostrar chave de API",
  "settings.joinRequestsSection.approve": "Aprovar",
  "settings.joinRequestsSection.approveFailed": "Falha ao aprovar",
  "settings.joinRequestsSection.approved": "Solicita\u00e7\u00e3o aprovada",
  "settings.joinRequestsSection.deny": "Recusar",
  "settings.joinRequestsSection.denied": "Solicita\u00e7\u00e3o recusada",
  "settings.joinRequestsSection.denyFailed": "Falha ao recusar",
  "settings.joinRequestsSection.description":
    "Pessoas que solicitaram entrada por um dom\u00ednio em modo de aprova\u00e7\u00e3o.",
  "settings.joinRequestsSection.title": "Solicita\u00e7\u00f5es de entrada",
  "settings.review.title": "Revisores e merge",
  "settings.review.description":
    "O Reviewer roda no pull request de uma tarefa quando o card chega em Em Revisão.",
  "settings.review.reviewerTitle": "Reviewer",
  "settings.review.reviewerDescription":
    "Revisa o código com as skills de review do repositório, corrige o que encontra e testa a mudança no preview do deploy. Uma aprovação move o card para QA; o que não conseguir resolver volta para você.",
  "settings.review.cheapReviewerModelTitle":
    "Rodar os revisores em um modelo mais barato",
  "settings.review.cheapReviewerModelDescription":
    "Usa um modelo menor que o do Super Agent. Mais barato, talvez menos profundo.",
  "settings.review.autoMergeTitle": "Auto-merge",
  "settings.review.autoMergeDescription":
    "Mescla o pull request quando o card chega em Pronto para Deploy, sem esperar alguém clicar em Subir para produção.",
  "settings.review.autoResolveConflictsTitle":
    "Resolver conflitos de merge automaticamente",
  "settings.review.autoResolveConflictsDescription":
    "Quando um pull request em Pronto para Deploy conflita com a base, o Super Agent mescla a base e dá push. Segue o Auto-merge, a menos que você ajuste aqui.",
  "settings.review.autoAssignReportTasksTitle":
    "Atribuir tarefas do Deco Score ao Super Agent",
  "settings.review.autoAssignReportTasksDescription":
    "Tarefas criadas pelo Deco Score vão para o Super Agent em vez de ficarem sem responsável.",
  "settings.review.updateError":
    "N\u00e3o foi poss\u00edvel atualizar a configura\u00e7\u00e3o",
  "settings.taskPrompt.title": "System prompt",
  "settings.taskPrompt.fieldLabel": "Instru\u00e7\u00f5es",
  "settings.taskPrompt.placeholder":
    "ex.: Use pnpm, nunca npm. Nunca edite arquivos em src/generated/.",
  "settings.taskPrompt.save": "Salvar",
  "settings.taskPrompt.saved": "System prompt salvo",
  "settings.taskPrompt.failed":
    "N\u00e3o foi poss\u00edvel salvar o system prompt",
  "settings.taskPrompt.skillsLabel": "Skills em todas as colunas",
  "settings.agentTools.title": "Ferramentas do agente",
  "settings.agentTools.description":
    "O que os runs de agente de código alcançam além do repositório.",
  "settings.agentTools.orgMcpsTitle":
    "Dar aos runs as conexões MCP desta organização",
  "settings.agentTools.orgMcpsDescription":
    "O Super Agent e os revisores recebem todo MCP conectado. As ferramentas só carregam quando necessário, então mais conexões não ocupam o contexto.",
  "settings.agentTools.orgMcpsPickTitle":
    "Conex\u00f5es que os runs alcan\u00e7am",
  "settings.agentTools.orgMcpsPickDescription":
    "Desligue uma para deixá-la fora dos runs, por exemplo um MCP do tracker em que o run já reporta. Conexões novas começam ligadas.",
  "settings.agentTools.orgMcpsPickAriaLabel":
    "Deixar os runs alcan\u00e7arem {name}",
  "settings.agentTools.orgMcpsPickEmpty":
    "Esta organiza\u00e7\u00e3o ainda n\u00e3o tem conex\u00f5es MCP",
  "settings.agentTools.orgMcpsPickFailed":
    "N\u00e3o foi poss\u00edvel salvar quais conex\u00f5es os runs alcan\u00e7am",
  "settings.agentTools.orgMcpsPickSearch": "Buscar conex\u00f5es\u2026",
  "settings.agentTools.orgMcpsPickLoadFailed":
    "N\u00e3o foi poss\u00edvel carregar as conex\u00f5es MCP",
  "settings.agentTools.orgMcpsPickEnableAll": "Ligar todas",
  "settings.agentTools.orgMcpsPickDisableAll": "Desligar todas",
  "settings.agentTools.orgMcpsPickNoMatch":
    "Nenhuma conex\u00e3o corresponde a essa busca",
  "settings.agentTools.orgMcpsPickSave": "Salvar",
  "settings.agentTools.orgMcpsPickSaving": "Salvando\u2026",
  "settings.agentTools.orgMcpsPickDiscard": "Descartar",
  "settings.agentTools.orgMcpsPickSaved":
    "Conex\u00f5es que os runs alcan\u00e7am salvas",
  "settings.agentTools.chatRuntimeSection": "Chats",
  "settings.orgRoleDetail.addMember": "Adicionar Membro",
  "settings.orgRoleDetail.addMembersToGrantPermissions":
    "Adicione membros para conceder as permiss\u00f5es configuradas.",
  "settings.orgRoleDetail.addMembersToRole": "Adicionar Membros ao Papel",
  "settings.orgRoleDetail.addWithCount": "Adicionar ({count})",
  "settings.orgRoleDetail.added": "Adicionado",
  "settings.orgRoleDetail.allConnections": "Todas as conex\u00f5es",
  "settings.orgRoleDetail.allConnectionsDescription":
    "Todas as ferramentas de todas as conex\u00f5es, inclusive as adicionadas depois. Desmarque uma conex\u00e3o para deix\u00e1-la de fora.",
  "settings.orgRoleDetail.allModels": "Todos os modelos",
  "settings.orgRoleDetail.allOrgPermissions":
    "Todas as permiss\u00f5es da organiza\u00e7\u00e3o",
  "settings.orgRoleDetail.allProjects": "Todos os projetos",
  "settings.orgRoleDetail.allProjectsDescription":
    "Este papel pode acessar todos os projetos, inclusive os criados depois. Desmarque um projeto para escond\u00ea-lo deste papel, ou desative para escolher projetos espec\u00edficos.",
  "settings.orgRoleDetail.builtinRolePermissionsCannotBeChanged":
    "Permiss\u00f5es de papel integrado n\u00e3o podem ser alteradas",
  "settings.orgRoleDetail.cancel": "Cancelar",
  "settings.orgRoleDetail.createRole": "Criar função",
  "settings.orgRoleDetail.enabledCount": "{enabledCount}/{total} ativados",
  "settings.orgRoleDetail.excluded": "Excluída",
  "settings.orgRoleDetail.excludedTools": "Ferramentas excluídas",
  "settings.orgRoleDetail.excludedToolsDescription":
    "Negadas a este papel mesmo onde uma permissão as cobre: {tools}",
  "settings.orgRoleDetail.failedToSaveRole": "Falha ao salvar papel",
  "settings.orgRoleDetail.general": "Geral",
  "settings.orgRoleDetail.grantFullAccessToAllFeaturesBelow":
    "Conceder acesso completo a todos os recursos abaixo",
  "settings.orgRoleDetail.loadingModels": "Carregando modelos...",
  "settings.orgRoleDetail.mcpPermissions": "Permiss\u00f5es MCP",
  "settings.orgRoleDetail.members": "Membros",
  "settings.orgRoleDetail.membersUpdatedSuccessfully":
    "Membros atualizados com sucesso!",
  "settings.orgRoleDetail.models": "Modelos",
  "settings.orgRoleDetail.noLlmConnectionsConfigured":
    "Nenhuma conex\u00e3o LLM configurada",
  "settings.orgRoleDetail.noMembers": "Sem membros",
  "settings.orgRoleDetail.noMembersAvailable": "Nenhum membro dispon\u00edvel",
  "settings.orgRoleDetail.noMembersFound": "Nenhum membro encontrado",
  "settings.orgRoleDetail.noMembersMatch":
    'Nenhum membro corresponde a "{searchQuery}"',
  "settings.orgRoleDetail.noPermissionsMatch":
    'Nenhuma permiss\u00e3o corresponde a "{searchQuery}"',
  "settings.orgRoleDetail.noProjectsAvailable":
    "Nenhum projeto dispon\u00edvel",
  "settings.orgRoleDetail.noProjectsMatch":
    'Nenhum projeto corresponde a "{searchQuery}"',
  "settings.orgRoleDetail.organizationPermissions":
    "Permiss\u00f5es da Organiza\u00e7\u00e3o",
  "settings.orgRoleDetail.owner": "Propriet\u00e1rio",
  "settings.orgRoleDetail.ownerMembershipCannotBeChanged":
    "A associa\u00e7\u00e3o de propriet\u00e1rio n\u00e3o pode ser alterada",
  "settings.orgRoleDetail.projects": "Projetos",
  "settings.orgRoleDetail.removeMember": "Remover {name} do papel",
  "settings.orgRoleDetail.roleCreatedSuccessfully": "Papel criado com sucesso!",
  "settings.orgRoleDetail.roleName": "Nome do papel",
  "settings.orgRoleDetail.removedUnknownTools":
    "Ferramentas que o Studio n\u00e3o tem mais foram removidas: {tools}",
  "settings.orgRoleDetail.roleNameIsRequired":
    "Nome do papel \u00e9 obrigat\u00f3rio",
  "settings.orgRoleDetail.roleUpdatedSuccessfully":
    "Papel atualizado com sucesso!",
  "settings.orgRoleDetail.saveChanges": "Salvar Altera\u00e7\u00f5es",
  "settings.orgRoleDetail.saving": "Salvando...",
  "settings.orgRoleDetail.searchMcpServers": "Procurar servidores MCP...",
  "settings.orgRoleDetail.searchMembers": "Procurar membros...",
  "settings.orgRoleDetail.searchModels": "Procurar modelos...",
  "settings.orgRoleDetail.searchPermissions": "Procurar permiss\u00f5es...",
  "settings.orgRoleDetail.searchProjects": "Procurar projetos...",
  "settings.orgRoleDetail.selectMembersToAddToThisRole":
    "Selecione membros para adicionar a este papel.",
  "settings.orgRoleDetail.showMore": "Mostrar mais ({remaining} restantes)",
  "settings.orgRoleDetail.somethingWentWrong": "Algo deu errado",
  "settings.orgRoleDetail.unknown": "Desconhecido",
  "settings.orgRoleDetail.userIsDefaultRoleMessage":
    "Usu\u00e1rio \u00e9 o papel padr\u00e3o \u2014 membros n\u00e3o podem ser removidos dele; atribua outro papel para alterar seu acesso",
  "settings.orgSso.cancelButton": "Cancelar",
  "settings.orgSso.clientIdLabel": "ID do cliente",
  "settings.orgSso.clientIdPlaceholder": "seu-id-cliente",
  "settings.orgSso.clientSecretEditDescription":
    "Deixe em branco para manter atual",
  "settings.orgSso.clientSecretLabel": "Segredo do cliente",
  "settings.orgSso.clientSecretPlaceholder": "seu-segredo-cliente",
  "settings.orgSso.clientSecretRequiredError":
    "O segredo do cliente é obrigatório na primeira configuração",
  "settings.orgSso.configurationRemovedSuccess":
    "Configura\u00e7\u00e3o SSO removida",
  "settings.orgSso.configurationSavedSuccess":
    "Configura\u00e7\u00e3o SSO salva",
  "settings.orgSso.configureSsoButton": "Configurar SSO",
  "settings.orgSso.discoveryEndpointDescription":
    "Opcional. Detectado pelo issuer quando vazio.",
  "settings.orgSso.discoveryEndpointLabel": "Endpoint de descoberta",
  "settings.orgSso.discoveryEndpointPlaceholder":
    "Detectado automaticamente do issuer",
  "settings.orgSso.domainLabel": "Dom\u00ednio",
  "settings.orgSso.editConfigButton": "Editar configura\u00e7\u00e3o",
  "settings.orgSso.emailDomainDescription":
    "O domínio de e-mail que este provedor cobre.",
  "settings.orgSso.emailDomainLabel": "Domínio de e-mail",
  "settings.orgSso.emailDomainPlaceholder": "empresa.com",
  "settings.orgSso.enforceSsoDescription":
    "Exigir que todos os membros se autentiquem via SSO",
  "settings.orgSso.enforceSsoLabel": "For\u00e7ar SSO",
  "settings.orgSso.enforcementDisabledSuccess":
    "Aplica\u00e7\u00e3o de SSO desativada",
  "settings.orgSso.enforcementEnabledSuccess":
    "Aplica\u00e7\u00e3o de SSO ativada",
  "settings.orgSso.issuerUrlDescription":
    "A URL do issuer OIDC do seu provedor de identidade.",
  "settings.orgSso.issuerUrlLabel": "URL do issuer",
  "settings.orgSso.issuerUrlPlaceholder":
    "https://login.microsoftonline.com/{tenant}/v2.0",
  "settings.orgSso.loading": "Carregando...",
  "settings.orgSso.providerLabel": "Provedor",
  "settings.orgSso.removeButton": "Remover",
  "settings.orgSso.removeConfirmation":
    "Tem certeza de que deseja remover a configura\u00e7\u00e3o SSO?",
  "settings.orgSso.removeSsoConfigError":
    "Falha ao remover configura\u00e7\u00e3o SSO",
  "settings.orgSso.requiredFieldsError":
    "Issuer, ID do Cliente e Dom\u00ednio s\u00e3o obrigat\u00f3rios",
  "settings.orgSso.saveSsoConfigError":
    "Falha ao salvar configura\u00e7\u00e3o SSO",
  "settings.orgSso.savingButton": "Salvando...",
  "settings.orgSso.scopesLabel": "Escopos",
  "settings.orgSso.scopesPlaceholder": "openid email profile",
  "settings.orgSso.sectionTitle": "Single sign-on",
  "settings.orgSso.securityTitle": "Seguran\u00e7a",
  "settings.orgSso.testSsoButton": "Testar SSO",
  "settings.orgSso.toggleEnforcementError":
    "Falha ao alternar aplica\u00e7\u00e3o de SSO",
  "settings.orgSso.updateButton": "Atualizar",
  "settings.organizationForm.failedToReadImage": "Falha ao ler imagem",
  "settings.organizationForm.failedToUpdateOrg":
    "Falha ao atualizar organiza\u00e7\u00e3o",
  "settings.organizationForm.imageTooLarge": "Imagem deve ser menor que 2MB",
  "settings.organizationForm.logoDescription": "Recomendado: 256×256px.",
  "settings.organizationForm.logoTitle": "Logo",
  "settings.organizationForm.namePlaceholder": "Nome da organiza\u00e7\u00e3o",
  "settings.organizationForm.nameRequired": "O nome \u00e9 obrigat\u00f3rio",
  "settings.organizationForm.nameTitle": "Nome",
  "settings.organizationForm.nameTooLong": "O nome \u00e9 muito longo",
  "settings.organizationForm.updateSuccess":
    "Organiza\u00e7\u00e3o atualizada com sucesso",
  "settings.organizationForm.uploadLogoLabel":
    "Enviar logo da organiza\u00e7\u00e3o",
  "settings.organizationForm.urlDescription":
    "Usada em links e integrações de API, por isso não pode ser alterada.",
  "settings.organizationForm.urlTitle": "URL",
  "settings.providerKeyRow.addedTimeAgo": "{label} · adicionada há {time}",
  "settings.providerKeyRow.cancel": "Cancelar",
  "settings.providerKeyRow.claudeCode": "Claude Code",
  "settings.providerKeyRow.codex": "Codex",
  "settings.providerKeyRow.delete": "Excluir",
  "settings.providerKeyRow.deleteApiKey": "Excluir chave de API",
  "settings.providerKeyRow.failedToDeleteKey":
    "Falha ao excluir chave: {error}",
  "settings.providerKeyRow.keyDeleted": "Chave exclu\u00edda",
  "settings.roles.allConnections": "Todas as conex\u00f5es",
  "settings.roles.basicAccess": "Acesso b\u00e1sico",
  "settings.roles.builtIn": "Integrada",
  "settings.roles.cancel": "Cancelar",
  "settings.roles.columnMembers": "Membros",
  "settings.roles.columnPermissions": "Permiss\u00f5es",
  "settings.roles.columnRole": "Fun\u00e7\u00e3o",
  "settings.roles.columnType": "Tipo",
  "settings.roles.connectionCount": "{count} conex\u00e3o(\u00f5es)",
  "settings.permissionRequests.tab": "Pedidos de permissão",
  "settings.permissionRequests.title": "Aguardando você",
  "settings.permissionRequests.description":
    "Peça permissões que você não tem e mande o link para quem tem. Os agentes fazem os mesmos pedidos e mandam links assim para você.",
  "settings.permissionRequests.new": "Novo pedido",
  "settings.permissionRequests.waitingTitle": "Nada aguardando você",
  "settings.permissionRequests.waitingEmpty":
    "Os pedidos que você pode aprovar aparecem aqui.",
  "settings.permissionRequests.mineTitle": "Seus pedidos",
  "settings.permissionRequests.mineEmpty": "Você ainda não pediu nada.",
  "settings.permissionRequests.rowTitle": "{count} permissões",
  "settings.permissionRequests.rowTitleOne": "1 permissão",
  "settings.permissionRequests.rowTitleFromOne": "{name} pede 1 permissão",
  "settings.permissionRequests.rowTitleFrom": "{name} pede {count} permissões",
  "settings.permissionRequests.badgeTemporary": "Temporário · {duration}",
  "settings.permissionRequests.badgeRole": "Função {role} · permanente",
  "settings.permissionRequests.durationMinutes": "{count} minutos",
  "settings.permissionRequests.filter.all": "Todos",
  "settings.permissionRequests.filter.temporary_grant": "Acessos temporários",
  "settings.permissionRequests.filter.role_grant": "Mudanças de função",
  "settings.permissionRequests.open": "Abrir",
  "settings.permissionRequests.newTitle": "Pedir permissões",
  "settings.permissionRequests.newDescription":
    "Escolha o que precisa e diga por quê. Você recebe um link para mandar a quem tem essas permissões.",
  "settings.permissionRequests.kindLabel": "O que você está pedindo",
  "settings.permissionRequests.kind.temporary_grant": "Acesso temporário",
  "settings.permissionRequests.kind.role_grant": "Acrescentar à minha função",
  "settings.permissionRequests.kindHint.temporary_grant":
    "Uma chave só com estas permissões, por tempo limitado. Você a pega uma vez.",
  "settings.permissionRequests.kindHint.role_grant":
    "Entram na sua função customizada de vez. Um owner ou admin aprova.",
  "settings.permissionRequests.toolsLabel": "Permissões",
  "settings.permissionRequests.reasonLabel": "Motivo",
  "settings.permissionRequests.reasonPlaceholder":
    "O que você vai fazer com isso, para quem aprova poder decidir.",
  "settings.permissionRequests.durationLabel": "Por quanto tempo",
  "settings.permissionRequests.duration.30": "30 minutos",
  "settings.permissionRequests.duration.60": "1 hora",
  "settings.permissionRequests.duration.1440": "1 dia",
  "settings.permissionRequests.duration.10080": "7 dias",
  "settings.permissionRequests.create": "Criar link",
  "settings.permissionRequests.creating": "Criando…",
  "settings.permissionRequests.cancel": "Cancelar",
  "settings.permissionRequests.done": "Pronto",
  "settings.permissionRequests.linkReady":
    "Mande este link para quem tem estas permissões. Ele vale por 7 dias.",
  "settings.permissionRequests.linkLabel": "Link do pedido",
  "settings.permissionRequests.status.pending": "Pendente",
  "settings.permissionRequests.status.approved": "Aprovado",
  "settings.permissionRequests.status.denied": "Recusado",
  "settings.permissionRequests.status.expired": "Vencido",
  "settings.roles.createRole": "Nova função",
  "settings.roles.createRoleGetStarted":
    "Crie uma fun\u00e7\u00e3o para come\u00e7ar.",
  "settings.roles.custom": "Personalizada",
  "settings.roles.delete": "Excluir",
  "settings.roles.deleteRoleConfirm":
    'Tem certeza que deseja excluir a fun\u00e7\u00e3o "{role}"? Esta a\u00e7\u00e3o n\u00e3o pode ser desfeita.',
  "settings.roles.deleteRoleTitle": "Excluir Fun\u00e7\u00e3o",
  "settings.roles.deletedSuccessfully":
    "Fun\u00e7\u00e3o exclu\u00edda com sucesso!",
  "settings.roles.failedToLoad": "Falha ao carregar fun\u00e7\u00f5es",
  "settings.roles.fullAccess": "Acesso completo",
  "settings.roles.fullOrgAccess": "Acesso completo da organiza\u00e7\u00e3o",
  "settings.roles.noPermissions": "Sem permiss\u00f5es",
  "settings.roles.noRoles": "Sem fun\u00e7\u00f5es",
  "settings.roles.noRolesFound": "Nenhuma fun\u00e7\u00e3o encontrada",
  "settings.roles.noRolesMatchSearch":
    'Nenhuma fun\u00e7\u00e3o corresponde a "{search}"',
  "settings.roles.orgPermsCount": "{count} permiss\u00e3o(\u00f5es) da org",
  "settings.roles.pageTitle": "Fun\u00e7\u00f5es",
  "settings.roles.roleAdmin": "Administrador",
  "settings.roles.roleOwner": "Propriet\u00e1rio",
  "settings.roles.roleUser": "Usu\u00e1rio",
  "settings.roles.searchPlaceholder": "Pesquisar fun\u00e7\u00f5es...",
  "settings.apiKeys.accessLabel": "Acesso",
  "settings.apiKeys.accessReadOnly": "Somente leitura",
  "settings.apiKeys.accessReadOnlyDescription":
    "As {count} ferramentas do Studio que nunca alteram dados. Ferramentas novas ficam de fora.",
  "settings.apiKeys.accessCustom": "Escolher ferramentas",
  "settings.apiKeys.accessCustomDescription":
    "Só as ferramentas do Studio e das conexões que você marcar. Ferramentas novas ficam de fora.",
  "settings.apiKeys.accessFull": "Acesso total",
  "settings.apiKeys.accessFullDescription":
    "Todas as ferramentas, inclusive as que apagam dados e as que forem lançadas depois.",
  "settings.apiKeys.expired": "Expirada",
  "settings.apiKeys.expiredOn": "Expirou em {date}",
  "settings.apiKeys.expiresOn": "Expira em {date}",
  "settings.apiKeys.expiryDays": "{days} dias",
  "settings.apiKeys.expiryLabel": "Validade",
  "settings.apiKeys.expiryNever": "Sem validade",
  "settings.apiKeys.expiryYear": "1 ano",
  "settings.apiKeys.neverExpires": "Sem validade",
  "settings.apiKeys.readOnlyBadge": "Leitura",
  "settings.apiKeys.toolCount": "{count} ferramentas",
  "settings.apiKeys.studioTools": "Studio",
  "settings.apiKeys.toolsGroupCount": "{count}/{total}",
  "settings.apiKeys.toolsNone": "Nenhuma ferramenta",
  "settings.apiKeys.toolsSelectGroup":
    "Selecionar todas as ferramentas de {name}",
  "settings.apiKeys.toolsSelected": "{count} selecionadas",
  "settings.apiKeys.toolsLoadFailed":
    "Não foi possível carregar a lista de ferramentas. Feche e tente de novo.",
  "settings.apiKeys.toolsSearch": "Buscar ferramentas…",
  "settings.apiKeys.cancelButton": "Cancelar",
  "settings.apiKeys.copied": "Copiado para a área de transferência",
  "settings.apiKeys.copyKey": "Copiar chave",
  "settings.apiKeys.createButton": "Criar chave",
  "settings.apiKeys.createdAt": "Criada em {date}",
  "settings.apiKeys.createdDescription":
    "Copie esta chave agora — ela não será mostrada novamente.",
  "settings.apiKeys.createdTitle": "Chave de API criada",
  "settings.apiKeys.creatingButton": "Criando…",
  "settings.apiKeys.deleteDescription":
    "Qualquer aplicação usando esta chave perderá acesso imediatamente. Isso não pode ser desfeito.",
  "settings.apiKeys.deleteKey": "Excluir chave",
  "settings.apiKeys.deleteTitle": 'Excluir "{name}"?',
  "settings.apiKeys.done": "Concluído",
  "settings.apiKeys.emptyDescription":
    "Crie uma chave para autenticar aplicações externas nesta organização.",
  "settings.apiKeys.emptyTitle": "Nenhuma chave de API ainda",
  "settings.apiKeys.failedToCreateKey": "Falha ao criar chave de API",
  "settings.apiKeys.failedToDeleteKey": "Falha ao excluir chave de API",
  "settings.apiKeys.failedToLoadError":
    "Falha ao carregar chaves de API: {error}",
  "settings.apiKeys.keyDeleted": 'Chave de API "{name}" excluída',
  "settings.apiKeys.loading": "Carregando chaves de API…",
  "settings.apiKeys.nameLabel": "Nome",
  "settings.apiKeys.namePlaceholder": "Minha integração",
  "settings.apiKeys.newKey": "Nova chave",
  "settings.apiKeys.newKeyDescription":
    "Dê à chave só as ferramentas de que ela precisa. Quem tiver a chave pode usá-las, mesmo se ela vazar.",
  "settings.apiKeys.newKeyTitle": "Nova chave de API",
  "settings.apiKeys.sectionDescription":
    "Para scripts e clientes que não conseguem entrar pelo navegador.",
  "settings.apiKeys.sectionTitle": "Chaves de API",
  "settings.secrets.cancelButton": "Cancelar",
  "settings.secrets.createButton": "Criar segredo",
  "settings.secrets.creatingButton": "Criando\u2026",
  "settings.secrets.deleteButton": "Excluir segredo",
  "settings.secrets.deleteDescription":
    "O que ainda usa este segredo pelo nome deixa de receber o valor. Não dá para desfazer.",
  "settings.secrets.deleteTitle": 'Excluir "{name}"?',
  "settings.secrets.descriptionLabel": "Descri\u00e7\u00e3o (opcional)",
  "settings.secrets.descriptionPlaceholder":
    "Para que \u00e9 usado este segredo?",
  "settings.secrets.emptyDescription":
    "Armazene chaves de API, tokens e outros valores sens\u00edveis. Os valores s\u00e3o criptografados em repouso e nunca retornados pela API.",
  "settings.secrets.emptyTitle": "Nenhum segredo ainda",
  "settings.secrets.failedToCreateSecret": "Falha ao criar segredo",
  "settings.secrets.failedToDeleteSecret": "Falha ao excluir segredo",
  "settings.secrets.failedToLoadError": "Falha ao carregar segredos: {error}",
  "settings.secrets.nameHelp":
    "Letras, d\u00edgitos, sublinhado, ponto, h\u00edfen. Sem distin\u00e7\u00e3o entre mai\u00fasculas e min\u00fasculas dentro do seu escopo.",
  "settings.secrets.nameLabel": "Nome",
  "settings.secrets.namePlaceholder": "STRIPE_API_KEY",
  "settings.secrets.newSecret": "Novo segredo",
  "settings.secrets.newSecretDescription":
    "Armazenado criptografado no cofre de credenciais. Escolha quem pode l\u00ea-lo.",
  "settings.secrets.newSecretTitle": "Novo segredo",
  "settings.secrets.scopeLabel": "Escopo",
  "settings.secrets.scopeOrganization": "Organiza\u00e7\u00e3o",
  "settings.secrets.scopeOrganizationDescription":
    "Organiza\u00e7\u00e3o \u2014 vis\u00edvel para todos os membros",
  "settings.secrets.scopePrivate": "Privado",
  "settings.secrets.scopePrivateDescription":
    "Privado \u2014 vis\u00edvel apenas para mim",
  "settings.secrets.secretCreated": 'Segredo "{name}" criado',
  "settings.secrets.secretDeleted": 'Segredo "{name}" excluído',
  "settings.secrets.secretsCountSingular": "{count} segredo armazenado",
  "settings.secrets.secretsCountPlural": "{count} segredos armazenados",
  "settings.secrets.sectionOrganization": "Organiza\u00e7\u00e3o",
  "settings.secrets.sectionPrivate": "Privado para mim",
  "settings.secrets.valueLabel": "Valor",
  "settings.simpleModeSection.defaultBadge": "Padr\u00e3o",
  "settings.simpleModeSection.defaultModels": "Modelos padr\u00e3o",
  "settings.simpleModeSection.description":
    "Os modelos marcados como Padr\u00e3o s\u00e3o os recomendados e mudam quando a recomenda\u00e7\u00e3o muda. Escolha um modelo para mant\u00ea-lo.",
  "settings.simpleModeSection.failedToSave": "Falha ao salvar: {error}",
  "settings.simpleModeSection.notAvailableWithCurrentProvider":
    "N\u00e3o dispon\u00edvel com o provedor atual",
  "settings.simpleModeSection.pickModel": "Escolher modelo",
  "settings.simpleModeSection.saved": "Salvo",
  "settings.simpleModeSection.saving": "Salvando\u2026",
  "settings.simpleModeSection.tierDeepResearch": "Pesquisa aprofundada",
  "settings.simpleModeSection.tierFast": "R\u00e1pido",
  "settings.simpleModeSection.tierImage": "Imagem",
  "settings.simpleModeSection.tierSmart": "Inteligente",
  "settings.simpleModeSection.tierThinking": "Reflexivo",
  "settings.simpleModeSection.tierWebSearch": "Busca na web",
  "settings.simpleModeSection.useDefault": "Usar padr\u00e3o",
  "settings.aiProviders.groupChat": "Chat e tarefas",
  "settings.aiProviders.groupMedia": "Só imagens e busca na web",
  "settings.aiProviders.customOpenAiCompatible":
    "OpenAI-compat\u00edvel personalizado",
  "settings.aiProviders.customOpenAiDescription":
    "Traga seu pr\u00f3prio servidor de modelos (avan\u00e7ado)",

  "settings.infraBilling.noSites":
    "Esta organização ainda não é dona de nenhum site deco.cx.",
  "settings.infraBilling.siteLabel": "Sites",
  "settings.infraBilling.pickASite": "Selecione ao menos um site.",
  "settings.infraBilling.tooManySites":
    "Mostrando os primeiros {count} sites. Selecione sites específicos para ver os demais.",
  "settings.infraBilling.noTeam":
    "Estes sites não estão vinculados a um time de cobrança legado.",
  "settings.infraBilling.partialTeam":
    "O time legado deste site também cobra sites fora desta organização, então o plano e as faturas não aparecem aqui.",
  "settings.infraBilling.billingUnavailable":
    "Plano e faturas estão temporariamente indisponíveis.",
  "settings.infraBilling.monthLabel": "Mês",
  "settings.infraBilling.warehouseUnavailable":
    "Não foi possível ler os dados de uso, então os números abaixo estão incompletos.",
  "settings.infraBilling.summaryTitle": "Resumo",
  "settings.infraBilling.billingTitle": "Cobrança",
  "settings.infraBilling.openBalance": "Em aberto",
  "settings.infraBilling.nextDue": "Próximo vencimento",
  "settings.infraBilling.nothingOpen": "Nada em aberto",
  "settings.infraBilling.overdueCount": "{count} em atraso",
  "settings.infraBilling.showAllInvoices": "Ver todas as {count} faturas",
  "settings.infraBilling.showFewerInvoices": "Ver menos",
  "settings.infraBilling.requestsDescriptionWithRatio":
    "Requisições de CDN e da infraestrutura compartilhada. {ratio} por pageview.",
  "settings.infraBilling.metricsTitle": "Métricas",
  "settings.infraBilling.currentPlan": "Plano atual",
  "settings.infraBilling.nextBilling": "Próxima cobrança",
  "settings.infraBilling.manageButton": "Gerenciar",
  "settings.infraBilling.portalError":
    "Não foi possível abrir o portal de cobrança: {message}",
  "settings.infraBilling.plan.free": "Free",
  "settings.infraBilling.plan.pro": "Pro",
  "settings.infraBilling.plan.enterprise": "Enterprise",
  "settings.infraBilling.pageviews": "Pageviews",
  "settings.infraBilling.pageviewsDescription":
    "Páginas entregues a visitantes neste mês.",
  "settings.infraBilling.requests": "Requisições",
  "settings.infraBilling.requestsDescription":
    "Requisições de CDN e da infraestrutura compartilhada.",
  "settings.infraBilling.dataTransfer": "Transferência de dados",
  "settings.infraBilling.dataTransferDescription":
    "Banda entregue pela edge e pela origem.",
  "settings.infraBilling.noInvoices": "Nenhuma fatura emitida para este time.",
  "settings.infraBilling.invoiceReference": "Referência",
  "settings.infraBilling.invoiceDue": "Vencimento",
  "settings.infraBilling.invoiceAmount": "Valor",
  "settings.infraBilling.invoiceStatus": "Status",
  "settings.infraBilling.invoiceDocuments": "Documentos",
  "settings.infraBilling.invoiceNf": "Nota fiscal",
  "settings.infraBilling.invoiceBankSlip": "Boleto",
  "settings.infraBilling.invoiceBankTransfer": "Transferência",
  "settings.infraBilling.statusPaid": "Paga",
  "settings.infraBilling.statusOverdue": "Vencida",
  "settings.infraBilling.statusPending": "Pendente",
  "settings.gitCredentials.title": "Credenciais git",
  "settings.gitCredentials.description":
    "Tokens que deixam os sandboxes baixarem repositórios e dependências privadas, como submódulos ou pacotes privados de npm, go, pub ou cargo. Escolha um segredo por host.",
  "settings.gitCredentials.addCredential": "Adicionar credencial",
  "settings.gitCredentials.cancel": "Cancelar",
  "settings.gitCredentials.createNewSecret": "Criar novo segredo",
  "settings.gitCredentials.createNewSecretAriaLabel": "Criar novo segredo",
  "settings.gitCredentials.createNewSecretDescription":
    "Armazenado criptografado. A credencial referencia o segredo pelo id, e o valor nunca sai do servidor.",
  "settings.gitCredentials.createNewSecretTitle": "Criar novo segredo",
  "settings.gitCredentials.descriptionLabel": "Descrição (opcional)",
  "settings.gitCredentials.descriptionPlaceholder":
    "Para que este token é usado?",
  "settings.gitCredentials.failedToLoadSecrets": "Falha ao carregar segredos",
  "settings.gitCredentials.failedToSave": "Falha ao salvar as credenciais git",
  "settings.gitCredentials.failedToSaveSecret": "Falha ao salvar",
  "settings.gitCredentials.hostAriaLabel": "Host da credencial git {index}",
  "settings.gitCredentials.hostInvalidMessage":
    "Nome de host simples, ex.: github.com (sem esquema ou caminho).",
  "settings.gitCredentials.hostPlaceholder": "github.com",
  "settings.gitCredentials.maxReached":
    "Você atingiu o limite de {max} credenciais git. Remova uma para adicionar outra.",
  "settings.gitCredentials.nameLabel": "Nome",
  "settings.gitCredentials.namePlaceholder": "GITHUB_DEPS_PAT",
  "settings.gitCredentials.nameHelperText":
    "Letras, dígitos, underscore, ponto, hífen.",
  "settings.gitCredentials.noSecretsYet":
    'Nenhum segredo ainda. Use o "+" para criar um.',
  "settings.gitCredentials.pickSecretPlaceholder": "Escolha um segredo…",
  "settings.gitCredentials.remove": "Remover",
  "settings.gitCredentials.removeAriaLabel": "Remover credencial git",
  "settings.gitCredentials.saveSecret": "Salvar segredo",
  "settings.gitCredentials.saving": "Salvando…",
  "settings.gitCredentials.secretAriaLabel":
    "Segredo da credencial git {index}",
  "settings.gitCredentials.scopeLabel": "Escopo",
  "settings.gitCredentials.scopeOrganization":
    "Organização, visível para todos os membros",
  "settings.gitCredentials.scopePrivate": "Privado, visível só para mim",
  "settings.gitCredentials.secretSaved": 'Segredo "{name}" salvo',
  "settings.gitCredentials.tokenExposureWarning":
    "O token é instalado na configuração git do sandbox durante a sessão, então comandos e agentes executados lá podem usá-lo. Restrinja-o aos repositórios necessários.",
  "settings.gitCredentials.tokenLabel": "Token de acesso pessoal",
  "settings.gitCredentials.tokenPlaceholder": "Cole seu token",
} satisfies Record<keyof typeof settingsEn, string>;
