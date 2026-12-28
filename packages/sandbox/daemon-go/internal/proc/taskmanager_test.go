package proc

import (
	"sync"
	"syscall"
	"testing"
	"time"
)

// TestConcurrentKillDuringSpawnDoesNotRace exercises the window between a
// task becoming visible in the manager's map and its pid being recorded:
// Spawn adds the task before cmd.Start() returns, so a concurrent Kill can
// read task.pid while startPipe is still writing it. Run with -race.
func TestConcurrentKillDuringSpawnDoesNotRace(t *testing.T) {
	m := NewTaskManager(TaskManagerDeps{LogsDir: t.TempDir()})
	defer m.Shutdown()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		m.Spawn(TaskSpec{Command: "sleep 1", Mode: "pipe"})
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 200; i++ {
			for _, s := range m.List(nil) {
				m.Kill(s.ID, syscall.SIGTERM)
			}
		}
	}()
	wg.Wait()
}

// TestSpawnUnlessLogNameRunningIsAtomic exercises N concurrent requests for
// the same LogName: a naive "check RunningByLogName, then Spawn" sequence
// races and lets more than one through, which is exactly the double
// dev-server-process bug this method exists to close.
func TestSpawnUnlessLogNameRunningIsAtomic(t *testing.T) {
	m := NewTaskManager(TaskManagerDeps{LogsDir: t.TempDir()})
	defer m.Shutdown()

	const n = 20
	var wg sync.WaitGroup
	var mu sync.Mutex
	started := 0
	wg.Add(n)
	for i := 0; i < n; i++ {
		go func() {
			defer wg.Done()
			_, alreadyRunning := m.SpawnUnlessLogNameRunning(TaskSpec{
				Command: "sleep 1", Mode: "pipe", LogName: "dev",
			})
			if !alreadyRunning {
				mu.Lock()
				started++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()

	if started != 1 {
		t.Fatalf("expected exactly 1 spawn to win the race, got %d", started)
	}
}

// TestFinishedReturnsOnCancelNotOnlyOnTaskDone guards against a caller
// (routes/tasks.go's SSE stream) parking a goroutine forever when its client
// disconnects from a background task with no TimeoutMs (a dev server): the
// wait must be cut short by cancel rather than only by the task's own done
// channel.
func TestFinishedReturnsOnCancelNotOnlyOnTaskDone(t *testing.T) {
	m := NewTaskManager(TaskManagerDeps{LogsDir: t.TempDir()})
	defer m.Shutdown()

	task := m.Spawn(TaskSpec{Command: "sleep 5", Mode: "pipe"})

	cancel := make(chan struct{})
	close(cancel)

	done := make(chan bool, 1)
	go func() {
		_, ok := m.Finished(task.ID, cancel)
		done <- ok
	}()

	select {
	case ok := <-done:
		if ok {
			t.Fatalf("expected Finished to report false on cancel, got true")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Finished did not return promptly on cancel")
	}

	m.Kill(task.ID, syscall.SIGKILL)
}

// A replacement task waits on the old task's done before it writes its header,
// so the old task's flush must come first: after the header, it would land
// under the new task and drain the new task's held tail.
func TestFinalizeFlushesBeforeAReplacementHeader(t *testing.T) {
	var mu sync.Mutex
	var events []string
	record := func(e string) {
		mu.Lock()
		events = append(events, e)
		mu.Unlock()
	}
	m := NewTaskManager(TaskManagerDeps{
		LogsDir: t.TempDir(),
		BroadcastChunk: func(source, stream, data string, tee bool) {
			if stream == "" {
				record("header")
			}
		},
		FlushChunks: func(source string) {
			// Slow, so a replacement that did not wait would write its
			// header first.
			time.Sleep(50 * time.Millisecond)
			record("flush")
		},
	})
	defer m.Shutdown()

	first := m.Spawn(TaskSpec{Command: "sleep 5", Mode: "pipe", LogName: "dev"})
	m.Spawn(TaskSpec{Command: "sleep 5", Mode: "pipe", LogName: "dev", ReplaceByLogName: true})
	if _, ok := m.Finished(first.ID, nil); !ok {
		t.Fatal("first task not found")
	}
	mu.Lock()
	defer mu.Unlock()
	want := []string{"header", "flush", "header"}
	if len(events) < 3 || events[0] != want[0] || events[1] != want[1] || events[2] != want[2] {
		t.Fatalf("events = %v, want %v first", events, want)
	}
}
