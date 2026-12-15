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

func TestCredentialsPercentEncoded(t *testing.T) {
	cases := []struct {
		name, in, want string
	}{
		{
			name: "encoded URL with token userinfo",
			in:   "redirect=https%3A%2F%2Fx-access-token%3A" + fakeAppToken + "%40github.com%2Fo%2Fr.git&x=1",
			want: "redirect=https%3A%2F%2Fgithub.com%2Fo%2Fr.git&x=1",
		},
		{
			name: "encoded URL, lowercase escapes",
			in:   "u=https%3a%2f%2fuser%3apass%40host%2fx",
			want: "u=https%3a%2f%2fhost%2fx",
		},
		{
			name: "encoded token after encoded colon",
			in:   "x-access-token%3A" + fakeAppToken + "%40github.com",
			want: "x-access-token%3A***%40github.com",
		},
		{
			name: "bare token after an escape",
			in:   "cred=%3A" + fakePat,
			want: "cred=%3Aghp_***",
		},
		{
			name: "bare token after underscore",
			in:   "GH_TOKEN=" + fakePat + " TOKEN_" + fakeAppToken,
			want: "GH_TOKEN=ghp_*** TOKEN_ghs_***",
		},
		{
			name: "encoded @ in a path is not userinfo",
			in:   "https%3A%2F%2Fregistry.npmjs.org%2F%40scope%2Fpkg",
			want: "https%3A%2F%2Fregistry.npmjs.org%2F%40scope%2Fpkg",
		},
		{
			name: "token prefix inside a word is not a token",
			in:   "highs_count=3 thoughts_on",
			want: "highs_count=3 thoughts_on",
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

func TestMayContain(t *testing.T) {
	for _, s := range []string{
		"ghost highway through the night",
		"compiled 120 modules in 3s",
		"GET /authorize?x=1 200",
		"",
	} {
		if mayContain(s) {
			t.Errorf("mayContain(%q) = true, want false", s)
		}
	}
	for _, s := range []string{
		"a " + fakePat, "GHS_X", "github_pat_x", "glpat-x", "X-Access-Token", "AUTHORIZATION: x", "u@h", "u%40h",
	} {
		if !mayContain(s) {
			t.Errorf("mayContain(%q) = false, want true", s)
		}
	}
	long := strings.Repeat("Downloading package ghost-highway 42% ", 1000)
	if n := testing.AllocsPerRun(10, func() { mayContain(long) }); n != 0 {
		t.Fatalf("mayContain allocated %v times", n)
	}
}

// Every way of cutting a stream in two must produce the same output as
// redacting it whole, and never the secret.
func TestStreamAnySplitMatchesWhole(t *testing.T) {
	inputs := []string{
		"[remote] https://x-access-token:" + fakeAppToken + "@github.com/o/r.git fetched\n",
		"credential.helper=store\nurl=https://u:" + fakePat + "@h/x\r\n",
		"export GH_TOKEN=" + fakeFinePat + "\n",
		"$ curl -H 'Authorization: Bearer " + fakeGlPat + "' https://api\n",
		"see https%3A%2F%2Fx-access-token%3A" + fakeAppToken + "%40github.com%2Fo now",
	}
	secrets := []string{"FAKEfake", "fakefake", fakeGlPat[len("glpat-"):]}
	for _, in := range inputs {
		want := Credentials(in)
		for i := 0; i <= len(in); i++ {
			var s Stream
			got := s.Push(in[:i]) + s.Push(in[i:]) + s.Drain()
			if got != want {
				t.Fatalf("split at %d of %q\n got %q\nwant %q", i, in, got, want)
			}
			for _, secret := range secrets {
				if strings.Contains(got, secret) {
					t.Fatalf("split at %d leaked %q: %q", i, secret, got)
				}
			}
		}
	}
}

func TestStreamEmitsCompleteWordsRightAway(t *testing.T) {
	var s Stream
	if got := s.Push("Ok to proceed? (y) "); got != "Ok to proceed? (y) " {
		t.Fatalf("prompt held back: %q", got)
	}
	if got := s.Push("Receiving objects: 45%"); got != "Receiving objects: " {
		t.Fatalf("got %q", got)
	}
	if got := s.Drain(); got != "45%" {
		t.Fatalf("drain got %q", got)
	}
}

// A whitespace-free run longer than maxPending is cut, but never inside a
// token: the last maxTokenLen bytes stay held, moved back to a token's start.
func TestStreamOverflowDoesNotCutInsideAToken(t *testing.T) {
	filler := strings.Repeat("a", maxPending)
	tail := strings.Repeat("b", maxTokenLen-10)
	// The token starts 10 bytes before the default cut point and ends after it.
	run := filler + "," + fakeAppToken + "," + tail
	tokenStart := len(filler) + 1
	if cut := len(run) - maxTokenLen; !(tokenStart < cut && cut < tokenStart+len(fakeAppToken)) {
		t.Fatalf("test setup: token [%d,%d) does not straddle the cut %d", tokenStart, tokenStart+len(fakeAppToken), cut)
	}
	for _, chunk := range []int{1000, 4096, 8192} {
		var s Stream
		var out strings.Builder
		for i := 0; i < len(run); i += chunk {
			out.WriteString(s.Push(run[i:min(i+chunk, len(run))]))
			if len(s.pending) > maxPending+chunk {
				t.Fatalf("chunk %d: held %d bytes", chunk, len(s.pending))
			}
		}
		out.WriteString(s.Drain())
		got := out.String()
		if strings.Contains(got, "FAKEfake") {
			t.Fatalf("chunk %d: token leaked at the 64 KB cut", chunk)
		}
		if got != Credentials(run) {
			t.Fatalf("chunk %d: output differs from redacting the whole run", chunk)
		}
	}
}

func TestStreamBoundsAnEndlessRun(t *testing.T) {
	var s Stream
	chunk := strings.Repeat("x", 8192)
	for i := 0; i < 64; i++ {
		s.Push(chunk)
	}
	if len(s.pending) > maxPending+len(chunk) {
		t.Fatalf("held %d bytes", len(s.pending))
	}
}

// Release may run between any two reads (the broadcaster's hold cap); wherever
// it runs, no secret may get out, and words that cannot hold one go out.
func TestStreamReleaseNeverSplitsACredential(t *testing.T) {
	inputs := []string{
		"[remote] https://x-access-token:" + fakeAppToken + "@github.com/o/r.git fetched\n",
		"....url=https://u:" + fakePat + "@h/x\r\n",
		"....GH_TOKEN=" + fakeFinePat + "\n",
		"....%3A" + fakeAppToken + "....\n",
		"$ curl -H 'Authorization: Bearer " + fakeGlPat + "' https://api\n",
		"..see.https%3A%2F%2Fx-access-token%3A" + fakeAppToken + "%40github.com%2Fo now",
		"..x-access-token:" + fakeAppToken + "\n",
	}
	secrets := []string{"FAKEfake", "fakefake", fakeGlPat[len("glpat-"):]}
	for _, in := range inputs {
		want := Credentials(in)
		for i := 0; i <= len(in); i++ {
			for j := i; j <= len(in); j++ {
				var s Stream
				got := s.Push(in[:i]) + s.Release() + s.Push(in[i:j]) + s.Release() + s.Push(in[j:]) + s.Drain()
				for _, secret := range secrets {
					if strings.Contains(got, secret) {
						t.Fatalf("release at %d and %d leaked %q: %q", i, j, secret, got)
					}
				}
				if got != want {
					t.Fatalf("release at %d and %d of %q\n got %q\nwant %q", i, j, in, got, want)
				}
			}
		}
	}
}

func TestStreamReleaseEmitsProgressDots(t *testing.T) {
	var s Stream
	if got := s.Push("Running tests ....."); got != "Running tests " {
		t.Fatalf("push got %q", got)
	}
	if got := s.Release(); got != "....." {
		t.Fatalf("release got %q", got)
	}
	s.Push("..F..gh")
	if got := s.Release(); got != "..F.." {
		t.Fatalf("release kept too little or too much: %q", got)
	}
	if got := s.Drain(); got != "gh" {
		t.Fatalf("drain got %q", got)
	}
}
