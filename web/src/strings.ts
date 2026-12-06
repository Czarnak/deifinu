/** Every English text the UI can show, in one place so it can be translated. */
export const strings = {
  app: {
    title: "Deifinu",
    modeLabel: "Mode",
    mode: { desktop: "Desktop", web: "Web" },
  },
  open: {
    heading: "Open a bundle",
    button: "Open bundle",
    inputLabel: "Bundle folder",
    archiveButton: "Open ZIP bundle",
    archiveInputLabel: "Bundle archive",
    dropHint: "or drop a bundle folder or archive here",
    loading: "Reading the bundle…",
    opened: (name: string) => `Bundle opened: ${name}`,
    errorsHeading: "The bundle could not be opened",
  },
  bundle: {
    source: "Source",
    contents: "Contents",
    tiaVersion: "TIA Portal version",
    project: "Project",
    hmiDevice: "HMI device",
    deviceType: "Device type",
    unknown: "Unknown",
    languages: "Languages",
    none: "None",
    screens: "Screens",
    faceplates: "Faceplates",
    scenarios: "Scenarios",
    noScenarios: "This bundle has no scenarios.",
    tagValues: (count: number) =>
      count === 1 ? "1 tag value" : `${String(count)} tag values`,
  },
  inspector: {
    heading: "Screen inspector",
    screen: "Screen",
    objectTree: "Object tree",
    objects: "Objects",
    wireframe: "Wireframe",
    screenWireframe: "Screen wireframe",
    objectProperties: "Object properties",
    properties: "Properties",
    type: "Type",
    effectiveVisibility: "Effective visibility",
    visible: "Visible",
    hidden: "Hidden",
    containedType: "Contained type",
    showHidden: "Show hidden objects",
    noWireframeGeometry: "No wireframe geometry available.",
    collapse: (name: string) => `Collapse ${name}`,
    expand: (name: string) => `Expand ${name}`,
    select: (name: string) => `Select ${name}`,
    wireframeOf: (name: string) => `Wireframe of ${name}`,
    counts: (items: number, groups: number, references: number) =>
      `${items} objects · ${groups} groups · ${references} faceplate references`,
    resolved: (count: number) => `${count} resolved`,
    wireframeDiagnostics: (count: number) => `Wireframe diagnostics (${count})`,
    faceplate: {
      heading: "Faceplate definition",
      resolved: "Resolved",
      conflict: "Conflicting definitions",
      missing: "Definition missing",
      version: "Version",
      contentHash: "Content hash",
      interface: "Interface",
      screenItems: "Screen objects",
      localTags: "Local tags",
      scriptModules: "Script modules",
      raw: "Raw definition",
      entry: (index: number) => `Entry ${index}`,
    },
  },
  systemCheck: {
    heading: "System check",
    running: "Checking this computer…",
    finished: (problems: number, warnings: number) =>
      `System check finished. Problems: ${String(problems)}, warnings: ${String(warnings)}.`,
    failed: (detail: string) => `The system check could not run. ${detail}`,
    invalidReport: "The desktop app sent a report this version cannot read.",
    status: { pass: "OK", warn: "Warning", fail: "Problem" },
    fix: (fix: string) => `How to fix: ${fix}`,
  },
  bundleErrors: {
    noManifest:
      "No bundle.json found. Choose a Deifinu bundle folder (it contains a bundle.json file).",
    severalManifests: (paths: readonly string[]) =>
      `Several bundle.json files found (${paths.join(", ")}). Choose a single bundle folder.`,
    unreadable: (file: string, detail: string) =>
      `${file}: could not be read (${detail})`,
    notJson: (file: string, detail: string) =>
      `${file}: not valid JSON (${detail})`,
    invalid: (file: string, problem: string) => `${file}: ${problem}`,
    missingFile: (where: string, path: string) =>
      `bundle.json: ${where}: file "${path}" is listed but missing from the bundle folder`,
    folderUnreadable: (detail: string) =>
      `The bundle folder could not be read (${detail})`,
  },
  validation: {
    root: "(root)",
    notValid: "is not valid",
    missingProperty: (property: string) =>
      `missing required property ${property}`,
    unexpectedProperty: (property: string) => `unexpected property ${property}`,
    mustBe: (expected: string) => `must be ${expected}`,
    alternatives: (first: readonly string[], last: string) =>
      `${first.join(", ")} or ${last}`,
    oneOf: (allowed: readonly string[]) =>
      `must be one of ${allowed.join(", ")}`,
    empty: "must not be empty",
    emptyTagName: "contains an empty tag name",
    more: (count: number) =>
      count === 1 ? "and 1 more problem" : `and ${String(count)} more problems`,
    tooShort: (limit: string) => `must be at least ${limit} characters long`,
    duplicates: (first: string, second: string) =>
      `must not contain duplicates (items ${first} and ${second} are the same)`,
    format: (format: string) => `must be a valid ${format}`,
    dateTime:
      'must be a date and time with a time zone, for example "2026-01-31T12:00:00Z"',
    relativePath:
      'must be a relative path to a file inside the bundle (forward slashes, no leading or trailing "/", no "." or ".." segments)',
    cultureName: 'must be a culture name such as "en-US"',
    semverLike: 'must be a version such as "1.0.2"',
    pattern: "has an invalid format",
    failed: (keyword: string) => `failed the ${keyword} check`,
  },
  host: {
    webOnly: (method: string) =>
      `"${method}" is only available in the Deifinu desktop app. In the web version, open bundle folders directly.`,
    closed: "The connection to the desktop app is closed.",
    closedWhileWaiting: "The connection to the desktop app was closed.",
    timeout: (method: string, seconds: number) =>
      `The desktop app did not answer "${method}" within ${String(seconds)} seconds.`,
    postFailed: (method: string, detail: string) =>
      `Could not send "${method}" to the desktop app: ${detail}`,
    errorWithoutDetails: "The host reported an error without details.",
  },
} as const;
