package setup

import (
	"testing"

	"github.com/decocms/studio/sandbox-daemon/internal/events"
)

// A dev script that exits before it ever served is invisible to the watchdog,
// which only restarts a server that announced a port. The budget is what gives
// it another start, and what stops a script that never starts from looping.
func TestStartExitBudget_SpendsOnlyWhileStarting(t *testing.T) {
	b := startExitBudget{max: 1}
	for _, phase := range []string{
		events.PhaseInstalling, events.PhaseStartFailed, events.PhaseIdle,
	} {
		if b.take(phase) {
			t.Errorf("take(%q) = true, want false", phase)
		}
	}
	if !b.take(events.PhaseStarting) {
		t.Fatal("first exit while starting: want a retry")
	}
	if b.take(events.PhaseStarting) {
		t.Fatal("second exit while starting: want the budget spent")
	}
	if got := b.spent(); got != 1 {
		t.Errorf("spent() = %d, want 1", got)
	}
}

func TestStartExitBudget_ZeroNeverRetries(t *testing.T) {
	b := startExitBudget{}
	if b.take(events.PhaseStarting) {
		t.Fatal("a zero budget must leave the first exit terminal")
	}
}

// A server that reached `running` did start. Its exit is the watchdog's to
// handle, and the next boot is a new start with the whole budget.
func TestStartExitBudget_RefillsAfterTheServerRan(t *testing.T) {
	for _, ran := range []string{events.PhaseRunning, events.PhaseCrashed} {
		b := startExitBudget{max: 1}
		if !b.take(events.PhaseStarting) {
			t.Fatal("want the first retry")
		}
		if b.take(ran) {
			t.Errorf("take(%q) = true: an exit after running is not a start retry", ran)
		}
		if !b.take(events.PhaseStarting) {
			t.Errorf("after %q the budget should be whole again", ran)
		}
	}
}
