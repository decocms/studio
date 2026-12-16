export const settings = {
  "settings.subscriptionUsage.refresh": "Refresh",
  "settings.subscriptionUsage.codeReview": "Code review",
  "settings.subscriptionUsage.primary": "Primary limit",
  "settings.subscriptionUsage.secondary": "Secondary limit",
  "settings.subscriptionUsage.resets": "Resets {date}",
  "settings.subscriptionUsage.limitReached": "Limit reached",
  "settings.subscriptionUsage.viewUsage": "View usage",
  "settings.subscriptionUsage.openProvider": "View on provider",

  "settings.voice.title": "Voice mode",
  "settings.voice.description":
    "Let members talk to agents by voice. Needs ElevenLabs set up on this deployment.",
  "settings.title": "Profile & Preferences",
  "settings.nav.organization": "Organization",
  "settings.nav.build": "Build",
  "settings.nav.manage": "Manage",
  "settings.nav.general": "General",
  "settings.nav.connect": "Connect",
  "settings.nav.aiProviders": "AI Providers",
  "settings.nav.secrets": "Secrets",
  "settings.nav.billing": "Billing & AI",
  "settings.nav.buckets": "Buckets",
  "settings.nav.syncedRepos": "Synced repos",
  "settings.nav.repositories": "Repositories",
  "settings.nav.storage": "Storage",
  "settings.nav.advanced": "Advanced",
  "settings.subnav.ariaLabel": "Settings sections",
  "settings.subnav.infrastructure": "Infrastructure",
  "settings.nav.tasks": "Board",
  "settings.jira.sectionTitle": "Jira",
  "settings.jira.connectTitle": "Connect Jira",
  "settings.jira.connectDescription":
    "Use a Jira Cloud site and an API token, ideally from a service account with access to the project.",
  "settings.jira.siteLabel": "Jira site",
  "settings.jira.sitePlaceholder": "yourcompany.atlassian.net",
  "settings.jira.emailLabel": "Atlassian account email",
  "settings.jira.emailPlaceholder": "you@company.com",
  "settings.jira.tokenLabel": "API token",
  "settings.jira.tokenPlaceholder": "Paste your token",
  "settings.jira.connect": "Connect",
  "settings.jira.connecting": "Connecting…",
  "settings.jira.connected": "Jira connected",
  "settings.jira.connectFailed": "Could not connect to Jira",
  "settings.jira.disconnect": "Disconnect",
  "settings.jira.disconnected": "Jira disconnected",
  "settings.jira.disconnectTitle": "Disconnect Jira?",
  "settings.jira.disconnectDescription":
    "The sync stops and the credentials are deleted. Cards already on the board stay, but stop updating.",
  "settings.jira.cancel": "Cancel",
  "settings.jira.boardLabel": "Jira board",
  "settings.jira.boardDescription":
    "Studio acts when a card enters one of this board's columns.",
  "settings.jira.boardPlaceholder": "Select a board",
  "settings.jira.boardSearchPlaceholder": "Search boards…",
  "settings.jira.noBoardsMatch": "No board matches that search",
  "settings.jira.loadingBoards": "Loading boards…",
  "settings.jira.boardsTruncated":
    "This site has more than 1,000 boards. Only the first 1,000 are listed.",
  "settings.jira.enabledLabel": "Integration enabled",
  "settings.jira.enabledDescription":
    "While off, cards moving on the board are ignored.",
  "settings.jira.enableRequirements":
    "Pick a board before enabling the integration",
  "settings.jira.saveFailed": "Could not save the Jira settings",
  "settings.jira.createTokenLink": "Create an API token",
  "settings.jira.webhookTitle": "Instant updates (webhook)",
  "settings.jira.webhookDescription":
    "Optional. Without it, an issue entering an automated status is picked up on the next 5-minute check; with it, the run starts once the card has stayed put for 20 seconds.",
  "settings.jira.webhookCopy": "Copy",
  "settings.jira.webhookCopied": "Webhook URL copied",
  "settings.jira.webhookStep1":
    "In Jira, open Settings (gear icon) → System → Webhooks. This requires a Jira admin.",
  "settings.jira.webhookStep2":
    "Click “Create a webhook” and paste the URL above.",
  "settings.jira.webhookStep3":
    "Under Events, check Issue: created and Issue: updated.",
  "settings.jira.webhookStep4":
    "Optionally scope it with a JQL filter, e.g. project = <your project key>.",
  "settings.jira.webhookStep5":
    "Save. An issue entering an automated status now starts its run once it has stayed there for 20 seconds.",
  "settings.jira.automationsLabel": "Run the agent when an issue enters…",
  "settings.jira.automationsDescription":
    "The automations that run when an issue enters one of these statuses and stays there for 20 seconds. Open one to change its prompt, or give any automation a “When a Jira issue enters a status” starter. A card dragged through a status, or into the wrong one and straight back, starts nothing. An issue that links an open pull request has it continued. The agent reads the issue and updates it in Jira; nothing is copied to the board.",
  "settings.jira.toggleAutomation": "Turn {name} on or off",
  "settings.jira.addAutomation": "Add automation",
  "settings.jira.fromAny": "From any column",
  "settings.jira.fromEarlier": "From an earlier column",
  "settings.jira.fromLater": "From a later column (sent back)",
  "settings.jira.fromStatuses": "From {statuses}",
  "settings.jira.originLabel": "When the card comes from",
  "settings.jira.originStatusesPlaceholder": "Pick statuses",
  "settings.jira.originHelp":
    "A move starts one rule: the one naming where the card came from, else the one for its direction on the board, else the one for any column. Where it came from is the status it last stayed in, not one it was dragged through.",
  "settings.jira.createRule": "Create automation",
  "settings.jira.cancelRule": "Cancel",
  "settings.jira.noColumnsYet": "No columns on this board yet",
  "settings.jira.columnsFailed": "Could not load this board's columns",
  "settings.jira.testRunLabel": "Run it by hand",
  "settings.jira.testRunDescription":
    "Run an automation on one issue or a batch now, without enabling the integration, to see what its prompt does.",
  "settings.jira.issueKeysPlaceholder":
    "ABC-123 or a link, one per line or comma-separated",
  "settings.jira.issueKeysCount": "{count} issue(s)",
  "settings.jira.issueKeysUnreadable": "could not read: {items}",
  "settings.jira.testRunIssueAriaLabel": "Jira issue key or link",
  "settings.jira.testRun": "Run agent {count}",
  "settings.jira.testRunRunning": "Starting\u2026",
  "settings.jira.testRunStarted": "Started on",
  "settings.jira.testRunFailed": "Could not start the run",
  "settings.jira.testRunHelp":
    "This is a real run: the agent reads the actual issue, comments on it, and may move it. Running it again stops whatever run is still working that issue, and an issue that links an open pull request has it continued.",
  "settings.jira.testRunAutomation": "Automation to run",
  "settings.jira.testRunNoAutomations":
    "Add an automation above first: running by hand fires one of them.",
  "settings.jira.together":
    "One run for all of them, so the agent works the issues as a batch",
  "settings.jira.togetherStarted": "Started one run on",
  "settings.jira.testRunWatch": "Watch runs in Monitor",
  "settings.syncedRepos.addRepo": "Add repo",
  "settings.syncedRepos.cancel": "Cancel",
  "settings.syncedRepos.create": "Create",
  "settings.syncedRepos.creating": "Creating…",
  "settings.syncedRepos.created":
    'Sync created — syncing into "{volume}" in the background',
  "settings.syncedRepos.emptyTitle": "No synced repos yet",
  "settings.syncedRepos.emptyDescription":
    "Pick a repository and it will appear in the library as a read-only folder, kept in sync automatically.",
  "settings.syncedRepos.failed": "Something went wrong",
  "settings.syncedRepos.nameDialogDescription":
    "{repo} will be kept in sync into this read-only library folder.",
  "settings.syncedRepos.nameDialogTitle": "Name the synced folder",
  "settings.syncedRepos.namePlaceholder": "folder-name",
  "settings.syncedRepos.pickerTitle": "Sync a repo into the library",
  "settings.syncedRepos.remove": "Stop syncing",
  "settings.syncedRepos.removeDescription":
    "The already-synced files stay in the library; only the sync stops. You can delete the folder afterwards if you don't need it.",
  "settings.syncedRepos.removeTitle": 'Stop syncing "{volume}"?',
  "settings.syncedRepos.removed": "Sync removed",
  "settings.syncedRepos.rowSubtitle": "Library folder: {volume}",
  "settings.repositories.accountsTitle": "Connected accounts",
  "settings.repositories.accountsEmptyTitle": "No accounts connected",
  "settings.repositories.accountsEmptyDescription":
    "Connect a GitHub, GitLab or Bitbucket account to browse your repositories and link private ones.",
  "settings.repositories.noProvidersTitle": "No git provider configured",
  "settings.repositories.noProvidersDescription":
    "Signing in with GitHub, GitLab or Bitbucket needs provider credentials an administrator configures for this deployment. You can still connect a GitLab or Bitbucket account with an access token.",
  "settings.repositories.githubUnavailable":
    "Ask an administrator to enable GitHub.",
  "settings.repositories.connectGithubCli": "Connect with GitHub CLI",
  "settings.repositories.githubCliHint":
    "Use your local gh login to browse and import repositories.",
  "settings.repositories.authKindGithubCli": "GitHub CLI",
  "settings.repositories.addGithubAccount":
    "Add GitHub account or organization",
  "settings.repositories.githubSelectTitle": "Select repositories",
  "settings.repositories.githubSelectedShareHint":
    "Members with repository permissions in {organization} can use the repositories you authorize here.",
  "settings.repositories.githubPreselectedHint":
    "Previously authorized or linked repositories are already selected when you have permission to authorize them. Review the selection before saving.",
  "settings.repositories.githubReplaceHint":
    "Saving replaces this account’s existing workspace access with your selection. Removed repositories stop receiving new credentials. Previously issued credentials may work until they expire.",
  "settings.repositories.githubFilterRepos": "Search repositories",
  "settings.repositories.githubNoRepos":
    "No repositories available to authorize.",
  "settings.repositories.githubNoAdminRepos":
    "You can see repositories in {account}, but you are not an admin of any of them, and GitHub only lets repository admins share access. Ask an owner of {account} or an admin of the repository to connect it, or to make you an admin of the repository.",
  "settings.repositories.githubSearchNoMatches":
    "No repositories match your search.",
  "settings.repositories.githubAccessChanged":
    "Someone changed this account’s access. Go back and review the repositories again before saving.",
  "settings.repositories.githubMoreRepos": "Load more repositories",
  "settings.repositories.githubBack": "Back to accounts",
  "settings.repositories.githubSaveOneRepo": "Authorize 1 repository",
  "settings.repositories.githubSaveRepos": "Authorize {count} repositories",
  "settings.repositories.githubEditWorkspaceAccess": "Change workspace access",
  "settings.repositories.githubShareHint":
    "Choose your personal GitHub account, or an organization where you administer repositories, to share with {organization}. Members with repository permissions in Studio can use this connection.",
  "settings.repositories.githubInstallHint":
    "Nothing here is yours to share yet. Install the GitHub App on your personal account or on repositories you administer, or ask an account owner to connect it to Studio. A repository you only collaborate on is not yours to share.",
  "settings.repositories.githubMissingAccountHint":
    "Organization missing? The GitHub App isn't installed there yet. An owner of the organization must install it, then use Check access:",
  "settings.repositories.githubBlockedNotAdmin":
    "The GitHub App is installed on {account}, but you aren't an admin of any repository it can reach there, and GitHub only lets repository admins share access. Ask an admin of the repository to connect it, or an owner of {account} to make you an admin of it.",
  "settings.repositories.githubInstallRequested":
    "Install request sent. An owner of the GitHub organization must approve it before it shows up here (GitHub notifies them), then use Check access. They can also install it directly:",
  "settings.repositories.githubRepoNotSelectedHint":
    "Repository missing? If the GitHub App only reaches selected repositories in {account}, an owner of {account} must add it to the App's repository access.",
  "settings.repositories.installGithubAccount": "Install on another account",
  "settings.repositories.checkGithubAccess": "Check access",
  "settings.repositories.switchGithubUser": "Use another GitHub login",
  "settings.repositories.githubReturnHint":
    "GitHub opens in a new tab. After saving access, return here to choose the account. If it does not appear, use Check access.",
  "settings.repositories.githubRefreshFailed":
    "Could not check GitHub access. Try again without leaving this dialog.",
  "settings.repositories.githubConnected": "GitHub account connected",
  "settings.repositories.manageRepositoryAccess": "Manage repository access",
  "settings.repositories.connectedBy": "Connected by {name}",
  "settings.repositories.connectedByUnknown":
    "Connected by an unavailable user",
  "settings.repositories.dismiss": "Dismiss",
  "settings.repositories.tryAgain": "Try again",
  "settings.repositories.oauthNoInstallations":
    "GitHub authorization succeeded, but no app installations are available to this user. Add a GitHub account or organization to finish setup.",
  "settings.repositories.oauthDenied":
    "Authorization was cancelled. Connect again when you are ready.",
  "settings.repositories.oauthExpired":
    "This connection attempt expired or belongs to another session. Start again from this page.",
  "settings.repositories.oauthNotConfigured":
    "This git provider is not configured. Ask an administrator to enable it.",
  "settings.repositories.oauthFailed":
    "Could not connect your git account. Try again. If it keeps failing, contact an administrator.",
  "settings.repositories.authKindGithubApp": "GitHub App",
  "settings.repositories.authKindOauth": "OAuth",
  "settings.repositories.authKindToken": "Personal token",
  "settings.repositories.accessUnavailable": "Access unavailable",
  "settings.repositories.accessUnavailableHint":
    "Studio cannot access this account. Authorize it again to continue using its repositories.",
  "settings.repositories.githubReconnect": "Reconnect GitHub",
  "settings.repositories.authorizeWorkspaceAccess":
    "Authorize workspace access",
  "settings.repositories.selectRepositories": "Select repositories",
  "settings.repositories.authorizationRequired":
    "Workspace authorization required",
  "settings.repositories.authorizationRequiredHint":
    "Studio has a GitHub App installation recorded for {login}, but this workspace has no authorization to use it. Sign in to GitHub and choose the repositories to share with this workspace.",
  "settings.repositories.accessRevoked": "Access revoked",
  "settings.repositories.accessRevokedHint":
    "Access to this account was revoked. Authorize it again to restore repository access.",
  "settings.repositories.noAuthorizedRepositories":
    "No repositories authorized",
  "settings.repositories.noAuthorizedRepositoriesHint":
    "This workspace has no repositories authorized through {login}. Select which repositories it can use.",
  "settings.repositories.providerUnavailable": "Provider unavailable",
  "settings.repositories.providerUnavailableHint":
    "This deployment is not configured to access this account. Ask an administrator to enable the provider.",
  "settings.repositories.installationMissing": "GitHub connection incomplete",
  "settings.repositories.installationMissingHint":
    "Studio has no GitHub App installation linked to this account. Connect GitHub and select the installation for {login}.",
  "settings.repositories.githubReconnectUnavailable":
    "GitHub reconnection is unavailable on this deployment. Ask an administrator to configure the GitHub App, then authorize workspace access.",
  "settings.repositories.disconnect": "Disconnect",
  "settings.repositories.disconnectTitle": 'Disconnect "{login}"?',
  "settings.repositories.disconnectDescription":
    "Repositories linked through this account stay listed, but become anonymous public clones — private ones will stop working.",
  "settings.repositories.disconnected": "Account disconnected",
  "settings.repositories.tokenDialogTitle": "Connect GitLab with a token",
  "settings.repositories.tokenDialogDescription":
    "Use a personal, project or group access token with the api scope — agents push branches and open merge requests with it. Stored encrypted and never shown again.",
  "settings.repositories.tokenDialogTitleBitbucket":
    "Connect Bitbucket with a token",
  "settings.repositories.tokenDialogDescriptionBitbucket":
    "Use a workspace, project or repository access token that can write repositories and pull requests — agents push branches and open pull requests with it. Bitbucket Cloud only. Stored encrypted and never shown again.",
  "settings.repositories.addAccount": "Add account",
  "settings.repositories.addAccountTitle": "Connect a git account",
  "settings.repositories.addAccountDescription":
    "Choose where your repositories live.",
  "settings.repositories.chooseMethodDescription":
    "Pick how Studio should connect to this provider.",
  "settings.repositories.back": "Back",
  "settings.repositories.providerGithub": "GitHub",
  "settings.repositories.providerGitlab": "GitLab",
  "settings.repositories.providerBitbucket": "Bitbucket",
  "settings.repositories.providerGithubHint":
    "Install the Studio app and pick the repositories to share.",
  "settings.repositories.providerTokenOrOauthHint":
    "Connect with an access token, or authorize with OAuth.",
  "settings.repositories.providerTokenOnlyHint":
    "Connect with an access token.",
  "settings.repositories.methodToken": "Use an access token",
  "settings.repositories.methodTokenHint":
    "The provider limits the token to the repositories you scope it to.",
  "settings.repositories.methodOauth": "Authorize with OAuth",
  "settings.repositories.methodOauthHint":
    "Sign in and authorize Studio in your browser.",
  "settings.repositories.methodOauthScopeNote":
    "Reaches every repository this account can see; it cannot be narrowed to a subset.",
  "settings.repositories.methodApp": "Install the GitHub app",
  "settings.repositories.methodAppHint":
    "Choose exactly which repositories Studio may use.",
  "settings.repositories.tokenStepsTitle": "Creating the token",
  "settings.repositories.openProvider": "Open provider",
  "settings.repositories.tokenWorkspaceLabel": "Workspace",
  "settings.repositories.tokenWorkspacePlaceholder": "your-workspace",
  "settings.repositories.tokenWorkspaceHint":
    "The slug in your Bitbucket URL. An access token cannot name its own workspace, so Studio verifies it against this one.",
  "settings.repositories.tokenProjectLabel": "Project path (optional)",
  "settings.repositories.tokenProjectPlaceholder": "group/project",
  "settings.repositories.tokenProjectHint":
    "Fill this in to jump straight to that project’s token page.",
  "settings.repositories.bitbucketStep1":
    "Open the repository you want Studio to reach, or the project that groups them.",
  "settings.repositories.bitbucketStep2":
    "Settings → Security → Access tokens → Create token.",
  "settings.repositories.bitbucketStep3":
    "Grant Repositories read and write, and Pull requests read and write.",
  "settings.repositories.bitbucketStep4":
    "Paste the token below. Bitbucket keeps it to what you scoped it to.",
  "settings.repositories.gitlabStep1":
    "Open the project or group you want Studio to reach.",
  "settings.repositories.gitlabStep2":
    "Settings → Access tokens → Add new token.",
  "settings.repositories.gitlabStep3": "Role: Developer or above. Scope: api.",
  "settings.repositories.gitlabStep4":
    "Paste the token below. A project token only reaches that project.",
  "settings.repositories.tokenHostLabel": "Host",
  "settings.repositories.tokenHostPlaceholder": "gitlab.com",
  "settings.repositories.tokenLabel": "Access token",
  "settings.repositories.tokenPlaceholder": "glpat-…",
  "settings.repositories.tokenPlaceholderBitbucket": "ATCTT…",
  "settings.repositories.connect": "Connect",
  "settings.repositories.connecting": "Connecting…",
  "settings.repositories.connected": 'Connected as "{login}"',
  "settings.repositories.reposTitle": "Repositories",
  "settings.repositories.reposEmptyTitle": "No repositories yet",
  "settings.repositories.reposEmptyDescription":
    "Choose a repository from a connected GitHub, GitLab or Bitbucket account.",
  "settings.repositories.addRepository": "Add repository",
  "settings.repositories.moreActions": "More actions",
  "settings.repositories.repoAccountNeedsAttention":
    "Connected through {login}, which needs attention in Connected accounts.",
  "settings.repositories.unlink": "Unlink",
  "settings.repositories.unlinkTitle": 'Unlink "{path}"?',
  "settings.repositories.unlinkDescription":
    "The repository is removed from this organization. Nothing is deleted on the provider.",
  "settings.repositories.unlinked": "Repository unlinked",
  "settings.repositories.openInProvider": "Open repository",
  "settings.repositories.visibilityPublic": "Public",
  "settings.repositories.visibilityPrivate": "Private",
  "settings.repositories.visibilityInternal": "Internal",
  "settings.repositories.anonymousClone": "Anonymous clone",
  "settings.repositories.sandboxImageLabel": "Sandbox image",
  "settings.repositories.sandboxImageDefault": "Default image",
  "settings.repositories.sandboxImageAndroid": "Android emulator",
  "settings.repositories.sandboxImageError":
    "Could not change the sandbox image",
  "settings.repositories.monitorDeploys": "Show deploys on Monitor",
  "settings.repositories.monitorDeploysError":
    "Could not change whether Monitor shows this repository",
  "settings.repositories.addDialogTitle": "Add repository",
  "settings.repositories.cancel": "Cancel",
  "settings.repositories.failed": "Something went wrong",
  "settings.nav.connections": "Connections",
  "settings.nav.automations": "Automations",
  "settings.nav.skills": "Skills",
  "settings.nav.memory": "Memory",
  "settings.nav.monitor": "Monitor",
  "settings.nav.members": "Members",
  "settings.nav.security": "Security",
  "settings.nav.profile": "Profile & Preferences",
  "settings.nav.backToHome": "Back to home",
  "settings.nav.signOut": "Sign Out",
  "settings.profile.avatar": "Avatar",
  "settings.profile.displayName": "Display name",
  "settings.profile.displayNamePlaceholder": "Your name",
  "settings.profile.email": "Email",
  "settings.profile.avatarUpload": "Change your picture",
  "settings.profile.avatarDialogTitle": "Profile picture",
  "settings.profile.avatarDialogDescription":
    "Drag to reposition and scroll to zoom. Only the picture you are using is visible to other people.",
  "settings.profile.avatarDeleted": "Picture deleted",
  "settings.profile.avatarRemove": "Remove",
  "settings.profile.avatarRemoved": "Picture removed",
  "settings.profile.avatarUpdated": "Picture updated",
  "settings.profile.avatarUploadError": "Failed to update the picture",
  "settings.profile.updateSuccess": "Profile updated successfully",
  "settings.profile.updateError": "Failed to update profile",
  "settings.passkeys.title": "Passkeys",
  "settings.passkeys.description":
    "Sign in with your fingerprint, face or device screen lock instead of an emailed code.",
  "settings.passkeys.add": "Add passkey",
  "settings.passkeys.added": "Passkey added",
  "settings.passkeys.addError": "Failed to add passkey",
  "settings.passkeys.alreadyRegistered":
    "This device already has a passkey for your account",
  "settings.passkeys.empty": "No passkeys yet.",
  "settings.passkeys.unsupported": "This browser does not support passkeys.",
  "settings.passkeys.unnamed": "Passkey",
  "settings.passkeys.createdAt": "Added {date}",
  "settings.passkeys.delete": "Remove passkey",
  "settings.passkeys.deleted": "Passkey removed",
  "settings.passkeys.deleteError": "Failed to remove passkey",
  "settings.passkeys.deleteTitle": "Remove {name}?",
  "settings.passkeys.deleteDescription":
    "You will no longer be able to sign in with this passkey. The credential stays on your device until you delete it there.",
  "settings.passkeys.cancel": "Cancel",
  "settings.channelAccounts.title": "Connected channel accounts",
  "settings.channelAccounts.description":
    "When one of these accounts writes to a bot, the bot talks to Studio as you.",
  "settings.channelAccounts.disconnect": "Disconnect",
  "settings.channelAccounts.disconnected": "Account disconnected",
  "settings.channelAccounts.disconnectTitle": "Disconnect {name} ({channel})?",
  "settings.channelAccounts.disconnectDescription":
    "Bots stop talking to Studio as you from this account. Writing to a bot again sends a new link to connect.",
  "settings.channelAccounts.cancel": "Cancel",
  "settings.preferences.title": "Preferences",
  "settings.plan.sectionTitle": "Plan",
  "settings.plan.goalsTitle": "Plan goals",
  "settings.plan.goalsDescription":
    "Let each member add goals and pick the one they work toward, instead of one store goal for everyone.",
  "settings.blog.sectionTitle": "Blog",
  "settings.blogView.title": "Blog view",
  "settings.blogView.description":
    "Blog as its own project view, with each post beside the site's render of it. When off, the blog is edited in the Site Editor's Content tab.",
  "settings.blog.aiTitle": "AI blog",
  "settings.blog.aiDescription":
    "Brand context, campaigns and post generation. When off, posts are written by hand.",
  "settings.blogBlocks.title": "Hide the default blog blocks",
  "settings.blogBlocks.description":
    "Only this site's own post blocks are offered when writing or importing a post. Existing posts are unaffected.",
  "settings.blocksEditor.title": "New blocks editor",
  "settings.blocksEditor.description":
    "Applies to everyone in this organization. The rest of Studio always uses the new layout.",
  "settings.siteAppsInstall.title": "Install apps from the catalogue",
  "settings.siteAppsInstall.description":
    "Let the Apps tab install an app into the site: it writes the app's module and its registration to the branch, adds the dependency, and restarts the sandbox's dev server so the app's settings form appears. With it off the catalogue stays browsable and nothing is installable.",
  "settings.multiAppPreview.title": "Preview several apps of a monorepo",
  "settings.multiAppPreview.description":
    "Add other apps of a project's repository and view them side by side in the preview. Each one runs its own dev server in the sandbox.",
  "settings.editorV8.title": "Editor v8",
  "settings.editorV8.description":
    "For this project: show connection apps, such as the site editor, in chat when an agent calls them, and open the project's apps with its organization and site.",
  "settings.cmsAutoCommit.title": "Commit each save to the branch",
  "settings.cmsAutoCommit.description":
    "In Fast Preview, every save becomes a commit on the branch being edited. Turned off, saves stay in Studio: the editor and the preview show them, but they reach the branch only when someone publishes or submits for review, as a single commit. Until then they are not in the repository, so a pull request, a deploy preview, or anyone working on the branch outside Studio won't see them.",
  "settings.preferences.theme": "Theme",
  "settings.preferences.themeLight": "Light theme",
  "settings.preferences.themeDark": "Dark theme",
  "settings.preferences.themeSystem": "System theme",
  "settings.preferences.language": "Language",
  "settings.preferences.notifications": "Notifications",
  "settings.preferences.notificationsDescription":
    "Browser notifications for important events.",
  "settings.preferences.notificationsDenied":
    "Notifications denied. Please enable them in your browser settings.",
  "settings.preferences.sounds": "Sounds",
  "settings.preferences.soundsDescription":
    "Sounds for agent actions and notifications.",
  "settings.preferences.soundsPreview": "Preview notification sound",
  "settings.preferences.toolApproval": "Tool approval",
  "settings.preferences.toolApprovalDescription":
    "Which tools need your approval before they run.",
  "settings.preferences.toolApprovalAsk": "Ask before edit",
  "settings.preferences.toolApprovalAskShort": "Ask",
  "settings.preferences.toolApprovalAskDescription":
    "Auto-approve read-only tools",
  "settings.preferences.toolApprovalAuto": "Auto approve",
  "settings.preferences.toolApprovalAutoShort": "Auto",
  "settings.preferences.toolApprovalAutoDescription":
    "Execute all without approval",
  "settings.automations.browseAgentsButton": "Browse projects",
  "settings.automations.emptyDescription":
    "Automations are created per agent. Open an agent and add one from its Automations tab.",
  "settings.automations.emptyTitle": "No automations yet",
  "settings.automations.noResultsDescription":
    'No automations match "{search}"',
  "settings.automations.noResultsTitle": "No automations found",
  "settings.automations.pageTitle": "Automations",
  "settings.automations.searchPlaceholder": "Search automations...",
  "settings.skills.importButton": "Import skill",
  "settings.skills.importing": "Importing…",
  "settings.skills.importSuccess": 'Imported "{name}"',
  "settings.skills.importError": "Failed to import skill",
  "settings.skills.importMissingSkillMd":
    "That folder has no SKILL.md at its root. Pick the skill's own folder.",
  "settings.skills.importNeedsFolder":
    "Pick a folder, not individual files — this browser may not support folder upload.",
  "settings.skills.searchPlaceholder": "Search skills...",
  "settings.skills.noDescription": "No description",
  "settings.skills.filterAll": "All",
  "settings.skills.emptyTitle": "No skills yet",
  "settings.skills.emptyDescription":
    "Import a folder with a SKILL.md to give your agents reusable instructions they can load on demand.",
  "settings.skills.noResultsTitle": "No skills found",
  "settings.skills.noResultsDescription": 'No skills match "{search}"',
  "settings.skills.cancel": "Cancel",
  "settings.skills.deleteButton": "Delete",
  "settings.skills.deleteDialogTitle": "Delete this skill?",
  "settings.skills.deleteDialogDescription":
    'This removes "{name}" and its files. This can\'t be undone.',
  "settings.skills.deleteSuccess": "Skill deleted",
  "settings.skills.deleteError": "Failed to delete skill",
  "settings.skills.importTooManyFiles":
    "That folder has {count} files (limit {max}). Import a folder with just the skill's own files.",
  "settings.skills.importSlugTaken":
    'A skill named "{slug}" already exists. Delete it first to re-import.',
  "settings.skills.errorTitle": "Couldn't load skills",
  "settings.skills.errorDescription":
    "The skill catalog could not be loaded. You may not have access to this org's files.",
  "settings.skills.retry": "Try again",
  "settings.memory.tabOrg": "Organization",
  "settings.memory.tabUser": "Just you",
  "settings.memory.orgHeading": "Shared with everyone in {org}",
  "settings.memory.userHeading": "Your personal memory",
  "settings.memory.orgPlaceholder":
    "Facts everyone's chats should know. For example: we ship on Thursdays, prices are in BRL, the brand voice is informal.",
  "settings.memory.userPlaceholder":
    "Things Deco should remember about you. For example: reply in Portuguese, I own the checkout, keep summaries short.",
  "settings.memory.saving": "Saving…",
  "settings.memory.saved": "Saved",
  "settings.memory.notSaved": "Not saved",
  "settings.memory.saveError": "Couldn't save. Keep typing to retry.",
  "settings.memory.readOnly": "You can read this memory but not change it.",
  "settings.memory.updated": "Updated {time}",
  "settings.memory.notStarted": "Nothing remembered yet",
  "settings.memory.conflict": "This memory changed while you were editing.",
  "settings.memory.loadLatest": "Load latest",
  "settings.memory.keepMine": "Keep my version",
  "settings.memory.budget": "{percent}% of what chats read",
  "settings.memory.budgetOver": "Chats only read the beginning",
  "settings.memory.budgetHint":
    "Chats load the first 16,000 characters. Keep this a short index and move details into separate notes.",
  "settings.memory.errorTitle": "Couldn't load memory",
  "settings.memory.errorDescription":
    "The organization's files couldn't be loaded. You may not have access to them.",
  "settings.memory.retry": "Try again",
  "settings.buckets.accessKeyIdLabel": "Access key ID",
  "settings.buckets.addBucket": "Add bucket",
  "settings.buckets.addBucketButton": "Add bucket",
  "settings.buckets.addS3Bucket": "Add S3 bucket",
  "settings.buckets.addingButton": "Adding…",
  "settings.buckets.apiKeyHelperText":
    "Sent as the x-api-key header on each refresh call.",
  "settings.buckets.apiKeyLabel": "API key",
  "settings.buckets.bucketAdded": 'Bucket "{name}" added',
  "settings.buckets.bucketLabel": "Bucket",
  "settings.buckets.bucketPlaceholder": "my-bucket",
  "settings.buckets.bucketRemoved": 'Bucket "{name}" removed',
  "settings.buckets.bucketsConfigured": "{count} bucket(s) configured",
  "settings.buckets.cancelButton": "Cancel",
  "settings.buckets.credentialsEncryptedDescription":
    "Credentials are encrypted at rest and never returned over the API. For Cloudflare R2, Google Cloud Storage, or MinIO, set a custom endpoint.",
  "settings.buckets.credentialsLabel": "Credentials",
  "settings.buckets.deleteButton": "Delete {name}",
  "settings.buckets.descriptionLabel": "Description (optional)",
  "settings.buckets.descriptionPlaceholder": "What is this bucket used for?",
  "settings.buckets.emptyStateDescription":
    "Add an S3-compatible bucket (AWS S3, Cloudflare R2, Google Cloud Storage, MinIO). Access keys are encrypted at rest and never returned over the API.",
  "settings.buckets.endpointHelperText":
    "Required for non-AWS providers (R2, GCS, MinIO).",
  "settings.buckets.endpointLabel": "Endpoint (optional)",
  "settings.buckets.endpointPlaceholder":
    "https://<account>.r2.cloudflarestorage.com",
  "settings.buckets.failedToAddBucket": "Failed to add bucket",
  "settings.buckets.failedToLoadConfigs":
    "Failed to load file configurations: {error}",
  "settings.buckets.failedToLoadConfigsFallback": "Failed to load file configs",
  "settings.buckets.failedToRemoveBucket": "Failed to remove bucket",
  "settings.buckets.forcePathStyleHelperText":
    "Required for Google Cloud Storage and most MinIO setups.",
  "settings.buckets.forcePathStyleLabel": "Force path-style URLs",
  "settings.buckets.managed": "Managed",
  "settings.buckets.nameHelperText":
    "Letters, digits, underscore, dot, hyphen. Unique within the organization.",
  "settings.buckets.nameLabel": "Name",
  "settings.buckets.namePlaceholder": "production-uploads",
  "settings.buckets.noBucketsConfigured": "No buckets yet",
  "settings.buckets.pathStyle": "path-style",
  "settings.buckets.prefix": "prefix: {prefix}",
  "settings.buckets.prefixHelperText":
    "All object keys are written under this prefix. Useful for multi-tenant buckets or credentials scoped to a sub-path. A trailing slash is added automatically.",
  "settings.buckets.prefixLabel": "Key prefix (optional)",
  "settings.buckets.prefixPlaceholder": "tenants/acme/",
  "settings.buckets.public": "public: {url}",
  "settings.buckets.publicUrlBaseHelperText":
    "Host used to build public URLs returned by the picker (R2 dev domain, CDN, custom host). Leave blank to use the bucket's S3 host (AWS default).",
  "settings.buckets.publicUrlBaseLabel": "Public URL base (optional)",
  "settings.buckets.publicUrlBasePlaceholder":
    "https://pub-xxxx.r2.dev or https://cdn.example.com",
  "settings.buckets.refreshUrlHelperText":
    "Endpoint POSTed (with the API key below) to vend temporary credentials. Must return accessKeyId, secretAccessKey, sessionToken, and expiration.",
  "settings.buckets.refreshUrlLabel": "Refresh URL",
  "settings.buckets.refreshUrlPlaceholder":
    "https://admin.example.com/api/acme/s3-credentials",
  "settings.buckets.regionLabel": "Region",
  "settings.buckets.regionPlaceholder": "us-east-1",
  "settings.buckets.removeBucketDescription":
    "This deletes the encrypted credentials for {name}. The bucket itself is not affected. This cannot be undone.",
  "settings.buckets.removeBucketTitle": "Remove bucket configuration?",
  "settings.buckets.removeButton": "Remove",
  "settings.buckets.removingButton": "Removing…",
  "settings.buckets.secretAccessKeyLabel": "Secret access key",
  "settings.buckets.staticKeyHelperText":
    "A long-lived access key ID and secret, used as-is.",
  "settings.buckets.staticKeyOption": "Static key pair (long-lived)",
  "settings.buckets.stsSessionHelperText":
    "Stores only a refresh endpoint + API key; short-lived credentials are fetched on demand and refreshed automatically.",
  "settings.buckets.temporarySessionOption":
    "Temporary session (STS, auto-refreshed)",
  "settings.connectClients.copy": "Copy",
  "settings.connectClients.otherClient": "Other",
  "settings.connectClients.pageTitle": "Connect",
  "settings.connectClients.skillDescription":
    "Install the Studio skill and log in once. Your agent can then use this org's chats, agents, tasks and Library files through the decocms CLI.",
  "settings.connectClients.skillInstallStep": "1. Install the skill",
  "settings.connectClients.skillLoginHint":
    "A browser opens to approve the login. The session renews itself.",
  "settings.connectClients.skillLoginStep": "2. Log in",
  "settings.connectClients.skillNeedsBun": "Needs Bun.",
  "settings.connectClients.skillOtherAgentsHint":
    "The installer asks which agents to add the skill to.",
  "settings.connectClients.skillTitle": "Connect your agent",
  "settings.connectForms.apiKeyField": "API Key",
  "settings.connectForms.apiKeyRequired": "API key is required",
  "settings.connectForms.baseUrlField": "Base URL",
  "settings.connectForms.baseUrlPlaceholder": "http://localhost:4000/v1",
  "settings.connectForms.baseUrlRequired": "Base URL is required",
  "settings.connectForms.cancel": "Cancel",
  "settings.connectForms.connectionSavedSuccess":
    "Connection saved successfully",
  "settings.connectForms.defaultKeyLabel": "Personal key",
  "settings.connectForms.failedSaveConnection":
    "Failed to save connection: {error}",
  "settings.connectForms.failedSaveKey": "Failed to save key: {error}",
  "settings.connectForms.hideApiKey": "Hide API key",
  "settings.connectForms.keySavedSuccess": "Key saved successfully",
  "settings.connectForms.labelField": "Label",
  "settings.connectForms.labelPlaceholder": "e.g. Personal key",
  "settings.connectForms.labelPlaceholderOpenAiCompatible":
    "e.g. My OpenAI-compatible server",
  "settings.connectForms.labelPlaceholderPreset":
    "e.g. {name} prod, {name} dev",
  "settings.connectForms.optional": "optional",
  "settings.connectForms.recommended": "recommended",
  "settings.connectForms.saveConnection": "Save Connection",
  "settings.connectForms.saveKey": "Save Key",
  "settings.connectForms.saving": "Saving...",
  "settings.connectForms.showApiKey": "Show API key",
  "settings.connectProviderDialog.backButton": "Back",
  "settings.connectProviderDialog.backButtonLabel": "Back",
  "settings.connectProviderDialog.connectionTimedOutMessage":
    "Connection timed out",
  "settings.connectProviderDialog.defaultProviderName": "Provider",
  "settings.connectProviderDialog.defaultTitle": "Add API key",
  "settings.connectProviderDialog.oauthFailedMessage":
    "OAuth connection failed: {error}",
  "settings.connectProviderDialog.oauthPendingMessage":
    "Authorize the connection in the popup window. This dialog will close once authorization completes.",
  "settings.connectProviderDialog.oauthSuccessMessage":
    "{provider} connected successfully",
  "settings.connectProviderDialog.provisionPendingMessage": "Connecting…",
  "settings.connectProviderDialog.provisionSuccessMessage":
    "{provider} connected successfully",
  "settings.connectProviderDialog.retryButton": "Retry",
  "settings.connectProviderDialog.securityCheckFailedMessage":
    "Security check failed: State token mismatch",
  "settings.connectProviderDialog.startOAuthFailedMessage":
    "Failed to start OAuth: {error}",
  "settings.agentTools.chatHarnessCodexTitle":
    "Use Codex for new sandbox chats",
  "settings.agentTools.chatHarnessCodexDescription":
    "New chats run with Codex for members who link their ChatGPT subscription in AI Providers, or for everyone when a Responses API provider is connected. With this off, members who link ChatGPT and no Claude or Copilot plan still get Codex. Other chats use Claude Code. Existing chats keep their runtime.",
  "settings.codexSubscription.connect": "Link",
  "settings.codexSubscription.connected": "ChatGPT subscription linked",
  "settings.codexSubscription.disconnect": "Disconnect",
  "settings.codexSubscription.disconnected": "ChatGPT subscription unlinked",
  "settings.codexSubscription.howTo":
    "Run this command locally, sign in with ChatGPT, then paste the contents of ~/.codex/auth.json:",
  "settings.codexSubscription.title": "ChatGPT for Codex",
  "settings.codexSubscription.tokenPlaceholder":
    "Paste the contents of auth.json",
  "settings.claudeSubscription.connect": "Link",
  "settings.claudeSubscription.connected": "Claude subscription linked",
  "settings.claudeSubscription.disconnect": "Disconnect",
  "settings.claudeSubscription.disconnected": "Claude subscription unlinked",
  "settings.claudeSubscription.howTo":
    "Generate a token on your own machine with",
  "settings.claudeSubscription.title": "Claude Pro or Max",
  "settings.claudeSubscription.tokenPlaceholder": "Paste your token",
  "settings.githubCopilot.connect": "Link",
  "settings.githubCopilot.connected": "GitHub Copilot linked",
  "settings.githubCopilot.disconnect": "Disconnect",
  "settings.githubCopilot.disconnected": "GitHub Copilot unlinked",
  "settings.githubCopilot.howTo":
    "Create a fine-grained GitHub token with the Copilot Requests permission",
  "settings.githubCopilot.sharedBy":
    "You're using the organization's GitHub Copilot plan, shared by {name}.",
  "settings.githubCopilot.ownPlanUsed":
    "Your runs use your own plan. {name}'s shared plan only covers members who haven't linked one.",
  "settings.githubCopilot.shareTitle": "Share with org",
  "settings.githubCopilot.shareDescription":
    "Sharing only applies to members of this organization who haven't linked their own GitHub Copilot plan.",
  "settings.githubCopilot.shareTaken":
    "{name} already shares a plan. To share yours, ask {name} to stop sharing first.",
  "settings.githubCopilot.title": "GitHub Copilot",
  "settings.githubCopilot.tokenPlaceholder": "Paste your github_pat_… token",
  "settings.ownAccounts.more": "More actions",
  "settings.providerKeyRow.edit": "Edit",
  "settings.ownAccounts.title": "Your own accounts",
  "settings.ownAccounts.cancel": "Cancel",
  "settings.ownAccounts.addApiKey": "Add API key",
  "settings.ownAccounts.linked": "Linked",
  "settings.ownAccounts.expired": "Expired",
  "settings.decoCreditsHero.add": "Add",
  "settings.decoCreditsHero.addCredits": "Add credits",
  "settings.decoCreditsHero.amountPlaceholder": "50",
  "settings.decoCreditsHero.availableBalance": "Available credit balance",
  "settings.decoCreditsHero.cancel": "Cancel",
  "settings.decoCreditsHero.cancelButton": "Cancel",
  "settings.decoCreditsHero.custom": "Custom",
  "settings.decoCreditsHero.decoAiGatewayAlt": "Deco AI Gateway",
  "settings.decoCreditsHero.disconnect": "Disconnect",
  "settings.decoCreditsHero.disconnectButton": "Disconnect",
  "settings.decoCreditsHero.disconnectDescription":
    "This will remove the Deco AI Gateway from this workspace. Your credit balance is preserved and will be available if you reconnect.",
  "settings.decoCreditsHero.disconnectError": "Failed to disconnect: {message}",
  "settings.decoCreditsHero.disconnectSuccess": "Deco AI Gateway disconnected",
  "settings.decoCreditsHero.disconnectTitle": "Disconnect Deco AI Gateway",
  "settings.decoCreditsHero.refreshBalance": "Refresh balance",
  "settings.decoCreditsHero.title": "Deco AI Gateway",
  "settings.planUsage.title": "Plan",
  "settings.planUsage.loadFailed": "Couldn't read this organization's plan.",
  "settings.planUsage.retry": "Retry",
  "settings.planUsage.aiUsage": "AI usage",
  "settings.planUsage.usageUnavailable": "Unavailable",
  "settings.planUsage.used": "used",
  "settings.plans.perMonth": "/ month",
  "settings.planUsage.periodHint":
    "Resets at the start of each billing period.",
  "settings.planUsage.noAiIncluded": "No AI usage included.",
  "settings.planUsage.included": "Included in plan",
  "settings.planUsage.credits": "Added credits",
  "settings.planUsage.creditsInUse": "In use",
  "settings.planUsage.manageBilling": "Manage billing",
  "settings.planUsage.portalFailed": "Couldn't open billing: {message}",
  "settings.planUsage.subscribe": "Subscribe",
  "settings.planUsage.changePlan": "Change plan",
  "settings.planUsage.changeFailed": "Couldn't change plan: {message}",
  "settings.planUsage.feature.cms": "CMS",
  "settings.planUsage.feature.chat": "Superagent chat",
  "settings.planUsage.feature.monitoring": "Site analytics",
  "settings.planUsage.feature.kanban": "Agentic Kanban",
  "settings.planUsage.feature.model_choice": "Choose your model",
  "settings.planUsage.feature.credits": "Extra credits",
  "settings.planUsage.feature.diagnostic": "Deco Score",
  "settings.planUsage.feature.diagnostic_enriched": "Enriched Deco Score",
  "settings.plans.title": "Plans",
  "settings.plans.loadFailed": "Couldn't load the plans.",
  "settings.plans.currentPlan": "Current plan",
  "settings.plans.firstMonthFree": "1st month free",
  "settings.plans.startTrial": "Start free trial",
  "settings.plans.custom.name": "Custom",
  "settings.plans.custom.description":
    "For large teams with their own contract",
  "settings.plans.custom.cta": "Talk to us",
  "settings.plans.managed": "Your plan: {plan}. Contact us to change it.",
  "settings.plans.invoice.cta": "Add to my invoice",
  "settings.plans.invoice.hint": "Starts today · billed on your deco invoice",
  "settings.plans.invoice.payByCard": "Pay by card instead",
  "settings.plans.invoice.trialByCard": "Or try it free by card",
  "settings.plans.invoice.title": "Add {plan} to your invoice?",
  "settings.plans.invoice.confirm":
    "{plan} starts now and goes on your next deco invoice. No card needed.",
  "settings.plans.invoice.confirmPrice":
    "{plan} starts now, and {price} a month goes on your next deco invoice. No card needed.",
  "settings.plans.invoice.cancel": "Cancel",
  "settings.plans.invoice.switch": "Add {plan}",
  "settings.plans.invoice.added": "{plan} is on. It goes on your next invoice.",
  "settings.plans.invoice.current": "Billed on your deco invoice",
  "settings.plans.invoice.changeByContact":
    "Your plan is on your invoice, so deco makes this change.",
  "settings.paywall.bullets.kanban.1":
    "Agents that do the work and move the cards",
  "settings.paywall.bullets.kanban.2": "A board the whole team shares",
  "settings.paywall.bullets.kanban.3": "Columns, tags and priorities",
  "settings.paywall.bullets.allowance.1": "A monthly allowance that resets",
  "settings.paywall.bullets.allowance.2": "Top up with extra credits any time",
  "settings.paywall.bullets.allowance.3": "Your message stays in the composer",
  "settings.paywall.bullets.cms.1": "Edit content and layout",
  "settings.paywall.bullets.cms.2": "Live preview as you go",
  "settings.paywall.bullets.cms.3": "Publish when it looks right",
  "settings.paywall.bullets.monitoring.1": "Pageviews, visitors and sources",
  "settings.paywall.bullets.monitoring.2": "Cache hit rate, latency and errors",
  "settings.paywall.bullets.monitoring.3": "Traffic by country and device",
  "settings.paywall.upgradeTitle": "{feature} comes with {plan}",
  "settings.paywall.upgradeDescription":
    "Unlocks it for everyone in the organization.",
  "settings.paywall.description":
    "This organization's plan doesn't include {feature}. Change the plan to unlock it for everyone in the org.",
  "settings.paywall.seePlans": "See plans",
  "settings.paywall.dismiss": "Not now",
  // Shown when the SERVER refuses, which is what happens in every window the
  // client's gate fails open — first paint, an org switch, a cross-pod skew
  // right after an upgrade. Without these the refusal arrived as a generic
  // error, indistinguishable from a bug.
  "settings.paywall.serverRefusedFeature":
    "Your plan does not include this. Ask an owner to upgrade, or see plans.",
  "settings.paywall.serverRefusedBudget":
    "This organization has used its monthly AI allowance. Chat and tasks pause until you upgrade or top up.",

  "settings.decoCreditsHero.topUpFailed": "Top-up failed: {message}",
  "settings.deleteOrganizationSection.cancel": "Cancel",
  "settings.deleteOrganizationSection.dangerZone": "Danger zone",
  "settings.deleteOrganizationSection.deleteButton": "Delete",
  "settings.deleteOrganizationSection.deleteOrganizationAction":
    "Delete organization",
  "settings.deleteOrganizationSection.deleteOrganizationDescription":
    "Permanently delete this organization and all of its data.",
  "settings.deleteOrganizationSection.deleteOrganizationQuestion":
    "Delete organization?",
  "settings.deleteOrganizationSection.deleteOrganizationTitle":
    "Delete organization",
  "settings.deleteOrganizationSection.deleteWarning":
    "This will permanently delete all data associated with {organizationName}. This action cannot be undone.",
  "settings.deleteOrganizationSection.deleting": "Deleting…",
  "settings.deleteOrganizationSection.failedToDeleteOrganization":
    "Failed to delete organization",
  "settings.deleteOrganizationSection.organizationDeleted":
    "Organization deleted",
  "settings.deleteOrganizationSection.typeToConfirm":
    "Type {organizationName} to confirm:",
  "settings.domainSettings.addDnsRecordInstruction":
    "Add the DNS record below, then verify.",
  "settings.domainSettings.addDomain": "Add domain",
  "settings.domainSettings.adding": "Adding…",
  "settings.domainSettings.copied": "Copied",
  "settings.domainSettings.dnsInstructions":
    "Add this TXT record at your DNS provider, then click Verify:",
  "settings.domainSettings.domainAdded": "Domain added",
  "settings.domainSettings.domainPlaceholder": "acme.com",
  "settings.domainSettings.domainRemoved": "Domain removed",
  "settings.domainSettings.domainVerified": "Domain verified",
  "settings.domainSettings.emailDomains": "Email domains",
  "settings.domainSettings.emailDomainsDescription":
    "Let people with a matching email domain discover and join this organization.",
  "settings.domainSettings.failedAddDomain": "Failed to add domain",
  "settings.domainSettings.failedRemove": "Failed to remove",
  "settings.domainSettings.failedUpdate": "Failed to update",
  "settings.domainSettings.failedVerify": "Failed to verify",
  "settings.domainSettings.joinMode": "Join mode",
  "settings.domainSettings.joinModeHelpOff":
    "Not discoverable — no one can find or join through this domain.",
  "settings.domainSettings.joinModeHelpRequest":
    "People with a verified @{domain} email can request to join; an admin approves.",
  "settings.domainSettings.joinModeOff": "Off",
  "settings.domainSettings.joinModeRequest": "Require approval",
  "settings.domainSettings.joinModeUpdated": "Join mode updated",
  "settings.domainSettings.pending": "Pending",
  "settings.domainSettings.remove": "Remove",
  "settings.domainSettings.txt": "TXT",
  "settings.domainSettings.txtRecordNotFound":
    "TXT record not found yet — DNS can take a few minutes.",
  "settings.domainSettings.value": "value",
  "settings.domainSettings.verified": "Verified",
  "settings.domainSettings.verify": "Verify",
  "settings.editProviderDialog.apiKey": "API key",
  "settings.editProviderDialog.apiKeyRequiredForBaseUrlChange":
    "Enter the API key again to confirm changing the base URL",
  "settings.editProviderDialog.baseUrl": "Base URL",
  "settings.editProviderDialog.baseUrlPlaceholder": "http://localhost:4000/v1",
  "settings.editProviderDialog.cancel": "Cancel",
  "settings.editProviderDialog.editTitle": "Edit {name}",
  "settings.editProviderDialog.failedToUpdate": "Failed to update: {error}",
  "settings.editProviderDialog.hideApiKey": "Hide API key",
  "settings.editProviderDialog.label": "Label",
  "settings.editProviderDialog.labelPlaceholder": "e.g. Personal key",
  "settings.editProviderDialog.labelRequired": "Label is required",
  "settings.editProviderDialog.leaveBlankHint": "leave blank to keep current",
  "settings.editProviderDialog.providerUpdated": "Provider updated",
  "settings.editProviderDialog.save": "Save",
  "settings.editProviderDialog.saving": "Saving...",
  "settings.editProviderDialog.showApiKey": "Show API key",
  "settings.joinRequestsSection.approve": "Approve",
  "settings.joinRequestsSection.approveFailed": "Failed to approve",
  "settings.joinRequestsSection.approved": "Request approved",
  "settings.joinRequestsSection.deny": "Deny",
  "settings.joinRequestsSection.denied": "Request denied",
  "settings.joinRequestsSection.denyFailed": "Failed to deny",
  "settings.joinRequestsSection.description":
    "People who requested to join via a domain in approval mode.",
  "settings.joinRequestsSection.title": "Join requests",
  "settings.review.title": "Reviewers & merge",
  "settings.review.description":
    "The Reviewer runs on a task's pull request when its card reaches In Review.",
  "settings.review.reviewerTitle": "Reviewer",
  "settings.review.reviewerDescription":
    "Reviews the code with the repo's own review skills, fixes what it finds and tests the change on the deploy preview. An approval moves the card to QA; anything it can't settle comes back to you.",
  "settings.review.cheapReviewerModelTitle": "Run reviewers on a cheaper model",
  "settings.review.cheapReviewerModelDescription":
    "Uses a smaller model than the Super Agent. Cheaper, possibly less thorough.",
  "settings.review.autoMergeTitle": "Auto-merge",
  "settings.review.autoMergeDescription":
    "Merge the pull request when its card reaches Ready for Deployment, without waiting for Ship.",
  "settings.review.autoResolveConflictsTitle": "Auto-resolve merge conflicts",
  "settings.review.autoResolveConflictsDescription":
    "When a pull request in Ready for Deployment conflicts with its base, the Super Agent merges the base and pushes. Follows Auto-merge unless set here.",
  "settings.review.autoAssignReportTasksTitle":
    "Assign Deco Score tasks to the Super Agent",
  "settings.review.autoAssignReportTasksDescription":
    "Tasks created from the Deco Score go to the Super Agent instead of staying unassigned.",
  "settings.review.updateError": "Couldn't update the setting",
  "settings.taskPrompt.title": "System prompt",
  "settings.taskPrompt.fieldLabel": "Instructions",
  "settings.taskPrompt.placeholder":
    "e.g. Use pnpm, never npm. Never edit files under src/generated/.",
  "settings.taskPrompt.save": "Save",
  "settings.taskPrompt.saved": "System prompt saved",
  "settings.taskPrompt.failed": "Couldn't save the system prompt",
  "settings.taskPrompt.skillsLabel": "Skills on every column",
  "settings.agentTools.title": "Agent tools",
  "settings.agentTools.description":
    "What coding-agent runs can reach beyond their repository.",
  "settings.agentTools.orgMcpsTitle": "Give runs this org's MCP connections",
  "settings.agentTools.orgMcpsDescription":
    "The Super Agent and reviewers get every connected MCP. Tools load only when needed, so more connections don't crowd the context.",
  "settings.agentTools.orgMcpsPickTitle": "Connections runs can reach",
  "settings.agentTools.orgMcpsPickDescription":
    "Turn one off to keep it out of runs, for example an MCP for the tracker a run already reports to. New connections start on.",
  "settings.agentTools.orgMcpsPickAriaLabel": "Let runs reach {name}",
  "settings.agentTools.orgMcpsPickEmpty":
    "This organization has no MCP connections yet",
  "settings.agentTools.orgMcpsPickFailed":
    "Could not save which connections runs can reach",
  "settings.agentTools.orgMcpsPickLoadFailed": "Could not load MCP connections",
  "settings.agentTools.orgMcpsPickSearch": "Search connections\u2026",
  "settings.agentTools.orgMcpsPickEnableAll": "Enable all",
  "settings.agentTools.orgMcpsPickDisableAll": "Disable all",
  "settings.agentTools.orgMcpsPickNoMatch": "No connection matches that search",
  "settings.agentTools.orgMcpsPickSave": "Save",
  "settings.agentTools.orgMcpsPickSaving": "Saving\u2026",
  "settings.agentTools.orgMcpsPickDiscard": "Discard",
  "settings.agentTools.orgMcpsPickSaved":
    "Saved which connections runs can reach",
  "settings.agentTools.chatRuntimeSection": "Chats",
  "settings.orgRoleDetail.addMember": "Add Member",
  "settings.orgRoleDetail.addMembersToGrantPermissions":
    "Add members to grant them the configured permissions.",
  "settings.orgRoleDetail.addMembersToRole": "Add Members to Role",
  "settings.orgRoleDetail.addWithCount": "Add ({count})",
  "settings.orgRoleDetail.added": "Added",
  "settings.orgRoleDetail.allConnections": "All connections",
  "settings.orgRoleDetail.allConnectionsDescription":
    "Every tool on every connection, including ones added later. Uncheck a connection to leave it out.",
  "settings.orgRoleDetail.allModels": "All models",
  "settings.orgRoleDetail.allOrgPermissions": "All organization permissions",
  "settings.orgRoleDetail.allProjects": "All projects",
  "settings.orgRoleDetail.allProjectsDescription":
    "This role can access every project, including ones created later. Uncheck a project to hide it from this role, or turn off to pick specific projects.",
  "settings.orgRoleDetail.builtinRolePermissionsCannotBeChanged":
    "Built-in role permissions cannot be changed",
  "settings.orgRoleDetail.cancel": "Cancel",
  "settings.orgRoleDetail.createRole": "Create role",
  "settings.orgRoleDetail.enabledCount": "{enabledCount}/{total} enabled",
  "settings.orgRoleDetail.excluded": "Excluded",
  "settings.orgRoleDetail.excludedTools": "Excluded tools",
  "settings.orgRoleDetail.excludedToolsDescription":
    "Denied to this role even where a grant covers them: {tools}",
  "settings.orgRoleDetail.failedToSaveRole": "Failed to save role",
  "settings.orgRoleDetail.general": "General",
  "settings.orgRoleDetail.grantFullAccessToAllFeaturesBelow":
    "Grant full access to all features below",
  "settings.orgRoleDetail.loadingModels": "Loading models...",
  "settings.orgRoleDetail.mcpPermissions": "MCP Permissions",
  "settings.orgRoleDetail.members": "Members",
  "settings.orgRoleDetail.membersUpdatedSuccessfully":
    "Members updated successfully!",
  "settings.orgRoleDetail.models": "Models",
  "settings.orgRoleDetail.noLlmConnectionsConfigured":
    "No LLM connections configured",
  "settings.orgRoleDetail.noMembers": "No members",
  "settings.orgRoleDetail.noMembersAvailable": "No members available",
  "settings.orgRoleDetail.noMembersFound": "No members found",
  "settings.orgRoleDetail.noMembersMatch": 'No members match "{searchQuery}"',
  "settings.orgRoleDetail.noPermissionsMatch":
    'No permissions match "{searchQuery}"',
  "settings.orgRoleDetail.noProjectsAvailable": "No projects available",
  "settings.orgRoleDetail.noProjectsMatch": 'No projects match "{searchQuery}"',
  "settings.orgRoleDetail.organizationPermissions": "Organization Permissions",
  "settings.orgRoleDetail.owner": "Owner",
  "settings.orgRoleDetail.ownerMembershipCannotBeChanged":
    "Owner membership cannot be changed",
  "settings.orgRoleDetail.projects": "Projects",
  "settings.orgRoleDetail.removeMember": "Remove {name} from role",
  "settings.orgRoleDetail.roleCreatedSuccessfully":
    "Role created successfully!",
  "settings.orgRoleDetail.roleName": "Role name",
  "settings.orgRoleDetail.removedUnknownTools":
    "Removed tools Studio no longer has: {tools}",
  "settings.orgRoleDetail.roleNameIsRequired": "Role name is required",
  "settings.orgRoleDetail.roleUpdatedSuccessfully":
    "Role updated successfully!",
  "settings.orgRoleDetail.saveChanges": "Save Changes",
  "settings.orgRoleDetail.saving": "Saving...",
  "settings.orgRoleDetail.searchMcpServers": "Search MCP servers...",
  "settings.orgRoleDetail.searchMembers": "Search members...",
  "settings.orgRoleDetail.searchModels": "Search models...",
  "settings.orgRoleDetail.searchPermissions": "Search permissions...",
  "settings.orgRoleDetail.searchProjects": "Search projects...",
  "settings.orgRoleDetail.selectMembersToAddToThisRole":
    "Select members to add to this role.",
  "settings.orgRoleDetail.showMore": "Show more ({remaining} remaining)",
  "settings.orgRoleDetail.somethingWentWrong": "Something went wrong",
  "settings.orgRoleDetail.unknown": "Unknown",
  "settings.orgRoleDetail.userIsDefaultRoleMessage":
    "User is the default role — members can't be removed from it; assign another role to change their access",
  "settings.orgSso.cancelButton": "Cancel",
  "settings.orgSso.clientIdLabel": "Client ID",
  "settings.orgSso.clientIdPlaceholder": "your-client-id",
  "settings.orgSso.clientSecretEditDescription": "Leave empty to keep current",
  "settings.orgSso.clientSecretLabel": "Client secret",
  "settings.orgSso.clientSecretPlaceholder": "your-client-secret",
  "settings.orgSso.clientSecretRequiredError":
    "Client secret is required for the first setup",
  "settings.orgSso.configurationRemovedSuccess": "SSO configuration removed",
  "settings.orgSso.configurationSavedSuccess": "SSO configuration saved",
  "settings.orgSso.configureSsoButton": "Configure SSO",
  "settings.orgSso.discoveryEndpointDescription":
    "Optional. Detected from the issuer when empty.",
  "settings.orgSso.discoveryEndpointLabel": "Discovery endpoint",
  "settings.orgSso.discoveryEndpointPlaceholder": "Auto-detected from issuer",
  "settings.orgSso.domainLabel": "Domain",
  "settings.orgSso.editConfigButton": "Edit configuration",
  "settings.orgSso.emailDomainDescription":
    "The email domain this provider covers.",
  "settings.orgSso.emailDomainLabel": "Email domain",
  "settings.orgSso.emailDomainPlaceholder": "company.com",
  "settings.orgSso.enforceSsoDescription":
    "Require all members to authenticate via SSO",
  "settings.orgSso.enforceSsoLabel": "Enforce SSO",
  "settings.orgSso.enforcementDisabledSuccess": "SSO enforcement disabled",
  "settings.orgSso.enforcementEnabledSuccess": "SSO enforcement enabled",
  "settings.orgSso.issuerUrlDescription":
    "Your identity provider's OIDC issuer URL.",
  "settings.orgSso.issuerUrlLabel": "Issuer URL",
  "settings.orgSso.issuerUrlPlaceholder":
    "https://login.microsoftonline.com/{tenant}/v2.0",
  "settings.orgSso.loading": "Loading...",
  "settings.orgSso.providerLabel": "Provider",
  "settings.orgSso.removeButton": "Remove",
  "settings.orgSso.removeConfirmation":
    "Are you sure you want to remove SSO configuration?",
  "settings.orgSso.removeSsoConfigError": "Failed to remove SSO config",
  "settings.orgSso.requiredFieldsError":
    "Issuer, Client ID, and Domain are required",
  "settings.orgSso.saveSsoConfigError": "Failed to save SSO config",
  "settings.orgSso.savingButton": "Saving...",
  "settings.orgSso.scopesLabel": "Scopes",
  "settings.orgSso.scopesPlaceholder": "openid email profile",
  "settings.orgSso.sectionTitle": "Single sign-on",
  "settings.orgSso.securityTitle": "Security",
  "settings.orgSso.testSsoButton": "Test SSO",
  "settings.orgSso.toggleEnforcementError": "Failed to toggle SSO enforcement",
  "settings.orgSso.updateButton": "Update",
  "settings.organizationForm.failedToReadImage": "Failed to read image",
  "settings.organizationForm.failedToUpdateOrg":
    "Failed to update organization",
  "settings.organizationForm.imageTooLarge": "Image must be smaller than 2MB",
  "settings.organizationForm.logoDescription": "256×256px recommended.",
  "settings.organizationForm.logoTitle": "Logo",
  "settings.organizationForm.namePlaceholder": "Organization name",
  "settings.organizationForm.nameRequired": "Name is required",
  "settings.organizationForm.nameTitle": "Name",
  "settings.organizationForm.nameTooLong": "Name is too long",
  "settings.organizationForm.updateSuccess":
    "Organization updated successfully",
  "settings.organizationForm.uploadLogoLabel": "Upload organization logo",
  "settings.organizationForm.urlDescription":
    "Used in links and API integrations, so it can't be changed.",
  "settings.organizationForm.urlTitle": "URL",
  "settings.providerKeyRow.addedTimeAgo": "{label} · added {time} ago",
  "settings.providerKeyRow.cancel": "Cancel",
  "settings.providerKeyRow.claudeCode": "Claude Code",
  "settings.providerKeyRow.codex": "Codex",
  "settings.providerKeyRow.delete": "Delete",
  "settings.providerKeyRow.deleteApiKey": "Delete API key",
  "settings.providerKeyRow.failedToDeleteKey": "Failed to delete key: {error}",
  "settings.providerKeyRow.keyDeleted": "Key deleted",
  "settings.roles.allConnections": "All connections",
  "settings.roles.basicAccess": "Basic access",
  "settings.roles.builtIn": "Built-in",
  "settings.roles.cancel": "Cancel",
  "settings.roles.columnMembers": "Members",
  "settings.roles.columnPermissions": "Permissions",
  "settings.roles.columnRole": "Role",
  "settings.roles.columnType": "Type",
  "settings.roles.connectionCount": "{count} connection(s)",
  "settings.permissionRequests.tab": "Permission requests",
  "settings.permissionRequests.title": "Waiting for you",
  "settings.permissionRequests.description":
    "Ask for permissions you don't have and send the link to someone who has them. Agents make the same requests and send you links like these.",
  "settings.permissionRequests.new": "New request",
  "settings.permissionRequests.waitingTitle": "Nothing waiting for you",
  "settings.permissionRequests.waitingEmpty":
    "Requests you can approve show up here.",
  "settings.permissionRequests.mineTitle": "Your requests",
  "settings.permissionRequests.mineEmpty":
    "You haven't asked for anything yet.",
  "settings.permissionRequests.rowTitle": "{count} permissions",
  "settings.permissionRequests.rowTitleOne": "1 permission",
  "settings.permissionRequests.rowTitleFromOne": "{name} asks for 1 permission",
  "settings.permissionRequests.rowTitleFrom":
    "{name} asks for {count} permissions",
  "settings.permissionRequests.badgeTemporary": "Temporary · {duration}",
  "settings.permissionRequests.badgeRole": "Role {role} · permanent",
  "settings.permissionRequests.durationMinutes": "{count} minutes",
  "settings.permissionRequests.filter.all": "All",
  "settings.permissionRequests.filter.temporary_grant": "Temporary access",
  "settings.permissionRequests.filter.role_grant": "Role changes",
  "settings.permissionRequests.open": "Open",
  "settings.permissionRequests.newTitle": "Ask for permissions",
  "settings.permissionRequests.newDescription":
    "Pick what you need and say why. You'll get a link to send to someone who has these permissions.",
  "settings.permissionRequests.kindLabel": "What you're asking for",
  "settings.permissionRequests.kind.temporary_grant": "Temporary access",
  "settings.permissionRequests.kind.role_grant": "Add to my role",
  "settings.permissionRequests.kindHint.temporary_grant":
    "A key with just these permissions, for a limited time. You take it once.",
  "settings.permissionRequests.kindHint.role_grant":
    "Adds them to your custom role for good. An owner or admin approves.",
  "settings.permissionRequests.toolsLabel": "Permissions",
  "settings.permissionRequests.reasonLabel": "Why",
  "settings.permissionRequests.reasonPlaceholder":
    "What you'll do with it, so the approver can decide.",
  "settings.permissionRequests.durationLabel": "For how long",
  "settings.permissionRequests.duration.30": "30 minutes",
  "settings.permissionRequests.duration.60": "1 hour",
  "settings.permissionRequests.duration.1440": "1 day",
  "settings.permissionRequests.duration.10080": "7 days",
  "settings.permissionRequests.create": "Create link",
  "settings.permissionRequests.creating": "Creating…",
  "settings.permissionRequests.cancel": "Cancel",
  "settings.permissionRequests.done": "Done",
  "settings.permissionRequests.linkReady":
    "Send this link to someone who has these permissions. It works for 7 days.",
  "settings.permissionRequests.linkLabel": "Request link",
  "settings.permissionRequests.status.pending": "Pending",
  "settings.permissionRequests.status.approved": "Approved",
  "settings.permissionRequests.status.denied": "Denied",
  "settings.permissionRequests.status.expired": "Expired",
  "settings.roles.createRole": "New role",
  "settings.roles.createRoleGetStarted": "Create a role to get started.",
  "settings.roles.custom": "Custom",
  "settings.roles.delete": "Delete",
  "settings.roles.deleteRoleConfirm":
    'Are you sure you want to delete the "{role}" role? This action cannot be undone.',
  "settings.roles.deleteRoleTitle": "Delete Role",
  "settings.roles.deletedSuccessfully": "Role deleted successfully!",
  "settings.roles.failedToLoad": "Failed to load roles",
  "settings.roles.fullAccess": "Full access",
  "settings.roles.fullOrgAccess": "Full org access",
  "settings.roles.noPermissions": "No permissions",
  "settings.roles.noRoles": "No roles",
  "settings.roles.noRolesFound": "No roles found",
  "settings.roles.noRolesMatchSearch": 'No roles match "{search}"',
  "settings.roles.orgPermsCount": "{count} org perm(s)",
  "settings.roles.pageTitle": "Roles",
  "settings.roles.roleAdmin": "Admin",
  "settings.roles.roleOwner": "Owner",
  "settings.roles.roleUser": "User",
  "settings.roles.searchPlaceholder": "Search roles...",
  "settings.apiKeys.accessLabel": "Access",
  "settings.apiKeys.accessReadOnly": "Read only",
  "settings.apiKeys.accessReadOnlyDescription":
    "The {count} Studio tools that never change data. Tools added later stay out.",
  "settings.apiKeys.accessCustom": "Choose tools",
  "settings.apiKeys.accessCustomDescription":
    "Only the Studio and connection tools you pick. Tools added later stay out.",
  "settings.apiKeys.accessFull": "Full access",
  "settings.apiKeys.accessFullDescription":
    "Every tool, including ones that delete data and ones added later.",
  "settings.apiKeys.expired": "Expired",
  "settings.apiKeys.expiredOn": "Expired {date}",
  "settings.apiKeys.expiresOn": "Expires {date}",
  "settings.apiKeys.expiryDays": "{days} days",
  "settings.apiKeys.expiryLabel": "Expires after",
  "settings.apiKeys.expiryNever": "Never",
  "settings.apiKeys.expiryYear": "1 year",
  "settings.apiKeys.neverExpires": "Never expires",
  "settings.apiKeys.readOnlyBadge": "Read only",
  "settings.apiKeys.toolCount": "{count} tools",
  "settings.apiKeys.studioTools": "Studio",
  "settings.apiKeys.toolsGroupCount": "{count}/{total}",
  "settings.apiKeys.toolsNone": "No tools",
  "settings.apiKeys.toolsSelectGroup": "Select every tool in {name}",
  "settings.apiKeys.toolsSelected": "{count} selected",
  "settings.apiKeys.toolsLoadFailed":
    "Couldn't load the tool list. Close and try again.",
  "settings.apiKeys.toolsSearch": "Search tools…",
  "settings.apiKeys.cancelButton": "Cancel",
  "settings.apiKeys.copied": "Copied to clipboard",
  "settings.apiKeys.copyKey": "Copy key",
  "settings.apiKeys.createButton": "Create key",
  "settings.apiKeys.createdAt": "Created {date}",
  "settings.apiKeys.createdDescription":
    "Copy this key now — it won't be shown again.",
  "settings.apiKeys.createdTitle": "API key created",
  "settings.apiKeys.creatingButton": "Creating…",
  "settings.apiKeys.deleteDescription":
    "Any application using this key will immediately lose access. This cannot be undone.",
  "settings.apiKeys.deleteKey": "Delete key",
  "settings.apiKeys.deleteTitle": 'Delete "{name}"?',
  "settings.apiKeys.done": "Done",
  "settings.apiKeys.emptyDescription":
    "Create a key to authenticate external applications with this organization.",
  "settings.apiKeys.emptyTitle": "No API keys yet",
  "settings.apiKeys.failedToCreateKey": "Failed to create API key",
  "settings.apiKeys.failedToDeleteKey": "Failed to delete API key",
  "settings.apiKeys.failedToLoadError": "Failed to load API keys: {error}",
  "settings.apiKeys.keyDeleted": 'API key "{name}" deleted',
  "settings.apiKeys.loading": "Loading API keys…",
  "settings.apiKeys.nameLabel": "Name",
  "settings.apiKeys.namePlaceholder": "My integration",
  "settings.apiKeys.newKey": "New key",
  "settings.apiKeys.newKeyDescription":
    "Give the key only the tools it needs. Whoever holds the key can use them, even if it leaks.",
  "settings.apiKeys.newKeyTitle": "New API key",
  "settings.apiKeys.sectionDescription":
    "For scripts and clients that can't sign in through a browser.",
  "settings.apiKeys.sectionTitle": "API keys",
  "settings.secrets.cancelButton": "Cancel",
  "settings.secrets.createButton": "Create secret",
  "settings.secrets.creatingButton": "Creating…",
  "settings.secrets.deleteButton": "Delete secret",
  "settings.secrets.deleteDescription":
    "Anything that still uses this secret by name will stop receiving its value. This can't be undone.",
  "settings.secrets.deleteTitle": 'Delete "{name}"?',
  "settings.secrets.descriptionLabel": "Description (optional)",
  "settings.secrets.descriptionPlaceholder": "What is this secret used for?",
  "settings.secrets.emptyDescription":
    "Store API keys, tokens, and other sensitive values. Values are encrypted at rest and never returned over the API.",
  "settings.secrets.emptyTitle": "No secrets yet",
  "settings.secrets.failedToCreateSecret": "Failed to create secret",
  "settings.secrets.failedToDeleteSecret": "Failed to delete secret",
  "settings.secrets.failedToLoadError": "Failed to load secrets: {error}",
  "settings.secrets.nameHelp":
    "Letters, digits, underscore, dot, hyphen. Case-insensitive within its scope.",
  "settings.secrets.nameLabel": "Name",
  "settings.secrets.namePlaceholder": "STRIPE_API_KEY",
  "settings.secrets.newSecret": "New secret",
  "settings.secrets.newSecretDescription":
    "Stored encrypted in the credential vault. Choose who can read it.",
  "settings.secrets.newSecretTitle": "New secret",
  "settings.secrets.scopeLabel": "Scope",
  "settings.secrets.scopeOrganization": "Organization",
  "settings.secrets.scopeOrganizationDescription":
    "Organization — visible to all members",
  "settings.secrets.scopePrivate": "Private",
  "settings.secrets.scopePrivateDescription": "Private — only visible to me",
  "settings.secrets.secretCreated": 'Secret "{name}" created',
  "settings.secrets.secretDeleted": 'Secret "{name}" deleted',
  "settings.secrets.secretsCountSingular": "{count} secret stored",
  "settings.secrets.secretsCountPlural": "{count} secrets stored",
  "settings.secrets.sectionOrganization": "Organization",
  "settings.secrets.sectionPrivate": "Private to me",
  "settings.secrets.valueLabel": "Value",
  "settings.simpleModeSection.defaultBadge": "Default",
  "settings.simpleModeSection.defaultModels": "Default models",
  "settings.simpleModeSection.description":
    "Models marked Default are the recommended picks and change when the recommendation does. Pick a model to keep it.",
  "settings.simpleModeSection.failedToSave": "Failed to save: {error}",
  "settings.simpleModeSection.notAvailableWithCurrentProvider":
    "Not available with current provider",
  "settings.simpleModeSection.pickModel": "Pick model",
  "settings.simpleModeSection.saved": "Saved",
  "settings.simpleModeSection.saving": "Saving…",
  "settings.simpleModeSection.tierDeepResearch": "Deep research",
  "settings.simpleModeSection.tierFast": "Fast",
  "settings.simpleModeSection.tierImage": "Image",
  "settings.simpleModeSection.tierSmart": "Smart",
  "settings.simpleModeSection.tierThinking": "Thinking",
  "settings.simpleModeSection.tierWebSearch": "Web search",
  "settings.simpleModeSection.useDefault": "Use default",
  "settings.aiProviders.groupChat": "Chat and tasks",
  "settings.aiProviders.groupMedia": "Images and web search only",
  "settings.aiProviders.customOpenAiCompatible": "Custom OpenAI-compatible",
  "settings.aiProviders.customOpenAiDescription":
    "Bring your own model server (advanced)",

  "settings.infraBilling.noSites":
    "This organization doesn't own any deco.cx site yet.",
  "settings.infraBilling.siteLabel": "Sites",
  "settings.infraBilling.pickASite": "Select at least one site.",
  "settings.infraBilling.tooManySites":
    "Showing the first {count} sites. Select specific sites to see the rest.",
  "settings.infraBilling.noTeam":
    "These sites aren't linked to a legacy billing team.",
  "settings.infraBilling.partialTeam":
    "This site's legacy team also bills sites outside this organization, so its plan and invoices aren't shown here.",
  "settings.infraBilling.billingUnavailable":
    "Plan and invoices are temporarily unavailable.",
  "settings.infraBilling.monthLabel": "Month",
  "settings.infraBilling.warehouseUnavailable":
    "Usage data couldn't be read, so the figures below are incomplete.",
  "settings.infraBilling.summaryTitle": "Summary",
  "settings.infraBilling.billingTitle": "Billing",
  "settings.infraBilling.openBalance": "Open balance",
  "settings.infraBilling.nextDue": "Next due date",
  "settings.infraBilling.nothingOpen": "Nothing due",
  "settings.infraBilling.overdueCount": "{count} overdue",
  "settings.infraBilling.showAllInvoices": "Show all {count} invoices",
  "settings.infraBilling.showFewerInvoices": "Show fewer",
  "settings.infraBilling.requestsDescriptionWithRatio":
    "CDN and shared infrastructure requests. {ratio} per pageview.",
  "settings.infraBilling.metricsTitle": "Metrics",
  "settings.infraBilling.currentPlan": "Current plan",
  "settings.infraBilling.nextBilling": "Next billing",
  "settings.infraBilling.manageButton": "Manage",
  "settings.infraBilling.portalError":
    "Couldn't open billing portal: {message}",
  "settings.infraBilling.plan.free": "Free",
  "settings.infraBilling.plan.pro": "Pro",
  "settings.infraBilling.plan.enterprise": "Enterprise",
  "settings.infraBilling.pageviews": "Pageviews",
  "settings.infraBilling.pageviewsDescription":
    "Pages served to visitors this month.",
  "settings.infraBilling.requests": "Requests",
  "settings.infraBilling.requestsDescription":
    "CDN and shared infrastructure requests.",
  "settings.infraBilling.dataTransfer": "Data transfer",
  "settings.infraBilling.dataTransferDescription":
    "Bandwidth served from the edge and the origin.",
  "settings.infraBilling.noInvoices": "No invoices issued for this team.",
  "settings.infraBilling.invoiceReference": "Reference",
  "settings.infraBilling.invoiceDue": "Due date",
  "settings.infraBilling.invoiceAmount": "Amount",
  "settings.infraBilling.invoiceStatus": "Status",
  "settings.infraBilling.invoiceDocuments": "Documents",
  "settings.infraBilling.invoiceNf": "Invoice",
  "settings.infraBilling.invoiceBankSlip": "Bank slip",
  "settings.infraBilling.invoiceBankTransfer": "Bank transfer",
  "settings.infraBilling.statusPaid": "Paid",
  "settings.infraBilling.statusOverdue": "Overdue",
  "settings.infraBilling.statusPending": "Pending",
  "settings.gitCredentials.title": "Git credentials",
  "settings.gitCredentials.description":
    "Tokens that let sandboxes pull private repos and dependencies, like submodules or private npm, go, pub or cargo packages. Pick a secret per host.",
  "settings.gitCredentials.addCredential": "Add credential",
  "settings.gitCredentials.cancel": "Cancel",
  "settings.gitCredentials.createNewSecret": "Create new secret",
  "settings.gitCredentials.createNewSecretAriaLabel": "Create new secret",
  "settings.gitCredentials.createNewSecretDescription":
    "Stored encrypted. The credential references the secret by id, and its value never leaves the server.",
  "settings.gitCredentials.createNewSecretTitle": "Create new secret",
  "settings.gitCredentials.descriptionLabel": "Description (optional)",
  "settings.gitCredentials.descriptionPlaceholder":
    "What is this token used for?",
  "settings.gitCredentials.failedToLoadSecrets": "Failed to load secrets",
  "settings.gitCredentials.failedToSave": "Failed to save git credentials",
  "settings.gitCredentials.failedToSaveSecret": "Failed to save",
  "settings.gitCredentials.hostAriaLabel": "Git credential {index} host",
  "settings.gitCredentials.hostInvalidMessage":
    "Bare hostname, e.g. github.com (no scheme or path).",
  "settings.gitCredentials.hostPlaceholder": "github.com",
  "settings.gitCredentials.maxReached":
    "You've reached the limit of {max} git credentials. Remove one to add another.",
  "settings.gitCredentials.nameLabel": "Name",
  "settings.gitCredentials.namePlaceholder": "GITHUB_DEPS_PAT",
  "settings.gitCredentials.nameHelperText":
    "Letters, digits, underscore, dot, hyphen.",
  "settings.gitCredentials.noSecretsYet":
    'No secrets yet. Use the "+" to create one.',
  "settings.gitCredentials.pickSecretPlaceholder": "Pick a secret…",
  "settings.gitCredentials.remove": "Remove",
  "settings.gitCredentials.removeAriaLabel": "Remove git credential",
  "settings.gitCredentials.saveSecret": "Save secret",
  "settings.gitCredentials.saving": "Saving…",
  "settings.gitCredentials.secretAriaLabel": "Git credential {index} secret",
  "settings.gitCredentials.scopeLabel": "Scope",
  "settings.gitCredentials.scopeOrganization":
    "Organization, visible to all members",
  "settings.gitCredentials.scopePrivate": "Private, only visible to me",
  "settings.gitCredentials.secretSaved": 'Saved secret "{name}"',
  "settings.gitCredentials.tokenExposureWarning":
    "The token is installed in the sandbox's git config for the session, so commands and agents running there can use it. Scope it to the repositories it needs.",
  "settings.gitCredentials.tokenLabel": "Personal access token",
  "settings.gitCredentials.tokenPlaceholder": "Paste your token",
} as const;
