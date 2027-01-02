//! Stage the renderer's output in exclusive siblings, then install both
//! without replacing existing files. Roll back through the original handles.
use crate::startup::workspaces::paths;
use anyhow::{Context, Result, ensure};
use std::fs::File;
use std::io;
use std::mem::offset_of;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use uuid::Uuid;
use windows_sys::Win32::Storage::FileSystem::{
    DELETE, FILE_DISPOSITION_INFO, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_WRITE,
    FILE_RENAME_INFO, FILE_SHARE_READ, FileDispositionInfo, FileRenameInfo,
    SetFileInformationByHandle,
};

#[cfg(test)]
mod tests;

pub(super) fn publish(payload: &Path, image: &Path, layout: &Path) -> Result<()> {
    publish_with(payload, image, layout, io::copy, arm)
}

fn publish_with(
    payload: &Path,
    image: &Path,
    layout: &Path,
    mut copy: impl FnMut(&mut File, &mut File) -> io::Result<u64>,
    mut prepare: impl FnMut(&File) -> io::Result<()>,
) -> Result<()> {
    let parent = image.parent().context("Missing render output directory.")?;
    ensure!(
        layout.parent() == Some(parent),
        "The layout must accompany the image."
    );
    for path in [image, layout] {
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .context("Invalid render output name.")?;
        ensure!(
            deifinu::vci::validate_path(name).is_ok(),
            "Invalid render output name."
        );
    }
    let _source_pins = paths::pin_directory(payload, false)?;
    let source = |name| {
        paths::open_file(
            &payload.join(name),
            File::options().read(true).share_mode(FILE_SHARE_READ),
        )
    };
    let mut picture = source("screen.png")?;
    let mut report = source("layout.json")?;
    let picture_len = picture.metadata()?.len();
    let report_len = report.metadata()?.len();
    const INCOMPLETE: &str = "The desktop renderer produced incomplete output.";
    ensure!(picture_len >= 24 && report_len > 0, INCOMPLETE);

    let _output_pins = paths::pin_directory(parent, false)?;
    ensure!(
        !image.try_exists()? && !layout.try_exists()?,
        "A render output already exists."
    );
    let mut image_file = reserve(parent, &mut prepare)?;
    let mut layout_file = reserve(parent, &mut prepare)?;
    ensure!(
        copy(&mut picture, &mut image_file)? == picture_len,
        INCOMPLETE
    );
    ensure!(
        copy(&mut report, &mut layout_file)? == report_len,
        INCOMPLETE
    );
    image_file.sync_all()?;
    layout_file.sync_all()?;

    // Both handles remain exclusive until both non-replacing renames succeed.
    install(&image_file, image)?;
    if let Err(error) = install(&layout_file, layout) {
        if arm(&image_file).is_err() {
            // If deletion was denied, at least move the exact file we own
            // back out of the public output name before retrying cleanup.
            rename_new(&image_file, &scratch(parent))
                .context("Could not roll back the render image.")?;
            arm(&image_file)?;
        }
        return Err(error.into());
    }
    Ok(())
}

fn scratch(parent: &Path) -> PathBuf {
    parent.join(format!(".deifinu-render-{}.tmp", Uuid::new_v4().simple()))
}

fn reserve(parent: &Path, prepare: &mut impl FnMut(&File) -> io::Result<()>) -> io::Result<File> {
    let file = File::options()
        .write(true)
        .create_new(true)
        .access_mode(FILE_GENERIC_WRITE | DELETE)
        .share_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(scratch(parent))?;
    // Even a filesystem that rejects disposition changes can leave at
    // most an empty private sibling, never a partial public output.
    if let Err(error) = prepare(&file) {
        let _ = arm(&file);
        return Err(error);
    }
    Ok(file)
}

fn arm(file: &File) -> io::Result<()> {
    delete_on_close(file, true)
}

fn install(file: &File, destination: &Path) -> io::Result<()> {
    delete_on_close(file, false)?;
    if let Err(error) = rename_new(file, destination) {
        arm(file)?;
        return Err(error);
    }
    Ok(())
}

fn rename_new(file: &File, destination: &Path) -> io::Result<()> {
    let name: Vec<_> = destination.as_os_str().encode_wide().collect();
    let name_bytes = size_of_val(name.as_slice());
    let len = size_of::<FILE_RENAME_INFO>() + name_bytes;
    let buffer_len = u32::try_from(len).map_err(|_| io::ErrorKind::InvalidInput)?;
    // Pointer-aligned, zeroed storage leaves ReplaceIfExists false and
    // RootDirectory null. FileName is the variable-length final member.
    let mut storage = vec![0usize; len.div_ceil(size_of::<usize>())];
    let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    // SAFETY: storage covers the header, UTF-16 bytes and a trailing zero.
    // Its alignment matches FILE_RENAME_INFO. The file owns the exclusive
    // handle, and both buffers stay live through the synchronous call.
    let ok = unsafe {
        (*info).FileNameLength = name_bytes as u32;
        let path = info
            .byte_add(offset_of!(FILE_RENAME_INFO, FileName))
            .cast::<u16>();
        std::ptr::copy_nonoverlapping(name.as_ptr(), path, name.len());
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileRenameInfo,
            info.cast(),
            buffer_len,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn delete_on_close(file: &File, delete: bool) -> io::Result<()> {
    let info = FILE_DISPOSITION_INFO { DeleteFile: delete };
    // SAFETY: file owns the handle for the call and info is the structure
    // required by FileDispositionInfo, with its exact byte size.
    let ok = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            (&raw const info).cast(),
            size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
