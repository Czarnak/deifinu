import type { ReactNode } from "react";

export interface IconProps {
  size?: number;
  className?: string;
  label?: string;
}

function Svg({ size = 16, className, label, children }: IconProps & { children: ReactNode }) {
  const decorative = label === undefined;
  return (
    <svg
      viewBox="0 0 20 20"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden={decorative ? true : undefined}
      aria-label={label}
      role={decorative ? undefined : "img"}
      focusable="false"
    >
      {children}
    </svg>
  );
}

export function SunIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="10" cy="10" r="3.5" />
      <path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M15.3 4.7l-1.4 1.4M6.1 13.9l-1.4 1.4" />
    </Svg>
  );
}

export function MoonIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M16.2 12.6A6.8 6.8 0 0 1 7.4 3.8a6.9 6.9 0 1 0 8.8 8.8Z" />
    </Svg>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8.8" cy="8.8" r="5" />
      <path d="m12.7 12.7 4 4" />
    </Svg>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M10 4v12M4 10h12" />
    </Svg>
  );
}

export function LayersIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m10 3 7.5 4L10 11 2.5 7 10 3Z" />
      <path d="m2.5 10.5 7.5 4 7.5-4" />
      <path d="m2.5 14 7.5 4 7.5-4" />
    </Svg>
  );
}

export function ShapesIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="2.8" y="3.2" width="6.4" height="6.4" rx="1" />
      <circle cx="14" cy="6.4" r="3.2" />
      <path d="m6 12.2 3.8 5.2H2.2L6 12.2Z" />
      <path d="M12.2 13h5M12.2 16.5h5" />
    </Svg>
  );
}

export function ScreensIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="2.5" y="3.5" width="15" height="10.5" rx="1.5" />
      <path d="M7 17h6M10 14v3" />
    </Svg>
  );
}

export function UndoIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M6.5 4.5 3 8l3.5 3.5" />
      <path d="M3.5 8H12a4.5 4.5 0 0 1 0 9H9" />
    </Svg>
  );
}

export function SaveIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 3.5h9.5L16.5 6.5V16a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" />
      <path d="M6.5 3.5v4h6v-4M6.5 17v-5.5h7V17" />
    </Svg>
  );
}

export function DownloadIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M10 3v9.5M6.2 9l3.8 3.8L13.8 9" />
      <path d="M3.5 14v2a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1v-2" />
    </Svg>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m5 5 10 10M15 5 5 15" />
    </Svg>
  );
}

export function ArrowLeftIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M16 10H4.5M8.8 5.5 4 10l4.8 4.5" />
    </Svg>
  );
}

export function ZoomInIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8.8" cy="8.8" r="5" />
      <path d="m12.7 12.7 4 4M8.8 6.5v4.6M6.5 8.8h4.6" />
    </Svg>
  );
}

export function ZoomOutIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8.8" cy="8.8" r="5" />
      <path d="m12.7 12.7 4 4M6.5 8.8h4.6" />
    </Svg>
  );
}

export function FitIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 7V4.5A1.5 1.5 0 0 1 4.5 3H7M13 3h2.5A1.5 1.5 0 0 1 17 4.5V7M17 13v2.5a1.5 1.5 0 0 1-1.5 1.5H13M7 17H4.5A1.5 1.5 0 0 1 3 15.5V13" />
    </Svg>
  );
}

export function GridIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="3" width="14" height="14" rx="1.5" />
      <path d="M3 7.7h14M3 12.3h14M7.7 3v14M12.3 3v14" />
    </Svg>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="7" y="7" width="9.5" height="9.5" rx="1.5" />
      <path d="M13 7V4.8a1.3 1.3 0 0 0-1.3-1.3H4.8A1.3 1.3 0 0 0 3.5 4.8v6.9A1.3 1.3 0 0 0 4.8 13H7" />
    </Svg>
  );
}

export function PasteIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M7.5 4H5a1.5 1.5 0 0 0-1.5 1.5v10A1.5 1.5 0 0 0 5 17h10a1.5 1.5 0 0 0 1.5-1.5v-10A1.5 1.5 0 0 0 15 4h-2.5" />
      <rect x="7" y="2.5" width="6" height="3" rx="0.8" />
    </Svg>
  );
}

export function GroupIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="3" width="6" height="6" rx="1" />
      <rect x="11" y="11" width="6" height="6" rx="1" />
      <path d="M12.5 5H15v2.5M7.5 15H5v-2.5" strokeDasharray="1.8 1.5" />
    </Svg>
  );
}

export function UngroupIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="3" width="6" height="6" rx="1" />
      <rect x="11" y="11" width="6" height="6" rx="1" />
      <path d="M13.5 4.5h3v3M3.5 12.5v3h3" />
    </Svg>
  );
}

export function BringFrontIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 4h12M10 16V7.5M6.5 11 10 7.5l3.5 3.5" />
    </Svg>
  );
}

export function BringForwardIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M10 15V5M6.5 8.5 10 5l3.5 3.5" />
    </Svg>
  );
}

export function SendBackwardIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M10 5v10M6.5 11.5 10 15l3.5-3.5" />
    </Svg>
  );
}

export function SendBackIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 16h12M10 4v8.5M6.5 9l3.5 3.5L13.5 9" />
    </Svg>
  );
}

export function AlignLeftIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3.5 3v14" />
      <rect x="6" y="5" width="9" height="3.5" rx="0.7" />
      <rect x="6" y="11.5" width="6" height="3.5" rx="0.7" />
    </Svg>
  );
}

export function AlignCenterXIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M10 2.5v15" />
      <rect x="4.5" y="5" width="11" height="3.5" rx="0.7" />
      <rect x="6.5" y="11.5" width="7" height="3.5" rx="0.7" />
    </Svg>
  );
}

export function AlignRightIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M16.5 3v14" />
      <rect x="5" y="5" width="9" height="3.5" rx="0.7" />
      <rect x="8" y="11.5" width="6" height="3.5" rx="0.7" />
    </Svg>
  );
}

export function AlignTopIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 3.5h14" />
      <rect x="5" y="6" width="3.5" height="9" rx="0.7" />
      <rect x="11.5" y="6" width="3.5" height="6" rx="0.7" />
    </Svg>
  );
}

export function AlignCenterYIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2.5 10h15" />
      <rect x="5" y="4.5" width="3.5" height="11" rx="0.7" />
      <rect x="11.5" y="6.5" width="3.5" height="7" rx="0.7" />
    </Svg>
  );
}

export function AlignBottomIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 16.5h14" />
      <rect x="5" y="5" width="3.5" height="9" rx="0.7" />
      <rect x="11.5" y="8" width="3.5" height="6" rx="0.7" />
    </Svg>
  );
}

export function TrashIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3.5 5.5h13M7.5 5.5V4a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1.5" />
      <path d="M5.5 5.5 6.3 16a1 1 0 0 0 1 1h5.4a1 1 0 0 0 1-1l.8-10.5" />
    </Svg>
  );
}

export function EditIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m12.8 3.8 3.4 3.4L7 16.4H3.6V13l9.2-9.2Z" />
      <path d="m11 5.6 3.4 3.4" />
    </Svg>
  );
}

export function CodeIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M7 6 3 10l4 4M13 6l4 4-4 4M11.3 4.5l-2.6 11" />
    </Svg>
  );
}

export function TagIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M10.8 3H4.5A1.5 1.5 0 0 0 3 4.5v6.3l6.8 6.8a1.4 1.4 0 0 0 2 0l5.8-5.8a1.4 1.4 0 0 0 0-2L10.8 3Z" />
      <circle cx="6.8" cy="6.8" r="1" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function AlertIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M10 3.2 17.2 16a1 1 0 0 1-.9 1.5H3.7a1 1 0 0 1-.9-1.5L10 3.2Z" />
      <path d="M10 8v4" />
      <circle cx="10" cy="14.4" r="0.8" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function PlayIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M6 4.2 15.8 10 6 15.8V4.2Z" />
    </Svg>
  );
}

export function SettingsIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="10" cy="10" r="2.7" />
      <path d="M10 2.8v1.7M10 15.5v1.7M2.8 10h1.7M15.5 10h1.7M4.9 4.9l1.2 1.2M13.9 13.9l1.2 1.2M15.1 4.9l-1.2 1.2M6.1 13.9l-1.2 1.2" />
    </Svg>
  );
}

export function SlidersIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 6h9M15 6h2M3 10h3M9 10h8M3 14h10M16 14h1" />
      <circle cx="13.5" cy="6" r="1.5" />
      <circle cx="7.5" cy="10" r="1.5" />
      <circle cx="14.5" cy="14" r="1.5" />
    </Svg>
  );
}

export function DragIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="7" cy="5.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="13" cy="5.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="7" cy="10" r="1" fill="currentColor" stroke="none" />
      <circle cx="13" cy="10" r="1" fill="currentColor" stroke="none" />
      <circle cx="7" cy="14.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="13" cy="14.5" r="1" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function EyeIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2.5 10S5.5 5 10 5s7.5 5 7.5 5-3 5-7.5 5-7.5-5-7.5-5Z" />
      <circle cx="10" cy="10" r="2.2" />
    </Svg>
  );
}

export function SparklesIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m10 2.5 1.7 5.1 5.1 1.7-5.1 1.7L10 16.1l-1.7-5.1-5.1-1.7 5.1-1.7L10 2.5Z" />
      <path d="M15.8 14.2v3M14.3 15.7h3" />
    </Svg>
  );
}

export function MenuIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3.5 5.5h13M3.5 10h13M3.5 14.5h13" />
    </Svg>
  );
}

export function FolderIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2.8 5.5a1.5 1.5 0 0 1 1.5-1.5h3.3l1.6 1.8h6.5a1.5 1.5 0 0 1 1.5 1.5v7.2a1.5 1.5 0 0 1-1.5 1.5H4.3a1.5 1.5 0 0 1-1.5-1.5V5.5Z" />
    </Svg>
  );
}

export function TiaSyncIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m13.5 3.5 3 3-3 3" />
      <path d="M16.5 6.5h-13" />
      <path d="m6.5 16.5-3-3 3-3" />
      <path d="M3.5 13.5h13" />
    </Svg>
  );
}

export function RegistryIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="3" width="5.8" height="5.8" rx="1" />
      <rect x="11.2" y="3" width="5.8" height="5.8" rx="1" />
      <rect x="3" y="11.2" width="5.8" height="5.8" rx="1" />
      <rect x="11.2" y="11.2" width="5.8" height="5.8" rx="1" />
    </Svg>
  );
}

export function ShieldCheckIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M10 2.5 16.2 5v4.6c0 4-2.6 6.8-6.2 8-3.6-1.2-6.2-4-6.2-8V5L10 2.5Z" />
      <path d="m7.3 10.1 1.9 1.9 3.6-3.8" />
    </Svg>
  );
}

export function InfoIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="10" cy="10" r="7" />
      <path d="M10 9.2v4.3M10 6.5h.01" />
    </Svg>
  );
}

export function HomeIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m3 9.2 7-5.7 7 5.7v6.6a1.4 1.4 0 0 1-1.4 1.4H4.4A1.4 1.4 0 0 1 3 15.8V9.2Z" />
      <path d="M7.8 17.2v-5h4.4v5" />
    </Svg>
  );
}

export function ItemTypeIcon({ type, size = 18, className, label }: IconProps & { type: string }) {
  const props: IconProps = { size, ...(className !== undefined && { className }), ...(label !== undefined && { label }) };
  switch (type) {
    case "HmiRectangle":
      return <Svg {...props}><rect x="3" y="4.5" width="14" height="11" rx="1" /></Svg>;
    case "HmiCircle":
      return <Svg {...props}><circle cx="10" cy="10" r="6.5" /></Svg>;
    case "HmiLine":
      return <Svg {...props}><path d="M3.5 16.5 16.5 3.5" /><circle cx="3.5" cy="16.5" r="1.1" /><circle cx="16.5" cy="3.5" r="1.1" /></Svg>;
    case "HmiPolyline":
      return <Svg {...props}><path d="M3 14.5 7.5 6l5 8 4.5-8.5" /></Svg>;
    case "HmiPolygon":
      return <Svg {...props}><path d="m10 2.8 6.8 4.9-2.6 8H5.8l-2.6-8L10 2.8Z" /></Svg>;
    case "HmiEllipticalArc":
      return <Svg {...props}><path d="M3.5 13a7.2 7.2 0 0 1 13-3.5" /><circle cx="10" cy="13" r="1" fill="currentColor" stroke="none" /></Svg>;
    case "HmiTextItem":
      return <Svg {...props}><path d="M4.5 5h11M10 5v10.5M7.5 15.5h5" /></Svg>;
    case "HmiTextBox":
      return <Svg {...props}><rect x="2.5" y="4.5" width="15" height="11" rx="1.5" /><path d="M5.5 8.5h9M5.5 11.8h6" /></Svg>;
    case "HmiIOField":
      return <Svg {...props}><rect x="2.5" y="5.5" width="15" height="9" rx="1.5" /><path d="M6 10h4.5M13.5 7.8v4.4" /></Svg>;
    case "HmiSymbolicIOField":
      return <Svg {...props}><rect x="2.5" y="5.5" width="15" height="9" rx="1.5" /><path d="M5.5 10h5.5M13.2 8.8l1.6 1.8 1.6-1.8" /></Svg>;
    case "HmiButton":
      return <Svg {...props}><rect x="2.5" y="5.5" width="15" height="9" rx="3" /><path d="M7 10h6" /></Svg>;
    case "HmiGraphicView":
      return <Svg {...props}><rect x="3" y="4" width="14" height="12" rx="1.5" /><circle cx="7.2" cy="8" r="1.3" /><path d="m4 14.5 4-4 3 3 2.5-2.5 2.5 3.5" /></Svg>;
    case "HmiFaceplateContainer":
      return <Svg {...props}><rect x="2.8" y="3.5" width="14.4" height="13" rx="1.5" strokeDasharray="2.5 1.8" /><rect x="6" y="6.8" width="8" height="6.4" rx="1" /></Svg>;
    case "HmiGroup":
      return <Svg {...props}><rect x="3" y="3" width="6" height="6" rx="1" /><rect x="11" y="11" width="6" height="6" rx="1" /><path d="M12.5 5H15v2.5M7.5 15H5v-2.5" strokeDasharray="1.8 1.5" /></Svg>;
    case "HmiScreenWindow":
      return <Svg {...props}><rect x="2.5" y="3.5" width="15" height="13" rx="1.5" /><path d="M2.5 7h15M5.2 5.2h.1M7.6 5.2h.1" /></Svg>;
    case "HmiToggleSwitch":
      return <Svg {...props}><rect x="2.5" y="6" width="15" height="8" rx="4" /><circle cx="13" cy="10" r="2.2" fill="currentColor" stroke="none" /></Svg>;
    case "HmiBar":
      return <Svg {...props}><rect x="6.5" y="2.8" width="7" height="14.4" rx="1" /><path d="M8.5 11.5h3v3.7h-3z" fill="currentColor" stroke="none" /></Svg>;
    case "HmiSlider":
      return <Svg {...props}><path d="M3 10h14" /><circle cx="11.5" cy="10" r="2.6" fill="currentColor" stroke="none" /></Svg>;
    case "HmiCheckBoxGroup":
      return <Svg {...props}><rect x="3.5" y="4" width="5" height="5" rx="0.8" /><path d="m4.8 6.5 1 1 1.7-2M11 6.5h5.5" /><rect x="3.5" y="11" width="5" height="5" rx="0.8" /><path d="M11 13.5h5.5" /></Svg>;
    case "HmiClock":
      return <Svg {...props}><circle cx="10" cy="10" r="6.8" /><path d="M10 6v4l2.8 2" /></Svg>;
    default:
      return <Svg {...props}><rect x="3.5" y="3.5" width="13" height="13" rx="2" /><circle cx="10" cy="10" r="2" /></Svg>;
  }
}
