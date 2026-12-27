//! 원격 화면 뜨기. 에이전트가 원격 화면을 보고 조작할 때만 쓴다(데스크톱의 external-mcp/desktop). 두 코어가 같이 쓴다.
//!
//! 두 코어는 원격 화면 전체를 이미 메모리에 들고 있다. 여기서는 그 화면을 빌려 두 가지를 한다.
//!
//! - **견주기**: 화면을 16x16 칸으로 나눠 칸마다 지문(64비트)을 만든다. 지문만 적어 두면 화면 사본 없이도 그 뒤에 몇 칸이
//!   바뀌었는지 안다. 1920x1080 한 장이 63KB 다(사본은 8MB).
//! - **그림**: 부탁받은 한도까지 줄여 PNG 로 만든다. 수십 ms 가 걸리므로 세션 스레드는 픽셀만 떠 주고([`Marks::look`]),
//!   만드는 일은 따로 띄운 스레드가 한다([`Shot::encode`]) — 그동안 화면과 입력이 멈추지 않는다.

use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::Hasher as _;
use std::io::Write as _;

use flate2::write::ZlibEncoder;
use flate2::{Compression, Crc};
use serde::{Deserialize, Serialize};

/// 지문 한 칸의 한 변(픽셀).
const TILE: usize = 16;
/// 지문을 적어 두는 자리 수. 부르는 쪽이 번호를 돌려 쓴다.
const MAX_MARKS: usize = 64;
/// 그림 크기 한도를 세는 칸의 한 변(픽셀). 모델이 그림을 나누는 단위다.
const PATCH: usize = 28;
const CHANNELS: usize = 4;

/// 원격 화면 안의 사각형(픽셀).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Area {
    pub x: u16,
    pub y: u16,
    pub width: u16,
    pub height: u16,
}

/// 그림 크기의 한도. 넘으면 비율을 지켜 줄인다.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct ImageLimits {
    /// 한 변의 최대 픽셀.
    pub side: usize,
    /// 28x28 칸 수의 최대.
    pub patches: usize,
}

/// 한 번에 부탁하는 것. 견주기(`since`)가 먼저고 적기(`mark`)가 나중이라, 같은 번호로 둘 다 부탁해도 된다.
#[derive(Debug, Default, Clone, Deserialize)]
pub struct SnapshotRequest {
    /// 화면의 이 부분만 본다. 없으면 전체다.
    #[serde(default)]
    pub region: Option<Area>,
    /// 이 번호에 적어 둔 화면과 견준다.
    #[serde(default)]
    pub since: Option<usize>,
    /// 지금 화면을 이 번호에 적어 둔다.
    #[serde(default)]
    pub mark: Option<usize>,
    /// 그림도 준다.
    #[serde(default)]
    pub image: Option<ImageLimits>,
}

/// 답. stream 프레임의 메타데이터로 나가고, 그림이 있으면 PNG 가 뒤따른다.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotReply {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub request_id: String,
    pub session_id: String,
    pub desktop_width: u16,
    pub desktop_height: u16,
    /// 연결이나 크기 변경 뒤 무언가 보이기 시작했는가.
    pub painted: bool,
    /// 원격 클립보드에 글을 실을 수 있는가(RDP). 호스트나 서버가 막았으면 false 다.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clipboard: Option<bool>,
    /// `since` 와 견줘 달라진 칸 수.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changed_tiles: Option<usize>,
    /// `since` 번호에 적어 둔 것이 없다(그사이 화면 크기가 바뀐 것도 그렇다).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub baseline_missing: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<ImageInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct ImageInfo {
    /// 그림이 원격 화면의 어디인가.
    pub area: Area,
    pub width: usize,
    pub height: usize,
}

/// 코어가 들고 있는 화면(빽빽한 RGBA)을 빌려 본다.
#[derive(Clone, Copy)]
pub struct Screen<'a> {
    pub pixels: &'a [u8],
    pub width: u16,
    pub height: u16,
    /// 연결이나 크기 변경 뒤 무언가 그려졌는가.
    pub painted: bool,
}

/// 견준 결과와, 그림을 만들 픽셀.
pub struct Look {
    /// 무언가 보이기 시작했는가. 그 전에는 검은 화면이라 그림으로 주지 않는다.
    pub painted: bool,
    pub changed_tiles: Option<usize>,
    pub baseline_missing: bool,
    pub shot: Option<Shot>,
}

/// 칸의 범위. 끝은 들지 않는다.
struct Tiles {
    left: usize,
    top: usize,
    right: usize,
    bottom: usize,
}

/// 세션 하나가 적어 둔 화면들의 지문.
#[derive(Default)]
pub struct Marks {
    size: (u16, u16),
    /// 지금 화면에 무언가 보인 적이 있는가.
    shown: bool,
    /// 번호 → 칸마다의 지문(왼쪽 위부터 한 줄씩).
    slots: HashMap<usize, Vec<u64>>,
}

impl Marks {
    /// 화면을 한 번 본다. 부탁이 틀렸으면 까닭을 돌려준다.
    pub fn look(
        &mut self,
        screen: Screen<'_>,
        request: &SnapshotRequest,
    ) -> Result<Look, &'static str> {
        let (width, height) = (usize::from(screen.width), usize::from(screen.height));
        if width == 0 || height == 0 || screen.pixels.len() < width * height * CHANNELS {
            return Err("the remote screen is not ready");
        }
        if [request.since, request.mark].into_iter().flatten().any(|slot| slot >= MAX_MARKS) {
            return Err("no such mark");
        }
        let area = match request.region {
            None => Area { x: 0, y: 0, width: screen.width, height: screen.height },
            Some(region) => clip(region, screen.width, screen.height)
                .ok_or("the region is outside the remote screen")?,
        };

        // 크기가 바뀌면 옛 지문은 쓸모가 없다.
        if self.size != (screen.width, screen.height) {
            self.slots.clear();
            self.shown = false;
            self.size = (screen.width, screen.height);
        }
        // 붙은 직후의 윈도우는 몇 초 동안 온통 검은 화면을 보낸다. 그것은 아직 화면이 아니다. 한 번 보인 뒤에 온통
        // 검어지는 것은 화면이다(전체 화면으로 뜨는 프로그램, 꺼진 모니터).
        self.shown = screen.painted && (self.shown || anything(screen.pixels));

        let columns = width.div_ceil(TILE);
        let whole = Tiles { left: 0, top: 0, right: columns, bottom: height.div_ceil(TILE) };
        let tiles = Tiles {
            left: usize::from(area.x) / TILE,
            top: usize::from(area.y) / TILE,
            right: (usize::from(area.x) + usize::from(area.width)).div_ceil(TILE),
            bottom: (usize::from(area.y) + usize::from(area.height)).div_ceil(TILE),
        };

        let mut changed_tiles = None;
        let mut baseline_missing = false;
        if request.since.is_some() || request.mark.is_some() {
            let now = fingerprints(screen.pixels, width, height, &tiles);
            let across = tiles.right - tiles.left;
            if let Some(slot) = request.since {
                match self.slots.get(&slot) {
                    Some(before) => {
                        let changed = now
                            .chunks_exact(across)
                            .enumerate()
                            .map(|(row, line)| {
                                let start = (tiles.top + row) * columns + tiles.left;
                                line.iter()
                                    .zip(&before[start..start + across])
                                    .filter(|(a, b)| a != b)
                                    .count()
                            })
                            .sum();
                        changed_tiles = Some(changed);
                    }
                    None => baseline_missing = true,
                }
            }
            if let Some(slot) = request.mark {
                // 일부만 봤으면 그 칸만 고쳐 적는다. 처음 적는 번호면 전체를 적는다 — 빈칸이 있으면 나중에 견줄 수 없다.
                if let Some(before) = self.slots.get_mut(&slot) {
                    for (row, line) in now.chunks_exact(across).enumerate() {
                        let start = (tiles.top + row) * columns + tiles.left;
                        before[start..start + across].copy_from_slice(line);
                    }
                } else if request.region.is_none() {
                    self.slots.insert(slot, now);
                } else {
                    self.slots
                        .insert(slot, fingerprints(screen.pixels, width, height, &whole));
                }
            }
        }

        let shot = match request.image {
            Some(limits) if self.shown => Some(Shot {
                pixels: lift(screen.pixels, width, area),
                area,
                limits,
            }),
            _ => None,
        };
        Ok(Look { painted: self.shown, changed_tiles, baseline_missing, shot })
    }
}

/// 검은색이 아닌 픽셀이 하나라도 있는가(투명도는 보지 않는다).
fn anything(pixels: &[u8]) -> bool {
    pixels.chunks_exact(CHANNELS).any(|pixel| pixel[..3] != [0; 3])
}

/// 화면 안으로 자른다. 남는 것이 없으면 None.
fn clip(area: Area, width: u16, height: u16) -> Option<Area> {
    if area.width == 0 || area.height == 0 || area.x >= width || area.y >= height {
        return None;
    }
    Some(Area {
        width: area.width.min(width - area.x),
        height: area.height.min(height - area.y),
        ..area
    })
}

/// 범위 안 칸들의 지문(한 줄씩).
fn fingerprints(pixels: &[u8], width: usize, height: usize, tiles: &Tiles) -> Vec<u64> {
    let across = tiles.right - tiles.left;
    let mut hashers = vec![DefaultHasher::new(); across * (tiles.bottom - tiles.top)];
    let from = tiles.left * TILE * CHANNELS;
    let to = (tiles.right * TILE).min(width) * CHANNELS;
    for y in tiles.top * TILE..(tiles.bottom * TILE).min(height) {
        let row = y * width * CHANNELS;
        let line = (y / TILE - tiles.top) * across;
        for (hasher, part) in hashers[line..line + across]
            .iter_mut()
            .zip(pixels[row + from..row + to].chunks(TILE * CHANNELS))
        {
            hasher.write(part);
        }
    }
    hashers.iter().map(DefaultHasher::finish).collect()
}

/// 그 부분의 픽셀을 떠낸다.
fn lift(pixels: &[u8], width: usize, area: Area) -> Vec<u8> {
    let row_bytes = usize::from(area.width) * CHANNELS;
    let mut out = Vec::with_capacity(row_bytes * usize::from(area.height));
    for y in usize::from(area.y)..usize::from(area.y) + usize::from(area.height) {
        let start = (y * width + usize::from(area.x)) * CHANNELS;
        out.extend_from_slice(&pixels[start..start + row_bytes]);
    }
    out
}

/// 화면에서 떠낸 픽셀. 세션 스레드 밖에서 그림으로 만든다.
pub struct Shot {
    pixels: Vec<u8>,
    area: Area,
    limits: ImageLimits,
}

impl Shot {
    /// 한도까지 줄여 PNG 로 만든다.
    pub fn encode(self) -> (ImageInfo, Vec<u8>) {
        let source = (usize::from(self.area.width), usize::from(self.area.height));
        let (width, height) = fit(source.0, source.1, self.limits);
        let rgb = scale(&self.pixels, source, (width, height));
        let info = ImageInfo { area: self.area, width, height };
        (info, png(&rgb, width, height))
    }
}

/// 비율을 지키며 한도 안에 드는 가장 큰 크기. 이미 들면 그대로다.
fn fit(width: usize, height: usize, limits: ImageLimits) -> (usize, usize) {
    let fits = |w: usize, h: usize| {
        let (across, down) = (w.div_ceil(PATCH), h.div_ceil(PATCH));
        across * PATCH <= limits.side && down * PATCH <= limits.side && across * down <= limits.patches
    };
    let height_for = |w: usize| ((w * height + width / 2) / width).max(1);
    if fits(width, height) {
        return (width, height);
    }
    let (mut good, mut bad) = (1, width);
    while good + 1 < bad {
        let middle = (good + bad) / 2;
        if fits(middle, height_for(middle)) {
            good = middle;
        } else {
            bad = middle;
        }
    }
    (good, height_for(good))
}

/// 결과 픽셀 하나가 덮는 원본 픽셀들(첫 자리와, 합이 4096 인 무게).
fn spans(source: usize, target: usize) -> Vec<(usize, Vec<u32>)> {
    (0..target)
        .map(|index| {
            let from = index as f64 * source as f64 / target as f64;
            let to = (index + 1) as f64 * source as f64 / target as f64;
            let first = from.floor() as usize;
            let last = (to.ceil() as usize).min(source).max(first + 1);
            let mut weights: Vec<u32> = (first..last)
                .map(|at| {
                    let covered = to.min(at as f64 + 1.0) - from.max(at as f64);
                    (covered / (to - from) * 4096.0).round() as u32
                })
                .collect();
            // 반올림으로 어긋난 만큼 가장 큰 무게에서 맞춘다. 합이 4096 이라야 흰색이 흰색으로 남는다.
            let sum: u32 = weights.iter().sum();
            let largest = weights.iter_mut().max().expect("at least one pixel");
            *largest = *largest + 4096 - sum;
            (first, weights)
        })
        .collect()
}

/// 넓이 평균으로 줄여 RGB 로 낸다.
fn scale(rgba: &[u8], source: (usize, usize), target: (usize, usize)) -> Vec<u8> {
    if source == target {
        return rgba.chunks_exact(CHANNELS).flat_map(|pixel| [pixel[0], pixel[1], pixel[2]]).collect();
    }
    let (columns, rows) = (spans(source.0, target.0), spans(source.1, target.1));
    let mut out = vec![0_u8; target.0 * target.1 * 3];
    // 이웃한 두 결과 줄은 원본 한 줄을 나눠 쓴다. 마지막으로 줄인 원본 줄 하나를 들고 있으면 두 번 줄이지 않는다.
    let mut held = usize::MAX;
    let mut line = vec![0_u32; target.0 * 3];
    let mut sums = vec![0_u32; target.0 * 3];
    for ((first, weights), out) in rows.iter().zip(out.chunks_exact_mut(target.0 * 3)) {
        sums.fill(0);
        for (offset, weight) in weights.iter().enumerate() {
            let y = first + offset;
            if held != y {
                held = y;
                let from = &rgba[y * source.0 * CHANNELS..(y + 1) * source.0 * CHANNELS];
                for ((first, weights), to) in columns.iter().zip(line.chunks_exact_mut(3)) {
                    let (mut red, mut green, mut blue) = (0, 0, 0);
                    for (pixel, weight) in from[first * CHANNELS..].chunks_exact(CHANNELS).zip(weights) {
                        red += u32::from(pixel[0]) * weight;
                        green += u32::from(pixel[1]) * weight;
                        blue += u32::from(pixel[2]) * weight;
                    }
                    to.copy_from_slice(&[red, green, blue]);
                }
            }
            for (sum, value) in sums.iter_mut().zip(&line) {
                *sum += value * weight;
            }
        }
        // 무게가 가로·세로로 4096 씩이라 2^24 배다. 가장 큰 값(255)도 u32 를 넘지 않는다.
        for (out, sum) in out.iter_mut().zip(&sums) {
            *out = ((sum + (1 << 23)) >> 24) as u8;
        }
    }
    out
}

/// RGB 를 PNG 로 묶는다. 줄마다 가장 잘 줄 것 같은 필터를 고른다.
fn png(rgb: &[u8], width: usize, height: usize) -> Vec<u8> {
    let stride = width * 3;
    // 압축 단계 3. 6 으로 올려도 크기는 조금만 줄고 시간은 두 배가 든다.
    let mut body = ZlibEncoder::new(Vec::new(), Compression::new(3));
    let blank = vec![0_u8; stride];
    let (mut left, mut above) = (vec![0_u8; stride], vec![0_u8; stride]);
    let cost = |line: &[u8]| line.iter().map(|byte| u64::from(byte.cast_signed().unsigned_abs())).sum::<u64>();
    let mut previous: &[u8] = &blank;
    for line in rgb.chunks_exact(stride) {
        for index in 0..stride {
            left[index] = line[index].wrapping_sub(if index < 3 { 0 } else { line[index - 3] });
        }
        for ((out, now), before) in above.iter_mut().zip(line).zip(previous) {
            *out = now.wrapping_sub(*before);
        }
        let (filter, best) = [(0_u8, line), (1, &left[..]), (2, &above[..])]
            .into_iter()
            .min_by_key(|(_, candidate)| cost(candidate))
            .expect("three candidates");
        // Vec 에 쓰는 것이라 실패하지 않는다.
        body.write_all(&[filter]).expect("write to memory");
        body.write_all(best).expect("write to memory");
        previous = line;
    }
    let body = body.finish().expect("write to memory");

    let mut header = Vec::with_capacity(13);
    header.extend_from_slice(&(width as u32).to_be_bytes());
    header.extend_from_slice(&(height as u32).to_be_bytes());
    // 채널마다 8비트, 트루컬러(RGB), 나머지는 기본.
    header.extend_from_slice(&[8, 2, 0, 0, 0]);

    let mut out = Vec::with_capacity(body.len() + 64);
    out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    for (kind, data) in [(b"IHDR", &header[..]), (b"IDAT", &body[..]), (b"IEND", &[][..])] {
        let mut crc = Crc::new();
        crc.update(kind);
        crc.update(data);
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(data);
        out.extend_from_slice(&crc.sum().to_be_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read as _;

    const LIMITS: ImageLimits = ImageLimits { side: 1568, patches: 1568 };

    /// 자리마다 색이 다른 화면.
    fn painting(width: usize, height: usize) -> Vec<u8> {
        (0..width * height)
            .flat_map(|index| {
                let (x, y) = (index % width, index / width);
                [(x * 7 + y) as u8, (y * 5) as u8, (x ^ y) as u8, 255]
            })
            .collect()
    }

    fn screen(pixels: &[u8], width: u16, height: u16) -> Screen<'_> {
        Screen { pixels, width, height, painted: true }
    }

    fn area(x: u16, y: u16, width: u16, height: u16) -> Area {
        Area { x, y, width, height }
    }

    /// PNG 를 도로 풀어 크기와 RGB 를 본다.
    fn unpack(png: &[u8]) -> (usize, usize, Vec<u8>) {
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        let number = |at: usize| u32::from_be_bytes(png[at..at + 4].try_into().unwrap()) as usize;
        let (width, height) = (number(16), number(20));
        let mut at = 8;
        let mut packed = Vec::new();
        while at < png.len() {
            let length = number(at);
            let mut crc = Crc::new();
            crc.update(&png[at + 4..at + 8 + length]);
            assert_eq!(crc.sum() as usize, number(at + 8 + length));
            if &png[at + 4..at + 8] == b"IDAT" {
                packed.extend_from_slice(&png[at + 8..at + 8 + length]);
            }
            at += 12 + length;
        }
        let mut raw = Vec::new();
        flate2::read::ZlibDecoder::new(&packed[..]).read_to_end(&mut raw).unwrap();
        let stride = width * 3;
        let mut rgb: Vec<u8> = Vec::new();
        for (row, line) in raw.chunks_exact(stride + 1).enumerate() {
            for (index, byte) in line[1..].iter().enumerate() {
                let base = match line[0] {
                    0 => 0,
                    1 if index >= 3 => rgb[row * stride + index - 3],
                    2 if row > 0 => rgb[(row - 1) * stride + index],
                    _ => 0,
                };
                rgb.push(byte.wrapping_add(base));
            }
        }
        (width, height, rgb)
    }

    fn picture(pixels: &[u8], width: u16, height: u16, region: Option<Area>, limits: ImageLimits) -> (ImageInfo, Vec<u8>) {
        let request = SnapshotRequest { region, image: Some(limits), ..Default::default() };
        let look = Marks::default().look(screen(pixels, width, height), &request).unwrap();
        look.shot.unwrap().encode()
    }

    #[test]
    fn keeps_a_picture_within_the_limits_as_it_is() {
        let pixels = painting(1280, 800);
        let (info, png) = picture(&pixels, 1280, 800, None, LIMITS);
        assert_eq!(info, ImageInfo { area: area(0, 0, 1280, 800), width: 1280, height: 800 });
        let (width, height, rgb) = unpack(&png);
        assert_eq!((width, height), (1280, 800));
        assert!(rgb.chunks_exact(3).eq(pixels.chunks_exact(4).map(|pixel| &pixel[..3])));
    }

    #[test]
    fn shrinks_to_the_limits_and_keeps_the_shape() {
        assert_eq!(fit(1920, 1080, LIMITS), (1456, 819));
        assert_eq!(fit(2560, 1440, LIMITS), (1456, 819));
        for (width, height) in [(5120, 1440), (1080, 1920), (8144, 2422), (300, 8000)] {
            let (w, h) = fit(width, height, LIMITS);
            assert!(w <= 1568 && h <= 1568 && w.div_ceil(28) * h.div_ceil(28) <= 1568, "{w}x{h}");
            let skew = (w * height) as f64 / (h * width) as f64;
            assert!((0.98..1.02).contains(&skew), "{width}x{height} -> {w}x{h}");
        }
    }

    #[test]
    fn shrinking_averages_and_keeps_flat_colours_exact() {
        for value in [0_u8, 1, 127, 254, 255] {
            let pixels = [value, value, value, 255].repeat(1920 * 1080);
            // 온통 검은 화면은 look 이 그림으로 주지 않는다. 바로 만든다.
            let (_, png) = Shot { pixels, area: area(0, 0, 1920, 1080), limits: LIMITS }.encode();
            assert!(unpack(&png).2.iter().all(|byte| *byte == value));
        }
        // 검정과 흰색이 한 줄씩 번갈아 있는 화면을 반으로 줄이면 회색이다.
        let stripes: Vec<u8> = (0..56 * 56).flat_map(|i| [if i / 56 % 2 == 0 { 0 } else { 255 }; 4]).collect();
        let (info, png) = picture(&stripes, 56, 56, None, ImageLimits { side: 28, patches: 1 });
        assert_eq!((info.width, info.height), (28, 28));
        assert!(unpack(&png).2.iter().all(|byte| *byte == 128));
    }

    /// 무게의 합은 늘 4096 이다. 넓은 화면을 크게 줄이면 반올림으로 어긋난 만큼이 첫 무게보다 커지기도 한다.
    #[test]
    fn shares_every_source_pixel_out_exactly() {
        for source in (1569..40_000).step_by(53) {
            for (_, weights) in spans(source, 1568) {
                assert_eq!(weights.iter().map(|weight| u64::from(*weight)).sum::<u64>(), 4096, "{source}");
            }
        }
    }

    #[test]
    fn cuts_a_region_out_at_full_size() {
        let pixels = painting(1920, 1080);
        let (info, png) = picture(&pixels, 1920, 1080, Some(area(100, 50, 300, 200)), LIMITS);
        assert_eq!(info, ImageInfo { area: area(100, 50, 300, 200), width: 300, height: 200 });
        let (_, _, rgb) = unpack(&png);
        for (x, y) in [(0, 0), (299, 0), (17, 120), (299, 199)] {
            let (at, from) = ((y * 300 + x) * 3, ((y + 50) * 1920 + x + 100) * 4);
            assert_eq!(rgb[at..at + 3], pixels[from..from + 3]);
        }
        // 화면 밖으로 걸친 부분은 잘린다.
        let (info, _) = picture(&pixels, 1920, 1080, Some(area(1900, 1000, 300, 300)), LIMITS);
        assert_eq!(info.area, area(1900, 1000, 20, 80));
    }

    #[test]
    fn counts_the_same_tiles_as_comparing_pixels() {
        let (width, height) = (250_usize, 130_usize);
        let before = painting(width, height);
        let mut after = before.clone();
        let mut expected = std::collections::HashSet::new();
        for step in 0..40 {
            let (x, y) = (step * 37 % width, step * 53 % height);
            after[(y * width + x) * 4] ^= 0x40;
            expected.insert((x / TILE, y / TILE));
        }
        let mut marks = Marks::default();
        let (w, h) = (width as u16, height as u16);
        let mark = SnapshotRequest { mark: Some(3), ..Default::default() };
        marks.look(screen(&before, w, h), &mark).unwrap();
        let since = SnapshotRequest { since: Some(3), ..Default::default() };
        assert_eq!(marks.look(screen(&before, w, h), &since).unwrap().changed_tiles, Some(0));
        assert_eq!(marks.look(screen(&after, w, h), &since).unwrap().changed_tiles, Some(expected.len()));
    }

    #[test]
    fn a_region_ignores_changes_outside_it() {
        let before = painting(320, 160);
        let mut after = before.clone();
        after[(100 * 320 + 200) * 4] ^= 1;
        let mut marks = Marks::default();
        marks.look(screen(&before, 320, 160), &SnapshotRequest { mark: Some(0), ..Default::default() }).unwrap();
        let mut changed = |region| {
            let request = SnapshotRequest { since: Some(0), region: Some(region), ..Default::default() };
            marks.look(screen(&after, 320, 160), &request).unwrap().changed_tiles
        };
        assert_eq!(changed(area(0, 0, 100, 100)), Some(0));
        assert_eq!(changed(area(192, 96, 16, 16)), Some(1));
        assert_eq!(changed(area(190, 90, 200, 200)), Some(1));
    }

    #[test]
    fn marking_a_region_rewrites_only_that_part() {
        let first = painting(320, 160);
        let second: Vec<u8> = first.iter().map(|byte| byte ^ 0x10).collect();
        let mut marks = Marks::default();
        marks.look(screen(&first, 320, 160), &SnapshotRequest { mark: Some(1), ..Default::default() }).unwrap();
        let part = SnapshotRequest { since: Some(1), mark: Some(1), region: Some(area(0, 0, 160, 160)), ..Default::default() };
        assert_eq!(marks.look(screen(&second, 320, 160), &part).unwrap().changed_tiles, Some(100));
        // 왼쪽 절반은 새 화면으로 적혔고 오른쪽 절반은 옛 화면 그대로다.
        assert_eq!(marks.look(screen(&second, 320, 160), &part).unwrap().changed_tiles, Some(0));
        let all = SnapshotRequest { since: Some(1), ..Default::default() };
        assert_eq!(marks.look(screen(&second, 320, 160), &all).unwrap().changed_tiles, Some(100));
    }

    #[test]
    fn a_region_marked_first_still_covers_the_whole_screen() {
        let pixels = painting(320, 160);
        let mut marks = Marks::default();
        let part = SnapshotRequest { mark: Some(1), region: Some(area(0, 0, 16, 16)), ..Default::default() };
        marks.look(screen(&pixels, 320, 160), &part).unwrap();
        let all = SnapshotRequest { since: Some(1), ..Default::default() };
        assert_eq!(marks.look(screen(&pixels, 320, 160), &all).unwrap().changed_tiles, Some(0));
    }

    #[test]
    fn a_resized_screen_has_nothing_to_compare_with() {
        let (small, large) = (painting(160, 160), painting(320, 160));
        let mut marks = Marks::default();
        marks.look(screen(&small, 160, 160), &SnapshotRequest { mark: Some(0), ..Default::default() }).unwrap();
        let look = marks
            .look(screen(&large, 320, 160), &SnapshotRequest { since: Some(0), ..Default::default() })
            .unwrap();
        assert!(look.baseline_missing);
        assert_eq!(look.changed_tiles, None);
    }

    #[test]
    fn gives_no_picture_before_something_is_seen() {
        // 검은색으로 칠한 화면. 투명도만 다른 것도 검다.
        let mut black = vec![0; 160 * 160 * 4];
        black.iter_mut().skip(3).step_by(4).for_each(|alpha| *alpha = 255);
        let mut dot = black.clone();
        dot[160 * 160 * 4 - 2] = 1;
        let mut marks = Marks::default();
        let mut see = |pixels: &[u8], painted| {
            let screen = Screen { painted, ..screen(pixels, 160, 160) };
            let look = marks.look(screen, &SnapshotRequest { image: Some(LIMITS), ..Default::default() }).unwrap();
            assert_eq!(look.painted, look.shot.is_some());
            look.painted
        };
        assert!(!see(&dot, false));
        assert!(!see(&black, true));
        assert!(see(&dot, true));
        // 한 번 보인 뒤의 검은 화면은 화면이다. 다시 붙거나 크기가 바뀌면(painted 가 내려간다) 처음부터다.
        assert!(see(&black, true));
        assert!(!see(&black, false));
        assert!(!see(&black, true));
    }

    #[test]
    fn refuses_what_it_cannot_do() {
        let pixels = painting(160, 160);
        let mut marks = Marks::default();
        let mut ask = |request| marks.look(screen(&pixels, 160, 160), &request).is_err();
        assert!(ask(SnapshotRequest { region: Some(area(160, 0, 10, 10)), ..Default::default() }));
        assert!(ask(SnapshotRequest { region: Some(area(0, 0, 0, 10)), ..Default::default() }));
        assert!(ask(SnapshotRequest { mark: Some(MAX_MARKS), ..Default::default() }));
        let nothing = Screen { pixels: &[], width: 0, height: 0, painted: false };
        assert!(marks.look(nothing, &SnapshotRequest::default()).is_err());
    }

    /// 데스크톱이 읽는 계약이다(apps/desktop/src/main/remote-snapshot.ts).
    #[test]
    fn speaks_the_shape_the_desktop_reads() {
        let request: SnapshotRequest = serde_json::from_str(
            r#"{"region":{"x":1,"y":2,"width":3,"height":4},"since":5,"mark":6,"image":{"side":1568,"patches":1568}}"#,
        )
        .unwrap();
        assert_eq!(request.region, Some(area(1, 2, 3, 4)));
        assert_eq!((request.since, request.mark), (Some(5), Some(6)));
        assert_eq!(request.image.unwrap().side, 1568);

        let mut reply = SnapshotReply {
            kind: "vncSnapshot",
            request_id: "vnc-1".to_owned(),
            session_id: "s".to_owned(),
            desktop_width: 1920,
            desktop_height: 1080,
            painted: true,
            clipboard: None,
            changed_tiles: None,
            baseline_missing: false,
            image: None,
        };
        assert_eq!(
            serde_json::to_string(&reply).unwrap(),
            r#"{"type":"vncSnapshot","requestId":"vnc-1","sessionId":"s","desktopWidth":1920,"desktopHeight":1080,"painted":true}"#
        );
        reply.clipboard = Some(false);
        reply.changed_tiles = Some(3);
        reply.baseline_missing = true;
        reply.image = Some(ImageInfo { area: area(1, 2, 3, 4), width: 3, height: 4 });
        assert!(serde_json::to_string(&reply).unwrap().ends_with(
            r#""painted":true,"clipboard":false,"changedTiles":3,"baselineMissing":true,"image":{"area":{"x":1,"y":2,"width":3,"height":4},"width":3,"height":4}}"#
        ));
    }
}
