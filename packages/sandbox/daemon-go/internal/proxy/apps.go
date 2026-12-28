package proxy

import (
	"encoding/json"
	"html"
	"net"
	"net/http"
	"regexp"
	"strings"
)

// AppSlugHeader names an extra app when the host cannot, e.g. behind a proxy
// that rewrites Host.
const AppSlugHeader = "X-Sandbox-App"

// AppSlugFromRequest is the extra app a preview request is for, "" for the
// main app. Hosted previews name it after the handle (`<handle>--<slug>.<base>`),
// loopback ones as the first label (`<slug>.localhost`). A slug that names no
// configured app falls back to the main app, so a handle that happens to
// contain `--` still reaches it.
func AppSlugFromRequest(r *http.Request) string {
	if slug := strings.ToLower(strings.TrimSpace(r.Header.Get(AppSlugHeader))); slug != "" {
		return slug
	}
	host := strings.ToLower(r.Host)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	label, _, hasDomain := strings.Cut(host, ".")
	if !hasDomain {
		return ""
	}
	if i := strings.LastIndex(label, "--"); i >= 0 {
		return label[i+2:]
	}
	if strings.HasSuffix(host, ".localhost") {
		return label
	}
	return ""
}

// ServeStarting is the self-refreshing page shown while a dev server boots.
func ServeStarting(w http.ResponseWriter) {
	htmlResponse(w, 503, StartingHTML, map[string]string{"Retry-After": "1"})
}

var ansiEscapes = regexp.MustCompile(`\x1b\[[0-9;?]*[a-zA-Z]`)

const appStoppedLogLines = 40

// ServeAppStopped explains why an extra app is not serving, with the end of its log.
func ServeAppStopped(w http.ResponseWriter, path, reason, log string) {
	lines := strings.Split(strings.TrimRight(ansiEscapes.ReplaceAllString(log, ""), "\r\n"), "\n")
	if len(lines) > appStoppedLogLines {
		lines = lines[len(lines)-appStoppedLogLines:]
	}
	tail := strings.TrimSpace(strings.Join(lines, "\n"))
	body := `<!DOCTYPE html><html><head><meta charset="utf-8"><title>App stopped</title><style>body{font-family:system-ui,sans-serif;margin:0;padding:32px;background:#fafafa;color:#555}h3{margin:0 0 8px}p{margin:0 0 16px;font-size:14px;color:#999}pre{font-size:12px;background:#fff;border:1px solid #eee;border-radius:6px;padding:12px;overflow:auto;white-space:pre-wrap;color:#333}</style></head><body><h3>` +
		html.EscapeString(path) + ` is not running</h3><p>` + html.EscapeString(reason) + `. Reload the preview to start it again.</p>`
	if tail != "" {
		body += `<pre>` + html.EscapeString(tail) + `</pre>`
	}
	body += `</body></html>`
	htmlResponse(w, 503, body, nil)
}

// ServeCheckoutFailed explains that the sandbox could not check out the
// requested branch. A page load gets an HTML page that reloads itself, so the
// preview comes back on its own once a later checkout succeeds; anything else
// gets a JSON 503.
func ServeCheckoutFailed(w http.ResponseWriter, r *http.Request, reason string) {
	if reason == "" {
		reason = "unknown error"
	}
	if !AcceptsHTML(r) {
		h := w.Header()
		h.Set("Content-Type", "application/json")
		h.Set("Cache-Control", "no-store")
		h.Set("Access-Control-Allow-Origin", "*")
		w.WriteHeader(503)
		body, _ := json.Marshal(map[string]string{"error": "checkout failed: " + reason})
		w.Write(body)
		return
	}
	body := `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Checkout failed</title><style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#fafafa;color:#555}div{text-align:center;max-width:480px;padding:24px}h3{margin:0 0 8px}p{margin:0 0 8px;font-size:14px;color:#999;line-height:1.5}code{background:#eee;padding:2px 6px;border-radius:4px;font-size:13px;color:#333;word-break:break-word}</style></head><body><div><h3>Could not check out this branch</h3><p><code>` +
		html.EscapeString(reason) +
		`</code></p><p>The preview will appear here once the branch is checked out.</p></div><script>setTimeout(function(){window.location.reload()},5000)</script></body></html>`
	htmlResponse(w, 503, body, nil)
}
