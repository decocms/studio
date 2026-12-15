package redact

import (
	"strings"
	"sync"
	"testing"
)

// Fake values shaped like the real ones; none of them is a live credential.
// Each prefix is concatenated so secret scanners do not flag the source.
const (
	fakeAppToken = "ghs" + "_FAKEfakeFAKEfake0123456789abcdefABCD"
	fakePat      = "ghp" + "_FAKEfakeFAKEfake0123456789abcdefABCD"
	fakeFinePat  = "github" + "_pat_11FAKE0000_fakefakefakefakefake"
	fakeGlPat    = "glpat" + "-FAKEfakeFAKEfake1234"
)

func TestCredentials(t *testing.T) {
	cases := []struct {
		name, in, want string
	}{
		{
			name: "clone echo",
			in:   "$ git clone --depth 1 https://x-access-token:" + fakeAppToken + "@github.com/owner/repo.git /app/repo\r\n",
			want: "$ git clone --depth 1 https://github.com/owner/repo.git /app/repo\r\n",
		},
		{
			name: "git stderr quoting the remote",
			in:   "fatal: unable to access 'https://x-access-token:" + fakeAppToken + "@github.com/owner/repo.git/': Could not resolve host\n",
			want: "fatal: unable to access 'https://github.com/owner/repo.git/': Could not resolve host\n",
		},
		{
			name: "user only",
			in:   "remote: http://oauth2@gitlab.example.com/g/p.git",
			want: "remote: http://gitlab.example.com/g/p.git",
		},
		{
			name: "percent-encoded password",
			in:   "https://u:p%40ss%2Fw@host/x",
			want: "https://host/x",
		},
		{
			name: "bare tokens",
			in:   "a " + fakePat + " b " + fakeFinePat + " c " + fakeGlPat,
			want: "a ghp_*** b github_pat_*** c glpat-***",
		},
		{
			name: "credentials-file line without scheme",
			in:   "x-access-token:" + fakeAppToken + "\n",
			want: "x-access-token:***\n",
		},
		{
			name: "auth header in argv",
			in:   "$ git -c http.extraHeader=\"Authorization: Basic eC1hY2Nlc3MtdG9rZW46c2VjcmV0\" fetch",
			want: "$ git -c http.extraHeader=\"Authorization: Basic ***\" fetch",
		},
		{
			name: "plain URL untouched",
			in:   "Cloning into '/app/repo'... https://github.com/owner/repo.git",
			want: "Cloning into '/app/repo'... https://github.com/owner/repo.git",
		},
		{
			name: "@ in a path is not userinfo",
			in:   "GET https://registry.npmjs.org/@scope/pkg 200",
			want: "GET https://registry.npmjs.org/@scope/pkg 200",
		},
		{
			name: "scp-style ssh remote untouched",
			in:   "git@github.com:owner/repo.git",
			want: "git@github.com:owner/repo.git",
		},
		{
			name: "no credentials",
			in:   "added 120 packages in 3s\n",
			want: "added 120 packages in 3s\n",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := Credentials(c.in); got != c.want {
				t.Fatalf("Credentials(%q)\n got %q\nwant %q", c.in, got, c.want)
			}
		})
	}
}

func TestLineWriterCatchesTokenSplitAcrossChunks(t *testing.T) {
	var mu sync.Mutex
	var out strings.Builder
	w := NewLineWriter(func(s string) {
		mu.Lock()
		out.WriteString(s)
		mu.Unlock()
	})
	line := "fatal: repository 'https://x-access-token:" + fakeAppToken + "@github.com/owner/repo.git/' not found\n"
	// Split inside the token, then again inside the host.
	cut1 := strings.Index(line, "FAKE") + 2
	cut2 := strings.Index(line, "github.com") + 3
	w.Write(line[:cut1])
	w.Write(line[cut1:cut2])
	w.Write(line[cut2:])
	w.Write("trailing partial https://u:" + fakePat + "@h/x")
	w.Flush()

	got := out.String()
	want := "fatal: repository 'https://github.com/owner/repo.git/' not found\ntrailing partial https://h/x"
	if got != want {
		t.Fatalf("got %q\nwant %q", got, want)
	}
}

func TestLineWriterPreservesBytesAndCarriageReturns(t *testing.T) {
	var out strings.Builder
	w := NewLineWriter(func(s string) { out.WriteString(s) })
	chunks := []string{"Receiving objects:  10% (1/10)\r", "Receiving obj", "ects: 100% (10/10)\r\n", "done.\n"}
	for _, c := range chunks {
		w.Write(c)
	}
	w.Flush()
	if got, want := out.String(), strings.Join(chunks, ""); got != want {
		t.Fatalf("got %q want %q", got, want)
	}
}
