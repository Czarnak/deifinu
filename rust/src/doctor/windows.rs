//! Native probes for Doctor. No worker, Openness, or desktop process is started.
use super::{GROUP, Membership, Outcome, version};
use anyhow::{Result, ensure};
use std::io;
use std::ptr::{null, null_mut};
use windows_sys::Wdk::System::SystemServices::RtlGetVersion;
use windows_sys::Win32::{
    Foundation::{
        ERROR_FILE_NOT_FOUND, ERROR_NONE_MAPPED, ERROR_PATH_NOT_FOUND, ERROR_SUCCESS, GetLastError,
        HANDLE,
    },
    Security::{CheckTokenMembership, LookupAccountNameW, SECURITY_MAX_SID_SIZE},
    System::{
        LibraryLoader::{GetModuleHandleW, GetProcAddress},
        Registry::{
            HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, REG_DWORD, REG_SZ, RRF_RT_ANY,
            RRF_SUBKEY_WOW6432KEY, RRF_SUBKEY_WOW6464KEY, RegGetValueW,
        },
        SystemInformation::{
            GetNativeSystemInfo, IMAGE_FILE_MACHINE_AMD64, IMAGE_FILE_MACHINE_ARM64,
            IMAGE_FILE_MACHINE_ARMNT, IMAGE_FILE_MACHINE_I386, OSVERSIONINFOW,
            PROCESSOR_ARCHITECTURE_AMD64, PROCESSOR_ARCHITECTURE_ARM, PROCESSOR_ARCHITECTURE_ARM64,
            PROCESSOR_ARCHITECTURE_INTEL, SYSTEM_INFO,
        },
        Threading::GetCurrentProcess,
        WindowsProgramming::{GetComputerNameW, MAX_COMPUTERNAME_LENGTH},
    },
};

pub(super) fn operating_system() -> Result<Outcome> {
    let mut os = OSVERSIONINFOW {
        dwOSVersionInfoSize: size_of::<OSVERSIONINFOW>() as u32,
        ..Default::default()
    };
    // SAFETY: os is an initialized writable structure with its exact byte size.
    let result = unsafe { RtlGetVersion(&mut os) };
    ensure!(result >= 0, "RtlGetVersion returned {result:#x}");
    Ok(version(
        os.dwMajorVersion,
        os.dwMinorVersion,
        os.dwBuildNumber,
        architecture()?,
    ))
}

fn architecture() -> Result<&'static str> {
    // IsWow64Process2 distinguishes ARM64 from an emulated x64 process, but
    // importing it directly would prevent startup on early Windows 10 builds.
    // SAFETY: kernel32 is already loaded for the life of this process.
    let module = unsafe { GetModuleHandleW(windows_sys::w!("kernel32.dll")) };
    if module.is_null() {
        return Err(io::Error::last_os_error().into());
    }
    // SAFETY: the module handle is valid and the export name is NUL-terminated.
    let export = unsafe { GetProcAddress(module, c"IsWow64Process2".as_ptr().cast()) };
    let Some(address) = export else {
        let mut info = SYSTEM_INFO::default();
        // SAFETY: GetNativeSystemInfo fills the structure, including the architecture field.
        let native = unsafe {
            GetNativeSystemInfo(&mut info);
            info.Anonymous.Anonymous.wProcessorArchitecture
        };
        return Ok(match native {
            PROCESSOR_ARCHITECTURE_AMD64 => "X64",
            PROCESSOR_ARCHITECTURE_INTEL => "X86",
            PROCESSOR_ARCHITECTURE_ARM64 => "Arm64",
            PROCESSOR_ARCHITECTURE_ARM => "Arm",
            _ => "Unknown",
        });
    };
    type IsWow64Process2 = unsafe extern "system" fn(HANDLE, *mut u16, *mut u16) -> i32;
    // SAFETY: the resolved export has exactly the Win32 IsWow64Process2 ABI.
    let query = unsafe {
        std::mem::transmute::<unsafe extern "system" fn() -> isize, IsWow64Process2>(address)
    };
    let mut process = 0;
    let mut native = 0;
    // SAFETY: the pseudo-handle is valid for this process and both outputs are writable.
    if unsafe { query(GetCurrentProcess(), &mut process, &mut native) } == 0 {
        return Err(io::Error::last_os_error().into());
    }
    Ok(match native {
        IMAGE_FILE_MACHINE_AMD64 => "X64",
        IMAGE_FILE_MACHINE_I386 => "X86",
        IMAGE_FILE_MACHINE_ARM64 => "Arm64",
        IMAGE_FILE_MACHINE_ARMNT => "Arm",
        _ => "Unknown",
    })
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

#[derive(Clone, Copy)]
pub(super) enum Hive {
    Machine64,
    Machine32,
    User,
}

enum Value {
    Dword(i32),
    String(String),
}

fn registry(hive: Hive, key: &str, name: &str) -> Result<Option<Value>> {
    let (root, flags) = match hive {
        Hive::Machine64 => (HKEY_LOCAL_MACHINE, RRF_SUBKEY_WOW6464KEY),
        Hive::Machine32 => (HKEY_LOCAL_MACHINE, RRF_SUBKEY_WOW6432KEY),
        Hive::User => (HKEY_CURRENT_USER, 0),
    };
    let key = wide(key);
    let name = wide(name);
    // Bound the read to one Windows path and request expansion of REG_EXPAND_SZ.
    let mut buffer = vec![0u16; 32768];
    let mut size = size_of_val(buffer.as_slice()) as u32;
    let mut kind = 0;
    // SAFETY: key and name are terminated UTF-16. The buffer remains valid for
    // the whole call and size specifies its writable capacity in bytes.
    let result = unsafe {
        RegGetValueW(
            root,
            key.as_ptr(),
            name.as_ptr(),
            RRF_RT_ANY | flags,
            &mut kind,
            buffer.as_mut_ptr().cast(),
            &mut size,
        )
    };
    match result {
        ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => return Ok(None),
        ERROR_SUCCESS => {}
        error => return Err(io::Error::from_raw_os_error(error as i32).into()),
    }
    Ok(match kind {
        REG_DWORD if size == 4 => {
            let [a, b] = buffer[0].to_le_bytes();
            let [c, d] = buffer[1].to_le_bytes();
            Some(Value::Dword(i32::from_le_bytes([a, b, c, d])))
        }
        REG_SZ => {
            buffer.truncate(size as usize / 2);
            let end = buffer
                .iter()
                .position(|&unit| unit == 0)
                .unwrap_or(buffer.len());
            Some(Value::String(String::from_utf16_lossy(&buffer[..end])))
        }
        _ => None,
    })
}

pub(super) fn registry_string(hive: Hive, key: &str, name: &str) -> Result<Option<String>> {
    Ok(match registry(hive, key, name)? {
        Some(Value::String(value)) => Some(value),
        _ => None,
    })
}

pub(super) fn netfx_release() -> Result<Option<i32>> {
    const KEY: &str = r"SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full";
    for view in [Hive::Machine64, Hive::Machine32] {
        if let Some(Value::Dword(release)) = registry(view, KEY, "Release")? {
            return Ok(Some(release));
        }
    }
    Ok(None)
}

pub(super) fn webview_versions() -> Result<[Option<String>; 2]> {
    const KEY: &str =
        r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    Ok([
        registry_string(Hive::Machine32, KEY, "pv")?,
        registry_string(Hive::User, KEY, "pv")?,
    ])
}

pub(super) fn membership() -> Membership {
    let mut computer = [0u16; MAX_COMPUTERNAME_LENGTH as usize + 1];
    let mut count = computer.len() as u32;
    // SAFETY: count is the computer-name buffer capacity in UTF-16 code units.
    if unsafe { GetComputerNameW(computer.as_mut_ptr(), &mut count) } == 0 {
        return Membership::Unknown;
    }
    let computer = String::from_utf16_lossy(&computer[..count as usize]);
    match lookup(&format!(r"{computer}\{GROUP}")) {
        Membership::Missing => lookup(GROUP),
        result => result,
    }
}

fn lookup(account: &str) -> Membership {
    let name = wide(account);
    let mut sid = [0u32; SECURITY_MAX_SID_SIZE as usize / size_of::<u32>()];
    let mut bytes = size_of_val(&sid) as u32;
    let mut domain = [0u16; 256];
    let mut count = domain.len() as u32;
    let mut kind = 0;
    // SAFETY: the name is terminated. sid is DWORD-aligned with its capacity
    // in bytes, and the domain capacity is measured in UTF-16 code units.
    let found = unsafe {
        LookupAccountNameW(
            null(),
            name.as_ptr(),
            sid.as_mut_ptr().cast(),
            &mut bytes,
            domain.as_mut_ptr(),
            &mut count,
            &mut kind,
        )
    };
    if found == 0 {
        // SAFETY: read the calling thread's last error immediately after lookup.
        return if unsafe { GetLastError() } == ERROR_NONE_MAPPED {
            Membership::Missing
        } else {
            Membership::Unknown
        };
    }
    let mut member = 0;
    // SAFETY: LookupAccountNameW produced a valid SID in the live buffer. A null
    // token requests the effective token of the calling thread.
    if unsafe { CheckTokenMembership(null_mut(), sid.as_mut_ptr().cast(), &mut member) } == 0 {
        Membership::Unknown
    } else if member == 0 {
        Membership::NotMember
    } else {
        Membership::Member
    }
}
