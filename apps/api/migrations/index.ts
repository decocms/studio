import * as migration256taskboardharness from "./256-task-board-harness";
import * as migration257taskboarditemhierarchy from "./257-task-board-item-hierarchy";
import * as migration259repositorymonitordeploys from "./259-repository-monitor-deploys";
import * as migration260demoboardsnapshots from "./260-demo-board-snapshots";
import * as migration261removeuserregisteredssoproviders from "./261-remove-user-registered-sso-providers";
import * as migration263cmsdrafts from "./263-cms-drafts";
import * as migration264decofilependingblocks from "./264-decofile-pending-blocks";
import * as migration265alerts from "./265-alerts";
import * as migration266alertrulesettings from "./266-alert-rule-settings";
import * as migration267orgplanobjective from "./267-org-plan-objective";
import * as migration268plangoals from "./268-plan-goals";
import * as migration269organizationinvitelinks from "./269-organization-invite-links";
import * as migration270shortlinks from "./270-short-links";
import * as migration271channelaccounts from "./271-channel-accounts";
import * as migration272planengine from "./272-plan-engine";
import * as migration273planenginebigquerybinding from "./273-plan-engine-bigquery-binding";
import * as migration274connectionsecretfields from "./274-connection-secret-fields";
import * as migration275ordermonitorforecasts from "./275-order-monitor-forecasts";
import * as migration276channels from "./276-channels";
import * as migration277automationgithubpullrequesttrigger from "./277-automation-github-pull-request-trigger";
import * as migration278alertemailsubscriptions from "./278-alert-email-subscriptions";
import * as migration279channelslabels from "./279-channels-labels";
import * as migration280permissionrequests from "./280-permission-requests";
import * as migration281orgfsvolume from "./281-org-fs-volume";
import * as migration282connectionsecretdelivery from "./282-connection-secret-delivery";
import * as migration283organizationdomainsretireautojoin from "./283-organization-domains-retire-auto-join";
import * as migration284channelsvirtualconnections from "./284-channels-virtual-connections";
import * as migration285channelsconversationmoves from "./285-channels-conversation-moves";
import * as migration286sandboxreposnapshots from "./286-sandbox-repo-snapshots";
import * as migration288channelsconnectionowner from "./288-channels-connection-owner";
import * as migration289channelsmessagefeed from "./289-channels-message-feed";
import * as migration290automationalertopenedtrigger from "./290-automation-alert-opened-trigger";
import * as migration291botrolechannels from "./291-bot-role-channels";
import * as migration292channelsaddressed from "./292-channels-addressed";
import * as migration293taskboardchannelorigin from "./293-task-board-channel-origin";
import * as migration294channelaccounttakeover from "./294-channel-account-takeover";
import * as migration295threadrunnotify from "./295-thread-run-notify";
import * as migration296botroleregistry from "./296-bot-role-registry";
import * as migration297channelclaimsignin from "./297-channel-claim-sign-in";
import * as migration298botrolestatic from "./298-bot-role-static";
import * as migration299dexeveryorg from "./299-dex-every-org";
import * as migration300wordpressconnectstates from "./300-wordpress-connect-states";
import * as migration301jirachannelconnections from "./301-jira-channel-connections";
import * as migration302jirawebhooksigning from "./302-jira-webhook-signing";
import * as migration305channelmessagetrigger from "./305-channel-message-trigger";
import * as migration306sharekeyevents from "./306-share-key-events";
import * as migration308dmautomations from "./308-dm-automations";
import * as migration309dmautomationsdex from "./309-dm-automations-dex";
import * as migration310dmautomationsagain from "./310-dm-automations-again";
import * as migration311channelhandovers from "./311-channel-handovers";
import * as migration312channelsnativewebhooks from "./312-channels-native-webhooks";
import * as migration313channelsegmentturns from "./313-channel-segment-turns";
import * as migration314orgingestionconsent from "./314-org-ingestion-consent";
import * as migration316alertemailfilters from "./316-alert-email-filters";
import * as migration317mcpoauthprovider from "./317-mcp-oauth-provider";
import * as migration318channelfollowups from "./318-channel-follow-ups";
import * as migration319morningfollowups from "./319-morning-follow-ups";
import * as migration320channelsegmenttake from "./320-channel-segment-take";
import * as migration321founderdexprtools from "./321-founder-dex-pr-tools";
import * as migration322automationtoolcall from "./322-automation-tool-call";
import * as migration323channeltrigger from "./323-channel-trigger";
import * as migration324jirachannelevents from "./324-jira-channel-events";
import * as migration325retirelegacytriggers from "./325-retire-legacy-triggers";
import * as migration326channelconnectionpolicy from "./326-channel-connection-policy";
import * as migration327channelmessageobservedat from "./327-channel-message-observed-at";
import * as migration328projectdrafts from "./328-project-drafts";
import * as migration329taskboardpreviewurl from "./329-task-board-preview-url";
import * as migration331channelconversationnotreceiving from "./331-channel-conversation-not-receiving";
import * as migration332credentials from "./332-credentials";
import * as migration333guardusedsiteslugs from "./333-guard-used-site-slugs";
import * as migration337channellabelrules from "./337-channel-label-rules";
import * as migration338jiraconnections from "./338-jira-connections";
import * as migration339dexmentionsname from "./339-dex-mentions-name";
import * as migration254codexsubscriptions from "./254-codex-subscriptions";
import * as migration255ordermonitor from "./255-order-monitor";
import * as migration228orgvoiceconfig from "./228-org-voice-config";
import * as migration221removeprivateregistry from "./221-remove-private-registry";
import * as migration222orggitcredentials from "./222-org-git-credentials";
import * as migration224repositorysandboximage from "./224-repository-sandbox-image";
import * as migration225threadanalyticsindexes from "./225-thread-analytics-indexes";
import * as migration226decoscorenames from "./226-deco-score-names";
import * as migration227taskboardfindingresolvedactivity from "./227-task-board-finding-resolved-activity";
import * as migration229jiraautomationfrom from "./229-jira-automation-from";
import * as migration230projectsidebar from "./230-project-sidebar";
import * as migration231jirachatagent from "./231-jira-chat-agent";
import * as migration232taskboardpromptskills from "./232-task-board-prompt-skills";
import * as migration233removejirachatagent from "./233-remove-jira-chat-agent";
import * as migration234taskboardcommentaudience from "./234-task-board-comment-audience";
import * as migration235pruneemptythreaddirs from "./235-prune-empty-thread-dirs";
import * as migration236taskboardsprints from "./236-task-board-sprints";
import * as migration237orgsitesprojectlink from "./237-org-sites-project-link";
import * as migration238taskboarddefaultlanes from "./238-task-board-default-lanes";
import * as migration239taskboardretireoldlanes from "./239-task-board-retire-old-lanes";
import * as migration240taskboardrestoretodo from "./240-task-board-restore-todo";
import * as migration241automationboardcolumntransition from "./241-automation-board-column-transition";
import * as migration242connectionurlslug from "./242-connection-url-slug";
import * as migration243experimenttaskboarditem from "./243-experiment-task-board-item";
import * as migration244connectionurlslugrolloutbackfill from "./244-connection-url-slug-rollout-backfill";
import * as migration245automationsystemkey from "./245-automation-system-key";
import * as migration246automationprreadytrigger from "./246-automation-pr-ready-trigger";
import * as migration247automationjiratransition from "./247-automation-jira-transition";
import * as migration248dropretiredruletables from "./248-drop-retired-rule-tables";
import * as migration249taskboarditemproject from "./249-task-board-item-project";
import * as migration250githubcopilotsubscriptions from "./250-github-copilot-subscriptions";
import * as migration251orgsharedplans from "./251-org-shared-plans";
import * as migration252automationlinkedchattrigger from "./252-automation-linked-chat-trigger";
import * as migration253automationprbuiltintriggers from "./253-automation-pr-builtin-triggers";
import * as migration262automationcardmentiontrigger from "./262-automation-card-mention-trigger";
import * as migration223droporgmainagentid from "./223-drop-org-main-agent-id";
import * as migration214connectionssanitizedididx from "./214-connections-sanitized-id-idx";
import * as migration215commercediscoveryrepository from "./215-commerce-discovery-repository";
import * as migration216githubcliauth from "./216-github-cli-auth";
import * as migration211userfsorg from "./211-user-fs-org";
import * as migration210githubrepositoryauthorization from "./210-github-repository-authorization";
import * as migration212codingagentmcpexcluded from "./212-coding-agent-mcp-excluded";
import * as migration213bitbucketgitprovider from "./213-bitbucket-git-provider";
import * as migration217experiments from "./217-experiments";
import * as migration218threadmessagepartserroridx from "./218-thread-message-parts-error-idx";
import * as migration219taskboardduplicatereportedactivity from "./219-task-board-duplicate-reported-activity";
import * as migration220jiraautomationcontinuepr from "./220-jira-automation-continue-pr";
import * as migration209githubinstallationauthorization from "./209-github-installation-authorization";
import * as migration208githubconnectflows from "./208-github-connect-flows";
import * as migration207taskboardprsrepoidx from "./207-task-board-prs-repo-idx";
import * as migration206repositoryconsumers from "./206-repository-consumers";
import { type Migration } from "kysely";
import * as migration001initialschema from "./001-initial-schema.ts";
import * as migration002organizationsettings from "./002-organization-settings.ts";
import * as migration003connectionschemaalign from "./003-connection-schema-align.ts";
import * as migration004removemodelsbinding from "./004-remove-models-binding.ts";
import * as migration005connectionconfiguration from "./005-connection-configuration.ts";
import * as migration006addviewstosettings from "./006-add-views-to-settings.ts";
import * as migration007monitoringlogs from "./007-monitoring-logs.ts";
import * as migration008eventbus from "./008-event-bus.ts";
import * as migration009dropauditlogs from "./009-drop-audit-logs.ts";
import * as migration010gateways from "./010-gateways.ts";
import * as migration011gatewayicon from "./011-gateway-icon.ts";
import * as migration012gatewaytoolselectionmode from "./012-gateway-tool-selection-mode.ts";
import * as migration013monitoringuseragentgateway from "./013-monitoring-user-agent-gateway.ts";
import * as migration014gatewayresourcesprompts from "./014-gateway-resources-prompts.ts";
import * as migration015monitoringproperties from "./015-monitoring-properties.ts";
import * as migration016downstreamtokenclientinfo from "./016-downstream-token-client-info.ts";
import * as migration017downstreamtokenremoveuserid from "./017-downstream-token-remove-userid.ts";
import * as migration018dropgatewaytoolselectionstrategy from "./018-drop-gateway-tool-selection-strategy.ts";
import * as migration019removegatewayisdefault from "./019-remove-gateway-is-default.ts";
import * as migration020enabledplugins from "./020-enabled-plugins.ts";
import * as migration021threads from "./021-threads.ts";
import * as migration022renamegatewaytovirtualmcp from "./022-rename-gateway-to-virtual-mcp.ts";
import * as migration023optimizethreadindexes from "./023-optimize-thread-indexes.ts";
import * as migration024consolidatevirtualmcp from "./024-consolidate-virtual-mcp.ts";
import * as migration025addmonitoringvirtualmcpid from "./025-add-monitoring-virtual-mcp-id.ts";
import * as migration026restrictchildconnectiondelete from "./026-restrict-child-connection-delete.ts";
import * as migration027updatemanagementmcpurl from "./027-update-management-mcp-url.ts";
import * as migration028updatemanagementmcptoself from "./028-update-management-mcp-to-self.ts";
import * as migration029addupdatedbytoconnections from "./029-add-updated-by-to-connections.ts";
import * as migration030membertags from "./030-member-tags.ts";
import * as migration031adddependencymode from "./031-add-dependency-mode.ts";
import * as migration032projects from "./032-projects.ts";
import * as migration033threadstatus from "./033-thread-status.ts";
import * as migration034monitoringdashboards from "./034-monitoring-dashboards.ts";
import * as migration035projectconnections from "./035-project-connections.ts";
import * as migration036updateregistryurl from "./036-update-registry-url.ts";
import * as migration037aiproviderkeys from "./037-ai-provider-keys.ts";
import * as migration038oauthpkcestates from "./038-oauth-pkce-states.ts";
import * as migration039automations from "./039-automations.ts";
import * as migration040replacenextrunatwithlastrunat from "./040-replace-next-run-at-with-last-run-at.ts";
import * as migration041aiproviderkeysuniqueconstraint from "./041-ai-provider-keys-unique-constraint.ts";
import * as migration042renamemeshmcptocmsmcp from "./042-rename-mesh-mcp-to-cms-mcp.ts";
import * as migration043renamecmsmcptodecocms from "./043-rename-cms-mcp-to-deco-cms.ts";
import * as migration044dropconnectionstoolscolumn from "./044-drop-connections-tools-column.ts";
import * as migration045threadcontextstartmessage from "./045-thread-context-start-message.ts";
import * as migration046removeobjectstorageplugin from "./046-remove-object-storage-plugin.ts";
import * as migration047addnextrunat from "./047-add-next-run-at.ts";
import * as migration048mergeprojectsagents from "./048-merge-projects-agents.ts";
import * as migration049removeorgadminprojects from "./049-remove-org-admin-projects.ts";
import * as migration050durableagentruns from "./050-durable-agent-runs.ts";
import * as migration051orgsso from "./051-org-sso.ts";
import * as migration052threadagentids from "./052-thread-agent-ids.ts";
import * as migration053registryconfig from "./053-registry-config.ts";
import * as migration054connectionslug from "./054-connection-slug.ts";
import * as migration055spaces from "./055-spaces.ts";
import * as migration056automationprojectscope from "./056-automation-project-scope.ts";
import * as migration057threadvirtualmcpid from "./057-thread-virtual-mcp-id.ts";
import * as migration058triggercallbacktokens from "./058-trigger-callback-tokens.ts";
import * as migration059kv from "./059-kv.ts";
import * as migration060memberindex from "./060-member-index.ts";
import * as migration061downstreamtokenconnectionindex from "./061-downstream-token-connection-index.ts";
import * as migration062privateregistry from "./062-private-registry.ts";
import * as migration063eventsubscriptionsenabledboolean from "./063-event-subscriptions-enabled-boolean.ts";
import * as migration064brandcontext from "./064-brand-context.ts";
import * as migration065organizationdomains from "./065-organization-domains.ts";
import * as migration066brandcontextstructured from "./066-brand-context-structured.ts";
import * as migration067threadsmetadata from "./067-threads-metadata.ts";
import * as migration068threadsbranch from "./068-threads-branch.ts";
import * as migration069sandboxrunnerstate from "./069-sandbox-runner-state.ts";
import * as migration070modelcategories from "./070-model-categories.ts";
import * as migration071defaulthomeagents from "./071-default-home-agents.ts";
import * as migration072aiproviderkeypresetid from "./072-ai-provider-key-preset-id.ts";
import * as migration073backfillbasicusageroles from "./073-backfill-basic-usage-roles.ts";
import * as migration074sandboxrunnerstatehandlenonunique from "./074-sandbox-runner-state-handle-nonunique.ts";
import * as migration075threadinflightasyncjobs from "./075-thread-inflight-async-jobs.ts";
import * as migration076automationsdropagentjson from "./076-automations-drop-agent-json.ts";
import * as migration077tieronlymodelselection from "./077-tier-only-model-selection.ts";
import * as migration078automationtoolcallkind from "./078-automation-tool-call-kind.ts";
import * as migration079striplegacyfreestylevmmapentries from "./079-strip-legacy-freestyle-vm-map-entries.ts";
import * as migration080asyncresearchjobs from "./080-async-research-jobs.ts";
import * as migration081asyncresearchjobsresultcontent from "./081-async-research-jobs-result-content.ts";
import * as migration082secrets from "./082-secrets.ts";
import * as migration083threadrunlocally from "./083-thread-run-locally.ts";
import * as migration084drophostsandboxrows from "./084-drop-host-sandbox-rows.ts";
import * as migration085renamerunnerkindd from "./085-rename-runner-kind.ts";
import * as migration086threadpinsandvmmaprekey from "./086-thread-pins-and-vm-map-rekey.ts";
import * as migration087fixvmmaprekey from "./087-fix-vm-map-rekey.ts";
import * as migration088purgecliactivatekeys from "./088-purge-cli-activate-keys.ts";
import * as migration089renameremoteusertodesktop from "./089-rename-remote-user-to-desktop.ts";
import * as migration090automationwebhooktriggers from "./090-automation-webhook-triggers.ts";
import * as migration091organizationdomainsallowmulti from "./091-organization-domains-allow-multi.ts";
import * as migration092sandboxnaminguniformization from "./092-sandbox-naming-uniformization.ts";
import * as migration093backfillglobalsearchbasicusage from "./093-backfill-global-search-basic-usage.ts";
import * as migration094orgfileconfigs from "./094-org-file-configs.ts";
import * as migration095removeautomationtoolcallkind from "./095-remove-automation-tool-call-kind.ts";
import * as migration096orgfileconfigspublicurlbase from "./096-org-file-configs-public-url-base.ts";
import * as migration097droplocaldockersandboxstate from "./097-drop-local-docker-sandbox-state.ts";
import * as migration098threadmessageparts from "./098-thread-message-parts.ts";
import * as migration099runfence from "./099-run-fence.ts";
import * as migration100linktransport from "./100-link-transport.ts";
import * as migration101cancelrequestedat from "./101-cancel-requested-at.ts";
import * as migration102observationalagent from "./102-observational-agent.ts";
import * as migration103revertobservationalagent from "./103-revert-observational-agent.ts";
import * as migration104agentsandboxproviderkind from "./104-agent-sandbox-provider-kind.ts";
import * as migration105orgfs from "./105-org-fs.ts";
import * as migration106automationtools from "./106-automation-tools.ts";
import * as migration107orgfspublicorg from "./107-org-fs-public-org.ts";
import * as migration108automationmaxagentsteps from "./108-automation-max-agent-steps.ts";
import * as migration109threadmessagepartspermessageseq from "./109-thread-message-parts-per-message-seq.ts";
import * as migration110backfillghstokenexpiry from "./110-backfill-ghs-token-expiry.ts";
import * as migration111orgfsthreadid from "./111-org-fs-thread-id.ts";
import * as migration112orgfileconfigscredentialtype from "./112-org-file-configs-credential-type.ts";
import * as migration113threadfailurereason from "./113-thread-failure-reason.ts";
import * as migration114runackedseq from "./114-run-acked-seq.ts";
import * as migration115threadprojectedseq from "./115-thread-projected-seq.ts";
import * as migration116orgsites from "./116-org-sites.ts";
import * as migration117orgfileconfigssiteslug from "./117-org-file-configs-site-slug.ts";
import * as migration118organizationdomainsmultiverify from "./118-organization-domains-multi-verify.ts";
import * as migration119organizationjoinrequests from "./119-organization-join-requests.ts";
import * as migration120orgfsreadpublic from "./120-org-fs-read-public.ts";
import * as migration121orgfssharepassword from "./121-org-fs-share-password.ts";
import * as migration122splitwebresearchtier from "./122-split-web-research-tier.ts";
import * as migration123connectioncredentialvault from "./123-connection-credential-vault.ts";
import * as migration124dropthreadprojectedseq from "./124-drop-thread-projected-seq.ts";
import * as migration125githubchildsingleparent from "./125-github-child-single-parent.ts";
import * as migration126taskboard from "./126-task-board.ts";
import * as migration127taskboardduedate from "./127-task-board-due-date.ts";
import * as migration128reportsonly from "./128-reports-only.ts";
import * as migration129taskboardassignedby from "./129-task-board-assigned-by.ts";
import * as migration130taskboardthreadid from "./130-task-board-thread-id.ts";
import * as migration131taskboardthreadlinkcascade from "./131-task-board-thread-link-cascade.ts";
import * as migration132taskboarditemprs from "./132-task-board-item-prs.ts";
import * as migration133dedupeduplicatemembers from "./133-dedupe-duplicate-members.ts";
import * as migration134droptaskboardenabled from "./134-drop-task-board-enabled.ts";
import * as migration135taskboarditemfkcascade from "./135-task-board-item-fk-cascade.ts";
import * as migration136taskboardimportidempotency from "./136-task-board-import-idempotency.ts";
import * as migration137agentsandboxrunnerstate from "./137-agent-sandbox-runner-state.ts";
import * as migration138agentsandboxsessions from "./138-agent-sandbox-sessions.ts";
import * as migration139organizationbilling from "./139-organization-billing.ts";
import * as migration140seatchangelog from "./140-seat-change-log.ts";
import * as migration141benefitssyncpending from "./141-benefits-sync-pending.ts";
import * as migration142stripeeventwatermark from "./142-stripe-event-watermark.ts";
import * as migration143armedreporturl from "./143-armed-report-url.ts";
import * as migration144benefitspendingindex from "./144-benefits-pending-index.ts";
import * as migration145usermodelpreferences from "./145-user-model-preferences.ts";
import * as migration146organizationmainagent from "./146-organization-main-agent.ts";
import * as migration147dropagentsandboxtables from "./147-drop-agent-sandbox-tables.ts";
import * as migration148orgflags from "./148-org-flags.ts";
import * as migration149taskboarditemsortorder from "./149-task-board-item-sort-order.ts";
import * as migration150taskboardactivity from "./150-task-board-activity.ts";
import * as migration151taskboardtags from "./151-task-board-tags.ts";
import * as migration152repairconnectionslug from "./152-repair-connection-slug.ts";
import * as migration153taskboardlatestassistantpartindex from "./153-task-board-latest-assistant-part-index.ts";
import * as migration154taskboardqaactivity from "./154-task-board-qa-activity.ts";
import * as migration155taskboardreviewclaims from "./155-task-board-review-claims.ts";
import * as migration156taskboardconflictactivity from "./156-task-board-conflict-activity.ts";
import * as migration157dropseatbilling from "./157-drop-seat-billing.ts";
import * as migration158dropgithubchildsingleparent from "./158-drop-github-child-single-parent.ts";
import * as migration159taskboardcomments from "./159-task-board-comments.ts";
import * as migration160taskquotabilling from "./160-task-quota-billing.ts";
import * as migration161taskquotaclaimstate from "./161-task-quota-claim-state.ts";
import * as migration162claudesubscriptions from "./162-claude-subscriptions.ts";
import * as migration163taskboarditemdismissed from "./163-task-board-item-dismissed.ts";
import * as migration164perorgtaskquota from "./164-per-org-task-quota.ts";
import * as migration165taskboardpendingreviewindex from "./165-task-board-pending-review-index.ts";
import * as migration166taskboardlastsweptat from "./166-task-board-last-swept-at.ts";
import * as migration167taskboardrunretry from "./167-task-board-run-retry.ts";
import * as migration168orgreposync from "./168-org-repo-sync.ts";
import * as migration169taskboardmergefailedactivity from "./169-task-board-merge-failed-activity.ts";
import * as migration170taskboarditemrepo from "./170-task-board-item-repo.ts";
import * as migration171jiraintegration from "./171-jira-integration.ts";
import * as migration172taskboarditemkeyseq from "./172-task-board-item-key-seq.ts";
import * as migration173threadgithubrepoconnectionindex from "./173-thread-github-repo-connection-index.ts";
import * as migration174threadmessagepartspersistedat from "./174-thread-message-parts-persisted-at.ts";
import * as migration175taskboardsprints from "./175-task-board-sprints.ts";
import * as migration176taskboarddonesweepindex from "./176-task-board-done-sweep-index.ts";
import * as migration177notifications from "./177-notifications.ts";
import * as migration178jirastatusmappingarray from "./178-jira-status-mapping-array.ts";
import * as migration179notificationmentioned from "./179-notification-mentioned.ts";
import * as migration180taskboarditemtype from "./180-task-board-item-type.ts";
import * as migration181taskboarditemtyperequired from "./181-task-board-item-type-required.ts";
import * as migration182taskboardsprintsentities from "./182-task-board-sprints-entities.ts";
import * as migration183dropjirajqlfilter from "./183-drop-jira-jql-filter.ts";
import * as migration184jirarescanafterscopechange from "./184-jira-rescan-after-scope-change.ts";
import * as migration185jirarescanexistingcards from "./185-jira-rescan-existing-cards.ts";
import * as migration186jirarescanpendingflag from "./186-jira-rescan-pending-flag.ts";
import * as migration187taskboardcommentthread from "./187-task-board-comment-thread.ts";
import * as migration188invitationautoaccept from "./188-invitation-auto-accept.ts";
import * as migration189taskboardcolumnautomations from "./189-task-board-column-automations.ts";
import * as migration190taskboardreviewcyclestartedat from "./190-task-board-review-cycle-started-at.ts";
import * as migration191taskboardcolumns from "./191-task-board-columns.ts";
import * as migration192taskboardverdictnudgeactivity from "./192-task-board-verdict-nudge-activity.ts";
import * as migration193taskboardstatuscolumnfk from "./193-task-board-status-column-fk.ts";
import * as migration194jiralinksprint from "./194-jira-link-sprint.ts";
import * as migration195taskboardsprintactivity from "./195-task-board-sprint-activity.ts";
import * as migration196taskboardcolumntrackerstatuses from "./196-task-board-column-tracker-statuses.ts";
import * as migration197taskboardprompts from "./197-task-board-prompts.ts";
import * as migration198taskboardexternalurl from "./198-task-board-external-url.ts";
import * as migration199dropjiramirrorandorgcolumns from "./199-drop-jira-mirror-and-org-columns.ts";
import * as migration200jirarruntrigger from "./200-jira-run-trigger.ts";
import * as migration201organizationnotices from "./201-organization-notices.ts";
import * as migration202redactbase64threadparts from "./202-redact-base64-thread-parts.ts";
import * as migration203taskboardpreviewroutes from "./203-task-board-preview-routes.ts";
import * as migration204gitprovideraccountsandrepositories from "./204-git-provider-accounts-and-repositories.ts";
import * as migration205repositoryreferences from "./205-repository-references.ts";
import * as migration315channelofferedat from "./315-channel-offered-at";

/**
 * Core migrations for the Studio application.
 *
 * These are managed by Kysely's migrator and run in alphabetical order.
 */
const migrations: Record<string, Migration> = {
  "001-initial-schema": migration001initialschema,
  "002-organization-settings": migration002organizationsettings,
  "003-connection-schema-align": migration003connectionschemaalign,
  "004-remove-models-binding": migration004removemodelsbinding,
  "005-connection-configuration": migration005connectionconfiguration,
  "006-add-views-to-settings": migration006addviewstosettings,
  "007-monitoring-logs": migration007monitoringlogs,
  "008-event-bus": migration008eventbus,
  "009-drop-audit-logs": migration009dropauditlogs,
  "010-gateways": migration010gateways,
  "011-gateway-icon": migration011gatewayicon,
  "012-gateway-tool-selection-mode": migration012gatewaytoolselectionmode,
  "013-monitoring-user-agent-gateway": migration013monitoringuseragentgateway,
  "014-gateway-resources-prompts": migration014gatewayresourcesprompts,
  "015-monitoring-properties": migration015monitoringproperties,
  "016-downstream-token-client-info": migration016downstreamtokenclientinfo,
  "017-downstream-token-remove-userid": migration017downstreamtokenremoveuserid,
  "018-drop-gateway-tool-selection-strategy":
    migration018dropgatewaytoolselectionstrategy,
  "019-remove-gateway-is-default": migration019removegatewayisdefault,
  "020-enabled-plugins": migration020enabledplugins,
  "021-threads": migration021threads,
  "022-rename-gateway-to-virtual-mcp": migration022renamegatewaytovirtualmcp,
  "023-optimize-thread-indexes": migration023optimizethreadindexes,
  "024-consolidate-virtual-mcp": migration024consolidatevirtualmcp,
  "025-add-monitoring-virtual-mcp-id": migration025addmonitoringvirtualmcpid,
  "026-restrict-child-connection-delete":
    migration026restrictchildconnectiondelete,
  "027-update-management-mcp-url": migration027updatemanagementmcpurl,
  "028-update-management-mcp-to-self": migration028updatemanagementmcptoself,
  "029-add-updated-by-to-connections": migration029addupdatedbytoconnections,
  "030-member-tags": migration030membertags,
  "031-add-dependency-mode": migration031adddependencymode,
  "032-projects": migration032projects,
  "033-thread-status": migration033threadstatus,
  "034-monitoring-dashboards": migration034monitoringdashboards,
  "035-project-connections": migration035projectconnections,
  "036-update-registry-url": migration036updateregistryurl,
  "037-ai-provider-keys": migration037aiproviderkeys,
  "038-oauth-pkce-states": migration038oauthpkcestates,
  "039-automations": migration039automations,
  "040-replace-next-run-at-with-last-run-at":
    migration040replacenextrunatwithlastrunat,
  "041-ai-provider-keys-unique-constraint":
    migration041aiproviderkeysuniqueconstraint,
  "042-rename-mesh-mcp-to-cms-mcp": migration042renamemeshmcptocmsmcp,
  "043-rename-cms-mcp-to-deco-cms": migration043renamecmsmcptodecocms,
  "044-drop-connections-tools-column": migration044dropconnectionstoolscolumn,
  "045-thread-context-start-message": migration045threadcontextstartmessage,
  "046-remove-object-storage-plugin": migration046removeobjectstorageplugin,
  "047-add-next-run-at": migration047addnextrunat,
  "048-merge-projects-agents": migration048mergeprojectsagents,
  "049-remove-org-admin-projects": migration049removeorgadminprojects,
  "050-durable-agent-runs": migration050durableagentruns,
  "051-org-sso": migration051orgsso,
  "052-thread-agent-ids": migration052threadagentids,
  "053-registry-config": migration053registryconfig,
  "054-connection-slug": migration054connectionslug,
  "055-spaces": migration055spaces,
  "056-automation-project-scope": migration056automationprojectscope,
  "057-thread-virtual-mcp-id": migration057threadvirtualmcpid,
  "058-trigger-callback-tokens": migration058triggercallbacktokens,
  "059-kv": migration059kv,
  "060-member-index": migration060memberindex,
  "061-downstream-token-connection-index":
    migration061downstreamtokenconnectionindex,
  "062-private-registry": migration062privateregistry,
  "063-event-subscriptions-enabled-boolean":
    migration063eventsubscriptionsenabledboolean,
  "064-brand-context": migration064brandcontext,
  "065-organization-domains": migration065organizationdomains,
  "066-brand-context-structured": migration066brandcontextstructured,
  "067-threads-metadata": migration067threadsmetadata,
  "068-threads-branch": migration068threadsbranch,
  "069-sandbox-runner-state": migration069sandboxrunnerstate,
  "070-model-categories": migration070modelcategories,
  "071-default-home-agents": migration071defaulthomeagents,
  "072-ai-provider-key-preset-id": migration072aiproviderkeypresetid,
  "073-backfill-basic-usage-roles": migration073backfillbasicusageroles,
  "074-sandbox-runner-state-handle-nonunique":
    migration074sandboxrunnerstatehandlenonunique,
  "075-thread-inflight-async-jobs": migration075threadinflightasyncjobs,
  "076-automations-drop-agent-json": migration076automationsdropagentjson,
  "077-tier-only-model-selection": migration077tieronlymodelselection,
  "078-automation-tool-call-kind": migration078automationtoolcallkind,
  "079-strip-legacy-freestyle-vm-map-entries":
    migration079striplegacyfreestylevmmapentries,
  "080-async-research-jobs": migration080asyncresearchjobs,
  "081-async-research-jobs-result-content":
    migration081asyncresearchjobsresultcontent,
  "082-secrets": migration082secrets,
  "083-thread-run-locally": migration083threadrunlocally,
  "084-drop-host-sandbox-rows": migration084drophostsandboxrows,
  "085-rename-runner-kind": migration085renamerunnerkindd,
  "086-thread-pins-and-vm-map-rekey": migration086threadpinsandvmmaprekey,
  "087-fix-vm-map-rekey": migration087fixvmmaprekey,
  "088-purge-cli-activate-keys": migration088purgecliactivatekeys,
  "089-rename-remote-user-to-desktop": migration089renameremoteusertodesktop,
  "090-automation-webhook-triggers": migration090automationwebhooktriggers,
  "091-organization-domains-allow-multi":
    migration091organizationdomainsallowmulti,
  "092-sandbox-naming-uniformization": migration092sandboxnaminguniformization,
  "093-backfill-global-search-basic-usage":
    migration093backfillglobalsearchbasicusage,
  "094-org-file-configs": migration094orgfileconfigs,
  "095-remove-automation-tool-call-kind":
    migration095removeautomationtoolcallkind,
  "096-org-file-configs-public-url-base":
    migration096orgfileconfigspublicurlbase,
  "097-drop-local-docker-sandbox-state":
    migration097droplocaldockersandboxstate,
  "098-thread-message-parts": migration098threadmessageparts,
  "099-run-fence": migration099runfence,
  "100-link-transport": migration100linktransport,
  "101-cancel-requested-at": migration101cancelrequestedat,
  "102-observational-agent": migration102observationalagent,
  "103-revert-observational-agent": migration103revertobservationalagent,
  "104-agent-sandbox-provider-kind": migration104agentsandboxproviderkind,
  "105-org-fs": migration105orgfs,
  "106-automation-tools": migration106automationtools,
  "107-org-fs-public-org": migration107orgfspublicorg,
  "108-automation-max-agent-steps": migration108automationmaxagentsteps,
  "109-thread-message-parts-per-message-seq":
    migration109threadmessagepartspermessageseq,
  "110-backfill-ghs-token-expiry": migration110backfillghstokenexpiry,
  "111-org-fs-thread-id": migration111orgfsthreadid,
  "112-org-file-configs-credential-type":
    migration112orgfileconfigscredentialtype,
  "113-thread-failure-reason": migration113threadfailurereason,
  "114-run-acked-seq": migration114runackedseq,
  "115-thread-projected-seq": migration115threadprojectedseq,
  "116-org-sites": migration116orgsites,
  "117-org-file-configs-site-slug": migration117orgfileconfigssiteslug,
  "118-organization-domains-multi-verify":
    migration118organizationdomainsmultiverify,
  "119-organization-join-requests": migration119organizationjoinrequests,
  "120-org-fs-read-public": migration120orgfsreadpublic,
  "121-org-fs-share-password": migration121orgfssharepassword,
  "122-split-web-research-tier": migration122splitwebresearchtier,
  "123-connection-credential-vault": migration123connectioncredentialvault,
  "124-drop-thread-projected-seq": migration124dropthreadprojectedseq,
  "125-github-child-single-parent": migration125githubchildsingleparent,
  "126-task-board": migration126taskboard,
  "127-task-board-due-date": migration127taskboardduedate,
  "128-reports-only": migration128reportsonly,
  "129-task-board-assigned-by": migration129taskboardassignedby,
  "130-task-board-thread-id": migration130taskboardthreadid,
  "131-task-board-thread-link-cascade": migration131taskboardthreadlinkcascade,
  "132-task-board-item-prs": migration132taskboarditemprs,
  "133-dedupe-duplicate-members": migration133dedupeduplicatemembers,
  "134-drop-task-board-enabled": migration134droptaskboardenabled,
  "135-task-board-item-fk-cascade": migration135taskboarditemfkcascade,
  "136-task-board-import-idempotency": migration136taskboardimportidempotency,
  "137-agent-sandbox-runner-state": migration137agentsandboxrunnerstate,
  "138-agent-sandbox-sessions": migration138agentsandboxsessions,
  "139-organization-billing": migration139organizationbilling,
  "140-seat-change-log": migration140seatchangelog,
  "141-benefits-sync-pending": migration141benefitssyncpending,
  "142-stripe-event-watermark": migration142stripeeventwatermark,
  "143-armed-report-url": migration143armedreporturl,
  "144-benefits-pending-index": migration144benefitspendingindex,
  "145-user-model-preferences": migration145usermodelpreferences,
  "146-organization-main-agent": migration146organizationmainagent,
  "147-drop-agent-sandbox-tables": migration147dropagentsandboxtables,
  "148-org-flags": migration148orgflags,
  "149-task-board-item-sort-order": migration149taskboarditemsortorder,
  "150-task-board-activity": migration150taskboardactivity,
  "151-task-board-tags": migration151taskboardtags,
  "152-repair-connection-slug": migration152repairconnectionslug,
  "153-task-board-latest-assistant-part-index":
    migration153taskboardlatestassistantpartindex,
  "154-task-board-qa-activity": migration154taskboardqaactivity,
  "155-task-board-review-claims": migration155taskboardreviewclaims,
  "156-task-board-conflict-activity": migration156taskboardconflictactivity,
  "157-drop-seat-billing": migration157dropseatbilling,
  "158-drop-github-child-single-parent":
    migration158dropgithubchildsingleparent,
  "159-task-board-comments": migration159taskboardcomments,
  "160-task-quota-billing": migration160taskquotabilling,
  "161-task-quota-claim-state": migration161taskquotaclaimstate,
  "162-claude-subscriptions": migration162claudesubscriptions,
  "163-task-board-item-dismissed": migration163taskboarditemdismissed,
  "164-per-org-task-quota": migration164perorgtaskquota,
  "165-task-board-pending-review-index":
    migration165taskboardpendingreviewindex,
  "166-task-board-last-swept-at": migration166taskboardlastsweptat,
  "167-task-board-run-retry": migration167taskboardrunretry,
  "168-org-repo-sync": migration168orgreposync,
  "169-task-board-merge-failed-activity":
    migration169taskboardmergefailedactivity,
  "170-task-board-item-repo": migration170taskboarditemrepo,
  "171-jira-integration": migration171jiraintegration,
  "172-task-board-item-key-seq": migration172taskboarditemkeyseq,
  "173-thread-github-repo-connection-index":
    migration173threadgithubrepoconnectionindex,
  "174-thread-message-parts-persisted-at":
    migration174threadmessagepartspersistedat,
  "175-task-board-sprints": migration175taskboardsprints,
  "176-task-board-done-sweep-index": migration176taskboarddonesweepindex,
  "177-notifications": migration177notifications,
  "178-jira-status-mapping-array": migration178jirastatusmappingarray,
  "179-notification-mentioned": migration179notificationmentioned,
  "180-task-board-item-type": migration180taskboarditemtype,
  "181-task-board-item-type-required": migration181taskboarditemtyperequired,
  "182-task-board-sprints-entities": migration182taskboardsprintsentities,
  "183-drop-jira-jql-filter": migration183dropjirajqlfilter,
  "184-jira-rescan-after-scope-change": migration184jirarescanafterscopechange,
  "185-jira-rescan-existing-cards": migration185jirarescanexistingcards,
  "186-jira-rescan-pending-flag": migration186jirarescanpendingflag,
  "187-task-board-comment-thread": migration187taskboardcommentthread,
  "188-invitation-auto-accept": migration188invitationautoaccept,
  "189-task-board-column-automations": migration189taskboardcolumnautomations,
  "190-task-board-review-cycle-started-at":
    migration190taskboardreviewcyclestartedat,
  "191-task-board-columns": migration191taskboardcolumns,
  "192-task-board-verdict-nudge-activity":
    migration192taskboardverdictnudgeactivity,
  "193-task-board-status-column-fk": migration193taskboardstatuscolumnfk,
  "194-jira-link-sprint": migration194jiralinksprint,
  "195-task-board-sprint-activity": migration195taskboardsprintactivity,
  "196-task-board-column-tracker-statuses":
    migration196taskboardcolumntrackerstatuses,
  "197-task-board-prompts": migration197taskboardprompts,
  "198-task-board-external-url": migration198taskboardexternalurl,
  "199-drop-jira-mirror-and-org-columns":
    migration199dropjiramirrorandorgcolumns,
  "200-jira-run-trigger": migration200jirarruntrigger,
  "201-organization-notices": migration201organizationnotices,
  "202-redact-base64-thread-parts": migration202redactbase64threadparts,
  "203-task-board-preview-routes": migration203taskboardpreviewroutes,
  "204-git-provider-accounts-and-repositories":
    migration204gitprovideraccountsandrepositories,
  "205-repository-references": migration205repositoryreferences,
  "206-repository-consumers": migration206repositoryconsumers,
  "207-task-board-prs-repo-idx": migration207taskboardprsrepoidx,
  "208-github-connect-flows": migration208githubconnectflows,
  "209-github-installation-authorization":
    migration209githubinstallationauthorization,
  "210-github-repository-authorization":
    migration210githubrepositoryauthorization,
  "211-user-fs-org": migration211userfsorg,
  "212-coding-agent-mcp-excluded": migration212codingagentmcpexcluded,
  "213-bitbucket-git-provider": migration213bitbucketgitprovider,
  "214-connections-sanitized-id-idx": migration214connectionssanitizedididx,
  "215-commerce-discovery-repository": migration215commercediscoveryrepository,
  "216-github-cli-auth": migration216githubcliauth,
  "217-experiments": migration217experiments,
  "218-thread-message-parts-error-idx": migration218threadmessagepartserroridx,
  "219-task-board-duplicate-reported-activity":
    migration219taskboardduplicatereportedactivity,
  "220-jira-automation-continue-pr": migration220jiraautomationcontinuepr,
  "221-remove-private-registry": migration221removeprivateregistry,
  "222-org-git-credentials": migration222orggitcredentials,
  "223-drop-org-main-agent-id": migration223droporgmainagentid,
  "224-repository-sandbox-image": migration224repositorysandboximage,
  "225-thread-analytics-indexes": migration225threadanalyticsindexes,
  "226-deco-score-names": migration226decoscorenames,
  "227-task-board-finding-resolved-activity":
    migration227taskboardfindingresolvedactivity,
  "228-org-voice-config": migration228orgvoiceconfig,
  "229-jira-automation-from": migration229jiraautomationfrom,
  "230-project-sidebar": migration230projectsidebar,
  "231-jira-chat-agent": migration231jirachatagent,
  "232-task-board-prompt-skills": migration232taskboardpromptskills,
  "233-remove-jira-chat-agent": migration233removejirachatagent,
  "234-task-board-comment-audience": migration234taskboardcommentaudience,
  "235-prune-empty-thread-dirs": migration235pruneemptythreaddirs,
  "236-task-board-sprints": migration236taskboardsprints,
  "237-org-sites-project-link": migration237orgsitesprojectlink,
  "238-task-board-default-lanes": migration238taskboarddefaultlanes,
  "239-task-board-retire-old-lanes": migration239taskboardretireoldlanes,
  "240-task-board-restore-todo": migration240taskboardrestoretodo,
  "241-automation-board-column-transition":
    migration241automationboardcolumntransition,
  "242-connection-url-slug": migration242connectionurlslug,
  "243-experiment-task-board-item": migration243experimenttaskboarditem,
  "244-connection-url-slug-rollout-backfill":
    migration244connectionurlslugrolloutbackfill,
  "245-automation-system-key": migration245automationsystemkey,
  "246-automation-pr-ready-trigger": migration246automationprreadytrigger,
  "247-automation-jira-transition": migration247automationjiratransition,
  "248-drop-retired-rule-tables": migration248dropretiredruletables,
  "249-task-board-item-project": migration249taskboarditemproject,
  "250-github-copilot-subscriptions": migration250githubcopilotsubscriptions,
  "251-org-shared-plans": migration251orgsharedplans,
  "252-automation-linked-chat-trigger": migration252automationlinkedchattrigger,
  "253-automation-pr-builtin-triggers": migration253automationprbuiltintriggers,
  "254-codex-subscriptions": migration254codexsubscriptions,
  "255-order-monitor": migration255ordermonitor,
  "256-task-board-harness": migration256taskboardharness,
  "257-task-board-item-hierarchy": migration257taskboarditemhierarchy,
  "259-repository-monitor-deploys": migration259repositorymonitordeploys,
  "260-demo-board-snapshots": migration260demoboardsnapshots,
  "261-remove-user-registered-sso-providers":
    migration261removeuserregisteredssoproviders,
  "262-automation-card-mention-trigger":
    migration262automationcardmentiontrigger,
  "263-cms-drafts": migration263cmsdrafts,
  "264-decofile-pending-blocks": migration264decofilependingblocks,
  "265-alerts": migration265alerts,
  "266-alert-rule-settings": migration266alertrulesettings,
  "267-org-plan-objective": migration267orgplanobjective,
  "268-plan-goals": migration268plangoals,
  "269-organization-invite-links": migration269organizationinvitelinks,
  "270-short-links": migration270shortlinks,
  "271-channel-accounts": migration271channelaccounts,
  "272-plan-engine": migration272planengine,
  "273-plan-engine-bigquery-binding": migration273planenginebigquerybinding,
  "274-connection-secret-fields": migration274connectionsecretfields,
  "275-order-monitor-forecasts": migration275ordermonitorforecasts,
  "276-channels": migration276channels,
  "277-automation-github-pull-request-trigger":
    migration277automationgithubpullrequesttrigger,
  "278-alert-email-subscriptions": migration278alertemailsubscriptions,
  "279-channels-labels": migration279channelslabels,
  "280-permission-requests": migration280permissionrequests,
  "281-org-fs-volume": migration281orgfsvolume,
  "282-connection-secret-delivery": migration282connectionsecretdelivery,
  "283-organization-domains-retire-auto-join":
    migration283organizationdomainsretireautojoin,
  "284-channels-virtual-connections": migration284channelsvirtualconnections,
  "285-channels-conversation-moves": migration285channelsconversationmoves,
  "286-sandbox-repo-snapshots": migration286sandboxreposnapshots,
  "288-channels-connection-owner": migration288channelsconnectionowner,
  "289-channels-message-feed": migration289channelsmessagefeed,
  "290-automation-alert-opened-trigger":
    migration290automationalertopenedtrigger,
  "291-bot-role-channels": migration291botrolechannels,
  "292-channels-addressed": migration292channelsaddressed,
  "293-task-board-channel-origin": migration293taskboardchannelorigin,
  "294-channel-account-takeover": migration294channelaccounttakeover,
  "295-thread-run-notify": migration295threadrunnotify,
  "296-bot-role-registry": migration296botroleregistry,
  "297-channel-claim-sign-in": migration297channelclaimsignin,
  "298-bot-role-static": migration298botrolestatic,
  "299-dex-every-org": migration299dexeveryorg,
  "300-wordpress-connect-states": migration300wordpressconnectstates,
  "301-jira-channel-connections": migration301jirachannelconnections,
  "302-jira-webhook-signing": migration302jirawebhooksigning,
  "305-channel-message-trigger": migration305channelmessagetrigger,
  "306-share-key-events": migration306sharekeyevents,
  "308-dm-automations": migration308dmautomations,
  "309-dm-automations-dex": migration309dmautomationsdex,
  "310-dm-automations-again": migration310dmautomationsagain,
  "311-channel-handovers": migration311channelhandovers,
  "312-channels-native-webhooks": migration312channelsnativewebhooks,
  "313-channel-segment-turns": migration313channelsegmentturns,
  "314-org-ingestion-consent": migration314orgingestionconsent,
  "315-channel-offered-at": migration315channelofferedat,
  "316-alert-email-filters": migration316alertemailfilters,
  "317-mcp-oauth-provider": migration317mcpoauthprovider,
  "318-channel-follow-ups": migration318channelfollowups,
  "319-morning-follow-ups": migration319morningfollowups,
  "320-channel-segment-take": migration320channelsegmenttake,
  "321-founder-dex-pr-tools": migration321founderdexprtools,
  "322-automation-tool-call": migration322automationtoolcall,
  "323-channel-trigger": migration323channeltrigger,
  "324-jira-channel-events": migration324jirachannelevents,
  "325-retire-legacy-triggers": migration325retirelegacytriggers,
  "326-channel-connection-policy": migration326channelconnectionpolicy,
  "327-channel-message-observed-at": migration327channelmessageobservedat,
  "328-project-drafts": migration328projectdrafts,
  "329-task-board-preview-url": migration329taskboardpreviewurl,
  "331-channel-conversation-not-receiving":
    migration331channelconversationnotreceiving,
  "332-credentials": migration332credentials,
  "333-guard-used-site-slugs": migration333guardusedsiteslugs,
  "337-channel-label-rules": migration337channellabelrules,
  "338-jira-connections": migration338jiraconnections,
  "339-dex-mentions-name": migration339dexmentionsname,
};

export default migrations;
