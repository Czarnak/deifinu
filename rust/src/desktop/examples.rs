//! Keep native preview builds independent of extra files in local demo
//! directories. New synthetic assets must be added explicitly here.
use super::Files;

macro_rules! example {
    ($directory:literal, $($file:literal),+ $(,)?) => {
        Files::from([
            $(($file.to_owned(),include_bytes!(concat!(
                "../../../examples/", $directory, "/", $file
            )).to_vec())),+
        ])
    };
}

pub(super) fn render() -> Files {
    example!(
        "render-demo.deifinu",
        "bundle.json",
        "faceplates/MixerSignal/1.0/definition.json",
        "faceplates/MixerStatus/1.0/definition.json",
        "faceplates/MixerStatus/1.0/graphics/mixer.png",
        "graphics/index.json",
        "graphics/pump-badge.png",
        "graphics/valve-indicator.svg",
        "lists/index.json",
        "scenarios/all-ok.json",
        "scenarios/faulted.json",
        "screens/Detail.json",
        "screens/Dynamics.json",
        "screens/Graphics.json",
        "screens/Overview.json",
        "screens/Stress.json",
        "source/DemoStation/DemoPanel/HMI tags/Demo.tagtable.hmi.yml",
        "source/DemoStation/DemoPanel/Screens/Detail.screen.hmi.yml",
        "source/DemoStation/DemoPanel/Screens/Dynamics.screen.hmi.yml",
        "source/DemoStation/DemoPanel/Screens/Graphics.screen.hmi.yml",
        "source/DemoStation/DemoPanel/Screens/Overview.screen.FontLibrary.hmi.yml",
        "source/DemoStation/DemoPanel/Screens/Overview.screen.TextLibrary.hmi.yml",
        "source/DemoStation/DemoPanel/Screens/Overview.screen.hmi.yml",
        "source/DemoStation/DemoPanel/Screens/Stress.screen.hmi.yml",
    )
}

pub(super) fn scripts() -> Files {
    example!(
        "script-demo.deifinu",
        "bundle.json",
        "faceplates/BitToggle/1.0/definition.json",
        "lists/index.json",
        "screens/Details.json",
        "screens/DisplayStart.json",
        "screens/Main.json",
        "screens/Next.json",
        "screens/WindowControls.json",
        "source/Simulator/HMI tags/Demo.hmi.yml",
        "source/Simulator/Screens/Details.screen.VirtualEventModule.hmi.js",
        "source/Simulator/Screens/Details.screen.hmi.yml",
        "source/Simulator/Screens/DisplayStart.screen.hmi.yml",
        "source/Simulator/Screens/Main.screen.VirtualEventModule.hmi.js",
        "source/Simulator/Screens/Main.screen.VirtualTriggerModule.hmi.js",
        "source/Simulator/Screens/Main.screen.hmi.yml",
        "source/Simulator/Screens/Next.screen.VirtualEventModule.hmi.js",
        "source/Simulator/Screens/Next.screen.hmi.yml",
        "source/Simulator/Screens/WindowControls.screen.VirtualEventModule.hmi.js",
        "source/Simulator/Screens/WindowControls.screen.hmi.yml",
    )
}
