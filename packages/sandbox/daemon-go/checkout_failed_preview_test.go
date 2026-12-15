package main

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/decocms/studio/sandbox-daemon/internal/events"
	"github.com/decocms/studio/sandbox-daemon/internal/lifecycle"
	"github.com/decocms/studio/sandbox-daemon/internal/proxy"
)

// While the requested branch could not be checked out, the preview must say so
// instead of proxying to whatever still listens on the dev port (another
// branch's server).
func TestPreviewShowsCheckoutFailure(t *testing.T) {
	devServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		io.WriteString(w, "page from another branch")
	}))
	defer devServer.Close()
	port := devServer.Listener.Addr().(*net.TCPAddr).Port

	life := lifecycle.New(events.NewBroadcaster(1024))
	d := &daemon{mux: http.NewServeMux(), lifecycle: life}
	d.proxyHandler = proxy.New(proxy.Deps{
		GetDevPort: func(*http.Request) int { return port },
		Log:        func(string) {},
	})
	srv := httptest.NewServer(d)
	defer srv.Close()

	get := func(accept string) (int, string) {
		t.Helper()
		req, _ := http.NewRequest("GET", srv.URL+"/some/page", nil)
		req.Header.Set("Accept", accept)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(body)
	}

	life.Transition(events.LifecycleState{Phase: events.PhaseCloneFailed, Error: "git ls-remote --heads origin <b> exited 128"})

	status, body := get("text/html")
	if status != 503 || !strings.Contains(body, "Could not check out this branch") {
		t.Fatalf("page load: %d %q", status, body)
	}
	if !strings.Contains(body, "exited 128") || strings.Contains(body, "<b>") {
		t.Fatalf("reason missing or not escaped: %q", body)
	}
	if strings.Contains(body, "another branch") {
		t.Fatal("proxied to the dev server during clone-failed")
	}
	status, body = get("*/*")
	if status != 503 || !strings.Contains(body, `"checkout failed: `) {
		t.Fatalf("asset fetch: %d %q", status, body)
	}

	// Once a checkout succeeds the preview proxies again.
	life.Transition(events.LifecycleState{Phase: events.PhaseRunning, Port: port})
	if status, body := get("text/html"); status != 200 || body != "page from another branch" {
		t.Fatalf("after recovery: %d %q", status, body)
	}
}
