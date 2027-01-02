//! The renderer and its WebView2 children belong to one private Windows job.
use std::ffi::OsStr;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr::null;
use std::time::{Duration, Instant};
use windows_sys::Win32::{
    Foundation::{ERROR_INVALID_PARAMETER, ERROR_MORE_DATA, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
            JOBOBJECT_BASIC_LIMIT_INFORMATION, JOBOBJECT_BASIC_PROCESS_ID_LIST,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicAccountingInformation,
            JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation,
            QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
        },
        Threading::{
            CREATE_NO_WINDOW, CREATE_SUSPENDED, CreateProcessW, GetExitCodeProcess, INFINITE,
            OpenProcess, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
            PROCESS_SYNCHRONIZE, ResumeThread, STARTUPINFOW, TerminateProcess, WaitForSingleObject,
        },
    },
};

#[cfg(test)]
mod tests;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Outcome {
    Success,
    Failed,
    TimedOut,
}

pub(super) fn run(app: &Path, payload: &Path, timeout: Duration) -> io::Result<Outcome> {
    Renderer::start(app, &[OsStr::new("--render-screen"), payload.as_os_str()])?.wait(timeout)
}

fn wide(value: &OsStr) -> io::Result<Vec<u16>> {
    let mut units: Vec<_> = value.encode_wide().collect();
    if units.contains(&0) || units.contains(&u16::from(b'"')) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid renderer path.",
        ));
    }
    units.push(0);
    Ok(units)
}

fn command_line(app: &Path, args: &[&OsStr]) -> io::Result<Vec<u16>> {
    let mut line = Vec::new();
    for arg in std::iter::once(app.as_os_str()).chain(args.iter().copied()) {
        if !line.is_empty() {
            line.push(u16::from(b' '));
        }
        line.push(u16::from(b'"'));
        let units = wide(arg)?;
        line.extend_from_slice(&units[..units.len() - 1]);
        // Backslashes immediately before the closing quote must be doubled.
        let slash = u16::from(b'\\');
        let trailing = line.iter().rev().take_while(|&&unit| unit == slash).count();
        line.extend(std::iter::repeat_n(slash, trailing));
        line.push(u16::from(b'"'));
    }
    line.push(0);
    Ok(line)
}

fn new_job() -> io::Result<OwnedHandle> {
    // SAFETY: null attributes and name create a private, non-inheritable job.
    let raw = unsafe { CreateJobObjectW(null(), null()) };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: CreateJobObjectW transferred a fresh handle to the caller.
    let job = unsafe { OwnedHandle::from_raw_handle(raw) };
    let limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION {
            LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            ..Default::default()
        },
        ..Default::default()
    };
    // SAFETY: limits matches the information class and lives through the call.
    if unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(job)
}

fn job_member(job: &OwnedHandle, pid: u32) -> io::Result<Option<OwnedHandle>> {
    // SAFETY: request only status and wait rights on a non-inheritable handle.
    let raw = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        )
    };
    if raw.is_null() {
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) {
            return Ok(None); // The process exited before we opened it.
        }
        return Err(error);
    }
    // SAFETY: OpenProcess returned a fresh, owned handle.
    let process = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut member = 0;
    // SAFETY: both handles are live. Recheck membership in case Windows
    // reused the PID between taking the snapshot and opening the process.
    if unsafe { IsProcessInJob(process.as_raw_handle(), job.as_raw_handle(), &mut member) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((member != 0).then_some(process))
}

fn job_processes(job: &OwnedHandle) -> io::Result<Vec<OwnedHandle>> {
    const HEADER: usize =
        std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList) / size_of::<usize>();
    let mut buffer = vec![0usize; HEADER + 16];
    loop {
        let bytes = u32::try_from(std::mem::size_of_val(buffer.as_slice()))
            .map_err(|_| io::Error::other("Renderer job process list is too large."))?;
        let info = buffer
            .as_mut_ptr()
            .cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
        // SAFETY: the variable-sized list is aligned to usize. The allocation
        // includes its header and at least one PID, and bytes covers both.
        let success = unsafe {
            QueryInformationJobObject(
                job.as_raw_handle(),
                JobObjectBasicProcessIdList,
                info.cast(),
                bytes,
                std::ptr::null_mut(),
            )
        };
        if success == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_MORE_DATA as i32) {
                return Err(error);
            }
        } else {
            // SAFETY: a successful query initialized the fixed header.
            let info = unsafe { &*info };
            if info.NumberOfProcessIdsInList == info.NumberOfAssignedProcesses {
                let ids = &buffer[HEADER..HEADER + info.NumberOfProcessIdsInList as usize];
                // A sandboxed WebView2 child can deny OpenProcess. Keep
                // waiting on every process we can open and use job-wide
                // termination and accounting for any inaccessible ones.
                return Ok(ids
                    .iter()
                    .filter_map(|&id| job_member(job, id as u32).ok().flatten())
                    .collect());
            }
        }
        buffer.resize(buffer.len() * 2, 0);
    }
}

struct Renderer {
    job: OwnedHandle,
    process: OwnedHandle,
}

impl Renderer {
    fn start(app: &Path, args: &[&OsStr]) -> io::Result<Self> {
        let directory = app.parent().filter(|_| app.is_absolute()).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "Expected an absolute renderer path.",
            )
        })?;
        let executable = wide(app.as_os_str())?;
        let directory = wide(directory.as_os_str())?;
        let mut line = command_line(app, args)?;
        let job = new_job()?;
        let startup = STARTUPINFOW {
            cb: size_of::<STARTUPINFOW>() as u32,
            ..Default::default()
        };
        let mut info = PROCESS_INFORMATION::default();
        // SAFETY: all strings are terminated and live through the call. Only
        // the command line is mutable. No handles or console are inherited.
        if unsafe {
            CreateProcessW(
                executable.as_ptr(),
                line.as_mut_ptr(),
                null(),
                null(),
                0,
                CREATE_NO_WINDOW | CREATE_SUSPENDED,
                null(),
                directory.as_ptr(),
                &startup,
                &mut info,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: successful creation returns two distinct owned handles.
        let (process, thread) = unsafe {
            (
                OwnedHandle::from_raw_handle(info.hProcess),
                OwnedHandle::from_raw_handle(info.hThread),
            )
        };
        // SAFETY: both handles remain open. No user code has executed yet.
        if unsafe { AssignProcessToJobObject(job.as_raw_handle(), process.as_raw_handle()) } == 0 {
            let error = io::Error::last_os_error();
            // Until assignment succeeds the job cannot clean up the child.
            // SAFETY: we own the newly created suspended process.
            unsafe {
                if TerminateProcess(process.as_raw_handle(), 1) != 0 {
                    WaitForSingleObject(process.as_raw_handle(), INFINITE);
                }
            }
            return Err(error);
        }
        let renderer = Self { job, process };
        // SAFETY: thread is the live suspended primary thread of this child.
        if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
            let error = io::Error::last_os_error();
            let _ = renderer.stop();
            return Err(error);
        }
        Ok(renderer)
    }

    fn wait(self, timeout: Duration) -> io::Result<Outcome> {
        let millis = timeout
            .as_nanos()
            .div_ceil(1_000_000)
            .min(u128::from(INFINITE - 1));
        let process = self.process.as_raw_handle();
        // SAFETY: self owns the process until the wait and exit query finish.
        let outcome = match unsafe { WaitForSingleObject(process, millis as u32) } {
            WAIT_OBJECT_0 => {
                let mut code = 0;
                // SAFETY: the process has exited and code is writable.
                if unsafe { GetExitCodeProcess(process, &mut code) } == 0 {
                    Err(io::Error::last_os_error())
                } else if code == 0 {
                    Ok(Outcome::Success)
                } else {
                    Ok(Outcome::Failed)
                }
            }
            WAIT_TIMEOUT => Ok(Outcome::TimedOut),
            _ => Err(io::Error::last_os_error()),
        };
        // The desktop host bounds its wait for WebView2 shutdown. Even after a
        // normal exit, drain the job before the caller can remove the workspace.
        self.stop()?;
        outcome
    }

    fn stop(&self) -> io::Result<()> {
        // Job accounting can reach zero while a descendant still has open
        // files. Capture waitable processes before requesting termination.
        let processes = job_processes(&self.job).unwrap_or_default();
        let job = self.job.as_raw_handle();
        // SAFETY: this job contains only our renderer and its descendants.
        if unsafe { TerminateJobObject(job, 1) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the process handle remains open until termination completes.
        if unsafe { WaitForSingleObject(self.process.as_raw_handle(), INFINITE) } != WAIT_OBJECT_0 {
            return Err(io::Error::last_os_error());
        }
        const DRAIN_LIMIT: Duration = Duration::from_secs(5);
        let start = Instant::now();
        for process in processes {
            let remaining = DRAIN_LIMIT.saturating_sub(start.elapsed()).as_millis() as u32;
            // SAFETY: each handle is still owned and has synchronization rights.
            match unsafe { WaitForSingleObject(process.as_raw_handle(), remaining) } {
                WAIT_OBJECT_0 => {}
                WAIT_TIMEOUT => {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "A renderer process did not stop.",
                    ));
                }
                _ => return Err(io::Error::last_os_error()),
            }
        }
        // Also account for processes joining the job during enumeration.
        loop {
            let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
            // SAFETY: info is writable and its size matches the requested class.
            if unsafe {
                QueryInformationJobObject(
                    job,
                    JobObjectBasicAccountingInformation,
                    (&raw mut info).cast(),
                    size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    std::ptr::null_mut(),
                )
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
            if info.ActiveProcesses == 0 {
                return Ok(());
            }
            if start.elapsed() >= DRAIN_LIMIT {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "The renderer job did not stop.",
                ));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}
