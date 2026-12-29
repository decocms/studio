import type { siteEditor as siteEditorEn } from "../en/site-editor.ts";

export const siteEditor = {
  "siteEditor.details": "Detalhes",
  "siteEditor.tryAgain": "Tentar de novo",
  "siteEditor.publish.published":
    "Publicado. Seu site vai mostrar em instantes.",
  "siteEditor.publish.publishedOn":
    "Publicado. {host} vai mostrar em instantes.",
  "siteEditor.publish.nothingToPublish": "Nada para publicar",
  "siteEditor.publish.everythingPublished": "Tudo já está publicado.",
  "siteEditor.publish.publishedMeanwhile":
    "Outra pessoa publicou enquanto você publicava, então nada mudou. Revise suas alterações e publique de novo.",
  "siteEditor.publish.changedMeanwhile":
    "Suas alterações mudaram enquanto você revisava. Feche e abra de novo para ver o que será publicado.",
  "siteEditor.publish.failed":
    "Não foi possível publicar. Suas alterações estão salvas. Tente de novo em instantes.",
  "siteEditor.publish.defaultNote": "Alterações de {name}",
  "siteEditor.publish.defaultNoteAnonymous": "Atualização do site",
  "siteEditor.discard.failed": "Não foi possível descartar. Tente de novo.",
  "siteEditor.discard.changedMeanwhile":
    "Isto mudou enquanto você olhava, então nada foi descartado. A lista já está atualizada.",
  "siteEditor.save.failed":
    "Não foi possível salvar sua alteração. Tente de novo.",
  "siteEditor.save.conflict":
    "Não foi salvo: outra pessoa alterou isto ao mesmo tempo. Estamos carregando a versão dela, então refaça sua alteração.",
  "siteEditor.save.readOnly":
    "Não foi salvo: esta versão não pode ser editada.",
  "siteEditor.save.keptChanging":
    "Não foi salvo: isto continuou mudando enquanto você salvava. A versão mais recente já aparece, então confira e refaça sua alteração.",
  "siteEditor.save.draftUnread":
    "Ainda não foi salvo: não conseguimos acessar seu rascunho agora. Sua alteração continua aqui. Confira sua conexão e edite de novo para salvar.",
  "siteEditor.save.invalid":
    "Não foi salvo: alguns campos não estão preenchidos corretamente. Corrija e tente de novo.",
  "siteEditor.save.tooLarge":
    "Não foi salvo: este conteúdo é grande demais. Diminua o tamanho e tente de novo.",
  "siteEditor.retrying.sandbox":
    "Não foi possível acessar o sandbox agora. Tentando de novo…",
  "siteEditor.contentTypes.changesInDraft": "Mudanças no rascunho",
  "siteEditor.contentTypes.searchContent": "Buscar conteúdo",
  "siteEditor.contentTypes.group.collections": "Coleções",
  "siteEditor.contentTypes.group.singletons": "Únicos",
  "siteEditor.contentTypes.pages": "Páginas",
  "siteEditor.contentTypes.redirects": "Redirecionamentos",
  "siteEditor.contentTypes.settings": "Configurações",
  "siteEditor.contentTypes.seo": "SEO",
  "siteEditor.contentTypes.showAll": "Mostrar todos ({count})",
  "siteEditor.contentTypes.showFewer": "Mostrar menos",
  "siteEditor.contentTypes.search": "Buscar em {type}",
  "siteEditor.contentTypes.filter": "Filtro",
  "siteEditor.contentTypes.filter.all": "Todos {count}",
  "siteEditor.contentTypes.filter.changed": "Alterados {count}",
  "siteEditor.contentTypes.new.page": "Nova página",
  "siteEditor.contentTypes.new.redirect": "Novo redirecionamento",
  "siteEditor.contentTypes.new.other": "Adicionar {type}",
  "siteEditor.contentTypes.column.name": "Nome",
  "siteEditor.contentTypes.column.path": "Caminho",
  "siteEditor.contentTypes.column.sections": "Seções",
  "siteEditor.contentTypes.column.status": "Status",
  "siteEditor.contentTypes.column.from": "De",
  "siteEditor.contentTypes.column.to": "Para",
  "siteEditor.contentTypes.column.kind": "Tipo",
  "siteEditor.contentTypes.column.type": "Tipo",
  "siteEditor.contentTypes.kind.temporary": "Temporário",
  "siteEditor.contentTypes.kind.permanent": "Permanente",
  "siteEditor.contentTypes.status.published": "Publicado",
  "siteEditor.contentTypes.status.changed": "Alterado no rascunho",
  "siteEditor.contentTypes.status.new": "Novo no rascunho",
  "siteEditor.contentTypes.status.deleted": "Excluído no rascunho",
  "siteEditor.contentTypes.restore": "Restaurar",
  "siteEditor.contentTypes.restored": '"{name}" restaurado',
  "siteEditor.contentTypes.discardTitle": 'Descartar alterações em "{name}"?',
  "siteEditor.contentTypes.discardDescription":
    "Volta para a versão publicada. As alterações no seu rascunho são perdidas.",
  "siteEditor.contentTypes.discarded": 'Alterações em "{name}" descartadas',
  "siteEditor.contentTypes.back": "Voltar para {type}",
  "siteEditor.contentTypes.empty": "Nada aqui ainda.",
  "siteEditor.contentTypes.noMatch": "Nada corresponde à sua busca.",
  "siteEditor.contentTypes.noChanges":
    "Nenhuma mudança no seu rascunho. Tudo aqui está publicado.",
  "siteEditor.contentTypes.status.checking": "Verificando…",
  "siteEditor.contentTypes.searchRedirects": "Encontrar um endereço",
  "siteEditor.contentTypes.filter.otherPaths": "Outros {count}",
  "siteEditor.contentTypes.folded": "Mais {count}, todos para a mesma página",
  "siteEditor.contentTypes.noChangedHere":
    "Nada mudou aqui. Tudo aqui está publicado.",
  "siteEditor.siteNotOwned.title": "Este site é editado em outro projeto",
  "siteEditor.siteNotOwned.body":
    "Outro projeto no Studio foi configurado com este site primeiro, então o conteúdo dele é editado e publicado lá. Abra esse projeto para mudar o conteúdo do site. Aqui você ainda pode conversar e trabalhar no código do site.",
  "siteEditor.siteNotOwned.openProjects": "Ver projetos",
  "siteEditor.productionLocked.title": "Produção não pode ser editada aqui",
  "siteEditor.productionLocked.body":
    "As alterações são feitas em um draft e chegam ao site quando você o publica. Crie um novo draft para continuar editando.",
  "siteEditor.codingSession.forbidden":
    "O Site Editor não pode mostrar a prévia desta sessão de código: você precisa de permissão para mudar as configurações do site. Peça a um admin da organização.",
  "siteEditor.codingSession.unsupported":
    "O Site Editor ainda não pode mostrar a prévia desta sessão de código: ele precisa de uma atualização.",
  "siteEditor.codingSession.failed":
    "O Site Editor não conseguiu trocar para a prévia desta sessão de código. Recarregue a página para tentar de novo.",
} satisfies Record<keyof typeof siteEditorEn, string>;
