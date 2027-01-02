//! Parse commands before acquiring any project, worker or output resource.
//! Options are positional where the public grammar requires them to be.
use super::editor::{DescribeCommand, EditCommand, EditorCommand, ProjectCommand, TiaCommand};
use super::{Command, Faceplates, Graphics, Vci};
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::PathBuf;

#[cfg(test)]
mod tests;

pub enum Integration {
    Render {
        project: PathBuf,
        screen: String,
        output: PathBuf,
    },
    Plan {
        project: PathBuf,
        export: PathBuf,
        device: String,
        output: PathBuf,
        screens: Vec<String>,
    },
    Verify {
        handoff: PathBuf,
        export: PathBuf,
    },
    Ping,
    Portals,
    Devices {
        target: Target,
        json: bool,
    },
    Probe {
        target: Target,
        device: String,
        allow: bool,
        output: PathBuf,
    },
    Compile {
        target: Target,
        device: String,
        allow: bool,
        save: bool,
    },
    Bundle {
        target: Target,
        device: String,
        output: PathBuf,
        keep: Option<PathBuf>,
        options: BundleOptions,
    },
}

pub struct Target {
    pub pid: u32,
    pub project: Option<PathBuf>,
}

#[derive(Default)]
pub struct BundleOptions {
    pub screen: Vec<String>,
    pub exclude: Vec<String>,
    pub registry: Option<PathBuf>,
    pub compiled: Option<PathBuf>,
    pub zip: bool,
    pub json: bool,
    pub vci_only: bool,
    pub confirm_unverified_compiled: bool,
}

fn valid(value: &str) -> bool {
    !value.trim().is_empty() && !value.starts_with('-')
}

fn digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|c| c.is_ascii_hexdigit())
}

struct Args<'a>(&'a [&'a str]);

impl<'a> Args<'a> {
    fn next(&mut self) -> Option<&'a str> {
        let (head, rest) = self.0.split_first()?;
        self.0 = rest;
        Some(head)
    }

    fn value(&mut self) -> Option<&'a str> {
        self.next().filter(|v| valid(v))
    }
}

pub(super) fn parse(input: &[OsString]) -> Option<Command> {
    let args = input
        .iter()
        .map(|arg| arg.to_str())
        .collect::<Option<Vec<_>>>()?;
    let args = args.as_slice();
    Some(match args {
        ["doctor"] | ["doctor", "--json"] => Command::Doctor {
            json: args.len() == 2,
        },
        ["worker", "ping"] => Command::Integration(Integration::Ping),
        ["worker", "list-portals"] => Command::Integration(Integration::Portals),
        ["graphics", "probe", saved] if valid(saved) => Command::Graphics(Graphics::Probe {
            saved: saved.into(),
        }),
        ["vci", "inventory", workspace] | ["vci", "inventory", workspace, "--json"]
            if valid(workspace) =>
        {
            Command::Vci(Vci::Inventory {
                workspace: workspace.into(),
                json: args.len() == 4,
            })
        }
        ["vci", "bundle", "--live", rest @ ..] => Command::Integration(live("bundle", Args(rest))?),
        ["vci", "bundle", workspace, destination, rest @ ..]
            if valid(workspace) && valid(destination) =>
        {
            Command::Vci(Vci::Bundle {
                workspace: workspace.into(),
                destination: destination.into(),
                options: bundle(Args(rest), false)?,
            })
        }
        [
            "live",
            kind @ ("devices" | "compile" | "probe-defaults"),
            rest @ ..,
        ] => Command::Integration(live(kind, Args(rest))?),
        ["faceplates", kind, registry, rest @ ..] if valid(registry) => {
            Command::Faceplates(faceplates(kind, registry, rest)?)
        }
        ["render", project, rest @ ..] if valid(project) => {
            Command::Integration(render(project, rest)?)
        }
        ["tia", "plan", project, rest @ ..] if valid(project) => {
            Command::Integration(plan(project, Args(rest))?)
        }
        ["tia", "verify", handoff, "--target-export", export]
            if valid(handoff) && valid(export) =>
        {
            Command::Integration(Integration::Verify {
                handoff: handoff.into(),
                export: export.into(),
            })
        }
        _ => Command::Editor(editor(args)?),
    })
}

fn editor(args: &[&str]) -> Option<EditorCommand> {
    use EditorCommand::*;
    match args {
        ["describe", "item-type", name] if valid(name) => {
            Some(Describe(DescribeCommand::ItemType {
                item_type: name.to_string(),
            }))
        }
        ["tia", "verify", a, "--actual", b]
            if [a, b]
                .iter()
                .all(|s| valid(s) && s.to_ascii_lowercase().ends_with(".screen.hmi.yml")) =>
        {
            Some(Tia(TiaCommand::Verify {
                expected: a.into(),
                actual: b.into(),
            }))
        }
        ["project", "create", project, rest @ ..] if valid(project) => {
            let from = match rest {
                [] => None,
                ["--from", source] if valid(source) => Some(source.into()),
                _ => return None,
            };
            Some(Project(ProjectCommand::Create {
                project: project.into(),
                from,
            }))
        }
        ["edit", "undo", project] if valid(project) => Some(Edit(EditCommand::Undo {
            project: project.into(),
        })),
        ["edit", action @ ("apply" | "screen-file"), path, rest @ ..] if valid(path) => {
            let mut args = Args(rest);
            let mut ops = None;
            let mut out = None;
            let (mut live, mut dry_run) = (false, false);
            let apply = *action == "apply";
            while let Some(flag) = args.next() {
                match flag {
                    "--ops" if ops.is_none() => ops = Some(args.value()?.into()),
                    "--out" if !apply && out.is_none() => out = Some(args.value()?.into()),
                    "--live" if apply && !live => live = true,
                    "--dry-run" if !dry_run => dry_run = true,
                    _ => return None,
                }
            }
            if apply {
                Some(Edit(EditCommand::Apply {
                    project: path.into(),
                    ops: ops?,
                    live,
                    dry_run,
                }))
            } else if dry_run == out.is_none() {
                Some(Edit(EditCommand::ScreenFile {
                    source: path.into(),
                    ops: ops?,
                    out,
                    dry_run,
                }))
            } else {
                None
            }
        }
        ["project", "inspect", project, rest @ ..] if valid(project) => {
            let mut args = Args(rest);
            let mut screen = None;
            let mut kind = None;
            while let Some(flag) = args.next() {
                match flag {
                    "--screen" if screen.is_none() => screen = Some(args.value()?.into()),
                    "--kind" if kind.is_none() => {
                        let name = args.value()?;
                        if !matches!(
                            name,
                            "screens"
                                | "objects"
                                | "tags"
                                | "faceplates"
                                | "scripts"
                                | "lists"
                                | "graphics"
                        ) {
                            return None;
                        }
                        kind = Some(name.into());
                    }
                    _ => return None,
                }
            }
            Some(Project(ProjectCommand::Inspect {
                project: project.into(),
                screen,
                kind,
            }))
        }
        [name @ ("check" | "diff"), path, options @ ..] if valid(path) => {
            let screen = match options {
                [] => None,
                ["--screen", value] if valid(value) => Some(value.to_string()),
                _ => return None,
            };
            Some(if *name == "check" {
                Check {
                    path: path.into(),
                    screen,
                }
            } else {
                Diff {
                    project: path.into(),
                    screen,
                }
            })
        }
        _ => None,
    }
}

fn render(project: &str, rest: &[&str]) -> Option<Integration> {
    let (screen, output) = match rest {
        ["--screen", s, "--out", p] | ["--out", p, "--screen", s] => (*s, *p),
        _ => return None,
    };
    (valid(screen) && valid(output) && output.to_ascii_lowercase().ends_with(".png")).then(|| {
        Integration::Render {
            project: project.into(),
            screen: screen.into(),
            output: output.into(),
        }
    })
}

fn plan(project: &str, mut args: Args<'_>) -> Option<Integration> {
    let mut export = None;
    let mut output = None;
    let mut device = None;
    let mut screens = Vec::new();
    while let Some(flag) = args.next() {
        let v = args.value()?;
        match flag {
            "--target-export" if export.is_none() => export = Some(v.into()),
            "--out" if output.is_none() && v.to_ascii_lowercase().ends_with(".json") => {
                output = Some(v.into())
            }
            "--device" if device.is_none() => device = Some(v.into()),
            "--screen" => screens.push(v.into()),
            _ => return None,
        }
    }
    Some(Integration::Plan {
        project: project.into(),
        export: export?,
        output: output?,
        device: device?,
        screens,
    })
}

fn faceplates(kind: &str, registry: &str, rest: &[&str]) -> Option<Faceplates> {
    let registry = registry.into();
    Some(match (kind, rest) {
        ("list", [] | ["--json"]) => Faceplates::List {
            registry,
            json: !rest.is_empty(),
        },
        ("add", [capture]) if valid(capture) => Faceplates::Add {
            registry,
            capture: capture.into(),
        },
        ("select", [name, hash]) if valid(name) && valid(hash) => Faceplates::Select {
            registry,
            contained_type: name.to_string(),
            content_hash: hash.to_string(),
        },
        ("inspect", [saved, options @ ..]) if valid(saved) => {
            let types = match options {
                [] | ["--json"] => vec![],
                ["--type", ty] | ["--type", ty, "--json"] | ["--json", "--type", ty]
                    if valid(ty) =>
                {
                    vec![ty.to_string()]
                }
                _ => return None,
            };
            Faceplates::Inspect {
                registry,
                saved: saved.into(),
                types,
                json: options.contains(&"--json"),
            }
        }
        ("register", [saved, "--review", token, options @ ..]) if valid(saved) && digest(token) => {
            let mut types = Vec::new();
            let mut choices = BTreeMap::new();
            let mut args = Args(options);
            while let Some(flag) = args.next() {
                let name = args.value()?;
                match flag {
                    "--type" if types.is_empty() => types.push(name.to_string()),
                    "--select" => {
                        let hash = args.value()?;
                        if !digest(hash)
                            || choices.insert(name.to_string(), hash.to_string()).is_some()
                        {
                            return None;
                        }
                    }
                    _ => return None,
                }
            }
            Faceplates::Register {
                registry,
                saved: saved.into(),
                types,
                review: token.to_string(),
                choices,
            }
        }
        _ => return None,
    })
}

const BUNDLE_FLAGS: &[&str] = &[
    "--zip",
    "--json",
    "--vci-only",
    "--confirm-unverified-compiled",
    "--screen",
    "--exclude",
    "--registry",
    "--compiled",
];

fn bundle(mut args: Args<'_>, live: bool) -> Option<BundleOptions> {
    let mut options = BundleOptions::default();
    while let Some(flag) = args.next() {
        match flag {
            "--zip" if !options.zip => options.zip = true,
            "--json" if !options.json => options.json = true,
            "--vci-only" if !options.vci_only => options.vci_only = true,
            "--confirm-unverified-compiled" if !live && !options.confirm_unverified_compiled => {
                options.confirm_unverified_compiled = true
            }
            "--registry" if options.registry.is_none() => {
                options.registry = Some(args.value()?.into())
            }
            "--compiled" if options.compiled.is_none() => {
                options.compiled = Some(args.value()?.into())
            }
            "--screen" | "--exclude" => {
                let selector = args.next()?;
                if selector.trim().is_empty() || BUNDLE_FLAGS.contains(&selector) {
                    return None;
                }
                if flag == "--screen" {
                    options.screen.push(selector.into());
                } else {
                    options.exclude.push(selector.into());
                }
            }
            _ => return None,
        }
    }
    if (options.screen.is_empty() && !options.exclude.is_empty())
        || (options.confirm_unverified_compiled && options.compiled.is_none())
        || (options.vci_only && options.compiled.is_some())
    {
        return None;
    }
    Some(options)
}

fn live(kind: &str, mut args: Args<'_>) -> Option<Integration> {
    let mut pid = None;
    let mut project = None;
    let mut device = None;
    let mut output = None;
    let mut keep = None;
    let (mut json, mut allow, mut save) = (false, false, false);
    let mut extra = vec![];
    while let Some(flag) = args.next() {
        match (kind, flag) {
            (_, "--pid") if pid.is_none() => {
                let value = args.value()?;
                if !value.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                let id = value.parse::<i32>().ok()?;
                if id < 1 {
                    return None;
                }
                pid = Some(id as u32);
            }
            (_, "--project") if project.is_none() => project = Some(args.value()?.into()),
            ("devices", "--json") if !json => json = true,
            ("compile" | "probe-defaults", "--allow-project-changes") if !allow => allow = true,
            ("compile", "--save") if !save => save = true,
            ("compile" | "probe-defaults" | "bundle", "--device") if device.is_none() => {
                device = Some(args.value()?.into())
            }
            ("bundle", "--keep-export") if keep.is_none() => keep = Some(args.value()?.into()),
            ("bundle", "--json" | "--zip" | "--vci-only") => extra.push(flag),
            ("bundle", "--screen" | "--exclude" | "--registry" | "--compiled") => {
                extra.extend([flag, args.next()?])
            }
            ("bundle" | "probe-defaults", path) if output.is_none() && valid(path) => {
                output = Some(path.into())
            }
            _ => return None,
        }
    }
    let target = Target { pid: pid?, project };
    Some(match kind {
        "devices" => Integration::Devices { target, json },
        "probe-defaults" => Integration::Probe {
            target,
            device: device?,
            output: output?,
            allow,
        },
        "compile" => Integration::Compile {
            target,
            device: device?,
            allow,
            save,
        },
        "bundle" => Integration::Bundle {
            target,
            device: device?,
            output: output?,
            keep,
            options: bundle(Args(&extra), true)?,
        },
        _ => return None,
    })
}
