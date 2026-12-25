package sftp

import (
	"context"
	"sync"
	"time"

	"dolssh/services/ssh-core/internal/protocol"
	"dolssh/services/ssh-core/internal/sshconn"
)

// 전송은 서버의 답을 끝없이 기다린다(pkg/sftp). 서버가 멈추거나 연결이 답 없이 사라지면 전송도 취소도 끝나지 않으므로, 전송마다
// 하나가 곁에서 지켜본다.
const (
	// transferCancelGrace 는 취소한 전송이 스스로 정리하고 끝나기를 기다리는 시간이다. 넘기면 화면에는 취소됐다고 먼저 알린다.
	transferCancelGrace = time.Second
	// transferStallTimeout 은 한 바이트도 옮기지 못하고 서버에서 아무것도 오지 않는 상태를 얼마나 참을지다. 느린 디스크가 깨어나거나
	// 큰 파일을 마저 쓰는 시간보다 길게 잡는다. 연결이 아예 죽은 것은 이보다 먼저 안다(터미널과 같은 확인).
	transferStallTimeout = 2 * time.Minute
)

// transferOutlet 은 전송 하나의 소식이 나가는 곳이다. 끝을 한 번 알리면 그 뒤로는 아무것도 내보내지 않는다 — 답 없는 서버를 기다리며
// 남아 있던 작업이 나중에 깨어나 "전송 중" 이나 두 번째 끝을 알리지 않게 한다.
type transferOutlet struct {
	mu    sync.Mutex
	ended bool
	emit  EventEmitter
	// left 는 지우지 못하고 남은 임시 파일이다. 실패·취소를 알릴 때 함께 알려, 앱이 그 서버에 다음에 붙을 때 지운다.
	left func() string
}

func (o *transferOutlet) send(event protocol.Event) {
	terminal := event.Type == protocol.EventSFTPTransferCompleted ||
		event.Type == protocol.EventSFTPTransferFailed ||
		event.Type == protocol.EventSFTPTransferCancelled
	o.mu.Lock()
	if o.ended {
		o.mu.Unlock()
		return
	}
	o.ended = terminal
	o.mu.Unlock()
	if payload, ok := event.Payload.(protocol.SFTPTransferProgressPayload); ok && terminal && o.left != nil {
		payload.PartialPath = o.left()
		event.Payload = payload
	}
	o.emit(event)
}

// transferLedger 는 항목마다 어떻게 끝났는지다. 전송이 서버를 기다리며 서 있을 때 지켜보던 쪽이 무엇이 남았는지를 대신 알린다 — 앱의
// 다시 시도는 실패한 항목만 다시 보낸다.
type transferLedger struct {
	mu        sync.Mutex
	items     []protocol.TransferItemPayload
	settled   map[int]bool
	failed    []protocol.TransferFailedItemPayload
	completed int
}

func newTransferLedger(items []protocol.TransferItemPayload) *transferLedger {
	return &transferLedger{items: items, settled: make(map[int]bool, len(items))}
}

func (l *transferLedger) complete(index int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.settled[index] = true
	l.completed++
}

func (l *transferLedger) fail(index int, err error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.settled[index] = true
	l.failed = append(l.failed, toTransferFailedItem(l.items[index], annotateTransferItem(err, l.items[index].Name)))
}

func (l *transferLedger) isSettled(index int) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.settled[index]
}

func (l *transferLedger) result() ([]protocol.TransferFailedItemPayload, int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]protocol.TransferFailedItemPayload(nil), l.failed...), l.completed
}

// abandon 은 아직 끝나지 않은 항목을 모두 err 로 실패시킨 결과다.
func (l *transferLedger) abandon(err error) ([]protocol.TransferFailedItemPayload, int) {
	for index := range l.items {
		if !l.isSettled(index) {
			l.fail(index, err)
		}
	}
	return l.result()
}

// transferWatchTiming 은 지켜보는 간격이다(시험이 줄인다).
type transferWatchTiming struct {
	interval     time.Duration
	probeTimeout time.Duration
	maxFailures  int
	stall        time.Duration
	cancelGrace  time.Duration
}

var defaultTransferWatchTiming = transferWatchTiming{
	interval:     sshconn.KeepAliveInterval,
	probeTimeout: sshconn.KeepAliveProbeTimeout,
	maxFailures:  sshconn.KeepAliveMaxFailures,
	stall:        transferStallTimeout,
	cancelGrace:  transferCancelGrace,
}

// watchTransfer 는 전송이 끝날 때까지(done) 곁에서 지켜본다.
//
//   - 취소했는데 곧 끝나지 않으면 취소됐다고 알린다. 남은 작업은 서버가 답하거나 연결이 닫힐 때 스스로 끝난다.
//   - 옮기는 것이 멎으면 서버가 살아 있는지 묻는다. 답이 잇달아 없으면 그 연결을 닫고 실패로 끝낸다.
//   - 서버는 살아 있는데 오래 아무것도 오가지 않아도 실패로 끝낸다. 연결은 멀쩡하므로 닫지 않는다.
func (s *Service) watchTransfer(ctx context.Context, jobID string, handle *transferHandle, remotes []*endpointHandle, done <-chan struct{}, timing transferWatchTiming) {
	ticker := time.NewTicker(timing.interval)
	defer ticker.Stop()

	giveUp := func(detail string) {
		failed, completed := handle.ledger.abandon(&transferError{Code: transferErrorConnectionLost, Detail: detail})
		s.emitTransferFailedItems(jobID, handle.outlet.send, failed, completed)
		handle.cancel()
	}
	movedAt := time.Now()
	movedBytes := int64(-1)
	failures := 0
	for {
		select {
		case <-done:
			return
		case <-ctx.Done():
			timer := time.NewTimer(timing.cancelGrace)
			defer timer.Stop()
			select {
			case <-done:
			case <-timer.C:
				handle.reporter.emitTerminal(protocol.EventSFTPTransferCancelled, "cancelled", "", "")
			}
			return
		case <-ticker.C:
		}

		bytes := handle.progress.completed()
		heard := false
		for _, remote := range remotes {
			heard = heard || remote.wire.SilentFor() < timing.interval
		}
		if bytes != movedBytes || heard || handle.pauseController.isPaused() {
			movedAt, movedBytes, failures = time.Now(), bytes, 0
			continue
		}

		silent := make([]*endpointHandle, 0, len(remotes))
		for _, remote := range remotes {
			if !sshconn.AnswersKeepAlive(remote.client, ctx.Done(), timing.probeTimeout) {
				silent = append(silent, remote)
			}
		}
		if len(silent) > 0 {
			failures++
			if failures >= timing.maxFailures {
				giveUp("the connection was lost during the transfer")
				for _, remote := range silent {
					remote.close()
				}
				return
			}
			continue
		}
		failures = 0
		if time.Since(movedAt) >= timing.stall {
			giveUp("the server stopped answering during the transfer")
			return
		}
	}
}
