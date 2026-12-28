package setup

import (
	"context"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
)

// SpawnStep runs `sh -c cmd` for USER-owned commands (start script, /exec,
// /bash). Daemon-owned steps must use SpawnStepArgv instead — a config-supplied
// clone URL or branch name interpolated into a shell string is injectable.
func SpawnStep(cmd string, onChunk func(data string), extraEnv map[string]string) int {
	return SpawnStepArgv([]string{"sh", "-c", cmd}, onChunk, extraEnv)
}

// SpawnStepArgv spawns argv directly — no shell — streaming merged
// stdout+stderr to onChunk and returning the exit code. Extra env is merged over
// the daemon's, plus corepack strict-off and download-prompt-off.
func SpawnStepArgv(argv []string, onChunk func(data string), extraEnv map[string]string) int {
	return SpawnStepArgvContext(context.Background(), argv, onChunk, extraEnv)
}

// SpawnStepArgvContext is SpawnStepArgv that SIGKILLs the step's process group
// when ctx is done, and does not start it if ctx is already done. Only for
// steps that are safe to cut off: a git network step (ls-remote, fetch, the
// clone of a tree that is not the user's yet), never one writing their tree.
func SpawnStepArgvContext(ctx context.Context, argv []string, onChunk func(data string), extraEnv map[string]string) int {
	if len(argv) == 0 {
		onChunk("spawn error: empty argv\r\n")
		return -1
	}
	if err := ctx.Err(); err != nil {
		return -1
	}
	c := exec.Command(argv[0], argv[1:]...)
	env := map[string]string{}
	for _, kv := range os.Environ() {
		if i := strings.IndexByte(kv, '='); i >= 0 {
			env[kv[:i]] = kv[i+1:]
		}
	}
	env["COREPACK_ENABLE_STRICT"] = "0"
	env["COREPACK_ENABLE_DOWNLOAD_PROMPT"] = "0"
	for k, v := range extraEnv {
		env[k] = v
	}
	flat := make([]string, 0, len(env))
	for k, v := range env {
		flat = append(flat, k+"="+v)
	}
	c.Env = flat
	c.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	stdout, _ := c.StdoutPipe()
	stderr, _ := c.StderrPipe()
	if err := c.Start(); err != nil {
		onChunk("spawn error: " + err.Error() + "\r\n")
		return -1
	}
	// The whole group: git hands the transfer to git-remote-https, which
	// holds the pipes too.
	exited := make(chan struct{})
	if ctx.Done() != nil {
		pid := c.Process.Pid
		go func() {
			select {
			case <-ctx.Done():
				_ = syscall.Kill(-pid, syscall.SIGKILL)
			case <-exited:
			}
		}()
	}
	var wg sync.WaitGroup
	read := func(r interface{ Read([]byte) (int, error) }) {
		defer wg.Done()
		buf := make([]byte, 8192)
		for {
			n, err := r.Read(buf)
			if n > 0 {
				onChunk(string(buf[:n]))
			}
			if err != nil {
				return
			}
		}
	}
	wg.Add(2)
	go read(stdout)
	go read(stderr)
	wg.Wait()
	err := c.Wait()
	close(exited)
	if err == nil {
		return 0
	}
	if exitErr, ok := err.(*exec.ExitError); ok {
		if ws, ok := exitErr.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
			return 128 + int(ws.Signal())
		}
		return exitErr.ExitCode()
	}
	return -1
}
