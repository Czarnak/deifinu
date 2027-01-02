use super::*;

#[test]
fn operating_system_checks_native_architecture_and_build_number() {
    assert_eq!(version(10, 0, 10239, "X64").status, Status::Fail);
    assert_eq!(
        version(6, 3, 9600, "X64").detail,
        "Windows 6.3.9600 is too old or not supported."
    );
    assert_eq!(version(10, 0, 10240, "X64").status, Status::Pass);
    assert_eq!(
        version(10, 0, 19045, "X64").detail,
        "Windows 10 (build 19045), X64."
    );
    assert_eq!(
        version(10, 0, 22000, "X64").detail,
        "Windows 11 (build 22000), X64."
    );
    assert_eq!(version(10, 0, 22631, "Arm64").status, Status::Fail);
}

#[test]
fn netfx_limit_and_webview_per_user_fallback_match_the_desktop() {
    for release in [None, Some(528039)] {
        assert_eq!(netfx(release).status, Status::Fail);
    }
    assert_eq!(netfx(Some(528040)).status, Status::Pass);
    assert_eq!(webview([Some(String::new()), None]).status, Status::Fail);
    assert_eq!(webview([Some("0.0.0.0".into()), None]).status, Status::Fail);
    let valid = Some("130.0.2849.80".into());
    for versions in [
        [Some("0.0.0.0".into()), valid.clone()],
        [valid, Some("99".into())],
    ] {
        assert_eq!(
            webview(versions).detail,
            "WebView2 Runtime 130.0.2849.80 is installed."
        );
    }
}

#[test]
fn an_unavailable_membership_check_warns_and_an_unmapped_group_fails() {
    for (membership, status) in [
        (Membership::Member, Status::Pass),
        (Membership::NotMember, Status::Fail),
        (Membership::Missing, Status::Fail),
        (Membership::Unknown, Status::Warn),
    ] {
        let outcome = group(membership);
        assert!(outcome.detail.contains(GROUP));
        assert_eq!(outcome.status, status);
        assert_eq!(outcome.fix.is_none(), status == Status::Pass);
    }
}

#[test]
fn a_registry_error_is_local_to_its_check() {
    let bad = check(
        "netfx48",
        "NetFrameworkTitle",
        Err(anyhow::anyhow!("access denied")),
    );
    assert_eq!(bad.outcome.status, Status::Fail);
    assert_eq!(bad.outcome.detail, "The check could not run: access denied");
    assert!(bad.outcome.fix.is_some());
    let good = check(
        "webview2",
        "WebViewRuntimeTitle",
        Ok(webview([None, Some("130".into())])),
    );
    assert_eq!(good.outcome.status, Status::Pass);
}
