import {
  useEffect, useLayoutEffect, useRef, useState,
  type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode,
} from "react";
import type { RenderImage, RenderItem } from "../normalize";
import { booleanValue, localizedValue, numberValue, parseColor, record, stringValue } from "../normalize/values";
import { acceptsOperatorFocus, acceptsOperatorPoint } from "./operatorBoundary";
import "./basicControls.css";

interface ControlProps {
  item: RenderItem;
  running: boolean;
  language?: string;
  writeToggle?: (value: boolean) => boolean;
  onToggleChanged?: (isAlternate: boolean) => void;
  renderToggleGraphic?: (image: RenderImage) => ReactNode;
}

const sliderDirections = new Map([
  ["ArrowUp", 1], ["ArrowRight", 1], ["ArrowDown", -1], ["ArrowLeft", -1],
]);

function color(value: unknown, fallback: string): string {
  return parseColor(value) ?? fallback;
}

function property(item: RenderItem, key: string): unknown {
  if (item.provenance[key] === "script" && Object.hasOwn(item.effective, key)) return item.effective[key];
  const binding = item.bindingResults?.[key];
  return binding?.status === "resolved" ? binding.value : item.effective[key] ?? item.raw[key];
}

function flag(item: RenderItem, key: string, fallback = false): boolean {
  return booleanValue(property(item, key)) ?? fallback;
}

function areaStyle(item: RenderItem): CSSProperties {
  const borderColor = color(property(item, "BorderColor"), "#00000000");
  const borderWidth = Math.max(0, numberValue(property(item, "BorderWidth")) ?? 1);
  return {
    backgroundColor: color(property(item, "BackColor"), "#ffffff00"),
    boxShadow: borderWidth > 0 ? `inset 0 0 0 ${borderWidth}px ${borderColor}` : undefined,
  };
}

function ToggleSwitch({ item, running, language = "", writeToggle, onToggleChanged, renderToggleGraphic }: ControlProps) {
  const [local, setLocal] = useState<boolean>();
  const source = flag(item, "IsAlternateState");
  const bound = Boolean(writeToggle || item.bindingResults?.IsAlternateState);
  const checked = (!bound && running ? local : undefined) ?? source;
  const operable = running && flag(item, "Enabled", true) && (!bound || Boolean(writeToggle));
  // Observe the committed value. A rejected tag write or an unchanged refresh isn't a transition.
  const binding = item.bindingResults?.IsAlternateState;
  const state = binding && binding.status !== "resolved" ? undefined : checked;
  const previous = useRef(state);
  useEffect(() => {
    const before = previous.current;
    previous.current = state;
    if (running && before !== undefined && state !== undefined && state !== before) onToggleChanged?.(state);
  }, [running, state, onToggleChanged]);
  const baseColor = color(property(item, "BackColor"), "#f2f4ff");
  const activeColor = color(property(item, "AlternateBackColor"), "#e6e6eb");
  const label = localizedValue(checked ? item.alternateText ?? item.text : item.text, language);
  const image = checked ? item.alternateImage ?? item.image : item.image;
  const font = localizedValue(item.fonts, language) ?? item.style.font;
  return (
    <button
      type="button" className="render-control render-toggle" role="switch" aria-label={label || item.name}
      aria-checked={checked} disabled={!operable}
      onClick={() => {
        if (writeToggle) writeToggle(!checked);
        else setLocal(!checked);
      }}
      style={{
        "--control-thumb-width": `${Math.min(item.box.height, item.box.width / 2)}px`,
        backgroundColor: source || checked ? activeColor : baseColor,
        borderColor: color(property(item, "BorderColor"), "#64646a80"),
        borderWidth: Math.max(0, numberValue(property(item, "BorderWidth")) ?? 1),
        color: color(property(item, "ForeColor"), "#000000"),
        fontFamily: font.family || undefined,
        fontSize: font.size,
        fontWeight: font.bold ? "bold" : undefined,
        fontStyle: font.italic ? "italic" : undefined,
      } as CSSProperties}
    >
      {(label || image) && <span className="render-toggle-label" data-alternate={checked}>
        {image && renderToggleGraphic?.(image)}
        {label && <span className="render-toggle-caption">{label}</span>}
      </span>}
      <span className="render-toggle-thumb" data-alternate={checked} aria-hidden="true"><span /></span>
    </button>
  );
}

interface StraightScale {
  begin: number;
  end: number;
  horizontal: boolean;
  divisions: number;
  subdivisions: number;
  mode: string;
  tickColor: string;
  labelColor: string;
  labelSize: number;
}

function straightScale(item: RenderItem): StraightScale {
  const source = record(property(item, "StraightScale"));
  const begin = numberValue(source?.BeginValue) ?? 0;
  const end = numberValue(source?.EndValue) ?? 50;
  const usableRange = begin !== end && Number.isFinite(end - begin);
  return {
    begin: usableRange ? begin : 0,
    end: usableRange ? end : 50,
    horizontal: source?.Orientation === "Horizontal",
    divisions: Math.max(1, Math.min(20, Math.floor(numberValue(source?.DivisionCount) ?? 5))),
    subdivisions: Math.max(1, Math.min(10, Math.floor(numberValue(source?.SubDivisionCount) ?? 5))),
    mode: stringValue(source?.ScaleMode) ?? "Labels, Ticks",
    tickColor: color(source?.TickColor, "#404044"),
    labelColor: color(source?.LabelColor, "#000000"),
    labelSize: numberValue(record(source?.LabelFont)?.Size) ?? 14,
  };
}

function ratioFor(value: number, scale: StraightScale): number {
  return Math.max(0, Math.min(1, (value - scale.begin) / (scale.end - scale.begin)));
}

function formatValue(value: number): string {
  return Number(value.toPrecision(10)).toString();
}

interface Track {
  axisStart: number;
  axisEnd: number;
  across: number;
  extent: number;
}

function scaleTrack(item: RenderItem, scale: StraightScale, slider: boolean): Track {
  const length = scale.horizontal ? item.box.width : item.box.height;
  const depth = scale.horizontal ? item.box.height : item.box.width;
  return {
    axisStart: length * (slider ? 0.15 : 0.03),
    axisEnd: length * (slider ? 0.84 : 0.97),
    across: slider ? 4 : depth * 0.19,
    extent: Math.max(1, depth * (slider ? 0.46 : 0.625)),
  };
}

function axisPosition(scale: StraightScale, track: Track, ratio: number): number {
  const distance = (track.axisEnd - track.axisStart) * ratio;
  return scale.horizontal ? track.axisStart + distance : track.axisEnd - distance;
}

function trackRect(horizontal: boolean, start: number, end: number, across: number, extent: number) {
  return horizontal
    ? { x: start, y: across, width: Math.max(0, end - start), height: extent }
    : { x: across, y: start, width: extent, height: Math.max(0, end - start) };
}

function ScaleTicks({ scale, track, inside }: { scale: StraightScale; track: Track; inside: boolean }) {
  const showLabels = scale.mode.includes("Labels");
  const showTicks = scale.mode.includes("Ticks");
  if (!showLabels && !showTicks) return null;
  const count = scale.divisions * scale.subdivisions;
  const scaleEdge = inside ? track.across + track.extent - 5 : track.across + 5;
  return Array.from({ length: count + 1 }, (_, step) => {
    const major = step % scale.subdivisions === 0;
    const tickExtent = Math.min(major ? 12 : 7, track.extent / 3);
    const axis = axisPosition(scale, track, step / count);
    const line = scale.horizontal
      ? { x1: axis, y1: scaleEdge, x2: axis, y2: scaleEdge - tickExtent }
      : { x1: scaleEdge, y1: axis, x2: scaleEdge + (inside ? -tickExtent : tickExtent), y2: axis };
    const label = scale.horizontal
      ? { x: axis, y: scaleEdge + 2, textAnchor: "middle" as const, dominantBaseline: "hanging" as const }
      : { x: scaleEdge + (inside ? -tickExtent - 2 : tickExtent + 2), y: axis,
          textAnchor: inside ? "end" as const : "start" as const, dominantBaseline: "central" as const };
    return (
      <g key={step}>
        {showTicks && <line {...line} stroke={scale.tickColor} strokeWidth={major ? 1.5 : 1} />}
        {showLabels && major && (
          <text {...label} fill={scale.labelColor} fontSize={Math.max(1, scale.labelSize)}>
            {formatValue(scale.begin + (scale.end - scale.begin) * step / count)}
          </text>
        )}
      </g>
    );
  });
}

function Meter({ item, running }: ControlProps) {
  const slider = item.objectType === "HmiSlider";
  const scale = straightScale(item);
  const track = scaleTrack(item, scale, slider);
  const { width, height } = item.box;
  const state = useRef<{ pointerId: number; offset: number } | null>(null);
  const canvas = useRef<SVGSVGElement>(null);
  const thumb = useRef<HTMLSpanElement>(null);
  const [local, setLocal] = useState<number>();
  const source = numberValue(property(item, "ProcessValue"));
  const bound = Boolean(item.bindingResults?.ProcessValue);
  const operable = slider && running && !bound && flag(item, "Enabled", true);
  const value = (operable ? local : undefined) ?? source ?? scale.begin;
  const minimum = Math.min(scale.begin, scale.end);
  const maximum = Math.max(scale.begin, scale.end);
  const accessibleValue = Math.max(minimum, Math.min(maximum, value));
  const position = axisPosition(scale, track, ratioFor(value, scale));
  const fillOrigin = axisPosition(scale, track, ratioFor(numberValue(property(item, "OriginValue")) ?? scale.begin, scale));
  const fill = trackRect(scale.horizontal, Math.min(position, fillOrigin), Math.max(position, fillOrigin),
    track.across + 2, Math.max(0, track.extent - 4));
  const segmented = stringValue(property(item, "BarMode"))?.startsWith("Segmented") === true;
  const fillColor = color(property(item, "NormalRangeColor"), "#87be32");
  const showValue = flag(item, "ShowValue");
  const thumbAtEnd = property(item, "ValuePosition") === "RightOrBottom";
  const top = slider ? track.axisStart : track.axisStart - 3;
  const bottom = slider ? track.axisEnd : track.axisEnd + 3;
  const frame = trackRect(scale.horizontal, top, bottom, track.across, track.extent);
  const valueLabel = formatValue(value);

  function pointerAxis(event: PointerEvent<HTMLSpanElement>): number | undefined {
    const matrix = canvas.current?.getScreenCTM();
    if (!matrix) return undefined;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    const axis = scale.horizontal ? point.x : point.y;
    return Number.isFinite(axis) ? axis : undefined;
  }

  function endDrag(thumb: HTMLSpanElement, pointerId = state.current?.pointerId): void {
    if (pointerId === undefined || state.current?.pointerId !== pointerId) return;
    state.current = null;
    if (thumb.hasPointerCapture(pointerId)) thumb.releasePointerCapture(pointerId);
  }

  function drag(event: PointerEvent<HTMLSpanElement>) {
    if (state.current?.pointerId !== event.pointerId) return;
    if (!operable || !acceptsOperatorPoint(event.currentTarget, event)) {
      endDrag(event.currentTarget, event.pointerId);
      return;
    }
    const axis = pointerAxis(event);
    if (axis === undefined) return;
    const target = axis - state.current.offset;
    const ratio = scale.horizontal
      ? (target - track.axisStart) / (track.axisEnd - track.axisStart)
      : (track.axisEnd - target) / (track.axisEnd - track.axisStart);
    const span = scale.end - scale.begin;
    const next = scale.begin + Math.max(0, Math.min(1, ratio)) * span;
    const rounded = Number.isInteger(scale.begin) && Number.isInteger(scale.end)
      ? Math.round(next) : Number(next.toPrecision(10));
    setLocal(Math.max(Math.min(scale.begin, scale.end), Math.min(Math.max(scale.begin, scale.end), rounded)));
  }

  function keySlider(event: KeyboardEvent<HTMLSpanElement>) {
    if (!operable || !acceptsOperatorFocus(event.currentTarget)) return;
    const min = Math.min(scale.begin, scale.end);
    const max = Math.max(scale.begin, scale.end);
    const step = Math.min(1, (max - min) / scale.divisions);
    const direction = sliderDirections.get(event.key);
    if (direction === undefined && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    if (event.key === "Home") setLocal(min);
    else if (event.key === "End") setLocal(max);
    else setLocal(Math.max(min, Math.min(max, value + step * (direction ?? 0))));
  }

  // Local thumb changes don't update the parent scene or run its focus pass.
  useLayoutEffect(() => {
    const target = thumb.current;
    if (!target || !operable) return;
    const outside = !acceptsOperatorFocus(target);
    if (outside) {
      endDrag(target);
      if (target.ownerDocument.activeElement === target) target.blur();
    }
    if (target.inert !== outside) target.inert = outside;
  }, [operable, position]);

  const thumbSize = Math.min(86, (scale.horizontal ? width : height) * 0.27);
  const sliderThumb = scale.horizontal
    ? { left: position, top: thumbAtEnd ? track.across + track.extent * 0.5 : track.across,
        width: thumbSize, height: Math.min(105, height * 0.70) }
    : { top: position, left: thumbAtEnd ? track.across + track.extent * 0.45 : track.across + track.extent * 0.12,
        height: thumbSize, width: Math.min(105, width * 0.70) };
  return (
    <div className="render-control render-meter" style={areaStyle(item)}>
      <svg ref={canvas} viewBox={`0 0 ${width} ${height}`} aria-hidden={slider || undefined}
        role={slider ? undefined : "meter"} aria-label={slider ? undefined : item.name}
        aria-valuemin={slider ? undefined : minimum}
        aria-valuemax={slider ? undefined : maximum}
        aria-valuenow={slider ? undefined : accessibleValue}>
        <rect {...frame} rx={4} stroke="#f4f4f4" strokeWidth={4}
          fill={color(property(item, slider ? "ScaleBackColor" : "ScaleForeColor"), slider ? "#e6e6eb" : "#64646a")} />
        <rect {...fill} rx={2} fill={fillColor} />
        {segmented && Array.from({ length: scale.divisions - 1 }, (_, step) => {
          const axis = axisPosition(scale, track, (step + 1) / scale.divisions);
          const line = scale.horizontal
            ? { x1: axis, y1: track.across + 2, x2: axis, y2: track.across + track.extent - 2 }
            : { x1: track.across + 2, y1: axis, x2: track.across + track.extent - 2, y2: axis };
          return <line key={step} {...line} stroke="#323238" strokeOpacity={0.45} />;
        })}
        <ScaleTicks scale={scale} track={track} inside={!slider} />
      </svg>
      {slider && (
        <span
          ref={thumb}
          className="render-slider-thumb"
          data-horizontal={scale.horizontal} data-at-end={thumbAtEnd}
          role="slider" aria-label={item.name} aria-disabled={!operable}
          aria-orientation={scale.horizontal ? "horizontal" : "vertical"}
          aria-valuemin={minimum} aria-valuemax={maximum} aria-valuenow={accessibleValue}
          aria-valuetext={valueLabel} tabIndex={operable ? 0 : undefined}
          style={{
            ...sliderThumb,
            "--control-thumb-color": color(property(item, "ThumbBackColor"), "#c0c0c0"),
            color: color(property(item, "ThumbForeColor"), "#ffffff"),
          } as CSSProperties}
          onKeyDown={keySlider}
          onPointerDown={(event) => {
            if (!operable || event.button !== 0 || state.current || !acceptsOperatorPoint(event.currentTarget, event)) return;
            const axis = pointerAxis(event);
            if (axis === undefined) return;
            state.current = { pointerId: event.pointerId, offset: axis - position };
            event.currentTarget.focus();
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={drag}
          onPointerUp={(event) => endDrag(event.currentTarget, event.pointerId)}
          onPointerCancel={(event) => endDrag(event.currentTarget, event.pointerId)}
          onBlur={(event) => endDrag(event.currentTarget)}
          onLostPointerCapture={(event) => {
            if (event.pointerId === state.current?.pointerId) state.current = null;
          }}
        >
          <span aria-hidden="true" className="render-slider-arrow" />
          {showValue && <span className="render-slider-value">{valueLabel}</span>}
          <span aria-hidden="true" className="render-slider-arrow" />
        </span>
      )}
    </div>
  );
}

function CheckboxGroup({ item, running, language = "" }: ControlProps) {
  const [local, setLocal] = useState<Record<string, boolean>>({});
  const selection = Object.entries(record(property(item, "SelectionItems")) ?? {})
    .flatMap(([key, value]) => {
      const option = record(value);
      return option?.ObjectType === "HmiSelectionItemPart" ? [{ key, option }] : [];
    });
  const height = numberValue(property(item, "SelectionItemHeight")) ?? 0;
  const selector = stringValue(property(item, "SelectorPosition"))?.toLowerCase() ?? "left";
  const operable = running && flag(item, "Enabled", true) && !item.bindingResults?.ProcessValue;
  return (
    <div
      className="render-control render-checkboxes" role="group" aria-label={item.name}
      style={{
        backgroundColor: color(property(item, "BackColor"), "#f2f4ff"),
        borderColor: color(property(item, "BorderColor"), "#64646a"),
        borderWidth: Math.max(0, numberValue(property(item, "BorderWidth")) ?? 1),
        color: color(property(item, "ForeColor"), "#000000"),
      }}
    >
      {selection.map(({ key, option }, index) => {
        const checked = (operable ? local[key] : undefined) ?? booleanValue(option.IsSelected) ?? false;
        const rawText = stringValue(option.Text);
        const label = localizedValue(item.controlTexts?.[key], language) ??
          (rawText?.startsWith("TextLibrary.") ? undefined : rawText);
        return (
          <button
            key={key} type="button" role="checkbox" className="render-checkbox" aria-checked={checked}
            aria-label={label || `${item.name} ${index + 1}`} disabled={!operable} data-selector={selector}
            style={{ height: height > 0 ? height : 28 }}
            onClick={() => setLocal((previous) => ({ ...previous, [key]: !checked }))}
          >
            <span className="render-checkbox-mark" aria-hidden="true">{checked ? "✓" : null}</span>
            {label && <span>{label}</span>}
          </button>
        );
      })}
    </div>
  );
}

function dateLabel(date: Date, language: string): string {
  try {
    return date.toLocaleDateString(language || undefined);
  } catch {
    return date.toLocaleDateString();
  }
}

function dialMark(angle: number, radius: number) {
  return { x: 160 + radius * Math.sin(angle), y: 160 - radius * Math.cos(angle) };
}

function Clock({ item, running, language = "" }: ControlProps) {
  const [time, setTime] = useState(() => new Date());
  useEffect(() => {
    if (!running) return;
    const interval = setInterval(() => setTime(new Date()), 1000);
    return () => clearInterval(interval);
  }, [running]);
  const mode = stringValue(property(item, "DialMode")) ?? "Labels, Ticks";
  const showHours = flag(item, "ShowHours", true);
  const showMinutes = flag(item, "ShowMinutes", true);
  const showSeconds = flag(item, "ShowSeconds");
  const labelSize = numberValue(record(property(item, "DialLabelFont"))?.Size) ?? 22;
  const hours = time.getHours() % 12 + time.getMinutes() / 60;
  const minutes = time.getMinutes() + time.getSeconds() / 60;
  const labelColor = color(property(item, "DialLabelColor"), "#64646a");
  const tickColor = color(property(item, "DialTickColor"), "#64646a");
  const hands = [
    { angle: hours * 30, length: 76, width: 7, shown: showHours },
    { angle: minutes * 6, length: 108, width: 5, shown: showMinutes },
    { angle: time.getSeconds() * 6, length: 116, width: 2, shown: showSeconds },
  ];
  return (
    <div className="render-control render-clock" style={areaStyle(item)}>
      <div className="render-clock-dial" style={{ backgroundColor: color(property(item, "DialBackColor"), "#64646a") }}>
        <svg viewBox="0 0 320 320" role="img" aria-label={`${item.name}: ${time.toLocaleTimeString()}`}>
          {mode.includes("Ticks") && Array.from({ length: 60 }, (_, index) => {
            const angle = index * Math.PI / 30;
            const start = dialMark(angle, index % 5 === 0 ? 137 : 143);
            const end = dialMark(angle, 149);
            return <line key={index} x1={start.x} y1={start.y} x2={end.x} y2={end.y} stroke={tickColor} />;
          })}
          {mode.includes("Labels") && Array.from({ length: 12 }, (_, index) => {
            const mark = dialMark(index * Math.PI / 6, 124);
            return <text key={index} {...mark} textAnchor="middle" dominantBaseline="central"
              fontSize={Math.max(1, labelSize)} fill={labelColor}>{index || 12}</text>;
          })}
          {flag(item, "ShowDate") && (
            <text x={160} y={204} textAnchor="middle" fontSize={Math.max(1, labelSize * 0.58)} fill={labelColor}>
              {dateLabel(time, language)}
            </text>
          )}
          {hands.map((hand) => hand.shown && (
            <line key={hand.length} stroke="#38b8ec" strokeWidth={hand.width} strokeLinecap="round"
              x1={160} y1={174} x2={160} y2={160 - hand.length} transform={`rotate(${hand.angle} 160 160)`} />
          ))}
          {hands.some((hand) => hand.shown) && <circle cx={160} cy={160} r={8} fill="#32b5ec" />}
        </svg>
      </div>
    </div>
  );
}

export function BasicControls(props: ControlProps) {
  const mode = props.running ? "run" : "inspect";
  switch (props.item.objectType) {
    case "HmiToggleSwitch":
      return <ToggleSwitch key={JSON.stringify([mode, props.item.sourcePath, props.item.id])} {...props} />;
    case "HmiBar":
    case "HmiSlider":
      return <Meter key={mode} {...props} />;
    case "HmiCheckBoxGroup":
      return <CheckboxGroup key={mode} {...props} />;
    case "HmiClock":
      return <Clock key={mode} {...props} />;
    default:
      return null;
  }
}
