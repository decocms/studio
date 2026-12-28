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
	// The same URL percent-encoded as a whole (a query parameter, a JSON
	// field): `https%3A%2F%2Fuser%3Apass%40host`. Userinfo here may hold any
	// %XX escape except the ones that end it (%2F, %3F, %23) and the %40
	// separator itself.
	encodedUserinfoRe = regexp.MustCompile(`(?i)([a-z][a-z0-9+.\-]*%3A%2F%2F)(?:[^\s/?#@'"<>&%]|%(?:[0156789a-f][0-9a-f]|2[0-24-9a-e]|3[0-9a-e]|4[1-9a-f]))+%40`)
	// Bare git provider tokens: GitHub (classic, fine-grained, App installation,
	// OAuth, user-to-server, refresh) and GitLab personal access tokens. The
	// prefix may follow anything but a letter or digit, including a %XX escape
	// (`%3Aghs_…`), which `\b` would miss.
	tokenRe = regexp.MustCompile(`(^|[^A-Za-z0-9]|%[0-9A-Fa-f]{2})(gh[pousr]_|github_pat_|glpat-)[A-Za-z0-9_\-]+`)
	// `x-access-token:<secret>` outside a URL, e.g. a git-credentials line, or
	// with the colon percent-encoded.
	accessTokenRe = regexp.MustCompile(`(x-access-token(?::|%3[Aa]))[^\s@'"%&]+`)
	// An HTTP auth header echoed in a command line (`-c http.extraHeader=…`).
	authHeaderRe = regexp.MustCompile(`(?i)(authorization:\s*(?:bearer|basic|token)\s+)[^\s'"]+`)

	allPatterns = []*regexp.Regexp{userinfoRe, encodedUserinfoRe, accessTokenRe, tokenRe, authHeaderRe}
)

const mask = "***"

// mayContain is a cheap prefilter so the common chunk (dev server output with
// nothing secret in it) skips the regexes. It looks for the literal markers
// every pattern needs, ASCII case-insensitively, without allocating.
func mayContain(s string) bool {
	for i := 0; i < len(s); i++ {
		rest := s[i:]
		switch s[i] {
		case '@':
			return true
		case '%':
			if hasPrefixFold(rest, "%40") {
				return true
			}
		case 'g', 'G':
			if hasPrefixFold(rest, "ghp_") || hasPrefixFold(rest, "ghs_") ||
				hasPrefixFold(rest, "gho_") || hasPrefixFold(rest, "ghu_") ||
				hasPrefixFold(rest, "ghr_") || hasPrefixFold(rest, "github_pat_") ||
				hasPrefixFold(rest, "glpat-") {
				return true
			}
		case 'x', 'X':
			if hasPrefixFold(rest, "x-access-token") {
				return true
			}
		case 'a', 'A':
			if hasPrefixFold(rest, "authorization") {
				return true
			}
		}
	}
	return false
}

// hasPrefixFold reports whether s starts with prefix, ignoring ASCII case.
// prefix must be lowercase.
func hasPrefixFold(s, prefix string) bool {
	if len(s) < len(prefix) {
		return false
	}
	for i := 0; i < len(prefix); i++ {
		c := s[i]
		if 'A' <= c && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c != prefix[i] {
			return false
		}
	}
	return true
}

func lastIndexFold(s, sub string) int {
	for i := len(s) - len(sub); i >= 0; i-- {
		if hasPrefixFold(s[i:], sub) {
			return i
		}
	}
	return -1
}

// Credentials strips URL userinfo (`user:pass@`) and masks git tokens in s.
func Credentials(s string) string {
	if !mayContain(s) {
		return s
	}
	s = userinfoRe.ReplaceAllString(s, "$1")
	s = encodedUserinfoRe.ReplaceAllString(s, "$1")
	s = accessTokenRe.ReplaceAllString(s, "${1}"+mask)
	s = tokenRe.ReplaceAllString(s, "${1}${2}"+mask)
	s = authHeaderRe.ReplaceAllString(s, "${1}"+mask)
	return s
}

const (
	// maxPending bounds the whitespace-free run a Stream holds back.
	maxPending = 64 * 1024
	// maxTokenLen is the longest credential a Stream keeps intact when it has
	// to cut a run longer than maxPending. GitHub and GitLab tokens are under
	// 100 bytes; userinfo with a JWT password can run to a few KB.
	maxTokenLen = 4 * 1024
)

// Stream redacts a chunked stream whose chunks can split a credential (pipe
// reads, PTY reads). Push returns the redacted part that is safe to emit now
// and holds back the tail that may still be the start of one; Drain returns
// that tail once no more data is coming. Concatenating everything it returns
// gives Credentials of the whole stream (short of an Authorization header
// whose secret sits on the next line). Not safe for concurrent use.
type Stream struct {
	pending string
}

// Push appends data and returns the redacted text that can be emitted now.
func (s *Stream) Push(data string) string {
	s.pending += data
	cut := safeCut(s.pending)
	if cut == 0 {
		return ""
	}
	out := s.pending[:cut]
	// Clone so the held tail does not pin the whole concatenation.
	s.pending = strings.Clone(s.pending[cut:])
	return Credentials(out)
}

// Drain returns whatever is held back, redacted, and empties the Stream.
func (s *Stream) Drain() string {
	if s.pending == "" {
		return ""
	}
	out := s.pending
	s.pending = ""
	return Credentials(out)
}

// Pending reports whether Push is holding anything back.
func (s *Stream) Pending() bool { return s.pending != "" }

// Release emits the part of the held tail that no later data can turn into a
// credential, and keeps holding the rest. It is for a writer that keeps
// streaming without whitespace (a dot reporter, a `.....` progress bar), whose
// tail would otherwise wait for whitespace or maxPending.
//
// It keeps the tail from the earliest point a match could still start: the
// trailing run of token bytes (with a `%` right before it, which may begin the
// `%XX` a token can follow), and the last URL scheme, `x-access-token` or
// `Authorization` marker, whole or cut off at the end. Splitting there can
// change how an output is chunked, never what a credential is redacted to.
func (s *Stream) Release() string {
	cut := releaseCut(s.pending)
	if cut == 0 {
		return ""
	}
	out := s.pending[:cut]
	s.pending = strings.Clone(s.pending[cut:])
	return Credentials(out)
}

// holdMarkers are the parts of a pattern that a match can run on from without
// whitespace, lowercase. A token prefix needs no entry: it is all token bytes.
var holdMarkers = []string{"://", "%3a%2f%2f", "x-access-token", "authorization"}

func isTokenByte(c byte) bool {
	return 'a' <= c && c <= 'z' || 'A' <= c && c <= 'Z' || '0' <= c && c <= '9' || c == '_' || c == '-'
}

func isSchemeByte(c byte) bool {
	return 'a' <= c && c <= 'z' || 'A' <= c && c <= 'Z' || '0' <= c && c <= '9' || c == '+' || c == '.' || c == '-'
}

func isLetter(c byte) bool {
	return 'a' <= c && c <= 'z' || 'A' <= c && c <= 'Z'
}

// releaseCut returns how much of a held tail Release can emit.
func releaseCut(s string) int {
	cut := len(s)
	for cut > 0 && isTokenByte(s[cut-1]) {
		cut--
	}
	if cut > 0 && s[cut-1] == '%' {
		cut--
	}
	for _, m := range holdMarkers {
		at := markerStart(s, m)
		if at < 0 {
			continue
		}
		if m == "://" || m == "%3a%2f%2f" {
			// The scheme before it is part of the match: from its first letter.
			start := at
			for start > 0 && isSchemeByte(s[start-1]) {
				start--
			}
			for start < at && !isLetter(s[start]) {
				start++
			}
			at = start
		}
		if at < cut {
			cut = at
		}
	}
	return cut
}

// markerStart is the index of the last whole occurrence of marker in s, or
// failing that of the longest prefix of marker that s ends with; -1 for none.
func markerStart(s, marker string) int {
	if i := lastIndexFold(s, marker); i >= 0 {
		return i
	}
	for k := min(len(marker)-1, len(s)); k > 0; k-- {
		if hasPrefixFold(s[len(s)-k:], marker[:k]) {
			return len(s) - k
		}
	}
	return -1
}

func isSpace(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f'
}

// safeCut returns how much of s can be redacted on its own: no pattern match
// in the whole stream will straddle the returned offset.
//
// Every pattern but the Authorization header stops at whitespace, so the
// stream is cut after its last whitespace byte and the trailing word is held.
// The header spans whitespace (`Authorization: Bearer <secret>`), so an
// unterminated line holding the keyword is held from the keyword on.
func safeCut(s string) int {
	cut := 0
	for i := len(s) - 1; i >= 0; i-- {
		if isSpace(s[i]) {
			cut = i + 1
			break
		}
	}
	line := strings.LastIndexAny(s, "\r\n") + 1
	if a := lastIndexFold(s[line:], "authorization"); a >= 0 && line+a < cut {
		cut = line + a
	}
	if len(s)-cut > maxPending {
		cut = overflowCut(s, cut)
	}
	return cut
}

// overflowCut picks where to cut a held run longer than maxPending: keep the
// last maxTokenLen bytes, moved back to the start of any match that would
// otherwise be split. A match that long is not a real credential, so if
// there is no such point the whole run goes out (redacted) to bound memory.
func overflowCut(s string, from int) int {
	target := len(s) - maxTokenLen
	var matches [][]int
	for _, re := range allPatterns {
		matches = append(matches, re.FindAllStringIndex(s[from:], -1)...)
	}
	for moved := true; moved; {
		moved = false
		for _, m := range matches {
			start, end := from+m[0], from+m[1]
			if start < target && target < end {
				target = start
				moved = true
			}
		}
	}
	if target <= from {
		return len(s)
	}
	return target
}

// LineWriter is a Stream for writers that cannot tell when a chunk is a good
// place to cut: a credential split across two pipe reads is still matched.
// Safe for the two goroutines (stdout, stderr) a spawned step writes from; the
// emitted bytes are the same as unbuffered output, regrouped.
type LineWriter struct {
	mu     sync.Mutex
	stream Stream
	emit   func(string)
}

func NewLineWriter(emit func(string)) *LineWriter {
	return &LineWriter{emit: emit}
}

func (w *LineWriter) Write(data string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if out := w.stream.Push(data); out != "" {
		w.emit(out)
	}
}

// Flush emits whatever is held back. Call once the stream has ended.
func (w *LineWriter) Flush() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if out := w.stream.Drain(); out != "" {
		w.emit(out)
	}
}
