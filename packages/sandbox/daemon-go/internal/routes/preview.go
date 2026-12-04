package routes

import (
	"net/http"

	"github.com/decocms/studio/sandbox-daemon/internal/events"
	"github.com/decocms/studio/sandbox-daemon/internal/httpx"
)

// PreviewStatus answers one question for whoever is inside the sandbox: is the
// daemon running a dev server, and on which port. A run that could not see
// this started a second server and checked its work where nobody was looking.
type PreviewStatus struct {
	// Server is the one-word verdict: "running", "starting", "failed" or "none".
	Server string `json:"server"`
	Phase  string `json:"phase"`
	// Port is the dev server's port, or 0 while none has been announced.
	Port  int    `json:"port"`
	Error string `json:"error,omitempty"`
}

// NewPreviewStatus folds the lifecycle into the verdict. `serving` is the
// probe's answer and wins over the phase: a server that answers is running
// whatever verdict an earlier failure left behind.
func NewPreviewStatus(phase, errText string, cloneOnly bool, port int, serving bool) PreviewStatus {
	status := PreviewStatus{Phase: phase, Port: port}
	switch {
	case serving && port != 0:
		status.Server = "running"
	case cloneOnly:
		status.Server = "none"
		status.Port = 0
	case phase == events.PhaseCloneFailed, phase == events.PhaseInstallFailed, phase == events.PhaseStartFailed:
		status.Server = "failed"
		status.Error = errText
	case phase == events.PhaseIdle:
		status.Server = "none"
	default:
		status.Server = "starting"
	}
	return status
}

// Preview serves the status unauthenticated, like the event stream that
// already carries the same lifecycle: it names a phase and a local port.
func Preview(get func() PreviewStatus) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		httpx.JSON(w, 200, get())
	}
}
