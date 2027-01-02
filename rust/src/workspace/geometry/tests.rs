use super::*;
use serde_json::json;

const SIZE: Size = Size {
    width: 300.0,
    height: 480.0,
};

fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
    Rect {
        x,
        y,
        width,
        height,
    }
}

fn bench() -> Value {
    let source = include_str!(
        "../../../../tests/fixtures/screen-workspace/Demo/Runtime/Screens/Bench.screen.hmi.yml"
    );
    let document = crate::projection::parse(source, &mut 2_000_000).unwrap();
    crate::projection::project("Bench.screen.hmi.yml", &document).unwrap()
}

#[test]
fn workspace_uses_only_positive_authored_dimensions() {
    let mut view = bench();
    view["width"] = json!(999);
    view["root"]["properties"]["Width"] = json!(" +3.0e2 ");
    assert_eq!(authored_size(&view), Some(SIZE));
    assert_eq!(workspace_bounds(SIZE), rect(-300.0, -480.0, 900.0, 1440.0));
    for bad in [
        json!(null),
        json!("0"),
        json!(-1),
        json!("1e309"),
        json!("0x10"),
    ] {
        view["root"]["properties"]["Height"] = bad;
        assert_eq!(authored_size(&view), None);
    }
}

#[test]
fn union_includes_child_protrusion_without_reapplying_its_local_transform() {
    let view = bench();
    let rows = screen_footprints(&view);
    assert_eq!(rows.len(), 4);
    let assembly = &rows[2];
    assert!(assembly.complete && assembly.ancestors.is_empty());
    assert_eq!(assembly.node["name"], "Assembly");
    assert_eq!(assembly.bounds, Some(rect(195.0, 100.0, 65.0, 70.0)));
    let child = &rows[3];
    assert_eq!(child.layer, "Layer_0");
    assert_eq!(child.ancestors, ["Assembly"]);
    assert_eq!(child.node["properties"]["Left"], -10);
    assert_eq!(child.movement_angle, 0.0);
    assert_eq!(
        json!(child.bounds),
        json!({"x":195,"y":115,"width":30,"height":40})
    );
}

#[test]
fn missing_shape_blocks_every_ancestor_and_fixed_pivots_rotate_the_move() {
    let view = json!({"root":{"children":[{"kind":"layer","name":"L","children":[
        {"kind":"group","name":"Outer","geometry":rect(0.0,0.0,10.0,10.0),
         "properties":{"RotationAngle":30},"children":[
            {"kind":"group","name":"Inner","geometry":rect(1.0,1.0,2.0,2.0),
             "properties":{"RotationAngle":"45","RotationCenterPlacement":"2"},"children":[
                {"name":"Leaf","geometry":rect(-5.0,2.0,6.0,10.0),
                 "properties":{"RotationAngle":-5,"RotationCenterPlacement":"AbsoluteToContainer"}},
                {"name":"Missing","geometry":null}
             ]}
         ]}
    ]}]}});
    let rows = screen_footprints(&view);
    assert_eq!(rows[0].bounds, Some(rect(-5.0, 0.0, 15.0, 12.0)));
    assert!(!rows[0].complete && !rows[1].complete && rows[2].complete && !rows[3].complete);
    assert_eq!(rows[2].ancestors, ["Outer", "Inner"]);
    assert_eq!(
        rows.iter().map(|r| r.movement_angle).collect::<Vec<_>>(),
        [0., 75., 70., 75.]
    );
}

#[test]
fn edges_and_whole_pixel_bounds_tolerate_projection_noise_only() {
    let area = workspace_bounds(SIZE);
    let box_ = rect(306.00000000001, -480.25, 294.0, 476.0);
    assert_eq!(overflows(box_, area), ["top"]);
    assert_eq!(fit_translation(box_, area, 0.0), Some((0, 1)));
    assert_eq!(
        fit_translation(Rect { x: 306.01, ..box_ }, area, 360.0),
        Some((-1, 1))
    );
    assert_eq!(fit_translation(rect(0.1, 0.0, 900.0, 5.0), area, 0.0), None);
    assert_eq!(
        overflows(rect(-301., -481., 902., 1442.), area),
        ["left", "top", "right", "bottom"]
    );
    assert!(contains_box(
        area,
        Rect {
            x: area.x - 1e-9,
            ..area
        }
    ));
    assert!(!contains_box(
        area,
        Rect {
            x: area.x - 1e-7,
            ..area
        }
    ));
    assert_eq!(
        json!(rect(0., -0., 1.25, 50.)),
        json!({"x":0,"y":0,"width":1.25,"height":50})
    );
}

#[test]
fn constrained_move_clamps_all_edges_and_rounds_ties_toward_positive_infinity() {
    let group = rect(-100., -20., 399., 501.);
    let area = workspace_bounds(SIZE);
    assert_eq!(
        constrain_move(group, area, (-1000., -2000.)),
        Some((-200, -460))
    );
    assert_eq!(constrain_move(group, area, (400., 700.)), Some((301, 479)));
    assert_eq!(constrain_move(group, area, (-0.5, 0.5)), Some((0, 1)));
}

#[test]
fn nearest_local_integer_translation_rechecks_both_rotated_axes() {
    let plate = rect(5., 5., 294., 476.);
    let screen = screen_bounds(SIZE);
    assert_eq!(fit_translation(plate, screen, 90.), Some((-1, 0)));
    assert_eq!(fit_translation(plate, screen, 45.), Some((-1, -1)));
    let narrow = rect(-5.9641016151, 8.4019237886, 9.9282032303, 9.1961524227);
    assert_eq!(
        fit_translation(narrow, rect(0., 0., 10., 30.), 30.),
        Some((4, -5))
    );
    let thin = rect(-0.510, 25., 899.887, 80.);
    assert_eq!(
        fit_translation(thin, rect(0., 0., 900., 480.), 5.),
        Some((1, 5))
    );
    assert_eq!(
        fit_translation(Rect { x: 1e30, ..plate }, screen, 90.),
        None
    );
    assert_eq!(
        fit_translation(
            Rect {
                width: 301.,
                ..plate
            },
            screen,
            90.
        ),
        None
    );
}

fn path(kind: &str, points: &[(f64, f64)]) -> Value {
    json!({"kind":kind,"x":-10,"y":-10,"width":330,"height":510,
        "points":points.iter().map(|(x,y)| json!({"x":x,"y":y})).collect::<Vec<_>>()})
}

#[test]
fn only_polygons_close_and_enclose_the_screen() {
    let points = [(-10., -10.), (320., -10.), (320., 500.), (-10., 500.)];
    assert!(!outside(&path("polygon", &points), SIZE));
    assert!(outside(&path("polyline", &points), SIZE));
    assert!(outside(
        &path("polygon", &[(-5., 0.), (5., 0.), (10., 0.)]),
        SIZE
    ));
    assert!(!outside(&path("line", &[(-5., 0.), (5., 0.)]), SIZE));
    assert!(outside(&path("arc", &[(-5., -2.), (5., -2.)]), SIZE));
}

#[test]
fn newly_visible_requires_a_visible_child_shape_to_cross_the_screen() {
    let mut before = json!({"kind":"group","visible":true,"children":[
        {"visible":true,"geometry":{"kind":"ellipse","x":-19,"y":-19,"width":20,"height":20}}
    ]});
    let mut after = before.clone();
    after["children"][0]["geometry"]["x"] = json!(-10);
    assert!(newly_visible(&before, &after, SIZE));
    after["visible"] = json!(false);
    assert!(!newly_visible(&before, &after, SIZE));
    after["visible"] = json!(true);
    after["children"][0]["visible"] = json!(false);
    assert!(!newly_visible(&before, &after, SIZE));
    before["children"][0]["geometry"] = Value::Null;
    after["children"][0]["visible"] = json!(true);
    assert!(!newly_visible(&before, &after, SIZE));
}

#[test]
fn contact_alone_does_not_count_as_overlap() {
    let left = rect(0., 0., 10., 10.);
    assert!(!overlaps(left, rect(10., 0., 10., 10.)));
    assert!(overlaps(left, rect(9., 0., 10., 10.)));
    assert!(overlaps(rect(3., 1., 0., 5.), rect(3., 5., 0., 20.)));
}
