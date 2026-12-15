package gitx

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const dnsFailure = "fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com\n"

func longProbeDelays(t *testing.T) {
	t.Helper()
	prev := NetworkRetryDelays
	NetworkRetryDelays = []time.Duration{time.Hour, time.Hour}
	t.Cleanup(func() { NetworkRetryDelays = prev })
}

// Cancelling the context ends a backoff wait at once, without another attempt.
func TestRetryNetworkStopsWaitingOnCancel(t *testing.T) {
	longProbeDelays(t)
	ctx, cancel := context.WithCancel(context.Background())
	var calls atomic.Int32
	start := time.Now()
	code, _, err := RetryNetwork(ctx, func() (int, string) {
		calls.Add(1)
		return 128, dnsFailure
	}, func(time.Duration, int, int) {
		go cancel()
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if code != 128 || calls.Load() != 1 {
		t.Fatalf("code=%d calls=%d, want 128 and 1", code, calls.Load())
	}
	if time.Since(start) > 5*time.Second {
		t.Fatalf("returned after %s", time.Since(start))
	}
}

func TestRetryNetworkDoesNotStartWhenCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, _, err := RetryNetwork(ctx, func() (int, string) {
		t.Fatal("ran a step on a cancelled context")
		return 0, ""
	}, nil)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v", err)
	}
}

// A checkout abandoned while its probe waits to retry runs no further step.
func TestCheckoutBranchAbandonedDuringProbeRetry(t *testing.T) {
	longProbeDelays(t)
	ctx, cancel := context.WithCancel(context.Background())
	var steps atomic.Int32
	done := make(chan error, 1)
	go func() {
		done <- CheckoutBranch(CheckoutBranchParams{
			RepoDir: t.TempDir(),
			Branch:  "feature",
			Ctx:     ctx,
			RunNetwork: func([]string) (int, string) {
				return 128, dnsFailure
			},
			RunStep: func([]string) int { steps.Add(1); return 0 },
			Log: func(m string) {
				if strings.Contains(m, "retrying") {
					cancel()
				}
			},
		})
	}()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) || !strings.Contains(err.Error(), "feature") {
			t.Fatalf("err = %v, want an abandoned checkout of feature", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("checkout kept waiting after its context was cancelled")
	}
	if steps.Load() != 0 {
		t.Fatalf("ran %d steps after cancel", steps.Load())
	}
}

// The fetch right after a successful probe gets the same retry policy.
func TestCheckoutBranchRetriesTheFetch(t *testing.T) {
	noProbeDelays(t)
	var fetches int
	var checkouts [][]string
	err := CheckoutBranch(CheckoutBranchParams{
		RepoDir: t.TempDir(),
		Branch:  "feature",
		RunNetwork: func(argv []string) (int, string) {
			switch {
			case contains(argv, "ls-remote"):
				return 0, ""
			case contains(argv, "fetch"):
				fetches++
				if fetches < 3 {
					return 128, "error: RPC failed; curl 56 Connection reset by peer\n"
				}
				return 0, ""
			}
			t.Fatalf("unexpected network step %v", argv)
			return 1, ""
		},
		RunStep: func(argv []string) int {
			checkouts = append(checkouts, argv)
			return 0
		},
		Log: func(string) {},
	})
	if err != nil {
		t.Fatal(err)
	}
	if fetches != 3 {
		t.Fatalf("fetch ran %d times, want 3", fetches)
	}
	if len(checkouts) != 1 || !contains(checkouts[0], "checkout") {
		t.Fatalf("steps after the fetch: %v", checkouts)
	}
}

// Same for the default-branch fetch when the branch is not on the remote.
func TestCheckoutBranchRetriesTheDefaultBranchFetch(t *testing.T) {
	noProbeDelays(t)
	var fetches int
	err := CheckoutBranch(CheckoutBranchParams{
		RepoDir: t.TempDir(),
		Branch:  "feature",
		RunNetwork: func(argv []string) (int, string) {
			if contains(argv, "ls-remote") {
				return lsRemoteNoMatch, "something about RPC failed that is not a retry"
			}
			fetches++
			if fetches == 1 {
				return 128, dnsFailure
			}
			return 0, ""
		},
		RunStep: func([]string) int { return 0 },
		Log:     func(string) {},
	})
	if err != nil {
		t.Fatal(err)
	}
	if fetches != 2 {
		t.Fatalf("default-branch fetch ran %d times, want 2", fetches)
	}
}

func contains(argv []string, s string) bool {
	for _, a := range argv {
		if a == s {
			return true
		}
	}
	return false
}

// A step killed because ctx was cancelled fails with output that is not a
// network error; it must read as abandoned, not as a failed checkout.
func TestRetryNetworkReportsAKilledStepAsCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	code, _, err := RetryNetwork(ctx, func() (int, string) {
		cancel()
		return 137, ""
	}, nil)
	if !errors.Is(err, context.Canceled) || code != 137 {
		t.Fatalf("code=%d err=%v, want 137 and context.Canceled", code, err)
	}
}

// The checkout and stash go through WriteTree, which can refuse them.
func TestCheckoutBranchWritesTheTreeThroughWriteTree(t *testing.T) {
	var steps []string
	var wrote []string
	err := CheckoutBranch(CheckoutBranchParams{
		RepoDir: t.TempDir(),
		Branch:  "feature-x",
		RunStep: func(argv []string) int {
			steps = append(steps, strings.Join(argv, " "))
			return 0
		},
		RunNetwork: func(argv []string) (int, string) { return 0, "" },
		Log:        func(string) {},
		WriteTree: func(ctx context.Context, step string, write func() int) (int, error) {
			wrote = append(wrote, step)
			return -1, context.Canceled
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want an abandoned checkout", err)
	}
	if len(wrote) != 1 || wrote[0] != "checkout refs/remotes/origin/feature-x" {
		t.Fatalf("WriteTree steps = %v", wrote)
	}
	if len(steps) != 0 {
		t.Fatalf("ran tree steps outside WriteTree: %v", steps)
	}
}
