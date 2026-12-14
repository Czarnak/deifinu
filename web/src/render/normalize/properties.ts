import { neutral, type DefaultValue } from "../defaults";
import type { Provenance, RawProperties, RenderDiagnostic } from "./types";

type Parser<T> = (value: unknown) => T | undefined;
type EffectiveProperties = {
  effective: RawProperties;
  provenance: Readonly<Record<string, Provenance>>;
};

export const invalidEnumValueCode = "invalid-enum-value";

export class RenderProperties {
  readonly effective: Record<string, unknown>;
  readonly provenance: Record<string, Provenance>;
  readonly diagnostics: RenderDiagnostic[];

  constructor(
    readonly raw: RawProperties,
    readonly overrides: RawProperties,
    diagnostics: readonly RenderDiagnostic[],
    previous?: EffectiveProperties,
    readonly resetProperties?: ReadonlySet<string>,
    /** The measured TIA Portal defaults of the object's type, tried before the fallback. */
    readonly measured: RawProperties = {},
    readonly overrideSource: Extract<Provenance, "binding" | "script"> = "binding",
    readonly lastRendered?: EffectiveProperties,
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
    holdLastValue = false,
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
      this.#clearInvalid(key);
      return this.store(
        key,
        value,
        overrideKey === undefined ? "explicit" : this.overrideSource,
      );
    }
    if (holdLastValue && overrideKey !== undefined) {
      const prior = this.lastRendered ?? this;
      const provenance = prior.provenance[key];
      if (provenance !== undefined && Object.hasOwn(prior.effective, key)) {
        this.#clearInvalid(key);
        this.diagnostics.push({ code: invalidEnumValueCode, property: key, severity: "info",
          message: `Kept the previous value of ${key}.` });
        return this.store(key, prior.effective[key] as T, provenance);
      }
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

  readEnum<T>(key: string, parse: Parser<T>, fallback: DefaultValue<T>): T {
    return this.read(key, parse, fallback, undefined, [], true);
  }

  #clearInvalid(key: string) {
    for (let index = this.diagnostics.length - 1; index >= 0; index--) {
      const issue = this.diagnostics[index];
      if (issue?.property === key && (issue.code === "invalid-property" ||
        issue.code === invalidEnumValueCode && this.overrideSource !== "script")) {
        this.diagnostics.splice(index, 1);
      }
    }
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
