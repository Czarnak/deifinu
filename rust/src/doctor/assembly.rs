//! Read the assembly manifest as data only. Do not load an inspected DLL.
//! PE/COFF data directory 14 and ECMA-335 II.22, II.24 and II.25.
use std::{fs::File, io::Read, path::Path};
use windows_sys::Win32::Security::Cryptography::{BCRYPT_SHA1_ALG_HANDLE, BCryptHash};

pub(super) fn identity(path: &Path) -> Option<String> {
    const LIMIT: u64 = 256 * 1024 * 1024;
    let file = File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    if size > LIMIT {
        return None;
    }
    let mut data = Vec::new();
    data.try_reserve_exact(size as usize).ok()?;
    file.take(size).read_to_end(&mut data).ok()?;
    parse(&data)
}

fn word(data: &[u8], offset: usize) -> Option<usize> {
    Some(u16::from_le_bytes(data.get(offset..)?.first_chunk().copied()?) as usize)
}

fn dword(data: &[u8], offset: usize) -> Option<usize> {
    Some(u32::from_le_bytes(data.get(offset..)?.first_chunk().copied()?) as usize)
}

fn parse(data: &[u8]) -> Option<String> {
    if !data.starts_with(b"MZ") {
        return None;
    }
    let pe = data.get(dword(data, 0x3c)?..)?;
    if !pe.starts_with(b"PE\0\0") {
        return None;
    }
    let (optional, sections) = pe.get(24..)?.split_at_checked(word(pe, 20)?)?;
    let directories = match word(optional, 0)? {
        0x10b => 96,
        0x20b => 112,
        _ => return None,
    };
    if dword(optional, directories - 4)? <= 14 {
        return None;
    }
    let sections = sections.get(..word(pe, 6)? * 40)?;
    let map = |directory: &[u8]| {
        let rva = dword(directory, 0)?;
        let length = dword(directory, 4)?;
        sections.as_chunks::<40>().0.iter().find_map(|section| {
            let offset = rva.checked_sub(dword(section, 12)?)?;
            if offset >= dword(section, 8)? || offset.checked_add(length)? > dword(section, 16)? {
                return None;
            }
            let start = dword(section, 20)?.checked_add(offset)?;
            data.get(start..)?.get(..length)
        })
    };
    let cli = map(optional.get(directories + 14 * 8..)?)?;
    if cli.len() < 72 || dword(cli, 0)? < 72 {
        return None;
    }
    let metadata = map(cli.get(8..)?)?;
    if !metadata.starts_with(b"BSJB") {
        return None;
    }
    let header = metadata.get(16..)?.get(dword(metadata, 12)?..)?;
    let mut streams = header.get(4..)?;
    let (mut tables, mut strings, mut blobs) = (None, None, None);
    for _ in 0..word(header, 2)? {
        let bytes = metadata
            .get(dword(streams, 0)?..)?
            .get(..dword(streams, 4)?)?;
        let name = streams.get(8..)?;
        let len = name.iter().take(32).position(|&b| b == 0)?;
        match &name[..len] {
            b"#~" | b"#-" if tables.is_none() => tables = Some(bytes),
            b"#Strings" if strings.is_none() => strings = Some(bytes),
            b"#Blob" if blobs.is_none() => blobs = Some(bytes),
            b"#~" | b"#-" | b"#Strings" | b"#Blob" => return None,
            _ => {}
        }
        streams = name.get((len + 1).next_multiple_of(4)..)?;
    }
    assembly(tables?, strings?, blobs?)
}

fn assembly(tables: &[u8], strings: &[u8], blobs: &[u8]) -> Option<String> {
    let heaps = *tables.get(6)?;
    let valid = u64::from_le_bytes(*tables.get(8..)?.first_chunk()?);
    let mut rows = [0usize; 64];
    let mut data = tables.get(24..)?;
    for (i, count) in rows.iter_mut().enumerate() {
        if valid & (1u64 << i) != 0 {
            *count = dword(data, 0)?;
            data = data.get(4..)?;
        }
    }
    if rows[32] != 1 {
        return None;
    }
    if heaps & 0x40 != 0 {
        data = data.get(4..)?;
    }

    // Table indices reserve low bits for the target table when coded.
    let width = |large: bool| if large { 4usize } else { 2 };
    let (s, g, b) = (
        width(heaps & 1 != 0),
        width(heaps & 2 != 0),
        width(heaps & 4 != 0),
    );
    let idx = |i: usize| width(rows[i] >= 65536);
    let coded = |bits: u32, targets: &[usize]| {
        width(targets.iter().any(|&i| rows[i] >= (65536usize >> bits)))
    };
    let type_ref = coded(2, &[2, 1, 27]);
    let attribute = coded(
        5,
        &[
            6, 4, 1, 2, 8, 9, 10, 0, 14, 23, 20, 17, 26, 27, 32, 35, 38, 39, 40, 42, 44, 43,
        ],
    );
    // Physical widths of all tables preceding Assembly (0x20), in table order.
    let widths = [
        2 + s + 3 * g, // Module
        coded(2, &[0, 26, 35, 1]) + 2 * s,
        4 + 2 * s + type_ref + idx(4) + idx(6),
        idx(4),
        2 + s + b, // Field
        idx(6),
        8 + s + b + idx(8), // MethodDef
        idx(8),
        4 + s, // Param
        idx(2) + type_ref,
        coded(3, &[2, 1, 26, 6, 27]) + s + b,
        2 + coded(2, &[4, 8, 23]) + b,
        attribute + coded(3, &[6, 10]) + b,
        coded(1, &[4, 8]) + b,
        2 + coded(2, &[2, 6, 32]) + b,
        6 + idx(2), // ClassLayout
        4 + idx(4),
        b,
        idx(2) + idx(20),
        idx(20),
        2 + s + type_ref, // Event
        idx(2) + idx(23),
        idx(23),
        2 + s + b, // Property
        2 + idx(6) + coded(1, &[20, 23]),
        idx(2) + 2 * coded(1, &[6, 10]),
        s, // ModuleRef
        b,
        2 + coded(1, &[4, 6]) + s + idx(26),
        4 + idx(4),
        8,
        4,
    ];
    for (count, bytes) in rows.into_iter().zip(widths) {
        data = data.get(count.checked_mul(bytes)?..)?;
    }
    let index = |offset, size| {
        if size == 2 {
            word(data, offset)
        } else {
            dword(data, offset)
        }
    };
    let string = |offset| {
        let bytes = strings.get(index(offset, s)?..)?;
        let end = bytes.iter().take(4096).position(|&c| c == 0)?;
        std::str::from_utf8(&bytes[..end]).ok()
    };
    let name = string(16 + b)?;
    if name.is_empty() || name.contains([',', '=', '\n', '\r']) {
        return None;
    }
    let culture = match string(16 + b + s)? {
        "" => "neutral",
        value => value,
    };
    let flags = dword(data, 12)?;
    let token = match index(16, b)? {
        0 if flags & 1 == 0 => "null".to_owned(),
        0 => return None,
        key => token(blobs.get(key..)?)?,
    };
    let version = format!(
        "{}.{}.{}.{}",
        word(data, 4)?,
        word(data, 6)?,
        word(data, 8)?,
        word(data, 10)?
    );
    let mut result =
        format!("{name}, Version={version}, Culture={culture}, PublicKeyToken={token}");
    if flags & 0x100 != 0 {
        result.push_str(", Retargetable=Yes");
    }
    if flags & 0xe00 == 0x200 {
        result.push_str(", ContentType=WindowsRuntime");
    }
    Some(result)
}

fn token(blob: &[u8]) -> Option<String> {
    // ECMA-335 II.23.2 compressed length prefix.
    let (prefix, size) = match *blob.first()? {
        n @ 0..=127 => (1, n as usize),
        128..=191 => (
            2,
            usize::from(u16::from_be_bytes(*blob.first_chunk()?) & 0x3fff),
        ),
        192..=223 => (
            4,
            (u32::from_be_bytes(*blob.first_chunk()?) & 0x1fff_ffff) as usize,
        ),
        _ => return None,
    };
    let key = blob.get(prefix..)?.get(..size)?;
    if key.is_empty() {
        return None;
    }
    let mut hash = [0u8; 20];
    // SAFETY: the provider reads exactly key.len() bytes and writes a 20-byte digest.
    // This is the CLR's legacy public key identifier, not signature verification.
    let status = unsafe {
        BCryptHash(
            BCRYPT_SHA1_ALG_HANDLE,
            std::ptr::null(),
            0,
            key.as_ptr(),
            size as u32,
            hash.as_mut_ptr(),
            20,
        )
    };
    (status >= 0).then(|| {
        format!(
            "{:016x}",
            u64::from_le_bytes(hash[12..].try_into().unwrap())
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_assembly_identity_from_metadata_and_rejects_truncation() {
        // A synthetic PE32 image with a single section and a single Assembly row.
        let mut pe = vec![0u8; 1024];
        pe[..2].copy_from_slice(b"MZ");
        pe[0x3c] = 64;
        pe[64..68].copy_from_slice(b"PE\0\0");
        pe[70] = 1;
        pe[84] = 224;
        pe[88..90].copy_from_slice(&0x10bu16.to_le_bytes());
        pe[180] = 16;
        pe[296..300].copy_from_slice(&0x2000u32.to_le_bytes());
        pe[300] = 72;
        pe[320..324].copy_from_slice(&512u32.to_le_bytes());
        pe[324..328].copy_from_slice(&0x2000u32.to_le_bytes());
        pe[328..332].copy_from_slice(&512u32.to_le_bytes());
        pe[332..336].copy_from_slice(&512u32.to_le_bytes());
        pe[512] = 72;
        pe[520..524].copy_from_slice(&0x2080u32.to_le_bytes());
        pe[524..528].copy_from_slice(&384u32.to_le_bytes());
        let metadata = &mut pe[640..];
        metadata[..4].copy_from_slice(b"BSJB");
        metadata[12] = 4;
        metadata[22] = 3;
        metadata[24] = 72;
        metadata[28] = 52;
        metadata[32..34].copy_from_slice(b"#~");
        metadata[36] = 124;
        metadata[40] = 12;
        metadata[44..52].copy_from_slice(b"#Strings");
        metadata[56] = 136;
        metadata[60] = 164;
        metadata[64..69].copy_from_slice(b"#Blob");
        metadata[84] = 1; // Valid bit 32.
        metadata[96] = 1; // Number of rows.
        metadata[104] = 21;
        metadata[106] = 1;
        metadata[112] = 1; // PublicKey flag.
        metadata[116] = 1; // Key blob index.
        metadata[118] = 1; // Name string index.
        metadata[125..129].copy_from_slice(b"Test");
        let key = include_bytes!("../../../reference-stubs/Siemens.Engineering.PublicKey.snk");
        metadata[137..139].copy_from_slice(&(0x8000 | key.len() as u16).to_be_bytes());
        metadata[139..139 + key.len()].copy_from_slice(key);
        assert_eq!(
            parse(&pe).as_deref(),
            Some("Test, Version=21.1.0.0, Culture=neutral, PublicKeyToken=29bfe5fdf4ba5d3b")
        );
        for n in 0..pe.len() {
            assert!(parse(&pe[..n]).is_none());
        }
        pe[640 + 96] = 2;
        assert!(parse(&pe).is_none());
    }
}
