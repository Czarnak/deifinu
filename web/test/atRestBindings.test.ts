import { describe, expect, it } from 'vitest';
import { createAtRestResolver, createLiveResolver, evaluateBinding } from '../src/render/bindings';
import { TagStore } from '../src/render/bindings/tagStore';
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

function legacyNumericCapture() {
  const definition = JSON.parse(`{
    "faceplate": { "properties": { "Width": 100, "Height": 100 } },
    "localTags": [{ "name": "Counter", "objectId": 7, "dataType": "LInt", "startValue": 9007199254740993 }],
    "screenItems": [{ "type": "HmiIOField", "elementId": 1,
      "properties": { "Width": 50, "Height": 20, "Visible": true, "ProcessValue": 0 },
      "dynamics": {
        "ProcessValue": { "dynamicType": "TagDynamic", "tagDynamic": { "tag": { "name": "Counter" } } },
        "Visible": { "dynamicType": "ExpressionDynamic", "valueConverter": { "mappingTable": {
          "defaultValue": false, "mappingEntry": [
            { "condition": "1 == 1", "value": true },
            { "condition": "'Counter' == 9007199254740992", "value": false }
          ]
        }}},
        "Text": { "dynamicType": "ResourceListDynamic", "resourceListDynamic": {
          "resourceList": "State", "tag": { "systemId": 4294967295, "objectId": 7, "elementId": 1 }
        }}
      }
    }]
  }`) as Record<string, unknown>;
  const path = 'faceplates/Counter/1.0/definition.json';
  const faceplate = normalizeFaceplate(definition, 'Counter', path, ['en-US']);
  const prototype = faceplate.items[0]!;
  const store = new TagStore([], 'en-US');
  const scope = 'counter-instance';
  const localTags = faceplate.localTags ?? [];
  store.registerInstance(scope, localTags, store.screenScope(sourcePath));
  const live = createLiveResolver(store, { schemaVersion: '0.4', textLists: {
    State: { mode: 'value', entries: [{ value: 1, text: { 'en-US': 'One' } }],
      default: { text: { 'en-US': 'Default' } } },
  }, graphicLists: {} });
  const resolve = () => live.resolve({ raw: prototype.raw, bindings: prototype.bindings, dialect: prototype.dialect,
    sourcePath: path, converters: {}, localTags }, { scope, sourcePath, tagAliases: {} }, () => {});

  return { prototype, store, scope, resolve };
}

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

  it('keeps the static value when a Range converter has no rows even if it supplies a default', () => {
    const result = resolver({
      dialect: 'screen', sourcePath, bindings: [], raw: { Dynamics: {
        BackColor: { ObjectType: 'HmiTagDynamic', Tag: 'Measurement', ValueConverter: 'Range' },
      } }, converters: { Range: {
        ConditionType: 'Range', 'Default AS Color': '0xFF0000FF', Entries: {},
      } },
    });
    expect(result.overrides).toEqual({});
    expect(result.results?.BackColor).toMatchObject({ status: 'unresolved', code: 'binding-not-evaluated' });
  });

  it('distinguishes adjacent wide integer values in ordered inclusive and one-sided ranges', () => {
    const binding = { kind: 'tag', name: 'Counter', converter: { kind: 'range', rows: [
      { to: '-9223372036854775808', value: 'signed min' },
      { from: '9007199254740992', to: '9007199254740992', value: 'first only' },
      { from: '9007199254740993', to: '9007199254740993', value: 'second only' },
      { from: '9007199254740993', value: 'remaining' },
    ], otherwise: 'default' } } as const;
    const compare = (value: string, dataType: string) => evaluateBinding(binding, new Map([
      ['Counter', { name: 'Counter', dataType, source: 'start', value }],
    ]));

    expect(compare('-9223372036854775808', 'LInt')).toMatchObject({ value: 'signed min', matched: 0 });
    expect(compare('9007199254740992', 'LWord')).toMatchObject({ value: 'first only', matched: 1 });
    expect(compare('9007199254740993', 'LWord')).toMatchObject({ value: 'second only', matched: 2 });
    expect(compare('18446744073709551615', 'ULInt')).toMatchObject({ value: 'remaining', matched: 3 });
    expect(compare('1', 'LInt')).toMatchObject({ value: 'default', matched: 'default' });
  });

  it('retains lexical text ranges and floors Real samples and limits', () => {
    const binding = { kind: 'tag', name: 'Value', converter: { kind: 'range', rows: [
      { to: '2', value: 'before two' },
      { from: '4.9', to: '4.9', value: 'four' },
    ], otherwise: 'default' } } as const;

    expect(evaluateBinding(binding, new Map([['Value', {
      name: 'Value', dataType: 'WString', source: 'start', value: '10',
    }]]))).toMatchObject({ value: 'before two', matched: 0 });
    expect(evaluateBinding(binding, new Map([['Value', {
      name: 'Value', dataType: 'ChromDataType_LReal', source: 'start', value: 4.1,
    }]]))).toMatchObject({ value: 'four', matched: 1 });
  });

  it('reports an unsafe captured integer sample or bound before choosing a Range result', () => {
    const capture = JSON.parse(`{
      "localTags": [
        { "name": "Exact", "dataType": "LInt", "startValue": "9007199254740992" },
        { "name": "Rounded", "dataType": "LInt", "startValue": 9007199254740993 }
      ],
      "dynamics": {
        "Exact": { "dynamicType": "TagDynamic", "tagDynamic": { "tag": { "name": "Exact" } },
          "valueConverter": { "mappingTable": { "conditionType": "Range", "defaultValue": "default",
            "mappingEntry": [ { "from": "9007199254740992", "to": "9007199254740992", "value": "match" } ] } } },
        "Rounded": { "dynamicType": "TagDynamic", "tagDynamic": { "tag": { "name": "Rounded" } },
          "valueConverter": { "mappingTable": { "conditionType": "Range", "defaultValue": "default",
            "mappingEntry": [ { "from": "9007199254740992", "to": "9007199254740992", "value": "match" } ] } } },
        "UnsafeBound": { "dynamicType": "TagDynamic", "tagDynamic": { "tag": { "name": "Exact" } },
          "valueConverter": { "mappingTable": { "conditionType": "Range", "defaultValue": "default",
            "mappingEntry": [
              { "from": "9007199254740992", "to": "9007199254740992", "value": "match" },
              { "from": 9007199254740993, "to": "9007199254740993", "value": "unsafe" }
            ] } } }
      }
    }`) as { localTags: readonly unknown[]; dynamics: Record<string, unknown> };
    const result = resolver({ dialect: 'faceplate', sourcePath, bindings: [], converters: {},
      localTags: capture.localTags, raw: { dynamics: capture.dynamics } });

    expect(result.overrides).toEqual({ Exact: 'match' });
    expect(result.diagnostics).toMatchObject([
      { property: 'Rounded', code: 'binding-precision-loss' },
      { property: 'UnsafeBound', code: 'binding-precision-loss' },
    ]);
    expect(result.diagnostics?.[0]?.message).toMatch(/tag value.*precision/i);
    expect(result.diagnostics?.[1]?.message).toMatch(/bound.*precision/i);
  });

  it('refuses a legacy unsafe integer in any live expression row before selecting a winner', () => {
    const result = legacyNumericCapture().resolve();
    expect(result.results?.Visible).toMatchObject({ status: 'unresolved', code: 'binding-precision-loss',
      reads: [{ name: 'Counter', dataType: 'LInt' }], tag: { name: 'Counter', dataType: 'LInt' } });
    expect(result.overrides).not.toHaveProperty('Visible');
  });

  it('compares exact wide integer tags numerically while preserving WString spelling', () => {
    const wide = '9223372036854775808';
    const store = new TagStore([{ path: 'source/Device/HMI tags/Demo.hmi.yml', name: 'Demo', tags: [
      { name: 'Flags', dataType: 'LWord', startValue: wide, members: [] },
      { name: 'Caption', dataType: 'WString', startValue: '01', members: [] },
    ] }], 'en-US');
    const result = createLiveResolver(store).resolve({
      dialect: 'screen', sourcePath, bindings: [], converters: {}, raw: { Dynamics: {
        Exact: { ObjectType: 'HmiExpressionDynamic', Expression: "'Flags' == 2 ^ 63" },
        Adjacent: { ObjectType: 'HmiExpressionDynamic', Expression: "'Flags' == 9223372036854775809" },
        Caption: { ObjectType: 'HmiExpressionDynamic', Expression: "'Caption' == 1" },
        Text: { ObjectType: 'HmiExpressionDynamic', Expression: "'Flags'" },
      } },
    }, undefined, () => {});

    expect(result.overrides).toEqual({ Exact: true, Adjacent: false, Caption: false, Text: wide });
    expect(result.results?.Exact).toMatchObject({ reads: [{ name: 'Flags', dataType: 'LWord', value: wide }] });
  });

  it('diagnoses a legacy unsafe integer used by an explicitly tagged resource list', () => {
    const result = legacyNumericCapture().resolve();
    expect(result.results?.Text).toMatchObject({ status: 'unresolved', code: 'binding-precision-loss',
      tag: { name: 'Counter', dataType: 'LInt' } });
    expect(result.overrides).not.toHaveProperty('Text');
  });

  it('clears stale precision diagnostics after a valid write repairs the captured integer', () => {
    const { prototype, store, scope, resolve } = legacyNumericCapture();
    const before = resolve();
    const broken = applyRenderProperties(prototype, before.overrides, before.diagnostics, before.results);
    expect(broken.diagnostics).toContainEqual({ property: 'ProcessValue', code: 'binding-precision-loss',
      message: 'The tag value has lost integer precision. Use an exact decimal string.' });

    expect(store.write({ scope, path: 'Counter' }, '1')).toEqual({ ok: true });
    const after = resolve();
    const repaired = applyRenderProperties(broken, after.overrides, after.diagnostics, after.results);
    expect(repaired.diagnostics.some(({ code }) => code === 'binding-precision-loss')).toBe(false);
    expect(repaired.field?.value).toBe(1);
    expect(after.overrides.Text).toEqual({ text: 'One' });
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
          valueConverter: { mappingTable: { conditionType: 'Range', defaultValue: 4278190080,
            mappingEntry: [{ from: 1, to: 1, value: 4278255360 }],
          } },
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
