package sshcmd

import (
	"bytes"
	"encoding/json"
	"math/rand"
	"sync"
	"testing"
)

// 참조 구현과 맞춰 본다: 앞부분은 스트림의 처음 head 바이트, 끝부분은 마지막 tail 바이트, 길이는 전부다.
func assertCaptured(t *testing.T, got CapturedOutput, stream []byte, headLimit, tailLimit int) {
	t.Helper()
	wantHead := stream[:min(len(stream), max(headLimit, 0))]
	wantTail := stream[len(stream)-min(len(stream), max(tailLimit, 0)):]
	if !bytes.Equal(got.Head, wantHead) {
		t.Fatalf("head = %q, want %q", got.Head, wantHead)
	}
	if !bytes.Equal(got.Tail, wantTail) {
		t.Fatalf("tail = %q, want %q", got.Tail, wantTail)
	}
	if got.Total != int64(len(stream)) {
		t.Fatalf("total = %d, want %d", got.Total, len(stream))
	}
	if got.Truncated() != (len(stream) > headLimit) {
		t.Fatalf("truncated = %v for %d bytes with head limit %d", got.Truncated(), len(stream), headLimit)
	}
}

func writeAll(t *testing.T, capture *OutputCapture, chunks ...[]byte) {
	t.Helper()
	for _, chunk := range chunks {
		// 짧게 답하면 io.Copy 가 ErrShortWrite 로 멈춘다 — 상한을 넘어도 받은 만큼 썼다고 답해야 한다.
		if n, err := capture.Write(chunk); err != nil || n != len(chunk) {
			t.Fatalf("Write(%d bytes) = %d, %v", len(chunk), n, err)
		}
	}
}

func TestOutputCaptureRingWrapsAroundSmallWrites(t *testing.T) {
	capture := NewOutputCapture(4, 8)
	var stream []byte
	for i := 0; i < 100; i++ {
		b := []byte{byte('A' + i%26)}
		writeAll(t, capture, b)
		stream = append(stream, b...)
		// 매번 확인한다 — 고리가 덜 찼을 때, 막 찼을 때, 여러 번 돈 뒤가 모두 같은 규칙이어야 한다.
		assertCaptured(t, capture.Snapshot(), stream, 4, 8)
	}
}

func TestOutputCaptureChunksCrossingTheRingEnd(t *testing.T) {
	// 조각이 고리의 끝을 넘어 앞으로 돌아가는 자리, 한 조각이 고리보다 큰 경우, 덜 찬 고리를 한 번에 넘기는
	// 경우를 모두 지난다.
	capture := NewOutputCapture(5, 8)
	chunks := [][]byte{
		[]byte("abc"),          // 덜 찼다
		[]byte("defghij"),      // 덜 찬 고리를 넘친다(앞 5 개로 채우고 2 개는 앞자리에)
		[]byte("klmno"),        // 끝을 넘어 돈다
		[]byte("pqrstuvwxyz0"), // 고리보다 크다 — 이것의 마지막 8 바이트만 남는다
		[]byte("12"),
		[]byte("34567"),
	}
	var stream []byte
	for _, chunk := range chunks {
		writeAll(t, capture, chunk)
		stream = append(stream, chunk...)
		assertCaptured(t, capture.Snapshot(), stream, 5, 8)
	}
}

func TestOutputCaptureMatchesReferenceForRandomChunking(t *testing.T) {
	random := rand.New(rand.NewSource(7))
	for round := 0; round < 200; round++ {
		headLimit, tailLimit := random.Intn(40), random.Intn(40)
		capture := NewOutputCapture(headLimit, tailLimit)
		var stream []byte
		for writes := random.Intn(30); writes > 0; writes-- {
			chunk := make([]byte, random.Intn(60))
			for i := range chunk {
				chunk[i] = byte(random.Intn(256))
			}
			writeAll(t, capture, chunk)
			stream = append(stream, chunk...)
		}
		assertCaptured(t, capture.Snapshot(), stream, headLimit, tailLimit)
	}
}

func TestOutputCaptureExactlyAtTheHeadLimitIsNotTruncated(t *testing.T) {
	const headLimit, tailLimit = 16, 8
	full := bytes.Repeat([]byte("x"), headLimit)

	exact := NewOutputCapture(headLimit, tailLimit)
	writeAll(t, exact, full[:10], full[10:])
	got := exact.Snapshot()
	if got.Truncated() || got.Total != headLimit || !bytes.Equal(got.Head, full) {
		t.Fatalf("딱 상한만큼은 잘린 것이 아니다: %+v", got)
	}
	if stream := got.Stream(); stream.Truncated || stream.Tail != "" || stream.Bytes != 0 || stream.Text != string(full) {
		t.Fatalf("다 담은 스트림은 끝부분·길이를 싣지 않는다: %+v", stream)
	}

	over := NewOutputCapture(headLimit, tailLimit)
	writeAll(t, over, full, []byte("!"))
	got = over.Snapshot()
	if !got.Truncated() || got.Total != headLimit+1 || !bytes.Equal(got.Head, full) {
		t.Fatalf("한 바이트라도 넘으면 잘린 것이다: %+v", got)
	}
	stream := got.Stream()
	if !stream.Truncated || stream.Text != string(full) || stream.Tail != "xxxxxxx!" || stream.Bytes != headLimit+1 {
		t.Fatalf("잘린 스트림은 앞부분·끝부분·전체 길이를 싣는다: %+v", stream)
	}
}

func TestOutputCaptureCountsBytesItDoesNotKeep(t *testing.T) {
	capture := NewOutputCapture(4, 4)
	chunk := bytes.Repeat([]byte("z"), 1<<20)
	for i := 0; i < 16; i++ {
		writeAll(t, capture, chunk)
	}
	writeAll(t, capture, []byte("END"))
	got := capture.Snapshot()
	if got.Total != 16<<20+3 || string(got.Head) != "zzzz" || string(got.Tail) != "zEND" {
		t.Fatalf("버린 것까지 정확히 센다: total=%d head=%q tail=%q", got.Total, got.Head, got.Tail)
	}
}

func TestOutputCaptureSplitsMultiByteCharactersAsBytes(t *testing.T) {
	// 가(EA B0 80) 나(EB 82 98) 다(EB 8B A4) 라(EB 9D BC). 앞 4 바이트는 "나" 의 첫 바이트에서 끝나고,
	// 끝 5 바이트는 "다" 의 이어지는 바이트 둘로 시작한다. 글자 경계에 맞추지 않는다(앞부분과 같다).
	text := "가나다라"
	capture := NewOutputCapture(4, 5)
	writeAll(t, capture, []byte(text[:2]), []byte(text[2:7]), []byte(text[7:]))
	got := capture.Snapshot()
	assertCaptured(t, got, []byte(text), 4, 5)
	if !bytes.Equal(got.Tail, []byte{0x8b, 0xa4, 0xeb, 0x9d, 0xbc}) {
		t.Fatalf("끝부분은 바이트 그대로다: % x", got.Tail)
	}
	// JSON 에 실으면 떨어진 조각 바이트는 바이트마다 U+FFFD 가 된다 — 앞부분 끝도 같다. 바이트 수는
	// Bytes 로 따로 가므로 이 바뀜이 길이 계산에 들어가지 않는다.
	stream := got.Stream()
	encoded, err := json.Marshal(stream)
	if err != nil {
		t.Fatal(err)
	}
	var decoded HostCommandStream
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.Tail != "\ufffd\ufffd라" || decoded.Text != "가\ufffd" || decoded.Bytes != int64(len(text)) {
		t.Fatalf("JSON 왕복: text=%q tail=%q bytes=%d", decoded.Text, decoded.Tail, decoded.Bytes)
	}
}

func TestOutputCaptureSnapshotIsACopy(t *testing.T) {
	capture := NewOutputCapture(4, 4)
	writeAll(t, capture, []byte("abcdef"))
	got := capture.Snapshot()
	// 시간이 초과된 뒤에도 복사 고루틴이 계속 쓸 수 있다. 돌려준 값은 그 쓰기에 바뀌면 안 된다.
	writeAll(t, capture, []byte("WXYZ"), []byte("12"))
	if string(got.Head) != "abcd" || string(got.Tail) != "cdef" || got.Total != 6 {
		t.Fatalf("사본이 바뀌었다: %+v", got)
	}
	if later := capture.Snapshot(); string(later.Tail) != "YZ12" || later.Total != 12 {
		t.Fatalf("뒤의 쓰기가 담기지 않았다: %+v", later)
	}
}

func TestOutputCaptureConcurrentWritesAndSnapshots(t *testing.T) {
	// -race 로 돌린다. 앞부분·끝부분·길이는 한 시점의 것이어야 한다 — 길이가 끝부분보다 앞서면 안 된다.
	capture := NewOutputCapture(64, 32)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 2000; i++ {
			_, _ = capture.Write([]byte("0123456789"))
		}
	}()
	for i := 0; i < 200; i++ {
		got := capture.Snapshot()
		if int64(len(got.Tail)) != min(got.Total, 32) || got.Total%10 != 0 {
			t.Fatalf("한 시점의 사본이 아니다: total=%d tail=%d", got.Total, len(got.Tail))
		}
	}
	wg.Wait()
	if got := capture.Snapshot(); got.Total != 20000 || string(got.Tail) != "89012345678901234567890123456789" {
		t.Fatalf("끝: total=%d tail=%q", got.Total, got.Tail)
	}
}

func TestOutputCaptureWithoutLimitsStillCounts(t *testing.T) {
	capture := NewOutputCapture(0, 0)
	writeAll(t, capture, []byte("hello"))
	got := capture.Snapshot()
	if len(got.Head) != 0 || len(got.Tail) != 0 || got.Total != 5 || !got.Truncated() {
		t.Fatalf("%+v", got)
	}
	var nilCapture *OutputCapture
	if got := nilCapture.Snapshot(); got.Total != 0 || got.Head != nil || got.Tail != nil {
		t.Fatalf("nil 캡처: %+v", got)
	}
}

func TestHostCommandResultTruncatedIsEitherStream(t *testing.T) {
	for _, tc := range []struct {
		stdout, stderr bool
	}{{false, false}, {true, false}, {false, true}, {true, true}} {
		result := HostCommandResult{
			Stdout: HostCommandStream{Truncated: tc.stdout},
			Stderr: HostCommandStream{Truncated: tc.stderr},
		}
		if result.Truncated() != (tc.stdout || tc.stderr) {
			t.Fatalf("%+v", tc)
		}
	}
}
