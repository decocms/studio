// Package redact removes credentials from text the daemon streams or logs.
//
// The setup log is broadcast on /_sandbox/events, which the preview URL serves
// without auth, and replayed to every new subscriber. The clone URL carries a
// git token as userinfo (`https://x-access-token:<token>@host/...`), and both
// the `$ git …` echo and git's own stderr can repeat it. Everything that feeds
// that stream goes through Credentials.
package redact

import (
	"regexp"
	"strings"
	"sync"
)

var (
	// scheme://userinfo@ — userinfo stops at whitespace, quotes, and the
	// characters that end an authority, so a path containing `@` is left alone.
	userinfoRe = regexp.MustCompile(`([A-Za-z][A-Za-z0-9+.\-]*://)[^\s/?#@'"<>]+@`)
	// Bare git provider tokens: GitHub (classic, fine-grained, App installation,
	// OAuth, user-to-server, refresh) and GitLab personal access tokens.
	tokenRe = regexp.MustCompile(`\b(gh[pousr]_|github_pat_|glpat-)[A-Za-z0-9_\-]+`)
	// `x-access-token:<secret>` outside a URL, e.g. a git-credentials line.
	accessTokenRe = regexp.MustCompile(`(x-access-token:)[^\s@'"]+`)
	// An HTTP auth header echoed in a command line (`-c http.extraHeader=…`).
	authHeaderRe = regexp.MustCompile(`(?i)(authorization:\s*(?:bearer|basic|token)\s+)[^\s'"]+`)
)

const mask = "***"

// mayContain is a cheap prefilter so the common chunk (dev server output with
// nothing secret in it) skips the regexes.
func mayContain(s string) bool {
	return strings.Contains(s, "@") ||
		strings.Contains(s, "gh") ||
		strings.Contains(s, "github_pat_") ||
		strings.Contains(s, "glpat-") ||
		strings.Contains(s, "x-access-token") ||
		strings.Contains(strings.ToLower(s), "authorization")
}

// Credentials strips URL userinfo (`user:pass@`) and masks git tokens in s.
func Credentials(s string) string {
	if !mayContain(s) {
		return s
	}
	s = userinfoRe.ReplaceAllString(s, "$1")
	s = accessTokenRe.ReplaceAllString(s, "${1}"+mask)
	s = tokenRe.ReplaceAllString(s, "${1}"+mask)
	s = authHeaderRe.ReplaceAllString(s, "${1}"+mask)
	return s
}

// maxPending bounds how much of an unterminated line LineWriter holds back.
const maxPending = 64 * 1024

// LineWriter redacts a chunked stream at line boundaries (`\n` or `\r`), so a
// credential split across two pipe reads is still matched. Safe for the two
// goroutines (stdout, stderr) a spawned step writes from; the emitted bytes are
// the same as unbuffered output, regrouped.
type LineWriter struct {
	mu      sync.Mutex
	pending string
	emit    func(string)
}

func NewLineWriter(emit func(string)) *LineWriter {
	return &LineWriter{emit: emit}
}

func (w *LineWriter) Write(data string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.pending += data
	i := strings.LastIndexAny(w.pending, "\r\n")
	if i < 0 {
		if len(w.pending) > maxPending {
			w.flushLocked()
		}
		return
	}
	out := w.pending[:i+1]
	w.pending = w.pending[i+1:]
	w.emit(Credentials(out))
}

// Flush emits whatever is held back. Call once the stream has ended.
func (w *LineWriter) Flush() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.flushLocked()
}

func (w *LineWriter) flushLocked() {
	if w.pending == "" {
		return
	}
	out := w.pending
	w.pending = ""
	w.emit(Credentials(out))
}
