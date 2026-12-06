import { describe, expect, it } from 'vitest';
import { createAtRestResolver, evaluateBinding } from '../src/render/bindings';
import { applyRenderProperties, normalizeFaceplate } from '../src/render/normalize';

const sourcePath = 'Device/Screens/Demo.hmi.yml';
const resolver = createAtRestResolver([
  {
    path: 'source/Device/HMI tags/Demo.hmi.yml', name: 'Demo', tags: [
      { name: 'Enabled', dataType: 'Bool', startValue: 'True', members: [] },
      { name: 'Measurement', dataType: 'Real', startValue: '4.9', members: [] },
      { name: 'Status', dataType: 'Struct', members: [
        { name: 'Alarm', dataType: 'Bool', members: [] },
      ] },
      { name: 'Flags', dataType: 'LWord', startValue: '16#8000000000000000', members: [] },
      { name: 'Speeds', dataType: 'DIntArray', members: [
        { name: '0', dataType: 'DInt', startValue: '123', members: [] },
      ] },
      { name: 'Stations', dataType: 'RefArray', members: [
        { name: '0', dataType: 'Unknown', members: [] },
      ] },
    ],
  },
  {
    path: 'source/Other/HMI tags/Demo.hmi.yml', name: 'Demo', tags: [
      { name: 'Enabled', dataType: 'Bool', startValue: 'False', members: [] },
      { name: 'OtherOnly', dataType: 'Bool', startValue: 'True', members: [] },
    ],
  },
]);

describe('bindings at rest', () => {
  it('uses the screen device’s start value and typed zeros for structure members', () => {
    const result = resolver({
      dialect: 'screen', sourcePath, bindings: [], converters: { Direct: { ConditionType: 'Undefined' } }, raw: { Dynamics: {
        Visible: { ObjectType: 'HmiTagDynamic', Tag: 'Enabled', ValueConverter: 'Direct' },
        Enabled: { ObjectType: 'HmiTagDynamic', Tag: 'Status.Alarm' },
        Graphic: { ObjectType: 'HmiTagDynamic', Tag: 'OtherOnly' },
      } },
    });
    expect(result.overrides).toEqual({ Visible: true, Enabled: false });
    expect(result.results?.Visible).toMatchObject({ status: 'resolved', tag: { dataType: 'Bool', source: 'start' } });
    expect(result.results?.Enabled).toMatchObject({ status: 'resolved', tag: { dataType: 'Bool', source: 'zero' } });
    expect(result.diagnostics).toMatchObject([{ code: 'unresolved-tag', property: 'Graphic' }]);
  });

  it('evaluates a VCI Range in export order, floors decimals, and uses the converter default', () => {
    const result = resolver({
      dialect: 'screen', sourcePath, bindings: [], raw: { Dynamics: {
        BackColor: { ObjectType: 'HmiTagDynamic', Tag: 'Measurement', ValueConverter: 'Range' },
        BorderColor: { ObjectType: 'HmiTagDynamic', Tag: 'Status.Alarm', ValueConverter: 'Range' },
      } }, converters: { Range: {
        ConditionType: 'Range', 'Default AS Color': '0xFF000000', Entries: {
          Entry_10: { RangeType: 'Range', 'From AS DInt': '4', 'To AS DInt': '4', 'Value AS Color': 'White 0%' },
          Entry_2: { RangeType: 'From', 'From AS DInt': '4', 'Value AS Color': '0xFFFFFFFF' },
        },
      } },
    });
    expect(result.overrides).toEqual({ BackColor: 'White 0%', BorderColor: '0xFF000000' });
    expect(result.results?.BorderColor).toMatchObject({ status: 'resolved', strategy: 'converter-default' });
  });

  it('matches a VCI SingleBit pattern above 32 bits without truncating the start value', () => {
    const result = resolver({
      dialect: 'screen', sourcePath, bindings: [], raw: { Dynamics: {
        Visible: { ObjectType: 'HmiTagDynamic', Tag: 'Flags', ValueConverter: 'Bits' },
      } }, converters: { Bits: {
        ConditionType: 'SingleBit', 'Default AS Bool': 'False', Entries: {
          On: { ConditionPattern: `b1${'X'.repeat(63)}`, 'Value AS Bool': 'True' },
        },
      } },
    });
    expect(result.overrides).toEqual({ Visible: true });
    expect(result.results?.Visible).toMatchObject({ status: 'resolved', strategy: 'single-bit' });
  });

  it('uses the compiled masks and retains the first flash state', () => {
    const result = resolver({
      dialect: 'faceplate', sourcePath, bindings: [], localTags: [
        { name: 'Status', dataType: 'ChromDataType_Struct', member: [{ name: 'Ready', dataType: 'ChromDataType_Bool' }] },
      ], converters: {}, raw: { dynamics: {
        BackColor: { dynamicType: 'TagDynamic', tagDynamic: { tag: { name: 'Status.Ready' }, isDirect: true },
          valueConverter: { mappingTable: { conditionType: 'SingleBit', mappingEntry: [
            { condition: 0, relevant: 1, value: 4278190080, flashing: true, alternateValue: 4294967295 },
          ] } },
        },
        BorderColor: { dynamicType: 'FlashingDynamic', flashingDynamic: { value: 4278255360, alternateValue: 4294901760 } },
      } },
    });
    expect(result.overrides).toEqual({ BackColor: 4278190080, BorderColor: 4278255360 });
    expect(result.results?.BorderColor).toMatchObject({ status: 'resolved', strategy: 'first-flash-state' });
  });

  it('leaves static values usable for expressions, resource lists, and missing converters', () => {
    const result = resolver({
      dialect: 'screen', sourcePath, bindings: [], converters: {}, raw: { Dynamics: {
        Visible: { ObjectType: 'HmiExpressionDynamic' },
        Graphic: { ObjectType: 'HmiResourceListDynamic' },
        Enabled: { ObjectType: 'HmiTagDynamic', Tag: 'Enabled', ValueConverter: 'Missing' },
      } },
    });
    expect(result.overrides).toEqual({});
    expect(result.diagnostics?.map(({ property, code }) => [property, code])).toEqual([
      ['Visible', 'binding-not-evaluated'], ['Graphic', 'binding-not-evaluated'], ['Enabled', 'binding-not-evaluated'],
    ]);
  });

  it('uses the parent device tag start value for a configured faceplate tag link', () => {
    const localTags = [{ name: 'Local', dataType: 'ChromDataType_Bool' }];
    const input = {
      dialect: 'faceplate' as const, sourcePath: 'faceplates/Demo/definition.json', bindings: [], localTags, converters: {},
      raw: { dynamics: { Visible: { dynamicType: 'TagDynamic', tagDynamic: { tag: { name: 'Local' } } } } },
    };
    expect(resolver(input).overrides).toEqual({ Visible: false });
    expect(resolver(input, { sourcePath, tagAliases: { Local: 'Enabled' } }).overrides).toEqual({ Visible: true });
    expect(resolver(input, { sourcePath, tagAliases: { Local: 'OtherOnly' } }).diagnostics)
      .toMatchObject([{ code: 'unresolved-tag', property: 'Visible' }]);
  });

  it('resolves bracketed tags and uses compiled member types when a known array element has no schema', () => {
    const scalar = resolver({
      dialect: 'screen', sourcePath, bindings: [], converters: {}, raw: { Dynamics: {
        ProcessValue: { ObjectType: 'HmiTagDynamic', Tag: 'Speeds[0]' },
      } },
    });
    expect(scalar.overrides).toEqual({ ProcessValue: 123 });

    const input = {
      dialect: 'faceplate' as const, sourcePath: 'faceplates/Demo/definition.json', bindings: [], converters: {},
      localTags: [{ name: 'Local', dataType: 'ChromDataType_Struct', member: [
        { name: 'Ready', dataType: 'ChromDataType_Bool', startValue: 'True' },
      ] }], raw: { dynamics: {
        Visible: { dynamicType: 'TagDynamic', tagDynamic: { tag: { name: 'Local.Ready' } } },
      } },
    };
    expect(resolver(input, { sourcePath, tagAliases: { Local: 'Stations[0]' } }).overrides).toEqual({ Visible: false });
    expect(resolver(input, { sourcePath, tagAliases: { Local: 'Stations[1]' } }).diagnostics)
      .toMatchObject([{ code: 'unresolved-tag', property: 'Visible' }]);
  });

  it('restores the explicit property when an instance alias cannot replace a prototype binding', () => {
    const definition = {
      faceplate: { properties: { Width: 100, Height: 100 } },
      localTags: [{ name: 'Local', dataType: 'ChromDataType_Int' }],
      screenItems: [{
        elementId: 1, type: 'HmiRectangle', properties: { Width: 20, Height: 20, BackColor: 4294967295 },
        dynamics: { BackColor: {
          dynamicType: 'TagDynamic', tagDynamic: { tag: { name: 'Local' } },
          valueConverter: { mappingTable: { conditionType: 'Range', defaultValue: 4278190080 } },
        } },
      }],
    };
    const path = 'faceplates/Demo/definition.json';
    const prototype = normalizeFaceplate(definition, 'Demo', path, ['en-US'], undefined, resolver).items[0]!;
    const staticItem = normalizeFaceplate(definition, 'Demo', path, ['en-US']).items[0]!;
    expect(prototype.style.fill).not.toBe(staticItem.style.fill);
    expect(prototype.provenance.BackColor).toBe('binding');

    const evaluated = resolver({ raw: prototype.raw, bindings: prototype.bindings, dialect: prototype.dialect,
      sourcePath: path, converters: {}, localTags: definition.localTags }, { sourcePath, tagAliases: { Local: 'OtherOnly' } });
    const instance = applyRenderProperties(prototype, evaluated.overrides, evaluated.diagnostics, evaluated.results);
    expect(instance.style.fill).toBe(staticItem.style.fill);
    expect(instance.provenance.BackColor).toBe('explicit');
    expect(instance.bindingResults?.BackColor).toMatchObject({ status: 'unresolved', code: 'unresolved-tag' });
  });

  it('preserves an explicitly empty start string and rejects an unavailable tag', () => {
    const tag = { name: 'Caption', dataType: 'String', source: 'start' as const, startValue: '', value: '' };
    expect(evaluateBinding({ kind: 'tag', name: 'Caption' }, new Map([['Caption', tag]])))
      .toMatchObject({ status: 'resolved', value: '', tag });
    expect(evaluateBinding({ kind: 'tag', name: 'Missing' }, new Map()))
      .toMatchObject({ status: 'unresolved', code: 'unresolved-tag' });
  });
});
