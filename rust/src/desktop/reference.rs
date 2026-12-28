//! An inspection overlay only. No path, bytes or offsets enter the project,
//! simulator, desktop preferences or render exports.
use super::*;
use anyhow::ensure;
use image::{ImageDecoder, ImageFormat, ImageReader, Limits};
use std::io::{Cursor, Read};

const MAX_FILE: u64 = 32 * 1024 * 1024;
const MAX_PIXELS: u64 = 16 * 1024 * 1024;

pub(super) struct Reference {
    texture: egui::TextureHandle,
    offset: [i32; 2],
    blend: u8,
}

fn decode(bytes: &[u8], side: usize) -> Result<egui::ColorImage> {
    ensure!(bytes.len() as u64 <= MAX_FILE, "Screenshot exceeds 32 MiB");
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    ensure!(
        matches!(
            reader.format(),
            Some(ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP | ImageFormat::Bmp)
        ),
        "Select a PNG, JPEG, WebP or BMP screenshot"
    );
    let mut limits = Limits::default();
    let side = side.min(8192) as u32;
    limits.max_image_width = Some(side);
    limits.max_image_height = Some(side);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let decoder = reader.into_decoder()?;
    let (width, height) = decoder.dimensions();
    ensure!(
        width > 0 && height > 0 && u64::from(width) * u64::from(height) <= MAX_PIXELS,
        "Screenshot exceeds 16 megapixels"
    );
    let rgba = image::DynamicImage::from_decoder(decoder)?.into_rgba8();
    Ok(egui::ColorImage::from_rgba_unmultiplied(
        [width as usize, height as usize],
        &rgba,
    ))
}

impl Reference {
    pub fn load(ctx: &egui::Context, path: &Path) -> Result<Self> {
        ensure!(path.is_file(), "Choose a screenshot file");
        let mut bytes = vec![];
        std::fs::File::open(path)?
            .take(MAX_FILE + 1)
            .read_to_end(&mut bytes)?;
        let image = decode(&bytes, ctx.input(|i| i.max_texture_side))?;
        Ok(Self {
            texture: ctx.load_texture("local comparison", image, egui::TextureOptions::LINEAR),
            offset: [0; 2],
            blend: 50,
        })
    }

    pub fn controls(&mut self, ui: &mut egui::Ui) -> bool {
        ui.horizontal_wrapped(|ui| {
            let [w, h] = self.texture.resolution();
            ui.label(format!("Screenshot · {w} × {h}"));
            ui.add(egui::Slider::new(&mut self.blend, 0..=100).suffix("%"));
            for (axis, value) in ["X", "Y"].into_iter().zip(&mut self.offset) {
                ui.add(
                    egui::DragValue::new(value)
                        .prefix(format!("{axis} "))
                        .range(-32768..=32768),
                );
            }
            ui.button("Remove screenshot").clicked()
        })
        .inner
    }

    fn rect(&self, frame: egui::Rect, scale: f32) -> egui::Rect {
        egui::Rect::from_min_size(
            frame.min + vec2(self.offset[0] as f32, self.offset[1] as f32) * scale,
            self.texture.resolution_vec2() * scale,
        )
    }

    pub fn backdrop(&self, ui: &egui::Ui, frame: egui::Rect, scale: f32) -> Color {
        if self.blend != 0 {
            ui.painter().with_clip_rect(frame).image(
                self.texture.id(),
                self.rect(frame, scale),
                egui::Rect::from_min_max(egui::Pos2::ZERO, egui::pos2(1., 1.)),
                Color::WHITE,
            );
        }
        Color::from_white_alpha(((100 - u16::from(self.blend)) * 255 / 100) as u8)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const MIXER: &[u8] = include_bytes!(
        "../../../examples/render-demo.deifinu/faceplates/MixerStatus/1.0/graphics/mixer.png"
    );

    #[test]
    fn raster_only_and_bounded_by_display() -> Result<()> {
        assert_eq!(decode(MIXER, 1024)?.resolution()[0], 96);
        assert!(decode(MIXER, 95).is_err());
        assert!(decode(&MIXER[..30], 1024).is_err());
        assert!(decode(b"<svg></svg>", 1024).is_err());
        Ok(())
    }

    #[test]
    fn offsets_stay_in_screen_pixels_and_never_follow_a_new_screen() {
        let ctx = egui::Context::default();
        let mut desk = Desk::default();
        ctx.run_ui(Default::default(), |ui| {
            egui::CentralPanel::default().show(ui, |ui| {
                let mut reference = Reference {
                    texture: ctx.load_texture(
                        "test",
                        decode(MIXER, 1024).unwrap(),
                        Default::default(),
                    ),
                    offset: [11, -7],
                    blend: 100,
                };
                let frame = egui::Rect::from_min_size(egui::pos2(20., 80.), vec2(720., 400.));
                let placement = reference.rect(frame, 2.);
                assert_eq!(placement.min, egui::pos2(42., 66.));
                assert_eq!(placement.width(), 192.);
                assert_eq!(reference.backdrop(ui, frame, 2.), Color::TRANSPARENT);
                reference.blend = 0;
                assert_eq!(reference.backdrop(ui, frame, 2.), Color::WHITE);
                desk.view.reference = Some(reference);
            });
        })
        .drop_without_applying_deltas();
        desk.example().unwrap();
        assert!(desk.view.reference.is_none());
    }
}
