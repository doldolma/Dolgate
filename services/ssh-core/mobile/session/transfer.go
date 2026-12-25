package session

import (
	"fmt"
	"path"
	"sync"
	"time"

	sftppkg "github.com/pkg/sftp"

	"dolssh/services/ssh-core/pkg/coretypes"
)

// transferEndpoint is this session's name inside the transfer engine, which can
// hold several servers at once. A phone session only ever has its own.
const transferEndpoint = "session"

// progressInterval is how often the app hears about a running transfer. The
// engine reports every file it touches, and a folder of small ones would send the
// app hundreds of reports a second to draw one line of text.
const progressInterval = 250 * time.Millisecond

// transferJob is one transfer that has not ended yet.
type transferJob struct {
	mu sync.Mutex
	// latest is what the app has not been told yet, if anything.
	latest *coretypes.SFTPTransferProgressPayload
	// partial is the half-written file right now. The engine names it once, when it
	// creates it; the app is told every time, because it may miss that one report.
	partial string

	// ended is closed once result is final.
	ended  chan struct{}
	result coretypes.SFTPTransferProgressPayload
}

func (j *transferJob) report(payload coretypes.SFTPTransferProgressPayload) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if payload.PartialPath != "" {
		j.partial = payload.PartialPath
	}
	payload.PartialPath = j.partial
	j.latest = &payload
}

func (j *transferJob) takeLatest() *coretypes.SFTPTransferProgressPayload {
	j.mu.Lock()
	defer j.mu.Unlock()
	latest := j.latest
	j.latest = nil
	return latest
}

// Transfer copies files between the device and the server, or within the
// server, and returns when that has ended. The outcome — completed, failed or
// cancelled — is the Status of what it returns; the error is only for a transfer
// that could not be started. onProgress is called from this call, never after it
// has returned.
//
// It is the desktop's transfer code (internal/sftp) on this session's channel,
// so a file is written next to its target and swapped in when it is whole, and
// folders, empty files, cancelling and a server that stops answering are handled
// once for both platforms.
func (s *SFTP) Transfer(
	jobID string,
	request coretypes.SFTPTransferStartPayload,
	onProgress func(coretypes.SFTPTransferProgressPayload),
) (coretypes.SFTPTransferProgressPayload, error) {
	var none coretypes.SFTPTransferProgressPayload
	for _, endpoint := range []*coretypes.TransferEndpointPayload{&request.Source, &request.Target} {
		if endpoint.Kind == "remote" {
			endpoint.EndpointID = transferEndpoint
		}
	}
	if folder, err := s.folderInTheWay(request); err != nil {
		return none, err
	} else if folder != "" {
		return coretypes.SFTPTransferProgressPayload{
			Status:    "failed",
			ErrorCode: "is_a_directory",
			ErrorPath: folder,
			Message:   fmt.Sprintf("%s is a folder", folder),
		}, nil
	}

	job := &transferJob{ended: make(chan struct{})}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return none, ErrSFTPClosed
	}
	if _, running := s.transfers[jobID]; running {
		s.mu.Unlock()
		return none, fmt.Errorf("transfer %s is already running", jobID)
	}
	s.transfers[jobID] = job
	s.mu.Unlock()

	defer s.forgetTransfer(jobID)
	if err := s.engine.StartTransfer(jobID, request); err != nil {
		close(job.ended)
		return none, err
	}
	// The app may have cancelled before there was anything to cancel.
	s.mu.Lock()
	_, cancelled := s.cancelled[jobID]
	s.mu.Unlock()
	if cancelled {
		_ = s.engine.CancelTransfer(jobID)
	}

	ticker := time.NewTicker(progressInterval)
	defer ticker.Stop()
	for {
		select {
		case <-job.ended:
			return job.result, nil
		case <-ticker.C:
			if latest := job.takeLatest(); latest != nil && onProgress != nil {
				onProgress(*latest)
			}
		}
	}
}

// CancelTransfer stops a transfer. The engine removes what it had written and,
// when the server no longer answers, ends the transfer without it.
func (s *SFTP) CancelTransfer(jobID string) {
	s.mu.Lock()
	s.cancelled[jobID] = struct{}{}
	s.mu.Unlock()
	_ = s.engine.CancelTransfer(jobID)
}

// folderInTheWay names the folder an upload would have to delete to take its
// place. The phone replaces a file of the same name without asking; it does not
// do that to a folder and everything in it.
func (s *SFTP) folderInTheWay(request coretypes.SFTPTransferStartPayload) (string, error) {
	if request.Source.Kind != "local" || request.Target.Kind != "remote" {
		return "", nil
	}
	for _, item := range request.Items {
		target := path.Join(request.Target.Path, item.Name)
		isFolder, err := ask(s, silenceTimeout, func(client *sftppkg.Client) (bool, error) {
			info, err := client.Stat(target)
			return err == nil && info.IsDir(), nil
		})
		if err != nil {
			return "", err
		}
		if isFolder {
			return target, nil
		}
	}
	return "", nil
}

// onTransferEvent receives what the engine reports about this session's
// transfers.
func (s *SFTP) onTransferEvent(event coretypes.Event) {
	payload, ok := event.Payload.(coretypes.SFTPTransferProgressPayload)
	if !ok {
		return
	}
	s.mu.Lock()
	job := s.transfers[event.JobID]
	s.mu.Unlock()
	if job == nil {
		return
	}
	switch event.Type {
	case coretypes.EventSFTPTransferCompleted, coretypes.EventSFTPTransferFailed, coretypes.EventSFTPTransferCancelled:
		// The engine reports the end of a transfer once.
		job.result = payload
		close(job.ended)
	default:
		job.report(payload)
	}
}

func (s *SFTP) forgetTransfer(jobID string) {
	s.mu.Lock()
	delete(s.transfers, jobID)
	delete(s.cancelled, jobID)
	s.mu.Unlock()
}

// stopTransfers cancels what is still running and waits for it to end, while the
// channel can still be used to remove the half-written files. The engine ends a
// cancelled transfer within about a second even when the server is silent.
func (s *SFTP) stopTransfers(running map[string]*transferJob) {
	for jobID := range running {
		s.CancelTransfer(jobID)
	}
	for _, job := range running {
		<-job.ended
	}
}
