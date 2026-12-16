package gitx

import (
	"strings"
	"testing"
	"time"
)

func noProbeDelays(t *testing.T) {
	t.Helper()
	prev := NetworkRetryDelays
	NetworkRetryDelays = []time.Duration{0, 0, 0, 0}
	t.Cleanup(func() { NetworkRetryDelays = prev })
}

type probeResult struct {
	code   int
	output string
}

// scriptedProbe answers each call with the next result, repeating the last.
func scriptedProbe(results ...probeResult) (func([]string) (int, string), *int) {
	calls := 0
	return func([]string) (int, string) {
		r := results[min(calls, len(results)-1)]
		calls++
		return r.code, r.output
	}, &calls
}

func TestProbeRemoteBranchRetries(t *testing.T) {
	noProbeDelays(t)
	const dns = "fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com\n"
	cases := []struct {
		name      string
		results   []probeResult
		wantCode  int
		wantCalls int
	}{
		{"found first try", []probeResult{{0, ""}}, 0, 1},
		{"branch absent is an answer", []probeResult{{2, ""}}, 2, 1},
		{"network error then found", []probeResult{{128, dns}, {128, "fatal: ... Connection reset by peer"}, {0, ""}}, 0, 3},
		{"network error then absent", []probeResult{{128, dns}, {2, ""}}, 2, 2},
		{"network error every time", []probeResult{{128, dns}}, 128, 5},
		{"auth failure is terminal", []probeResult{{128, "remote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/o/r.git/'\n"}}, 128, 1},
		{"missing repo is terminal", []probeResult{{128, "remote: Repository not found.\nfatal: repository 'https://github.com/o/r.git/' not found\n"}}, 128, 1},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			run, calls := scriptedProbe(c.results...)
			var log strings.Builder
			code, _ := probeRemoteBranch(CheckoutBranchParams{
				RunNetwork: run,
				RunStep:    func([]string) int { t.Fatal("RunStep used for the probe"); return 0 },
				Log:        func(m string) { log.WriteString(m) },
			}, []string{"git", "ls-remote"})
			if code != c.wantCode || *calls != c.wantCalls {
				t.Fatalf("code=%d calls=%d, want code=%d calls=%d", code, *calls, c.wantCode, c.wantCalls)
			}
			if retries := strings.Count(log.String(), "retrying"); retries != c.wantCalls-1 {
				t.Fatalf("logged %d retries, want %d:\n%s", retries, c.wantCalls-1, log.String())
			}
		})
	}
}

// The backoff spans about a minute over five attempts.
func TestProbeRetryBudget(t *testing.T) {
	var total time.Duration
	for _, d := range NetworkRetryDelays {
		total += d
	}
	if n := len(NetworkRetryDelays) + 1; n != 5 {
		t.Fatalf("%d attempts, want 5", n)
	}
	if total < 45*time.Second || total > 90*time.Second {
		t.Fatalf("total backoff %s, want about a minute", total)
	}
}

// Without RunNetwork the probe runs once through RunStep, as before.
func TestProbeRemoteBranchWithoutRunNetwork(t *testing.T) {
	calls := 0
	code, _ := probeRemoteBranch(CheckoutBranchParams{
		RunStep: func([]string) int { calls++; return 128 },
	}, []string{"git", "ls-remote"})
	if code != 128 || calls != 1 {
		t.Fatalf("code=%d calls=%d", code, calls)
	}
}

// A probe that keeps failing on the network ends the checkout with an error
// after the retries, without fetching or switching branches.
func TestCheckoutBranchFailsAfterNetworkRetries(t *testing.T) {
	noProbeDelays(t)
	run, calls := scriptedProbe(probeResult{128, "fatal: unable to access '...': Could not resolve host: github.com"})
	var steps [][]string
	err := CheckoutBranch(CheckoutBranchParams{
		RepoDir:    t.TempDir(),
		Branch:     "feature",
		RunNetwork: run,
		RunStep: func(argv []string) int {
			steps = append(steps, argv)
			return 0
		},
		Log: func(string) {},
	})
	if err == nil || !strings.Contains(err.Error(), "ls-remote") {
		t.Fatalf("want an ls-remote error, got %v", err)
	}
	if *calls != 5 {
		t.Fatalf("probe ran %d times, want 5", *calls)
	}
	if len(steps) != 0 {
		t.Fatalf("ran steps after a failed probe: %v", steps)
	}
}
