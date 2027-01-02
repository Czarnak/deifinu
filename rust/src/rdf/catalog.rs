//! Bounded views into the observed RDF envelopes. Offsets in child directories
//! are absolute file offsets. Framed values cannot read into adjacent records.
use super::{MIB, check};
use anyhow::{Context, Result, bail, ensure};
use std::collections::HashSet;
use std::time::Instant;

pub(super) struct Reader<'a> {
    remaining: &'a [u8],
    start: Instant,
}

impl<'a> Reader<'a> {
    pub fn read(&mut self, n: usize) -> Result<&'a [u8]> {
        check(self.start)?;
        let (bytes, remaining) = self
            .remaining
            .split_at_checked(n)
            .context("RDF field extends beyond its containing record.")?;
        self.remaining = remaining;
        Ok(bytes)
    }

    pub fn remaining(&self) -> usize {
        self.remaining.len()
    }
    pub fn slice(&mut self, n: usize) -> Result<Self> {
        Ok(Self {
            remaining: self.read(n)?,
            start: self.start,
        })
    }
    pub fn byte(&mut self) -> Result<u8> {
        Ok(self.read(1)?[0])
    }
    pub fn u16(&mut self) -> Result<u16> {
        Ok(u16::from_le_bytes(self.read(2)?.try_into()?))
    }
    pub fn word(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.read(4)?.try_into()?))
    }
    pub fn id(&mut self) -> Result<u32> {
        let id = self.word()?;
        ensure!(id <= i32::MAX as u32, "RDF identifier out of range.");
        Ok(id)
    }

    pub fn count(&mut self, limit: usize, minimum: usize) -> Result<usize> {
        let count = self.word()? as usize;
        ensure!(
            count <= limit.min(100_000) && count <= self.remaining.len() / minimum,
            "Invalid RDF table count."
        );
        Ok(count)
    }

    fn length(&mut self) -> Result<usize> {
        let mut length = 0;
        for shift in (0..=28).step_by(7) {
            let group = self.byte()?;
            ensure!(shift < 28 || group <= 15, "RDF length overflow.");
            length |= usize::from(group & 127) << shift;
            if group < 128 {
                ensure!(
                    (shift == 0 || group > 0) && length <= 32 * MIB,
                    "Invalid RDF length."
                );
                return Ok(length);
            }
        }
        bail!("Incomplete RDF length.")
    }

    pub fn bytes(&mut self) -> Result<&'a [u8]> {
        let length = self.length()?;
        self.read(length)
    }

    pub fn frame(&mut self) -> Result<Self> {
        Ok(Self {
            remaining: self.bytes()?,
            start: self.start,
        })
    }

    pub fn text(&mut self) -> Result<&'a str> {
        let bytes = self.bytes()?;
        ensure!(bytes.len() <= MIB, "RDF string exceeds 1 MiB.");
        Ok(std::str::from_utf8(bytes)?)
    }

    pub fn end(self) -> Result<()> {
        ensure!(
            self.remaining.is_empty(),
            "RDF record has unexpected trailing bytes."
        );
        Ok(())
    }
}

pub(super) struct Record<'a> {
    pub kind: u32,
    pub instance: u32,
    pub layout: u32,
    offset: usize,
    end: usize,
    file: &'a [u8],
    start: Instant,
}

impl<'a> Record<'a> {
    pub fn payload(&self) -> Reader<'a> {
        Reader {
            remaining: &self.file[self.offset + 16..self.end],
            start: self.start,
        }
    }
    pub fn children(&self) -> Result<Vec<Record<'a>>> {
        ensure!(
            self.layout >> 16 == 0x0101,
            "Expected a catalog with children."
        );
        directory(
            self.file,
            self.offset + 16,
            self.end,
            self.offset + (self.layout & 0xffff) as usize,
            false,
            self.start,
        )
    }
    pub fn images(&self) -> Result<Record<'a>> {
        ensure!(
            self.kind == 512 && self.layout >> 16 == 0x0101,
            "Unsupported graphics library catalog."
        );
        let mut records = self.children()?;
        ensure!(
            records.len() == 1 && records[0].kind == 517 && records[0].layout == 0x03180014,
            "Unsupported image catalog."
        );
        Ok(records.remove(0))
    }
}

pub(super) fn roots(file: &[u8], main: bool, start: Instant) -> Result<Vec<Record<'_>>> {
    let mut reader = Reader {
        remaining: file,
        start,
    };
    ensure!(
        reader.read(4)? == b"RDF\0",
        "RDF file signature is invalid."
    );
    ensure!(
        reader.read(9)? == b"\x15\x00\x02\x01\x0a\x09\x00\x00\x00",
        "RDF file uses an unsupported container layout."
    );
    reader.byte()?; // Varies across compiles.
    ensure!(
        reader.read(3)? == [0; 3] && reader.word()? == 35,
        "Invalid RDF directory signature."
    );
    let layout = reader.word()?;
    let payload_length = reader.word()? as usize;
    let first = 21 + (layout & 0xffff) as usize;
    ensure!(
        layout >> 16 == if main { 0x0103 } else { 0x0101 }
            && reader.read(8)? == [0; 8]
            && payload_length <= file.len() - 37
            && first == file.len() - payload_length,
        "Invalid RDF directory bounds or layout."
    );
    directory(file, 37, file.len(), first, main, start)
}

fn directory(
    file: &[u8],
    offset: usize,
    end: usize,
    first: usize,
    main: bool,
    start: Instant,
) -> Result<Vec<Record<'_>>> {
    let mut reader = Reader {
        remaining: file
            .get(offset..end)
            .context("Invalid RDF directory offset.")?,
        start,
    };
    let count = reader.count(4096, 12)?;
    ensure!(count > 0, "Empty RDF directory.");
    let mut keys = HashSet::new();
    let mut entries = Vec::with_capacity(count);
    for _ in 0..count {
        let kind = reader.word()?;
        let instance = reader.word()?;
        ensure!(
            keys.insert((kind, instance)),
            "Duplicate RDF directory key."
        );
        entries.push((kind, instance, reader.word()? as usize));
    }
    if main {
        let external = reader.count(4096, 10)?;
        reader.read(external * 10)?;
    }
    ensure!(
        first == end - reader.remaining.len() && entries[0].2 == first,
        "RDF directory is not contiguous."
    );
    let mut records = Vec::with_capacity(count);
    for (index, &(kind, instance, offset)) in entries.iter().enumerate() {
        let next = entries.get(index + 1).map_or(end, |entry| entry.2);
        ensure!(
            next <= end && offset <= next,
            "RDF catalog offsets overlap or exceed file bounds."
        );
        let mut reader = Reader {
            remaining: &file[offset..next],
            start,
        };
        let layout = reader.word()?;
        let header = (layout & 0xffff) as usize;
        let size = reader.word()? as usize;
        ensure!(
            reader.word()? == kind
                && reader.word()? == instance
                && header >= 16
                && header <= next - offset
                && size == next - offset - header,
            "RDF record does not agree with its directory."
        );
        records.push(Record {
            kind,
            instance,
            layout,
            offset,
            end: next,
            file,
            start,
        });
    }
    Ok(records)
}

pub(super) fn unique<'a, 'b>(
    records: &'b [Record<'a>],
    kind: u32,
    layout: u32,
) -> Result<&'b Record<'a>> {
    let mut matching = records.iter().filter(|r| r.kind == kind);
    let record = matching.next().context("Missing RDF catalog.")?;
    ensure!(
        matching.next().is_none() && record.layout == layout,
        "Ambiguous or unsupported RDF catalog {kind}."
    );
    Ok(record)
}
