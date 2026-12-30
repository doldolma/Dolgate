#![cfg_attr(doc, doc = include_str!("../README.md"))]
#![doc(html_logo_url = "https://cdnweb.devolutions.net/images/projects/devolutions/logos/devolutions-icon-shadow.svg")]
#![allow(clippy::arithmetic_side_effects)] // FIXME: remove

pub mod clearcodec;
pub mod color_conversion;
pub mod diff;
pub mod dwt;
pub mod dwt_extrapolate;
pub mod image_processing;
// PATCH (Dolgate): 상류에 NSCodec 디코더가 없다. ClearCodec 이 사진 영역을 이 서브코덱으로
// 받는데 그냥 건너뛰어서, 화면의 이미지가 통째로 빈 사각형으로 남았다.
pub mod nscodec;
pub mod pointer;
pub mod progressive;
pub mod quantization;
pub mod rdp6;
pub mod rectangle_processing;
pub mod rle;
pub mod rlgr;
pub mod srl;
pub mod subband_reconstruction;
pub mod zgfx;

// PATCH (Dolgate): EGFX 의 두 해독기(RemoteFX Progressive, ClearCodec)를 0.12.0 것으로 바꿨다. 0.9.0 것은
// Windows 화면을 풀지 못하거나 글자를 깨뜨린다. progressive·srl·clearcodec 과 이들이 부르는
// dwt·dwt_extrapolate·rlgr·rectangle_processing·bit_reader 가 0.12.0 의 파일이고 나머지는 0.9.0 이다.
// 크레이트를 0.12.0 이상으로 올리면 이 섞임은 없앤다.
mod bit_reader;
mod utils;

/// # Panics
///
/// Panics if `input.len()` is not 4096 (64 * 46).
pub fn rfx_encode_component(
    input: &mut [i16],
    output: &mut [u8],
    quant: &ironrdp_pdu::codecs::rfx::Quant,
    mode: ironrdp_pdu::codecs::rfx::EntropyAlgorithm,
) -> Result<usize, rlgr::RlgrError> {
    assert_eq!(input.len(), 64 * 64);

    let mut temp = [0; 64 * 64]; // size = 8k, too big?

    dwt::encode(input, temp.as_mut_slice());
    quantization::encode(input, quant);
    subband_reconstruction::encode(&mut input[4032..]);
    rlgr::encode(mode, input, output)
}
