use super::*;
use crate::{bundle::Document, projection, render::Simulation};
use resvg::tiny_skia::Pixmap;
use serde_json::json;

fn render(doc: &Document, items: Value) -> Pixmap {
    let source = json!({"Screens":{"Main":{
        "Width":144,"Height":80,"BackColor":"White",
        "Layers":{"Base":{"Items":items}}
    }}});
    let screen = projection::project("Main.screen.hmi.yml", &source).unwrap();
    Simulation {
        document: doc,
        language: "en-US",
        tags: &Default::default(),
        alternate: false,
        wireframe: false,
    }
    .render(&screen)
    .unwrap()
}

fn rgb(image: &Pixmap, x: u32, y: u32) -> [u8; 3] {
    let pixel = image.pixel(x, y).unwrap();
    [pixel.red(), pixel.green(), pixel.blue()]
}

fn line(p: Value) -> String {
    let mut canvas = Canvas {
        svg: String::new(),
        remaining: 100,
        scale: 1.,
        now: chrono::DateTime::UNIX_EPOCH.naive_utc(),
    };
    let geom = Geometry::projected(&json!({"x":70,"y":120,"width":26,"height":0,
        "points":[{"x":70,"y":120},{"x":96,"y":120}]}))
    .unwrap();
    draw(&mut canvas, "HmiLine", &p, &geom, false, false).unwrap();
    canvas.svg
}

#[test]
fn dashed_line_uses_two_paints_and_a_solid_head_over_the_full_shaft() {
    let svg = line(
        json!({"EndType":2,"DashType":4,"LineWidth":3,"LineColor":"Blue","AlternateLineColor":"0x80ff0000"}),
    );
    assert_eq!(svg.matches("points='0,0 26,0 '").count(), 2);
    assert_eq!(svg.matches("stroke-linecap='butt'").count(), 2);
    let alt = svg.find("stroke-dasharray='0 3 3 3 3 3 9 0'").unwrap();
    let main = svg.find("stroke-dasharray='9 3 3 3 3 3'").unwrap();
    assert!(
        alt < main
            && svg[..alt].contains("stroke='#ff0000'")
            && svg[alt..main].contains("stroke='#0000ff'")
    );
    let head = svg.split_once("<path").unwrap().1;
    assert!(head.contains("fill='#0000ff'") && head.contains("M 30.5 0 L 21.5 4.5 L 21.5 -4.5 Z"));
    assert!(!head.contains("stroke-dasharray"));
}

#[test]
fn caps_compensate_dash_lengths_and_respect_zero_width() {
    let svg = line(json!({"DashType":"DashType.Dash","CapType":256,"LineWidth":3}));
    assert!(svg.contains("stroke-linecap='square'") && svg.contains("stroke-dasharray='6 6'"));
    let svg = line(json!({"LineWidth":3,"StartType":"EmptyArrow","EndType":"EmptyCircle"}));
    assert!(svg.contains("M 4.5 -4.5 L -4.5 0 L 4.5 4.5 L 0 0 Z"));
    assert!(svg.contains("M 21.5 0 A") && svg.contains("M 24.2 0 A"));
    let svg = line(json!({"LineWidth":0,"EndType":"Arrow","DashType":"Dash"}));
    assert!(!svg.contains("<path") && !svg.contains("stroke-dasharray"));
}

#[test]
fn repeated_points_do_not_change_marker_directions() {
    let points = [
        Point(0., 0.),
        Point(0., 0.),
        Point(0., 10.),
        Point(20., 10.),
        Point(20., 10.),
    ];
    let start = Marker::from_points(points.into_iter()).unwrap();
    let end = Marker::from_points(points.into_iter().rev()).unwrap();
    assert_eq!(start.direction, Point(0., -10.));
    assert_eq!(end.direction, Point(20., 0.));
    assert!(Marker::from_points(points[..2].iter().copied()).is_none());
}

#[test]
fn signed_arc_has_a_tangential_end_and_only_partial_segments_close_to_center() {
    let (path, markers) = ends::arc(40., 20., 0., -90., false);
    assert!(path.starts_with("M 80 20 A 40 20 0 0 0 40 0"));
    let marker = markers[1].unwrap();
    assert!((marker.direction.0 + 40.).abs() < 1e-8 && marker.direction.1.abs() < 1e-8);
    let (segment, ends) = ends::arc(40., 20., 0., 270., true);
    assert!(segment.contains("A 40 20 0 1 1") && segment.ends_with("L 40 20 Z"));
    assert!(ends.iter().all(Option::is_none));
    let full = ends::arc(40., 20., 25., -720., true).0;
    assert_eq!(full.matches(" A ").count(), 2);
    assert!(full.ends_with(" Z") && !full.contains(" L "));
    assert!(
        ends::arc(40., 20., 0., 0., false)
            .1
            .iter()
            .all(Option::is_none)
    );
}

#[test]
fn rasterizes_segment_gradient_hatch_transparency_and_inset_border() {
    let image = render(
        &Document::default(),
        json!({
            "Segment":{"ObjectType":"HmiCircleSegment","CenterX":22,"CenterY":22,"Radius":20,"BackColor":"Blue","BorderWidth":0},
            "Gradient":{"ObjectType":"HmiRectangle","Left":42,"Width":60,"Height":42,"BackFillPattern":1048832,
                "BackColor":"Red","AlternateBackColor":"Lime","ThirdBackColor":"Blue","BorderWidth":0},
            "Cross":{"ObjectType":"HmiRectangle","Left":102,"Width":42,"Height":42,"BackFillPattern":"Cross","BackColor":"Yellow","AlternateBackColor":"Black","BorderWidth":0},
            "Frame":{"ObjectType":"HmiRectangle","Left":4,"Top":48,"Width":36,"Height":28,"BackFillPattern":"Transparent","BackColor":"Red","BorderWidth":4,"BorderColor":"Black","CornerRadius":10},
            "Opacity":{"ObjectType":"HmiRectangle","Left":54,"Top":48,"Width":36,"Height":28,"Opacity":0.5,"BackColor":"Red","BorderWidth":0}
        }),
    );
    assert_eq!(rgb(&image, 29, 14), [0, 0, 255]);
    assert_eq!(rgb(&image, 14, 29), [255; 3]);
    assert!(rgb(&image, 43, 20)[0] > 230);
    assert!(rgb(&image, 72, 20)[1] > 230);
    assert!(rgb(&image, 100, 20)[2] > 230);
    assert_ne!(rgb(&image, 103, 7), rgb(&image, 105, 7));
    assert_eq!(rgb(&image, 3, 60), [255; 3]);
    assert_eq!(rgb(&image, 6, 60), [0; 3]);
    assert_eq!(rgb(&image, 4, 48), [255; 3]);
    assert_eq!(rgb(&image, 18, 60), [255; 3]);
    assert!(matches!(rgb(&image, 66, 60), [255, 127 | 128, 127 | 128]));
}

#[test]
fn bundle_image_stretch_modes_fit_crop_center_and_tile_without_bleeding() {
    let mut doc = Document::default();
    doc.graphics
        .insert("Stripe".into(), "images/stripe.svg".into());
    doc.files.insert("images/stripe.svg".into(),br#"<svg xmlns="http://www.w3.org/2000/svg" width="12" height="6"><rect width="12" height="6" fill="blue"/><rect width="2" height="6" fill="red"/></svg>"#.to_vec());
    let mut items = json!({});
    for (i, mode) in [
        json!("Fill"),
        json!(2),
        json!("UniformToFill"),
        json!(0),
        json!("Tiled"),
    ]
    .into_iter()
    .enumerate()
    {
        items[format!("Image{i}")] = json!({"ObjectType":"HmiGraphicView","Graphic":"GraphicCollection.Stripe","Left":i*28,"Width":24,"Height":24,"GraphicStretchMode":mode,"BackColor":"White"});
    }
    let image = render(&doc, items);
    assert_eq!(rgb(&image, 1, 1), [255, 0, 0]);
    assert_eq!(rgb(&image, 30, 1), [255; 3]);
    assert_eq!(rgb(&image, 30, 13), [255, 0, 0]);
    assert_eq!(rgb(&image, 57, 1), [0, 0, 255]);
    assert_eq!(rgb(&image, 55, 1), [255; 3]);
    assert_eq!(rgb(&image, 85, 11), [255; 3]);
    assert_eq!(rgb(&image, 90, 11), [255, 0, 0]);
    assert_eq!(rgb(&image, 113, 8), [255, 0, 0]);
    assert_eq!(rgb(&image, 125, 8), [255, 0, 0]);
}

#[test]
fn hit_testing_matches_the_default_screen_segment() {
    let source = json!({"Screens":{"Main":{"Width":80,"Height":80,"Layers":{"Base":{"Items":{
        "Segment":{"ObjectType":"HmiCircleSegment","CenterX":40,"CenterY":40,"Radius":35}
    }}}}}});
    let screen = projection::project("Main.screen.hmi.yml", &source).unwrap();
    let scene = Simulation {
        document: &Document::default(),
        language: "en-US",
        tags: &Default::default(),
        alternate: false,
        wireframe: false,
    }
    .scene(&screen, &Default::default())
    .unwrap();
    assert_eq!(scene.hit(50., 30.).unwrap().name, "Segment");
    assert!(scene.hit(50., 50.).is_none());
}
