package config

import (
	"strings"
	"testing"
)

func withCommands(c *TenantConfig, install, dev *string) *TenantConfig {
	out := withPm(c, "yarn", "apps/web")
	out.Application.PackageManager.InstallCommand = install
	out.Application.PackageManager.DevCommand = dev
	return out
}

// Studio clears an override by sending "", because an absent field means
// "keep current" to the merge. Without that, removing the override in the UI
// would leave the old command running forever.
func TestMergePmClearsOverrideWithEmptyString(t *testing.T) {
	current := &PackageManagerConfig{Name: Str("yarn"), InstallCommand: Str("bun install"), DevCommand: Str("bun run dev")}

	kept := mergePm(current, &PackageManagerConfig{Name: Str("yarn")})
	if *kept.InstallCommand != "bun install" || *kept.DevCommand != "bun run dev" {
		t.Fatalf("absent fields should keep the override: %+v", kept)
	}

	cleared := mergePm(current, &PackageManagerConfig{Name: Str("yarn"), InstallCommand: Str(""), DevCommand: Str("")})
	c := &TenantConfig{Application: &Application{PackageManager: cleared}}
	if c.InstallCommand() != "" || c.DevCommand() != "" {
		t.Fatalf("empty strings should clear the override: install=%q dev=%q", c.InstallCommand(), c.DevCommand())
	}
}

func TestCommandGettersTrim(t *testing.T) {
	c := withCommands(repo("https://example.com/r.git", "main"), Str("  bun install  "), Str("\tbun run dev\n"))
	if c.InstallCommand() != "bun install" || c.DevCommand() != "bun run dev" {
		t.Fatalf("got install=%q dev=%q", c.InstallCommand(), c.DevCommand())
	}
}

func TestClassifyOverrideChangeIsPmChange(t *testing.T) {
	base := repo("https://example.com/r.git", "main")
	plain := withCommands(base, nil, nil)
	tests := []struct {
		name   string
		before *TenantConfig
		after  *TenantConfig
		want   string
	}{
		{"install override added", plain, withCommands(base, Str("bun install"), nil), KindPmChange},
		{"dev override added", plain, withCommands(base, nil, Str("bun run dev")), KindPmChange},
		{"install override cleared", withCommands(base, Str("bun install"), nil), withCommands(base, Str(""), nil), KindPmChange},
		{"empty string equals unset", plain, withCommands(base, Str(""), Str("")), KindNoOp},
		{"whitespace-only change", withCommands(base, Str("bun install"), nil), withCommands(base, Str("bun install "), nil), KindNoOp},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := Classify(tt.before, tt.after).Kind; got != tt.want {
				t.Fatalf("Classify = %s, want %s", got, tt.want)
			}
		})
	}
}

func TestValidateApplicationBoundsCommands(t *testing.T) {
	ok := &Application{PackageManager: &PackageManagerConfig{Name: Str("yarn"), InstallCommand: Str("bun install --filter app"), DevCommand: Str("bun run dev")}}
	if reason := validateApplication(ok); reason != "" {
		t.Fatalf("valid commands rejected: %s", reason)
	}
	long := &Application{PackageManager: &PackageManagerConfig{InstallCommand: Str(strings.Repeat("x", MaxCommandLength+1))}}
	if reason := validateApplication(long); !strings.Contains(reason, "installCommand") {
		t.Fatalf("over-long install command accepted: %q", reason)
	}
	nul := &Application{PackageManager: &PackageManagerConfig{DevCommand: Str("bun\x00run")}}
	if reason := validateApplication(nul); !strings.Contains(reason, "devCommand") {
		t.Fatalf("NUL in dev command accepted: %q", reason)
	}
}
