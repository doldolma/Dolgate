//! Stdout writer.
//!
//! 세션은 각자 스레드에서 돌고 stdout 은 하나다. 한 프레임의 헤더·메타데이터·페이로드가 다른
//! 쓰기와 섞이면 데스크톱은 프레임 경계를 다시 찾을 수 없다 — 그래서 쓰기는 전용 스레드 하나가
//! 맡는다.
//!
//! 세션 스레드가 직접 쓰면 파이프가 찰 때마다 그 자리에서 막히는데, 그 스레드는 소켓 읽기도 같이
//! 하고 있어서 읽기까지 멈춘다. rdp-core 가 같은 이유로 같은 구조다.

use std::io::{self};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::thread;

use serde::Serialize;
use tracing::warn;

use crate::protocol::{CursorPayload, Event, FramePayload};
use core_framing::snapshot::SnapshotReply;
use core_framing::{write_frame, KIND_CONTROL, KIND_STREAM};

/// 쓰기 대기열 깊이(프레임 수).
///
/// 전체 화면 갱신 한 장이 여러 조각으로 오므로 이 정도면 몇 화면치 여유가 된다. 무한정 쌓으면
/// 화면이 밀릴 때 메모리를 그만큼 먹는다.
const QUEUE_DEPTH: usize = 64;

struct Outgoing {
    kind: u8,
    metadata: Vec<u8>,
    payload: Vec<u8>,
}

#[derive(Clone)]
pub struct Output {
    tx: SyncSender<Outgoing>,
}

impl Output {
    pub fn new() -> Self {
        Self::with_writer(io::stdout())
    }

    /// 프레임을 임의의 writer 로 보낸다.
    ///
    /// 테스트가 실제 stdout 대신 버퍼를 받기 위한 자리다. 이게 없으면 세션 전 구간(협상 → 화면
    /// 사각형)을 검증할 방법이 프로세스를 띄우는 것뿐이 된다.
    pub fn with_writer<W: io::Write + Send + 'static>(writer: W) -> Self {
        let (tx, rx) = sync_channel::<Outgoing>(QUEUE_DEPTH);

        thread::Builder::new()
            .name("vnc-stdout".to_owned())
            .spawn(move || {
                let mut handle = writer;
                for frame in rx {
                    // 한 프레임은 통째로 나가야 한다. 쓰는 곳이 이 스레드 하나뿐이라 다른 잠금은
                    // 필요 없다.
                    if let Err(error) =
                        write_frame(&mut handle, frame.kind, &frame.metadata, &frame.payload)
                    {
                        warn!(%error, "stdout write failed");
                        return;
                    }
                    if let Err(error) = handle.flush() {
                        warn!(%error, "stdout flush failed");
                        return;
                    }
                }
            })
            .expect("stdout writer 스레드를 만들 수 없다");

        Self { tx }
    }

    /// 자리가 날 때까지 기다렸다 넣는다.
    ///
    /// **하나도 버리지 않는다.** 화면 갱신은 바뀐 곳만 오고 커서는 모양이 바뀔 때만 온다. 서버는
    /// 보낸 것을 다시 보내지 않으므로, 버리면 그 자리가 옛 그림으로 남는다. 받는 쪽이 밀리는 동안은
    /// 소켓 읽기도 멈추고, 서버도 그만큼 천천히 보낸다(rdp-core 와 같다).
    fn send(&self, kind: u8, metadata: Vec<u8>, payload: Vec<u8>) -> io::Result<()> {
        self.tx
            .send(Outgoing {
                kind,
                metadata,
                payload,
            })
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "stdout writer 가 멈췄다"))
    }

    /// 제어 이벤트.
    pub fn send_event<T: Serialize>(&self, event: &Event<T>) -> io::Result<()> {
        self.send(KIND_CONTROL, to_json(event)?, Vec::new())
    }

    /// 픽셀 프레임.
    pub fn send_frame(&self, meta: &FramePayload, pixels: &[u8]) -> io::Result<()> {
        self.send(KIND_STREAM, to_json(meta)?, pixels.to_vec())
    }

    /// 커서 모양.
    pub fn send_cursor(&self, meta: &CursorPayload, rgba: &[u8]) -> io::Result<()> {
        self.send(KIND_STREAM, to_json(meta)?, rgba.to_vec())
    }

    /// 화면 뜨기의 답. 그림을 부탁받지 않았으면 `png` 가 비어 있다.
    pub fn send_snapshot(&self, reply: &SnapshotReply, png: Vec<u8>) -> io::Result<()> {
        self.send(KIND_STREAM, to_json(reply)?, png)
    }
}

fn to_json<T: Serialize>(value: &T) -> io::Result<Vec<u8>> {
    serde_json::to_vec(value).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

impl Default for Output {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{channel, Receiver};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    const TOTAL: usize = QUEUE_DEPTH * 4;

    fn piece() -> FramePayload {
        FramePayload {
            kind: "vncFrame",
            session_id: "s".to_owned(),
            x: 0,
            y: 0,
            width: 1,
            height: 1,
        }
    }

    struct SlowReader(Arc<Mutex<Vec<u8>>>);

    impl io::Write for SlowReader {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            thread::sleep(Duration::from_micros(200));
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    /// 느리게 읽는 쪽에 `send` 를 `TOTAL` 번 부르고, `kind` 가 몇 개 도착했는지 센다.
    fn arrived_at_slow_reader(kind: &str, send: impl Fn(&Output)) -> usize {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let output = Output::with_writer(SlowReader(seen.clone()));
        for _ in 0..TOTAL {
            send(&output);
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let count = String::from_utf8_lossy(&seen.lock().unwrap())
                .matches(kind)
                .count();
            if count >= TOTAL || Instant::now() >= deadline {
                return count;
            }
            thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn a_slow_reader_still_gets_every_piece() {
        let arrived = arrived_at_slow_reader("vncFrame", |output| {
            output.send_frame(&piece(), &[0; 4]).unwrap();
        });
        assert_eq!(arrived, TOTAL);
    }

    #[test]
    fn a_slow_reader_still_gets_every_cursor() {
        let arrived = arrived_at_slow_reader("vncCursor", |output| {
            let cursor = CursorPayload {
                kind: "vncCursor",
                session_id: "s".to_owned(),
                hotspot_x: 0,
                hotspot_y: 0,
                width: 1,
                height: 1,
            };
            output.send_cursor(&cursor, &[0; 4]).unwrap();
        });
        assert_eq!(arrived, TOTAL);
    }

    /// 앱이 꺼지면(파이프가 닫힘) 기다리던 세션이 풀려나 끝난다.
    #[test]
    fn a_waiting_session_ends_when_the_reader_goes_away() {
        struct StuckReader(Receiver<()>);
        impl io::Write for StuckReader {
            fn write(&mut self, _: &[u8]) -> io::Result<usize> {
                let _ = self.0.recv();
                Err(io::ErrorKind::BrokenPipe.into())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let (app, closed) = channel();
        let output = Output::with_writer(StuckReader(closed));
        let (ended, session) = channel();
        thread::spawn(move || {
            while output.send_frame(&piece(), &[0; 4]).is_ok() {}
            let _ = ended.send(());
        });
        assert!(
            session.recv_timeout(Duration::from_millis(300)).is_err(),
            "대기열이 찼으면 기다려야 한다"
        );
        drop(app);
        assert!(session.recv_timeout(Duration::from_secs(2)).is_ok());
    }
}
