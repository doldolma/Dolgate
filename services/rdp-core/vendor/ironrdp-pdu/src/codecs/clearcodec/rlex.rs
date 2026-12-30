//! ClearCodec RLEX subcodec ([MS-RDPEGFX] 2.2.4.1.1.3.1.3).
//!
//! RLEX is a palette-indexed RLE codec with gradient "suite" encoding.
//! It encodes each pixel as a pair: a "run" of repeated color followed
//! by a "suite" (sequential palette walk from startIndex to stopIndex).

use ironrdp_core::{DecodeResult, ReadCursor, ensure_size, invalid_field_err};

/// Maximum palette size per spec.
pub const MAX_PALETTE_COUNT: u8 = 127;

/// A decoded RLEX segment (run + suite).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RlexSegment {
    /// Palette index to repeat for the run portion.
    pub start_index: u8,
    /// Last palette index in the suite walk.
    pub stop_index: u8,
    /// Number of pixels in the run (repeated start color).
    pub run_length: u32,
}

/// Decoded RLEX data: palette + segments.
#[derive(Debug, Clone)]
pub struct RlexData {
    /// BGR palette entries (3 bytes each).
    pub palette: Vec<[u8; 3]>,
    /// Sequence of run+suite segments.
    pub segments: Vec<RlexSegment>,
}

/// Decode RLEX subcodec data.
///
/// The data format:
/// ```text
/// paletteCount(u8) | paletteEntries[paletteCount * 3 bytes BGR]
/// segments[]: packed bit fields
/// ```
///
/// Bit widths derived from palette count:
/// - `stop_index_bits = floor(log2(palette_count - 1)) + 1`
/// - `suite_depth_bits = 8 - stop_index_bits`
pub fn decode_rlex(data: &[u8]) -> DecodeResult<RlexData> {
    let mut src = ReadCursor::new(data);

    ensure_size!(ctx: "RlexPalette", in: src, size: 1);
    let palette_count = src.read_u8();

    if palette_count == 0 {
        return Err(invalid_field_err!("paletteCount", "palette count is 0"));
    }

    if palette_count > MAX_PALETTE_COUNT {
        return Err(invalid_field_err!("paletteCount", "palette count exceeds 127"));
    }

    let palette_byte_count = usize::from(palette_count) * 3;
    ensure_size!(ctx: "RlexPalette", in: src, size: palette_byte_count);

    let mut palette = Vec::with_capacity(usize::from(palette_count));
    for _ in 0..palette_count {
        let b = src.read_u8();
        let g = src.read_u8();
        let r = src.read_u8();
        palette.push([b, g, r]);
    }

    // Compute bit widths: floor(log2(paletteCount - 1)) + 1.
    //
    // PATCH (Dolgate): as in 0.12.0, a one-entry palette is not a special case. stopIndex still occupies one
    // bit and every segment keeps its packed byte. Reading it without that byte shifted every run length by
    // one byte. In a recorded Windows 10 session all 45 such tiles add up to their area only this way.
    let stop_index_bits = if palette_count <= 1 {
        1
    } else {
        bit_length(u32::from(palette_count - 1))
    };
    let suite_depth_bits = 8u8.saturating_sub(stop_index_bits);

    // Decode segments from remaining bytes
    let mut segments = Vec::new();
    decode_segments(&mut src, stop_index_bits, suite_depth_bits, palette_count, &mut segments)?;

    Ok(RlexData { palette, segments })
}

fn decode_segments(
    src: &mut ReadCursor<'_>,
    stop_index_bits: u8,
    suite_depth_bits: u8,
    palette_count: u8,
    segments: &mut Vec<RlexSegment>,
) -> DecodeResult<()> {
    let stop_mask = (1u8 << stop_index_bits) - 1;
    let depth_mask = (1u8 << suite_depth_bits) - 1;

    while !src.is_empty() {
        let packed = src.read_u8();
        let stop_index = packed & stop_mask;
        let suite_depth = (packed >> stop_index_bits) & depth_mask;

        // PATCH (Dolgate): as in 0.12.0, a segment that points outside the palette is an error. Clamping it
        // would draw a shorter suite than the stream asked for and shift everything after it.
        if stop_index >= palette_count {
            return Err(invalid_field_err!("rlexStopIndex", "stop_index exceeds palette count"));
        }
        let start_index = stop_index
            .checked_sub(suite_depth)
            .ok_or_else(|| invalid_field_err!("rlexSuiteDepth", "suite depth exceeds stop index"))?;

        let run_length = decode_run_length(src)?;

        segments.push(RlexSegment {
            start_index,
            stop_index,
            run_length,
        });
    }

    Ok(())
}

/// Decode a variable-length run length value.
/// Uses the same variable-length scheme as the residual layer.
fn decode_run_length(src: &mut ReadCursor<'_>) -> DecodeResult<u32> {
    ensure_size!(ctx: "RlexRunLength", in: src, size: 1);
    let factor1 = src.read_u8();

    if factor1 < 0xFF {
        return Ok(u32::from(factor1));
    }

    ensure_size!(ctx: "RlexRunLength", in: src, size: 2);
    let factor2 = src.read_u16();

    if factor2 < 0xFFFF {
        return Ok(u32::from(factor2));
    }

    ensure_size!(ctx: "RlexRunLength", in: src, size: 4);
    Ok(src.read_u32())
}

/// Compute the number of bits needed to represent a value (floor(log2(n)) + 1).
fn bit_length(n: u32) -> u8 {
    if n == 0 {
        return 0;
    }
    // Result is 1..=32 for non-zero n, always fits in u8
    u8::try_from(32 - n.leading_zeros()).expect("bit length of u32 always fits in u8")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bit_length_values() {
        assert_eq!(bit_length(0), 0);
        assert_eq!(bit_length(1), 1);
        assert_eq!(bit_length(2), 2);
        assert_eq!(bit_length(3), 2);
        assert_eq!(bit_length(4), 3);
        assert_eq!(bit_length(7), 3);
        assert_eq!(bit_length(126), 7);
    }

    #[test]
    fn decode_rlex_two_palette() {
        // palette_count=2, palette=[black, white]
        // stop_index_bits = bit_length(1) = 1
        // suite_depth_bits = 8 - 1 = 7
        let mut data = Vec::new();
        data.push(2); // palette_count
        data.extend_from_slice(&[0x00, 0x00, 0x00]); // black BGR
        data.extend_from_slice(&[0xFF, 0xFF, 0xFF]); // white BGR
        // Segment: packed byte, stop_index=0 (1 bit), suite_depth=0 (7 bits), run=5
        data.push(0x00); // packed: stop=0, depth=0
        data.push(5); // run_length=5
        // Segment: stop_index=1, suite_depth=0, run=3
        data.push(0x01); // packed: stop=1, depth=0
        data.push(3); // run_length=3

        let rlex = decode_rlex(&data).unwrap();
        assert_eq!(rlex.palette.len(), 2);
        assert_eq!(rlex.segments.len(), 2);
        assert_eq!(rlex.segments[0].stop_index, 0);
        assert_eq!(rlex.segments[0].run_length, 5);
        assert_eq!(rlex.segments[1].stop_index, 1);
        assert_eq!(rlex.segments[1].run_length, 3);
    }

    #[test]
    fn reject_zero_palette() {
        let data = [0x00]; // palette_count = 0
        assert!(decode_rlex(&data).is_err());
    }

    #[test]
    fn reject_too_large_palette() {
        let data = [128]; // palette_count = 128 > 127
        assert!(decode_rlex(&data).is_err());
    }
}
