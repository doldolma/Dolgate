package sftp

import (
	"net"
	"path"
	"testing"

	pkgsftp "github.com/pkg/sftp"

	"dolssh/services/ssh-core/internal/protocol"
)

// onServersWithLinks 는 같은 시험을 두 서버에서 한다. 실제 파일 시스템을 쓰는 서버는 링크 너머로 들어갈 수 있어서 잘못 지우면 정말로
// 지워진다. 메모리 서버는 OpenSSH 처럼 링크와 폴더를 가려서, 폴더 지우기로는 링크를 지울 수 없다.
func onServersWithLinks(t *testing.T, check func(t *testing.T, client *pkgsftp.Client, root string)) {
	t.Run("on a real file system", func(t *testing.T) {
		fixture := newStallable(t, patientWatch)
		check(t, fixture.sftp.Client, fixture.root)
	})
	t.Run("on a strict server", func(t *testing.T) {
		near, far := net.Pipe()
		server := pkgsftp.NewRequestServer(far, pkgsftp.InMemHandler())
		go func() { _ = server.Serve() }()
		client, err := pkgsftp.NewClientPipe(near, near)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = client.Close()
			_ = server.Close()
		})
		check(t, client, "/srv")
	})
}

func putRemoteFile(t *testing.T, client *pkgsftp.Client, name string) {
	t.Helper()
	if err := client.MkdirAll(path.Dir(name)); err != nil {
		t.Fatal(err)
	}
	file, err := client.Create(name)
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
}

func putRemoteLink(t *testing.T, client *pkgsftp.Client, name string, pointsTo string) {
	t.Helper()
	if err := client.Symlink(pointsTo, name); err != nil {
		t.Fatal(err)
	}
}

func wantRemote(t *testing.T, client *pkgsftp.Client, name string, exists bool) {
	t.Helper()
	if _, err := client.Lstat(name); (err == nil) != exists {
		t.Errorf("%s exists = %v, want %v", name, err == nil, exists)
	}
}

// 지우라고 한 것만 지운다. 폴더 안에 다른 폴더로 가는 링크가 있으면 링크만 지우고, 그 폴더의 파일은 남긴다 — rm -rf 와 같다.
func TestDeletingLeavesWhatLinksPointTo(t *testing.T) {
	onServersWithLinks(t, func(t *testing.T, client *pkgsftp.Client, root string) {
		service := New(func(protocol.Event) {})
		service.endpoints["remote"] = &endpointHandle{sftp: client}
		for _, target := range []string{"project", "project/data", "project/readme", "project/broken"} {
			base := path.Join(root, "deleting", path.Base(target))
			at := func(name string) string { return path.Join(base, name) }
			putRemoteFile(t, client, at("mnt/deep/keep.txt"))
			putRemoteFile(t, client, at("project/src/main.go"))
			putRemoteLink(t, client, at("project/data"), at("mnt"))
			putRemoteLink(t, client, at("project/readme"), at("mnt/deep/keep.txt"))
			putRemoteLink(t, client, at("project/broken"), at("nowhere"))

			if err := service.Delete("remote", "req", protocol.SFTPDeletePayload{Paths: []string{at(target)}}); err != nil {
				t.Errorf("delete %s: %v", target, err)
			}
			wantRemote(t, client, at(target), false)
			wantRemote(t, client, at("mnt/deep/keep.txt"), true)
		}
		if err := service.Delete("remote", "req", protocol.SFTPDeletePayload{Paths: []string{path.Join(root, "gone")}}); !isNotExist(err) {
			t.Errorf("deleting what is not there returned %v, want a not-exist error", err)
		}
	})
}

// 폴더로 가는 링크를 파일로 덮어쓸 때도 같다 — 링크 자리에 파일이 들어가고, 그 폴더의 파일은 남는다.
func TestReplacingALinkToAFolderLeavesTheFolder(t *testing.T) {
	onServersWithLinks(t, func(t *testing.T, client *pkgsftp.Client, root string) {
		at := func(name string) string { return path.Join(root, name) }
		putRemoteFile(t, client, at("mnt/keep.txt"))
		putRemoteFile(t, client, at("partial"))
		putRemoteLink(t, client, at("data"), at("mnt"))
		replaced, err := client.Stat(at("data"))
		if err != nil {
			t.Fatal(err)
		}

		remote := remoteFilesystemAccessor{client: client}
		if err := replaceWithPartial(remote, &transferCleanupTracker{}, at("partial"), at("data"), replaced); err != nil {
			t.Error(err)
		}
		if info, err := client.Lstat(at("data")); err != nil || !info.Mode().IsRegular() {
			t.Errorf("the link was not replaced by the file: %v %v", info, err)
		}
		wantRemote(t, client, at("mnt/keep.txt"), true)
	})
}
