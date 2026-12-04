package routes

import (
	"testing"

	"github.com/decocms/studio/sandbox-daemon/internal/events"
)

func TestNewPreviewStatus(t *testing.T) {
	for _, tc := range []struct {
		name      string
		phase     string
		cloneOnly bool
		port      int
		serving   bool
		want      string
		wantPort  int
	}{
		{"serving", events.PhaseRunning, false, 3000, true, "running", 3000},
		// A server that answers is running, whatever an earlier verdict said.
		{"serving after a give-up", events.PhaseStartFailed, false, 3000, true, "running", 3000},
		{"installing", events.PhaseInstalling, false, 0, false, "starting", 0},
		{"starting", events.PhaseStarting, false, 0, false, "starting", 0},
		{"crashed, being restarted", events.PhaseCrashed, false, 3000, false, "starting", 3000},
		{"clone-only", events.PhaseIdle, true, 0, false, "none", 0},
		// A stale port must not point a clone-only run at a server Studio does not run.
		{"clone-only with a remembered port", events.PhaseIdle, true, 3000, false, "none", 0},
		{"nothing configured", events.PhaseIdle, false, 0, false, "none", 0},
		{"start failed", events.PhaseStartFailed, false, 0, false, "failed", 0},
		{"install failed", events.PhaseInstallFailed, false, 0, false, "failed", 0},
	} {
		got := NewPreviewStatus(tc.phase, "boom", tc.cloneOnly, tc.port, tc.serving)
		if got.Server != tc.want || got.Port != tc.wantPort {
			t.Errorf("%s: got server=%q port=%d, want %q %d", tc.name, got.Server, got.Port, tc.want, tc.wantPort)
		}
		if (got.Error != "") != (tc.want == "failed") {
			t.Errorf("%s: error %q should be set only for a failed server", tc.name, got.Error)
		}
	}
}
