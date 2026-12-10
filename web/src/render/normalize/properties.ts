import { neutral, type DefaultValue } from "../defaults";
import type { Provenance, RawProperties, RenderDiagnostic } from "./types";

type Parser<T> = (value: unknown) => T | undefined;

export class RenderProperties {
  readonly effective: Record<string, unknown>;
  readonly provenance: Record<string, Provenance>;
  readonly diagnostics: RenderDiagnostic[];

  constructor(
    readonly raw: RawProperties,
    readonly overrides: RawProperties,
    diagnostics: readonly RenderDiagnostic[],
    previous?: {
      effective: RawProperties;
      provenance: Readonly<Record<string, Provenance>>;
    },
    readonly resetProperties?: ReadonlySet<string>,
    /** The measured TIA Portal defaults of the object's type, tried before the fallback. */
    readonly measured: RawProperties = {},
    readonly overrideSource: Extract<Provenance, "binding" | "script"> = "binding",
  ) {
    this.effective = { ...previous?.effective };
    this.provenance = { ...previous?.provenance };
    this.diagnostics = [...diagnostics];
  }

  read<T>(
    key: string,
    parse: Parser<T>,
    fallback: DefaultValue<T>,
    source: unknown = this.raw[key],
    aliases: readonly string[] = [],
  ): T {
    const keys = [key, ...aliases];
    const overrideKey = keys.find((candidate) =>
      Object.hasOwn(this.overrides, candidate),
    );
    const usePrevious =
      Object.hasOwn(this.effective, key) &&
      !keys.some((candidate) => this.resetProperties?.has(candidate));
    if (overrideKey === undefined && usePrevious) {
      return this.effective[key] as T;
    }

    const candidate =
      overrideKey === undefined ? source : this.overrides[overrideKey];
    const value = parse(candidate);
    if (value !== undefined) {
      for (let index = this.diagnostics.length - 1; index >= 0; index--) {
        if (
          this.diagnostics[index]?.property === key &&
          this.diagnostics[index]?.code === "invalid-property"
        ) {
          this.diagnostics.splice(index, 1);
        }
      }
      return this.store(
        key,
        value,
        overrideKey === undefined ? "explicit" : this.overrideSource,
      );
    }
    if (candidate !== undefined && candidate !== null) {
      this.diagnostics.push({
        code: "invalid-property",
        property: key,
        message: `Cannot render the value of ${key}.`,
      });
    }
    if (overrideKey !== undefined && usePrevious)
      return this.effective[key] as T;
    const measured = Object.hasOwn(this.measured, key)
      ? parse(this.measured[key])
      : undefined;
    if (measured !== undefined) return this.store(key, measured, "measured");
    return this.store(key, fallback.value, fallback.provenance);
  }

  take<T>(
    key: string,
    parse: Parser<T>,
    fallback: T,
    source?: unknown,
    aliases?: readonly string[],
  ): T {
    return this.read(key, parse, neutral(fallback), source, aliases);
  }

  store<T>(key: string, value: T, provenance: Provenance): T {
    this.effective[key] = value;
    this.provenance[key] = provenance;
    return value;
  }
}
