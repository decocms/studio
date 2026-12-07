package config

import (
	"encoding/json"
	"regexp"
	"strings"
)

// SubmoduleCredential is a PAT for git remotes the main clone token can't reach
// (a different repo/org): private submodules, and the private `git:` package
// dependencies a package manager resolves. The daemon writes the token to a
// git-only credentials file and rewrites `git@<host>:` SSH URLs to HTTPS so it
// authenticates.
//
// ⚠️ SECURITY: Token is a credential. It never enters the process env bag the
// dev server sees, never appears in argv, and is redacted from every
// `/_sandbox/config` response (see routes.stripSubmoduleTokens). It IS written
// to a HOME-scoped git config that lives for the pod's lifetime, so in-pod code
// can read it — see setup.InstallGitCredentials for why that is the trade.
type SubmoduleCredential struct {
	Host  string `json:"host"`
	Token string `json:"token"`
}

type GitRepository struct {
	CloneUrl *string `json:"cloneUrl,omitempty"`
	Branch   *string `json:"branch,omitempty"`
	RepoName *string `json:"repoName,omitempty"`
	// Credentials for private submodules, keyed by host. Absent/empty means
	// submodules are fetched with only the ambient (no-credential) git config —
	// public submodules work, private ones on other hosts fail auth.
	SubmoduleCredentials []SubmoduleCredential `json:"submoduleCredentials,omitempty"`
}

type GitIdentity struct {
	UserName  *string `json:"userName,omitempty"`
	UserEmail *string `json:"userEmail,omitempty"`
}

type GitConfig struct {
	Repository *GitRepository `json:"repository,omitempty"`
	// Extra checkouts placed alongside the primary, one directory each, for an
	// org whose work spans repositories (a storefront and its checkout, say).
	// The primary stays the only one the dev server, the package-manager probe
	// and the preview are derived from — these are read-and-push checkouts, so
	// adding one cannot change what the sandbox serves.
	//
	// Replaced wholesale by a patch that carries the key, unlike Repository's
	// field-by-field merge: the set is the unit a caller means, and a
	// field-wise merge of a list has no sane answer for "which entry".
	Repositories []GitRepository `json:"repositories,omitempty"`
	Identity     *GitIdentity    `json:"identity,omitempty"`
}

type Operator struct {
	UserName  *string `json:"userName,omitempty"`
	UserEmail *string `json:"userEmail,omitempty"`
}

type PackageManagerConfig struct {
	Name *string `json:"name,omitempty"`
	Path *string `json:"path,omitempty"`
	// InstallCommand and DevCommand replace the package manager's own install
	// command and dev-script lookup, for a monorepo whose preview needs only one
	// workspace installed (or a different installer than the committed
	// lockfile's). Both run in the same directory as the defaults: Path, or the
	// repo root when Path is unset. An empty string means "no override"; Studio
	// sends "" to clear one, since an absent field keeps the current value.
	InstallCommand *string `json:"installCommand,omitempty"`
	DevCommand     *string `json:"devCommand,omitempty"`
}

type Application struct {
	PackageManager *PackageManagerConfig `json:"packageManager,omitempty"`
	Runtime        *string               `json:"runtime,omitempty"`
	Port           *float64              `json:"port,omitempty"`
	// Other apps of a monorepo, each served by its own dev server at a
	// `<handle>--<slug>` host. A pointer so a patch can clear the list.
	Apps *[]ExtraApp `json:"apps,omitempty"`
}

type ExtraApp struct {
	Path string `json:"path"`
}

type TenantConfig struct {
	Git      *GitConfig `json:"git,omitempty"`
	Operator *Operator  `json:"operator,omitempty"`
	// CloneOnly: prepare the checkout and stop — no dependency install, no dev
	// server. For a consumer that only needs the files (the sandbox-hosted
	// harness dispatch path), where an install is pure latency competing with
	// the run for the pod's CPU.
	//
	// It has to be explicit. Omitting `application` does NOT mean "no app":
	// `fillApplicationDefaults` deliberately autodetects a package manager from
	// the lockfile so a tenant who configured nothing still gets a dev server,
	// and that autodetect is what silently reinstated the install this flag
	// exists to skip.
	CloneOnly   *bool             `json:"cloneOnly,omitempty"`
	Application *Application      `json:"application,omitempty"`
	Env         map[string]string `json:"env,omitempty"`
	// Owning organization, stamped by Studio. Nothing in the boot path reads it;
	// it exists so artifacts that outlive the pod can record whose they are.
	//
	// Concretely: the golden dependency cache. A repo hash does not isolate two
	// organizations cloning the same URL (a public template), so a store shared
	// across nodes must key by org — otherwise one org's dependency tree can be
	// restored into another's sandbox. See setup.WriteGoldenMeta.
	OrgId string `json:"orgId,omitempty"`
}

// IsCloneOnly reports whether this sandbox should stop after the checkout.
func (c *TenantConfig) IsCloneOnly() bool {
	return c != nil && c.CloneOnly != nil && *c.CloneOnly
}

// Patch mirrors ConfigPatch: env values may be null (per-key delete).
type Patch struct {
	Git         *GitConfig
	Operator    *Operator
	CloneOnly   *bool
	Application *Application
	Env         map[string]*string
	HasEnv      bool
	// Pointer, not string: DeepMerge rebuilds TenantConfig field by field, so a
	// field absent from BOTH the patch and the merge is silently dropped on every
	// apply. Nil here means "not in this patch, keep current".
	OrgId *string
}

func ParsePatch(raw map[string]json.RawMessage) (*Patch, error) {
	p := &Patch{}
	if v, ok := raw["git"]; ok && !isNull(v) {
		if err := json.Unmarshal(v, &p.Git); err != nil {
			return nil, err
		}
	}
	if v, ok := raw["operator"]; ok && !isNull(v) {
		if err := json.Unmarshal(v, &p.Operator); err != nil {
			return nil, err
		}
	}
	if v, ok := raw["orgId"]; ok && !isNull(v) {
		if err := json.Unmarshal(v, &p.OrgId); err != nil {
			return nil, err
		}
	}
	if v, ok := raw["cloneOnly"]; ok && !isNull(v) {
		if err := json.Unmarshal(v, &p.CloneOnly); err != nil {
			return nil, err
		}
	}
	if v, ok := raw["application"]; ok && !isNull(v) {
		if err := json.Unmarshal(v, &p.Application); err != nil {
			return nil, err
		}
	}
	if v, ok := raw["env"]; ok && !isNull(v) {
		p.HasEnv = true
		if err := json.Unmarshal(v, &p.Env); err != nil {
			return nil, err
		}
	}
	return p, nil
}

func isNull(raw json.RawMessage) bool {
	return string(raw) == "null"
}

func (c *TenantConfig) CloneUrl() string {
	if c == nil || c.Git == nil || c.Git.Repository == nil || c.Git.Repository.CloneUrl == nil {
		return ""
	}
	return *c.Git.Repository.CloneUrl
}

func (c *TenantConfig) HasCloneUrl() bool {
	return c != nil && c.Git != nil && c.Git.Repository != nil && c.Git.Repository.CloneUrl != nil
}

func (c *TenantConfig) Branch() string {
	if c == nil || c.Git == nil || c.Git.Repository == nil || c.Git.Repository.Branch == nil {
		return ""
	}
	return *c.Git.Repository.Branch
}

func (c *TenantConfig) RepoName() string {
	if c == nil || c.Git == nil || c.Git.Repository == nil || c.Git.Repository.RepoName == nil {
		return ""
	}
	return *c.Git.Repository.RepoName
}

// SubmoduleCredentials returns the configured per-host submodule PATs, nil when
// none. ⚠️ SECURITY: the tokens in the result are credentials. Never log them.
func (c *TenantConfig) SubmoduleCredentials() []SubmoduleCredential {
	if c == nil || c.Git == nil || c.Git.Repository == nil {
		return nil
	}
	return c.Git.Repository.SubmoduleCredentials
}

// AdditionalRepositories are the secondary checkouts, skipping any entry with
// no clone URL — a half-written patch must not stall the whole clone stage.
func (c *TenantConfig) AdditionalRepositories() []GitRepository {
	if c == nil || c.Git == nil {
		return nil
	}
	out := make([]GitRepository, 0, len(c.Git.Repositories))
	for _, repo := range c.Git.Repositories {
		if repo.CloneUrl == nil || *repo.CloneUrl == "" {
			continue
		}
		out = append(out, repo)
	}
	return out
}

func (c *TenantConfig) HasBranch() bool {
	return c != nil && c.Git != nil && c.Git.Repository != nil && c.Git.Repository.Branch != nil
}

func (c *TenantConfig) PmName() string {
	if c == nil || c.Application == nil || c.Application.PackageManager == nil || c.Application.PackageManager.Name == nil {
		return ""
	}
	return *c.Application.PackageManager.Name
}

func (c *TenantConfig) PmPath() string {
	if c == nil || c.Application == nil || c.Application.PackageManager == nil || c.Application.PackageManager.Path == nil {
		return ""
	}
	return *c.Application.PackageManager.Path
}

// InstallCommand is the per-project install override, "" when there is none.
func (c *TenantConfig) InstallCommand() string {
	if c == nil || c.Application == nil || c.Application.PackageManager == nil || c.Application.PackageManager.InstallCommand == nil {
		return ""
	}
	return strings.TrimSpace(*c.Application.PackageManager.InstallCommand)
}

// DevCommand is the per-project dev server override, "" when there is none.
func (c *TenantConfig) DevCommand() string {
	if c == nil || c.Application == nil || c.Application.PackageManager == nil || c.Application.PackageManager.DevCommand == nil {
		return ""
	}
	return strings.TrimSpace(*c.Application.PackageManager.DevCommand)
}

func (c *TenantConfig) Runtime() string {
	if c == nil || c.Application == nil || c.Application.Runtime == nil {
		return ""
	}
	return *c.Application.Runtime
}

func (c *TenantConfig) Port() (int, bool) {
	if c == nil || c.Application == nil || c.Application.Port == nil {
		return 0, false
	}
	return int(*c.Application.Port), true
}

// ExtraApps lists the monorepo apps served beside the main one.
func (c *TenantConfig) ExtraApps() []ExtraApp {
	if c == nil || c.Application == nil || c.Application.Apps == nil {
		return nil
	}
	return *c.Application.Apps
}

var nonSlugChars = regexp.MustCompile(`[^a-z0-9]+`)

// AppSlug is the host label of an app path: `apps/checkout` → `apps-checkout`.
// Studio derives the same label for the preview URL.
func AppSlug(path string) string {
	return strings.Trim(nonSlugChars.ReplaceAllString(strings.ToLower(path), "-"), "-")
}

func Str(s string) *string { return &s }
