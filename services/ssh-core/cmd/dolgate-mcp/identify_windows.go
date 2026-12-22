//go:build windows

package main

import (
	"errors"
	"net"
	"os"
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Calls golang.org/x/sys/windows does not wrap.
var (
	kernel32                            = windows.NewLazySystemDLL("kernel32.dll")
	crypt32                             = windows.NewLazySystemDLL("crypt32.dll")
	procGetNamedPipeClientComputerNameW = kernel32.NewProc("GetNamedPipeClientComputerNameW")
	procPeekNamedPipe                   = kernel32.NewProc("PeekNamedPipe")
	procCryptMsgGetParam                = crypt32.NewProc("CryptMsgGetParam")
	procCryptMsgClose                   = crypt32.NewProc("CryptMsgClose")
)

// stillActive is the exit code GetExitCodeProcess reports for a running
// process.
const stillActive = 259

// identify reports the program that started the bridge connected on the
// pipe that Dolgate passes as standard input. The client's pid comes from
// Windows (GetNamedPipeClientProcessId), never from what the client sends.
// Without a Dolgate certificate there is nothing packaged mode could check
// in addition.
func identify(bool) (*peer, error) {
	pipe := windows.Handle(os.Stdin.Fd())
	return winSystem{
		client:   func() (uint32, error) { return pipeClient(pipe) },
		self:     os.Executable,
		process:  winProcessInfo,
		path:     processPath,
		sameUser: sameUser,
		signer:   publisher,
	}.identify()
}

// pipeClient returns the pid of the process that opened the pipe. A client on
// another computer is refused: its pid names a process there, not here. Only
// a pipe that names a client computer counts as remote, so a local client is
// never refused by this check.
func pipeClient(pipe windows.Handle) (uint32, error) {
	var computer [256]uint16
	if r, _, _ := procGetNamedPipeClientComputerNameW.Call(uintptr(pipe), uintptr(unsafe.Pointer(&computer[0])), uintptr(len(computer)*2)); r != 0 {
		return 0, errors.New("pipe client on another computer")
	}
	var pid uint32
	if err := windows.GetNamedPipeClientProcessId(pipe, &pid); err != nil {
		return 0, err
	}
	return pid, nil
}

func openProcess(pid uint32) (windows.Handle, error) {
	return windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
}

// winProcessInfo reads the parent and creation time of a running process. A
// process that exited keeps its pid while handles to it are open, so it is
// refused by its exit code.
func winProcessInfo(pid uint32) (winProcess, error) {
	h, err := openProcess(pid)
	if err != nil {
		return winProcess{}, err
	}
	defer windows.CloseHandle(h)
	var code uint32
	if err := windows.GetExitCodeProcess(h, &code); err != nil || code != stillActive {
		return winProcess{}, errors.New("process exited")
	}
	var created, exited, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(h, &created, &exited, &kernel, &user); err != nil {
		return winProcess{}, err
	}
	ppid, err := parentOf(pid)
	if err != nil {
		return winProcess{}, err
	}
	return winProcess{pid: pid, ppid: ppid, created: uint64(created.HighDateTime)<<32 | uint64(created.LowDateTime)}, nil
}

// parentOf reads the pid of the process that created pid from a snapshot of
// the running processes.
func parentOf(pid uint32) (uint32, error) {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(snapshot)
	entry := windows.ProcessEntry32{Size: uint32(unsafe.Sizeof(windows.ProcessEntry32{}))}
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		if entry.ProcessID == pid {
			return entry.ParentProcessID, nil
		}
	}
	return 0, errors.New("process not found")
}

// processPath reads the full path of the executable a process runs.
func processPath(pid uint32) (string, error) {
	h, err := openProcess(pid)
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(h)
	buf := make([]uint16, windows.MAX_LONG_PATH)
	size := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(h, 0, &buf[0], &size); err != nil {
		return "", err
	}
	return windows.UTF16ToString(buf[:size]), nil
}

// sameUser reports whether process pid runs as the user this process runs
// as.
func sameUser(pid uint32) bool {
	own, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return false
	}
	h, err := openProcess(pid)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h)
	var token windows.Token
	if err := windows.OpenProcessToken(h, windows.TOKEN_QUERY, &token); err != nil {
		return false
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	return err == nil && windows.EqualSid(user.User.Sid, own.User.Sid)
}

// publisher reports who signed the executable at path, when Windows trusts
// the signature. Programs that the system vouches for in a catalog (cmd.exe,
// powershell.exe) carry no signature of their own and count as unsigned.
func publisher(path string) (string, bool) {
	file, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", false
	}
	data := &windows.WinTrustData{
		Size:             uint32(unsafe.Sizeof(windows.WinTrustData{})),
		UIChoice:         windows.WTD_UI_NONE,
		RevocationChecks: windows.WTD_REVOKE_NONE, // no network while an agent waits
		UnionChoice:      windows.WTD_CHOICE_FILE,
		StateAction:      windows.WTD_STATEACTION_VERIFY,
		FileOrCatalogOrBlobOrSgnrOrCert: unsafe.Pointer(&windows.WinTrustFileInfo{
			Size:     uint32(unsafe.Sizeof(windows.WinTrustFileInfo{})),
			FilePath: file,
		}),
	}
	verifyErr := windows.WinVerifyTrustEx(windows.InvalidHWND, &windows.WINTRUST_ACTION_GENERIC_VERIFY_V2, data)
	data.StateAction = windows.WTD_STATEACTION_CLOSE
	_ = windows.WinVerifyTrustEx(windows.InvalidHWND, &windows.WINTRUST_ACTION_GENERIC_VERIFY_V2, data)
	if verifyErr != nil {
		return "", false
	}
	name, err := signerName(file)
	return name, err == nil && name != ""
}

// cmsgSignerInfo is the start of CMSG_SIGNER_INFO, all that signerName reads.
type cmsgSignerInfo struct {
	Version      uint32
	Issuer       windows.CertNameBlob
	SerialNumber windows.CryptIntegerBlob
}

// signerName reads the name of the certificate that signed the file: the
// signer's issuer and serial number pick it out of the certificates the
// signature carries.
func signerName(file *uint16) (string, error) {
	var encoding, contentType, formatType uint32
	var store, msg windows.Handle
	if err := windows.CryptQueryObject(windows.CERT_QUERY_OBJECT_FILE, unsafe.Pointer(file),
		windows.CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED, windows.CERT_QUERY_FORMAT_FLAG_BINARY, 0,
		&encoding, &contentType, &formatType, &store, &msg, nil); err != nil {
		return "", err
	}
	defer windows.CertCloseStore(store, 0)
	defer procCryptMsgClose.Call(uintptr(msg))
	const signerInfoParam = 6 // CMSG_SIGNER_INFO_PARAM
	var size uint32
	if r, _, err := procCryptMsgGetParam.Call(uintptr(msg), signerInfoParam, 0, 0, uintptr(unsafe.Pointer(&size))); r == 0 {
		return "", err
	}
	if size < uint32(unsafe.Sizeof(cmsgSignerInfo{})) {
		return "", errors.New("short signer info")
	}
	// Whole words keep the pointers Windows writes into the buffer aligned.
	buf := make([]uint64, (size+7)/8)
	if r, _, err := procCryptMsgGetParam.Call(uintptr(msg), signerInfoParam, 0, uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size))); r == 0 {
		return "", err
	}
	info := (*cmsgSignerInfo)(unsafe.Pointer(&buf[0]))
	want := windows.CertInfo{Issuer: info.Issuer, SerialNumber: info.SerialNumber}
	cert, err := windows.CertFindCertificateInStore(store, windows.X509_ASN_ENCODING|windows.PKCS_7_ASN_ENCODING, 0,
		windows.CERT_FIND_SUBJECT_CERT, unsafe.Pointer(&want), nil)
	runtime.KeepAlive(buf)
	if err != nil {
		return "", err
	}
	defer windows.CertFreeCertificateContext(cert)
	n := windows.CertGetNameString(cert, windows.CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, nil, nil, 0)
	if n <= 1 {
		return "", errors.New("signer has no name")
	}
	name := make([]uint16, n)
	windows.CertGetNameString(cert, windows.CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, nil, &name[0], n)
	return windows.UTF16ToString(name), nil
}

// pipeHandle is the handle under a connection to Dolgate's pipe.
func pipeHandle(conn net.Conn) (windows.Handle, bool) {
	fd, ok := conn.(interface{ Fd() uintptr })
	if !ok {
		return 0, false
	}
	return windows.Handle(fd.Fd()), true
}

// verifyServer accepts a server running as the same user. A release bridge
// also wants the server to be the app it was installed with, so
// <app>\resources\bin\dolgate-mcp.exe talks only to <app>\dolgate.exe.
// Dolgate has no certificate on Windows, so its place stands in for a
// signature. Like on the other platforms that keeps out other users and
// other programs at the pipe, not code running as the same user.
func verifyServer(conn net.Conn) error {
	pipe, ok := pipeHandle(conn)
	if !ok {
		return errUnverified
	}
	var pid uint32
	if err := windows.GetNamedPipeServerProcessId(pipe, &pid); err != nil || pid == 0 || !sameUser(pid) {
		return errUnverified
	}
	if releaseBuild != "true" {
		return nil
	}
	self, err := os.Executable()
	if err != nil {
		return errUnverified
	}
	app, err := processPath(pid)
	if err != nil || !strings.EqualFold(app, dolgateExeWindows(self)) {
		return errUnverified
	}
	return nil
}
