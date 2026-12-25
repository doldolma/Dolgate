package sftp

import (
	"os"

	sftppkg "github.com/pkg/sftp"
)

// 이미 있는 파일을 덮어쓰는 규칙이다. 새 내용은 곁에 임시 파일로 다 받은 뒤 한 번에 바꾼다 — 중간에 끊겨도 원래 파일은 그대로다.
// 다만 그렇게 바꾼 것은 새 파일이라, 원래 파일이 갖고 있던 것(권한·주인·그룹)은 옮겨 주어야 남는다.

// keepReplacedAttributes 는 덮어쓸 파일의 주인·그룹·권한을 새 파일에 옮긴다. 내용을 쓰기 전에 부른다 — 나만 읽던 파일의 새 내용이
// 잠깐이라도 남에게 보이지 않게. 주인은 root 만 바꿀 수 있어, 안 되면 그룹이라도 맞춘다.
func keepReplacedAttributes(targetFS filesystemAccessor, partialPath string, replaced os.FileInfo) {
	if uid, gid := fileInfoIDs(replaced); uid != nil && gid != nil {
		if targetFS.Chown(partialPath, *uid, *gid) != nil {
			if created, err := targetFS.Stat(partialPath); err == nil {
				if mine, _ := fileInfoIDs(created); mine != nil {
					_ = targetFS.Chown(partialPath, *mine, *gid)
				}
			}
		}
	}
	// 권한을 알려 주지 않는 서버에서는 0 으로 보인다. 그대로 옮기면 아무도 못 읽는 파일이 된다.
	if stat, ok := replaced.Sys().(*sftppkg.FileStat); ok && stat.Mode == 0 {
		return
	}
	_ = targetFS.Chmod(partialPath, replaced.Mode().Perm())
}

// replaceWithPartial 은 다 받은 임시 파일로 원래 파일을 바꾼다. 한 번에 바꾸지 못하는 서버에서만 지우고 옮긴다.
func replaceWithPartial(
	targetFS filesystemAccessor,
	cleanupTracker *transferCleanupTracker,
	partialPath string,
	targetPath string,
	replaced os.FileInfo,
) error {
	if !replaced.IsDir() {
		err := targetFS.Replace(partialPath, targetPath)
		if err == nil || classifyTransferError(err) == transferErrorConnectionLost {
			return annotateTransferError("target_rename", targetPath, err)
		}
	}
	if err := removePath(targetFS, targetPath); err != nil && !isNotExist(err) {
		return annotateTransferError("target_remove", targetPath, err)
	}
	// 원래 파일을 지웠으니 이제 임시 파일이 하나뿐인 내용이다. 이름을 바꾸지 못해도 지우지 않는다.
	cleanupTracker.Forget(partialPath)
	return annotateTransferError("target_rename", targetPath, targetFS.Rename(partialPath, targetPath))
}
