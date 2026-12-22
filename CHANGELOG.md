# Changelog

All notable changes to Deifinu are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.1.0-rc.8]

- Private beta candidate for the controlled upgrade from 0.1.0-rc.7 and the clean offline Windows trial. The TIA worker remains at 0.1.4.

## [0.1.0-rc.7]

Private beta baseline for installation and upgrade acceptance.

### Added

- Edit screen objects, global scripts and HMI tags. Preview changes and explicitly approve imports back into TIA Portal.
- Import compiled Saved captures with the native RDF exporter, with explicit handling for missing dependencies and faceplate registration.

### Changed

- Align the desktop and web views and synchronize the desktop theme with the embedded viewer.
- Separate the app's messages from the TIA Portal worker, so later app changes leave the worker untouched. TIA Portal may ask once more whether to allow access.

### Security

- Update YamlDotNet to 18.1.2 to address CVE-2026-142212.

## [0.1.0-rc.6]

- Private beta candidate for verifying in-app delta updates and full-package fallback from 0.1.0-rc.5.

## [0.1.0-rc.5]

- Add verified in-app delta updates with full-package fallback.
- Use this private beta as the full-package base for upgrade acceptance.

## [0.1.0-rc.4]

- Private beta candidate for verifying delta updates from 0.1.0-rc.3.

## [0.1.0-rc.3]

- Private beta candidate for installation and update acceptance after adding the standalone web viewer site.

## [0.1.0-rc.2]

- Private beta candidate for verifying delta updates from 0.1.0-rc.1.

## [0.1.0-rc.1]

### Added

- Open portable WinCC Unified screen bundles in the desktop app or a browser, including embedded faceplates and screen windows.
- Read selected screens from TIA Portal V21.1 or from existing VCI exports and create portable bundles with the CLI.
- Inspect tag-driven properties, replay tag scenarios and run supported WinCC Unified scripts in the simulated runtime.
- Show the product version and source commit in the viewer footer.
