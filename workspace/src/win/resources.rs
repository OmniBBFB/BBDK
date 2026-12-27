use serde_json::{json, Value};
use std::{
    ffi::c_void,
    mem::size_of,
    ptr::null_mut,
    sync::Mutex,
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, FreeLibrary, FILETIME, INVALID_HANDLE_VALUE},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
        LibraryLoader::{GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32},
        ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
        SystemInformation::{GetSystemDirectoryW, GlobalMemoryStatusEx, MEMORYSTATUSEX},
        Threading::{
            GetProcessTimes, GetSystemTimes, OpenProcess, QueryFullProcessImageNameW,
            PROCESS_QUERY_LIMITED_INFORMATION,
        },
    },
};

#[derive(Default, Clone, Copy)]
struct Process {
    pid: u32,
    created: u64,
    ticks: u64,
    threads: u32,
    rss: Option<usize>,
}

struct Counters {
    instant: Instant,
    // Kernel time from GetSystemTimes includes idle and sums across CPUs.
    total: u64,
    idle: u64,
    asr: Option<Process>,
    tts: Option<Process>,
}

fn percent(ticks: u64, previous: u64, total: u64) -> Option<f64> {
    let delta = ticks.checked_sub(previous)?;
    (total != 0).then(|| (100.0 * delta as f64 / total as f64).min(100.0))
}

fn process_json(current: Option<Process>, previous: Option<Process>, total: u64) -> Option<Value> {
    let p = current?;
    let cpu = previous
        .filter(|q| q.pid == p.pid && q.created == p.created)
        .and_then(|q| percent(p.ticks, q.ticks, total));
    let started = (p.created / 10_000).checked_sub(11_644_473_600_000);
    Some(json!({"pid":p.pid,"cpuPct":cpu,"rssBytes":p.rss,"threads":p.threads,"startedAt":started}))
}

pub(super) fn sample(pid: Option<u32>) -> Value {
    static LAST: Mutex<Option<Counters>> = Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    let (asr, tts) = processes(pid);
    let mut ram = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    let memory = unsafe { GlobalMemoryStatusEx(&mut ram) } != 0;
    let mut times = [FILETIME::default(); 3];
    let ok = unsafe { GetSystemTimes(&mut times[0], &mut times[1], &mut times[2]) } != 0;
    let [idle, kernel, user] = times.map(ticks);
    let total = kernel + user;
    let instant = Instant::now();
    let at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    // A reopened page needs a fresh interval, not an average since the last visit.
    let old = last
        .as_ref()
        .filter(|c| ok && instant.duration_since(c.instant).as_secs() <= 5);
    let interval = old.map_or(0, |c| total.saturating_sub(c.total));
    let cpu = old
        .and_then(|c| percent(idle, c.idle, interval))
        .map(|idle| 100.0 - idle);
    let result = json!({
        "at":at, "cpuPct":cpu,
        "usedBytes":memory.then(|| ram.ullTotalPhys - ram.ullAvailPhys),
        "totalBytes":memory.then_some(ram.ullTotalPhys),
        "asr":process_json(asr,old.and_then(|c| c.asr),interval),
        "tts":process_json(tts,old.and_then(|c| c.tts),interval),
        "gpu":gpu()
    });
    *last = ok.then_some(Counters {
        instant,
        total,
        idle,
        asr,
        tts,
    });
    result
}

fn ticks(time: FILETIME) -> u64 {
    (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
}

fn processes(pid: Option<u32>) -> (Option<Process>, Option<Process>) {
    let (mut asr, mut tts) = (None, None);
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return (None, None);
        }
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut found = Process32FirstW(snapshot, &mut entry);
        while found != 0 {
            let size = entry
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..size]);
            if Some(entry.th32ProcessID) == pid
                && (name.eq_ignore_ascii_case("python.exe")
                    || name.eq_ignore_ascii_case("pythonw.exe"))
            {
                asr = process(&entry, &name);
            } else if tts.is_none() && name.eq_ignore_ascii_case("cosyvoice-server.exe") {
                tts = process(&entry, &name);
            }
            found = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
    }
    (asr, tts)
}

fn process(entry: &PROCESSENTRY32W, name: &str) -> Option<Process> {
    let pid = entry.th32ProcessID;
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        // Check the handle as well as the snapshot in case the PID was recycled.
        let mut path = [0u16; 1024];
        let mut length = path.len() as u32;
        let mut times = [FILETIME::default(); 4];
        let valid = QueryFullProcessImageNameW(handle, 0, path.as_mut_ptr(), &mut length) != 0
            && String::from_utf16_lossy(&path[..length as usize])
                .rsplit('\\')
                .next()
                .is_some_and(|file| file.eq_ignore_ascii_case(name))
            && GetProcessTimes(
                handle,
                &mut times[0],
                &mut times[1],
                &mut times[2],
                &mut times[3],
            ) != 0;
        let mut mem = PROCESS_MEMORY_COUNTERS::default();
        let rss = valid
            && K32GetProcessMemoryInfo(
                handle,
                &mut mem,
                size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
            ) != 0;
        CloseHandle(handle);
        let [created, _, kernel, user] = times.map(ticks);
        valid.then_some(Process {
            pid,
            created,
            ticks: kernel + user,
            threads: entry.cntThreads,
            rss: rss.then_some(mem.WorkingSetSize),
        })
    }
}

// NVML is optional. Sample the first NVIDIA adapter, independently of where
// Whisper runs. Release the driver reference when the observation is over.
fn gpu() -> Option<Value> {
    type Device = *mut c_void;
    #[repr(C)]
    #[derive(Default)]
    struct Memory {
        total: u64,
        free: u64,
        used: u64,
    }
    #[repr(C)]
    #[derive(Default)]
    struct Utilization {
        gpu: u32,
        memory: u32,
    }

    unsafe {
        let mut path = [0u16; 260];
        let size = GetSystemDirectoryW(path.as_mut_ptr(), path.len() as u32) as usize;
        if size == 0 || size >= path.len() {
            return None;
        }
        let dll: Vec<_> = path[..size]
            .iter()
            .copied()
            .chain(r"\nvml.dll".encode_utf16())
            .chain([0])
            .collect();
        let lib = LoadLibraryExW(dll.as_ptr(), null_mut(), LOAD_LIBRARY_SEARCH_SYSTEM32);
        if lib.is_null() {
            return None;
        }
        macro_rules! function {
            ($name:literal, $($args:ty),*) => {
                std::mem::transmute::<unsafe extern "system" fn() -> isize, unsafe extern "C" fn($($args),*) -> u32>(
                    GetProcAddress(lib, concat!($name,"\0").as_ptr())?)
            };
        }
        let result = (|| {
            let init = function!("nvmlInit_v2",);
            let shutdown = function!("nvmlShutdown",);
            let by_index = function!("nvmlDeviceGetHandleByIndex_v2", u32, *mut Device);
            let device_name = function!("nvmlDeviceGetName", Device, *mut u8, u32);
            let memory_info = function!("nvmlDeviceGetMemoryInfo", Device, *mut Memory);
            let utilization = function!("nvmlDeviceGetUtilizationRates", Device, *mut Utilization);
            let temperature = function!("nvmlDeviceGetTemperature", Device, u32, *mut u32);
            if init() != 0 {
                return None;
            }
            let mut device = null_mut();
            let mut name = [0u8; 128];
            let mut mem = Memory::default();
            let mut util = Utilization::default();
            let mut temp = 0;
            let ready = by_index(0, &mut device) == 0 && !device.is_null();
            let named = ready && device_name(device, name.as_mut_ptr(), name.len() as u32) == 0;
            let memory = ready
                && memory_info(device, &mut mem) == 0
                && mem.total > 0
                && mem.used <= mem.total;
            let usage = ready && utilization(device, &mut util) == 0 && util.gpu <= 100;
            let thermal = ready && temperature(device, 0, &mut temp) == 0;
            shutdown();
            ready.then(|| json!({
                "name": if named { String::from_utf8_lossy(&name).trim_end_matches('\0').to_string() } else { "NVIDIA".to_string() },
                "utilPct": usage.then_some(util.gpu),
                "usedBytes": memory.then_some(mem.used),
                "totalBytes": memory.then_some(mem.total),
                "tempC": thermal.then_some(temp)
            }))
        })();
        FreeLibrary(lib);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn process_rate_is_share_of_all_processors_and_skips_reused_pid() {
        let p = Process {
            pid: 42,
            created: 116_444_736_000_000_000,
            ticks: 100,
            ..Process::default()
        };
        let prev = Process { ticks: 50, ..p };
        let read = |old, delta| process_json(Some(p), old, delta).unwrap();
        assert_eq!(read(Some(prev), 200)["cpuPct"], 25.0);
        assert_eq!(read(Some(prev), 200)["startedAt"], 0);
        assert_eq!(read(None, 200)["cpuPct"], Value::Null);
        assert_eq!(read(Some(prev), 0)["cpuPct"], Value::Null);
        assert_eq!(
            read(
                Some(Process {
                    created: p.created - 1,
                    ..prev
                }),
                200
            )["cpuPct"],
            Value::Null
        );
        assert!(process_json(None, Some(prev), 200).is_none());
    }
}
