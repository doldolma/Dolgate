//go:build cgo

package main

/*
#cgo LDFLAGS: -framework CoreFoundation -framework Security
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <libproc.h>
#include <sys/socket.h>
#include <sys/un.h>

static int copyString(CFDictionaryRef info, CFStringRef key, char *out, size_t size) {
	CFTypeRef value = CFDictionaryGetValue(info, key);
	return value && CFGetTypeID(value) == CFStringGetTypeID() &&
		CFStringGetCString((CFStringRef)value, out, (CFIndex)size, kCFStringEncodingUTF8);
}

// codeSigner copies the team and signing identifier of a running program,
// chosen by audit token or else by pid, when its signature is valid and
// chains to Apple. It returns 1 on success.
static int codeSigner(const audit_token_t *token, pid_t pid, char *team, char *identifier, size_t size) {
	const void *key = token ? kSecGuestAttributeAudit : kSecGuestAttributePid;
	const void *value = token ? (CFTypeRef)CFDataCreate(NULL, (const UInt8 *)token, sizeof(*token))
		: (CFTypeRef)CFNumberCreate(NULL, kCFNumberIntType, &pid);
	if (!value) return 0;
	CFDictionaryRef attributes = CFDictionaryCreate(NULL, &key, &value, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	CFRelease(value);
	if (!attributes) return 0;
	SecCodeRef code = NULL;
	OSStatus status = SecCodeCopyGuestWithAttributes(NULL, attributes, kSecCSDefaultFlags, &code);
	CFRelease(attributes);
	if (status != errSecSuccess) return 0;
	SecRequirementRef anchor = NULL;
	CFDictionaryRef info = NULL;
	int ok = SecRequirementCreateWithString(CFSTR("anchor apple generic"), kSecCSDefaultFlags, &anchor) == errSecSuccess &&
		SecCodeCheckValidity(code, kSecCSDefaultFlags, anchor) == errSecSuccess &&
		SecCodeCopySigningInformation(code, kSecCSSigningInformation | kSecCSDynamicInformation, &info) == errSecSuccess &&
		info && copyString(info, kSecCodeInfoTeamIdentifier, team, size) && copyString(info, kSecCodeInfoIdentifier, identifier, size);
	if (info) CFRelease(info);
	if (anchor) CFRelease(anchor);
	CFRelease(code);
	return ok;
}
*/
import "C"

import (
	"net"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

// signerOf returns who signed the program with this audit token, or the
// program with this pid when token is nil.
func signerOf(token *C.audit_token_t, pid int) (signer, bool) {
	var team, id [512]C.char
	if C.codeSigner(token, C.pid_t(pid), &team[0], &id[0], C.size_t(len(team))) == 0 {
		return signer{}, false
	}
	return signer{team: C.GoString(&team[0]), id: C.GoString(&id[0])}, true
}

func peerToken(fd int) (C.audit_token_t, bool) {
	var token C.audit_token_t
	size := C.socklen_t(unsafe.Sizeof(token))
	ok := C.getsockopt(C.int(fd), C.SOL_LOCAL, C.LOCAL_PEERTOKEN, unsafe.Pointer(&token), &size) == 0 &&
		size == C.socklen_t(unsafe.Sizeof(token))
	return token, ok
}

// The audit token holds the effective uid at index 1, the pid at index 5 and
// the pid version at index 7, which is the version in process.
func tokenUID(token C.audit_token_t) uint32    { return uint32(token.val[1]) }
func tokenPID(token C.audit_token_t) int       { return int(token.val[5]) }
func tokenVersion(token C.audit_token_t) int32 { return int32(token.val[7]) }

func pidPath(pid int) (string, bool) {
	var path [C.PROC_PIDPATHINFO_MAXSIZE]byte
	n := C.proc_pidpath(C.int(pid), unsafe.Pointer(&path[0]), C.uint32_t(len(path)))
	if n <= 0 {
		return "", false
	}
	return string(path[:n]), true
}

// uniqueIdentifiers is the kernel's struct proc_uniqidentifierinfo, read
// with PROC_PIDUNIQIDENTIFIERINFO. The SDK leaves both out.
type uniqueIdentifiers struct {
	uuid           [16]byte
	uniqueID       uint64
	parentUniqueID uint64
	version        int32
	forkVersion    int32 // p_orig_ppidversion, reserved and 0 before macOS 15.4
	_              [2]uint64
}

const pidUniqueIdentifierInfo = 17

func processInfo(pid int) (process, bool) {
	var info C.struct_proc_bsdinfo
	size := C.int(unsafe.Sizeof(info))
	if C.proc_pidinfo(C.int(pid), C.PROC_PIDTBSDINFO, 0, unsafe.Pointer(&info), size) != size {
		return process{}, false
	}
	var ids uniqueIdentifiers
	idSize := C.int(unsafe.Sizeof(ids))
	if C.proc_pidinfo(C.int(pid), pidUniqueIdentifierInfo, 0, unsafe.Pointer(&ids), idSize) != idSize {
		return process{}, false
	}
	return process{
		pid:            pid,
		ppid:           int(info.pbi_ppid),
		start:          [2]uint64{uint64(info.pbi_start_tvsec), uint64(info.pbi_start_tvusec)},
		uniqueID:       ids.uniqueID,
		parentUniqueID: ids.parentUniqueID,
		version:        ids.version,
		forkVersion:    ids.forkVersion,
	}, true
}

// system reads the running processes of this Mac. A kernel that records
// fork versions records one for this process too: Dolgate forked it.
func system() (processTable, bool) {
	self, ok := processInfo(os.Getpid())
	return processTable{
		process:      processInfo,
		path:         pidPath,
		signer:       func(pid int) (signer, bool) { return signerOf(nil, pid) },
		writable:     othersCanChange,
		forkVersions: self.forkVersion != 0,
	}, ok
}

// othersCanChange reports whether a user other than this one and root can
// change the unsigned program at exe: the file, its folder or, for an
// approval that covers every version, the folder the versions sit in. A
// group that may write counts as others: macOS puts every user in staff.
func othersCanChange(exe string) bool {
	euid := uint32(os.Geteuid())
	check := func(name string, folder bool) bool {
		var st syscall.Stat_t
		if syscall.Stat(name, &st) != nil {
			return false
		}
		return othersCanWrite(fileInfo{uid: st.Uid, gid: st.Gid, mode: uint32(st.Mode)}, folder, euid, nil)
	}
	if check(exe, false) || check(filepath.Dir(exe), true) {
		return true
	}
	if dir, ok := unsignedFolder(exe); ok {
		return check(dir, true)
	}
	return false
}

// identify reports the program that started the bridge connected on
// descriptor 3. Dolgate passes the accepted socket there, so the peer comes
// from the kernel and never from what the client sends. The kernel fills in
// the peer's audit token when it is asked, so a process that connected and
// then ran exec of the bridge passes as the bridge: what it cannot change is
// the process that forked it, which describe checks.
func identify(packaged bool) (*peer, error) {
	token, ok := peerToken(3)
	if !ok || tokenUID(token) != uint32(os.Geteuid()) {
		return nil, errUnidentified
	}
	pid := tokenPID(token)
	bridgePath, ok := pidPath(pid)
	selfPath, selfOK := pidPath(os.Getpid())
	if !ok || !selfOK || bridgePath != selfPath {
		return nil, errUnidentified
	}
	if _, signed := signerOf(&token, 0); packaged && !signed {
		return nil, errUnidentified
	}
	procs, ok := system()
	if !ok {
		return nil, errUnidentified
	}
	return procs.describe(pid, tokenVersion(token))
}

// verifyServer accepts a server running as the same user. When the bridge
// is signed, which release builds must be, the server must be signed by the
// same team as com.electron.dolgate. That keeps out other users and unsigned
// programs, not code of the same user: the token describes the process that
// made the socket as it is now, so that process can run exec of the signed
// app after making it, and an Electron app whose fuses allow it runs any
// script as Node.
func verifyServer(conn net.Conn) error {
	sc, ok := conn.(syscall.Conn)
	if !ok {
		return errUnverified
	}
	raw, err := sc.SyscallConn()
	if err != nil {
		return errUnverified
	}
	var token C.audit_token_t
	if err := raw.Control(func(fd uintptr) { token, ok = peerToken(int(fd)) }); err != nil || !ok || tokenUID(token) != uint32(os.Geteuid()) {
		return errUnverified
	}
	self, signed := signerOf(nil, os.Getpid())
	if !signed {
		if releaseBuild == "true" {
			return errUnverified
		}
		return nil
	}
	app, ok := signerOf(&token, 0)
	if !ok || app.team != self.team || app.id != "com.electron.dolgate" {
		return errUnverified
	}
	return nil
}
