import type { sandbox as sandboxEn } from "../en/sandbox.ts";

export const sandbox = {
  "sandbox.appEditor.createdSection": 'Seção "{name}" criada',
  "sandbox.appEditor.editingBreadcrumb": "Trilha de navegação de edição",
  "sandbox.appEditor.failedAddSection": "Não foi possível adicionar a seção",
  "sandbox.appEditor.schemaAwaitsBuild":
    "Instalado. As configurações aparecem depois que o site for buildado com este app — o schema é gerado a partir do módulo do próprio app.",
  "sandbox.appEditor.installNeedsCodingSession":
    "Inicie uma sessão de código para instalar apps.",
  "sandbox.appEditor.noEditableSchema":
    "Nenhum schema editável foi encontrado para este app.",
  "sandbox.appInstallPanel.flagOff":
    "A instalação de apps está desligada nesta organização. Um admin pode ligar em Configurações → Geral → Editor do site.",
  "sandbox.appInstallPanel.install": "Instalar",
  "sandbox.appInstallPanel.oneAtATime":
    "Outro app está instalando — espere terminar para instalar este.",
  "sandbox.appInstallPanel.sessionLoading":
    "Ainda lendo esta sessão — o botão volta em instantes.",
  "sandbox.appInstallPanel.installing": "Instalando…",
  "sandbox.appInstallPanel.notInstallable":
    "Este app vem do código do próprio site, não do registro — não há o que instalar por aqui.",
  "sandbox.appInstallPanel.unavailable":
    "Instalar apps não está disponível nesta sessão.",
  "sandbox.appInstallPanel.writesDeno":
    "A instalação adiciona apps/{vendor}/{app}.ts e o bloco do app nesta branch.",
  "sandbox.appInstallPanel.writesTanstack":
    "A instalação adiciona src/apps/{vendor}/{app}.ts, o pacote do app, sua entrada no APP_REGISTRY e o bloco do app nesta branch.",
  "sandbox.availableSectionEditor.editingBreadcrumb":
    "Trilha de navegação de edição",
  "sandbox.availableSectionEditor.localEditsHint":
    "{typeLabel} — edições permanecem locais até que você salve isto como uma seção global.",
  "sandbox.availableSectionEditor.noEditableFields":
    "Nenhum campo editável para esta seção.",
  "sandbox.availableSectionEditor.saveAsGlobalSection":
    "Salvar como seção global",
  "sandbox.autonomous.noAiProvider":
    "Esta organização não tem provedor de IA conectado — conecte um em Configurações → Provedores de IA para usar isto",
  "sandbox.blockDocument.addBlock": "Adicionar bloco",
  "sandbox.blockPicker.blocksLabel": "Blocos",
  "sandbox.blockPicker.customBlocksLabel": "Blocos personalizados",
  "sandbox.blockPicker.insertBlockButton": "Inserir bloco",
  "sandbox.blockPicker.noBlocksFound": "Nenhum bloco encontrado.",
  "sandbox.blockPicker.searchPlaceholder": "Pesquisar blocos…",
  "sandbox.blogBrand.addCompetitor": "Adicionar concorrente",
  "sandbox.blogBrand.addDo": "Adicionar orientação",
  "sandbox.blogBrand.addDont": "Adicionar restrição",
  "sandbox.blogBrand.addValue": "Adicionar valor",
  "sandbox.blogBrand.audienceLabel": "Público-alvo",
  "sandbox.blogBrand.companyNameLabel": "Nome da marca",
  "sandbox.blogBrand.competitorsBodyPlaceholder":
    "Como se posicionam, e onde esta marca se diferencia",
  "sandbox.blogBrand.competitorsHint":
    "Marca não cita concorrente na própria copy, então estes vêm de uma busca na web quando sua organização tem uma configurada.",
  "sandbox.blogBrand.competitorsLabel": "Concorrentes",
  "sandbox.blogBrand.competitorsNamePlaceholder": "Nome do concorrente",
  "sandbox.blogBrand.descriptionLabel": "O que a marca faz",
  "sandbox.blogBrand.dontsBodyPlaceholder":
    "O que não fazer, e por quê — ex.: nunca escreva preço em bloco de texto, use um ProductCard",
  "sandbox.blogBrand.dontsHint":
    "Palavras, afirmações, formatos e temas proibidos. Cada um tem um nome e a regra em si.",
  "sandbox.blogBrand.dontsNamePlaceholder": "Sobre o que é esta restrição",
  "sandbox.blogBrand.dosBodyPlaceholder":
    "A instrução em si — ex.: abra com o problema do cliente, nunca com a empresa",
  "sandbox.blogBrand.dosHint":
    "Instruções que todo post gerado deve seguir. Escreva instruções, não adjetivos.",
  "sandbox.blogBrand.dosNamePlaceholder": "Sobre o que é esta regra",
  "sandbox.blogBrand.addPolicy": "Adicionar política",
  "sandbox.blogBrand.addSpecialDate": "Adicionar data",
  "sandbox.blogBrand.addVocabulary": "Adicionar palavra",
  "sandbox.blogBrand.keywordsHint":
    "Os termos pelos quais a marca quer ser encontrada — o que alguém digita procurando o que ela vende. Enter ou vírgula adiciona.",
  "sandbox.blogBrand.keywordsLabel": "Palavras-chave da marca",
  "sandbox.blogBrand.keywordsPlaceholder": "Escreva um termo e tecle Enter",
  "sandbox.blogBrand.removeKeyword": "Remover termo",
  "sandbox.blogBrand.phaseResearching": "Pesquisando a marca na web…",
  "sandbox.blogBrand.policiesBodyPlaceholder":
    "Os termos, com os números e condições reais",
  "sandbox.blogBrand.policiesHint":
    "Trocas, frete, garantia. Fatos que um post pode precisar afirmar — copie os números exatamente.",
  "sandbox.blogBrand.policiesLabel": "Políticas comerciais",
  "sandbox.blogBrand.policiesNamePlaceholder": "Qual política",
  "sandbox.blogBrand.specialDatesBodyPlaceholder":
    "O que esta data significa para esta marca — o que ela vende, o que ela diz",
  "sandbox.blogBrand.specialDatesHint":
    "Os momentos comerciais em torno dos quais o ano da marca gira — os próprios e o calendário do varejo. Não é um pin no calendário: as datas mudam a cada ano.",
  "sandbox.blogBrand.specialDatesLabel": "Datas especiais",
  "sandbox.blogBrand.specialDatesNamePlaceholder": "O nome da data",
  "sandbox.blogBrand.vocabularyBodyPlaceholder":
    "O que ela nomeia, e qual palavra ela substitui",
  "sandbox.blogBrand.vocabularyHint":
    "As palavras próprias da marca, e as comuns que elas substituem. Um post usando a palavra substituída soa como impostor.",
  "sandbox.blogBrand.vocabularyLabel": "Vocabulário",
  "sandbox.blogBrand.vocabularyNamePlaceholder": "A palavra a usar",
  "sandbox.blogBrand.extractReplaced": "{count} campo(s) reescrito(s)",
  "sandbox.blogBrand.fillDialogDescription":
    "Parte disso já está escrita. Escolha no que o preenchimento pode mexer.",
  "sandbox.blogBrand.fillDialogTitle": "Preencher o contexto",
  "sandbox.blogBrand.fillOnlyEmpty": "Só o que está vazio",
  "sandbox.blogBrand.fillOnlyEmptyHint":
    "Mantém tudo o que você escreveu exatamente como está, e preenche os campos em branco ao redor.",
  "sandbox.blogBrand.fillReplace": "Começar do zero",
  "sandbox.blogBrand.fillReplaceHint":
    "Reescreve todo campo para o qual o modelo tiver resposta. O que você escreveu ali se perde; um campo que ele não souber responder mantém o valor atual.",
  "sandbox.blogBrand.addVoiceExample": "Adicionar frase",
  "sandbox.blogBrand.voiceExamplesDoesNotSound": "Não soa como a marca",
  "sandbox.blogBrand.voiceExamplesHint":
    "Uma voz se mostra mais rápido do que se descreve. Cole frases reais e marque cada uma: as que soam como a marca são o que um post gerado deve acompanhar, e as que não soam são o que delimita até onde as primeiras vão.",
  "sandbox.blogBrand.voiceExamplesLabel": "Frases-exemplo",
  "sandbox.blogBrand.voiceExamplesPlaceholder": "Cole uma frase",
  "sandbox.blogBrand.voiceExamplesSounds": "Soa como a marca",
  "sandbox.blogBrand.extractButton": "Preencher",
  "sandbox.blogBrand.extractFailed":
    "Não foi possível ler a marca a partir do conteúdo deste site",
  "sandbox.blogBrand.extractAllDiscarded":
    "Nada foi preenchido — tudo o que foi encontrado ficou abaixo da barra de confiança. A evidência são as páginas do próprio site; páginas rasas dão respostas rasas.",
  "sandbox.blogBrand.extractDiscarded":
    "{count} informação(ões) descartada(s) por baixa confiança ou relevância",
  "sandbox.blogBrand.extractFilled": "{count} campo(s) vazio(s) preenchido(s)",
  "sandbox.blogBrand.extractHint":
    "Lê {count} bloco(s) deste site — posts existentes primeiro, porque é a marca escrevendo post de verdade.",
  "sandbox.blogBrand.extractNoContent":
    "Ainda não há conteúdo para ler. Escreva um post, ou preencha os campos abaixo à mão.",
  "sandbox.blogBrand.extractNothingEmpty":
    "Nada a preencher — todos os campos já têm valor. Limpe um campo para preenchê-lo novamente.",
  "sandbox.blogBrand.languageLabel": "Idioma de escrita",
  "sandbox.blogBrand.noCompetitorsFound":
    "Nenhum concorrente encontrado. Adicione à mão, ou configure um modelo de busca na web para esta organização.",
  "sandbox.blogBrand.phaseInferring": "Inferindo a voz e as regras…",
  "sandbox.blogBrand.phaseReading": "Lendo o conteúdo deste site…",
  "sandbox.blogBrand.removeItem": "Remover item",
  "sandbox.blogBrand.tabBasics": "Dados básicos",
  "sandbox.blogBrand.tabDos": "Instruções de geração",
  "sandbox.blogBrand.tabExtra": "Contexto extra",
  "sandbox.blogBrand.tabGuardrails": "Guardrails",
  "sandbox.blogBrand.toneLabel": "Tom de voz",
  "sandbox.blogBrand.toneHint":
    "Como a marca escreve: como trata o leitor, ritmo das frases, humor, nível de jargão.",
  "sandbox.blogBrand.storeUrlHint":
    "O domínio público, como o leitor digitaria. É dele que saem os links de produto e categoria — sem ele, eles vêm com o endereço interno da plataforma.",
  "sandbox.blogBrand.storeUrlInvalid":
    "Endereço inválido. Precisa começar com http:// ou https://.",
  "sandbox.blogBrand.storeUrlLabel": "Endereço da loja",
  "sandbox.blogBrand.untitledRule": "Sem título",
  "sandbox.blogBrand.valuesBodyPlaceholder":
    "O que a marca afirma, e a evidência disso",
  "sandbox.blogBrand.valuesLabel": "Valores da marca",
  "sandbox.blogBrand.valuesNamePlaceholder": "O valor",
  "sandbox.blockRegistry.backToFields": "Voltar para a lista de campos",
  "sandbox.blockRegistry.breadcrumbLabel": "Trilha de campos",
  "sandbox.blockRegistry.unknownBlockType":
    'Tipo de bloco desconhecido{type ? ` (${type})` : ""}.',
  "sandbox.blockRegistry.writeSomethingPlaceholder": "Escreva algo…",
  "sandbox.blockRow.deleteBlock": "Deletar bloco",
  "sandbox.blockRow.dragToReorder": "Arraste para reordenar",
  "sandbox.blockRow.duplicateBlock": "Duplicar bloco",
  "sandbox.blogCustomFields.backToFields": "Voltar para a lista de campos",
  "sandbox.blogCustomFields.breadcrumbLabel": "Trilha de campos",
  "sandbox.blogCustomFields.title": "Outros campos",
  "sandbox.blogCustomFields.description":
    "Campos que o tipo de conteúdo deste site declara, além dos acima.",
  "sandbox.campaigns.addProduct": "Adicionar à mão",
  "sandbox.campaigns.objectiveHelpLabel": "Quando usar cada objetivo",
  "sandbox.campaigns.pickCategory": "Buscar na loja",
  "sandbox.campaigns.pickProducts": "Buscar na loja",
  "sandbox.campaigns.productCategoryPlaceholder": "Categoria principal",
  "sandbox.campaigns.productDescriptionPlaceholder": "Descrição curta",
  "sandbox.campaigns.productIdPlaceholder": "ID",
  "sandbox.campaigns.productNamePlaceholder": "Nome do produto",
  "sandbox.campaigns.productUrlPlaceholder": "https://…",
  "sandbox.campaigns.productsHint":
    "Os produtos que o texto pode citar pelo nome. Valem para qualquer alvo — e ficam salvos aqui, não buscados na hora.",
  "sandbox.campaigns.productsLabel": "Produtos em destaque",
  "sandbox.campaigns.removeProduct": "Remover produto",
  "sandbox.campaigns.targetDescriptionPlaceholder":
    "O que entra neste recorte, e para quem",
  "sandbox.campaigns.targetCollectionIdPlaceholder":
    "ID da coleção na loja — é ele que identifica",
  "sandbox.campaigns.targetIdPlaceholder": "ID na loja (opcional)",
  "sandbox.campaigns.targetNamePlaceholder": "Nome da categoria ou coleção",
  "sandbox.campaigns.triggerHelpLabel": "Quando usar cada gatilho",
  "sandbox.campaigns.triggerInventoryHelp":
    "Tem estoque parado que precisa girar.",
  "sandbox.campaigns.triggerLaunchHelp":
    "Entrou algo novo no catálogo — produto, linha ou coleção.",
  "sandbox.campaigns.triggerPartnershipHelp":
    "Uma collab, um co-marketing ou um embaixador para apresentar.",
  "sandbox.campaigns.triggerReputationHelp":
    "Existe uma percepção sobre a marca que precisa de resposta.",
  "sandbox.campaigns.triggerSeasonalHelp":
    "Uma data que volta todo ano e que o cliente já espera.",
  "sandbox.campaigns.triggerSeoGapHelp":
    "Tem gente buscando por isso e a marca não aparece.",
  "sandbox.campaigns.triggerTrendHelp":
    "Algo está acontecendo no mercado ou na cultura agora, e passa.",
  "sandbox.campaigns.addImage": "Adicionar imagem",
  "sandbox.campaigns.removeImage": "Remover imagem",
  "sandbox.campaigns.untitledProduct": "Produto sem nome",
  "sandbox.campaigns.untitledTarget": "Alvo sem nome",
  "sandbox.campaigns.facetContent": "Conteúdo",
  "sandbox.campaigns.facetCta": "CTA",
  "sandbox.campaigns.facetMetric": "Métrica",
  "sandbox.campaigns.facetProduct": "Produto",
  "sandbox.campaigns.objectiveAwarenessContent":
    "Temas amplos, do universo da marca e não do produto. Ex: “Como começar a correr depois dos 40”.",
  "sandbox.campaigns.objectiveAwarenessCta":
    "Leve — ler outro post, assinar a newsletter, seguir a marca.",
  "sandbox.campaigns.objectiveAwarenessHelp":
    "Fazer mais gente conhecer a marca. O leitor ainda não pensa em comprar — talvez nem saiba que precisa.",
  "sandbox.campaigns.objectiveAwarenessMetric":
    "Tráfego, novos visitantes, alcance.",
  "sandbox.campaigns.objectiveAwarenessProduct":
    "Aparece pouco, como menção natural.",
  "sandbox.campaigns.objectiveConversionContent":
    "Comparativos, “melhores X para Y”, respostas a objeções. Ex: “Glide 4 ou Speed 3: qual comprar para a meia maratona”.",
  "sandbox.campaigns.objectiveConversionCta":
    "Forte e repetido, direto para o produto ou a coleção.",
  "sandbox.campaigns.objectiveConversionHelp":
    "Vender. O leitor já está decidindo e precisa de um empurrão, ou de ajuda para escolher.",
  "sandbox.campaigns.objectiveConversionMetric":
    "Cliques para o produto, conversões, receita atribuída.",
  "sandbox.campaigns.objectiveConversionNote":
    "O objetivo típico de campanhas sazonais e de estoque.",
  "sandbox.campaigns.objectiveConversionProduct":
    "É o centro do texto, com dados concretos — preço, atributos, link.",
  "sandbox.campaigns.objectiveEducationContent":
    "Guias e explicações — como funciona, como escolher. Ex: “Drop do tênis: o que é e por que importa”.",
  "sandbox.campaigns.objectiveEducationCta":
    "Moderado — ver a categoria, abrir o guia de tamanhos.",
  "sandbox.campaigns.objectiveEducationHelp":
    "Ensinar algo que deixa o leitor mais preparado para decidir. Ele já tem o interesse e quer entender melhor.",
  "sandbox.campaigns.objectiveEducationMetric":
    "Tempo na página, posts por sessão, ranqueamento orgânico.",
  "sandbox.campaigns.objectiveEducationNote":
    "O objetivo mais comum em campanhas de gap de SEO.",
  "sandbox.campaigns.objectiveEducationProduct":
    "Aparece como exemplo ou aplicação do que foi explicado.",
  "sandbox.campaigns.objectiveRepositioningContent":
    "Posts que demonstram a nova identidade — opinião, bastidores, expertise.",
  "sandbox.campaigns.objectiveRepositioningCta": "Leve a moderado.",
  "sandbox.campaigns.objectiveRepositioningHelp":
    "Mudar como o público enxerga a marca: outro segmento, outra faixa de preço, outra imagem. Ex: uma loja vista como barata que quer ser vista como especialista.",
  "sandbox.campaigns.objectiveRepositioningMetric":
    "Mais difícil. Engajamento, mudança no perfil de quem chega, menções.",
  "sandbox.campaigns.objectiveRepositioningProduct":
    "Seletivo: só o que reforça a nova imagem.",
  "sandbox.campaigns.objectiveRetentionContent":
    "Uso, cuidado e o que vem depois da compra. Ex: “Como lavar o tênis sem estragar a entressola”.",
  "sandbox.campaigns.objectiveRetentionCta":
    "Leve — recompra, acessório, suporte.",
  "sandbox.campaigns.objectiveRetentionHelp":
    "Fazer quem já comprou tirar mais da compra e voltar. O leitor já é cliente.",
  "sandbox.campaigns.objectiveRetentionMetric":
    "Recompra, frequência, retorno de clientes.",
  "sandbox.campaigns.objectiveRetentionProduct":
    "O que ele já tem — e o que acompanha bem.",
  "sandbox.campaigns.productImageLabel": "Imagem do produto",
  "sandbox.campaignGen.back": "Voltar",
  "sandbox.campaignGen.cardSummary":
    "{targets} alvo(s) · {products} produto(s)",
  "sandbox.campaignGen.countHint":
    "No máximo. Se o ponto de partida já for direto, vem uma só — e isso é uma boa resposta.",
  "sandbox.campaignGen.countLabel": "Quantas propostas",
  "sandbox.campaignGen.create": "Criar {count} campanha(s)",
  "sandbox.campaignGen.failed": "Não foi possível gerar as campanhas",
  "sandbox.campaignGen.gapNoSite":
    "Este site não tem conexões para consultar, então nada aqui foi conferido com a loja: alvos, produtos e qualquer número vêm só do contexto da marca.",
  "sandbox.campaignGen.gapNoTools":
    "Os sistemas conectados não oferecem nenhuma ferramenta de leitura, então nenhum pôde ser consultado. Nada aqui foi conferido com a loja.",
  "sandbox.campaignGen.gapTimeoutPartial":
    "A loja ainda estava respondendo quando a busca estourou o tempo — {count} chamada(s) voltaram, mas os achados foram descartados. Tente de novo, ou estreite o ponto de partida.",
  "sandbox.campaignGen.gapTimeoutEmpty":
    "A busca por dados da loja estourou o tempo antes de qualquer coisa voltar.",
  "sandbox.campaignGen.gapFailed":
    "A busca por dados da loja não pôde ser concluída, então nada aqui foi conferido com ela.",
  "sandbox.campaignGen.gapNothingUseful":
    "Os sistemas conectados responderam, mas não trouxeram nada de útil para este ponto de partida.",
  "sandbox.campaignGen.gapTargetsDropped":
    "{count} alvo(s) propostos foram descartados: nada nos dados da loja os sustentava.",
  "sandbox.campaignGen.gapProductsDropped":
    "{count} produto(s) propostos foram descartados: nada nos dados da loja os sustentava.",
  "sandbox.campaignGen.generate": "Gerar",
  "sandbox.campaignGen.keywordsHint":
    "Os termos que essa campanha deve mirar. Enter ou vírgula adiciona.",
  "sandbox.campaignGen.keywordsLabel": "Palavras-chave",
  "sandbox.campaignGen.keywordsPlaceholder": "Escreva um termo e tecle Enter",
  "sandbox.campaignGen.noCandidates":
    "Nenhuma proposta veio. Tente um ponto de partida mais específico.",
  "sandbox.campaignGen.open": "Gerar campanhas",
  "sandbox.campaignGen.phaseReading": "Lendo os sistemas conectados",
  "sandbox.campaignGen.phaseReviewing": "Revisando cada uma",
  "sandbox.campaignGen.phaseWriting": "Escrevendo as propostas",
  "sandbox.campaignGen.promptHint":
    "Em suas palavras: que momento é esse e por que vale escrever sobre ele agora.",
  "sandbox.campaignGen.promptLabel": "O que está acontecendo",
  "sandbox.campaignGen.promptPlaceholder":
    "ex: o verão começa em dezembro e queremos chegar antes dos concorrentes na busca por protetor solar",
  "sandbox.campaignGen.removeKeyword": "Remover termo",
  "sandbox.campaignGen.savedSeeds": "Pontos de partida salvos",
  "sandbox.campaignGen.seedNameLabel": "Nome",
  "sandbox.campaignGen.seedNamePlaceholder": "ex: Verão 2027",
  "sandbox.campaignGen.stepPick": "Escolher",
  "sandbox.campaignGen.stepRunning": "Gerando",
  "sandbox.campaignGen.stepSeed": "Ponto de partida",
  "sandbox.campaignGen.subtitle":
    "Escreva o ponto de partida. A geração consulta os sistemas conectados ao site para descobrir o resto.",
  "sandbox.campaignGen.title": "Gerar campanhas",
  "sandbox.campaignGen.untitledSeed": "Sem nome",
  "sandbox.campaignGen.verdictStrong": "Pronta",
  "sandbox.campaignGen.verdictWeak": "Fraca",
  "sandbox.campaignGen.verdictWorkable": "Dá para trabalhar",
  "sandbox.campaigns.add": "Nova campanha",
  "sandbox.campaigns.addAvoid": "Adicionar guardrail",
  "sandbox.campaigns.addTarget": "Adicionar alvo",
  "sandbox.campaigns.avoidBodyPlaceholder":
    "O que não pode acontecer, e por que esta campanha em especial precisa disso dito",
  "sandbox.campaigns.avoidHint":
    "Soma aos guardrails da marca só nesta campanha — nunca os substitui.",
  "sandbox.campaigns.avoidLabel": "Guardrails extras",
  "sandbox.campaigns.avoidNamePlaceholder": "Sobre o que é este guardrail",
  "sandbox.campaigns.close": "Fechar",
  "sandbox.campaigns.collapseLane": "Recolher {lane}",
  "sandbox.campaigns.deleteCancel": "Cancelar",
  "sandbox.campaigns.deleteConfirm": "Excluir",
  "sandbox.campaigns.deleteDescription":
    "“{name}” será apagada de vez, com os alvos, produtos e guardrails dentro dela. Os posts já escritos a partir dela continuam existindo.",
  "sandbox.campaigns.deleteTitle": "Excluir esta campanha?",
  "sandbox.campaigns.empty":
    "Nenhuma campanha ainda. Campanha é um momento que vale escrever — um lançamento, uma data, uma busca que você não responde.",
  "sandbox.campaigns.expandLane": "Expandir {lane}",
  "sandbox.campaigns.keywordsHint":
    "Os termos pelos quais esta campanha quer ser encontrada. Enter ou vírgula adiciona.",
  "sandbox.campaigns.keywordsLabel": "Palavras-chave",
  "sandbox.campaigns.keywordsPlaceholder": "Escreva um termo e tecle Enter",
  "sandbox.campaigns.laneEmpty": "Nada aqui",
  "sandbox.campaigns.moveFailed": "Não foi possível mover a campanha",
  "sandbox.campaigns.nameLabel": "Nome",
  "sandbox.campaigns.namePlaceholder": "ex: Black Friday 2026",
  "sandbox.campaigns.noMatches": "Nenhuma campanha corresponde a isso.",
  "sandbox.campaigns.objectiveAwareness": "Awareness",
  "sandbox.campaigns.objectiveConversion": "Conversão",
  "sandbox.campaigns.objectiveEducation": "Educação",
  "sandbox.campaigns.objectiveHint":
    "O que um post escrito para esta campanha quer alcançar.",
  "sandbox.campaigns.objectiveLabel": "Objetivo",
  "sandbox.campaigns.objectiveRepositioning": "Reposicionamento",
  "sandbox.campaigns.objectiveRetention": "Retenção",
  "sandbox.campaigns.periodClear": "Limpar o período",
  "sandbox.campaigns.periodEmpty": "Sem datas",
  "sandbox.campaigns.periodLabel": "Período",
  "sandbox.campaigns.remove": "Excluir campanha",
  "sandbox.campaigns.removeKeyword": "Remover termo",
  "sandbox.campaigns.removeTarget": "Remover alvo",
  "sandbox.campaigns.searchPlaceholder": "Buscar campanhas",
  "sandbox.campaigns.selectPrompt": "Escolha uma campanha para editar.",
  "sandbox.campaigns.statusActive": "Ativas",
  "sandbox.campaigns.statusDraft": "Rascunhos",
  "sandbox.campaigns.statusFinished": "Finalizadas",
  "sandbox.campaigns.statusLabel": "Status",
  "sandbox.campaigns.statusPaused": "Pausadas",
  "sandbox.campaigns.targetCategory": "Categoria",
  "sandbox.campaigns.targetCollection": "Coleção",
  "sandbox.campaigns.targetUrlPlaceholder": "https://…",
  "sandbox.campaigns.targetUrlRequired":
    "Um alvo precisa da URL — é para ela que o post vai linkar.",
  "sandbox.campaigns.targetsHint":
    "O que esta campanha vende. Qualquer loja: a URL é o que identifica.",
  "sandbox.campaigns.targetsLabel": "Alvos",
  "sandbox.campaigns.toneHint":
    "Substitui o tom da marca enquanto a campanha roda. Deixe vazio para manter.",
  "sandbox.campaigns.toneLabel": "Tom sobrescrito",
  "sandbox.campaigns.tonePlaceholder":
    "ex: frases mais curtas, mais urgência, sem piadas",
  "sandbox.campaigns.triggerHint":
    "Por que esta campanha existe. A nota é o que um escritor lê para entender o momento.",
  "sandbox.campaigns.triggerInventory": "Estoque",
  "sandbox.campaigns.triggerLabel": "Gatilho",
  "sandbox.campaigns.triggerLaunch": "Lançamento",
  "sandbox.campaigns.triggerNotePlaceholder":
    "O que está acontecendo, e por que vale escrever sobre isso agora",
  "sandbox.campaigns.triggerPartnership": "Parceria",
  "sandbox.campaigns.triggerReputation": "Reputação",
  "sandbox.campaigns.triggerSeasonal": "Sazonal",
  "sandbox.campaigns.triggerSeoGap": "Gap de SEO",
  "sandbox.campaigns.triggerTrend": "Trend",
  "sandbox.campaigns.untitled": "Campanha sem título",
  "sandbox.campaigns.viewBoard": "Quadro",
  "sandbox.campaigns.viewList": "Lista",
  "sandbox.blogContext.subtitle":
    "O contexto de marca do qual seu blog é escrito — voz, formatos e as campanhas para as quais ele escreve.",
  "sandbox.blogContext.tabAutomations": "Automações",
  "sandbox.blogContext.tabBrand": "Marca",
  "sandbox.blogContext.tabFormats": "Formatos",
  "sandbox.blogContext.tabCampaigns": "Campanhas",
  "sandbox.blogContext.title": "Contexto",
  "sandbox.blogField.title": "Título",
  "sandbox.blogField.slug": "Slug",
  "sandbox.blogField.category": "Categoria",
  "sandbox.blogField.excerpt": "Resumo",
  "sandbox.blogField.image": "Imagem de capa",
  "sandbox.blogField.name": "Nome",
  "sandbox.bootingVisual.phaseCloning": "Clonando seu repositório",
  "sandbox.bootingVisual.phaseDev": "Iniciando seu preview",
  "sandbox.bootingVisual.phaseInstall": "Instalando pacotes",
  "sandbox.bootingVisual.phaseProvision": "Reservando sandbox",
  "sandbox.categoryEditor.addPostsButton": "Adicionar posts",
  "sandbox.categoryEditor.cancelButton": "Cancelar",
  "sandbox.categoryEditor.categoryNamePlaceholder": "Nome da categoria",
  "sandbox.categoryEditor.contentTitle": "Conteúdo",
  "sandbox.categoryEditor.descriptionLabel": "Descrição",
  "sandbox.categoryEditor.duplicateNameWarning":
    "Já existe outra categoria com esse nome. Nomes duplicados ficam difíceis de distinguir na hora de marcar um post.",
  "sandbox.categoryEditor.descriptionPlaceholder":
    "Descrição breve desta categoria",
  "sandbox.categoryEditor.noContentEmpty":
    "Esta categoria ainda não possui conteúdo. Use ⊕ para adicionar seu primeiro bloco.",
  "sandbox.categoryEditor.parentDescription":
    "Aninhe esta categoria sob outra. Deixe vazio para uma categoria raiz.",
  "sandbox.categoryEditor.parentLabel": "Categoria pai",
  "sandbox.categoryEditor.parentNone": "Nenhuma (categoria raiz)",
  "sandbox.categoryEditor.pickPostsTooltip":
    "Selecione posts para adicionar nesta categoria",
  "sandbox.categoryEditor.postsInCategory": "{count} post(s) nesta categoria",
  "sandbox.categoryEditor.previewTooltip":
    "Abra a visualização da categoria em uma nova aba",
  "sandbox.cmsSettingsBlock.conflictDescription":
    'Já existe um bloco chamado CMS com o tipo "{type}". Renomeie-o para editar as configurações do CMS aqui.',
  "sandbox.cmsSettingsBlock.conflictTitle":
    "Configurações do CMS indisponíveis",
  "sandbox.cmsSettingsBlock.defaultsNotice":
    "Ainda não salvo: estes são os valores padrão. Sua primeira alteração cria o bloco CMS.",
  "sandbox.cmsSettingsBlock.description":
    "Telemetria e analytics. O site os lê da versão publicada: as alterações valem após publicar, nunca no preview de um rascunho.",
  "sandbox.cmsSettingsPage.intro":
    "Telemetria e analytics do seu site. As alterações valem depois de publicadas.",
  "sandbox.cmsSettingsPage.telemetry.title": "Telemetria",
  "sandbox.cmsSettingsPage.telemetry.description":
    "Como o seu site informa a própria saúde: erros, tempos de resposta e requisições lentas.",
  "sandbox.cmsSettingsPage.telemetry.enabled.label": "Enviar telemetria",
  "sandbox.cmsSettingsPage.telemetry.enabled.help":
    "Desligue para parar toda a telemetria do seu site.",
  "sandbox.cmsSettingsPage.telemetry.metrics.label": "Métricas",
  "sandbox.cmsSettingsPage.telemetry.metrics.help":
    "Contagens e tempos de resposta das páginas do site e dos serviços que ele chama.",
  "sandbox.cmsSettingsPage.telemetry.errorSampleRate.label":
    "Amostragem de erros",
  "sandbox.cmsSettingsPage.telemetry.errorSampleRate.help":
    "Parte dos erros registrada com todos os detalhes. O código do site pode definir um limite menor.",
  "sandbox.cmsSettingsPage.telemetry.traceSampleRate.label":
    "Amostragem de rastreamento",
  "sandbox.cmsSettingsPage.telemetry.traceSampleRate.help":
    "Parte das requisições acompanhada passo a passo, para descobrir o que deixa uma página lenta. O código do site pode definir um limite menor.",
  "sandbox.cmsSettingsPage.analytics.title": "Analytics",
  "sandbox.cmsSettingsPage.analytics.description":
    "Visualizações de página e visitas das pessoas que usam o seu site.",
  "sandbox.cmsSettingsPage.analytics.enabled.label": "Coletar analytics",
  "sandbox.cmsSettingsPage.analytics.enabled.help":
    "Desligue para parar de contar visualizações de página.",
  "sandbox.cmsSettingsPage.analytics.collector.label": "Coletor",
  "sandbox.cmsSettingsPage.analytics.collector.help":
    "Para onde as visualizações de página são enviadas. Deixe vazio para usar o coletor padrão.",
  "sandbox.cmsSettingsPage.analytics.collector.placeholder":
    "https://coletor.exemplo.com",
  "sandbox.cmsSettingsPage.invalidRate": "Digite um número de 0 a 100.",
  "sandbox.cmsSettingsPage.invalidUrl":
    "Digite um endereço completo, começando com https://.",
  "sandbox.cmsSettingsPage.variants": "Variantes",
  "sandbox.cmsSettingsPage.locked.variants":
    "Definido com variantes; edite no formulário do bloco.",
  "sandbox.cmsSettingsPage.locked.other":
    "Definido de um jeito que esta página não mostra; edite no formulário do bloco.",
  "sandbox.cmsSettingsPage.openForm": "Abrir formulário do bloco",
  "sandbox.categoryEditor.renameActionButton": "Renomear e atualizar posts",
  "sandbox.categoryEditor.renameDialogDescription":
    'Alterar o slug de "{oldSlug}" para "{newSlug}" atualizará {count} post(s) que fazem referência a esta categoria.',
  "sandbox.categoryEditor.renameDialogChildren":
    "{count} subcategoria(s) passarão a apontar para o novo slug.",
  "sandbox.categoryEditor.renameDialogTitle": "Renomear slug da categoria?",
  "sandbox.categoryEditor.renameFailed": "Falha ao renomear",
  "sandbox.categoryEditor.renameNameSuccess":
    "Nome da categoria atualizado em {count} post(s)",
  "sandbox.categoryEditor.renameSuccessNoPosts": "Slug renomeado",
  "sandbox.categoryEditor.renameSuccessWithPosts":
    "Slug renomeado e {count} post(s) atualizado(s)",
  "sandbox.categoryEditor.renamingLabel": "Renomeando…",
  "sandbox.categoryEditor.seeCategoryPreview": "Ver visualização da categoria",
  "sandbox.categoryEditor.setSlugTooltip":
    "Defina um slug para adicionar posts nesta categoria",
  "sandbox.categoryEditor.slugDeduped":
    "Esse slug já estava em uso — salvamos como \u201c{slug}\u201d.",
  "sandbox.categoryEditor.slugLabel": "Slug",
  "sandbox.categoryEditor.slugPlaceholder": "minha-categoria",
  "sandbox.categoryEditor.untitledCategory": "Categoria sem título",
  "sandbox.categoryEditor.untitledPost": "Post sem título",
  "sandbox.cmsSettings.contentEditing.description":
    "Se este projeto oferece um CMS.",
  "sandbox.cmsSettings.contentEditing.off": "Desativado",
  "sandbox.cmsSettings.contentEditing.offDescription":
    "Sem a visão Conteúdo nem o formulário de Blocos no Editor do Site. O site continua sendo pré-visualizado, e o projeto ainda pode editar o conteúdo.",
  "sandbox.cmsSettings.contentEditing.title": "Edição de conteúdo",
  "sandbox.blogWorkspace.noBlogApp": "Este site não tem blog",
  "sandbox.blogWorkspace.noBlogAppHint":
    "Instale o app de blog, ou crie uma página com a seção de post, e seus posts, autores e categorias aparecem aqui.",
  "sandbox.collectionsSidebar.actions": "Ações",
  "sandbox.collectionsSidebar.advanced": "Avançado",
  "sandbox.collectionsSidebar.apps": "Apps",
  "sandbox.collectionsSidebar.authors": "Autores",
  "sandbox.collectionsSidebar.blog": "Blog",
  "sandbox.collectionsSidebar.calendar": "Calendário",
  "sandbox.collectionsSidebar.categories": "Categorias",
  "sandbox.collectionsSidebar.content": "Conteúdo",
  "sandbox.collectionsSidebar.context": "Contexto",
  "sandbox.collectionsSidebar.loaders": "Carregadores",
  "sandbox.collectionsSidebar.pages": "Páginas",
  "sandbox.collectionsSidebar.postSchedule": "Agendamento",
  "sandbox.collectionsSidebar.posts": "Posts",
  "sandbox.collectionsSidebar.redirects": "Redirecionamentos",
  "sandbox.collectionsSidebar.sections": "Seções",
  "sandbox.collectionsSidebar.seo": "SEO",
  "sandbox.collectionsSidebar.settings": "Configurações",
  "sandbox.collectionsSidebar.site": "Site",
  "sandbox.contentBrowser.createdSection": 'Seção "{name}" criada',
  "sandbox.contentBrowser.deleteDialog.cancel": "Cancelar",
  "sandbox.contentBrowser.deleteDialog.delete": "Excluir",
  "sandbox.contentBrowser.deleteDialog.deleting": "Excluindo…",
  "sandbox.contentBrowser.deleteDialog.descriptionPermanent":
    '"{label}" será removido permanentemente. Isso não pode ser desfeito.',
  "sandbox.contentBrowser.deleteDialog.descriptionDraft":
    '"{label}" será removido do seu rascunho. Nada vai ao ar até você publicar, e até lá você pode trazê-lo de volta descartando esta alteração em Publicar.',
  "sandbox.contentBrowser.deleteDialog.descriptionSection":
    '"{label}" será removida. Páginas que ainda a referenciam perderão esta seção.',
  "sandbox.contentBrowser.deleteDialog.descriptionNeverPublished":
    '"{label}" será removido do seu rascunho. Isto nunca foi publicado, então nada muda no site no ar, e depois de removido não dá para trazer de volta.',
  "sandbox.contentBrowser.deleteDialog.descriptionSectionDraft":
    '"{label}" será removida do seu rascunho. Nada vai ao ar até você publicar: só então as páginas que ainda a usam perdem esta seção, e até lá você pode trazê-la de volta descartando esta alteração em Publicar.',
  "sandbox.contentBrowser.deleteDialog.title": "Excluir {noun}?",
  "sandbox.contentBrowser.duplicateFailed": "Falha ao duplicar",
  "sandbox.contentBrowser.duplicatedSection": '"{name}" duplicada',
  "sandbox.contentBrowser.renameFailed": "Falha ao renomear",
  "sandbox.contentBrowser.sectionNotFound": "Seção não encontrada.",
  "sandbox.contentBrowser.sectionRenamed": "Seção renomeada",
  "sandbox.drawer.failedToRestart": "Falha ao reiniciar {name}",
  "sandbox.drawer.failedToRun": "Falha ao executar {name}",
  "sandbox.drawer.failedToStop": "Falha ao parar {name}",
  "sandbox.drawer.run": "Executar",
  "sandbox.drawer.scriptNotRunning": 'Script "{name}" não está em execução',
  "sandbox.envVarsField.addEnvVar": "Adicionar variável de ambiente",
  "sandbox.envVarsField.added": "Adicionada(s) {added} variável(eis)",
  "sandbox.envVarsField.addedWithSkipped":
    "Adicionada(s) {added} variável(eis) ({skipped} já existia(m))",
  "sandbox.envVarsField.allKeysExist": "Todas as {count} chave(s) já existem",
  "sandbox.envVarsField.cancel": "Cancelar",
  "sandbox.envVarsField.clipboardEmpty": "A área de transferência está vazia",
  "sandbox.envVarsField.clipboardReadFailed":
    "Não foi possível ler a área de transferência",
  "sandbox.envVarsField.createNewSecret": "Criar novo segredo",
  "sandbox.envVarsField.createNewSecretAriaLabel": "Criar novo segredo",
  "sandbox.envVarsField.createNewSecretDescription":
    "Armazenado criptografado no cofre de credenciais. A variável de ambiente referenciará o novo segredo por id.",
  "sandbox.envVarsField.createNewSecretTitle": "Criar novo segredo",
  "sandbox.envVarsField.description":
    "Injetadas na sandbox a cada início. Referencie um segredo de org/usuário para manter os valores fora dos metadados; valores literais são armazenados inline.",
  "sandbox.envVarsField.descriptionLabel": "Descrição (opcional)",
  "sandbox.envVarsField.descriptionPlaceholder":
    "Para que este segredo é usado?",
  "sandbox.envVarsField.envVarKeyLabel":
    "Chave da variável de ambiente {index}",
  "sandbox.envVarsField.envVarValueLabel":
    "Valor da variável de ambiente {index}",
  "sandbox.envVarsField.failedToLoadSecrets": "Falha ao carregar segredos",
  "sandbox.envVarsField.failedToSaveSecret": "Falha ao salvar",
  "sandbox.envVarsField.invalidKeyMessage":
    "Letras, dígitos, sublinhados. Deve começar com uma letra ou sublinhado.",
  "sandbox.envVarsField.keyPlaceholder": "CHAVE",
  "sandbox.envVarsField.literal": "Literal",
  "sandbox.envVarsField.missingSecret": "Segredo ausente ({id})",
  "sandbox.envVarsField.nameHelperText":
    "Letras, dígitos, sublinhado, ponto, hífen. Independente da chave da variável de ambiente.",
  "sandbox.envVarsField.nameLabel": "Nome",
  "sandbox.envVarsField.namePlaceholder": "STRIPE_API_KEY",
  "sandbox.envVarsField.noSecretsYet":
    'Nenhum segredo ainda. Use o "+" para criar um.',
  "sandbox.envVarsField.nothingToAdd": "Nada para adicionar",
  "sandbox.envVarsField.pasteDotenv": "Colar .env",
  "sandbox.envVarsField.pasteDotenvAriaLabel": "Colar .env",
  "sandbox.envVarsField.pasteDotenvTooltip":
    "Leia um blob .env da área de transferência. Cada par é preparado como um literal — salve as linhas individuais como segredos depois.",
  "sandbox.envVarsField.pickSecretPlaceholder": "Escolha um segredo…",
  "sandbox.envVarsField.remove": "Remover",
  "sandbox.envVarsField.removeEnvVarAriaLabel": "Remover variável de ambiente",
  "sandbox.envVarsField.restartDev": "Reiniciar dev",
  "sandbox.envVarsField.restartFailed":
    "Falha ao reiniciar {failed} de {total} ramificação(ões)",
  "sandbox.envVarsField.restartedMultiple":
    "Reiniciadas {count} ramificações com novo ambiente",
  "sandbox.envVarsField.restartedSingle": "Dev reiniciado com novo ambiente",
  "sandbox.envVarsField.restarting": "Reiniciando…",
  "sandbox.envVarsField.sandboxRunningNotice":
    "Sua sandbox está em execução. Reinicie o script de desenvolvimento para aplicar o novo ambiente.",
  "sandbox.envVarsField.saveAsSecret": "Salvar valor como segredo",
  "sandbox.envVarsField.saveAsSecretAriaLabel": "Salvar valor como segredo",
  "sandbox.envVarsField.saveSecret": "Salvar segredo",
  "sandbox.envVarsField.saveValueAsSecretDescription":
    "Mova este valor para o cofre criptografado. A variável de ambiente referenciará o segredo por id — seu valor nunca sai do servidor.",
  "sandbox.envVarsField.saveValueAsSecretTitle": "Salvar valor como segredo",
  "sandbox.envVarsField.saving": "Salvando…",
  "sandbox.envVarsField.secretAriaLabel":
    "Segredo da variável de ambiente {index}",
  "sandbox.envVarsField.scopeLabel": "Escopo",
  "sandbox.envVarsField.scopeOrganization":
    "Organização — visível para todos os membros",
  "sandbox.envVarsField.scopePrivate": "Privado — visível apenas para mim",
  "sandbox.envVarsField.secret": "Segredo",
  "sandbox.envVarsField.secretSaved": 'Segredo "{name}" salvo',
  "sandbox.envVarsField.secretValuePlaceholder": "valor do segredo",
  "sandbox.envVarsField.title": "Variáveis de ambiente",
  "sandbox.envVarsField.valueLabel": "Valor",
  "sandbox.envVarsField.valuePlaceholder": "valor",
  "sandbox.faqBlock.addAnswerBlock": "Adicionar bloco de resposta",
  "sandbox.faqBlock.addQuestion": "Adicionar pergunta",
  "sandbox.faqBlock.anchorIdLabel": "Id da âncora",
  "sandbox.faqBlock.anchorIdPlaceholder": "opcional",
  "sandbox.faqBlock.questionPlaceholder": "Pergunta",
  "sandbox.faqBlock.removeQuestion": "Remover pergunta",
  "sandbox.faqBlock.title": "FAQ",
  "sandbox.faqBlock.toggleQuestion": "Mostrar ou esconder a resposta",
  "sandbox.fileExplorer.askTheAiPlaceholder": "Pergunte à IA...",
  "sandbox.fileExplorer.deleteFailed": "Falha ao deletar",
  "sandbox.fileExplorer.discardUnsavedChangesConfirm":
    "Este arquivo tem alterações não salvas. Fechar mesmo assim?",
  "sandbox.fileExplorer.failedToCopyText": "Falha ao copiar {label}",
  "sandbox.fileExplorer.failedToLoadFolder": "Falha ao carregar pasta",
  "sandbox.fileExplorer.failedToOpenFile": "Falha ao abrir arquivo",
  "sandbox.fileExplorer.failedToRefreshFileTree":
    "Falha ao atualizar árvore de arquivos",
  "sandbox.fileExplorer.fileAlreadyExists": '"{name}" já existe',
  "sandbox.fileExplorer.fileCreated": 'Criado "{name}"',
  "sandbox.fileExplorer.fileDeleted": 'Deletado "{name}"',
  "sandbox.fileExplorer.fileListTruncated":
    "Lista de arquivos truncada — alguns arquivos podem estar ocultos",
  "sandbox.fileExplorer.files": "Arquivos",
  "sandbox.fileExplorer.folderCreated": 'Pasta criada "{name}"',
  "sandbox.fileExplorer.folderListingTruncated":
    "Lista de pastas truncada — expanda novamente para carregar mais",
  "sandbox.fileExplorer.inFiles": "Nos arquivos",
  "sandbox.fileExplorer.modified": "Modificado",
  "sandbox.fileExplorer.newFile": "Novo arquivo",
  "sandbox.fileExplorer.newFileLabel": "Novo arquivo",
  "sandbox.fileExplorer.newFolder": "Nova pasta",
  "sandbox.fileExplorer.newFolderLabel": "Nova pasta",
  "sandbox.fileExplorer.noFileNamesMatch": "Nenhum nome de arquivo corresponde",
  "sandbox.fileExplorer.noFilesFound": "Nenhum arquivo encontrado",
  "sandbox.fileExplorer.noMatchesInFileContents":
    "Nenhuma correspondência no conteúdo dos arquivos",
  "sandbox.fileExplorer.operationFailed": "Operação falhou",
  "sandbox.fileExplorer.renamedTo": 'Renomeado para "{name}"',
  "sandbox.fileExplorer.saved": "Salvo",
  "sandbox.fileExplorer.searchFilesLabel": "Pesquisar arquivos",
  "sandbox.fileExplorer.searchFilesPlaceholder": "Pesquisar arquivos...",
  "sandbox.fileExplorer.selectFileToEdit": "Selecione um arquivo para editar",
  "sandbox.fileExplorer.send": "Enviar",
  "sandbox.fileExplorer.textCopied": "{label} copiado",
  "sandbox.fileExplorerDeleteDialog.cancel": "Cancelar",
  "sandbox.fileExplorerDeleteDialog.delete": "Excluir",
  "sandbox.fileExplorerDeleteDialog.description":
    "Isso excluirá permanentemente",
  "sandbox.fileExplorerDeleteDialog.folderSuffix": " e tudo dentro dela.",
  "sandbox.fileExplorerDeleteDialog.titleFile": "Excluir arquivo?",
  "sandbox.fileExplorerDeleteDialog.titleFolder": "Excluir pasta?",
  "sandbox.fileExplorerDeleteDialog.unsavedChangesMany":
    "{count} arquivos abertos têm alterações não salvas que serão perdidas.",
  "sandbox.fileExplorerDeleteDialog.unsavedChangesOne":
    "Um arquivo aberto tem alterações não salvas que serão perdidas.",
  "sandbox.fileExplorerNameDialog.cancel": "Cancelar",
  "sandbox.fileExplorerNameDialog.location": "Local",
  "sandbox.fileExplorerNameDialog.name": "Nome",
  "sandbox.fileExplorerNameDialog.newFileDescription":
    "Digite um nome para o novo arquivo.",
  "sandbox.fileExplorerNameDialog.newFilePlaceholder": "nomedoarquivo.ts",
  "sandbox.fileExplorerNameDialog.newFileSubmit": "Criar",
  "sandbox.fileExplorerNameDialog.newFileTitle": "Novo Arquivo",
  "sandbox.fileExplorerNameDialog.newFolderDescription":
    "Digite um nome para a nova pasta.",
  "sandbox.fileExplorerNameDialog.newFolderPlaceholder": "nome-da-pasta",
  "sandbox.fileExplorerNameDialog.newFolderSubmit": "Criar",
  "sandbox.fileExplorerNameDialog.newFolderTitle": "Nova Pasta",
  "sandbox.fileExplorerNameDialog.renameDescription":
    "Digite um novo nome para este item.",
  "sandbox.fileExplorerNameDialog.renamePlaceholder": "novo-nome",
  "sandbox.fileExplorerNameDialog.renameSubmit": "Renomear",
  "sandbox.fileExplorerNameDialog.renameTitle": "Renomear",
  "sandbox.fileExplorerNameDialog.saving": "Salvando…",
  "sandbox.fileTreeRow.copyPath": "Copiar caminho",
  "sandbox.fileTreeRow.copyRelativePath": "Copiar caminho relativo",
  "sandbox.fileTreeRow.delete": "Deletar",
  "sandbox.fileTreeRow.newFile": "Novo arquivo",
  "sandbox.fileTreeRow.newFolder": "Nova pasta",
  "sandbox.fileTreeRow.rename": "Renomear",
  "sandbox.formats.add": "Novo formato",
  "sandbox.formats.bodyPlaceholder":
    "Quando usar, como abre e fecha, mais ou menos o tamanho, e quais sections sustentam ele…",
  "sandbox.formats.countLabel": "Quantos",
  "sandbox.formats.guidanceHint":
    "Opcional. O que estes formatos devem cobrir — uma campanha, uma época, um tipo de post que o blog vive precisando.",
  "sandbox.formats.guidanceLabel": "Instruções extras",
  "sandbox.formats.guidancePlaceholder":
    "ex: um formato para lançamento de produto",
  "sandbox.formats.hint":
    "Um formato orienta a geração, não dita — descreva a intenção e deixe o modelo decidir a ordem. Digite @ para citar uma das suas sections.",
  "sandbox.formats.mentionEmpty": "Nenhuma section corresponde",
  "sandbox.formats.mentionHint": "Digite @ para citar uma section",
  "sandbox.formats.namePlaceholder": "O formato, nomeado pelo trabalho que faz",
  "sandbox.formats.noNewFormats":
    "Nada novo voltou — todo formato proposto já estava na lista.",
  "sandbox.formats.phaseReading": "Lendo como os seus posts são montados…",
  "sandbox.formats.phaseWriting": "Nomeando os formatos…",
  "sandbox.formats.starterButton": "Usar o formato padrão",
  "sandbox.formats.starterHint":
    "Adiciona um formato simples montado com as sections que este site tem — sem IA, sem créditos",
  "sandbox.formats.starterAdded":
    "Esta org não tem modelo de IA configurado, então adicionamos um formato inicial para você editar.",
  "sandbox.formats.starterBody":
    "Use para um post direto: abra com o assunto e por que ele importa para quem lê, desenvolva em algumas passagens curtas, e feche com o próximo passo.\n\nSections que sustentam ele: {sections}. Quantas de cada, e em que ordem, depende do tema.",
  "sandbox.formats.starterBodyNoSections":
    "Use para um post direto: abra com o assunto e por que ele importa para quem lê, desenvolva em algumas passagens curtas, e feche com o próximo passo.\n\nEste site ainda não reporta sections de post — quando reportar, cite elas aqui com @.",
  "sandbox.formats.starterName": "Post padrão",
  "sandbox.formats.suggestButton": "Sugerir formatos",
  "sandbox.formats.suggestFailed": "Não foi possível sugerir formatos",
  "sandbox.formats.suggestHint":
    "Nomear os formatos em que este blog já escreve, a partir de como os posts são montados",
  "sandbox.formats.suggested": "{count} formato(s) adicionado(s)",
  "sandbox.formats.unknownCitations":
    "Este formato cita sections que o site não tem: {names}",
  "sandbox.generatePost.stepCampaign": "Campanha",
  "sandbox.generatePost.campaignHint":
    "Um post é escrito para uma campanha: é ela que carrega o momento, os produtos que podem ser citados e os links deles.",
  "sandbox.generatePost.noCampaigns":
    "Nenhuma campanha para escrever ainda. Crie uma em Contexto → Campanhas.",
  "sandbox.generatePost.campaignProducts": "{count} produto(s)",
  "sandbox.generatePost.campaignNoProducts": "Sem produtos",
  "sandbox.generatePost.formatBlocksHint":
    "Os blocos que este formato cita são os únicos que o post pode usar, e cada um é preenchido conforme o schema dele.",
  "sandbox.generatePost.countLabel": "Quantos rascunhos",
  "sandbox.generatePost.countHint":
    "Cada um pega um ângulo diferente da mesma campanha. Caem como cartões separados.",
  "sandbox.generatePost.coverHint":
    "Todo rascunho ganha uma imagem de capa, gerada e enviada para o seu bucket.",
  "sandbox.generatePost.gapNoStoreData":
    "Nenhum sistema conectado respondeu, então nada nestes posts foi conferido com a loja.",
  "sandbox.generatePost.gapSectionsDropped":
    "{count} seção(ões) foram descartadas: os props não bateram com o bloco que as renderiza.",
  "sandbox.generatePost.gapNoBucket":
    "Nenhum bucket para enviar imagens, então os posts estão sem capa. Configure um em Configurações → Buckets.",
  "sandbox.generatePost.gapNoImageModel":
    "Esta organização não tem modelo de imagem configurado, então os posts estão sem capa.",
  "sandbox.generatePost.gapImagesFailed":
    "As imagens de capa não puderam ser geradas. Os posts estão completos no resto.",
  "sandbox.generatePost.gapDraftsFailed":
    "{count} rascunho(s) não puderam ser escritos e os cartões ficaram vazios.",
  "sandbox.generatePost.back": "Voltar",
  "sandbox.generatePost.blockedBrand":
    "Preencha {fields} na aba Marca primeiro — um post escrito sem isso parece o de qualquer outra marca.",
  "sandbox.generatePost.done":
    "Escrevi {count} rascunho(s) — prontos para revisão",
  "sandbox.generatePost.extraLabel": "Mais alguma coisa?",
  "sandbox.generatePost.extraPlaceholder":
    "O que você quer além de tudo isso, nas suas palavras.",
  "sandbox.generatePost.failed": "Não consegui escrever estes posts",
  "sandbox.generatePost.formatHint":
    "Escolha um formato que a marca já usa, ou descreva um novo.",
  "sandbox.generatePost.formatNameLabel": "Nome do formato",
  "sandbox.generatePost.formatNamePlaceholder":
    "O formato, nomeado pelo trabalho que faz",
  "sandbox.generatePost.formatValueLabel": "Como um post assim é construído",
  "sandbox.generatePost.formatValuePlaceholder":
    "Como ele abre, desenvolve e fecha.",
  "sandbox.generatePost.generate": "Gerar {count} rascunho(s)",
  "sandbox.generatePost.next": "Avançar",
  "sandbox.generatePost.stepExtra": "Instruções",
  "sandbox.generatePost.stepFormat": "Formato",
  "sandbox.generatePost.subtitle":
    "Escolha a campanha e o formato. Os posts caem no quadro como rascunhos.",
  "sandbox.generatePost.title": "Gerar posts",
  "sandbox.itemActions.addVariant": "Adicionar variante",
  "sandbox.itemActions.delete": "Excluir",
  "sandbox.itemActions.discardChanges": "Descartar alterações",
  "sandbox.itemActions.duplicate": "Duplicar",
  "sandbox.itemActions.editSeo": "Editar SEO",
  "sandbox.itemActions.moreActions": "Mais ações",
  "sandbox.itemActions.rename": "Renomear",
  "sandbox.itemActions.viewJson": "Visualizar JSON",
  "sandbox.itemRow.duplicateName": "Outro registro usa esse nome",
  "sandbox.itemRow.missingFields": "Faltando: {fields}",
  "sandbox.itemRow.selectItem": "Selecionar {title}",
  "sandbox.itemRow.variantCount": "{count} variantes",
  "sandbox.listBlocks.addCard": "Adicionar card",
  "sandbox.listBlocks.addItem": "Adicionar item",
  "sandbox.listBlocks.addStat": "Adicionar estatística",
  "sandbox.listBlocks.addStep": "Adicionar passo",
  "sandbox.listBlocks.cardBody": "Corpo do card",
  "sandbox.listBlocks.cardTitle": "Título do card",
  "sandbox.listBlocks.checklistItem": "Item da checklist",
  "sandbox.listBlocks.checklistTitle": "Título da checklist (opcional)",
  "sandbox.listBlocks.columnTitle": "Título da coluna",
  "sandbox.listBlocks.item": "Item",
  "sandbox.listBlocks.label": "Rótulo",
  "sandbox.listBlocks.optionA": "Opção A",
  "sandbox.listBlocks.optionB": "Opção B",
  "sandbox.listBlocks.removeCard": "Remover card",
  "sandbox.listBlocks.removeItem": "Remover item",
  "sandbox.listBlocks.removeStat": "Remover estatística",
  "sandbox.listBlocks.removeStep": "Remover passo",
  "sandbox.listBlocks.statValuePlaceholder": "99%",
  "sandbox.listBlocks.stepDescription": "Descrição do passo",
  "sandbox.listBlocks.stepTitle": "Título do passo",
  "sandbox.listBlocks.stepsTitle": "Título dos passos (opcional)",
  "sandbox.mediaBlocks.addCaption": "Adicione uma legenda…",
  "sandbox.mediaBlocks.altText": "Texto alternativo (acessibilidade)",
  "sandbox.mediaBlocks.altLabel": "Alt",
  "sandbox.mediaBlocks.buttonLabel": "Rótulo do botão",
  "sandbox.mediaBlocks.calloutText": "Texto do destaque…",
  "sandbox.mediaBlocks.calloutTitle": "Título do destaque",
  "sandbox.mediaBlocks.destinationUrlPlaceholder": "https://url-de-destino.com",
  "sandbox.linkSuggest.button": "Sugerir links",
  "sandbox.linkSuggest.hint":
    "Encontrar trechos para linkar com seus outros posts (usa créditos de IA)",
  "sandbox.linkSuggest.noCandidates": "Ainda não há outros posts para linkar",
  "sandbox.linkSuggest.title": "Links internos sugeridos",
  "sandbox.linkSuggest.description":
    "Escolha quais trechos linkar com seus outros posts. Nada muda até você aplicar.",
  "sandbox.linkSuggest.none": "Nenhum link interno para sugerir.",
  "sandbox.linkSuggest.apply": "Aplicar {count}",
  "sandbox.linkSuggest.applied": "{count} link(s) aplicado(s)",
  "sandbox.linkSuggest.failed": "Não foi possível sugerir links",
  "sandbox.linkPicker.tabPost": "Post",
  "sandbox.linkPicker.tabProduct": "Produto",
  "sandbox.linkPicker.searchPosts": "Buscar seus posts…",
  "sandbox.linkPicker.noPosts": "Nenhum post encontrado",
  "sandbox.linkPicker.searchProducts": "Buscar no seu catálogo…",
  "sandbox.linkPicker.searching": "Buscando…",
  "sandbox.linkPicker.noProducts": "Nenhum produto encontrado",
  "sandbox.mediaBlocks.divider": "Divisor",
  "sandbox.mediaBlocks.fullWidth": "Largura total",
  "sandbox.mediaBlocks.highPriority": "Prioridade",
  "sandbox.mediaBlocks.highPriorityHint":
    "Carrega de imediato e com prioridade alta. Use em imagens acima da dobra.",
  "sandbox.mediaBlocks.label": "Rótulo",
  "sandbox.mediaBlocks.normal": "Normal",
  "sandbox.mediaBlocks.optionalDescription": "Descrição opcional",
  "sandbox.mediaBlocks.pasteVideoUrl":
    "Cole uma URL do YouTube ou Vimeo para visualizar",
  "sandbox.mediaBlocks.statValuePlaceholder": "42%",
  "sandbox.mediaBlocks.video": "Vídeo",
  "sandbox.mediaBlocks.videoUrlPlaceholder": "https://youtube.com/watch?v=…",
  "sandbox.pageFormDialog.buttonCancel": "Cancelar",
  "sandbox.pageFormDialog.labelName": "Nome",
  "sandbox.pageFormDialog.labelPath": "Caminho",
  "sandbox.pageFormDialog.labelTemplate": "Modelo",
  "sandbox.pageFormDialog.pendingCreate": "Criando…",
  "sandbox.pageFormDialog.pendingDuplicate": "Duplicando…",
  "sandbox.pageFormDialog.pendingSave": "Salvando…",
  "sandbox.pageFormDialog.placeholderName": "Minha página",
  "sandbox.pageFormDialog.placeholderPath": "/exemplo",
  "sandbox.pageFormDialog.submitCreate": "Criar",
  "sandbox.pageFormDialog.submitDuplicate": "Duplicar",
  "sandbox.pageFormDialog.submitSave": "Salvar",
  "sandbox.pageFormDialog.titleCreate": "Criar nova página",
  "sandbox.pageFormDialog.titleDuplicate": "Duplicar página",
  "sandbox.pageFormDialog.titleRename": "Renomear página",
  "sandbox.pathParamPickerChip.buttonTitle":
    "Valor para {paramLabel} — clique para escolher",
  "sandbox.pathParamPickerChip.couldNotLoad":
    "Não foi possível carregar — o servidor de desenvolvimento está rodando?",
  "sandbox.pathParamPickerChip.kindCategoryHeading": "Categorias",
  "sandbox.pathParamPickerChip.kindCategoryNoun": "categoria",
  "sandbox.pathParamPickerChip.kindProductHeading": "Produtos",
  "sandbox.pathParamPickerChip.kindProductNoun": "produto",
  "sandbox.pathParamPickerChip.loading": "Carregando {noun}…",
  "sandbox.pathParamPickerChip.noResults": "Nenhum resultado.",
  "sandbox.pathParamPickerChip.pickValueHeading": "Escolha um valor para",
  "sandbox.pathParamPickerChip.pickValueTitle":
    "Escolha um valor para {paramLabel}",
  "sandbox.pathParamPickerChip.searchBlogPlaceholder":
    "Busque posts, categorias ou autores, ou digite um valor…",
  "sandbox.pathParamPickerChip.searchPlaceholder":
    "Procurar {options} ou digite um valor…",
  "sandbox.pathParamPickerChip.useRawValue":
    'Usar "{rawTerm}" como {paramLabel}',
  "sandbox.plainBlocks.bulletedLabel": "Com marcadores",
  "sandbox.plainBlocks.codePlaceholder": "Código",
  "sandbox.plainBlocks.headingLevel1": "Título 1",
  "sandbox.plainBlocks.headingLevel2": "Título 2",
  "sandbox.plainBlocks.headingLevel3": "Título 3",
  "sandbox.plainBlocks.headingLevel4": "Título 4",
  "sandbox.plainBlocks.headingPlaceholder": "Título",
  "sandbox.plainBlocks.languagePlaceholder": "linguagem",
  "sandbox.plainBlocks.listItemPlaceholder": "Item de lista",
  "sandbox.plainBlocks.numberedLabel": "Numerada",
  "sandbox.plainBlocks.quotePlaceholder": "Citação",
  "sandbox.postBoard.close": "Fechar",
  "sandbox.postBoard.archived": "Movido para Arquivado",
  "sandbox.postBoard.collapse": "Recolher para o painel",
  "sandbox.postBoard.collapseLane": "Recolher {lane}",
  "sandbox.postBoard.delete": "Excluir",
  "sandbox.postBoard.deleteArchived": "Excluir todos os posts arquivados",
  "sandbox.postBoard.deleteArchivedConfirm": "Excluir todos",
  "sandbox.postBoard.deleteArchivedConfirmTitle":
    "Excluir todos os posts arquivados?",
  "sandbox.postBoard.deleteArchivedConfirmBody":
    "Os posts arquivados ({count}) serão removidos permanentemente. Isso não pode ser desfeito.",
  "sandbox.postBoard.deleteArchivedConfirmBodyDraft":
    "Os posts arquivados ({count}) serão removidos do seu rascunho. Nada vai ao ar até você publicar, e até lá você pode trazê-los de volta descartando esta alteração em Publicar.",
  "sandbox.postBoard.deleteArchivedConfirmBodyNeverPublished":
    "Os posts arquivados ({count}) serão removidos do seu rascunho. Eles nunca foram publicados, então nada muda no site no ar, e depois de removidos não dá para trazê-los de volta.",
  "sandbox.postBoard.deletedArchived": "Posts arquivados excluídos ({count})",
  "sandbox.postBoard.emptyDescription":
    "Gere algumas ideias e transforme-as em posts publicados.",
  "sandbox.postBoard.emptyTitle": "Nenhum post ainda",
  "sandbox.postBoard.duplicateTitle": "Título duplicado",
  "sandbox.postBoard.expand": "Expandir para página inteira",
  "sandbox.postBoard.expandLane": "Expandir {lane}",
  "sandbox.postBoard.laneEmpty": "Nada aqui ainda",
  "sandbox.postBoard.laneArchived": "Arquivado",
  "sandbox.postBoard.laneGenerating": "Gerando",
  "sandbox.postBoard.laneDraft": "Rascunho",
  "sandbox.postBoard.laneAwaitingReview": "Aguardando revisão",
  "sandbox.postBoard.lanePublished": "Publicado",
  "sandbox.postBoard.laneScheduled": "Agendado",
  "sandbox.postBoard.moveBlocked":
    "Este post está sem campos obrigatórios — abra-o para concluir antes de agendar.",
  "sandbox.postBoard.moveFailed": "Não foi possível mover este post",
  "sandbox.postBoard.moveInFlight": "Ainda movendo este post…",
  "sandbox.postBoard.moveNotATarget":
    "Gerando é definido pela geração, não à mão.",
  "sandbox.postBoard.nIssues": "{count} a corrigir antes de agendar",
  "sandbox.postBoard.newPost": "Novo post",
  "sandbox.postBoard.newPostGenerate": "Gerar",
  "sandbox.postBoard.newPostGenerateHint":
    "Escrever com IA, a partir do seu contexto",
  "sandbox.postBoard.newPostWrite": "Escrever",
  "sandbox.postBoard.newPostWriteHint": "Começar um rascunho vazio você mesmo",
  "sandbox.postBoard.importContent": "Importar conteúdo",
  "sandbox.postBoard.importContentHint":
    "Traga o HTML ou Markdown que você já escreveu",
  "sandbox.postBoard.importTitle": "Importar conteúdo",
  "sandbox.postBoard.importDescription":
    "Cole o HTML ou Markdown que você já escreveu. Vira um rascunho editável no seu design system — sem IA, sem créditos.",
  "sandbox.postBoard.importUpload": "Enviar um arquivo",
  "sandbox.postBoard.importRun": "Importar",
  "sandbox.postBoard.importEmpty":
    "Nada para importar — o conteúdo estava vazio.",
  "sandbox.postBoard.imported": "Importado — revise e publique.",
  "sandbox.postBoard.importAdjusted":
    "Importado — parte do conteúdo não tinha bloco correspondente neste site.",
  "sandbox.postBoard.importConverted": "{kind} ({count}) entrou como {as}.",
  "sandbox.postBoard.importDropped": "{kind} ({count}) ficou de fora.",
  "sandbox.postBoard.importAs.List": "lista",
  "sandbox.postBoard.importAs.Paragraph": "parágrafos",
  "sandbox.postBoard.importKind.heading": "Título",
  "sandbox.postBoard.importKind.paragraph": "Parágrafo",
  "sandbox.postBoard.importKind.list": "Lista",
  "sandbox.postBoard.importKind.quote": "Citação",
  "sandbox.postBoard.importKind.image": "Imagem",
  "sandbox.postBoard.importKind.table": "Tabela",
  "sandbox.postBoard.importKind.callout": "Destaque",
  "sandbox.postBoard.readyToSchedule": "Pronto para agendar",
  "sandbox.postBoard.selectPrompt": "Selecione um post para vê-lo aqui.",
  "sandbox.postBoard.untitled": "Post sem título",
  "sandbox.postBoard.generatingLabel": "Gerando…",
  "sandbox.postBoard.usesCredits": "Usa créditos de IA",
  "sandbox.postBoard.viewBoard": "Quadro",
  "sandbox.postBoard.viewList": "Lista",
  "sandbox.postCalendar.couldNotCreate": "Não foi possível criar",
  "sandbox.postCalendar.couldNotReschedule": "Não foi possível reagendar",
  "sandbox.postCalendar.createdScheduledPost": "Post agendado criado",
  "sandbox.postCalendar.legendScheduled": "Agendado",
  "sandbox.postCalendar.legendUnscheduled": "Não agendado",
  "sandbox.postCalendar.next": "Próximo mês",
  "sandbox.postCalendar.onlyScheduledCanMove":
    "Apenas posts agendados podem ser movidos.",
  "sandbox.postCalendar.previous": "Mês anterior",
  "sandbox.postCalendar.schedulePostOn": "Agendar um post em {date}",
  "sandbox.postCalendar.today": "Hoje",
  "sandbox.postCalendar.unscheduledHint":
    "Posts tracejados não estão agendados — estão na data de exibição deles, e nada vai publicá-los.",
  "sandbox.postCalendar.undatedEmpty": "Todos os posts têm data.",
  "sandbox.postCalendar.undatedLabel": "Sem data · {count}",
  "sandbox.postEditor.addPropLabel": "Adicionar propriedade",
  "sandbox.postEditor.authorsLabel": "Autores",
  "sandbox.postEditor.categoriesLabel": "Categorias",
  "sandbox.postEditor.contentTab": "Conteúdo",
  "sandbox.postEditor.coverAltDescription":
    "Descreve a imagem para leitores de tela e para quando ela não carrega. Vazio: o título do post é usado.",
  "sandbox.postEditor.coverAltLabel": "Texto alternativo da capa",
  "sandbox.postEditor.coverImageLabel": "Imagem de capa",
  "sandbox.postEditor.dateLabel": "Data de publicação",
  "sandbox.postEditor.dateModifiedLabel": "Data de atualização",
  "sandbox.postEditor.markUpdatedToday": "Marcar como atualizado hoje",
  "sandbox.postEditor.dateModifiedBeforeDate":
    "A data de atualização é anterior à de publicação. Corrija para salvar o post.",
  "sandbox.postEditor.notSavedDates": "Não salvo: confira as datas",
  "sandbox.postEditor.dateInvalid": "Data inválida. Use DD/MM/AAAA.",
  "sandbox.postEditor.datePlaceholder": "DD/MM/AAAA",
  "sandbox.postEditor.deletePost": "Excluir post",
  "sandbox.postEditor.deletePostCancel": "Cancelar",
  "sandbox.postEditor.deletePostConfirmBody":
    '"{title}" será removido permanentemente. Isso não pode ser desfeito.',
  "sandbox.postEditor.deletePostConfirmBodyDraft":
    '"{title}" será removido do seu rascunho. Nada vai ao ar até você publicar, e até lá você pode trazê-lo de volta descartando esta alteração em Publicar.',
  "sandbox.postEditor.deletePostConfirmBodyLive":
    '"{title}" está publicado ou agendado no site. Excluir tira a página dele do ar, e isso não pode ser desfeito. Para tirá-lo do site e mantê-lo, arquive em vez de excluir.',
  "sandbox.postEditor.deletePostConfirmBodyNeverPublished":
    '"{title}" será removido do seu rascunho. Ele nunca foi publicado, então nada muda no site no ar, e depois de removido não dá para trazer de volta.',
  "sandbox.postEditor.deletePostConfirmTitle": "Excluir este post?",
  "sandbox.postEditor.deletePostFailed": "Falha ao excluir",
  "sandbox.postEditor.deletePostSuccess": '"{title}" excluído',
  "sandbox.postEditor.deletingPost": "Excluindo…",
  "sandbox.postEditor.duplicateTitleWarning":
    "Já existe outro post com esse título. Títulos duplicados competem entre si na busca.",
  "sandbox.postEditor.excerptLabel": "Resumo",
  "sandbox.postEditor.extraPropsLabel": "Propriedades extras",
  "sandbox.postEditor.issuePlural": "problemas",
  "sandbox.postEditor.issueSingular": "problema",
  "sandbox.postEditor.keyPlaceholder": "chave",
  "sandbox.postEditor.legacyCodeBlock": "Bloco de código",
  "sandbox.postEditor.legacyContentPlaceholder": "Escreva o post…",
  "sandbox.postEditor.legacyImageDataUrl":
    "Dados de imagem colados não ficam no post. Envie a imagem ou use o endereço dela.",
  "sandbox.postEditor.legacyInsertImage": "Inserir imagem da biblioteca",
  "sandbox.postEditor.legacyInsertImageUrl": "Inserir imagem por URL",
  "sandbox.postEditor.legacySectionsNotice":
    "Este post também tem {count} blocos do editor de blocos. Eles são mantidos como estão; este editor só altera o corpo em HTML.",
  "sandbox.postEditor.missingFieldPlural":
    "Campos obrigatórios faltando: {fields}",
  "sandbox.postEditor.missingFieldSingular":
    "Campo obrigatório faltando: {fields}",
  "sandbox.postEditor.noAuthorsYet":
    "Nenhum autor ainda — crie alguns na coleção de autores.",
  "sandbox.postEditor.noCategoriesYet":
    "Nenhuma categoria ainda — crie algumas na coleção de categorias.",
  "sandbox.postEditor.noContentYet":
    "Este post ainda não tem conteúdo. Use ⊕ para adicionar seu primeiro bloco.",
  "sandbox.postEditScreen.notFound": "Este post não existe mais",
  "sandbox.postEditScreen.notFoundHint":
    "Ele pode ter sido excluído, ou o link aponta para um id que este site não tem.",
  "sandbox.postEditScreen.edit": "Editar",
  "sandbox.postEditScreen.preview": "Visualizar",
  "sandbox.postEditScreen.resizeSplit":
    "Redimensionar o editor e a visualização",
  "sandbox.postEditScreen.resizeSplitHint":
    "Arraste para redimensionar. Clique duas vezes para voltar ao padrão.",
  "sandbox.postPreview.desktop": "Desktop",
  "sandbox.postPreview.frameTitle": "Visualização do post",
  "sandbox.postPreview.missingParams": "Falta dado para montar a URL",
  "sandbox.postPreview.missingParamsHint":
    "Defina o slug do post e, quando a rota do blog usa uma, a categoria.",
  "sandbox.postPreview.mobile": "Celular",
  "sandbox.postPreview.noOrigin": "Esperando o site",
  "sandbox.postPreview.noOriginHint":
    "A visualização aparece assim que o site deste projeto estiver no ar.",
  "sandbox.postPreview.noRoute": "Este site não tem página de post",
  "sandbox.postPreview.noRouteHint":
    "Crie uma página com a seção de post do blog, ou defina o pageSlug do app de blog, e a visualização passa a renderizar.",
  "sandbox.postPreview.openInNewTab": "Abrir em nova aba",
  "sandbox.postPreview.refresh": "Atualizar",
  "sandbox.postEditor.postTitlePlaceholder": "Título do post",
  "sandbox.postEditor.readTimeLabel": "Tempo de leitura (minutos)",
  "sandbox.postEditor.previewRequiresSlugAndCategory":
    "Defina o slug do post (e sua categoria) mais o pageSlug do aplicativo de blog para visualizar",
  "sandbox.postEditor.previewTooltip":
    "Abrir visualização do post em uma nova aba",
  "sandbox.postEditor.scheduledDatetimeDescription":
    "Quando este post entra no ar. O site publica sozinho depois que esse momento passa.",
  "sandbox.postEditor.scheduledDatetimeLabel": "Entra no ar em",
  "sandbox.postEditor.removePropLabel": "Remover propriedade",
  "sandbox.postEditor.seePreview": "Ver visualização",
  "sandbox.postEditor.selectAuthorsPlaceholder": "Selecionar autores",
  "sandbox.postEditor.selectCategoriesPlaceholder": "Selecionar categorias",
  "sandbox.postEditor.seoCanonicalLabel": "URL canônica",
  "sandbox.postEditor.seoCanonicalPlaceholder":
    "https://exemplo.com/blog/meu-post",
  "sandbox.postEditor.seoDescriptionLabel": "Descrição de SEO",
  "sandbox.postEditor.seoImageLabel": "Imagem de SEO",
  "sandbox.postEditor.seoNoIndexingLabel":
    "Ocultar dos mecanismos de busca (noindex)",
  "sandbox.postEditor.seoSectionHint":
    "Sobrescreve como este post aparece nos mecanismos de busca. Campos vazios usam o título, resumo e imagem de capa do post.",
  "sandbox.postEditor.seoSectionLabel": "SEO",
  "sandbox.postEditor.seoTitleLabel": "Título de SEO",
  "sandbox.postEditor.settingsTab": "Configurações",
  "sandbox.postEditor.statusLabel": "Status",
  "sandbox.postEditor.slugDeduped":
    "Esse slug já estava em uso — salvamos como “{slug}”.",
  "sandbox.postEditor.slugLabel": "Slug",
  "sandbox.postEditor.slugPlaceholder": "meu-post",
  "sandbox.postEditor.valuePlaceholder": "valor",
  "sandbox.postList.noMatches":
    "Nenhum post corresponde à busca ou aos filtros.",
  "sandbox.postToolbar.allPosts": "Todos os posts",
  "sandbox.postToolbar.archiveSelected": "Arquivar selecionados",
  "sandbox.postToolbar.archiveSelectedPosts": "Arquivar posts selecionados",
  "sandbox.postToolbar.authorLabel": "Autor",
  "sandbox.postToolbar.categoryLabel": "Categoria",
  "sandbox.postToolbar.clearFilter": "Limpar filtro",
  "sandbox.postToolbar.deselectAll": "Desselecionar tudo",
  "sandbox.postToolbar.deselectAllPosts": "Desselecionar todos os posts",
  "sandbox.postToolbar.exitSelection": "Sair da seleção",
  "sandbox.postToolbar.filterBy": "Filtrar por",
  "sandbox.postToolbar.filterLabel": "Filtro",
  "sandbox.postToolbar.itemsSelected": "Selecionados: {count}",
  "sandbox.postToolbar.clearSearch": "Limpar busca",
  "sandbox.postToolbar.searchAriaLabel": "Buscar posts",
  "sandbox.postToolbar.searchPlaceholder": "Buscar posts",
  "sandbox.postToolbar.selectAll": "Selecionar tudo",
  "sandbox.postToolbar.selectAllPosts": "Selecionar todos os posts",
  "sandbox.postToolbar.sortAZ": "A–Z",
  "sandbox.postToolbar.sortBy": "Ordenar por",
  "sandbox.postToolbar.sortNewest": "Recentes",
  "sandbox.postToolbar.sortNewestFirst": "Mais recentes primeiro",
  "sandbox.postToolbar.sortOldest": "Antigas",
  "sandbox.postToolbar.sortOldestFirst": "Mais antigas primeiro",
  "sandbox.postToolbar.sortTitleAZ": "Título A–Z",
  "sandbox.postToolbar.sortTitleZA": "Título Z–A",
  "sandbox.postToolbar.sortZA": "Z–A",
  "sandbox.postToolbar.statusLabel": "Status",
  "sandbox.preview.catchAllParamLabel": "caminho",
  "sandbox.preview.choosePage": "Escolher página",
  "sandbox.preview.clickElementToAsk":
    "Clique em qualquer elemento para perguntar à IA",
  "sandbox.preview.collapseTerminal": "Recolher terminal",
  "sandbox.preview.expandTerminal": "Expandir terminal",
  "sandbox.preview.resizeTerminal": "Redimensionar terminal",
  "sandbox.preview.createNewPage": "Criar nova página",
  "sandbox.preview.otherChat.body":
    "Este preview mostra o rascunho do projeto. O chat ao lado edita uma cópia separada, então as mudanças dele não aparecem aqui.",
  "sandbox.preview.otherChat.action": "Abrir o chat deste rascunho",
  "sandbox.preview.devServerPreviewTitle":
    "Visualização do servidor de desenvolvimento",
  "sandbox.preview.deviceDesktop": "Desktop",
  "sandbox.preview.deviceMobile": "Celular (375px)",
  "sandbox.preview.deviceTablet": "Tablet (768px)",
  "sandbox.preview.enterToGo": "Enter para ir",
  "sandbox.preview.failedToCreatePage": "Falha ao criar página",
  "sandbox.preview.globalBadge": "Global",
  "sandbox.preview.globalComponents": "Componentes globais",
  "sandbox.preview.globalLoaders": "Loaders globais",
  "sandbox.preview.loaderBadge": "Loader",
  "sandbox.preview.loaderNoLongerExists": "Este loader não existe mais.",
  "sandbox.preview.noPagesFound": "Nenhuma página encontrada neste site.",
  "sandbox.preview.noSearchResults":
    "Nenhum resultado corresponde à sua pesquisa.",
  "sandbox.preview.moreResultsHint":
    "Mais {count}. Digite para filtrar a lista.",
  "sandbox.preview.siteRoutes": "Rotas do site",
  "sandbox.preview.noServerRunning": "Nenhum servidor em execução",
  "sandbox.preview.openInNewTab": "Abrir em nova aba",
  "sandbox.preview.mobileApp.button": "Ver no celular",
  "sandbox.preview.mobileApp.instruction":
    "Escaneie com a câmera do celular que tem o app Dev",
  "sandbox.preview.mobileApp.waiting":
    "O QR code aparece assim que suas alterações estiverem prontas para abrir.",
  "sandbox.preview.mobileApp.noProtocol":
    "Configure o protocolo do app na Eitri nas configurações do projeto, em Preview.",
  "sandbox.preview.mobileApp.copied": "Link copiado",
  "sandbox.preview.mobileApp.new": "Novo: veja suas alterações no app",
  "sandbox.preview.pageAlreadyExists":
    'Uma página com o caminho "{path}" já existe.',
  "sandbox.preview.pageCreated": 'Página "{name}" criada',
  "sandbox.preview.blockOnNoPage":
    "Este bloco não é usado em nenhuma página, então não há o que visualizar.",
  "sandbox.preview.previewMetadataNotReady":
    "Metadados de visualização não estão prontos ainda",
  "sandbox.preview.pageSchemaNotReady":
    "O site ainda está carregando. Tente de novo em instantes.",
  "sandbox.preview.searchPagesAndComponents":
    "Procurar páginas e componentes...",
  "sandbox.preview.startingPreview": "Iniciando seu preview",
  "sandbox.preview.startingPreviewHint":
    "Mostrando seu site publicado. Você já pode fazer alterações — elas aparecem quando o preview estiver pronto.",
  "sandbox.preview.templateNoLongerExists":
    "O modelo selecionado não existe mais.",
  "sandbox.preview.valueForParam": "Valor de {label}",
  "sandbox.preview.blocksEditor": "Editor de blocos",
  "sandbox.preview.visualEditor": "Editor visual",
  "sandbox.preview.pullRequestPreviewBuilding":
    "Construindo o preview do pull request",
  "sandbox.preview.pullRequestPreviewBuildingHint":
    "Enquanto isso, suas alterações aparecem com o código publicado. O código do pull request aparece quando o preview dele ficar pronto.",
  "sandbox.preview.pullRequestPreviewFailed":
    "O deploy do preview do pull request falhou",
  "sandbox.preview.pullRequestPreviewNone": "Este pull request não tem preview",
  "sandbox.preview.pullRequestPreviewMissingHint":
    "Suas alterações aparecem com o código publicado. Para ver o código do pull request, abra em modo código.",
  "sandbox.preview.openInCodeMode": "Abrir em modo código",
  "sandbox.preview.viewPullRequest": "Ver pull request",
  "sandbox.productBlocks.addProductIdButton": "Adicionar ID do produto",
  "sandbox.productBlocks.addProductsButton": "Adicionar produtos",
  "sandbox.productBlocks.addProductsDescription":
    "Pesquise produtos VTEX ou escolha uma categoria ou cluster",
  "sandbox.productBlocks.browseProductsButton": "Procurar produtos",
  "sandbox.productBlocks.changeButton": "Alterar",
  "sandbox.productBlocks.chooseProductButton": "Escolher um produto",
  "sandbox.productBlocks.ctaLabelField": "Rótulo de CTA",
  "sandbox.productBlocks.ctaLabelPlaceholder": "Ver produto",
  "sandbox.productBlocks.dragToReorderLabel": "Arraste para reordenar",
  "sandbox.productBlocks.headingH1": "H1",
  "sandbox.productBlocks.headingH2": "H2",
  "sandbox.productBlocks.headingH3": "H3",
  "sandbox.productBlocks.headingNormal": "Normal",
  "sandbox.productBlocks.idLabel": "ID {id}",
  "sandbox.productBlocks.loadingEllipsis": "Carregando…",
  "sandbox.productBlocks.productCardLabel": "Cartão de produto",
  "sandbox.productBlocks.productField": "Produto",
  "sandbox.productBlocks.productPlural": "produtos",
  "sandbox.productBlocks.productSingular": "produto",
  "sandbox.productBlocks.productSlugField": "Slug do produto",
  "sandbox.productBlocks.productSlugPlaceholder": "slug-do-produto",
  "sandbox.productBlocks.productWithId": "Produto {id}",
  "sandbox.productBlocks.removeProductButton": "Remover produto",
  "sandbox.productBlocks.removeProductIdButton": "Remover ID do produto",
  "sandbox.productBlocks.removeProductLabel": "Remover produto",
  "sandbox.productBlocks.shelfTitlePlaceholder": "Título da prateleira",
  "sandbox.productBlocks.skuIdPlaceholder": "151331",
  "sandbox.productBlocks.startDevServerDescription":
    "Inicie o servidor de desenvolvimento para procurar produtos ou adicione IDs de SKU abaixo.",
  "sandbox.productBlocks.vtexProductIdPlaceholder":
    "ID de produto VTEX (ex. 151331)",
  "sandbox.productBlocks.vtexProductIds": "IDs de produtos VTEX",
  "sandbox.productPickerDialog.addProducts": "Adicionar produtos",
  "sandbox.productPickerDialog.categoryLabel": "Categoria: ",
  "sandbox.productPickerDialog.change": " — alterar",
  "sandbox.productPickerDialog.chooseProduct": "Escolher um produto",
  "sandbox.productPickerDialog.clusterIdPlaceholder":
    "ID da coleção / cluster (ex.: 2140)",
  "sandbox.productPickerDialog.couldNotLoad":
    "Não foi possível carregar — o servidor de desenvolvimento está em execução?",
  "sandbox.productPickerDialog.done": "Concluído",
  "sandbox.productPickerDialog.enterClusterPrompt":
    "Digite um ID de coleção ou cluster.",
  "sandbox.productPickerDialog.filterCategoriesPlaceholder":
    "Filtrar categorias…",
  "sandbox.productPickerDialog.loadingCategories": "Carregando categorias…",
  "sandbox.productPickerDialog.loadingProducts": "Carregando produtos…",
  "sandbox.productPickerDialog.modeCategory": "Categoria",
  "sandbox.productPickerDialog.modeClusterId": "ID do cluster",
  "sandbox.productPickerDialog.modeSearch": "Busca",
  "sandbox.productPickerDialog.noCategories": "Nenhuma categoria.",
  "sandbox.productPickerDialog.noProductsFound": "Nenhum produto encontrado.",
  "sandbox.productPickerDialog.noneSelected": "Nenhum selecionado",
  "sandbox.productPickerDialog.pickCategoryPrompt":
    "Escolha uma categoria para ver seus produtos.",
  "sandbox.productPickerDialog.searchProductsPlaceholder":
    "Buscar produtos por nome ou ID…",
  "sandbox.productPickerDialog.selectedCount": "{count} selecionado(s)",
  "sandbox.recordEditor.fieldAvatar": "Avatar",
  "sandbox.recordEditor.fieldCompany": "Empresa",
  "sandbox.recordEditor.fieldEmail": "E-mail",
  "sandbox.recordEditor.fieldJobTitle": "Cargo",
  "sandbox.recordEditor.fieldName": "Nome",
  "sandbox.recordEditor.fieldType": "Tipo",
  "sandbox.recordEditor.fieldUrl": "Site",
  "sandbox.recordEditor.optionOrganization": "Organização",
  "sandbox.recordEditor.optionPerson": "Pessoa",
  "sandbox.recordEditor.placeholderEmail": "autor@exemplo.com",
  "sandbox.recordEditor.placeholderUrl": "https://exemplo.com",
  "sandbox.recordEditor.titleAuthor": "Autor",
  "sandbox.redirectFormDialog.title": "Criar redirecionamento",
  "sandbox.redirectFormDialog.submit": "Criar",
  "sandbox.redirectFormDialog.pending": "Criando…",
  "sandbox.redirectFormDialog.cancel": "Cancelar",
  "sandbox.redirectFormDialog.errorRequired": "De e Para são obrigatórios.",
  "sandbox.redirectEditor.discardQueryParameters":
    "Descartar parâmetros de consulta",
  "sandbox.redirectEditor.fromDescription":
    "O caminho de origem a corresponder. Suporta sintaxe URLPattern (ex. /produto/:slug).",
  "sandbox.redirectEditor.fromLabel": "De",
  "sandbox.redirectEditor.fromPlaceholder": "/caminho-antigo",
  "sandbox.redirectEditor.statusDescription":
    "Um código de status explícito prevalece sobre o tipo.",
  "sandbox.redirectEditor.statusFromType": "Seguir o tipo ({status})",
  "sandbox.redirectEditor.statusLabel": "Código de status",
  "sandbox.redirectEditor.typeHint":
    "Use **Temporário** quando o redirecionamento pode mudar; **Permanente** permite que os navegadores façam cache.",
  "sandbox.redirectEditor.title": "Redirecionamento",
  "sandbox.redirectEditor.toDescription":
    "O destino — um caminho relativo ou uma URL absoluta.",
  "sandbox.redirectEditor.toLabel": "Para",
  "sandbox.redirectEditor.toPlaceholder": "/caminho-novo",
  "sandbox.redirectEditor.typeLabel": "Tipo",
  "sandbox.redirectEditor.typePermanent": "Permanente ({status})",
  "sandbox.redirectEditor.typePlaceholder": "Tipo",
  "sandbox.redirectEditor.typeTemporary": "Temporário ({status})",
  "sandbox.cmsSettings.title": "CMS",
  "sandbox.cmsSettings.preview.title": "Preview",
  "sandbox.cmsSettings.preview.description":
    "Veja suas alterações antes de publicá-las.",
  "sandbox.cmsSettings.fastPreview.label": "Preview Rápido",
  "sandbox.cmsSettings.fastPreview.description":
    "Novos chats começam como sessões de CMS, pré-visualizadas no seu servidor de preview em vez de um sandbox. Chats existentes mantêm o modo com que foram criados.",
  "sandbox.cmsSettings.fastPreview.needsPreviewServerUrl":
    "Defina um servidor de preview acima para ativar o Preview Rápido.",
  "sandbox.cmsSettings.editorV8.previewInEditor":
    "O servidor de preview e o preview instantâneo são definidos no deco Editor.",
  "sandbox.cmsSettings.editorV8.editInEditor": "Editar no deco Editor",
  "sandbox.cmsSettings.blocksV8.needsPreviewServerUrl":
    "Adicione o endereço do seu site acima para visualizar rascunhos. Até lá, novos chats começam uma sessão de código.",
  "sandbox.cmsSettings.fastPreviewInPlace.label":
    "Preview instantâneo (experimental)",
  "sandbox.cmsSettings.backgroundCommit.label":
    "Mostrar o salvamento antes do commit",
  "sandbox.cmsSettings.backgroundCommit.description":
    "O preview mostra cada edição assim que o Studio a recebe, e ela chega à branch alguns segundos depois. Vale para todos os projetos desta organização.",
  "sandbox.cmsSettings.fastPreviewInPlace.description":
    "Atualiza as edições no lugar, sem esperar o salvamento — bem mais rápido, mas só funciona em sites que têm a rota /live/previews.",
  "sandbox.cmsSettings.mobileApp.label": "App mobile (Eitri)",
  "sandbox.cmsSettings.mobileApp.description":
    "Este projeto é um app mobile da Eitri: o canvas mostra uma aproximação, e quem edita vê as alterações de verdade no celular, com o app Dev.",
  "sandbox.cmsSettings.mobileApp.protocolLabel": "Protocolo do app na Eitri",
  "sandbox.cmsSettings.mobileApp.protocolHint":
    "O mesmo do Console da Eitri → Configurações do aplicativo. O app Dev abre <protocolo>-dev://.",
  "sandbox.cmsSettings.mobileApp.protocolInvalid":
    "Use letras minúsculas, números, ponto, hífen ou +, começando com uma letra.",
  "sandbox.cmsSettings.mobileApp.iosInstallUrlLabel": "Link de instalação iOS",
  "sandbox.cmsSettings.mobileApp.androidInstallUrlLabel":
    "Link de instalação Android",
  "sandbox.cmsSettings.mobileApp.installHint":
    "Opcional. O QR code abre uma página do Studio que abre o app ou, se ele não estiver instalado, mostra estes links. Os links de instalação precisam ser https.",
  "sandbox.cmsSettings.contentEditing.on": "Ativado",
  "sandbox.cmsSettings.contentEditing.onDescription":
    "O Editor do Site oferece Conteúdo e abre Blocos ao lado do Preview no desktop.",
  "sandbox.cmsUnavailable.noPreviewServer":
    "É uma sessão de CMS, mas este projeto não tem servidor de preview configurado.",
  "sandbox.cmsUnavailable.noRepo":
    "É uma sessão de CMS, mas este projeto não tem repositório do GitHub para salvar.",
  "sandbox.cmsUnavailable.startCodingSession":
    "Continuar esta branch em uma sessão de código",
  "sandbox.previewServerUrlField.description":
    "O endereço do seu servidor ativo, usado para pré-visualizar conteúdo. Necessário para o Preview Rápido.",
  "sandbox.previewServerUrlField.descriptionBlocksV8":
    "O endereço do seu site no ar. O Studio mostra seus rascunhos nele antes de você publicar. Um endereço novo mostra rascunhos após a próxima publicação.",
  "sandbox.previewServerUrlField.label": "Servidor de preview",
  "sandbox.previewServerUrlField.placeholder": "https://exemplo.com",
  "sandbox.fieldDescriptionTooltipsField.label": "Descrições compactas",
  "sandbox.fieldDescriptionTooltipsField.description":
    "No formulário de blocos, exibe a descrição do campo como um tooltip ao passar o mouse sobre o título, em vez de texto abaixo do título.",
  "sandbox.vtexMediaUploadField.label": "Mídia na VTEX da loja",
  "sandbox.vtexMediaUploadField.description":
    "Imagens de até 4 MB e vídeos MP4 de até 30 MB vão para o File Manager da VTEX da loja, pela única conexão VTEX do projeto. O resto, ou qualquer falha, fica no armazenamento do projeto.",
  "sandbox.legacyBlogPostFormatField.label": "Editor de blogpost legado",
  "sandbox.legacyBlogPostFormatField.description":
    "Edita o corpo do post via HTML, num único editor de texto rico salvo no campo content, o formato que templates de blog mais antigos leem, em vez de em blocos.",
  "sandbox.runnableBlockEditor.availableModeDescription":
    "{typeLabel} — edições permanecem locais até que você salve como um {singular} global. Execute para invocar contra a visualização em tempo real.",
  "sandbox.runnableBlockEditor.closeJsonEditor": "Fechar editor JSON",
  "sandbox.runnableBlockEditor.closeResult": "Fechar resultado",
  "sandbox.runnableBlockEditor.collapse": "Recolher",
  "sandbox.runnableBlockEditor.collapseResult": "Recolher resultado",
  "sandbox.runnableBlockEditor.editAsJson": "Editar como JSON",
  "sandbox.runnableBlockEditor.expand": "Expandir",
  "sandbox.runnableBlockEditor.expandResult": "Expandir resultado",
  "sandbox.runnableBlockEditor.failedToRun": "Falha ao executar {singular}",
  "sandbox.runnableBlockEditor.freeformPropsEmptyState":
    "Este {singular} não publica um esquema de props. Edite suas props como JSON e execute.",
  "sandbox.runnableBlockEditor.inferredSchemaNotice":
    "Este {singular} não publica um esquema de props — os campos abaixo são inferidos de seus valores salvos. Use o editor JSON para adicionar props não mostrados aqui.",
  "sandbox.runnableBlockEditor.invalidJsonError":
    "JSON inválido — mudanças não são salvas até que seja analisado.",
  "sandbox.runnableBlockEditor.noInputEmptyState":
    "Este {singular} não aceita entrada configurável. Execute para ver seu resultado.",
  "sandbox.runnableBlockEditor.openInNewTabTooltip":
    "Abrir em nova aba (executa novamente o {singular})",
  "sandbox.runnableBlockEditor.openResultInNewTabAriaLabel":
    "Abrir resultado em nova aba",
  "sandbox.runnableBlockEditor.pressRunToInvoke":
    "Pressione Executar para invocar este {singular}.",
  "sandbox.runnableBlockEditor.resultPanelTitle": "Resultado",
  "sandbox.runnableBlockEditor.run": "Executar",
  "sandbox.runnableBlockEditor.runAriaLabel": "Executar {singular}",
  "sandbox.runnableBlockEditor.running": "Executando {singular}…",
  "sandbox.runnableBlockEditor.saveAsGlobal": "Salvar como {singular} global",
  "sandbox.runnableBlockEditor.saveAsGlobalAriaLabel":
    "Salvar como {singular} global",
  "sandbox.runnableBlockEditor.savedModeDescription":
    "{singular} global — mudanças são salvas automaticamente. Execute para invocar contra a visualização em tempo real.",
  "sandbox.runnableBlocksBrowser.emptyFolder": "Esta pasta está vazia.",
  "sandbox.runnableBlocksBrowser.emptyFolderNoManifest":
    "Inicie o servidor de desenvolvimento de pré-visualização para que o manifest seja carregado.",
  "sandbox.runnableBlocksBrowser.emptyFolderTitle": "Nenhum {kind} aqui",
  "sandbox.runnableBlocksBrowser.folderBreadcrumb": "Navegação de pastas",
  "sandbox.runnableBlocksBrowser.hideSaved": "Ocultar salvos",
  "sandbox.runnableBlocksBrowser.noSearchResults":
    'Nenhum {kind} corresponde a "{query}"',
  "sandbox.runnableBlocksBrowser.noSearchResultsDescription":
    "A pesquisa abrange todas as pastas — tente um termo diferente.",
  "sandbox.runnableBlocksBrowser.savedBlockToast":
    '{singular} "{blockId}" salvo(a)',
  "sandbox.runnableBlocksBrowser.savedCountLabel": "{count} salvo(s)",
  "sandbox.runnableBlocksBrowser.searchAriaLabel": "Pesquisar todos os {kind}",
  "sandbox.runnableBlocksBrowser.searchPlaceholder":
    "Pesquisar todos os {kind}…",
  "sandbox.runnableBlocksBrowser.seeSaved": "Ver salvos",
  "sandbox.runtimeFields.auto": "Automático",
  "sandbox.runtimeFields.autoDetect": "Auto-detectar",
  "sandbox.runtimeFields.devServerPort": "Porta do servidor de desenvolvimento",
  "sandbox.runtimeFields.devServerPortDescription":
    "Deixe em branco para deixar o executor escolher.",
  "sandbox.runtimeFields.packageManager": "Gerenciador de pacotes",
  "sandbox.runtimeFields.packagePath": "Caminho do pacote",
  "sandbox.runtimeFields.packagePathDescription":
    "Caminho (relativo à raiz do repositório) do diretório que contém package.json. Deixe em branco para a raiz do repositório.",
  "sandbox.runtimeCommands.advanced": "Avançado",
  "sandbox.runtimeCommands.packageManagerDefault":
    "Padrão do gerenciador de pacotes",
  "sandbox.runtimeCommands.installCommand": "Comando de instalação",
  "sandbox.runtimeCommands.installCommandDescription":
    "Substitui a instalação do gerenciador de pacotes, por exemplo para instalar só o workspace que o preview usa. Roda no caminho do pacote. Deixe em branco para usar o padrão.",
  "sandbox.runtimeCommands.devCommand": "Comando de dev",
  "sandbox.runtimeCommands.devCommandDescription":
    "Substitui o script dev ou start. Roda no caminho do pacote e precisa escutar em $PORT. Deixe em branco para usar o padrão.",
  "sandbox.runtimeApps.title": "Outros apps",
  "sandbox.runtimeApps.description":
    "Outros apps deste repositório para ver ao lado do principal, até {max}. Cada um roda o próprio servidor de desenvolvimento.",
  "sandbox.runtimeApps.add": "Adicionar app",
  "sandbox.runtimeApps.remove": "Remover {path}",
  "sandbox.runtimeApps.duplicate": "Este app já está na lista.",
  "sandbox.appTabs.label": "Apps",
  "sandbox.appTabs.root": "raiz",
  "sandbox.appTabs.main": "Principal",
  "sandbox.appTabs.remove": "Remover {app}",
  "sandbox.appTabs.add": "Adicionar outro app deste repositório",
  "sandbox.appTabs.pathLabel":
    "Caminho do app no repositório, como apps/checkout",
  "sandbox.appTabs.mainHint": "O chat e o editor trabalham neste app.",
  "sandbox.appTabs.extraHint":
    "Só preview. O chat continua trabalhando em {app}.",
  "sandbox.appPane.previewOnly":
    "Só preview. O chat e o editor continuam em {app}.",
  "sandbox.appTabs.saveError": "Não foi possível salvar os apps do projeto.",
  "sandbox.appTabs.split": "Ver lado a lado",
  "sandbox.appTabs.single": "Ver um app",
  "sandbox.appPane.path": "Caminho em {app}",
  "sandbox.appPane.reload": "Recarregar {app}",
  "sandbox.appPane.openInNewTab": "Abrir {app} em nova aba",
  "sandbox.appPane.close": "Fechar {app}",
  "sandbox.appPane.failed":
    "A sandbox não conseguiu iniciar. Tente de novo em {app}.",
  "sandbox.appPane.waiting": "Iniciando a sandbox…",
  "sandbox.appPane.noUrl": "Este app não tem endereço de preview.",
  "sandbox.appPane.notStarted":
    "{app} ainda não está rodando: a sandbox subiu antes de ele ser adicionado.",
  "sandbox.appPane.start": "Iniciar {app}",
  "sandbox.savedSectionEditor.closeJsonEditor": "Fechar editor JSON",
  "sandbox.saveStatus.failed": "Não foi possível salvar",
  "sandbox.saveStatus.saved": "Salvo",
  "sandbox.saveStatus.saving": "Salvando…",
  "sandbox.savedSectionEditor.editAsJson": "Editar como JSON",
  "sandbox.savedSectionEditor.globalSectionDescription":
    "Seção global — alterações são salvas automaticamente e aplicadas em todos os locais onde é usada.",
  "sandbox.savedSectionEditor.invalidJsonError":
    "JSON inválido — as alterações não serão salvas até que seja processado.",
  "sandbox.savedSectionEditor.noEditableFields":
    "Nenhum campo editável para esta seção.",
  "sandbox.schemaless.agentPrompt":
    "O conteúdo deste site é editado no deco Studio, mas o Studio ainda não recebeu o schema do site, então os formulários de conteúdo mostram campos crus. Configure isso neste repositório:\n\n1. Garanta que o @decocms/blocks está na versão 8.11.0 ou mais nova (atualize se não estiver) e rode `npx deco skills install` para adicionar as skills do framework deco a este repositório.\n2. Carregue a skill deco-site-workflow e siga o references/schema.md dela: gere o schema com `npx deco schema` e faça commit de .deco/schema.gen.json; faça o DECO_SITE apontar para o site {site} do Studio; envie o schema ao Studio com `npx deco schema push`; e inclua `npx deco schema push` no deploy de produção (depois que o deploy der certo, com uma chave de API do Studio no secret DECO_TOKEN) para que todo deploy o envie.\n3. Rode `npx deco check` e me conte o que você mudou e o que cada comando imprimiu.",
  "sandbox.schemaless.agentPromptSiteUnknown":
    "que este projeto usa (me pergunte o nome se não encontrar)",
  "sandbox.schemaless.back": "Todos os blocos",
  "sandbox.schemaless.bannerBody":
    "Este site ainda não enviou ao Studio o schema dele (a descrição dos campos de cada formulário), então cada bloco abre com campos simples criados a partir dos valores salvos. Salvar continua mantendo todo o resto como está. Peça ao agente de código que trabalha no seu site para configurar isso: copie o prompt e cole no agente. Leva um deploy, e os formulários aqui se atualizam sozinhos.",
  "sandbox.schemaless.bannerTitle":
    "Os formulários de conteúdo estão mostrando campos crus",
  "sandbox.schemaless.copyPrompt": "Copiar prompt para o seu agente",
  "sandbox.schemaless.copyPromptFailed":
    "Não foi possível copiar o prompt. Verifique se esta página pode usar a área de transferência e tente de novo.",
  "sandbox.schemaless.empty": "Vazio",
  "sandbox.schemaless.installSkill": "Instalar a skill",
  "sandbox.schemaless.item": "Item {n}",
  "sandbox.schemaless.itemCount": "{count} itens",
  "sandbox.schemaless.listLabel": "Blocos salvos",
  "sandbox.schemaless.noBlocks": "Nenhum bloco salvo ainda.",
  "sandbox.schemaless.noMatches": "Nenhum bloco corresponde à busca.",
  "sandbox.schemaless.noType": "Sem tipo",
  "sandbox.schemaless.notANumber":
    "Digite um número. O valor salvo continua até você digitar.",
  "sandbox.schemaless.notSet": "Sem valor",
  "sandbox.schemaless.pickBlock": "Escolha um bloco para ver o conteúdo.",
  "sandbox.schemaless.promptCopied": "Copiado",
  "sandbox.schemaless.promptCopiedAnnouncement":
    "Prompt copiado para a área de transferência",
  "sandbox.schemaless.searchPlaceholder": "Buscar blocos",
  "sandbox.schemaless.usesSkill": "Usa a skill deco-site-workflow",
  "sandbox.sectionRenameDialog.cancel": "Cancelar",
  "sandbox.sectionRenameDialog.description":
    "Atualiza o nome de exibição. A chave interna permanece a mesma para que as páginas que referem esta seção continuem funcionando.",
  "sandbox.sectionRenameDialog.keyLabel": "Chave",
  "sandbox.sectionRenameDialog.nameLabel": "Nome",
  "sandbox.sectionRenameDialog.save": "Salvar",
  "sandbox.sectionRenameDialog.saving": "Salvando…",
  "sandbox.sectionRenameDialog.title": "Renomear seção",
  "sandbox.sectionsRightPane.selectSectionDescription":
    "Escolha uma seção salva para editar, ou uma disponível para personalizar e salvar como global.",
  "sandbox.sectionsRightPane.selectSectionTitle":
    "Selecione uma seção para editar",
  "sandbox.stateCard.erroredHeadline": "Não foi possível iniciar o sandbox",
  "sandbox.stateCard.githubConnectionMissingMessage":
    "A conexão do GitHub usada neste chat foi removida. Vincule o repositório novamente para iniciar o sandbox.",
  "sandbox.stateCard.linkRepoAgain": "Vincular repositório",
  "sandbox.stateCard.githubNotAuthenticatedMessage":
    "O repositório GitHub deste projeto não está autenticado. Reconecte em Conexões e tente novamente.",
  "sandbox.stateCard.reconnectGithub": "Reconectar GitHub",
  "sandbox.stateCard.resume": "Retomar",
  "sandbox.stateCard.resumeToContinue": "Retome para continuar.",
  "sandbox.stateCard.retry": "Tentar Novamente",
  "sandbox.stateCard.sandboxUnavailableHeadline": "Este Studio não tem sandbox",
  "sandbox.stateCard.sandboxUnavailableMessage":
    "Este rascunho precisa de um sandbox, e este Studio roda sem um. Para editar conteúdo sem sandbox, defina a URL do servidor de preview nas configurações do projeto, ative o Fast Preview e crie um novo rascunho.",
  "sandbox.stateCard.suspendedHeadline": "O sandbox está pausado",
  "sandbox.tableBlock.addColumn": "Adicionar coluna",
  "sandbox.tableBlock.addRow": "Adicionar linha",
  "sandbox.tableBlock.headerPlaceholder": "Cabeçalho {n}",
  "sandbox.tableBlock.noRowsYet": "Nenhuma linha ainda — adicione uma abaixo.",
  "sandbox.tableBlock.removeColumn": "Remover coluna {n}",
  "sandbox.tableBlock.removeRow": "Remover linha {n}",
  "sandbox.toolbar.closeTab": "Fechar {tab}",
  "sandbox.toolbar.moreActions": "Mais ações",
  "sandbox.toolbar.noScriptsFound": "Nenhum script encontrado",
  "sandbox.toolbar.restart": "Reiniciar",
  "sandbox.toolbar.resume": "Retomar",
  "sandbox.toolbar.retry": "Tentar Novamente",
  "sandbox.toolbar.run": "Executar",
  "sandbox.toolbar.runAScript": "executar um script",
  "sandbox.toolbar.runScript": "Executar script",
  "sandbox.toolbar.setupTab": "sandbox",
  "sandbox.toolbar.start": "Iniciar",
  "sandbox.toolbar.startProcess": "Iniciar processo",
  "sandbox.toolbar.stop": "Parar",
  "sandbox.toolbar.stopProcess": "Parar processo",
  "sandbox.toolbar.stopSandboxTooltip": "Parar sandbox",
  "sandbox.toolbar.stopping": "Parando…",
  "sandbox.variantCalendar.always": "Sempre",
  "sandbox.variantCalendar.calendarMode": "Calendário",
  "sandbox.variantCalendar.dateMatcherInfo":
    "Variantes condicionadas a um critério de data aparecem aqui.",
  "sandbox.variantCalendar.hiddenOngoingVariants":
    '{count} variante(s) em andamento oculta(s) — ative "Mostrar em andamento" para visualizar.',
  "sandbox.variantCalendar.next": "Próximo",
  "sandbox.variantCalendar.noDatedVariants":
    "Nenhuma variante com data à vista.",
  "sandbox.variantCalendar.noScheduledVariants": "Nenhuma variante agendada.",
  "sandbox.variantCalendar.ongoing": "Em andamento",
  "sandbox.variantCalendar.previous": "Anterior",
  "sandbox.variantCalendar.showOngoing": "Mostrar em andamento ({count})",
  "sandbox.variantCalendar.timelineMode": "Linha do tempo",
  "sandbox.variantCalendar.today": "Hoje",
  "sandbox.variantCalendar.todayLabel": "Hoje",
  "sandbox.variantCalendar.variantBlock": "Variante / Bloco",
  "sandbox.visualEditorPrompt.inputPlaceholder": "Pergunte à IA...",
  "sandbox.visualEditorPrompt.sendButton": "Enviar",
  "sandbox.calendarView.noDraft.title":
    "Escolha um rascunho para planejar suas campanhas",
  "sandbox.calendarView.noDraft.desc":
    "Suas campanhas ficam salvas em um rascunho, como qualquer outra edição. Escolha um rascunho na barra acima ou abra o editor do site para começar um.",
  "sandbox.calendarView.loadFailed":
    "Não foi possível carregar suas campanhas.",
  "sandbox.calendarView.loadFailedHint":
    "Nada foi alterado. Tente de novo em instantes.",
  "sandbox.dateCampaigns.intro":
    "Campanhas mudam o site numa janela de datas. As mudanças vão ao ar quando você publica.",
  "sandbox.dateCampaigns.tabsLabel": "Campanhas a mostrar",
  "sandbox.dateCampaigns.tabCurrent": "Campanhas",
  "sandbox.dateCampaigns.tabEnded": "Encerradas",
  "sandbox.dateCampaigns.colCampaign": "Campanha",
  "sandbox.dateCampaigns.today": "Hoje",
  "sandbox.dateCampaigns.colStatus": "Status",
  "sandbox.dateCampaigns.noneCurrent": "Nenhuma campanha no ar ou agendada.",
  "sandbox.dateCampaigns.noneEnded": "Nenhuma campanha encerrada ainda.",
  "sandbox.dateCampaigns.edit": "Editar",
  "sandbox.dateCampaigns.editNamed": "Editar {name}",
  "sandbox.dateCampaigns.new": "Nova campanha",
  "sandbox.dateCampaigns.empty.title": "Nenhuma campanha ainda",
  "sandbox.dateCampaigns.empty.desc":
    "Crie uma aqui ou a partir de uma variante no editor do site: escolha a regra “Campanha” e digite um nome.",
  "sandbox.dateCampaigns.status.running": "No ar",
  "sandbox.dateCampaigns.status.upcoming": "Agendada",
  "sandbox.dateCampaigns.status.ended": "Encerrada",
  "sandbox.dateCampaigns.status.always": "Sempre ativa",
  "sandbox.dateCampaigns.status.unreadable": "Datas ilegíveis",
  "sandbox.dateCampaigns.state.new": "Ainda não publicada",
  "sandbox.dateCampaigns.state.changed": "Alterada no seu rascunho",
  "sandbox.dateCampaigns.removedTitle": "Removidas no seu rascunho",
  "sandbox.dateCampaigns.removedHint":
    "Estas campanhas param quando você publicar. Para manter uma, crie-a de novo com o mesmo nome.",
  "sandbox.dateCampaigns.unreadableHint":
    "Uma das datas não pode ser lida, então as variantes dela não aparecem. Escolha novas datas e salve.",
  "sandbox.dateCampaigns.publishedWindow": "Publicado: {window}",
  "sandbox.dateCampaigns.saveDates": "Salvar datas",
  "sandbox.dateCampaigns.delete": "Excluir campanha",
  "sandbox.dateCampaigns.deleted": "Campanha “{name}” excluída do seu rascunho",
  "sandbox.dateCampaigns.deletedHint":
    "Ela sai do site quando você publicar. Desfazer traz ela de volta.",
  "sandbox.dateCampaigns.missing.title":
    "Seu site precisa de uma atualização para campanhas",
  "sandbox.dateCampaigns.missing.desc":
    "Peça ao seu desenvolvedor para atualizar o site para a versão mais recente do Blocks e publicá-lo. Suas campanhas vão aparecer aqui.",
  "sandbox.dateCampaigns.replaced.title":
    "Seu site cuida das campanhas no próprio código",
  "sandbox.dateCampaigns.replaced.desc":
    "Os desenvolvedores definiram as próprias campanhas, então elas não podem ser alteradas aqui. Pergunte a eles como mudar uma.",
  "sandbox.dateCampaigns.conflict.title":
    "Seu site já tem um bloco chamado “campaigns”",
  "sandbox.dateCampaigns.conflict.desc":
    "Ele não é uma lista de campanhas, então ainda não dá para adicionar campanhas. Renomeie esse bloco e volte aqui.",
  "sandbox.previewAs.label": "Visualizar como",
  "sandbox.previewAs.intro":
    "Só esta pré-visualização muda. Seus visitantes continuam vendo o site como ele está.",
  "sandbox.previewAs.unavailable":
    "Faça uma mudança ou publique o site primeiro; depois a pré-visualização pode mostrar outro momento ou forçar um teste.",
  "sandbox.previewAs.momentLabel": "Visualizar em",
  "sandbox.previewAs.momentHint":
    "As campanhas aparecem como vão estar neste momento. Os horários estão no fuso do seu computador.",
  "sandbox.previewAs.now": "Agora",
  "sandbox.previewAs.testsLabel": "Testes A/B",
  "sandbox.previewAs.testsHint":
    "Sem escolha: você vê o lado que a sua própria visita recebeu.",
  "sandbox.previewAs.noTests": "Nenhum teste A/B ainda.",
  "sandbox.previewAs.testsLoadFailed": "Não foi possível carregar seus testes.",
  "sandbox.previewAs.tryAgain": "Tentar de novo",
  "sandbox.previewAs.off": "Desligado",
  "sandbox.previewAs.on": "Ligado",
  "sandbox.previewAs.reset": "Mostrar como está agora",
} satisfies Record<keyof typeof sandboxEn, string>;
