//! Public details for a new collection or NFT: the manifest (name,
//! description, website, picture) and the picture as PNG, prepared exactly
//! like the official wallet (noid_gui assets/media.rs `PreparedImage::prepare`
//! and `Manifest::hash`, same pinned image crate). The manifest's hash is the
//! `metadata_hash` committed on chain; the files are published with a receipt
//! after the transaction confirms.

use std::io::{Cursor, Read};
use std::path::Path;

use image::{ImageEncoder, ImageFormat, ImageReader};
use serde::Serialize;

use crate::assets::{Manifest, MediaImage, MediaKind, MAX_IMAGE_BYTES};
use crate::Error;

const MAX_INPUT_DIMENSION: u32 = 4096;
const IMAGE_DOMAIN: &[u8] = b"Parano1d/native-image/v1\0";

fn dimension(kind: MediaKind) -> u32 {
    if kind == MediaKind::Nft {
        2048
    } else {
        512
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreparedMedia {
    pub metadata_hash: String,
    pub manifest_hex: String,
    pub image: Option<MediaImage>,
}

/// Decode a PNG, JPEG or WebP picture (up to 4 MB and 4096 px), shrink it to
/// the kind's limit, re-encode as RGBA PNG and hash it.
pub fn prepare_image(bytes: &[u8], kind: MediaKind) -> Result<(MediaImage, Vec<u8>), Error> {
    if bytes.is_empty() || bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err(Error::msg("Choose a PNG, JPEG or WebP picture of up to 4 MB."));
    }
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| Error::msg("The picture's format could not be read."))?;
    if !matches!(reader.format(), Some(ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP)) {
        return Err(Error::msg("Choose a PNG, JPEG or WebP picture."));
    }
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_INPUT_DIMENSION);
    limits.max_image_height = Some(MAX_INPUT_DIMENSION);
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    let image = reader
        .decode()
        .map_err(|_| Error::msg("The picture could not be read within its size limit (4096 x 4096)."))?;
    let max = dimension(kind);
    let image = if image.width() > max || image.height() > max { image.thumbnail(max, max) } else { image }.into_rgba8();
    let (width, height) = image.dimensions();
    let mut png = Vec::new();
    image::codecs::png::PngEncoder::new(&mut png)
        .write_image(image.as_raw(), width, height, image::ExtendedColorType::Rgba8)
        .map_err(|_| Error::msg("The picture could not be prepared."))?;
    if png.len() as u64 > MAX_IMAGE_BYTES {
        return Err(Error::msg("The prepared picture is over 4 MB. Choose a smaller picture."));
    }
    let mut hasher = blake3::Hasher::new();
    hasher.update(IMAGE_DOMAIN);
    hasher.update(&png);
    let record = MediaImage {
        hash: hasher.finalize().to_hex().to_string(),
        media_type: "image/png".into(),
        width,
        height,
        bytes: png.len() as u32,
    };
    Ok((record, png))
}

fn check_text(value: &str, bytes: usize, chars: usize, multiline: bool, message: &str) -> Result<(), Error> {
    let ok = value.len() <= bytes
        && value.chars().count() <= chars
        && value.trim() == value
        && !value.chars().any(|c| {
            (c.is_control() && !(multiline && c == '\n'))
                || matches!(c, '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
        });
    if ok {
        Ok(())
    } else {
        Err(Error::msg(message))
    }
}

/// Build the manifest for a collection or an NFT. With a picture, the PNG is
/// written to `png_out` for publishing.
pub fn prepare_media(
    kind: MediaKind,
    name: &str,
    description: &str,
    website: Option<&str>,
    image_path: Option<&Path>,
    png_out: Option<&Path>,
) -> Result<PreparedMedia, Error> {
    if kind == MediaKind::Token {
        return Err(Error::msg("Tokens are not created here."));
    }
    if name.is_empty() {
        return Err(Error::msg("Enter a name."));
    }
    check_text(name, 256, 64, false, "Use up to 64 characters for the name, without leading or trailing spaces.")?;
    check_text(description, 4096, 1000, true, "Use up to 1,000 characters for the description, without leading or trailing spaces.")?;
    let website = website.filter(|w| !w.is_empty());
    if website.is_some_and(|w| !crate::assets::valid_website(w)) {
        return Err(Error::msg("Enter a valid https:// website without a username or password."));
    }
    let image = match image_path {
        Some(path) => {
            let file = std::fs::File::open(path).map_err(|_| Error::msg("The picture could not be opened."))?;
            let mut bytes = Vec::new();
            file.take(MAX_IMAGE_BYTES + 1).read_to_end(&mut bytes).map_err(|_| Error::msg("The picture could not be read."))?;
            let (record, png) = prepare_image(&bytes, kind)?;
            let out = png_out.ok_or_else(|| Error::msg("No place to save the prepared picture."))?;
            std::fs::write(out, &png).map_err(|_| Error::msg("The prepared picture could not be saved."))?;
            Some(record)
        }
        None if kind == MediaKind::Nft => return Err(Error::msg("Choose a picture for this NFT.")),
        None => None,
    };
    let manifest = Manifest {
        schema: 1,
        kind,
        name: name.to_string(),
        symbol: None,
        description: description.to_string(),
        website: website.map(str::to_string),
        image,
    };
    let bytes = manifest.canonical_bytes()?;
    Ok(PreparedMedia { metadata_hash: manifest.hash()?, manifest_hex: hex::encode(bytes), image: manifest.image })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(w: u32, h: u32) -> Vec<u8> {
        let img = image::RgbaImage::from_pixel(w, h, image::Rgba([10, 20, 30, 255]));
        let mut out = Vec::new();
        image::codecs::png::PngEncoder::new(&mut out).write_image(img.as_raw(), w, h, image::ExtendedColorType::Rgba8).unwrap();
        out
    }

    #[test]
    fn big_pictures_shrink_to_the_kind_limit_and_hash_over_the_png() {
        let (rec, out) = prepare_image(&png(3000, 1500), MediaKind::Nft).unwrap();
        assert_eq!((rec.width, rec.height), (2048, 1024));
        assert_eq!(rec.bytes as usize, out.len());
        let (rec, _) = prepare_image(&png(1000, 1000), MediaKind::Collection).unwrap();
        assert_eq!((rec.width, rec.height), (512, 512));
        let (rec, _) = prepare_image(&png(100, 50), MediaKind::Collection).unwrap();
        assert_eq!((rec.width, rec.height), (100, 50));
        assert!(prepare_image(b"not a picture", MediaKind::Nft).is_err());
        assert!(prepare_image(&png(4097, 10), MediaKind::Nft).is_err());
    }

    #[test]
    fn manifest_matches_the_checker_and_needs_a_picture_for_an_nft() {
        let dir = std::env::temp_dir().join(format!("noid-media-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("in.png");
        let out = dir.join("out.png");
        std::fs::write(&src, png(64, 64)).unwrap();
        let m = prepare_media(MediaKind::Nft, "Night Garden #1", "", Some("https://example.org"), Some(&src), Some(&out)).unwrap();
        // The downloaded-metadata checker accepts exactly these bytes.
        let text = String::from_utf8(hex::decode(&m.manifest_hex).unwrap()).unwrap();
        crate::assets::check_metadata(&m.metadata_hash, &text, MediaKind::Nft).unwrap();
        crate::assets::check_image_file(&out, m.image.as_ref().unwrap()).unwrap();
        assert!(prepare_media(MediaKind::Nft, "No picture", "", None, None, None).is_err());
        assert!(prepare_media(MediaKind::Collection, " padded", "", None, None, None).is_err());
        assert!(prepare_media(MediaKind::Collection, "Site", "", Some("http://x.org"), None, None).is_err());
        prepare_media(MediaKind::Collection, "Plain", "A line\nand another", None, None, None).unwrap();
        std::fs::remove_dir_all(&dir).ok();
    }
}
