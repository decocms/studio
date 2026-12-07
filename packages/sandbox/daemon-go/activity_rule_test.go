package main

import (
	"bufio"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/decocms/studio/sandbox-daemon/internal/activity"
	"github.com/decocms/studio/sandbox-daemon/internal/proc"
	"github.com/decocms/studio/sandbox-daemon/internal/proxy"
)

// An open preview tab must not keep a sandbox awake: its URL is public, and the
// dev server's HMR socket pings for as long as the tab is open. Only the
// daemon's authenticated API and preview page loads count as use.
func TestOnlyAuthenticatedApiAndPageLoadsCountAsUse(t *testing.T) {
	const token = "tok"

	// A dev server that reports each WebSocket payload it receives.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	received := make(chan struct{}, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		rd := bufio.NewReader(conn)
		for {
			line, err := rd.ReadString('\n')
			if err != nil {
				return
			}
			if strings.Contains(line, "hmr-ping") {
				received <- struct{}{}
			}
		}
	}()
	port := ln.Addr().(*net.TCPAddr).Port
	sniffer := proc.NewSourcePortSniffer("dev")
	sniffer.Observe("dev", fmt.Sprintf("Local: http://localhost:%d/\n", port))

	d := &daemon{token: token, sniffer: sniffer, mux: http.NewServeMux()}
	d.proxyHandler = proxy.New(proxy.Deps{
		GetDevPort: func(*http.Request) int { return 0 },
		Log:        func(string) {},
	})
	srv := httptest.NewServer(d)
	defer srv.Close()

	// Whether a request moves the idle clock. Stamps have ms resolution.
	bumps := func(send func()) bool {
		before := activity.Idle().LastActivityAt
		time.Sleep(5 * time.Millisecond)
		send()
		return activity.Idle().LastActivityAt != before
	}
	get := func(path string, headers map[string]string) func() {
		return func() {
			req, _ := http.NewRequest("GET", srv.URL+path, nil)
			for k, v := range headers {
				req.Header.Set(k, v)
			}
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			res.Body.Close()
		}
	}

	if !bumps(get("/_sandbox/git/status", map[string]string{"Authorization": "Bearer " + token})) {
		t.Fatal("an authenticated /_sandbox call must count as use")
	}
	if bumps(get("/_sandbox/git/status", map[string]string{"Authorization": "Bearer wrong"})) {
		t.Fatal("a /_sandbox call with a wrong bearer must not count")
	}
	if bumps(get("/_sandbox/events", nil)) {
		t.Fatal("an unauthenticated /_sandbox call must not count")
	}
	if bumps(get("/_sandbox/idle", map[string]string{"Authorization": "Bearer " + token})) {
		t.Fatal("reading /idle must not count")
	}
	if bumps(get("/_next/static/chunk.js", map[string]string{"Sec-Fetch-Mode": "no-cors"})) {
		t.Fatal("a preview subresource or background fetch must not count")
	}
	if !bumps(get("/", map[string]string{"Sec-Fetch-Mode": "navigate"})) {
		t.Fatal("a preview page load must count as use")
	}

	conn, err := net.Dial("tcp", srv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if bumps(func() {
		fmt.Fprint(conn, "GET /_next/webpack-hmr HTTP/1.1\r\nHost: x\r\n"+
			"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-Fetch-Mode: websocket\r\n"+
			"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n") // gitleaks:allow (RFC 6455 sample nonce)
		fmt.Fprint(conn, "hmr-ping\n")
		select {
		case <-received:
		case <-time.After(5 * time.Second):
			t.Fatal("the WebSocket payload never reached the dev server")
		}
	}) {
		t.Fatal("a preview WebSocket upgrade or its bytes must not count as use")
	}
}
