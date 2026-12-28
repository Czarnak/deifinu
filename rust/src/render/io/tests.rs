use super::*;
use serde_json::json;

#[test]
fn exact_decimal_and_radix_fields_round_trip_wide_values() {
    for value in [
        "9007199254740992",
        "9007199254740993",
        "18446744073709551615",
    ] {
        for locale in ["en-US", "de-DE", "pl-PL", "ar-EG", "hi-IN"] {
            for format in [
                "{I}",
                "{000000000000000000}",
                "{N2}",
                "{F2}",
                "{H16,2}",
                "{B64,4}",
            ] {
                let rendered = format_io_output(&json!(value), format, locale, "LWord");
                let parsed = parse_io_input(&rendered, format, locale, "LWord").unwrap();
                assert_eq!(
                    parsed.trim_start_matches('0'),
                    value,
                    "{locale} {format} {rendered}"
                );
            }
        }
    }
    let wide = json!("18446744073709551615");
    assert_eq!(
        format_io_output(&wide, "{H16,2}", "en-US", ""),
        "FF FF FF FF FF FF FF FF"
    );
    assert_eq!(
        format_io_output(&wide, "{N2}", "de-DE", ""),
        "18.446.744.073.709.551.615,00"
    );
    assert_eq!(
        format_io_output(&json!("-9223372036854775808"), "{I21}", "en-US", ""),
        "-009223372036854775808"
    );
    assert_eq!(
        format_io_output(
            &json!("9007199254740993"),
            "{000000000000000000}",
            "en-US",
            ""
        ),
        "009007199254740993"
    );
    assert_eq!(
        format_io_output(&json!("9007199254740993"), "{+E3}", "en-US", "LWord"),
        "+9.007E+15"
    );
}

#[test]
fn localized_precision_grouping_and_units() {
    for (locale, decimal, group) in [
        ("en-US", ".", ","),
        ("de-DE", ",", "."),
        ("pl-PL", ",", "\u{a0}"),
        ("fr-FR", ",", "\u{202f}"),
    ] {
        for (pattern, value, shown, parsed) in [
            (
                "P {+N2} Pa",
                12345.6789,
                format!("P +12{group}345{decimal}68 Pa"),
                "+12345.68",
            ),
            ("{N1}", 1234.5, format!("1{group}234{decimal}5"), "1234.5"),
            ("{F3}", -0.1234, format!("-0{decimal}123"), "-0.123"),
            (
                "{+E2} V",
                1234.56,
                format!("+1{decimal}23E+3 V"),
                "+1.23E+3",
            ),
            ("{E1}", -0.001234, format!("-1{decimal}2E-3"), "-1.2E-3"),
            ("{E0}", 0., "0E+0".into(), "0E+0"),
        ] {
            assert_eq!(
                format_io_output(&json!(value), pattern, locale, "Real"),
                shown,
                "{locale} {pattern}"
            );
            assert_eq!(
                parse_io_input(&shown, pattern, locale, "LReal").unwrap(),
                parsed
            );
        }
        assert!(parse_io_input(&format!("1{group}23{decimal}50"), "{N2}", locale, "Real").is_err());
        assert!(parse_io_input(&format!("1{decimal}23E+-3"), "{E2}", locale, "Real").is_err());
    }
    assert_eq!(
        format_io_output(&json!(12345678.5), "{N1}", "hi-IN", ""),
        "1,23,45,678.5"
    );
    assert_eq!(
        parse_io_input("1,23,45,678.5", "{N1}", "hi-IN", "LReal").unwrap(),
        "12345678.5"
    );
    assert_eq!(
        parse_io_input("1.234,75 bar", "{N2} bar", "de-DE", "Real").unwrap(),
        "1234.75"
    );
    assert_eq!(
        parse_io_input("0,25", "{F2}", "pl-PL", "Real").unwrap(),
        "0.25"
    );
}

#[test]
fn scientific_edits_are_unambiguous_and_decimal_rounds_away_from_zero() {
    for value in ["1.24E+3", "1.234E+3"] {
        assert_eq!(
            parse_io_input(value, "{E2}", "de-DE", "Real").unwrap(),
            value
        );
        assert!(parse_io_input(value, "{N2}", "de-DE", "Real").is_err());
    }
    assert!(parse_io_input("1.24", "{E2}", "de-DE", "Real").is_err());
    assert!(parse_io_input("1.2.3E+3", "{E2}", "de-DE", "Real").is_err());
    assert_eq!(
        format_io_output(&json!(42.75), "{F1}", "de-DE", "Real"),
        "42,8"
    );
    assert_eq!(
        format_io_output(&json!(-2.25), "{F1}", "de-DE", "Real"),
        "-2,3"
    );
    assert_eq!(
        format_io_output(&json!(1.25), "{E1}", "en-US", "LReal"),
        "1.3E+0"
    );
    assert_eq!(
        format_io_output(&json!(1.15), "{E1}", "en-US", "LReal"),
        "1.1E+0"
    );
    assert_eq!(
        format_io_output(&json!(9.999), "{E2}", "en-US", "LReal"),
        "1.00E+1"
    );
    assert_eq!(
        format_io_output(&json!(5e-324), "{E2}", "en-US", "LReal"),
        "4.94E-324"
    );
    assert_eq!(
        format_io_output(&json!(1.005), "{F2}", "en-US", "LReal"),
        "1.01"
    );
    assert_eq!(
        format_io_output(&json!(-8.99), "{I4}", "en-US", "Real"),
        "-0008"
    );
}

#[test]
fn literal_formats_affixes_and_text_are_preserved() {
    for format in ["{D,long}", "text", "{I}{{S}}", "{H123}", "{B8,9}"] {
        assert!(!supports_io_format(format));
        assert_eq!(format_io_output(&json!(42), format, "en-US", ""), "42");
        assert_eq!(
            parse_io_input("011", format, "en-US", "Int").unwrap(),
            "011"
        );
    }
    assert!(supports_io_format(""));
    assert_eq!(format_io_output(&json!(null), "{I}", "en-US", ""), "");
    assert_eq!(
        format_io_output(&json!(5), "{0000} = {H4}", "en-US", ""),
        "0005 = 0005"
    );
    assert_eq!(
        parse_io_input("a5", "a{I}{S}", "en-US", "Int").unwrap(),
        "a5"
    );
    assert_eq!(
        format_io_output(&json!("00012"), "{I}", "en-US", "ChromDataType_WString[5]"),
        "00012"
    );
    assert_eq!(
        format_io_output(&json!("A🚂B"), "{S2}", "en-US", "WString"),
        "A🚂"
    );
    assert_eq!(
        parse_io_input("Mode Motor", "Mode {S}", "en-US", "String").unwrap(),
        "Motor"
    );
    assert_eq!(parse_io_input("5.00", "{F2}", "en-US", "Int").unwrap(), "5");
    assert_eq!(
        parse_io_input("5.00", "{F2}", "en-US", "Real").unwrap(),
        "5.00"
    );
    assert_eq!(
        parse_io_input("5.00", "{F2}", "en-US", "WChar").unwrap(),
        "5.00"
    );
}

#[test]
fn radix_width_group_size_and_input_limits() {
    assert_eq!(
        format_io_output(&json!(80), "{B8,4}", "en-US", "Byte"),
        "0101 0000"
    );
    assert_eq!(
        format_io_output(&json!("Word#16#A_B"), "{h6,2}", "en-US", "Word"),
        "00 00 AB"
    );
    assert_eq!(
        format_io_output(&json!(1), "{b99,0}", "en-US", "Byte").len(),
        64
    );
    assert_eq!(format_io_output(&json!(-1), "{H2}", "en-US", "Int"), "-1");
    assert_eq!(
        parse_io_input("0b0101 0000", "{B8,4}", "en-US", "Byte").unwrap(),
        "80"
    );
    assert_eq!(
        parse_io_input("0H f f", "{H}", "en-US", "Byte").unwrap(),
        "255"
    );
    for input in ["0b0102", "-01", "+01", "0B", &"1".repeat(65)] {
        assert!(parse_io_input(input, "{B8,4}", "en-US", "Byte").is_err());
    }
    for input in ["0xz", "-01", "+01", "0H", "10000000000000000"] {
        assert!(parse_io_input(input, "{H}", "en-US", "Byte").is_err());
    }
}
