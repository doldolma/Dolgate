package sftp

import (
	"io"
	"net"
	"os"
	"strings"
	"sync"
	"testing"

	pkgsftp "github.com/pkg/sftp"

	"dolssh/services/ssh-core/internal/protocol"
)

func TestBuildSudoInstallCommand(t *testing.T) {
	got := buildSudoInstallCommand("sudo -S -p ''", "0644", "/tmp/.dolgate-edit-1.tmp", "/etc/nginx/nginx.conf")
	want := "sudo -S -p '' install -m 0644 -- '/tmp/.dolgate-edit-1.tmp' '/etc/nginx/nginx.conf'"
	if got != want {
		t.Fatalf("unexpected command:\n got: %s\nwant: %s", got, want)
	}

	gotRoot := buildSudoInstallCommand("", "0600", "/tmp/x", "/root/secret")
	if strings.HasPrefix(gotRoot, "sudo") {
		t.Fatalf("root command must not be prefixed with sudo: %s", gotRoot)
	}
	if !strings.Contains(gotRoot, "install -m 0600 -- '/tmp/x' '/root/secret'") {
		t.Fatalf("unexpected root command: %s", gotRoot)
	}

	// A single quote embedded in a path must be escaped so it cannot break out.
	gotInjection := buildSudoInstallCommand("", "0644", "/tmp/x", "/tmp/a'; touch pwned; '")
	if !strings.Contains(gotInjection, `'"'"'`) {
		t.Fatalf("embedded quote was not escaped, command is injectable: %s", gotInjection)
	}
}

func TestSudoInvocationKeepsPasswordOnStdin(t *testing.T) {
	s := New(func(protocol.Event) {})
	handle := &endpointHandle{}

	prefix, stdin := s.sudoInvocation("missing-endpoint", handle, "hunter2")
	if prefix != "sudo -S -p ''" {
		t.Fatalf("expected password sudo prefix, got %q", prefix)
	}
	if string(stdin) != "hunter2\n" {
		t.Fatalf("expected password on stdin, got %q", string(stdin))
	}
	if strings.Contains(prefix, "hunter2") {
		t.Fatal("password must never appear in the command string")
	}

	prefixNoPw, stdinNoPw := s.sudoInvocation("missing-endpoint", handle, "")
	if prefixNoPw != "sudo -n" || stdinNoPw != nil {
		t.Fatalf("expected non-interactive sudo with no stdin, got %q / %q", prefixNoPw, string(stdinNoPw))
	}

	handle.sudoPassword = "cached"
	prefixCached, stdinCached := s.sudoInvocation("missing-endpoint", handle, "")
	if prefixCached != "sudo -S -p ''" || string(stdinCached) != "cached\n" {
		t.Fatalf("expected cached password on stdin, got %q / %q", prefixCached, string(stdinCached))
	}
}

// permissionWatch 는 파일에 내용이 들어올 때마다 그 파일의 권한을 알리는 서버다. 권한을 정한 적이 없으면 0 이다.
type permissionWatch struct {
	pkgsftp.FileWriter
	pkgsftp.FileCmder
	modes   sync.Map
	written chan os.FileMode
}

type watchedFile struct {
	io.WriterAt
	onWrite func()
}

func (file watchedFile) WriteAt(content []byte, offset int64) (int, error) {
	file.onWrite()
	return file.WriterAt.WriteAt(content, offset)
}

func (watch *permissionWatch) Filewrite(request *pkgsftp.Request) (io.WriterAt, error) {
	file, err := watch.FileWriter.Filewrite(request)
	return watchedFile{file, func() {
		mode, _ := watch.modes.LoadOrStore(request.Filepath, os.FileMode(0))
		watch.written <- mode.(os.FileMode)
	}}, err
}

func (watch *permissionWatch) Filecmd(request *pkgsftp.Request) error {
	if request.Method == "Setstat" && request.AttrFlags().Permissions {
		watch.modes.Store(request.Filepath, request.Attributes().FileMode().Perm())
	}
	return watch.FileCmder.Filecmd(request)
}

// 저장하는 동안 임시 파일은 나만 읽는다. 서버가 새 파일에 주는 권한이면 다른 계정도 읽고, 연결이 끊기면 그대로 남는다.
func TestSavingKeepsTheTemporaryFilePrivate(t *testing.T) {
	for name, sudoPassword := range map[string]string{"next to the file": "", "through sudo": "secret"} {
		t.Run(name, func(t *testing.T) {
			files := pkgsftp.InMemHandler()
			watch := &permissionWatch{FileWriter: files.FilePut, FileCmder: files.FileCmd, written: make(chan os.FileMode, 8)}
			files.FilePut, files.FileCmd = watch, watch
			near, far := net.Pipe()
			server := pkgsftp.NewRequestServer(far, files)
			go func() { _ = server.Serve() }()
			defer server.Close()
			client, err := pkgsftp.NewClientPipe(near, near)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			for _, folder := range []string{"/srv", "/tmp"} {
				if err := client.MkdirAll(folder); err != nil {
					t.Fatal(err)
				}
			}
			commands, _, stop := newFakeExecClient(t, successExecHandler)
			defer stop()
			defer commands.Close()

			service := New(func(protocol.Event) {})
			service.endpoints["remote"] = &endpointHandle{client: commands, sftp: client}
			if err := service.WriteFile("remote", "save", protocol.SFTPWriteFilePayload{
				Path: "/srv/app.env", Content: "TOKEN=1", Mode: 0o640, SudoPassword: sudoPassword,
			}); err != nil {
				t.Fatal(err)
			}
			if mode := <-watch.written; mode != 0o600 {
				t.Errorf("the temporary file was written with mode %o, want 600", mode)
			}
			if left, err := client.ReadDir("/tmp"); err != nil || len(left) != 0 {
				t.Errorf("left in /tmp: %v, %v", left, err)
			}
			if mode, _ := watch.modes.Load("/srv/.app.env.dolgate-tmp"); sudoPassword == "" && mode != os.FileMode(0o640) {
				t.Errorf("the saved file has mode %v, want 640", mode)
			}
		})
	}
}
