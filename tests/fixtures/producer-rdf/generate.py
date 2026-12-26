"""Rebuild the synthetic producer fixture with only the Python standard library."""

from base64 import b64decode
from dataclasses import dataclass
from pathlib import Path
from struct import pack


ROOT = Path(__file__).resolve().parent
SAVED = ROOT / "project" / "IM" / "HMI" / "I" / "1" / "Saved"
FILE_HEADER = bytes.fromhex("52444600150002010a090000000300000023000000")
PNG = b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPQz5z9HwAEMQIzkqfM6gAAAABJRU5ErkJggg=="
)


def words(*values):
    return pack(f"<{len(values)}I", *values)


def frame(payload):
    length = len(payload)
    prefix = bytearray()
    while length >= 128:
        prefix.append((length & 127) | 128)
        length >>= 7
    prefix.append(length)
    return bytes(prefix) + payload


def string(value):
    return frame(value.encode("utf-8"))


def table(*rows):
    return words(len(rows)) + b"".join(frame(row) for row in rows)


@dataclass(frozen=True)
class Catalog:
    kind: int
    instance: int
    layout: int
    payload: bytes = b""
    extra_header: bytes = b""
    children: tuple = ()


def directory(start, catalogs):
    index = words(len(catalogs))
    payload = b""
    offset = start + 4 + 12 * len(catalogs)
    for record in catalogs:
        position = offset + len(payload)
        index += words(record.kind, record.instance, position)
        if record.children:
            children, data = directory(position + 16, record.children)
            payload += words(
                0x01010000 | (16 + len(children)), len(data), record.kind, record.instance
            ) + children + data
        else:
            payload += words(
                record.layout, len(record.payload), record.kind, record.instance
            ) + record.extra_header + record.payload
    return index, payload


def rdf(*roots):
    index, payload = directory(len(FILE_HEADER) + 16, roots)
    return FILE_HEADER + words(0x01010000 | (16 + len(index)), len(payload), 0, 0) + index + payload


def object_row(id, kind, name):
    return pack("<IH6x", id, kind) + string(name)


def element_group(collection, id, name):
    return words(collection, 1, id, 0) + string(name) + b"\0" + words(0)


def identification(image_id=7, image_name="Marker"):
    objects = table(
        object_row(7, 3, "Overview"),
        object_row(8, 82, "GraphicCollection"),
        object_row(17, 7, "Outer_V_1_0"),
        object_row(18, 7, "Inner_V_1_1"),
        object_row(19, 7, "Outer_V_2_0"),
    )
    elements = table(
        element_group(8, image_id, image_name),
        element_group(473, 12, "Mode"),
        element_group(453, 18, "Signals"),
    )
    return rdf(
        Catalog(26, 0, 0x0418001D, objects, bytes(13)),
        Catalog(27, 0, 0x0318001D, elements, bytes(13)),
    )


def image_library(*entries):
    rows = (words(id, format_code, 0, 0) + b"\x15" + frame(data)
            for id, format_code, data in entries)
    images = Catalog(517, 127, 0x03180014, table(*rows), words(0x00086B03))
    return rdf(Catalog(512, 8, 0, children=(images,)))


def framed_record_catalog(kind, collection, row):
    return Catalog(kind, collection, 0x02180014, table(row), words(0x00086B03))


def list_row(id, resources, resource):
    value_entry = words(1) + b"\0" + words(resource, 1) + b"\0"
    return words(id, resources) + bytes(9) + words(4 + len(value_entry), 1) + value_entry


def pulse_interface(code_type):
    parameter = string("Code") + words(code_type, 0) + string("") + b"\0"
    event = string("Pulse") + string("Relay the selected code.") + words(1) + parameter
    return Catalog(321, 0, 0x02000010, words(0, 1) + event)


def event_catalogs(element, event_id, event_name, function_name, parameters, code):
    # Reuse module 73 and function 2 across definitions to catch accidental global lookup.
    reference = b"\x07" + words(0xFFFFFFFF, 73, 2)
    event = words(element, 0) + b"\0" + words(event_id) + string(event_name) + b"\x01" + reference
    source = f'export function {function_name}({parameters}) {{\r\n  Faceplate.RaiseEvent("Pulse", {{Code: {code}}});\r\n}}'
    function = words(2) + string(function_name) + b"\x01" + string(source)
    module = words(73) + string("Handler") + b"\x01" + string("") + words(1) + function + words(0, 0)
    return (
        Catalog(276, 0, 0x03000010, words(1) + event),
        Catalog(277, 0, 0x01000010, words(1) + module),
    )


def faceplate(id, name, child=None, string_code=False):
    def item_name(value):
        return words(2) + b"\x0e" + string(value) + b"\0"

    def number(property_id, value):
        return words(property_id) + b"\x08" + words(value) + b"\0"

    items = words(2, 20001) + b"\0" + words(0, 3)
    items += item_name(name) + number(4, 240) + number(5, 120)
    if child:
        items += words(100004) + b"\0" + words(5, 4) + item_name("Child")
        items += number(4, 240) + number(5, 120)
        items += words(7049) + b"\x1a\x03" + words(1, child) + b"\0"
        behavior = event_catalogs(5, 0, "Pulse", "Child_OnPulse", "item, Code", "String(Code)" if string_code else "Code")
    else:
        items += words(10011) + b"\0" + words(6, 6) + item_name("Trigger")
        items += number(98, 24) + number(99, 24) + number(4, 192) + number(5, 72) + number(101, 0xFF18765D)
        behavior = event_catalogs(6, 1003, "", "Trigger_OnTapped", "item, x, y, modifiers, trigger", "17")
    catalogs = (
        Catalog(274, 0, 0x06000010, items),
        Catalog(275, 0, 0x0B000010, words(0)),
        *behavior,
        Catalog(288, 0, 0x06000010, words(0)),
        Catalog(293, 0, 0x04000010, words(0)),
    )
    return rdf(
        Catalog(273, id, 0, children=catalogs),
        pulse_interface(14 if string_code else 3),
        Catalog(322, 0, 0x01000010, words(0)),
    )


def main():
    texts = framed_record_catalog(513, 1033, words(42) + string("Automatic") + b"\x01")
    files = {
        "general/ChromIdentification.rdf": identification(),
        "general/textListLibrary.rdf": rdf(framed_record_catalog(514, 473, list_row(12, 2, 42))),
        "general/textLibrary_2_1033.rdf": rdf(Catalog(512, 2, 0, children=(texts,))),
        "graphics/graphicListLibrary.rdf": rdf(framed_record_catalog(521, 453, list_row(18, 8, 7))),
        "graphics/imageLibrary_127.rdf": image_library((7, 5, PNG)),
        "faceplates/faceplate_17.rdf": faceplate(17, "Outer_V_1_0", 18),
        "faceplates/faceplate_18.rdf": faceplate(18, "Inner_V_1_1"),
        "faceplates/faceplate_19.rdf": faceplate(19, "Outer_V_2_0", 18, string_code=True),
    }
    for relative, content in files.items():
        target = SAVED / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)

    identity = ROOT / "graphic-identity"
    identity.mkdir(exist_ok=True)
    named = b'<svg xmlns="http://www.w3.org/2000/svg" width="9" height="1"/>'
    neighbor = b'<svg xmlns="http://www.w3.org/2000/svg" width="11" height="1"/>'
    (identity / "ChromIdentification.rdf").write_bytes(identification(9, "graphic-7"))
    (identity / "excluded.rdf").write_bytes(
        image_library((7, 5, PNG), (9, 99, named), (11, 6, neighbor))
    )
    (identity / "available.rdf").write_bytes(
        image_library((9, 6, named), (8, 5, PNG), (11, 6, neighbor))
    )


if __name__ == "__main__":
    main()
